import { once } from 'node:events';
import type { IncomingMessage, RequestListener } from 'node:http';
import { connect } from 'node:net';
import { expect, test } from 'vitest';
import { startHttpServer } from '../test/http-server.ts';
import { trackSockets } from '../test/track-sockets.ts';
import { hostHeader, requestHead } from './http.ts';

const sockets = trackSockets();

// Starts a server, sends it one request and stops it.
async function get(
  handler: RequestListener,
  { signal = AbortSignal.timeout(5000), path = '/' } = {},
) {
  const server = await startHttpServer(handler);
  try {
    const socket = connect(server.port, '127.0.0.1');
    await once(socket, 'connect');
    const target = { host: 'site.test', port: 80, secure: false, path };
    const result = await requestHead(socket, target, { signal });
    // Closed by requestHead itself, not by the end of the test.
    expect(socket.destroyed).toBe(true);
    return result;
  } finally {
    server.close();
  }
}

test('sends one GET with our User-Agent and returns the status', async () => {
  const requests: IncomingMessage[] = [];
  const result = await get(
    (request, response) => {
      requests.push(request);
      response.writeHead(204).end();
    },
    { path: '/health?full=1' },
  );

  expect(result).toEqual({
    ok: true,
    statusCode: 204,
    location: null,
    ms: expect.any(Number) as number,
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ method: 'GET', url: '/health?full=1' });
  expect(requests[0]?.headers).toEqual({
    host: 'site.test',
    'user-agent': 'Vitals uptime monitor',
    accept: '*/*',
    connection: 'close',
  });
  expect(sockets).toHaveLength(1);
});

test('does not wait for a body that never ends', async () => {
  const result = await get((_, response) => {
    response.writeHead(200);
    response.write('first part');
  });
  expect(result).toMatchObject({ ok: true, statusCode: 200 });
  expect(result.ms).toBeLessThan(1000);
});

test('waits for the final status after early hints', async () => {
  const result = await get((_, response) => {
    response.writeEarlyHints({ link: '</style.css>; rel=preload' });
    response.writeHead(200).end();
  });
  expect(result).toMatchObject({ ok: true, statusCode: 200 });
});

test('reads a redirect address that is raw UTF-8', async () => {
  const result = await get((request) => {
    request.socket.end(
      'HTTP/1.1 302 Found\r\nLocation: /café\r\nContent-Length: 0\r\n\r\n',
    );
  });
  expect(result).toMatchObject({ statusCode: 302, location: '/café' });
});

test('ms includes the time a slow server takes', async () => {
  const result = await get((_, response) => {
    setTimeout(() => response.end(), 200);
  });
  expect(result).toMatchObject({ ok: true, statusCode: 200 });
  expect(result.ms).toBeGreaterThan(180);
});

test('no response is http_timeout at the deadline', async () => {
  const signal = AbortSignal.timeout(300);
  const result = await get(() => {}, { signal });

  expect(result).toMatchObject({ ok: false, failureReason: 'http_timeout' });
  expect(result.ms).toBeGreaterThan(250);
  expect(result.ms).toBeLessThan(600);
});

test('a deadline that has already passed sends nothing', async () => {
  let requests = 0;
  const result = await get(() => requests++, { signal: AbortSignal.abort() });
  expect(result).toMatchObject({ ok: false, failureReason: 'http_timeout' });
  expect(requests).toBe(0);
});

test.each<[string, RequestListener]>([
  ['closes without answering', (request) => request.socket.destroy()],
  ['does not speak HTTP', (request) => request.socket.end('hello\r\n\r\n')],
])('a server that %s is http_failed', async (_, handler) => {
  expect(await get(handler)).toMatchObject({
    ok: false,
    failureReason: 'http_failed',
  });
});

test.each([
  ['site.test', 80, false, 'site.test'],
  ['site.test', 443, true, 'site.test'],
  ['site.test', 443, false, 'site.test:443'],
  ['::1', 8080, false, '[::1]:8080'],
])('Host for %s port %i, secure %s, is %s', (host, port, secure, expected) => {
  expect(hostHeader({ host, port, secure, path: '/' })).toBe(expected);
});
