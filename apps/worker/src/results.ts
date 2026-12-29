import type { CheckResult, Db } from '@vitals/db';
import type { ProbeInput, ProbeResult } from '@vitals/probe';
import type { CheckRun } from './queue.ts';

export interface CheckTarget extends ProbeInput {
  intervalSeconds: number;
  /** Read together with the target, and saved with its result. */
  targetVersion: number;
}

/** What to do with a run, by what Postgres holds now. */
export type CheckState =
  | { state: 'deleted' }
  /** An earlier job saved this run, but may have died before publishing it. */
  | { state: 'saved'; row: CheckResult }
  | { state: 'paused' }
  /** A re-check that is no longer needed. */
  | { state: 'state_changed' }
  | { state: 'ready'; target: CheckTarget };

/**
 * Reads the monitor again, because the job may have waited while it changed.
 * A saved result comes before "paused", so that it can still be published.
 */
export async function readCheck(
  db: Db,
  { monitorId, scheduledAt, recheck }: CheckRun,
): Promise<CheckState> {
  const monitor = await db.monitor.findUnique({
    where: { id: monitorId },
    select: {
      type: true,
      target: true,
      timeoutMs: true,
      intervalSeconds: true,
      targetVersion: true,
      isActive: true,
      results: { where: { scheduledAt } },
    },
  });
  if (!monitor) return { state: 'deleted' };
  const { isActive, results, ...target } = monitor;
  if (results[0]) return { state: 'saved', row: results[0] };
  if (!isActive) return { state: 'paused' };
  if (recheck) {
    // A newer result has already settled what this was meant to find out, or
    // has started another change, which has its own re-check.
    const now = await db.monitorState.findUnique({ where: { monitorId } });
    const isSame =
      now?.status === recheck.status &&
      now.since?.getTime() === recheck.since.getTime();
    if (!isSame) return { state: 'state_changed' };
  }
  return { state: 'ready', target };
}

/**
 * Saves the result, unless the run already has one: the first result is never
 * changed. Returns the row that is now in the database, which is the one to
 * publish, or null if the monitor was deleted.
 *
 * If this throws, the row may still have been saved, because only the reply
 * was lost. Calling it again is safe, and then returns that row.
 */
export async function saveResult(
  db: Db,
  run: CheckRun,
  result: ProbeResult,
  targetVersion: number,
): Promise<CheckResult | null> {
  const { monitorId, scheduledAt } = run;
  const isRecheck = run.recheck !== undefined;
  const row = { monitorId, scheduledAt, isRecheck, targetVersion, ...result };
  try {
    const { count } = await db.checkResult.createMany({
      data: row,
      skipDuplicates: true,
    });
    if (count === 1) return row;
  } catch (error) {
    if (isMissingMonitor(error)) return null;
    throw error;
  }
  // Null here if the monitor, and its results, were deleted just now.
  return db.checkResult.findUnique({
    where: { monitorId_scheduledAt: { monitorId, scheduledAt } },
  });
}

/** P2003: the foreign key found no monitor with this ID. */
function isMissingMonitor(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'P2003';
}
