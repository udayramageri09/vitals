import { setTimeout as sleep } from 'node:timers/promises';
import { createDb, type Db } from '@vitals/db';
import type { Response as ExpressResponse } from 'express';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { checkTestRedisUrl } from '../../worker/test/redis-url.ts';
import { connectTestRedis, resetRedis } from '../../worker/test/redis.ts';
import { startApp, type ErrorBody, type TestApp } from '../test/start-app.ts';
import type { AppOptions } from './app.ts';
import { connectLimitRedis } from './rate-limit.ts';
import { startSession } from './sessions.ts';

const db = createDb(testTarget().url);
const admin = connectTestRedis();
/** With the real settings, such as the short time limit. */
const redis = connectLimitRedis(checkTestRedisUrl(process.env.TEST_REDIS_URL));
const HIGH = { ip: 1000, signIn: 1000, user: 1000, changes: 1000 };
const apps: TestApp[] = [];

beforeEach(async () => {
  await admin.client('UNPAUSE');
  await resetRedis(admin);
  await resetDatabase(db);
  await vi.waitFor(() => expect(redis.status).toBe('ready'));
});
afterEach(() => {
  for (const app of apps.splice(0)) app.close();
});
afterAll(async () => {
  await resetRedis(admin);
  await admin.quit();
  redis.disconnect();
  await db.$disconnect();
});

async function start(
  perMinute: Partial<typeof HIGH>,
  options: Partial<AppOptions> = {},
) {
  const app = await startApp(db, {
    redis,
    perMinute: { ...HIGH, ...perMinute },
    ...options,
  });
  apps.push(app);
  return app;
}

/** The statuses of requests that are sent one after the other. */
async function statuses(count: number, ask: (i: number) => Promise<Response>) {
  const all: number[] = [];
  for (let i = 0; i < count; i++) all.push((await ask(i)).status);
  return all;
}
const from = (address: string) => ({
  headers: { 'x-forwarded-for': address },
});

async function signIn(login: string): Promise<string> {
  const { id } = await db.user.create({
    data: { githubId: BigInt(login.length), login },
  });
  const cookie = vi.fn<(name: string, value: string) => void>();
  await startSession(db, { cookie } as unknown as ExpressResponse, id);
  return cookie.mock.calls[0]!.join('=').split('=').slice(0, 2).join('=');
}

test('over the limit is a 429 in our format, with the right Retry-After', async () => {
  // One token comes back every 10 s.
  const app = await start({ ip: 6 });

  expect(await statuses(6, () => app.request('/nothing'))).toEqual(
    Array(6).fill(404),
  );
  const refused = await app.request('/nothing');

  expect(refused.status).toBe(429);
  expect(refused.headers.get('retry-after')).toBe('10');
  const body = (await refused.json()) as ErrorBody;
  expect(body).toEqual({
    error: {
      code: 'rate_limited',
      message: 'Too many requests. Try again in 10 s.',
      requestId: refused.headers.get('x-request-id'),
    },
  });
});

test('after Retry-After one request works, and asking too early costs nothing', async () => {
  // One token comes back every 2 s.
  const app = await start({ ip: 30 });
  const ask = () => app.request('/nothing');
  const key = 'vitals:limits:ip:127.0.0.1';
  await admin.hset(key, { tokens: 1, at: Date.now() });
  await ask();
  const refused = await ask();
  const refusedAt = performance.now();
  const seconds = Number(refused.headers.get('retry-after'));
  expect(seconds).toBe(2);

  await sleep(500);
  expect(await statuses(5, ask)).toEqual(Array(5).fill(429));
  await sleep(refusedAt + seconds * 1000 - performance.now());

  expect(await statuses(2, ask)).toEqual([404, 429]);
});

test('every key expires, by the time its bucket is full again', async () => {
  // One token comes back every 10 s.
  const app = await start({ ip: 6, signIn: 6, user: 6, changes: 6 });
  const cookie = await signIn('uday');
  await app.request('/auth/github');
  await app.request('/api/nothing', { method: 'POST', headers: { cookie } });

  const keys = (await admin.keys('*')).sort();

  expect(keys).toEqual([
    'vitals:limits:changes:1',
    'vitals:limits:ip:127.0.0.1',
    'vitals:limits:signIn:127.0.0.1',
    'vitals:limits:user:1',
  ]);
  for (const key of keys) {
    const ms = await admin.pttl(key);
    expect(ms, key).toBeGreaterThan(0);
    // The IP bucket gave two tokens, and the others one.
    expect(ms, key).toBeLessThanOrEqual(key.includes(':ip:') ? 20_000 : 10_000);
  }
});

test('a key is gone after its time', async () => {
  const app = await start({ ip: 60 });
  await app.request('/nothing');

  await sleep(1100);

  expect(await admin.keys('*')).toEqual([]);
});

test('an empty bucket is kept for a minute, also if requests are refused', async () => {
  const app = await start({ ip: 6 });
  await statuses(10, () => app.request('/nothing'));

  const ms = await admin.pttl('vitals:limits:ip:127.0.0.1');

  expect(ms).toBeGreaterThan(55_000);
  expect(ms).toBeLessThanOrEqual(60_000);
});

test('if the clock of Redis is set back, no tokens are lost or added', async () => {
  const app = await start({ ip: 6 });
  const key = 'vitals:limits:ip:127.0.0.1';
  await admin.hset(key, { tokens: 2, at: Date.now() + 3_600_000 });

  expect(await statuses(3, () => app.request('/nothing'))).toEqual([
    404, 404, 429,
  ]);
});

