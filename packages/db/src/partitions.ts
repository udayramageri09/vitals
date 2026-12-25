import { Socket } from 'node:net';
import { createDb, type Db } from './client.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Partitions are made for today and this many days after it. */
const DAYS_AHEAD = 7;
/** Fewer future days than this is an error: inserts will soon fail. */
const MIN_DAYS_AHEAD = 3;
/** Full days of results to keep, not counting today. */
const DAYS_KEPT = 30;
/** Any fixed number works, if nothing else in Vitals locks the same one. */
const JOB_LOCK = 20_261_225;

const PARTITION_NAME = '^check_results_[0-9]{8}$';

export interface PartitionJobOptions {
  now?: Date;
  /** The longest to wait for a table lock, for each partition. */
  lockTimeoutMs?: number;
  /** The longest to wait for another copy of the job to finish. */
  jobTimeoutMs?: number;
  /** The longest the whole job may take, even if Postgres stops replying. */
  timeLimitMs?: number;
  log?: Pick<Console, 'info' | 'error'>;
}

export interface PartitionJobResult {
  created: string[];
  dropped: string[];
  /** True if results can be saved today. */
  todayReady: boolean;
  /** True if everything worked and enough future days exist. */
  ok: boolean;
}

interface Partition {
  name: string;
  /** Null if the limit isn't a plain date, as in a default partition. */
  from: Date | null;
  to: Date | null;
  detachPending: boolean;
}

/**
 * Creates the check_results partitions that are needed soon and drops the
 * ones that are too old. Safe to run at any time, any number of times. A
 * partition that can't be handled is logged, and the next run tries again.
 * Throws if Postgres is down, or if the job takes longer than its time limit.
 */
