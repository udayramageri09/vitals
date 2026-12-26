import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { connectTestRedis, resetRedis } from '../test/redis.ts';
import { HostLimit } from './host-limit.ts';

// Two connections, as two workers would have.
const redis = connectTestRedis();
const otherRedis = connectTestRedis();
const limit = new HostLimit(redis);
const otherLimit = new HostLimit(otherRedis);

beforeEach(() => resetRedis(redis));
afterAll(async () => {
  await resetRedis(redis);
  await redis.quit();
  await otherRedis.quit();
});

const take = (count: number, from = limit) =>
  Promise.all(Array.from({ length: count }, () => from.take('example.com')));

test('a 6th check on one host is refused', async () => {
  expect(await take(5)).not.toContain(null);

  expect(await limit.take('example.com')).toBeNull();
});

test('two workers asking at once share the 5 slots', async () => {
  const tokens = (await Promise.all([take(10), take(10, otherLimit)])).flat();

  expect(tokens.filter((token) => token !== null)).toHaveLength(5);
});

test('a full host does not affect another host', async () => {
  await take(5);

  expect(await limit.take('example.org')).not.toBeNull();
});

test('giving a slot back frees exactly one', async () => {
  const [token] = await take(5);

  await otherLimit.release('example.com', token!);
  await otherLimit.release('example.com', token!);

  expect(await limit.take('example.com')).not.toBeNull();
  expect(await limit.take('example.com')).toBeNull();
});

test('the slots of a dead worker run out, but newer ones stay', async () => {
  const dying = new HostLimit(otherRedis, { slotMs: 200 });
  expect(await take(3, dying)).not.toContain(null);
  expect(await take(2)).not.toContain(null);
  expect(await limit.take('example.com')).toBeNull();

  await sleep(300);

  const tokens = await take(4);
  expect(tokens.filter((token) => token !== null)).toHaveLength(3);
});

test('a host that is no longer checked leaves nothing in Redis', async () => {
  const key = 'vitals:hosts:example.com';
  await new HostLimit(redis, { slotMs: 100 }).take('example.com');
  expect(await redis.exists(key)).toBe(1);

  await sleep(200);

  expect(await redis.exists(key)).toBe(0);
});
