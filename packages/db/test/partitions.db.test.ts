import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  createDb,
  maintainPartitions,
  type PartitionJobOptions,
} from '../src/index.ts';
import { startHangingProxy } from './hanging-proxy.ts';
import { schemaDiff } from './prisma.ts';
import { resetDatabase } from './reset.ts';
import { testTarget } from './test-url.ts';

const target = testTarget();
const db = createDb(target.url);

// Today is 15 March 2026, so results are kept from 13 February onwards.
const NOW = new Date('2026-03-15T10:00:00Z');
const TODAY_AND_NEXT_7 = [15, 16, 17, 18, 19, 20, 21, 22].map(
  (day) => `check_results_202603${day}`,
);

const log = { info: vi.fn(), error: vi.fn<(message: string) => void>() };

/** Runs the job as if it were 15 March, with short waits. */
function runJob(options: PartitionJobOptions = {}) {
  return maintainPartitions(target.url, {
    now: NOW,
    lockTimeoutMs: 200,
    log,
    ...options,
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  await resetDatabase(db);
});

afterEach(async () => {
  for (const name of [...(await partitions()), ...(await looseTables())]) {
    await db.$executeRawUnsafe(`DROP TABLE "${name}"`);
  }
});

afterAll(async () => {
  await db.$disconnect();
});

async function partitions(): Promise<string[]> {
  const rows = await db.$queryRaw<{ name: string }[]>`
    SELECT inhrelid::regclass::text AS name FROM pg_inherits
    WHERE inhparent = 'check_results'::regclass ORDER BY name`;
  return rows.map((row) => row.name);
}

/** Tables named like a partition that are not attached. */
async function looseTables(): Promise<string[]> {
  const rows = await db.$queryRaw<{ name: string }[]>`
    SELECT relname::text AS name FROM pg_class
    WHERE relname LIKE 'check_results_%' AND relkind = 'r'
      AND NOT relispartition ORDER BY name`;
  return rows.map((row) => row.name);
}

/** Adds the partition for one day, such as '2026-02-12'. */
async function addPartition(date: string): Promise<string> {
  const name = `check_results_${date.replaceAll('-', '')}`;
  const next = new Date(Date.parse(date) + 86_400_000).toISOString();
  await db.$executeRawUnsafe(`
    CREATE TABLE ${name} PARTITION OF check_results
    FOR VALUES FROM ('${date} 00:00:00+00') TO ('${next}')`);
  return name;
}

async function saveResults(...times: string[]) {
  const monitor = await db.monitor.create({
    data: {
      name: 'Example',
      type: 'http',
      target: 'https://example.com',
      user: { create: { githubId: 1n, login: 'uday' } },
    },
  });
  await db.checkResult.createMany({
    data: times.map((time) => ({
      monitorId: monitor.id,
      scheduledAt: new Date(time),
      startedAt: new Date(time),
      ok: true,
      totalMs: 120,
    })),
  });
}

/** Runs one statement in a transaction that stays open until release(). */
async function holdOpen(sql: string): Promise<() => Promise<void>> {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const transaction = db.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(sql);
      started.resolve();
      await gate.promise;
    },
    { timeout: 20_000 },
  );
  await Promise.race([started.promise, transaction]);
  return async () => {
    gate.resolve();
    await transaction;
  };
}

const errors = () => log.error.mock.calls.map(([message]) => message);

test('an empty database gets today and the next 7 days', async () => {
  const result = await runJob();

  expect(result).toEqual({
    created: TODAY_AND_NEXT_7,
    dropped: [],
    todayReady: true,
    ok: true,
  });
  expect(await partitions()).toEqual(TODAY_AND_NEXT_7);
  expect(errors()).toEqual([]);
  await saveResults('2026-03-15T00:00:00Z', '2026-03-22T23:59:59.999Z');
  expect(await db.checkResult.count()).toBe(2);
});

test('a second run has nothing to do', async () => {
  await runJob();

  expect(await runJob()).toEqual({
    created: [],
    dropped: [],
    todayReady: true,
    ok: true,
  });
  expect(await partitions()).toEqual(TODAY_AND_NEXT_7);
});

test('two copies at once do the work only once', async () => {
  await addPartition('2026-02-12');

  const [a, b] = await Promise.all([runJob(), runJob()]);

  expect([...a.created, ...b.created].sort()).toEqual(TODAY_AND_NEXT_7);
  expect([...a.dropped, ...b.dropped]).toEqual(['check_results_20260212']);
  expect(errors()).toEqual([]);
});

test('gives up if another copy never finishes', async () => {
  const release = await holdOpen('SELECT pg_advisory_xact_lock(20261225)');
  try {
    const result = await runJob({ jobTimeoutMs: 200 });

    expect(result).toEqual({
      created: [],
      dropped: [],
      todayReady: false,
      ok: false,
    });
    expect(errors()[0]).toMatch(/could not get the job lock: .*lock timeout/);
  } finally {
    await release();
  }
});

