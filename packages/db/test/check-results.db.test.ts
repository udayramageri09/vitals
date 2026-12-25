import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { createDb } from '../src/index.ts';
import { runPrisma } from './prisma.ts';
import { resetDatabase } from './reset.ts';
import { testTarget } from './test-url.ts';

const target = testTarget();
const db = createDb(target.url);

let monitorId: number;

// Partitions for 1 and 2 January 2026, and none for the 3rd. They are made
// on India time on purpose: the +00 must still make them UTC days.
beforeAll(async () => {
  await db.$transaction([
    db.$executeRaw`SET LOCAL timezone = 'Asia/Kolkata'`,
    db.$executeRaw`
      CREATE TABLE check_results_20260101 PARTITION OF check_results
      FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-01-02 00:00:00+00')`,
    db.$executeRaw`
      CREATE TABLE check_results_20260102 PARTITION OF check_results
      FOR VALUES FROM ('2026-01-02 00:00:00+00') TO ('2026-01-03 00:00:00+00')`,
  ]);
});

beforeEach(async () => {
  await resetDatabase(db);
  monitorId = await createMonitor(1n);
});

afterAll(async () => {
  await db.$executeRaw`
    DROP TABLE IF EXISTS check_results_20260101, check_results_20260102`;
  await db.$disconnect();
});

async function createMonitor(githubId: bigint): Promise<number> {
  const monitor = await db.monitor.create({
    data: {
      name: 'Example',
      type: 'http',
      target: 'https://example.com',
      user: { create: { githubId, login: 'uday' } },
    },
  });
  return monitor.id;
}

function result(scheduledAt: string) {
  const time = new Date(scheduledAt);
  return {
    monitorId,
    scheduledAt: time,
    startedAt: time,
    ok: true,
    totalMs: 120,
  };
}

test('the table is partitioned by scheduled time', async () => {
  expect(
    await db.$queryRaw`
      SELECT pg_get_partkeydef('check_results'::regclass) AS key`,
  ).toEqual([{ key: 'RANGE (scheduled_at)' }]);
});

test('a failed DNS lookup is saved without the later stages', async () => {
  const saved = await db.checkResult.create({
    data: {
      ...result('2026-01-01T10:00:00Z'),
      ok: false,
      failureReason: 'dns_not_found',
      dnsMs: 35,
      totalMs: 35,
    },
  });

  expect(saved).toMatchObject({
    dnsMs: 35,
    tcpMs: null,
    tlsMs: null,
    ttfbMs: null,
    statusCode: null,
    certExpiresAt: null,
  });
});

test.each([
  { ok: true, failureReason: 'timeout' },
  { ok: false, failureReason: null },
])('rejects a result with %j', async (outcome) => {
  await expect(
    db.checkResult.create({
      data: { ...result('2026-01-01T10:00:00Z'), ...outcome },
    }),
  ).rejects.toThrow('check_results_failure_reason_check');
});

test('saving the same check twice keeps the first result', async () => {
  const data = result('2026-01-01T10:00:00Z');
  await db.checkResult.create({ data });

  await expect(db.checkResult.create({ data })).rejects.toMatchObject({
    code: 'P2002',
  });
  const retry = await db.checkResult.createMany({
    data: { ...data, totalMs: 999 },
    skipDuplicates: true,
  });

  expect(retry.count).toBe(0);
  expect(await db.checkResult.findMany()).toMatchObject([{ totalMs: 120 }]);
});

test('two monitors can be checked at the same time', async () => {
  const data = result('2026-01-01T10:00:00Z');
  const otherId = await createMonitor(2n);

  const { count } = await db.checkResult.createMany({
    data: [data, { ...data, monitorId: otherId }],
  });

  expect(count).toBe(2);
});

test('a new partition starts at 00:00 UTC', async () => {
  await db.checkResult.createMany({
    data: [
      result('2026-01-01T00:00:00.000Z'),
      result('2026-01-01T23:59:59.999Z'),
      result('2026-01-02T00:00:00.000Z'),
    ],
  });

  expect(
    await db.$queryRaw`
      SELECT tableoid::regclass::text AS partition FROM check_results
      ORDER BY scheduled_at`,
  ).toEqual([
    { partition: 'check_results_20260101' },
    { partition: 'check_results_20260101' },
    { partition: 'check_results_20260102' },
  ]);
});

test('without a partition for one row, the whole batch fails', async () => {
  await expect(
    db.checkResult.createMany({
      data: [result('2026-01-02T23:59:30Z'), result('2026-01-03T00:00:00Z')],
      skipDuplicates: true,
    }),
  ).rejects.toThrow('no partition of relation "check_results" found for row');

  expect(await db.checkResult.count()).toBe(0);
});

test('deleting a monitor deletes its results on every day', async () => {
  const otherId = await createMonitor(2n);
  const days = [result('2026-01-01T10:00:00Z'), result('2026-01-02T10:00:00Z')];
  await db.checkResult.createMany({
    data: [...days, ...days.map((day) => ({ ...day, monitorId: otherId }))],
  });

  await db.monitor.delete({ where: { id: monitorId } });

  const left = await db.checkResult.findMany();
  expect(left.map((row) => row.monitorId)).toEqual([otherId, otherId]);
  // A check that was still running cannot save its result any more.
  await expect(
    db.checkResult.create({ data: result('2026-01-01T11:00:00Z') }),
  ).rejects.toMatchObject({ code: 'P2003' });
});

test(
  'Prisma would not remove the partitions',
  { timeout: 30_000 },
  async () => {
    const diff = [
      ...['migrate', 'diff', '--from-config-datasource'],
      ...['--to-schema', 'prisma/schema.prisma', '--script'],
    ];
    expect(await runPrisma(diff, target)).toContain(
      'This is an empty migration',
    );

    // The same command does want to remove an ordinary table it doesn't know.
    await db.$executeRaw`CREATE TABLE stray (id int)`;
    try {
      expect(await runPrisma(diff, target)).toContain('DROP TABLE "stray"');
    } finally {
      await db.$executeRaw`DROP TABLE stray`;
    }
  },
);