export async function maintainPartitions(
  connectionString: string,
  options: PartitionJobOptions = {},
): Promise<PartitionJobResult> {
  const { now = new Date(), lockTimeoutMs = 1000 } = options;
  const { jobTimeoutMs = 30_000, log = console } = options;
  const { timeLimitMs = 120_000 } = options;
  const today = startOfUtcDay(now);
  const cutoff = addDays(today, -DAYS_KEPT);
  const created: string[] = [];
  const dropped: string[] = [];
  let ok = true;
  let todayReady = false;

  const fail = (message: string) => {
    ok = false;
    log.error(`Partition job: ${message}`);
  };
  /** Runs one step. If it fails, logs that and lets the job carry on. */
  const attempt = async (what: string, step: () => Promise<unknown>) => {
    try {
      await step();
      return true;
    } catch (error) {
      if (expired) throw error; // The whole job is over, not just this step.
      fail(`could not ${what}: ${reason(error)}`);
      return false;
    }
  };

  // The job lock and lock_timeout belong to one connection, so use only one.
  const sockets: Socket[] = [];
  let expired = false;
  const db = createDb(connectionString, {
    maxConnections: 1,
    createSocket() {
      // A new connection would not hold the job lock.
      if (expired) throw new Error('The partition job has ended.');
      const socket = new Socket();
      sockets.push(socket);
      return socket;
    },
  });

  // The limit is kept here, because Postgres can't report a timeout when it
  // no longer replies. Closing the socket ends the query that is waiting, and
  // Postgres then ends the session, which releases the job lock.
  let timer: NodeJS.Timeout | undefined;
  const timeLimit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true;
      for (const socket of sockets) socket.destroy();
      reject(
        new Error(
          `not finished after ${timeLimitMs / 1000} s, so its connection was closed`,
        ),
      );
    }, timeLimitMs);
  });
  const work = runJob();
  // After the time limit nobody waits for it, and it fails as intended.
  work.catch(() => {});
  try {
    await Promise.race([work, timeLimit]);
  } finally {
    clearTimeout(timer);
  }

  if (created.length > 0) log.info(`Partitions created: ${created.join(', ')}`);
  if (dropped.length > 0) log.info(`Partitions dropped: ${dropped.join(', ')}`);
  return { created, dropped, todayReady, ok };

  async function runJob() {
    try {
      await setServerTimeouts(db, timeLimitMs);
      await setLockTimeout(db, jobTimeoutMs);
      const locked = await attempt(
        'get the job lock',
        // Held until this connection closes.
        () => db.$executeRaw`SELECT pg_advisory_lock(${JOB_LOCK})`,
      );
      await setLockTimeout(db, lockTimeoutMs);

      if (locked) {
        await createMissing();
        await detachOld();
        await dropDetached();
      }
      await checkDaysAhead();
    } finally {
      await db.$disconnect();
    }
  }

  async function createMissing() {
    const existing = await listPartitions(db);
    for (let ahead = 0; ahead <= DAYS_AHEAD; ahead++) {
      const day = addDays(today, ahead);
      if (hasDay(existing, day)) continue;
      const name = partitionName(day);
      // CREATE TABLE ... PARTITION OF would wait for every open insert, and
      // make new ones wait too. ATTACH doesn't. In one transaction, a crash
      // can't leave a table behind that isn't attached.
      const done = await attempt(`create ${name}`, () =>
        db.$transaction([
          db.$executeRawUnsafe(
            `CREATE TABLE "${name}"
             (LIKE check_results INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`,
          ),
          db.$executeRawUnsafe(
            `ALTER TABLE check_results ATTACH PARTITION "${name}"
             FOR VALUES FROM ('${utcMidnight(day)}')
             TO ('${utcMidnight(addDays(day, 1))}')`,
          ),
        ]),
      );
      if (done) created.push(name);
    }
  }

  /** Detaches old partitions. dropDetached() then drops them. */
  async function detachOld() {
    for (const { name, from, to, detachPending } of await listPartitions(db)) {
      if (!detachPending) {
        const day = dayFromName(name);
        if (!day || !sameTime(from, day) || !sameTime(to, addDays(day, 1))) {
          fail(`left ${name} alone: its limits are not the day in its name`);
          continue;
        }
        if (addDays(day, 1) > cutoff) continue;
      }
      // CONCURRENTLY doesn't block inserts. If it is interrupted it leaves
      // the partition half detached, and only FINALIZE can complete that.
      const how = detachPending ? 'FINALIZE' : 'CONCURRENTLY';
      await attempt(`detach ${name}`, () =>
        db.$executeRawUnsafe(
          `ALTER TABLE check_results DETACH PARTITION "${name}" ${how}`,
        ),
      );
    }
  }

  /**
   * Drops old tables that are detached, by this run or an earlier one. The
   * name alone isn't proof of what is inside. When Postgres detaches a
   * partition concurrently it adds a CHECK with the old limits, so require
   * that CHECK, for the day in the name.
   */
  async function dropDetached() {
    for (const { name, checks } of await listDetached(db)) {
      const day = dayFromName(name);
      if (!day || !checks.includes(rangeCheck(day))) {
        fail(`left ${name} alone: no CHECK proves it holds only that day`);
      } else if (addDays(day, 1) > cutoff) {
        fail(`left ${name} alone: it is detached, but not old enough to drop`);
      } else if (
        // Because of its foreign key, this briefly locks monitors as well.
        await attempt(`drop ${name}`, () =>
          db.$executeRawUnsafe(`DROP TABLE "${name}"`),
        )
      ) {
        dropped.push(name);
      }
    }
  }

  async function checkDaysAhead() {
    const existing = await listPartitions(db);
    todayReady = hasDay(existing, today);
    const missing: string[] = [];
    for (let ahead = 0; ahead <= MIN_DAYS_AHEAD; ahead++) {
      const day = addDays(today, ahead);
      if (!hasDay(existing, day)) missing.push(partitionName(day));
    }
    if (missing.length > 0) {
      fail(`results can't be saved without ${missing.join(', ')}`);
    }
  }
}

