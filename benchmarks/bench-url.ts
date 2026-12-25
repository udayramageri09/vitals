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
