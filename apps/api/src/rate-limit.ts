import { readFileSync } from 'node:fs';
import type { RequestHandler, Response } from 'express';
import { Redis } from 'ioredis';
import { clientAddress } from './client-address.ts';
import { ApiError, errorType } from './errors.ts';
import type { Log } from './log.ts';
import { SAFE_METHODS } from './origin.ts';

const KEY_PREFIX = 'vitals:limits:';

/** Requests per minute. These are guesses, not measurements. */
const PER_MINUTE = {
  /** High, because everyone on a campus can have the same IP. */
  ip: 300,
  /** Also for each IP, because nobody is signed in yet. */
  signIn: 20,
  user: 120,
  /** Everything that isn't only reading. It counts as "user" too. */
  changes: 30,
};
export type PerMinute = typeof PER_MINUTE;

/** The longest a request waits for Redis, which is normally about 1 ms. */
const REDIS_MS = 200;
/** While Redis doesn't work, only one request in this time tries it. */
const RETRY_MS = 1000;

const takeTokenScript = readFileSync(
  new URL('./take-token.lua', import.meta.url),
  'utf8',
);

/** A connection that gives up quickly. The caller closes it. */
export function connectLimitRedis(url: string): Redis {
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

export interface RateLimitOptions {
  redis: Pick<Redis, 'eval'>;
  log: Log;
  /** Lower limits, for tests. */
  perMinute?: PerMinute;
}

/**
 * The limits as middleware. All API processes share them, through Redis. If
 * Redis doesn't work, every request is let through: Vitals without limits is
 * better than no Vitals.
 */
export function createRateLimits({
  redis,
  log,
  perMinute = PER_MINUTE,
}: RateLimitOptions) {
  let isOff = false;
  let retryAt = 0;

  const perIp =
    (limit: 'ip' | 'signIn'): RequestHandler =>
    async (request, response, next) => {
      await take(limit, clientAddress(request), response);
      next();
    };

  /** Must come after requireSession(). */
  const user: RequestHandler = async (request, response, next) => {
    const id = String(response.locals.user.id);
    await take('user', id, response);
    if (!SAFE_METHODS.has(request.method)) await take('changes', id, response);
    next();
  };

  return { ip: perIp('ip'), signIn: perIp('signIn'), user };

  /** Throws a 429 if this caller has reached the limit. */
  async function take(
    limit: keyof PerMinute,
    caller: string,
    response: Response,
  ): Promise<void> {
    const waitMs = await askRedis(limit, caller);
    if (waitMs === 0) return;
    // Rounded up, because one second too early would be refused again.
    const seconds = Math.ceil(waitMs / 1000);
    response.set('Retry-After', String(seconds));
    throw new ApiError(
      429,
      'rate_limited',
      `Too many requests. Try again in ${seconds} s.`,
    );
  }

  /** 0 if the request may go on, or else in how many ms it may try again. */
  async function askRedis(
    limit: keyof PerMinute,
    caller: string,
  ): Promise<number> {
    if (isOff) {
      if (performance.now() < retryAt) return 0;
      // This request tries, and the others don't wait for it.
      retryAt = performance.now() + RETRY_MS;
    }
    try {
      const key = `${KEY_PREFIX}${limit}:${caller}`;
      const waitMs = await redis.eval(
        takeTokenScript,
        1,
        key,
        perMinute[limit],
      );
      if (isOff) {
        isOff = false;
        log.info('Redis works again, so rate limits are on.');
      }
      return Number(waitMs);
    } catch (error) {
      retryAt = performance.now() + RETRY_MS;
      if (!isOff) {
        isOff = true;
        log.error(
          `Rate limits are off, because Redis doesn't answer: ${errorType(error)}`,
        );
      }
      return 0;
    }
  }
}
