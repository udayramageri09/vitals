import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { startDnsServer } from '../test/dns-server.ts';
import { resolveHost } from './dns.ts';

let server: Awaited<ReturnType<typeof startDnsServer>>;

beforeAll(async () => {
  server = await startDnsServer({
    'both.test': { A: ['192.0.2.1', '192.0.2.2'], AAAA: ['2001:db8::1'] },
    'ipv6-only.test': { AAAA: ['2001:db8::1'] },
    'no-address.test': {},
    'alias-ipv6.test': { CNAME: 'ipv6-only.test' },
    'alias-empty.test': { CNAME: 'no-address.test' },
    'broken.test': { A: 'servfail' },
    'silent.test': { A: 'silent' },
    'silent-ipv6.test': { AAAA: 'silent' },
  });
});
beforeEach(() => {
  server.queries.length = 0;
});
afterAll(() => server.close());

function resolve(host: string, signal = AbortSignal.timeout(5000)) {
  return resolveHost(host, { signal, dnsServers: [server.address] });
}

test('a name with IPv4 returns every IPv4 address and skips IPv6', async () => {
  expect(await resolve('both.test')).toEqual({
    ok: true,
    addresses: ['192.0.2.1', '192.0.2.2'],
    ms: expect.any(Number) as number,
  });
  expect(server.queries).toEqual(['A both.test']);
});

test('a name with only IPv6 returns its IPv6 address', async () => {
  expect(await resolve('ipv6-only.test')).toMatchObject({
    ok: true,
    addresses: ['2001:db8::1'],
  });
  expect(server.queries).toEqual(['A ipv6-only.test', 'AAAA ipv6-only.test']);
});

test('a name with no address is dns_not_found after both lookups', async () => {
  expect(await resolve('no-address.test')).toMatchObject({
    ok: false,
    failureReason: 'dns_not_found',
  });
  expect(server.queries).toEqual(['A no-address.test', 'AAAA no-address.test']);
});

test('an alias with only IPv6 returns the IPv6 address', async () => {
  expect(await resolve('alias-ipv6.test')).toMatchObject({
    ok: true,
    addresses: ['2001:db8::1'],
  });
  expect(server.queries).toEqual(['A alias-ipv6.test', 'AAAA alias-ipv6.test']);
});

test('an alias with no address at all is dns_not_found', async () => {
  expect(await resolve('alias-empty.test')).toMatchObject({
    ok: false,
    failureReason: 'dns_not_found',
  });
  expect(server.queries).toEqual([
    'A alias-empty.test',
    'AAAA alias-empty.test',
  ]);
});

test('a name that does not exist is dns_not_found with no IPv6 lookup', async () => {
  expect(await resolve('missing.test')).toEqual({
    ok: false,
    failureReason: 'dns_not_found',
    ms: expect.any(Number) as number,
  });
  expect(server.queries).toEqual(['A missing.test']);
});

test('an impossible name is dns_not_found without asking the server', async () => {
  expect(await resolve('a..test')).toMatchObject({
    ok: false,
    failureReason: 'dns_not_found',
  });
  expect(server.queries).toEqual([]);
});

test('a server error is dns_failed, asked once', async () => {
  expect(await resolve('broken.test')).toMatchObject({
    ok: false,
    failureReason: 'dns_failed',
  });
  expect(server.queries).toEqual(['A broken.test']);
});

// The first retry goes out after 1 or 2 seconds (see dns.ts), so wait for the
// retry itself, not a fixed time, and only then reach the deadline. This shows
// that a retry doesn't end the wait early, and that the deadline still does.
test.each([
  ['silent.test', 'A silent.test'],
  ['silent-ipv6.test', 'AAAA silent-ipv6.test'],
])(
  'no answer for %s is dns_timeout at the deadline, after a retry',
  async (host, query) => {
    const deadline = new AbortController();
    let done = false;
    const lookup = resolve(host, deadline.signal).finally(() => {
      done = true;
    });
    await vi.waitFor(
      () => {
        const sent = server.queries.filter((received) => received === query);
        expect(sent.length).toBeGreaterThan(1);
      },
      { timeout: 4000, interval: 10 },
    );
    expect(done).toBe(false);

    const abortedAt = performance.now();
    deadline.abort();
    const result = await lookup;

    expect(result).toMatchObject({ ok: false, failureReason: 'dns_timeout' });
    // The wait before the retry is counted. A retry never goes out sooner.
    expect(result.ms).toBeGreaterThan(950);
    // The library's next try is at least a second away, so this end came from
    // the deadline.
    expect(performance.now() - abortedAt).toBeLessThan(500);
  },
);

test('a deadline that has already passed starts no lookup', async () => {
  expect(await resolve('both.test', AbortSignal.abort())).toMatchObject({
    ok: false,
    failureReason: 'dns_timeout',
  });
  expect(server.queries).toEqual([]);
});

test.each(['192.0.2.1', '2001:db8::1'])(
  'the IP target %s needs no lookup, so ms is null',
  async (ip) => {
    expect(await resolve(ip)).toEqual({ ok: true, addresses: [ip], ms: null });
    expect(server.queries).toEqual([]);
  },
);
