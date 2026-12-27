import { createDb } from '@vitals/db';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { applyResults } from './apply-results.ts';
import { CANCELLED } from './notifications.ts';
import { forgetPaused } from './paused.ts';

const url = testTarget().url;
const db = createDb(url);
const otherDb = createDb(url);
const at = (seconds: number) =>
  new Date(Date.parse('2026-01-01T10:00:00Z') + seconds * 1000);

beforeAll(async () => {
  await db.$executeRaw`
    CREATE TABLE check_results_20260101 PARTITION OF check_results
    FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-01-02 00:00:00+00')`;
});

beforeEach(async () => {
  await resetDatabase(db);
  await db.user.create({
    data: { githubId: 1n, login: 'uday', telegramChatId: '42' },
  });
});

afterAll(async () => {
  await db.$executeRaw`DROP TABLE IF EXISTS check_results_20260101`;
  await Promise.all([db.$disconnect(), otherDb.$disconnect()]);
});

async function addMonitor(): Promise<number> {
  const { id } = await db.monitor.create({
    data: {
      userId: 1,
      name: 'Example',
      type: 'http',
      target: 'http://127.0.0.1:1/',
    },
  });
  return id;
}

/** Saves a check and applies it, as a worker does. Without a reason it is up. */
async function check(
  monitorId: number,
  seconds: number,
  failureReason: string | null = null,
) {
  const run = { monitorId, scheduledAt: at(seconds) };
  await db.checkResult.create({
    data: {
      ...run,
      startedAt: at(seconds),
      totalMs: 100,
      ok: failureReason === null,
      failureReason,
    },
  });
  return applyResults(db, run, { alertsOn: true });
}
const fail = (monitorId: number, seconds: number) =>
  check(monitorId, seconds, 'tcp_timeout');

/** A monitor whose site has been down since second 0. */
async function addDownMonitor(): Promise<number> {
  const id = await addMonitor();
  await fail(id, 0);
  await fail(id, 5);
  return id;
}

const setActive = (id: number, isActive: boolean) =>
  db.monitor.update({ where: { id }, data: { isActive } });
const incidents = () => db.incident.findMany({ orderBy: { id: 'asc' } });
const states = () =>
  db.monitorState.findMany({ orderBy: { monitorId: 'asc' } });

/** Changes or locks a monitor in a transaction that stays open. */
async function holdMonitor(id: number, isActive: boolean) {
  const locked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const holder = db.$transaction(async (tx) => {
    await tx.monitor.update({ where: { id }, data: { isActive } });
    locked.resolve();
    await gate.promise;
  });
  await locked.promise;
  return async () => {
    gate.resolve();
    await holder;
  };
}
const waitForBlocked = (count: number) =>
  expect
    .poll(
      () => db.$queryRaw`
        SELECT count(*)::int AS blocked FROM pg_stat_activity
        WHERE datname = current_database()
          AND cardinality(pg_blocking_pids(pid)) > 0`,
      { timeout: 3000 },
    )
    .toEqual([{ blocked: count }]);

test('pausing during an outage closes the incident and deletes the state', async () => {
  const paused = await addDownMonitor();
  const active = await addDownMonitor();
  await setActive(paused, false);
  const before = Date.now();

  await forgetPaused(db);

  const [closed, open] = await incidents();
  expect(closed).toMatchObject({
    monitorId: paused,
    openedAt: at(0),
    closeReason: 'paused',
  });
  // The clock of Postgres may differ a little from ours.
  expect(Math.abs(closed!.closedAt!.getTime() - before)).toBeLessThan(5000);
  expect(open).toMatchObject({ monitorId: active, closedAt: null });
  expect(await states()).toMatchObject([{ monitorId: active, status: 'down' }]);
});

test('a paused monitor that is only suspect loses its state too', async () => {
  const id = await addMonitor();
  expect(await fail(id, 0)).toMatchObject({ status: 'suspect' });
  await setActive(id, false);

  await forgetPaused(db);

  expect(await states()).toEqual([]);
  expect(await incidents()).toEqual([]);
});

test('a resumed monitor counts as one that never worked', async () => {
  const id = await addMonitor();
  expect(await check(id, 0)).toMatchObject({ wasUp: true });
  await setActive(id, false);
  await forgetPaused(db);
  await setActive(id, true);

  // Its site became private during the pause.
  for (const seconds of [60, 65, 90]) {
    expect(await check(id, seconds, 'blocked_address')).toMatchObject({
      status: 'up',
      wasUp: false,
    });
  }

  expect(await incidents()).toEqual([]);
});

test('an incident that ended before the pause is not changed', async () => {
  const id = await addDownMonitor();
  await db.incident.updateMany({
    data: { closedAt: at(60), closeReason: 'recovered' },
  });
  const before = await incidents();
  await setActive(id, false);

  await forgetPaused(db);

  expect(await incidents()).toEqual(before);
});

