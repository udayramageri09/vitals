import type { Status } from '@vitals/alerts';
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

/**
 * A job that has been running for this long is stuck. A check takes 30 s at
 * most, and BullMQ needs a minute or two to give a dead worker's job to
 * another worker.
 */
const STUCK_MS = 5 * 60 * 1000;

/** Most jobs sent to Redis at once. */
const BATCH_SIZE = 500;
/** Most batches per call. The rest stays pending for the next tick. */
const MAX_BATCHES = 4;

export interface CheckJob {
  monitorId: number;
  /** Epoch milliseconds, because job data is stored as JSON. */
  scheduledAt: number;
  /** Only for a re-check. `since` is in epoch milliseconds too. */
  recheck?: { status: Status; since: number };
}

/** A run, and for a re-check also the state that it was queued for. */
export interface CheckRun extends Run {
  recheck?: { status: Status; since: Date };
}

export type CheckQueue = Queue<CheckJob>;

/** Closing the queue leaves the connection open: the caller owns it. */
export function createCheckQueue(connection: Redis): CheckQueue {
  return new Queue<CheckJob>(CHECK_QUEUE, {
    connection,
    // The check sends a command as soon as it connects. If that one fails,
    // this queue would never work again, even with Redis back.
    skipVersionCheck: true,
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
  now = new Date(),
): Promise<{ queued: number; busy: number }> {
  let queued = 0;
  let busy = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const runs = await dueSet.pending(BATCH_SIZE);
    if (runs.length === 0) break;
    const added = await addJobs(queue, runs, now);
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
export async function addJobs(
  queue: CheckQueue,
  runs: Run[],
  now = new Date(),
): Promise<number> {
  const blocked = await tryAddJobs(queue, runs);
  // A stuck job would block its monitor for ever, so don't wait for it.
  const released: Run[] = [];
  await Promise.all(
    blocked.map(async ({ run, blockedBy }) => {
      if (await releaseIfStuck(queue, blockedBy, now)) released.push(run);
    }),
  );
  const stillBlocked =
    released.length > 0 ? await tryAddJobs(queue, released) : [];
  return runs.length - blocked.length + released.length - stillBlocked.length;
}

/**
 * Queues a re-check for its scheduled time. It has no deduplication ID, so an
 * unfinished job of the monitor doesn't block it, and it doesn't block the
 * monitor's normal runs. Its job ID comes from the run, so asking for the same
 * re-check again adds nothing.
 */
export async function addRecheck(
  queue: CheckQueue,
  { monitorId, scheduledAt, recheck }: Required<CheckRun>,
  now = new Date(),
): Promise<void> {
  await queue.add(
    'check',
    {
      monitorId,
      scheduledAt: scheduledAt.getTime(),
      recheck: { status: recheck.status, since: recheck.since.getTime() },
    },
    {
      jobId: runId({ monitorId, scheduledAt }),
      delay: Math.max(0, scheduledAt.getTime() - now.getTime()),
    },
  );
}

/** Reads a job back into the run it was made from. */
export function runOf({ monitorId, scheduledAt, recheck }: CheckJob): CheckRun {
  const run = { monitorId, scheduledAt: new Date(scheduledAt) };
  if (!recheck) return run;
  const { status, since } = recheck;
  return { ...run, recheck: { status, since: new Date(since) } };
}

/** Returns the runs that were ignored, with the ID of the unfinished job. */
async function tryAddJobs(
  queue: CheckQueue,
  runs: Run[],
): Promise<{ run: Run; blockedBy: string }[]> {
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
  return runs.flatMap((run, i) => {
    const id = jobs[i]!.id!;
    return id === runId(run) ? [] : [{ run, blockedBy: id }];
  });
}

/**
 * Lets a monitor have a new job if its unfinished one is stuck. A job that is
 * still waiting is not stuck, however old it is: the workers are behind, or
 * none is running.
 */
async function releaseIfStuck(
  queue: CheckQueue,
  jobId: string,
  now: Date,
): Promise<boolean> {
  const job = await queue.getJob(jobId);
  // It finished or vanished just now, so the monitor is free again.
  if (!job) return true;
  const state = await job.getState();
  const stuck =
    // Running for too long, for example in a worker that hangs.
    (state === 'active' && now.getTime() - (job.processedOn ?? 0) > STUCK_MS) ||
    // In none of BullMQ's lists, so no worker will ever take it.
    state === 'unknown';
  if (!stuck) return false;
  // This does nothing if the monitor already has a newer job.
  await job.removeDeduplicationKey();
  return true;
}
