import { readFileSync } from 'node:fs';
import type { RequestListener } from 'node:http';
import { BlockList } from 'node:net';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { startDnsServer } from '../test/dns-server.ts';
import { startHttpServer } from '../test/http-server.ts';
import { startSilentServer } from '../test/silent-server.ts';
import { certs } from '../test/tls-server.ts';
import { trackSockets } from '../test/track-sockets.ts';
import { probe } from './probe.ts';
import type { TargetType } from './types.ts';

// Like certs.valid, but expires in 2100 instead of 2126. Its name (CN) must be
// different, or OpenSSL can take one of the others for its issuer.
const soonerCert = readFileSync(
  new URL('../test/certs/sooner.pem', import.meta.url),
  'utf8',
);
const ca = [...Object.values(certs), soonerCert];

const sockets = trackSockets();
const allowLoopback = new BlockList();
allowLoopback.addSubnet('127.0.0.0', 8);

let dns: Awaited<ReturnType<typeof startDnsServer>>;
beforeAll(async () => {
  dns = await startDnsServer({
    'site.test': { A: ['127.0.0.1'] },
    // 127.0.0.2 has no server, so it refuses every connection.
    'fallback.test': { A: ['127.0.0.2', '127.0.0.1'] },
    'refused.test': { A: ['127.0.0.2'] },
    'silent-dns.test': { A: 'silent' },
  });
});
afterAll(() => dns.close());

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});
async function serve(handler: RequestListener, cert?: string) {
  const server = await startHttpServer(handler, cert);
  closers.push(server.close);
  return server;
}

const okHandler: RequestListener = (_, response) => response.end('hello');
const redirectTo =
  (location: string, status = 302): RequestListener =>
  (_, response) =>
    response.writeHead(status, { location }).end();

function run(target: string, type: TargetType = 'http', timeoutMs = 5000) {
  return probe(
    { type, target, timeoutMs },
    { dnsServers: [dns.address], ca, allowLoopback },
  );
}

const ms = expect.any(Number) as number;
const notReached = {
  dnsMs: null,
  tcpMs: null,
  tlsMs: null,
  ttfbMs: null,
  statusCode: null,
  certExpiresAt: null,
};

test('a working https site is up, with every stage', async () => {
  const { port } = await serve(okHandler, certs.valid);
  const before = Date.now();
  const result = await run(`https://site.test:${port}/`);

  expect(result).toEqual({
    startedAt: expect.any(Date) as Date,
    ok: true,
    failureReason: null,
    totalMs: ms,
    dnsMs: ms,
    tcpMs: ms,
    tlsMs: ms,
    ttfbMs: ms,
    statusCode: 200,
    certExpiresAt: new Date('2126-01-01T00:00:00Z'),
  });
  expect(result.startedAt.getTime()).toBeGreaterThanOrEqual(before);
  const { totalMs, dnsMs, tcpMs, tlsMs, ttfbMs } = result;
  for (const time of [totalMs, dnsMs, tcpMs, tlsMs, ttfbMs]) {
    expect(Number.isInteger(time)).toBe(true);
  }
});

test('http has no tls time, and an IP target no dns time', async () => {
  const { port } = await serve(okHandler);
  expect(await run(`http://127.0.0.1:${port}/`)).toMatchObject({
    ...notReached,
    ok: true,
    tcpMs: ms,
    ttfbMs: ms,
    statusCode: 200,
  });
});

test('each type stops after its own stage', async () => {
  const { port, paths } = await serve(okHandler, certs.valid);
  const dnsOnly = { ...notReached, ok: true, dnsMs: ms };

  expect(await run('site.test', 'dns')).toMatchObject(dnsOnly);
  expect(sockets).toHaveLength(0);
  expect(await run(`site.test:${port}`, 'tcp')).toMatchObject({
    ...dnsOnly,
    tcpMs: ms,
  });
  expect(await run(`site.test:${port}`, 'tls')).toMatchObject({
    ...dnsOnly,
    tcpMs: ms,
    tlsMs: ms,
    certExpiresAt: new Date('2126-01-01T00:00:00Z'),
  });
  expect(paths).toEqual([]);
});

test('an invalid target fails without using the network', async () => {
  dns.queries.length = 0;
  expect(await run('https://user:secret@site.test/')).toMatchObject({
    ...notReached,
    ok: false,
    failureReason: 'invalid_target',
    totalMs: ms,
  });
  expect(dns.queries).toEqual([]);
  expect(sockets).toHaveLength(0);
});

test('a name that does not exist is dns_not_found', async () => {
  expect(await run('https://missing.test/')).toMatchObject({
    ...notReached,
    ok: false,
    failureReason: 'dns_not_found',
    dnsMs: ms,
  });
});

test('a closed port is connection_refused', async () => {
  expect(await run('http://refused.test:9/')).toMatchObject({
    ...notReached,
    ok: false,
    failureReason: 'connection_refused',
    dnsMs: ms,
    tcpMs: ms,
  });
});

test('a failed first IP falls back to the second', async () => {
  const { port } = await serve(okHandler);
  expect(await run(`http://fallback.test:${port}/`)).toMatchObject({
    ok: true,
    statusCode: 200,
  });
  expect(sockets).toHaveLength(2);
});

test('an expired certificate is cert_expired, and no HTTP is sent', async () => {
  const { port, paths } = await serve(okHandler, certs.expired);
  expect(await run(`https://site.test:${port}/`)).toMatchObject({
    ok: false,
    failureReason: 'cert_expired',
    tlsMs: ms,
    ttfbMs: null,
    statusCode: null,
    certExpiresAt: new Date('2021-01-01T00:00:00Z'),
  });
  expect(paths).toEqual([]);
});