test('closed_at is never before opened_at', async () => {
  const id = await addDownMonitor();
  // As if the clock of the worker were ahead of the one of Postgres.
  const openedAt = new Date(Date.now() + 60_000);
  await db.incident.updateMany({ data: { openedAt } });
  await setActive(id, false);

  await forgetPaused(db);

  expect(await incidents()).toMatchObject([
    { openedAt, closedAt: openedAt, closeReason: 'paused' },
  ]);
});

test('nothing changes if the monitor is resumed while it waits for the lock', async () => {
  const id = await addDownMonitor();
  await setActive(id, false);
  const before = [await states(), await incidents()];
  // Resumed, but not yet visible to others.
  const commit = await holdMonitor(id, true);
  const forgetting = forgetPaused(otherDb);
  await waitForBlocked(1);
  await commit();
  await forgetting;

  expect([await states(), await incidents()]).toEqual(before);
  // The outage simply goes on.
  expect(await fail(id, 30)).toMatchObject({ status: 'down' });
  expect(await incidents()).toHaveLength(1);
});

test('two workers at once close an incident once', async () => {
  const id = await addDownMonitor();
  await setActive(id, false);
  const release = await holdMonitor(id, false);
  const both = Promise.all([forgetPaused(db), forgetPaused(otherDb)]);
  await waitForBlocked(2);
  await release();
  await both;

  const after = await incidents();
  expect(after).toMatchObject([{ closeReason: 'paused' }]);
  expect(await states()).toEqual([]);
  // A later run doesn't move the end.
  await forgetPaused(db);
  expect(await incidents()).toEqual(after);
});

test('a monitor that fails does not stop the others', async () => {
  const ids = [
    await addDownMonitor(),
    await addDownMonitor(),
    await addDownMonitor(),
  ];
  await db.monitor.updateMany({ data: { isActive: false } });
  // Something holds the lock of the first one for too long.
  const release = await holdMonitor(ids[0]!, false);
  try {
    const forgetting = forgetPaused(otherDb, { waitMs: 300 });
    const failed = expect(forgetting).rejects.toThrow(
      `1 of 3 not done, first monitor ${ids[0]}: `,
    );
    await waitForBlocked(1);
    setTimeout(() => void release(), 600);
    await failed;
  } finally {
    await release();
  }

  // The first one is unchanged: neither closed nor without a state.
  expect(await incidents()).toMatchObject([
    { monitorId: ids[0], closedAt: null },
    { monitorId: ids[1], closeReason: 'paused' },
    { monitorId: ids[2], closeReason: 'paused' },
  ]);
  expect(await states()).toMatchObject([{ monitorId: ids[0] }]);

  await forgetPaused(db);
  expect(await states()).toEqual([]);
});

test.each([
  ['before the clean-up', false],
  ['after the clean-up', true],
])('a check that finishes %s brings nothing back', async (_name, cleaned) => {
  const id = await addDownMonitor();
  await setActive(id, false);
  if (cleaned) await forgetPaused(db);

  expect(await fail(id, 30)).toBeNull();
  await forgetPaused(db);

  expect(await states()).toEqual([]);
  expect(await incidents()).toMatchObject([{ closeReason: 'paused' }]);
  expect(await db.checkResult.count()).toBe(3);
});

test('a site that is still down after resuming gets a new incident', async () => {
  const id = await addDownMonitor();
  await setActive(id, false);
  await forgetPaused(db);
  await setActive(id, true);

  // It starts from nothing, so one failure is not enough.
  expect(await fail(id, 600)).toMatchObject({ status: 'suspect' });
  expect(await incidents()).toHaveLength(1);
  // Not flapping: the pause doesn't count as a recovery.
  expect(await fail(id, 605)).toMatchObject({
    status: 'down',
    flapping: false,
  });

  expect(await incidents()).toMatchObject([
    { openedAt: at(0), closeReason: 'paused' },
    { openedAt: at(600), closedAt: null, closeReason: null },
  ]);
});

test('deleting a monitor during an outage leaves nothing behind', async () => {
  const id = await addDownMonitor();
  await setActive(id, false);
  const run = { monitorId: id, scheduledAt: at(5) };

  await db.monitor.delete({ where: { id } });

  expect(await states()).toEqual([]);
  expect(await incidents()).toEqual([]);
  // Both of these may still be on their way.
  await expect(forgetPaused(db)).resolves.toBeUndefined();
  expect(await applyResults(db, run, { alertsOn: true })).toBeNull();
});

test('pausing cancels the unsent messages of that monitor only', async () => {
  const paused = await addDownMonitor();
  const active = await addDownMonitor();
  await setActive(paused, false);

  await forgetPaused(db);

  expect(
    await db.notification.findMany({ orderBy: { id: 'asc' } }),
  ).toMatchObject([
    { sentAt: null, failedAt: expect.any(Date) as Date, lastError: CANCELLED },
    { sentAt: null, failedAt: null, lastError: null },
  ]);
  expect(await states()).toMatchObject([{ monitorId: active }]);
});

test('pausing does not change a message that was sent', async () => {
  const id = await addDownMonitor();
  await db.notification.updateMany({ data: { sentAt: at(10) } });
  const before = await db.notification.findMany();
  await setActive(id, false);

  await forgetPaused(db);

  expect(await db.notification.findMany()).toEqual(before);
});
