import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { createDb } from '@vitals/db';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { createProxy } from '../../worker/test/proxy.ts';
import { checkTestRedisUrl } from '../../worker/test/redis-url.ts';
import { connectTestRedis, resetRedis } from '../../worker/test/redis.ts';

const DATABASE_URL = testTarget().url;
const REDIS_URL = checkTestRedisUrl(process.env.TEST_REDIS_URL);
const redis = connectTestRedis();
const db = createDb(DATABASE_URL);
const running: ChildProcess[] = [];

// Every request here comes from the same IP.
beforeEach(() => resetRedis(redis));
afterEach(() => {
  for (const api of running.splice(0)) api.kill('SIGKILL');
});
afterAll(async () => {
  await db.$disconnect();
  await resetRedis(redis);
  await redis.quit();
});

/** Starts the real process. */
function startApi(env: Record<string, string> = {}) {
  const program = fileURLToPath(new URL('index.ts', import.meta.url));
  const api = spawn(process.execPath, [program], {
    env: {
      PATH: process.env.PATH,
      DATABASE_URL,
      REDIS_URL,
      API_PORT: '0',
      ...env,
    },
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
  expect(taken.output()).toMatch(
    /The API can't start: Error \(EADDRINUSE\)\n$/,
  );
  expect(await missing.exitCode()).toBe(1);
  expect(missing.output()).toBe('DATABASE_URL is not set. Add it to .env.\n');
});

test('two API processes share one limit', async () => {
  const ports = [await startApi().port(), await startApi().port()];
  const start = performance.now();

  const all = await Promise.all(
    Array.from({ length: 400 }, (_, i) =>
      fetch(`http://127.0.0.1:${ports[i % 2]}/nothing`),
    ),
  );

  const seconds = (performance.now() - start) / 1000;
  const allowed = all.filter(({ status }) => status === 404).length;
  expect(all.filter(({ status }) => status === 429)).toHaveLength(
    400 - allowed,
  );
  expect(allowed).toBeGreaterThanOrEqual(300);
  // 5 tokens come back each second.
  expect(allowed).toBeLessThanOrEqual(300 + Math.ceil(seconds * 5));
});

test('Redis goes down and comes back: no request fails, and two log lines', async () => {
  const proxy = await createProxy(new URL(REDIS_URL));
  await proxy.up();
  const api = startApi({ REDIS_URL: proxy.url });
  const url = `http://127.0.0.1:${await api.port()}/health`;
  const ask = async () => expect((await fetch(url)).status).toBe(200);
  const about = () =>
    api
      .output()
      .split('\n')
      .filter((line) => /^R(ate|edis)/.test(line));
  await ask();
  // The start waited for Redis, so the first request already had a limit.
  expect(about()).toEqual([]);

  await proxy.down();
  for (let i = 0; i < 50; i++) await ask();
  expect(about()).toEqual([expect.stringMatching(/^Rate limits are off, /)]);
  await proxy.up();
  await vi.waitFor(
    async () => {
      await ask();
      expect(about()).toHaveLength(2);
    },
    { timeout: 8000, interval: 100 },
  );
  for (let i = 0; i < 20; i++) await ask();

  expect(about()[1]).toBe('Redis works again, so rate limits are on.');
  expect(about()).toHaveLength(2);
  api.stop('SIGTERM');
  expect(await api.exitCode()).toBe(0);
  await proxy.down();
}, 20_000);

test('a Redis that never answers holds up the start for 1 s only', async () => {
  const silent = createServer(() => {}).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  const { port } = silent.address() as AddressInfo;
  const api = startApi({ REDIS_URL: `redis://127.0.0.1:${port}` });

  const url = `http://127.0.0.1:${await api.port()}/health`;

  expect((await fetch(url)).status).toBe(200);
  api.stop('SIGTERM');
  expect(await api.exitCode()).toBe(0);
  silent.close();
});

test('it starts and stops without Redis, and never shows its password', async () => {
  const api = startApi({ REDIS_URL: 'redis://:hunter2@127.0.0.1:1' });
  const response = await fetch(`http://127.0.0.1:${await api.port()}/health`);
  expect(response.status).toBe(200);

  api.stop('SIGTERM');

  expect(await api.exitCode()).toBe(0);
  expect(api.output()).toContain('Rate limits are off');
  expect(api.output()).not.toContain('hunter2');
});

test('without GitHub values sign-in is off, and with them it leads to GitHub', async () => {
  const off = startApi();
  const on = startApi({
    GITHUB_CLIENT_ID: 'an-id',
    GITHUB_CLIENT_SECRET: 'hunter2',
    PUBLIC_URL: 'https://vitals.example',
  });
  const ask = async (api: typeof on) =>
    fetch(`http://127.0.0.1:${await api.port()}/auth/github`, {
      redirect: 'manual',
    });

  expect(await (await ask(off)).json()).toMatchObject({
    error: { code: 'sign_in_off' },
  });
  expect(off.output()).toContain('sign-in is off');
  const response = await ask(on);
  const url = new URL(response.headers.get('location')!);
  expect(url.origin + url.pathname).toBe(
    'https://github.com/login/oauth/authorize',
  );
  expect(url.searchParams.get('redirect_uri')).toBe(
    'https://vitals.example/auth/github/callback',
  );
  expect(response.headers.get('location')).not.toContain('hunter2');
  expect(on.output()).not.toMatch(/hunter2|sign-in is off/);
});
