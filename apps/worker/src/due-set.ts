import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Redis } from 'ioredis';

const DUE = 'vitals:scheduler:due';
const INTERVALS = 'vitals:scheduler:intervals';
const PENDING = 'vitals:scheduler:pending';
/** Changes with every sync. If it is missing, Redis has lost its data. */
const VERSION = 'vitals:scheduler:version';

/** A run later than this is skipped, not queued. */
const GRACE_SECONDS = 5;
/** The longest a new monitor, or one that missed a run, has to wait. */
const CATCH_UP_SECONDS = 60;

const takeDueScript = readScript('take-due.lua');
const applySyncScript = readScript('apply-sync.lua');

export interface ScheduledMonitor {
  id: number;
  intervalSeconds: number;
}

/** The monitors in Redis at one moment. */
export interface Snapshot {
  /** Null if Redis is empty, so everything has to be rebuilt. */
  version: string | null;
  /** The interval of each monitor in seconds, by ID. */
  intervals: Map<number, number>;
}

export interface MonitorChanges {
  /** New monitors, and existing ones with a new interval. */
  set: ScheduledMonitor[];
  /** The IDs of monitors that are paused or deleted. */
  remove: number[];
}

/** One check that must be queued. */
export interface Run {
  monitorId: number;
  /** When the check is due. It never changes, not even for a retry. */
  scheduledAt: Date;
}

/**
 * The schedule in Redis: a sorted set of monitors scored by their next run.
 * A taken run stays in the pending set until clearPending() is called.
 */
export class DueSet {
  readonly #redis: Redis;

  constructor(redis: Redis) {
    this.#redis = redis;
  }

  async snapshot(): Promise<Snapshot> {
    // Together, so the version always belongs to these monitors.
    const results = await this.#redis
      .multi()
      .get(VERSION)
      .hgetall(INTERVALS)
      .exec();
    for (const [error] of results ?? []) if (error) throw error;
    const [version, intervals] = (results ?? []).map(([, value]) => value) as [
      string | null,
      Record<string, string>,
    ];
    return {
      version,
      intervals: new Map(
        Object.entries(intervals).map(([id, seconds]) => [
          Number(id),
          Number(seconds),
        ]),
      ),
    };
  }

  /**
   * Applies changes that were worked out from a snapshot. Monitors in `set`
   * first run within a minute, or within their interval if that is shorter.
   * Removing a monitor also removes its pending runs. Returns false, and
   * changes nothing, if the monitors have changed since the snapshot.
   */
  async apply(
    { set, remove }: MonitorChanges,
    snapshot: Snapshot,
    now: Date,
  ): Promise<boolean> {
    const applied = await this.#redis.eval(
      applySyncScript,
      4,
      ...[DUE, INTERVALS, PENDING, VERSION],
      ...[snapshot.version ?? '', randomUUID(), set.length],
      ...set.flatMap(({ id, intervalSeconds }) => {
        const every = Math.min(intervalSeconds, CATCH_UP_SECONDS);
        return [id, intervalSeconds, nextRun(id, every, toSeconds(now))];
      }),
      ...remove,
    );
    return applied === 1;
  }

  /**
   * Moves due runs to the pending set and sets each monitor's next run. If
   * taken + skipped equals the limit, more may be due: call it again.
   * Returns null if Redis has lost its data, so a sync is needed first.
   */
  async takeDue(
    now: Date,
    limit = 1000,
  ): Promise<{ taken: number; skipped: number } | null> {
    const result = (await this.#redis.eval(
      takeDueScript,
      4,
      ...[DUE, INTERVALS, PENDING, VERSION],
      ...[toSeconds(now), limit, GRACE_SECONDS, CATCH_UP_SECONDS],
    )) as [number, number] | null;
    if (!result) return null;
    const [taken, skipped] = result;
    return { taken, skipped };
  }

  /**
   * Taken runs that may not be queued yet, oldest first. It includes runs
   * left by a scheduler that crashed, however old they are.
   */
  async pending(limit = 1000): Promise<Run[]> {
    const runs = await this.#redis.zrange(PENDING, 0, limit - 1);
    return runs.map((run) => {
      const [id, time] = run.split('-');
      return { monitorId: Number(id), scheduledAt: new Date(Number(time)) };
    });
  }

  pendingCount(): Promise<number> {
    return this.#redis.zcard(PENDING);
  }

  /** Call this only once the jobs of these runs are safely queued. */
  async clearPending(runs: Run[]): Promise<void> {
    if (runs.length > 0) await this.#redis.zrem(PENDING, ...runs.map(runId));
  }
}

/**
 * The same run always has the same ID, so BullMQ ignores a second job for it
 * while the first one still exists.
 */
export function runId({ monitorId, scheduledAt }: Run): string {
  return `${monitorId}-${scheduledAt.getTime()}`;
}

/**
 * The first time after now where time mod every = id mod every. This fixed
 * offset spreads the monitors out. take-due.lua has the same rule.
 */
function nextRun(id: number, every: number, now: number): number {
  // Unlike in Lua, % is negative here when the left side is.
  const wait = (((id - now - 1) % every) + every) % every;
  return now + 1 + wait;
}

function toSeconds(time: Date): number {
  return Math.floor(time.getTime() / 1000);
}

function readScript(name: string): string {
  return readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
}
