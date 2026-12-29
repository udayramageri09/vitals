import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import {
  createDb,
  isMonitorLimitError,
  maintainPartitions,
} from '../src/index.ts';
import { dropDatabase, recreateDatabase } from './global-setup.ts';
import { runPrisma, schemaDiff } from './prisma.ts';
import { checkTestUrl, testTarget, type TestTarget } from './test-url.ts';

const prismaDir = fileURLToPath(new URL('../prisma', import.meta.url));
const ALERT_TABLES = '_add_alert_tables';
const WAS_UP = '_add_was_up';
const MONITOR_LIMIT = '_limit_monitors_per_user';
const EDITED = '_add_edited_close_reason';

/** Applies only the migrations that came before the one with this name. */
async function migrateUntil(name: string, target: TestTarget): Promise<void> {
  const all = (await readdir(join(prismaDir, 'migrations'))).sort();
  const end = all.findIndex((folder) => folder.endsWith(name));
  if (end < 1) throw new Error(`Found nothing before ${name}.`);
  const dir = await mkdtemp(join(tmpdir(), 'vitals-migrations-'));
  try {
    for (const folder of all.slice(0, end)) {
      await cp(join(prismaDir, 'migrations', folder), join(dir, folder), {
        recursive: true,
      });
    }
    const config = join(dir, 'prisma.config.mjs');
    await writeFile(
      config,
      `export default ${JSON.stringify({
        schema: join(prismaDir, 'schema.prisma'),
        migrations: { path: dir },
        datasource: { url: target.url },
      })};`,
    );
    await runPrisma(['migrate', 'deploy', '--config', config], target);
  } finally {
    await rm(dir, { recursive: true });
  }
}

test('a database with rows and partitions gets the alert tables and new days', async () => {
  const url = new URL(testTarget().url);
  url.pathname = '/vitals_upgrade_test';
  const target = checkTestUrl(url.href);
  await recreateDatabase(target);
  const db = createDb(target.url);
  const log = { info: vi.fn(), error: vi.fn() };
  const runJob = (now: string) =>
    maintainPartitions(target.url, { now: new Date(now), log });
  try {
    await migrateUntil(ALERT_TABLES, target);
    await runJob('2026-03-15T10:00:00Z'); // 15 to 22 March
    // Plain SQL, because the client already knows the new columns.
    await db.$executeRaw`
      INSERT INTO users (github_id, login) VALUES (1, 'uday')`;
    await db.$executeRaw`
      INSERT INTO monitors (user_id, name, type, target)
      VALUES (1, 'Example', 'http', 'https://example.com')`;
    await db.$executeRaw`
      INSERT INTO incidents (monitor_id, opened_at, closed_at, cause) VALUES
        (1, '2026-03-15 09:00+00', '2026-03-15 09:05+00', 'http_status'),
        (1, '2026-03-15 10:00+00', NULL, 'http_status')`;
    await db.$executeRaw`
      INSERT INTO check_results
        (monitor_id, scheduled_at, started_at, ok, total_ms)
      VALUES (1, '2026-03-15 10:00+00', '2026-03-15 10:00+00', true, 120)`;

    await runPrisma(['migrate', 'deploy'], target);

    expect(await db.user.findMany()).toMatchObject([
      { login: 'uday', telegramChatId: null },
    ]);
    expect(
      await db.incident.findMany({ orderBy: { id: 'asc' } }),
    ).toMatchObject([
      { closedAt: new Date('2026-03-15T09:05:00Z'), closeReason: null },
      { closedAt: null, closeReason: null },
    ]);
    expect(await db.checkResult.findMany()).toMatchObject([
      { totalMs: 120, isRecheck: false },
    ]);

    // A day later, the job makes a partition from the changed table.
    const { created, ok } = await runJob('2026-03-16T10:00:00Z');
    expect({ created, ok }).toEqual({
      created: ['check_results_20260323'],
      ok: true,
    });
    const scheduledAt = new Date('2026-03-23T10:00:05.001Z');
    await db.checkResult.create({
      data: {
        monitorId: 1,
        scheduledAt,
        startedAt: scheduledAt,
        ok: true,
        totalMs: 90,
        isRecheck: true,
      },
    });
    expect(
      await db.$queryRaw`
        SELECT is_recheck, tableoid::regclass::text AS partition
        FROM check_results WHERE scheduled_at = ${scheduledAt}`,
    ).toEqual([{ is_recheck: true, partition: 'check_results_20260323' }]);

    // Prisma sees no drift, so migrate dev has no reason to ask for a reset.
    expect(await schemaDiff(target)).toContain('This is an empty migration');
    expect(log.error).not.toHaveBeenCalled();
  } finally {
    await db.$disconnect();
    await dropDatabase(target);
  }
}, 60_000);