/** Reads each partition's real limits from Postgres, not from its name. */
function listPartitions(db: Db): Promise<Partition[]> {
  return db.$queryRaw<Partition[]>`
    SELECT name, "detachPending",
      substring(limits FROM $$FROM [(]'([^']+)'[)]$$)::timestamptz AS "from",
      substring(limits FROM $$TO [(]'([^']+)'[)]$$)::timestamptz AS "to"
    FROM (
      SELECT c.relname::text AS name, i.inhdetachpending AS "detachPending",
        pg_get_expr(c.relpartbound, c.oid) AS limits
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = 'check_results'::regclass
        AND c.relname ~ ${PARTITION_NAME}
    ) AS partitions
    ORDER BY name`;
}

/** Finds ordinary tables that are named like a partition but aren't one. */
function listDetached(db: Db): Promise<{ name: string; checks: string[] }[]> {
  return db.$queryRaw<{ name: string; checks: string[] }[]>`
    SELECT c.relname::text AS name,
      ARRAY(
        SELECT pg_get_constraintdef(k.oid) FROM pg_constraint k
        WHERE k.conrelid = c.oid AND k.contype = 'c'
      ) AS checks
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind = 'r'
      AND NOT c.relispartition
      AND c.relname ~ ${PARTITION_NAME}
    ORDER BY name`;
}

/** The CHECK that Postgres 18 adds when it detaches this day's partition. */
function rangeCheck(day: Date): string {
  const time = (date: Date) =>
    `'${utcMidnight(date)}'::timestamp(3) with time zone`;
  return (
    `CHECK (((scheduled_at IS NOT NULL)` +
    ` AND (scheduled_at >= ${time(day)})` +
    ` AND (scheduled_at < ${time(addDays(day, 1))})))`
  );
}

/**
 * If the network is cut, Postgres never hears that the socket was closed. It
 * would keep the session, and with it the job lock, so give it limits too.
 */
async function setServerTimeouts(db: Db, ms: number): Promise<void> {
  await db.$executeRaw`
    SELECT set_config(name, ${String(ms)}, false)
    FROM unnest(ARRAY['statement_timeout', 'idle_session_timeout',
      'idle_in_transaction_session_timeout']) AS name`;
}

async function setLockTimeout(db: Db, ms: number): Promise<void> {
  await db.$executeRaw`SELECT set_config('lock_timeout', ${String(ms)}, false)`;
}

function hasDay(partitions: Partition[], day: Date): boolean {
  return partitions.some(
    (partition) => !partition.detachPending && sameTime(partition.from, day),
  );
}

function sameTime(a: Date | null, b: Date): boolean {
  return a?.getTime() === b.getTime();
}

function startOfUtcDay(time: Date): Date {
  return new Date(Math.floor(time.getTime() / DAY_MS) * DAY_MS);
}

/** UTC has no daylight saving, so every day is exactly 24 hours. */
function addDays(day: Date, count: number): Date {
  return new Date(day.getTime() + count * DAY_MS);
}

function isoDate(day: Date): string {
  return day.toISOString().slice(0, 10);
}

/** The +00 makes it midnight UTC whatever the session's time zone is. */
function utcMidnight(day: Date): string {
  return `${isoDate(day)} 00:00:00+00`;
}

function partitionName(day: Date): string {
  return `check_results_${isoDate(day).replaceAll('-', '')}`;
}

/** Returns undefined for a date that doesn't exist, such as 20260231. */
function dayFromName(name: string): Date | undefined {
  const digits = name.slice(-8);
  const day = new Date(
    `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6)}T00:00:00Z`,
  );
  if (Number.isNaN(day.getTime())) return undefined;
  return partitionName(day) === name ? day : undefined;
}

/** Prisma puts the useful part of a database error on the last line. */
function reason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.trim().split('\n').at(-1) ?? message;
}
