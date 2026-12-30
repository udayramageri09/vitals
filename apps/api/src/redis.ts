import { Redis } from 'ioredis';

/** The longest a request waits for Redis, which is normally about 1 ms. */
const REDIS_MS = 200;

/** A connection that gives up quickly. The caller closes it. */
export function connectRedis(url: string): Redis {
  const redis = new Redis(url, {
    commandTimeout: REDIS_MS,
    // Without a connection, fail at once instead of waiting for one.
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
  });
  // Without a listener, every attempt to reconnect would be printed.
  redis.on('error', () => {});
  return redis;
}