test('monitors that already have a state count as having worked, new ones do not', async () => {
  const url = new URL(testTarget().url);
  url.pathname = '/vitals_upgrade_test';
  const target = checkTestUrl(url.href);
  await recreateDatabase(target);
  const db = createDb(target.url);
  try {
    await migrateUntil(WAS_UP, target);
    await db.$executeRaw`
      INSERT INTO users (github_id, login) VALUES (1, 'uday')`;
    await db.$executeRaw`
      INSERT INTO monitors (user_id, name, type, target)
      SELECT 1, 'Example ' || n, 'http', 'https://example.com'
      FROM generate_series(1, 3) AS n`;
    await db.$executeRaw`
      INSERT INTO monitor_states (monitor_id, status, last_scheduled_at) VALUES
        (1, 'up', '2026-03-15 10:00+00'),
        (2, 'down', '2026-03-15 10:00+00')`;

    await runPrisma(['migrate', 'deploy'], target);
    // As an older worker does, which doesn't know the column yet.
    await db.$executeRaw`
      INSERT INTO monitor_states (monitor_id, status, last_scheduled_at)
      VALUES (3, 'up', '2026-03-15 10:00+00')`;

    expect(
      await db.monitorState.findMany({ orderBy: { monitorId: 'asc' } }),
    ).toMatchObject([
      { monitorId: 1, status: 'up', wasUp: true },
      { monitorId: 2, status: 'down', wasUp: true },
      { monitorId: 3, status: 'up', wasUp: false },
    ]);
    expect(await schemaDiff(target)).toContain('This is an empty migration');
  } finally {
    await db.$disconnect();
    await dropDatabase(target);
  }
}, 60_000);

test('a user who already has more than 20 monitors keeps them', async () => {
  const url = new URL(testTarget().url);
  url.pathname = '/vitals_upgrade_test';
  const target = checkTestUrl(url.href);
  await recreateDatabase(target);
  const db = createDb(target.url);
  try {
    await migrateUntil(MONITOR_LIMIT, target);
    await db.$executeRaw`
      INSERT INTO users (github_id, login) VALUES (1, 'uday')`;
    const addMonitors = (count: number) => db.$executeRaw`
      INSERT INTO monitors (user_id, name, type, target)
      SELECT 1, 'Example ' || n, 'http', 'https://example.com'
      FROM generate_series(1, ${count}::int) AS n`;
    await addMonitors(25);

    await runPrisma(['migrate', 'deploy'], target);

    expect(await db.user.findMany()).toMatchObject([{ monitorLimit: 20 }]);
    await db.monitor.updateMany({ data: { isActive: false } });
    expect(await db.monitor.count({ where: { isActive: false } })).toBe(25);
    await expect(addMonitors(1)).rejects.toSatisfy(isMonitorLimitError);
    expect(await db.monitor.count()).toBe(25);
    expect(await schemaDiff(target)).toContain('This is an empty migration');
  } finally {
    await db.$disconnect();
    await dropDatabase(target);
  }
}, 60_000);

