import { createDb } from '@vitals/db';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { resetDatabase } from '../packages/db/test/reset.ts';
import { testTarget } from '../packages/db/test/test-url.ts';
import { readDrift } from './drift.ts';

const db = createDb(testTarget().url);
const start = Date.parse('2026-01-01T10:00:00Z');

beforeAll(async () => {
  await resetDatabase(db);
  await db.$executeRaw`
    CREATE TABLE check_results_20260101 PARTITION OF check_results
    FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-01-02 00:00:00+00')`;
});

afterAll(async () => {
  await db.$executeRaw`DROP TABLE IF EXISTS check_results_20260101`;
  await db.$disconnect();
});

test('the drift leaves out re-checks', async () => {
  const user = await db.user.create({ data: { githubId: 1n, login: 'bench' } });
  const { id: monitorId } = await db.monitor.create({
    data: { userId: user.id, name: 'x', type: 'http', target: 'http://a.test' },
  });
  /** A check that started this late. */
  const row = (seconds: number, lateMs: number, isRecheck: boolean) => ({
    monitorId,
    scheduledAt: new Date(start + seconds * 1000),
    startedAt: new Date(start + seconds * 1000 + lateMs),
    totalMs: 1,
    ok: true,
    isRecheck,
  });
  await db.checkResult.createMany({
    data: [
      row(0, 10, false),
      row(5, 9000, true),
      row(30, 20, false),
      row(35, 0, true),
      row(60, 30, false),
      // After the end.
      row(90, 5000, false),
    ],
  });

  expect(await readDrift(db, start, start + 90_000)).toEqual({
    p50: 20,
    p99: 30,
    max: 30,
  });
});