test('a slow response is up, with the wait in ttfbMs', async () => {
  const { port } = await serve((_, response) => {
    setTimeout(() => response.end(), 300);
  });
  const result = await run(`http://site.test:${port}/`);
  expect(result).toMatchObject({ ok: true, statusCode: 200 });
  expect(result.ttfbMs).toBeGreaterThan(280);
  expect(result.tcpMs).toBeLessThan(200);
});

test('each stage has its own timeout reason, at the deadline', async () => {
  const http = await serve(() => {});
  const silent = await startSilentServer('127.0.0.1');
  closers.push(() => void silent.close());

  const results = await Promise.all([
    run('silent-dns.test', 'dns', 400),
    run(`site.test:${silent.port}`, 'tcp', 400),
    run(`http://site.test:${http.port}/`, 'http', 400),
  ]);
  expect(results.map((result) => result.failureReason)).toEqual([
    'dns_timeout',
    'tcp_timeout',
    'http_timeout',
  ]);
  for (const { totalMs } of results) {
    expect(totalMs).toBeGreaterThan(380);
    expect(totalMs).toBeLessThan(800);
  }
});

test.each([
  [200, null],
  [204, null],
  [304, 'http_status'],
  [404, 'http_status'],
  [503, 'http_status'],
  // A redirect that doesn't say where to go.
  [302, 'bad_redirect'],
])('status %i gives the reason %s', async (statusCode, failureReason) => {
  const { port } = await serve((_, response) => {
    response.writeHead(statusCode).end();
  });
  expect(await run(`http://site.test:${port}/`)).toMatchObject({
    ok: failureReason === null,
    failureReason,
    statusCode,
  });
});

test.each([301, 302, 303, 307, 308])('follows a %i', async (status) => {
  const { port, paths } = await serve((request, response) => {
    if (request.url === '/docs/end?a=1') response.end();
    else redirectTo('end?a=1', status)(request, response);
  });
  expect(await run(`http://site.test:${port}/docs/start`)).toMatchObject({
    ok: true,
    statusCode: 200,
  });
  // The address was relative to the first page.
  expect(paths).toEqual(['/docs/start', '/docs/end?a=1']);
});

test('every hop is a new connection, and the last hop is reported', async () => {
  const last = await serve((_, response) => response.writeHead(404).end());
  const first = await serve((_, response) => {
    setTimeout(() => {
      response
        .writeHead(301, { location: `http://127.0.0.1:${last.port}/gone` })
        .end();
    }, 200);
  }, certs.valid);

  const result = await run(`https://site.test:${first.port}/`);
  expect(result).toMatchObject({
    failureReason: 'http_status',
    statusCode: 404,
    // The last hop is plain http to an IP: no DNS and no TLS.
    dnsMs: null,
    tlsMs: null,
    // But the certificate of the first hop is kept.
    certExpiresAt: new Date('2126-01-01T00:00:00Z'),
  });
  expect(result.ttfbMs).toBeLessThan(150);
  expect(result.totalMs).toBeGreaterThan(180);
  expect(last.paths).toEqual(['/gone']);
  expect(sockets).toHaveLength(2);
});

test.each([
  ['first', soonerCert, certs.valid],
  ['last', certs.valid, soonerCert],
])('keeps the earliest expiry when it is on the %s hop', async (_, a, b) => {
  const last = await serve(okHandler, b);
  const first = await serve(redirectTo(`https://site.test:${last.port}/`), a);

  const result = await run(`https://site.test:${first.port}/`);
  expect(result.ok).toBe(true);
  expect(result.certExpiresAt).toEqual(new Date('2100-01-01T00:00:00Z'));
});

test('a redirect loop is too_many_redirects after 5 redirects', async () => {
  const { port, paths } = await serve(redirectTo('/loop'));
  expect(await run(`http://site.test:${port}/`)).toMatchObject({
    ok: false,
    failureReason: 'too_many_redirects',
    statusCode: 302,
  });
  // The first request and 5 redirects.
  expect(paths).toHaveLength(6);
  expect(sockets).toHaveLength(6);
});

test('exactly 5 redirects are allowed', async () => {
  const { port } = await serve((request, response) => {
    const step = Number(request.url?.slice(1));
    if (step === 5) response.end();
    else redirectTo(`/${step + 1}`)(request, response);
  });
  expect(await run(`http://site.test:${port}/0`)).toMatchObject({ ok: true });
});

test('all redirects share one deadline', async () => {
  const { port } = await serve((request, response) => {
    setTimeout(() => redirectTo('/again')(request, response), 200);
  });
  const result = await run(`http://site.test:${port}/`, 'http', 500);
  expect(result).toMatchObject({ ok: false, failureReason: 'http_timeout' });
  expect(result.totalMs).toBeGreaterThan(480);
  expect(result.totalMs).toBeLessThan(900);
});

test.each([
  'ftp://site.test/',
  'http://user:secret@site.test/',
  'http://',
  'javascript:alert(1)',
])('a redirect to %s is bad_redirect', async (location) => {
  const { port } = await serve(redirectTo(location));
  expect(await run(`http://site.test:${port}/`)).toMatchObject({
    ok: false,
    failureReason: 'bad_redirect',
    statusCode: 302,
  });
  expect(sockets).toHaveLength(1);
});

test('a redirect to a missing name reports only the failed hop', async () => {
  const { port } = await serve(redirectTo('http://missing.test/'));
  expect(await run(`http://site.test:${port}/`)).toMatchObject({
    ...notReached,
    ok: false,
    failureReason: 'dns_not_found',
    dnsMs: ms,
  });
});
