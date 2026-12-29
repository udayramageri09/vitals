import { createDb } from '@vitals/db';
import type { ProbeResult } from '@vitals/probe';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { startDropReplyProxy } from '../test/drop-reply-proxy.ts';
import { editTarget } from '../test/edit-target.ts';
import type { Run } from './due-set.ts';
import { readCheck, saveResult } from './results.ts';

const url = testTarget().url;
const db = createDb(url);
const scheduledAt = new Date('2026-01-01T10:00:00Z');
let run: Run;

const down: ProbeResult = {
  startedAt: new Date('2026-01-01T10:00:00.123Z'),
  ok: false,
  failureReason: 'http_status',
  totalMs: 120,
  dnsMs: 10,
  tcpMs: 20,
  tlsMs: 30,
  ttfbMs: 60,
  statusCode: 503,
  certExpiresAt: new Date('2026-06-01T00:00:00Z'),
};
/** What a second probe of the same run could find. */
const upLater: ProbeResult = {
  ...down,
  startedAt: new Date('2026-01-01T10:00:40Z'),
  ok: true,
  failureReason: null,
  totalMs: 90,
  statusCode: 200,
};

beforeAll(async () => {
  await db.$executeRaw`
    CREATE TABLE check_results_20260101 PARTITION OF check_results
    FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-01-02 00:00:00+00')`;
});

beforeEach(async () => {
  await resetDatabase(db);
  const monitor = await db.monitor.create({
    data: {
      name: 'Example',
      type: 'http',
      target: 'http://127.0.0.1:1/',
      intervalSeconds: 60,
      timeoutMs: 5000,
      user: { create: { githubId: 1n, login: 'uday' } },
    },
  });
  run = { monitorId: monitor.id, scheduledAt };
});

afterAll(async () => {
  await db.$executeRaw`DROP TABLE IF EXISTS check_results_20260101`;
  await db.$disconnect();
});

const pause = () =>
  db.monitor.update({
    where: { id: run.monitorId },
    data: { isActive: false },
  });
const remove = () => db.monitor.delete({ where: { id: run.monitorId } });

test('an active monitor is ready to check', async () => {
  expect(await readCheck(db, run)).toEqual({
    state: 'ready',
    target: {
      type: 'http',
      target: 'http://127.0.0.1:1/',
      timeoutMs: 5000,
      intervalSeconds: 60,
      targetVersion: 1,
    },
  });
});

test('a paused monitor is not checked', async () => {
  await pause();

  expect(await readCheck(db, run)).toEqual({ state: 'paused' });
});

test('a saved run is found, but not for another time', async () => {
  const row = await saveResult(db, run, down, 1);

  expect(await readCheck(db, run)).toEqual({ state: 'saved', row });
  const next = { ...run, scheduledAt: new Date('2026-01-01T10:01:00Z') };
  expect(await readCheck(db, next)).toMatchObject({ state: 'ready' });
});

test('a monitor paused after its result was saved still returns it', async () => {
  const row = await saveResult(db, run, down, 1);
  await pause();

  expect(await readCheck(db, run)).toEqual({ state: 'saved', row });
});

test('a deleted monitor has nothing to check or publish', async () => {
  await saveResult(db, run, down, 1);
  await remove();

  expect(await readCheck(db, run)).toEqual({ state: 'deleted' });
});

test('a down site is saved as a row, and that row is returned', async () => {
  const saved = await saveResult(db, run, down, 1);

  expect(saved).toEqual({
    ...run,
    ...down,
    isRecheck: false,
    targetVersion: 1,
  });
  expect(await db.checkResult.findMany()).toEqual([saved]);
});

test('a repeat gets the first row back and does not change it', async () => {
  const first = await saveResult(db, run, down, 1);

  expect(await saveResult(db, run, upLater, 1)).toEqual(first);
  expect(await db.checkResult.findMany()).toEqual([first]);
});

test('a result keeps the version of the target that was read', async () => {
  const before = await readCheck(db, run);
  if (before.state !== 'ready') throw new Error(before.state);
  await editTarget(db, run.monitorId, 'http://127.0.0.1:2/');

  await saveResult(db, run, down, before.target.targetVersion);

  expect(await db.checkResult.findMany()).toMatchObject([{ targetVersion: 1 }]);
  const next = { ...run, scheduledAt: new Date('2026-01-01T10:01:00Z') };
  expect(await readCheck(db, next)).toMatchObject({
    target: { target: 'http://127.0.0.1:2/', targetVersion: 2 },
  });
});

test('two jobs saving the same run at once agree on one row', async () => {
  const saved = await Promise.all([
    saveResult(db, run, down, 1),
    saveResult(db, run, upLater, 1),
  ]);

  const rows = await db.checkResult.findMany();
  expect(rows).toHaveLength(1);
  expect(saved).toEqual([rows[0], rows[0]]);
});

test('a result is discarded if its monitor was deleted meanwhile', async () => {
  await remove();

  expect(await saveResult(db, run, down, 1)).toBeNull();
  expect(await db.checkResult.count()).toBe(0);
});

test('a retry returns the row whose insert only seemed to fail', async () => {
  const proxy = await startDropReplyProxy(url, 'INSERT INTO');
  const client = createDb(proxy.url, {
    maxConnections: 1,
    queryTimeoutMs: 500,
  });
  try {
    await expect(saveResult(client, run, down, 1)).rejects.toThrow(
      'Query read timeout',
    );
    await proxy.dropped;
    // Postgres did save it, although the client was told nothing.
    expect(await db.checkResult.count()).toBe(1);

    const saved = await saveResult(client, run, down, 1);

    expect(saved).toEqual({
      ...run,
      ...down,
      isRecheck: false,
      targetVersion: 1,
    });
    expect(await db.checkResult.findMany()).toEqual([saved]);
  } finally {
    await client.$disconnect();
    await proxy.close();
  }
}, 10_000);
