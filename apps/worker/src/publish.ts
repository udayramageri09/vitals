import type { CheckResult } from '@vitals/db';
import type { Redis } from 'ioredis';

/** Every saved result, as the JSON of its row. Times are ISO strings. */
export const RESULTS_CHANNEL = 'vitals:results';

/**
 * Tells whoever is listening now about a saved result. Redis keeps nothing, so
 * a message can be lost. The same row can also be sent twice, and late: ignore
 * repeats by monitorId and scheduledAt.
 */
export async function publishResult(
  redis: Redis,
  row: CheckResult,
): Promise<void> {
  await redis.publish(RESULTS_CHANNEL, JSON.stringify(row));
}
