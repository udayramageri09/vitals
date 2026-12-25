import type { DueSet, ScheduledMonitor } from './due-set.ts';
import { startLoop, type Log } from './loop.ts';
import { queuePending, type CheckQueue } from './queue.ts';
import { syncMonitors } from './sync.ts';

/**
 * How often to look for due monitors. A check can start this much late before
 * anything else delays it, so keep it far below the 1 s drift target.
 */
const TICK_MS = 250;
const TICK_RETRY_MS = 1000;
/** A changed monitor takes effect within about this long. */
const SYNC_MS = 10_000;
const SYNC_RETRY_MS = 5000;
/** A Postgres that never answers must not end the syncs for good. */
const LOAD_TIMEOUT_MS = 10_000;
const SUMMARY_MS = 60_000;
/** Most monitors taken by one script call, so Redis is never busy for long. */
const TAKE_LIMIT = 1000;

export interface SchedulerOptions {
  dueSet: DueSet;
  queue: CheckQueue;
  /** Returns every active monitor, or throws. */
  load: () => Promise<ScheduledMonitor[]>;
  /** While this is false, nothing is taken and nothing is queued. */
  canSchedule: () => boolean;
  log: Log;
}

export interface Scheduler {
  /** Syncs now instead of at the next interval. */
  syncSoon(): void;
  /** Finishes the current tick and sync, then stops. */
  stop(): Promise<void>;
}

export function startScheduler(options: SchedulerOptions): Scheduler {
  const { dueSet, queue, load, canSchedule, log } = options;
  const counts = { queued: 0, busy: 0, late: 0 };
  // The loop runs at once, when there is no minute to sum up yet.
  let firstSummary = true;

  const sync = startLoop({
    name: 'Monitor sync',
    retryMs: SYNC_RETRY_MS,
    log,
    async run() {
      await syncMonitors(() => withTimeout(load(), LOAD_TIMEOUT_MS), dueSet);
      return SYNC_MS;
    },
  });

  const ticks = startLoop({
    name: 'Scheduler tick',
    retryMs: TICK_RETRY_MS,
    log,
    async run() {
      if (canSchedule()) await tick();
      // Runs are due on whole seconds, so tick on them and in between.
      return TICK_MS - (Date.now() % TICK_MS);
    },
  });

  const summary = startLoop({
    name: 'Scheduler summary',
    retryMs: SUMMARY_MS,
    log,
    run: logSummary,
  });

  return {
    syncSoon: () => sync.wake(),
    async stop() {
      await Promise.all([ticks.stop(), sync.stop(), summary.stop()]);
    },
  };

  async function tick(): Promise<void> {
    for (;;) {
      const result = await dueSet.takeDue(new Date(), TAKE_LIMIT);
      if (!result) {
        // Redis has lost its data. The sync puts the monitors back.
        sync.wake();
        return;
      }
      counts.late += result.skipped;
      if (result.taken + result.skipped < TAKE_LIMIT) break;
    }
    const { queued, busy } = await queuePending(dueSet, queue);
    counts.queued += queued;
    counts.busy += busy;
  }

  async function logSummary(): Promise<number> {
    if (firstSummary) {
      firstSummary = false;
      return SUMMARY_MS;
    }
    const { queued, busy, late } = counts;
    Object.assign(counts, { queued: 0, busy: 0, late: 0 });
    const pending = await dueSet.pendingCount().catch(() => 'unknown');
    log.info(
      `Last minute: ${queued} queued, ${busy} busy, ${pending} pending, ${late} late`,
    );
    return SUMMARY_MS;
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer from Postgres in ${ms / 1000} s`)),
      ms,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
