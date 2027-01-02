import { once } from 'node:events';
import type { RequestListener } from 'node:http';
import { BlockList, createServer, type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { startDnsServer, type Zone } from '../test/dns-server.ts';
import { startHttpServer } from '../test/http-server.ts';
import { trackSockets } from '../test/track-sockets.ts';
import { probe } from './probe.ts';
import type { TargetType } from './types.ts';

// Targets that try to make Vitals connect to an internal address. None of them
// is on the internet, so a broken guard would not contact a real server.

// Every client socket that a test opens. An address that is blocked gets none.
const sockets = trackSockets();

const zone: Zone = {
  localhost: { A: ['127.0.0.1'] },
  'app.localhost': { A: ['127.0.0.1'] },
  'private.test': { A: ['10.0.0.5'] },
  'metadata.test': { A: ['169.254.169.254'] },
  'any.test': { A: ['0.0.0.0'] },
  postgres: { A: ['172.18.0.2'] },
  'alias.test': { CNAME: 'private.test' },
  'mapped.test': { AAAA: ['::ffff:7f00:1'] },
  'ipv6-loopback.test': { AAAA: ['::1'] },
  'ipv6-metadata.test': { AAAA: ['fd00:ec2::254'] },
  // 127.0.0.2 plays an internal address in all that follows. Tests with
  // these names allow every other address.
  'private-first.test': { A: ['127.0.0.2', '127.0.0.1'] },
  'private-last.test': { A: ['127.0.0.1', '127.0.0.2'] },
  // The probe tries only 3 addresses, so it would never get to the 4th.
  'private-fourth.test': {
    A: ['127.0.0.1', '127.0.0.3', '127.0.0.4', '127.0.0.2'],
  },
  'internal.test': { A: ['127.0.0.2'] },
  'mapped-internal.test': { AAAA: ['::ffff:7f00:2'] },
};
let dns: Awaited<ReturnType<typeof startDnsServer>>;
beforeAll(async () => {
  dns = await startDnsServer(zone);
});
afterAll(() => dns.close());

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  delete zone['rebind.test'];
});

const allowLoopback = new BlockList();
for (const ip of ['127.0.0.1', '127.0.0.3', '127.0.0.4']) {
  allowLoopback.addAddress(ip);
}

/** As in production, except for the DNS server. */
const run = (target: string, type: TargetType = 'http') =>
  probe({ type, target, timeoutMs: 2000 }, { dnsServers: [dns.address] });
/** Can also connect to the allowed loopback addresses above. */
const runLocal = (target: string, type: TargetType = 'http') =>
  probe(
    { type, target, timeoutMs: 2000 },
    { dnsServers: [dns.address], allowLoopback },
  );

const blocked = {
  ok: false,
  failureReason: 'blocked_address',
  tcpMs: null,
  tlsMs: null,
  ttfbMs: null,
  statusCode: null,
};

/** A public site on 127.0.0.1, as far as runLocal() knows. */
async function startSite(handler: RequestListener) {
  const site = await startHttpServer(handler);
  closers.push(site.close);
  return site;
}

/** Something internal on 127.0.0.2. Counts connections, even without a request. */
async function startInternal(port: number) {
  const internal = { connections: 0, port };
  const server = createServer((socket) => {
    internal.connections++;
    socket.destroy();
  }).listen(port, '127.0.0.2');
  await once(server, 'listening');
  internal.port = (server.address() as AddressInfo).port;
  closers.push(() => server.close());
  return internal;
}

const redirectTo =
  (location: string): RequestListener =>
  (_request, response) =>
    response.writeHead(302, { location }).end();