test.each([
  ['Postgres notices that the connection was closed', true],
  ['the network is cut, so Postgres never hears of it', false],
])(
  'a hung job ends and releases its lock when %s',
  async (_case, tellServer) => {
    // Everything works until the first partition is created. By then the job
    // holds its lock. After that, no reply ever comes.
    const proxy = await startHangingProxy(
      target.url,
      'CREATE TABLE',
      tellServer,
    );
    try {
      const start = Date.now();
      await expect(
        maintainPartitions(proxy.url, { now: NOW, log, timeLimitMs: 1000 }),
      ).rejects.toThrow('not finished after 1 s');
      expect(proxy.hanging()).toBe(true);
      expect(Date.now() - start).toBeLessThan(2000);
      // The caller logs the one error that is thrown.
      expect(errors()).toEqual([]);

      // The retry can only do this if the lock is free again.
      const retry = await runJob({ jobTimeoutMs: 5000 });
      expect(retry).toMatchObject({ created: TODAY_AND_NEXT_7, ok: true });
    } finally {
      await proxy.close();
    }
  },
);

test('a server that accepts but never replies does not hang the job', async () => {
  const proxy = await startHangingProxy(target.url, '', true);
  try {
    await expect(
      maintainPartitions(proxy.url, { now: NOW, log, timeLimitMs: 500 }),
    ).rejects.toThrow('not finished after 0.5 s');
  } finally {
    await proxy.close();
  }
});

test('keeps 30 full days before today, and drops the day before', async () => {
  await addPartition('2026-02-12');
  await addPartition('2026-02-13');
  await saveResults('2026-02-12T23:59:59.999Z', '2026-02-13T00:00:00Z');

  // The last moment of 15 March, then the first moment of 16 March.
  const before = await runJob({ now: new Date('2026-03-15T23:59:59.999Z') });
  expect(before.dropped).toEqual(['check_results_20260212']);
  const left = await db.checkResult.findMany();
  expect(left).toMatchObject([
    { scheduledAt: new Date('2026-02-13T00:00:00Z') },
  ]);

  const after = await runJob({ now: new Date('2026-03-16T00:00:00Z') });
  expect(after.dropped).toEqual(['check_results_20260213']);
  expect(errors()).toEqual([]);
});

test('uses UTC days when the database default is India time', async () => {
  await addPartition('2026-02-11');
  await addPartition('2026-02-12');
  await db.$executeRawUnsafe(
    `ALTER DATABASE "${target.database}" SET timezone = 'Asia/Kolkata'`,
  );
  try {
    // Already 01:30 on 15 March in India, but still 14 March in UTC.
    const result = await runJob({ now: new Date('2026-03-14T20:00:00Z') });

    expect(result.created[0]).toBe('check_results_20260314');
    expect(result.dropped).toEqual(['check_results_20260211']);
    expect(result.ok).toBe(true);
  } finally {
    await db.$executeRawUnsafe(
      `ALTER DATABASE "${target.database}" RESET timezone`,
    );
  }
  expect(await partitions()).toContain('check_results_20260212');
  await saveResults('2026-03-14T00:00:00Z', '2026-03-14T23:59:59.999Z');
  expect(
    await db.$queryRaw`
      SELECT DISTINCT tableoid::regclass::text AS name FROM check_results`,
  ).toEqual([{ name: 'check_results_20260314' }]);
});

test('creates partitions while an insert is still open', async () => {
  await addPartition('2026-03-15');
  await saveResults('2026-03-15T01:00:00Z');
  const release = await holdOpen(`
    INSERT INTO check_results (monitor_id, scheduled_at, started_at, ok, total_ms)
    SELECT id, '2026-03-15 02:00:00+00', now(), true, 5 FROM monitors`);
  try {
    const { created, ok } = await runJob();

    expect(created).toEqual(TODAY_AND_NEXT_7.slice(1));
    expect(ok).toBe(true);
  } finally {
    await release();
  }
});

