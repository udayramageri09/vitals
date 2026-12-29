import { recheckAt, type AlertState } from '@vitals/alerts';
import { isConnectionError, type CheckResult } from '@vitals/db';
import { targetHost, type ProbeInput, type ProbeResult } from '@vitals/probe';
import type { HostLimit } from './host-limit.ts';
import { describeError, type Log } from './loop.ts';
import { ONLINE_MS } from './online.ts';
import type { CheckRun } from './queue.ts';
import type { CheckState, CheckTarget } from './results.ts';
import { retryFor, TimeLimitError, withTimeout } from './time-limit.ts';

const READ_MS = 15_000;
/** The limit of one Redis command, set in index.ts. */
const SLOT_MS = 5000;
/** The highest timeout_ms that the database allows. */
const MAX_TIMEOUT_MS = 30_000;
/** Added to the monitor's own limit, in case the probe doesn't keep to it. */
const PROBE_EXTRA_MS = 5000;
const SAVE_MS = 30_000;
const PUBLISH_MS = 5000;
const APPLY_MS = 10_000;
const RECHECK_MS = 5000;
/** The longest a check can take, if every part needs all of its time. */
export const LONGEST_CHECK_MS =
  READ_MS +
  SLOT_MS +
  (MAX_TIMEOUT_MS + PROBE_EXTRA_MS) +
  ONLINE_MS +
  SAVE_MS +
  PUBLISH_MS +
  APPLY_MS +
  RECHECK_MS;
/**
 * A run this late is still checked, even if its interval is shorter. It leaves
 * time to recover the job of a worker that died.
 */
const MIN_TOO_OLD_MS = 2 * 60_000;

export type Outcome =
  /** Probed now, whether the site is up or down. */
  | 'saved'
  /** An earlier job had saved it, so it was only published and applied. */
  | 'already_saved'
  | 'deleted'
  | 'paused'
  | 'too_old'
  /** A re-check that is no longer needed, so it was not probed. */
  | 'state_changed'
  /** Not probed. Try the same job again soon. */
  | 'host_full'
  /** Not probed, or saved but not applied. The same job can do the rest. */
  | 'database_down'
  | 'redis_down'
  /** Probed, but the failure may be ours, so it isn't saved. Try again soon. */
  | 'vitals_offline';

export interface CheckParts {
  read: (run: CheckRun) => Promise<CheckState>;
  probe: (input: ProbeInput) => Promise<ProbeResult>;
  /** Can this machine reach the internet? Asked only after a failure. */
  isOnline: () => Promise<boolean>;
  save: (
    run: CheckRun,
    result: ProbeResult,
    targetVersion: number,
  ) => Promise<CheckResult | null>;
  publish: (row: CheckResult) => Promise<void>;
  /** Updates the monitor's state and incident. Null if it is paused. */
  apply: (run: CheckRun) => Promise<AlertState | null>;
  queueRecheck: (run: Required<CheckRun>) => Promise<void>;
  hosts: Pick<HostLimit, 'take' | 'release'>;
  /** Called just before each probe, so that repeats can be counted. */
  onProbe: (run: CheckRun) => void;
  log: Log;
}

/**
 * Runs one check. It probes at most once: only reading and saving are tried
 * again. Throws if the result could not be saved or the probe never ended.
 * Once the signal is aborted, it starts no probe and tries nothing again.
 */
