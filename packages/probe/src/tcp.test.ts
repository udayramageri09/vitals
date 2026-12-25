import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import {
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from 'vitest';
import { startSilentServer } from '../test/silent-server.ts';
import { connectTcp } from './tcp.ts';

// Loopback addresses. Only 127.0.0.1 has a working server; on the same port,
// 127.0.0.2 refuses and 127.0.0.3 never answers.
const working = '127.0.0.1';
const refused = '127.0.0.2';
const silent = '127.0.0.3';

let server: Server;
let silentServer: Awaited<ReturnType<typeof startSilentServer>>;
let port: number;

beforeAll(async () => {
  server = createServer().listen(0, working);
  await once(server, 'listening');
  port = (server.address() as AddressInfo).port;
  silentServer = await startSilentServer(silent, port);
});
afterAll(async () => {
  server.close();
  await silentServer.close();
});

// Node announces every client socket it creates, so none can be missed.
let sockets: Socket[] = [];
const record = (message: unknown) => {
  sockets.push((message as { socket: Socket }).socket);
};
beforeEach(() => {
  sockets = [];
  subscribe('net.client.socket', record);
});
afterEach(() => {
  unsubscribe('net.client.socket', record);
  // Every test must leave its sockets closed.
  expect(sockets.filter((socket) => !socket.destroyed)).toEqual([]);
});

function connectWithin(timeoutMs: number, addresses: string[]) {
  return connectTcp(addresses, port, {
    signal: AbortSignal.timeout(timeoutMs),
    endsAt: performance.now() + timeoutMs,
  });
}

test('connects, and the server sees the socket close', async () => {
  const accepted = once(server, 'connection') as Promise<[Socket]>;
  const result = await connectWithin(5000, [working]);

  if (!result.ok) throw new Error(result.failureReason);
  expect(result.socket.remoteAddress).toBe(working);
  expect(result.ms).toBeGreaterThan(0);

  const [serverSide] = await accepted;
  serverSide.resume();
  result.socket.destroy();
  await once(serverSide, 'close');
  expect(sockets).toHaveLength(1);
});

test('a closed port is connection_refused', async () => {
  expect(await connectWithin(5000, [refused])).toEqual({
    ok: false,
    failureReason: 'connection_refused',
    ms: expect.any(Number) as number,
  });
  expect(sockets).toHaveLength(1);
});

test('an address with no route is connection_failed', async () => {
  // Linux refuses to open a TCP connection to the broadcast address.
  expect(await connectWithin(5000, ['255.255.255.255'])).toMatchObject({
    ok: false,
    failureReason: 'connection_failed',
  });
});

test('a server that never answers is tcp_timeout at the deadline', async () => {
  const result = await connectWithin(300, [silent]);

  expect(result).toMatchObject({ ok: false, failureReason: 'tcp_timeout' });
  expect(result.ms).toBeGreaterThan(280);
  expect(result.ms).toBeLessThan(600);
  expect(sockets).toHaveLength(1);
});

test('a refused first IP falls back to the second', async () => {
  const result = await connectWithin(5000, [refused, working]);

  if (!result.ok) throw new Error(result.failureReason);
  expect(result.socket.remoteAddress).toBe(working);
  expect(sockets).toHaveLength(2);
  expect(sockets[0]?.destroyed).toBe(true);
  result.socket.destroy();
});

test('a silent first IP uses only its share, and ms includes it', async () => {
  const result = await connectWithin(1000, [silent, working]);

  if (!result.ok) throw new Error(result.failureReason);
  expect(result.socket.remoteAddress).toBe(working);
  expect(result.ms).toBeGreaterThan(480);
  expect(result.ms).toBeLessThan(900);
  expect(sockets[0]?.destroyed).toBe(true);
  result.socket.destroy();
});

test('reports the last failure when every IP fails', async () => {
  expect(await connectWithin(400, [silent, refused])).toMatchObject({
    ok: false,
    failureReason: 'connection_refused',
  });
  expect(sockets).toHaveLength(2);
});

test('tries at most 3 IPs', async () => {
  const addresses = [refused, refused, refused, working];
  expect(await connectWithin(5000, addresses)).toMatchObject({
    ok: false,
    failureReason: 'connection_refused',
  });
  expect(sockets).toHaveLength(3);
});

test('a deadline that has already passed opens no socket', async () => {
  const signal = AbortSignal.abort();
  const options = { signal, endsAt: performance.now() };
  expect(await connectTcp([working], port, options)).toMatchObject({
    ok: false,
    failureReason: 'tcp_timeout',
  });
  expect(sockets).toHaveLength(0);
});

test('a reset after connecting does not crash the process', async () => {
  const accepted = once(server, 'connection') as Promise<[Socket]>;
  const result = await connectWithin(5000, [working]);

  if (!result.ok) throw new Error(result.failureReason);
  const [serverSide] = await accepted;
  serverSide.resetAndDestroy();
  await sleep(50);
  expect(result.socket.errored).toMatchObject({ code: 'ECONNRESET' });
});

test('refuses a hostname, which would be looked up again', async () => {
  await expect(connectWithin(5000, ['localhost'])).rejects.toThrow(TypeError);
  expect(sockets).toHaveLength(0);
});