/** A database as the live one is before target_version, with one monitor. */
async function beforeTargetVersion() {
  const url = new URL(testTarget().url);
  url.pathname = '/vitals_upgrade_test';
  const target = checkTestUrl(url.href);
  await recreateDatabase(target);
  const db = createDb(target.url);
  const log = { info: vi.fn(), error: vi.fn() };
  const runJob = (now: string) =>
    maintainPartitions(target.url, { now: new Date(now), log });
  await migrateUntil(EDITED, target);
  await runJob('2026-03-15T10:00:00Z'); // 15 to 22 March
  await db.$executeRaw`INSERT INTO users (github_id, login) VALUES (1, 'uday')`;
  await db.$executeRaw`
    INSERT INTO monitors (user_id, name, type, target)
    VALUES (1, 'Example', 'http', 'https://example.com')`;
  return {
    db,
    log,
    runJob,
    target,
    drop: async () => {
      await db.$disconnect();
      await dropDatabase(target);
    },
  };
}

/** Plain SQL, as an older worker saves a result: without the new column. */
const oldInsert = (time: string) => `
  INSERT INTO check_results
    (monitor_id, scheduled_at, started_at, ok, total_ms, is_recheck)
  VALUES (1, '${time}', '${time}', true, 120, false)`;

test('results get version 1, in old partitions, new ones and from an older worker', async () => {
  const { db, log, runJob, target, drop } = await beforeTargetVersion();
  try {
    await db.$executeRawUnsafe(oldInsert('2026-03-15 10:00+00'));

    await runPrisma(['migrate', 'deploy'], target);
    expect(await runJob('2026-03-16T10:00:00Z')).toMatchObject({
      created: ['check_results_20260323'],
      ok: true,
    });
    await db.$executeRawUnsafe(oldInsert('2026-03-16 10:00+00'));
    await db.$executeRawUnsafe(oldInsert('2026-03-23 10:00+00'));

    expect(await db.monitor.findMany()).toMatchObject([{ targetVersion: 1 }]);
    expect(
      await db.$queryRaw`
        SELECT target_version, tableoid::regclass::text AS partition
        FROM check_results ORDER BY scheduled_at`,
    ).toEqual([
      { target_version: 1, partition: 'check_results_20260315' },
      { target_version: 1, partition: 'check_results_20260316' },
      { target_version: 1, partition: 'check_results_20260323' },
    ]);
    // Every partition has the same columns, whenever it was made.
    expect(
      await db.$queryRaw`
        SELECT count(*)::int AS partitions FROM pg_inherits i
        JOIN pg_attribute a ON a.attrelid = i.inhrelid
        WHERE i.inhparent = 'check_results'::regclass
          AND a.attname = 'target_version' AND a.attnotnull AND a.atthasdef`,
    ).toEqual([{ partitions: 9 }]);
    expect(await schemaDiff(target)).toContain('This is an empty migration');
    expect(log.error).not.toHaveBeenCalled();
  } finally {
    await drop();
  }
}, 60_000);

// The two orders in which a worker locks the tables. A migration that held both
// tables at once would deadlock with one of them.
test.each([
  [
    'saves a result',
    'LOCK TABLE check_results IN ROW EXCLUSIVE MODE',
    oldInsert('2026-03-15 11:00+00'),
  ],
  [
    'applies a result',
    'SELECT id FROM monitors WHERE id = 1 FOR NO KEY UPDATE',
    'SELECT count(*) FROM check_results',
  ],
])(
  'the migration waits for a worker that %s',
  async (_what, first, then) => {
    const { db, target, drop } = await beforeTargetVersion();
    try {
      const locked = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const worker = db.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(first);
          locked.resolve();
          await gate.promise;
          await tx.$executeRawUnsafe(then);
        },
        { timeout: 20_000 },
      );
      await locked.promise;
      const migrating = runPrisma(['migrate', 'deploy'], target);
      await vi.waitFor(
        async () =>
          expect(
            await db.$queryRaw`
            SELECT count(*)::int AS blocked FROM pg_stat_activity
            WHERE datname = current_database()
              AND cardinality(pg_blocking_pids(pid)) > 0`,
          ).toEqual([{ blocked: 1 }]),
        { timeout: 15_000, interval: 20 },
      );
      gate.resolve();

      await expect(Promise.all([worker, migrating])).resolves.toBeDefined();
      expect(await schemaDiff(target)).toContain('This is an empty migration');
    } finally {
      await drop();
    }
  },
  60_000,
);
