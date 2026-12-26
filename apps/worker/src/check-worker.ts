import { setTimeout as sleep } from 'node:timers/promises';
import type { Db } from '@vitals/db';
import { probe } from '@vitals/probe';
import { DelayedError, isNotConnectionError, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { applyResults } from './apply-results.ts';
import { runCheck, type CheckParts, type Outcome } from './check.ts';
import { HostLimit } from './host-limit.ts';
import { describeError, type Log } from './loop.ts';
import { publishResult } from './publish.ts';
import {
  addRecheck,
  CHECK_QUEUE,
  runOf,
  type CheckJob,
  type CheckQueue,
  type CheckRun,
} from './queue.ts';
import { readCheck, saveResult } from './results.ts';
import { TimeLimitError } from './time-limit.ts';

const SUMMARY_MS = 60_000;
/** While Postgres, Redis or the internet can't be reached. */
const OUTAGE_RETRY_MS = 5000;
/**
 * How many times a job may lose its worker. The default of 1 fails it for good
 * the second time. Checks that get too late are still dropped as "too old".
 */
const MAX_STALLED = 3;
/** Why a check is stopped when the worker shuts down. */
const GIVE_BACK = new Error('The worker is stopping.');

export const JOB_MS = 120_000;

const DEFAULT_TIMES = {
  /** If a worker dies, its jobs are free for others after this long. */
  lockMs: 15_000,
  /** How often to look for the jobs of dead workers. */
  stalledMs: 10_000,
  /**
   * The longest one job may take. It must be more than LONGEST_CHECK_MS, and
   * the scheduler gives up on a job at 5 min.
   */
  jobMs: JOB_MS,
  /** How long running checks may still take once the worker stops. */
  graceMs: 5000,
};

export interface CheckWorkerOptions {
  /** Needs maxRetriesPerRequest: null. The caller closes it. */
  connection: Redis;
  parts: CheckParts;
  /** Most checks at once in this worker. */
  concurrency: number;
  log: Log;
  /** Shorter times, for tests. */
  times?: Partial<typeof DEFAULT_TIMES>;
}

export interface CheckWorker {
  /** Takes no more jobs, and finishes or gives back the running ones. */
  stop(): Promise<void>;
  /** Only for tests, which need to break it. */
  bullWorker: Worker<CheckJob, Outcome>;
}

export interface CheckPartsOptions {
  db: Db;
  redis: Redis;
  queue: CheckQueue;
  isOnline: () => Promise<boolean>;
  /** False without a bot token. */
  alertsOn: boolean;
  log: Log;
  onProbe?: (run: CheckRun) => void;
}

/** The real parts of a check. */
export function createCheckParts({
  db,
  redis,
  queue,
  isOnline,
  alertsOn,
  log,
  onProbe = () => {},
}: CheckPartsOptions): CheckParts {
  return {
    read: (run) => readCheck(db, run),
    probe,
    isOnline,
    save: (run, result) => saveResult(db, run, result),
    publish: (row) => publishResult(redis, row),
    apply: (run) => applyResults(db, run, { alertsOn }),
    queueRecheck: (run) => addRecheck(queue, run),
    hosts: new HostLimit(redis),
    onProbe,
    log,
  };
}

/** Takes jobs from the queue and checks them, many at the same time. */
export function startCheckWorker(options: CheckWorkerOptions): CheckWorker {
  const { connection, parts, concurrency, log } = options;
  const { lockMs, stalledMs, jobMs, graceMs } = {
    ...DEFAULT_TIMES,
    ...options.times,
  };
  const running = new Set<AbortController>();
  let givingBack = false;
  let counts = noCounts();

  const worker = new Worker<CheckJob, Outcome>(CHECK_QUEUE, processJob, {
    connection,
    concurrency,
    lockDuration: lockMs,
    stalledInterval: stalledMs,
    maxStalledCount: MAX_STALLED,
    // As in createCheckQueue(): a failed check would break it for good.
    skipVersionCheck: true,
  });
  worker.on('failed', (job, error) => {
    counts.failed++;
    log.error(`Check ${job?.id} failed: ${describeError(error)}`);
  });
  // For example, another worker has taken over a job. The scheduler already
  // logs that Redis is down.
  worker.on('error', (error) => {
    if (isNotConnectionError(error)) {
      log.error(`Check worker: ${describeError(error)}`);
    }
  });
  const summary = setInterval(logSummary, SUMMARY_MS);

  return {
    bullWorker: worker,
    async stop() {
      const grace = setTimeout(() => {
        givingBack = true;
        for (const check of running) check.abort(GIVE_BACK);
      }, graceMs);
      try {
        if (connection.status === 'ready') await worker.close();
        else await stopWithoutRedis();
      } finally {
        clearTimeout(grace);
        clearInterval(summary);
        logSummary();
      }
    },
  };

  /**
   * Without Redis, close() would wait until it is back. Results can still be
   * saved, but the jobs can't be finished or given back. Once Redis is back,
   * their locks run out and another worker takes them.
   */
  async function stopWithoutRedis(): Promise<void> {
    await worker.pause(true); // Takes no more jobs, and doesn't wait.
    while (running.size > 0 && !givingBack) await sleep(50);
    await worker.close(true);
  }

  async function processJob(
    job: Job<CheckJob, Outcome>,
    token?: string,
  ): Promise<Outcome> {
    const check = new AbortController();
    if (givingBack) check.abort(GIVE_BACK);
    const limit = setTimeout(
      () =>
        check.abort(new TimeLimitError(`not finished after ${jobMs / 1000} s`)),
      jobMs,
    );
    running.add(check);
    let outcome: Outcome;
    try {
      // The race ends the job even if a part of the check ignores the signal.
      outcome = await Promise.race([
        rejectOnAbort(check.signal),
        runCheck(runOf(job.data), parts, check.signal),
      ]);
    } catch (error) {
      if (error !== GIVE_BACK) throw error;
      counts.given_back++;
      return await putBack(job, token, 0);
    } finally {
      clearTimeout(limit);
      running.delete(check);
    }

    counts[outcome]++;
    if (outcome === 'host_full') {
      // Random, so jobs for the same host don't all come back together.
      return await putBack(job, token, 1000 + Math.random() * 1000);
    }
    if (
      outcome === 'database_down' ||
      outcome === 'redis_down' ||
      outcome === 'vitals_offline'
    ) {
      return await putBack(job, token, OUTAGE_RETRY_MS);
    }
    return outcome;
  }

  /** Counts per outcome. A job that was put back is counted each time. */
  function logSummary(): void {
    const parts = Object.entries(counts).map(
      ([name, count]) => `${count} ${name}`,
    );
    counts = noCounts();
    log.info(`Checks since the last summary: ${parts.join(', ')}`);
  }
}

/**
 * Gives the job back to the queue, for any worker to take after `ms`. It stays
 * the monitor's one unfinished job, and this doesn't count as a failure.
 */
async function putBack(
  job: Job<CheckJob, Outcome>,
  token: string | undefined,
  ms: number,
): Promise<never> {
  await job.moveToDelayed(Date.now() + Math.round(ms), token);
  // Tells BullMQ that the job has been moved, so it must not finish it.
  throw new DelayedError();
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const fail = () => reject(signal.reason as Error);
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
}

function noCounts() {
  const counts: Record<Outcome | 'given_back' | 'failed', number> = {
    saved: 0,
    already_saved: 0,
    deleted: 0,
    paused: 0,
    too_old: 0,
    state_changed: 0,
    host_full: 0,
    database_down: 0,
    redis_down: 0,
    vitals_offline: 0,
    given_back: 0,
    failed: 0,
  };
  return counts;
}
