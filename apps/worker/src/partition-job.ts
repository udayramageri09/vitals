import type { PartitionJobResult } from '@vitals/db';
import { startLoop, type Log } from './loop.ts';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** After an error, such as Postgres being down. */
const RETRY_MS = 5000;
/** While there is no partition for today. */
const TODAY_RETRY_MS = 30_000;

export interface PartitionJob {
  /** True once results can be saved today. Don't schedule checks before. */
  todayReady(): boolean;
  stop(): Promise<void>;
}

/** Runs the partition job now and once a day, and sooner after a problem. */
export function startPartitionJob(
  maintain: () => Promise<PartitionJobResult>,
  log: Log,
): PartitionJob {
  let todayReady = false;
  const loop = startLoop({
    name: 'Partition job',
    retryMs: RETRY_MS,
    log,
    async run() {
      // If this throws, todayReady keeps its value. Partitions are made 7
      // days ahead, so one failed run says nothing about today's.
      const result = await maintain();
      todayReady = result.todayReady;
      if (!todayReady) {
        log.error(
          `No partition for today, so no checks are scheduled. ` +
            `Trying again in ${TODAY_RETRY_MS / 1000} s.`,
        );
        return TODAY_RETRY_MS;
      }
      if (result.ok) return DAY_MS;
      // Also look right after midnight UTC, when "today" changes.
      return Math.min(HOUR_MS, DAY_MS - (Date.now() % DAY_MS) + 1000);
    },
  });
  return { todayReady: () => todayReady, stop: () => loop.stop() };
}
