import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { runId, type DueSet, type Run } from './due-set.ts';

export const CHECK_QUEUE = 'checks';

/**
 * How long finished jobs are kept, in seconds. While a job exists, BullMQ
 * ignores another one with the same ID. After that, only the primary key of
 * check_results stops a second result for the same run.
 */
const KEEP_FINISHED_SECONDS = 5 * 60;

/** Most jobs sent to Redis at once. */
const BATCH_SIZE = 500;
/** Most batches per call. The rest stays pending for the next tick. */
const MAX_BATCHES = 4;

export interface CheckJob {
  monitorId: number;
  /** Epoch milliseconds, because job data is stored as JSON. */
  scheduledAt: number;
}

export type CheckQueue = Queue<CheckJob>;

/** Closing the queue leaves the connection open: the caller owns it. */
export function createCheckQueue(connection: Redis): CheckQueue {
  return new Queue<CheckJob>(CHECK_QUEUE, {
    connection,
    defaultJobOptions: {
      removeOnComplete: { age: KEEP_FINISHED_SECONDS },
      removeOnFail: { age: KEEP_FINISHED_SECONDS },
    },
  });
}

/**
 * Queues the pending runs, oldest first. A run leaves the pending set only
 * after BullMQ has confirmed its job, so a crash at any point means it is
 * sent again, with the same job ID.
 */
export async function queuePending(
  dueSet: DueSet,
  queue: CheckQueue,
): Promise<{ queued: number; busy: number }> {
  let queued = 0;
  let busy = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const runs = await dueSet.pending(BATCH_SIZE);
    if (runs.length === 0) break;
    const added = await addJobs(queue, runs);
    await dueSet.clearPending(runs);
    queued += added;
    busy += runs.length - added;
    if (runs.length < BATCH_SIZE) break;
  }
  return { queued, busy };
}

/**
 * Adds one job per run and returns how many of them are now in the queue. The
 * others were ignored, because an earlier job of that monitor isn't finished.
 * Throws if Redis refused any of them, although it may have added the rest.
 */
export async function addJobs(queue: CheckQueue, runs: Run[]): Promise<number> {
  const jobs = await queue.addBulk(
    runs.map((run) => ({
      name: 'check',
      data: {
        monitorId: run.monitorId,
        scheduledAt: run.scheduledAt.getTime(),
      },
      opts: {
        jobId: runId(run),
        // One unfinished job per monitor. Without this, checks would pile up
        // while no worker runs, and all start at once when one comes back.
        deduplication: { id: String(run.monitorId) },
      },
    })),
  );
  // For an ignored job, BullMQ returns the ID of the earlier one.
  return jobs.filter((job, i) => job.id === runId(runs[i]!)).length;
}
