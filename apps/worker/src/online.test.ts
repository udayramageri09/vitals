import type { ProbeInput, ProbeResult } from '@vitals/probe';
import { afterEach, expect, test, vi } from 'vitest';
import {
  startDnsServer,
  type Zone,
} from '../../../packages/probe/test/dns-server.ts';
import { startHttpServer } from '../../../packages/probe/test/http-server.ts';
import { localProbe } from '../test/local-probe.ts';
import { createOnlineTest } from './online.ts';

const cleanUps: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0)) await cleanUp();
});

/** A local site. Without a status, it accepts requests but never answers. */
async function startSite(status?: number) {
  const site = await startHttpServer((_request, response) => {
    if (status) response.writeHead(status).end();
  });
  cleanUps.push(() => site.close());
  return { ...site, url: `http://127.0.0.1:${site.port}/` };
}
/** Nothing listens on port 1, so connections are refused. */
const REFUSED = 'http://127.0.0.1:1/';

function createTest(
  urls: string[],
  options: { limitMs?: number; dnsServers?: string[] } = {},
) {
  const { limitMs, dnsServers } = options;
  const log = { info: vi.fn(), error: vi.fn() };
  const probeWith = vi.fn((input: ProbeInput) =>
    localProbe(input, { dnsServers }),
  );
  const isOnline = createOnlineTest({ urls, probe: probeWith, log, limitMs });
  return { isOnline, log, probe: probeWith };
}

test.each([200, 204, 301, 403, 404, 500, 503])(
  'HTTP %i from one site means online',
  async (status) => {
    const site = await startSite(status);

    expect(await createTest([REFUSED, site.url]).isOnline()).toBe(true);
    expect(await createTest([site.url, REFUSED]).isOnline()).toBe(true);
  },
);

test('no answer from any site means offline', async () => {
  const silent = await startSite();
  const { isOnline } = createTest([REFUSED, silent.url], { limitMs: 200 });

  expect(await isOnline()).toBe(false);
});

test('a silent site does not hold up the answer of the other one', async () => {
  const silent = await startSite();
  const site = await startSite(200);
  const start = performance.now();

  expect(await createTest([silent.url, site.url]).isOnline()).toBe(true);
  expect(performance.now() - start).toBeLessThan(2000);
});

test('it ends in time even if the probe does not', async () => {
  const isOnline = createOnlineTest({
    urls: [REFUSED],
    probe: () => new Promise<ProbeResult>(() => {}),
    log: { info: vi.fn(), error: vi.fn() },
    limitMs: 100,
  });

  expect(await isOnline()).toBe(false);
});

/** The site works. Only the DNS server decides if its name is found. */
async function testWithDns(zone: Zone, limitMs?: number) {
  const site = await startSite(200);
  const dns = await startDnsServer(zone);
  cleanUps.push(() => dns.close());
  const url = `http://online.test:${site.port}/`;
  return { ...createTest([url], { limitMs, dnsServers: [dns.address] }), dns };
}

test('with a working DNS server, a real name means online', async () => {
  const { isOnline } = await testWithDns({
    'online.test': { A: ['127.0.0.1'] },
  });

  expect(await isOnline()).toBe(true);
});

test.each<[string, Zone]>([
  ['fails', { 'online.test': { A: 'servfail', AAAA: 'servfail' } }],
  ['does not reply', { 'online.test': { A: 'silent', AAAA: 'silent' } }],
  ['does not know the name', {}],
])('offline if our DNS server %s, although the site works', async (_, zone) => {
  const { isOnline } = await testWithDns(zone, 1000);

  expect(await isOnline()).toBe(false);
});

test('one lost DNS packet does not mean offline', async () => {
  const zone: Zone = { 'online.test': { A: 'silent' } };
  const { isOnline, dns } = await testWithDns(zone);

  const answer = isOnline();
  await expect.poll(() => dns.queries).toContain('A online.test');
  zone['online.test'] = { A: ['127.0.0.1'] };

  // The retry comes after 1 to 2 s, within the real limit of 5 s.
  expect(await answer).toBe(true);
  const sent = dns.queries.filter((query) => query === 'A online.test');
  expect(sent.length).toBeGreaterThan(1);
}, 10_000);

test('many failures at once share one test', async () => {
  const site = await startSite(200);
  const { isOnline } = createTest([site.url]);

  const answers = await Promise.all(Array.from({ length: 1000 }, isOnline));

  expect(answers.every(Boolean)).toBe(true);
  expect(site.paths).toHaveLength(1);
});

test('a finished answer is never used again', async () => {
  const site = await startSite(200);
  const { isOnline } = createTest([site.url], { limitMs: 500 });
  expect(await isOnline()).toBe(true);

  site.close();

  expect(await isOnline()).toBe(false);
  expect(site.paths).toHaveLength(1);
});

test('logs once when offline, and once when online again', async () => {
  let statusCode: number | null = null;
  const log = { info: vi.fn(), error: vi.fn() };
  const isOnline = createOnlineTest({
    urls: ['https://user:secret@a.test/path', 'https://b.test/'],
    probe: () => Promise.resolve({ statusCode } as ProbeResult),
    log,
  });

  await isOnline();
  await isOnline();
  expect(log.error.mock.calls).toEqual([
    [expect.stringContaining('no answer from a.test, b.test.')],
  ]);
  expect(log.info).not.toHaveBeenCalled();

  statusCode = 200;
  await isOnline();
  await isOnline();
  expect(log.error).toHaveBeenCalledTimes(1);
  expect(log.info.mock.calls).toEqual([['Vitals is online again.']]);
});