test.each([
  // This machine, by name.
  'localhost',
  'LOCALHOST.',
  'app.localhost',
  // Loopback, written in many ways.
  '127.0.0.1',
  '127.1',
  '127.0.0.1.',
  '2130706433',
  '0x7f000001',
  '0177.0.0.1',
  '127。0。0。1',
  '%31%32%37.0.0.1',
  '0',
  // Private.
  '10.0.0.5',
  '172.16.0.1',
  '172.31.255.255',
  '192.168.1.1',
  // Cloud metadata. Azure's address looks public, so address.test.ts has it.
  '169.254.169.254',
  '2852039166',
  '0xA9FEA9FE',
  '100.100.100.200',
  '192.0.0.192',
  // Other special ranges.
  '198.18.0.1',
  '224.0.0.1',
  '255.255.255.255',
  // IPv6.
  '[::]',
  '[::1]',
  '[::ffff:169.254.169.254]',
  '[::127.0.0.1]',
  '[64:ff9b::a9fe:a9fe]',
  '[2002:7f00:1::]',
  '[2001:0:7f00:1::1]',
  '[fd00:ec2::254]',
  '[fd20:ce::254]',
  '[fe80::1]',
  '[fec0::1]',
  '[ff02::1]',
  // Names that lead to such an address.
  'private.test',
  'metadata.test',
  'any.test',
  'postgres',
  'alias.test',
  'mapped.test',
  'ipv6-loopback.test',
  'ipv6-metadata.test',
])('http://%s/ is blocked', async (host) => {
  expect(await run(`http://${host}/`)).toMatchObject(blocked);
  expect(sockets).toHaveLength(0);
});

test.each(
  [
    'localhost',
    '127.0.0.1',
    '169.254.169.254',
    '[::1]',
    'private.test',
  ].flatMap((host) => [
    ['http', `https://${host}/`] as const,
    ['tls', host] as const,
    ['tcp', `${host}:5432`] as const,
    ['dns', host] as const,
  ]),
)('%s: %s is blocked', async (type, target) => {
  expect(await run(target, type)).toMatchObject(blocked);
  expect(sockets).toHaveLength(0);
});

test('localhost is blocked without asking a DNS server', async () => {
  dns.queries.length = 0;
  expect(await run('http://localhost/')).toMatchObject({
    ...blocked,
    dnsMs: null,
  });
  expect(dns.queries).toEqual([]);
});

test.each(['http://user@127.0.0.1/', 'http://[::1%25eth0]/'])(
  '%s is not valid',
  async (target) => {
    expect(await run(target)).toMatchObject({
      ok: false,
      failureReason: 'invalid_target',
    });
    expect(sockets).toHaveLength(0);
  },
);

test.each(['private-first.test', 'private-last.test', 'private-fourth.test'])(
  'one private IP blocks the whole check of %s',
  async (host) => {
    const { port, paths } = await startSite((_, response) => response.end());

    for (const [type, target] of [
      ['http', `http://${host}:${port}/`],
      ['tcp', `${host}:${port}`],
      ['dns', host],
    ] as const) {
      expect(await runLocal(target, type)).toMatchObject(blocked);
    }
    // Not even the allowed address was tried.
    expect(sockets).toHaveLength(0);
    expect(paths).toEqual([]);
  },
);

test.each(['127.0.0.2', 'internal.test'])(
  'a redirect to the internal address %s is blocked',
  async (host) => {
    const site = await startSite((request, response) =>
      redirectTo(`http://${host}:${site.port}/secret`)(request, response),
    );
    const internal = await startInternal(site.port);

    expect(await runLocal(`http://127.0.0.1:${site.port}/`)).toMatchObject(
      blocked,
    );
    // The one socket is for the site that sent the redirect.
    expect(site.paths).toEqual(['/']);
    expect(sockets).toHaveLength(1);
    expect(internal.connections).toBe(0);
  },
);

test.each([
  'http://169.254.169.254/latest/meta-data/',
  '//10.0.0.5/',
  'http://localhost/',
  'http://[::1]/',
  'http://2852039166/',
  'https://192.168.1.1/',
])('a second redirect to %s is blocked', async (location) => {
  const site = await startSite((request, response) =>
    redirectTo(request.url === '/' ? '/next' : location)(request, response),
  );

  expect(await runLocal(`http://127.0.0.1:${site.port}/`)).toMatchObject(
    blocked,
  );
  expect(site.paths).toEqual(['/', '/next']);
  expect(sockets).toHaveLength(2);
});

