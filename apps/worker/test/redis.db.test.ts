import { afterAll, beforeEach, expect, test } from 'vitest';
import { connectTestRedis, resetRedis } from './redis.ts';

const redis = connectTestRedis();

beforeEach(() => resetRedis(redis));

afterAll(async () => {
  await resetRedis(redis);
  await redis.quit();
});

test('connects to the test Redis, with no dev URL in reach', async () => {
  expect(await redis.client('INFO')).toContain(' db=15 ');
  expect(process.env.REDIS_URL).toBeUndefined();
});

test('reset removes every key', async () => {
  await redis.set('leftover', '1');

  await resetRedis(redis);

  expect(await redis.dbsize()).toBe(0);
});

test('reset refuses a connection that moved to another database', async () => {
  const moved = connectTestRedis();
  try {
    // 13 is used by nothing, so a broken guard would delete nothing.
    await moved.select(13);

    await expect(resetRedis(moved)).rejects.toThrow('Refusing to empty');
  } finally {
    await moved.quit();
  }
});
