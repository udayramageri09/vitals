import { Redis } from 'ioredis';
import { checkTestRedisUrl } from './redis-url.ts';

/** Connects to the test Redis. Fails at once if it isn't running. */
export function connectTestRedis(): Redis {
  return new Redis(checkTestRedisUrl(process.env.TEST_REDIS_URL), {
    maxRetriesPerRequest: 0,
  });
}

/** Empties the test Redis database. Call it before each test. */
export async function resetRedis(redis: Redis): Promise<void> {
  // Ask the server: SELECT could have moved this connection elsewhere.
  const info = await redis.client('INFO');
  const database = / db=(\d+) /.exec(info)?.[1];
  if (database !== '15') {
    throw new Error(`Refusing to empty Redis database ${database}.`);
  }
  await redis.flushdb();
}
