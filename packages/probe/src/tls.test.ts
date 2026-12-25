import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { certs, startTlsServer } from '../test/tls-server.ts';
import { trackSockets } from '../test/track-sockets.ts';
import { startTls } from './tls.ts';

type TlsServer = Awaited<ReturnType<typeof startTlsServer>>;
let valid: TlsServer;
let expired: TlsServer;
let future: TlsServer;

beforeAll(async () => {
  valid = await startTlsServer(certs.valid);
  expired = await startTlsServer(certs.expired);
  future = await startTlsServer(certs.future);
});
afterAll(() => {
  for (const server of [valid, expired, future]) server.close();
});

const sockets = trackSockets();
const trusted = Object.values(certs);

async function open(port: number): Promise<Socket> {
  const socket = connect(port, '127.0.0.1');
  await once(socket, 'connect');
  return socket;
}

async function check(
  port: number,
  host: string,
  { ca = trusted, signal = AbortSignal.timeout(5000) } = {},
) {
  return startTls(await open(port), host, { signal, ca });
}

test('a valid certificate passes, with its expiry date', async () => {
  valid.serverNames.length = 0;
  const result = await check(valid.port, 'site.test');

  if (!result.ok) throw new Error(result.failureReason);
  expect(result.certExpiresAt).toEqual(new Date('2126-01-01T00:00:00Z'));
  expect(result.ms).toBeGreaterThan(0);
  expect(valid.serverNames).toEqual(['site.test']);
  // The TCP socket was opened by the caller, but closes with the TLS one.
  result.socket.destroy();
  await sleep(20);
  expect(sockets[0]?.destroyed).toBe(true);
});

test('an expired certificate is cert_expired, with its expiry date', async () => {
  expect(await check(expired.port, 'site.test')).toEqual({
    ok: false,
    failureReason: 'cert_expired',
    certExpiresAt: new Date('2021-01-01T00:00:00Z'),
    ms: expect.any(Number) as number,
  });
});

test('a certificate for another name is cert_wrong_host', async () => {
  expect(await check(valid.port, 'other.test')).toMatchObject({
    ok: false,
    failureReason: 'cert_wrong_host',
    certExpiresAt: new Date('2126-01-01T00:00:00Z'),
  });
});

test('a self-signed certificate is cert_untrusted', async () => {
  const signal = AbortSignal.timeout(5000);
  const socket = await open(valid.port);
  expect(await startTls(socket, 'site.test', { signal })).toMatchObject({
    ok: false,
    failureReason: 'cert_untrusted',
    certExpiresAt: new Date('2126-01-01T00:00:00Z'),
  });
});

test('a certificate that is not valid yet is cert_untrusted', async () => {
  expect(await check(future.port, 'site.test')).toMatchObject({
    ok: false,
    failureReason: 'cert_untrusted',
  });
});

test('an IP is checked against the certificate, with no SNI', async () => {
  valid.serverNames.length = 0;
  const result = await check(valid.port, '127.0.0.1');
  if (!result.ok) throw new Error(result.failureReason);
  result.socket.destroy();

  expect(await check(valid.port, '127.0.0.2')).toMatchObject({
    ok: false,
    failureReason: 'cert_wrong_host',
  });
  expect(valid.serverNames).toEqual([]);
});

test('a final dot in the name is not sent in SNI', async () => {
  valid.serverNames.length = 0;
  const result = await check(valid.port, 'site.test.');
  if (!result.ok) throw new Error(result.failureReason);
  result.socket.destroy();
  expect(valid.serverNames).toEqual(['site.test']);
});

// Runs a plain TCP server that treats each connection the given way.
async function withTcpServer(
  onConnection: (socket: Socket) => void,
  run: (port: number) => Promise<void>,
) {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    onConnection(socket);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run((server.address() as AddressInfo).port);
  } finally {
    server.close();
  }
}

test.each([
  ['does not speak TLS', (socket: Socket) => socket.end('hello\r\n')],
  ['hangs up', (socket: Socket) => socket.destroy()],
  ['resets', (socket: Socket) => socket.resetAndDestroy()],
])('a server that %s is tls_failed', async (_, onConnection) => {
  // Waits for the client's first message, so it is surely in the handshake.
  const afterHello = (socket: Socket) =>
    socket.once('data', () => onConnection(socket));

  await withTcpServer(afterHello, async (port) => {
    expect(await check(port, 'site.test')).toMatchObject({
      ok: false,
      failureReason: 'tls_failed',
      certExpiresAt: null,
    });
  });
});

test('a silent handshake is tls_timeout at the deadline', async () => {
  await withTcpServer(
    (socket) => socket.resume(),
    async (port) => {
      const signal = AbortSignal.timeout(300);
      const result = await check(port, 'site.test', { signal });

      expect(result).toMatchObject({
        ok: false,
        failureReason: 'tls_timeout',
        certExpiresAt: null,
      });
      expect(result.ms).toBeGreaterThan(250);
      expect(result.ms).toBeLessThan(600);
    },
  );
});

test('a deadline that has already passed is tls_timeout', async () => {
  const signal = AbortSignal.abort();
  expect(await check(valid.port, 'site.test', { signal })).toMatchObject({
    ok: false,
    failureReason: 'tls_timeout',
  });
});
