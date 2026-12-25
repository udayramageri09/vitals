import { readFileSync } from 'node:fs';
import type { Redis } from 'ioredis';

const DUE = 'vitals:scheduler:due';
const INTERVALS = 'vitals:scheduler:intervals';
const PENDING = 'vitals:scheduler:pending';

/** A run later than this is skipped, not queued. */
const GRACE_SECONDS = 5;
/** The longest a new monitor, or one that missed a run, has to wait. */
const CATCH_UP_SECONDS = 60;

const takeDueScript = readFileSync(
  new URL('./take-due.lua', import.meta.url),
  'utf8',
);

export interface ScheduledMonitor {
  id: number;
  intervalSeconds: number;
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

  /**
   * Adds monitors, or gives existing ones a new interval. Their first run is
   * within a minute, or within the interval if that is shorter.
   */
  async setMonitors(monitors: ScheduledMonitor[], now: Date): Promise<void> {
    if (monitors.length === 0) return;
    const scores: number[] = [];
    const intervals: number[] = [];
    for (const { id, intervalSeconds } of monitors) {
      const every = Math.min(intervalSeconds, CATCH_UP_SECONDS);
      scores.push(nextRun(id, every, toSeconds(now)), id);
      intervals.push(id, intervalSeconds);
    }
    // Both or neither: the script needs the interval of every due monitor.
    const results = await this.#redis
      .multi()
      .hset(INTERVALS, ...intervals)
      .zadd(DUE, ...scores)
      .exec();
    for (const [error] of results ?? []) if (error) throw error;
  }

  /**
   * Moves due runs to the pending set and sets each monitor's next run. If
   * taken + skipped equals the limit, more may be due: call it again.
   */
  async takeDue(
    now: Date,
    limit = 1000,
  ): Promise<{ taken: number; skipped: number }> {
    const [taken, skipped] = (await this.#redis.eval(
      takeDueScript,
      3,
      ...[DUE, INTERVALS, PENDING],
      ...[toSeconds(now), limit, GRACE_SECONDS, CATCH_UP_SECONDS],
    )) as [number, number];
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

  /** Call this only once the jobs of these runs are safely queued. */
  async clearPending(runs: Run[]): Promise<void> {
    if (runs.length > 0) await this.#redis.zrem(PENDING, ...runs.map(runId));
  }
}

/** The same run always has the same ID, so it can't be queued twice. */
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