test('100 requests at once get exactly as many tokens as there are', async () => {
  const app = await start({ ip: 6 });

  const all = await Promise.all(
    Array.from({ length: 100 }, () => app.request('/nothing')),
  );

  expect(all.filter(({ status }) => status === 404)).toHaveLength(6);
});

test('without TRUSTED_PROXY, a faked X-Forwarded-For changes nothing', async () => {
  const app = await start({ ip: 3 });

  expect(
    await statuses(5, (i) => app.request('/nothing', from(`8.8.8.${i}`))),
  ).toEqual([404, 404, 404, 429, 429]);
  expect(await admin.keys('*')).toEqual(['vitals:limits:ip:127.0.0.1']);
});

test('a TRUSTED_PROXY at another address changes nothing either', async () => {
  const app = await start({ ip: 3 }, { trustedProxy: '10.0.0.0/8' });

  expect(
    await statuses(4, (i) => app.request('/nothing', from(`8.8.8.${i}`))),
  ).toEqual([404, 404, 404, 429]);
});

test('behind TRUSTED_PROXY each caller has its own limit', async () => {
  const app = await start({ ip: 1 }, { trustedProxy: '127.0.0.0/8' });
  const ask = (address: string) => app.request('/nothing', from(address));

  expect((await ask('8.8.8.8')).status).toBe(404);
  // The proxy adds the real address last. What the caller wrote is ignored.
  expect((await ask('1.1.1.1, 8.8.8.8')).status).toBe(429);
  expect((await ask('::ffff:8.8.8.8')).status).toBe(429);
  expect((await ask('9.9.9.9')).status).toBe(404);
  // One IPv6 network, with another address each time.
  expect((await ask('2001:db8:1:2::1')).status).toBe(404);
  expect((await ask('2001:db8:1:2:9:9:9:9')).status).toBe(429);
  expect((await ask('2001:db8:1:3::1')).status).toBe(404);
  // No address at all counts as the proxy.
  expect((await ask('hunter2')).status).toBe(404);
  expect(await admin.keys('*hunter2*')).toEqual([]);
});

test('over the IP limit, Postgres is not asked for the session', async () => {
  const findFirst = vi.fn(() => Promise.resolve(null));
  const fakeDb = { session: { findFirst } } as unknown as Db;
  const app = await start({ ip: 2 }, { db: fakeDb });
  const cookie = `__Host-vitals=${'a'.repeat(43)}`;

  expect(
    await statuses(4, () => app.request('/api/me', { headers: { cookie } })),
  ).toEqual([401, 401, 429, 429]);
  expect(findFirst).toHaveBeenCalledTimes(2);
});

test('each user has their own limit, also from the same IP', async () => {
  const app = await start({ user: 2 });
  const [first, second] = [await signIn('uday'), await signIn('other')];
  const me = (cookie: string) => () =>
    app.request('/api/me', { headers: { cookie } });

  expect(await statuses(3, me(first))).toEqual([200, 200, 429]);
  expect(await statuses(3, me(second))).toEqual([200, 200, 429]);
});

test('changes have a lower limit, and reading still works after it', async () => {
  const app = await start({ changes: 2 });
  const headers = { cookie: await signIn('uday') };
  const change = (i: number) =>
    app.request('/api/nothing', {
      method: ['POST', 'PATCH', 'DELETE'][i]!,
      headers,
    });

  expect(await statuses(3, change)).toEqual([404, 404, 429]);
  expect((await app.request('/api/me', { headers })).status).toBe(200);
});

test('starting a sign-in has its own limit for each IP', async () => {
  const app = await start({ signIn: 2 });

  // The routes come with the GitHub sign-in.
  expect(
    await statuses(3, (i) =>
      app.request(`/auth/github${i ? '/callback' : ''}`),
    ),
  ).toEqual([404, 404, 429]);
  expect((await app.request('/nothing')).status).toBe(404);
});

test('if Redis hangs, requests go on after 200 ms, and it is logged once', async () => {
  const app = await start({ ip: 1 });
  expect((await app.request('/nothing')).status).toBe(404);
  // Redis keeps the connection, but answers nobody for 2 s.
  await admin.client('PAUSE', 2000, 'ALL');

  const times: number[] = [];
  for (let i = 0; i < 40; i++) {
    const start = performance.now();
    expect((await app.request('/nothing')).status).toBe(404);
    times.push(performance.now() - start);
  }

  expect(times[0]).toBeGreaterThan(190);
  expect(Math.max(...times)).toBeLessThan(600);
  // Only the first waited. After it, one request a second tries Redis.
  expect(times.filter((ms) => ms > 190).length).toBeLessThanOrEqual(2);
  const ofLimits = () => app.lines.filter((line) => /limits/.test(line));
  expect(ofLimits()).toEqual([
    "Rate limits are off, because Redis doesn't answer: Error",
  ]);

  // It comes back by itself, with the limit from before.
  await vi.waitFor(
    async () => expect((await app.request('/nothing')).status).toBe(429),
    { timeout: 5000, interval: 100 },
  );
  expect(ofLimits().slice(1)).toEqual([
    'Redis works again, so rate limits are on.',
  ]);
});

test('an unexpected answer from Redis does not stop requests, or show itself', async () => {
  const broken = {
    eval: () => Promise.reject(new Error('hunter2')),
  } as unknown as Redis;
  const app = await start({}, { redis: broken });

  expect(await statuses(3, () => app.request('/nothing'))).toEqual([
    404, 404, 404,
  ]);
  expect(app.lines.join()).not.toContain('hunter2');
  expect(app.lines.filter((line) => /limits/.test(line))).toHaveLength(1);
});