test('if one day times out, the other days are still created', async () => {
  // An open change to monitors makes ATTACH wait. Let go after one failure.
  const release = await holdOpen('LOCK TABLE monitors IN ROW EXCLUSIVE MODE');
  let released: Promise<void> | undefined;
  log.error.mockImplementationOnce(() => {
    released = release();
  });

  const result = await runJob({ lockTimeoutMs: 500 });
  await released;

  expect(result.created).toEqual(TODAY_AND_NEXT_7.slice(1));
  expect(result).toMatchObject({ todayReady: false, ok: false });
  expect(errors()).toEqual([
    expect.stringMatching(/could not create check_results_20260315: .*timeout/),
    expect.stringMatching(/can't be saved without check_results_20260315$/),
  ]);
  // The table was created in the same transaction, so it is gone too.
  expect(await looseTables()).toEqual([]);
  expect((await runJob()).created).toEqual(['check_results_20260315']);
});

test('logs an error when fewer than 3 future days exist', async () => {
  for (const day of [15, 16, 17]) await addPartition(`2026-03-${day}`);
  const release = await holdOpen('LOCK TABLE monitors IN ROW EXCLUSIVE MODE');
  try {
    // Today's exists, so results can still be saved.
    expect(await runJob()).toMatchObject({ todayReady: true, ok: false });
  } finally {
    await release();
  }

  expect(errors().at(-1)).toBe(
    "Partition job: results can't be saved without check_results_20260318",
  );
});

test('finishes a detach that was interrupted', async () => {
  const name = await addPartition('2026-02-12');
  await addPartition('2026-03-15');
  // An open read of check_results makes the detach wait, then time out.
  const release = await holdOpen('SELECT count(*) FROM check_results');
  try {
    expect((await runJob()).dropped).toEqual([]);
  } finally {
    await release();
  }
  expect(errors()[0]).toMatch(/could not detach check_results_20260212/);
  expect(
    await db.$queryRaw`
      SELECT inhrelid::regclass::text AS name FROM pg_inherits
      WHERE inhdetachpending`,
  ).toEqual([{ name }]);

  expect(await runJob()).toMatchObject({ dropped: [name], ok: true });
  expect(await looseTables()).toEqual([]);
});

test(
  'drops a table that an earlier run detached but could not drop',
  { timeout: 30_000 },
  async () => {
    const name = await addPartition('2026-02-12');
    // An open read of monitors allows the detach but blocks the drop.
    const release = await holdOpen('SELECT count(*) FROM monitors');
    try {
      expect((await runJob()).dropped).toEqual([]);
    } finally {
      await release();
    }
    expect(errors()[0]).toMatch(/could not drop check_results_20260212/);
    expect(await looseTables()).toEqual([name]);
    // Until it is dropped, Prisma sees a table it doesn't know.
    expect(await schemaDiff(target)).toContain(`DROP TABLE "${name}"`);

    expect(await runJob()).toMatchObject({ dropped: [name], ok: true });

    expect(await looseTables()).toEqual([]);
    expect(await schemaDiff(target)).toContain('This is an empty migration');
  },
);

const rangeCheck = (from: string, to: string) =>
  `CHECK (scheduled_at IS NOT NULL
    AND scheduled_at >= '${from} 00:00:00+00'::timestamptz(3)
    AND scheduled_at < '${to} 00:00:00+00'::timestamptz(3))`;

test('drops an old table whose CHECK is for the day in its name', async () => {
  const name = 'check_results_20260101';
  const check = rangeCheck('2026-01-01', '2026-01-02');
  await db.$executeRawUnsafe(
    `CREATE TABLE ${name} (scheduled_at timestamptz(3) ${check})`,
  );

  expect(await runJob()).toMatchObject({ dropped: [name], ok: true });
});

test.each([
  ['no CHECK', '20260101', ''],
  [
    'a CHECK for another day',
    '20260101',
    rangeCheck('2026-01-02', '2026-01-03'),
  ],
  ['a CHECK for two days', '20260101', rangeCheck('2026-01-01', '2026-01-03')],
  ['a date that does not exist', '20260231', ''],
])(
  'logs and keeps an old-looking table with %s',
  async (_case, date, check) => {
    const name = `check_results_${date}`;
    await db.$executeRawUnsafe(
      `CREATE TABLE ${name} (scheduled_at timestamptz(3) ${check})`,
    );

    const result = await runJob();

    expect(result).toMatchObject({ dropped: [], ok: false });
    expect(await looseTables()).toEqual([name]);
    expect(errors()).toEqual([
      `Partition job: left ${name} alone: no CHECK proves it holds only that day`,
    ]);
  },
);

test.each([
  ['two days', "FROM ('2026-01-01 00:00:00+00') TO ('2026-01-03 00:00:00+00')"],
  ['no lower limit', "FROM (MINVALUE) TO ('2026-01-02 00:00:00+00')"],
])('never detaches a partition with %s', async (_case, limits) => {
  const name = 'check_results_20260101';
  await db.$executeRawUnsafe(
    `CREATE TABLE ${name} PARTITION OF check_results FOR VALUES ${limits}`,
  );

  expect(await runJob()).toMatchObject({ dropped: [], ok: false });

  expect(await partitions()).toEqual([name, ...TODAY_AND_NEXT_7]);
  expect(errors()).toEqual([
    `Partition job: left ${name} alone: its limits are not the day in its name`,
  ]);
});

test('logs and keeps a detached table that is not old enough', async () => {
  const name = await addPartition('2026-02-13');
  await db.$executeRawUnsafe(
    `ALTER TABLE check_results DETACH PARTITION ${name} CONCURRENTLY`,
  );

  expect((await runJob()).dropped).toEqual([]);

  expect(await looseTables()).toEqual([name]);
  expect(errors()).toEqual([
    `Partition job: left ${name} alone: it is detached, but not old enough to drop`,
  ]);
});
