import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { createDb } from '@vitals/db';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { testTarget } from '../../../packages/db/test/test-url.ts';

const DATABASE_URL = testTarget().url;
const db = createDb(DATABASE_URL);
const running: ChildProcess[] = [];

afterEach(() => {
  for (const api of running.splice(0)) api.kill('SIGKILL');
});
afterAll(() => db.$disconnect());

/** Starts the real process. */
function startApi(env: Record<string, string> = {}) {
  const program = fileURLToPath(new URL('index.ts', import.meta.url));
  const api = spawn(process.execPath, [program], {
    env: { PATH: process.env.PATH, DATABASE_URL, API_PORT: '0', ...env },
  });
  running.push(api);
  let output = '';
  const collect = (data: Buffer) => (output += data.toString());
  api.stdout.on('data', collect);
  api.stderr.on('data', collect);
  const exited = once(api, 'exit') as Promise<[number | null]>;
  return {
    output: () => output,
    stop: (signal: NodeJS.Signals) => api.kill(signal),
    exitCode: async () => (await exited)[0],
    port: () =>
      vi.waitFor(
        () => {
          const port = /started on port (\d+)/.exec(output)?.[1];
          expect(port, output).toBeDefined();
          return Number(port);
        },
        { timeout: 10_000 },
      ),
  };
}

/** Opens a request and sends only half of its body. */
async function sendHalf(port: number) {
  const socket = connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write(
    'POST /nothing HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n' +
      'Origin: http://localhost:3001\r\nContent-Length: 2\r\n\r\n{',
  );
  return socket;
}

test.each(['SIGTERM', 'SIGINT'] as const)(
  '%s lets a running request finish, and takes no new one',
  async (signal) => {
    const api = startApi();
    const port = await api.port();
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect([health.status, await health.json()]).toEqual([
      200,
      { status: 'ok' },
    ]);
    const socket = await sendHalf(port);
    const reply = text(socket);
    // So that the server has read the first half.
    await fetch(`http://127.0.0.1:${port}/health`);

    api.stop(signal);
    api.stop(signal);
    await vi.waitFor(() => expect(api.output()).toContain('Stopping'));
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
    socket.write('}');

    expect(await reply).toMatch(/^HTTP\/1.1 404 [^]*"not_found"/);
    expect(await api.exitCode()).toBe(0);
    expect(api.output()).toMatch(/Stopped\.\n$/);
    expect(api.output().match(/Stopping/g)).toHaveLength(1);
  },
);

test('a request that never ends holds up a stop for 5 s only', async () => {
  const api = startApi();
  const port = await api.port();
  const socket = await sendHalf(port);
  socket.on('error', () => {});
  await fetch(`http://127.0.0.1:${port}/health`);
  const start = Date.now();

  api.stop('SIGTERM');

  expect(await api.exitCode()).toBe(0);
  const seconds = (Date.now() - start) / 1000;
  expect(seconds).toBeGreaterThan(4.5);
  expect(seconds).toBeLessThan(8);
}, 15_000);

test('it starts without Postgres, and stops cleanly', async () => {
  const api = startApi({
    DATABASE_URL: 'postgresql://user:hunter2@127.0.0.1:1/vitals',
  });
  const response = await fetch(`http://127.0.0.1:${await api.port()}/health`);
  expect(response.status).toBe(503);

  api.stop('SIGTERM');

  expect(await api.exitCode()).toBe(0);
  expect(api.output()).not.toContain('hunter2');
});

test('it never has more than 10 connections to Postgres', async () => {
  const api = startApi();
  const url = `http://127.0.0.1:${await api.port()}/health`;

  const all = await Promise.all(Array.from({ length: 200 }, () => fetch(url)));

  expect(all.every(({ status }) => status === 200)).toBe(true);
  const [row] = await db.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()`;
  expect(row!.count).toBeGreaterThan(1);
  expect(row!.count).toBeLessThanOrEqual(10);
});

test('it ends with an error if a setting is missing or the port is taken', async () => {
  const first = startApi();
  const port = await first.port();
  const taken = startApi({ API_PORT: String(port) });
  const missing = startApi({ DATABASE_URL: '' });

  expect(await taken.exitCode()).toBe(1);
  expect(taken.output()).toBe("The API can't start: Error (EADDRINUSE)\n");
  expect(await missing.exitCode()).toBe(1);
  expect(missing.output()).toBe('DATABASE_URL is not set. Add it to .env.\n');
});
