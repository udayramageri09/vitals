import type { Db } from '@vitals/db';
import { percentile } from './report.ts';

/**
 * How late the normal checks due from `from` until `to` started, in ms.
 * Re-checks are left out: the scheduler doesn't plan them.
 */
export async function readDrift(db: Db, from: number, to: number) {
  const rows = await db.$queryRaw<{ ms: number }[]>`
    SELECT (extract(epoch FROM started_at - scheduled_at) * 1000)::int AS ms
    FROM check_results
    WHERE scheduled_at >= ${new Date(from)} AND scheduled_at < ${new Date(to)}
      AND NOT is_recheck`;
  const delays = rows.map(({ ms }) => ms);
  return {
    p50: percentile(delays, 50),
    p99: percentile(delays, 99),
    max: percentile(delays, 100),
  };
}