export async function runCheck(
  run: CheckRun,
  parts: CheckParts,
  signal: AbortSignal,
): Promise<Outcome> {
  const current = await readState();
  if (current === null) return 'database_down';
  switch (current.state) {
    case 'deleted':
    case 'paused':
    case 'state_changed':
      return current.state;
    case 'saved':
      // The job that saved it may have died before it could publish.
      return await finish(current.row, 'already_saved');
  }

  const { target } = current;
  if (isTooOld(run, target)) return 'too_old';
  const result = await probeWithSlot(target);
  if (typeof result === 'string') return result;
  // An HTTP status came from the site, so our side works. Anything else may be
  // our own network. By now the host slot has been given back.
  const gotAnswer = result.ok || result.statusCode !== null;
  if (!gotAnswer && !(await parts.isOnline())) return 'vitals_offline';

  const row = await retryFor(
    () => parts.save(run, result, target.targetVersion),
    {
      forMs: SAVE_MS,
      retryIf: isConnectionError,
      signal,
    },
  );
  if (!row) return 'deleted';
  return await finish(row, 'saved');

  /** What is left to do once the row is safe. All of it can be repeated. */
  async function finish(row: CheckResult, outcome: Outcome): Promise<Outcome> {
    await publish(row);
    const state = await apply();
    if (state === 'database_down') return state;
    if (state) await queueRecheck(state, row);
    return outcome;
  }

  /** Null if Postgres can't be reached. Nothing has been checked then. */
  async function readState(): Promise<CheckState | null> {
    try {
      return await retryFor(() => parts.read(run), {
        forMs: READ_MS,
        retryIf: isConnectionError,
        signal,
      });
    } catch (error) {
      if (isConnectionError(error) || error instanceof TimeLimitError) {
        return null;
      }
      throw error;
    }
  }

  /** Holds the slot only while the probe runs. Without one, it says why. */
  async function probeWithSlot({
    type,
    target,
    timeoutMs,
  }: CheckTarget): Promise<ProbeResult | 'host_full' | 'redis_down'> {
    // An invalid target has no host. The probe then says what is wrong.
    const host = targetHost(type, target);
    let slot: string | null = null;
    if (host !== null) {
      try {
        slot = await parts.hosts.take(host);
      } catch {
        // Nothing was probed yet, so the job can simply be done later.
        return 'redis_down';
      }
      if (slot === null) return 'host_full';
    }
    try {
      signal.throwIfAborted();
      parts.onProbe(run);
      const limitMs = timeoutMs + PROBE_EXTRA_MS;
      return await withTimeout(
        parts.probe({ type, target, timeoutMs }),
        limitMs,
        `the probe did not end within ${limitMs / 1000} s`,
      );
    } finally {
      // Saving doesn't wait for this. If it fails, the slot runs out.
      if (host !== null && slot !== null) {
        parts.hosts.release(host, slot).catch(() => {});
      }
    }
  }

  /**
   * Only the row that changed the state, and was the last one applied, asks for
   * a re-check. A failure doesn't fail the check: the next normal check then
   * finds out the same, only later.
   */
  async function queueRecheck(
    state: AlertState,
    row: CheckResult,
  ): Promise<void> {
    const { status, since } = state;
    const scheduledAt = recheckAt(state, row);
    if (!scheduledAt || !since) return;
    try {
      await withTimeout(
        parts.queueRecheck({
          monitorId: row.monitorId,
          scheduledAt,
          recheck: { status, since },
        }),
        RECHECK_MS,
        `no answer from Redis in ${RECHECK_MS / 1000} s`,
      );
    } catch (error) {
      parts.log.error(
        `Re-check of monitor ${row.monitorId} not queued: ` +
          describeError(error),
      );
    }
  }

  /**
   * Tells if Postgres can't be reached. It is tried only once, because the job
   * is put back then, and finds the saved row without a new probe.
   */
  async function apply(): Promise<AlertState | null | 'database_down'> {
    try {
      return await withTimeout(
        parts.apply(run),
        APPLY_MS,
        `no answer from Postgres in ${APPLY_MS / 1000} s`,
      );
    } catch (error) {
      if (isConnectionError(error) || error instanceof TimeLimitError) {
        return 'database_down';
      }
      throw error;
    }
  }

  /** The row is safe by now, so a failure here must not fail the check. */
  async function publish(row: CheckResult): Promise<void> {
    try {
      await withTimeout(
        parts.publish(row),
        PUBLISH_MS,
        `no answer from Redis in ${PUBLISH_MS / 1000} s`,
      );
    } catch (error) {
      parts.log.error(
        `Result of monitor ${row.monitorId} saved but not published: ` +
          describeError(error),
      );
    }
  }
}

/** A daily monitor may be hours late: its next run is still further away. */
function isTooOld({ scheduledAt }: CheckRun, target: CheckTarget): boolean {
  const lateMs = Date.now() - scheduledAt.getTime();
  return lateMs > Math.max(target.intervalSeconds * 1000, MIN_TOO_OLD_MS);
}
