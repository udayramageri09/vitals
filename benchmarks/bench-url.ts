import { checkLocalRedisUrl } from '../apps/worker/test/redis-url.ts';
import {
  checkLocalUrl,
  type TestTarget,
} from '../packages/db/test/test-url.ts';

/**
 * The benchmark drops its database, so only this one name is allowed. That
 * rules out the dev database and vitals_test.
 */
export function checkBenchUrl(value: string | undefined): TestTarget {
  return checkLocalUrl('BENCH_DATABASE_URL', value, /^vitals_bench$/);
}

export const BENCH_REDIS_DATABASE = 14;

/** The benchmark empties this Redis database, so no other one is allowed. */
export function checkBenchRedisUrl(value: string | undefined): string {
  return checkLocalRedisUrl('BENCH_REDIS_URL', value, BENCH_REDIS_DATABASE);
}