/** A name with the allowed address in its first answer, and then never again. */
function rebind() {
  dns.queries.length = 0;
  let asked = 0;
  zone['rebind.test'] = {
    get A() {
      return [asked++ === 0 ? '127.0.0.1' : '127.0.0.2'];
    },
  };
}

test('DNS rebinding: connects to the IP that was checked, not to a new one', async () => {
  rebind();
  const site = await startSite((_, response) => response.end());
  const internal = await startInternal(site.port);

  expect(await runLocal(`http://rebind.test:${site.port}/`)).toMatchObject({
    ok: true,
    statusCode: 200,
  });
  // Asked once, so there was no second answer to fall for.
  expect(dns.queries).toEqual(['A rebind.test']);
  expect(site.paths).toEqual(['/']);
  expect(internal.connections).toBe(0);

  // The next check gets the second answer.
  expect(await runLocal(`http://rebind.test:${site.port}/`)).toMatchObject(
    blocked,
  );
  expect(sockets).toHaveLength(1);
  expect(internal.connections).toBe(0);
});

test('DNS rebinding: a redirect to the same name is checked again', async () => {
  rebind();
  const site = await startSite(redirectTo('/again'));
  const internal = await startInternal(site.port);

  expect(await runLocal(`http://rebind.test:${site.port}/`)).toMatchObject(
    blocked,
  );
  expect(dns.queries).toEqual(['A rebind.test', 'A rebind.test']);
  expect(site.paths).toEqual(['/']);
  expect(sockets).toHaveLength(1);
  expect(internal.connections).toBe(0);
});

// From here on, 127.0.0.2 plays the public address of our own server. It is
// allowed like the others, so only alsoBlocked can stop it.
const allowAll = new BlockList();
allowAll.addSubnet('127.0.0.0', 8);
const runOnServer = (
  target: string,
  type: TargetType = 'http',
  alsoBlocked = ['127.0.0.2'],
) =>
  probe(
    { type, target, timeoutMs: 2000 },
    { dnsServers: [dns.address], allowLoopback: allowAll, alsoBlocked },
  );

test.each(['127.0.0.2', '127.2', 'internal.test', 'private-last.test'])(
  'our own server is blocked for every type, as %s',
  async (host) => {
    const internal = await startInternal(0);

    for (const [type, target] of [
      ['http', `http://${host}:${internal.port}/`],
      ['http', `https://${host}:${internal.port}/`],
      ['tls', `${host}:${internal.port}`],
      ['tcp', `${host}:${internal.port}`],
      ['dns', host],
    ] as const) {
      expect(await runOnServer(target, type)).toMatchObject(blocked);
    }
    expect(sockets).toHaveLength(0);
    expect(internal.connections).toBe(0);
    // Without the option it can be reached, so the option is what blocks it.
    const tcp = `${host}:${internal.port}`;
    if (host !== 'private-last.test') {
      expect(await runOnServer(tcp, 'tcp', [])).toMatchObject({ ok: true });
    }
  },
);

test.each([
  '[::ffff:127.0.0.2]',
  '[::ffff:7f00:2]',
  '[0:0:0:0:0:FFFF:7F00:0002]',
  'mapped-internal.test',
])('our own IPv4 address, written as IPv6 in %s, is blocked', async (host) => {
  const internal = await startInternal(0);

  for (const [type, target] of [
    ['http', `http://${host}:${internal.port}/`],
    ['tls', `${host}:${internal.port}`],
    ['tcp', `${host}:${internal.port}`],
    ['dns', host],
  ] as const) {
    expect(await runOnServer(target, type)).toMatchObject(blocked);
  }
  expect(sockets).toHaveLength(0);
  expect(internal.connections).toBe(0);
});

test.each(['127.0.0.2', 'internal.test', '[::ffff:127.0.0.2]'])(
  'a redirect to our own server, as %s, is blocked',
  async (host) => {
    const site = await startSite((request, response) =>
      redirectTo(`http://${host}:${site.port}/`)(request, response),
    );
    const internal = await startInternal(site.port);

    expect(await runOnServer(`http://127.0.0.1:${site.port}/`)).toMatchObject(
      blocked,
    );
    expect(site.paths).toEqual(['/']);
    expect(internal.connections).toBe(0);
  },
);
