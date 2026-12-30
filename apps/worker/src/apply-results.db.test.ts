import { CANCELLED, createDb, isConnectionError } from '@vitals/db';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { editTarget } from '../test/edit-target.ts';
import { applyResults } from './apply-results.ts';

const url = testTarget().url;
const db = createDb(url);
const otherDb = createDb(url);
const at = (seconds: number) =>
  new Date(Date.parse('2026-01-01T10:00:00Z') + seconds * 1000);
let monitorId: number;
/** As with a bot token. */
let alertsOn = true;

beforeAll(async () => {
  await db.$executeRaw`
    CREATE TABLE check_results_20260101 PARTITION OF check_results
    FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-01-02 00:00:00+00')`;
});

beforeEach(async () => {
  alertsOn = true;
  await resetDatabase(db);
  const monitor = await db.monitor.create({
    data: {
      name: 'Example',
      type: 'http',
      target: 'http://old.test/',
      user: {
        create: { githubId: 1n, login: 'uday', telegramChatId: '42' },
      },
    },
  });
  monitorId = monitor.id;
});

afterAll(async () => {
  await db.$executeRaw`DROP TABLE IF EXISTS check_results_20260101`;
  await Promise.all([db.$disconnect(), otherDb.$disconnect()]);
});

/** Saves a result without applying it. Without a reason, the site is up. */
async function save(
  seconds: number,
  failureReason: string | null = null,
  targetVersion = 1,
) {
  const run = { monitorId, scheduledAt: at(seconds) };
  await db.checkResult.create({
    data: {
      ...run,
      startedAt: at(seconds),
      totalMs: 100,
      ok: failureReason === null,
      failureReason,
      targetVersion,
    },
  });
  return run;
}
/** What a worker does: save, then apply. */
const check = async (seconds: number, failureReason?: string) =>
  applyResults(db, await save(seconds, failureReason), { alertsOn });

const incidents = () => db.incident.findMany({ orderBy: { id: 'asc' } });
const states = () => db.monitorState.findMany();

/** Holds the monitor's lock until release() is called. */
async function lockMonitor() {
  const locked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const holder = db.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT id FROM monitors WHERE id = ${monitorId} FOR NO KEY UPDATE`;
    locked.resolve();
    await gate.promise;
  });
  await locked.promise;
  return async () => {
    gate.resolve();
    await holder;
  };
}

test('one blip opens no incident', async () => {
  await check(0);
  expect(await check(30, 'tcp_timeout')).toMatchObject({ status: 'suspect' });
  expect(await check(60)).toMatchObject({ status: 'up' });

  expect(await incidents()).toEqual([]);
  expect(await states()).toMatchObject([
    { status: 'up', since: null, reason: null, lastScheduledAt: at(60) },
  ]);
});

test('an outage is one incident, with the time and reason of its first failure', async () => {
  await check(0);
  await check(30, 'cert_expired');
  await check(35, 'tls_timeout');
  await check(60, 'http_status');

  expect(await incidents()).toMatchObject([
    { openedAt: at(30), cause: 'cert_expired', closedAt: null },
  ]);
});

test('a recovery closes the incident at its first success', async () => {
  await check(0, 'tcp_timeout');
  await check(5, 'tcp_timeout');
  await check(30);
  expect(await incidents()).toMatchObject([{ closedAt: null }]);
  await check(35);

  expect(await incidents()).toMatchObject([
    { openedAt: at(0), closedAt: at(30), closeReason: 'recovered' },
  ]);
  expect(await states()).toMatchObject([
    { status: 'up', lastClosedAt: at(30) },
  ]);
});

test('an outage soon after the last one is a second incident, and flapping', async () => {
  for (const seconds of [0, 5]) await check(seconds, 'tcp_timeout');
  for (const seconds of [30, 35]) await check(seconds);
  for (const seconds of [60, 65]) await check(seconds, 'tcp_timeout');

  expect(await incidents()).toMatchObject([
    { closedAt: at(30) },
    { openedAt: at(60), closedAt: null },
  ]);
  expect(await states()).toMatchObject([{ status: 'down', flapping: true }]);
});

test('results that were saved but never applied are applied in order', async () => {
  await check(0);
  // Three workers died after saving, and their jobs were lost.
  await save(90);
  await save(30, 'dns_failed');
  await save(35, 'tcp_timeout');

  await check(95);

  expect(await incidents()).toMatchObject([
    { openedAt: at(30), cause: 'dns_failed', closedAt: at(90) },
  ]);
});

test('without a state, older history opens no incident', async () => {
  await save(0, 'tcp_timeout');
  await save(5, 'tcp_timeout');

  await check(30, 'tcp_timeout');

  expect(await incidents()).toEqual([]);
  expect(await states()).toMatchObject([{ status: 'suspect', since: at(30) }]);
});

test('applying the same run again changes nothing', async () => {
  await check(0, 'tcp_timeout');
  const state = await check(5, 'tcp_timeout');
  const before = [await states(), await incidents()];

  const again = await applyResults(
    db,
    { monitorId, scheduledAt: at(5) },
    { alertsOn },
  );

  expect(again).toEqual(state);
  expect([await states(), await incidents()]).toEqual(before);
});

test('an older result that is saved late changes nothing', async () => {
  await check(0, 'tcp_timeout');
  await check(60);
  const before = await states();

  await check(30, 'tcp_timeout');

  expect(await states()).toEqual(before);
  expect(await incidents()).toEqual([]);
});

test('an incident never ends before it began', async () => {
  await db.monitorState.create({
    data: {
      monitorId,
      status: 'recovering',
      since: at(10),
      lastScheduledAt: at(10),
    },
  });
  await db.incident.create({
    data: { monitorId, openedAt: at(20), cause: 'tcp_timeout' },
  });

  await check(30);

  expect(await incidents()).toMatchObject([
    { openedAt: at(20), closedAt: at(20) },
  ]);
});

test('two workers at once open one incident', async () => {
  await check(0, 'tcp_timeout');
  const runs = [await save(5, 'tcp_timeout'), await save(30, 'http_status')];
  const release = await lockMonitor();
  // Two clients, so these are two sessions, as in two workers.
  const both = Promise.all([
    applyResults(db, runs[0]!, { alertsOn }),
    applyResults(otherDb, runs[1]!, { alertsOn }),
  ]);
  await expect
    .poll(
      () => db.$queryRaw`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database()
          AND cardinality(pg_blocking_pids(pid)) > 0`,
      { timeout: 3000 },
    )
    .toEqual([{ waiting: 2 }]);
  await release();

  expect(await both).toMatchObject([{ status: 'down' }, { status: 'down' }]);
  expect(await incidents()).toMatchObject([{ openedAt: at(0) }]);
  expect(await states()).toMatchObject([{ lastScheduledAt: at(30) }]);
});

test('a result can be saved while the state is being updated', async () => {
  const release = await lockMonitor();
  try {
    await expect(save(0)).resolves.toBeDefined();
  } finally {
    await release();
  }
});

test('if the lock takes too long nothing changes, and it can be tried again', async () => {
  await check(0, 'tcp_timeout');
  const before = await states();
  const run = await save(5, 'tcp_timeout');
  const release = await lockMonitor();
  const waiting = applyResults(otherDb, run, { alertsOn, waitMs: 200 }).catch(
    (error: unknown) => error,
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  await release();

  expect(isConnectionError(await waiting)).toBe(true);
  expect([await states(), await incidents()]).toEqual([before, []]);
  expect(await applyResults(db, run, { alertsOn })).toMatchObject({
    status: 'down',
  });
  expect(await incidents()).toHaveLength(1);
});

test('if the incident can not be saved, the state is not changed either', async () => {
  await check(0, 'tcp_timeout');
  const before = await states();
  // This can't happen in normal use. It makes the insert fail.
  await db.incident.create({
    data: { monitorId, openedAt: at(-60), cause: 'tcp_timeout' },
  });

  await expect(check(5, 'tcp_timeout')).rejects.toMatchObject({
    code: 'P2002',
  });
  expect(await states()).toEqual(before);
});

test('a result of a paused monitor is kept but not applied', async () => {
  await check(0, 'tcp_timeout');
  const before = await states();
  await db.monitor.update({
    where: { id: monitorId },
    data: { isActive: false },
  });

  expect(await check(5, 'tcp_timeout')).toBeNull();

  expect(await states()).toEqual(before);
  expect(await incidents()).toEqual([]);
  expect(await db.checkResult.count()).toBe(2);
});

test('a deleted monitor is not an error', async () => {
  const run = await save(0, 'tcp_timeout');
  await db.monitor.delete({ where: { id: monitorId } });

  expect(await applyResults(db, run, { alertsOn })).toBeNull();
});

const messages = () => db.notification.findMany({ orderBy: { id: 'asc' } });

/** An outage from second 0 to 30. */
async function wholeOutage() {
  for (const seconds of [0, 5]) await check(seconds, 'tcp_timeout');
  for (const seconds of [30, 35]) await check(seconds);
}

test('an outage stores one message when it opens and one when it closes', async () => {
  await check(0, 'tcp_timeout');
  expect(await messages()).toEqual([]);
  await check(5, 'tcp_timeout');
  await check(10, 'http_status');
  expect(await messages()).toMatchObject([{ kind: 'down' }]);
  await check(30);
  await check(35);
  await check(60);

  const [incident] = await incidents();
  expect(await messages()).toMatchObject([
    {
      incidentId: incident!.id,
      kind: 'down',
      chatId: '42',
      text:
        'DOWN: Example (old.test)\nReason: connecting took too long\n' +
        'Since: 2026-01-01 10:00:00 UTC',
      attempts: 0,
      sentAt: null,
      failedAt: null,
    },
    {
      incidentId: incident!.id,
      kind: 'up',
      chatId: '42',
      text:
        'BACK UP: Example (old.test)\nThe outage lasted 30 s.\n' +
        'From: 2026-01-01 10:00:00 UTC\nTo: 2026-01-01 10:00:30 UTC',
    },
  ]);
});

test('a blip stores no message', async () => {
  await check(0, 'tcp_timeout');
  await check(5);

  expect(await messages()).toEqual([]);
});

test('a second outage soon after says that the site is flapping', async () => {
  await wholeOutage();
  for (const seconds of [60, 65]) await check(seconds, 'tcp_timeout');

  const texts = (await messages()).map(({ text }) => text.split(':')[0]);
  expect(texts).toEqual(['DOWN', 'BACK UP', 'DOWN AGAIN']);
});

test('without a bot token, incidents are saved but no messages', async () => {
  alertsOn = false;
  await wholeOutage();

  expect(await incidents()).toMatchObject([{ closeReason: 'recovered' }]);
  expect(await messages()).toEqual([]);
});

test('without a linked chat, incidents are saved but no messages', async () => {
  await db.user.updateMany({ data: { telegramChatId: null } });
  await wholeOutage();

  expect(await incidents()).toMatchObject([{ closeReason: 'recovered' }]);
  expect(await messages()).toEqual([]);
});

test('no "back up" if there was no "down" message', async () => {
  await db.user.updateMany({ data: { telegramChatId: null } });
  for (const seconds of [0, 5]) await check(seconds, 'tcp_timeout');
  // The chat is linked during the outage.
  await db.user.updateMany({ data: { telegramChatId: '42' } });
  for (const seconds of [30, 35]) await check(seconds);

  expect(await messages()).toEqual([]);
});

test.each([
  ['was cancelled by a pause', CANCELLED.paused, 1],
  ['was cancelled by an edit', CANCELLED.edited, 1],
  ['was given up', 'not sent within 24 hours', 2],
])('if the "down" message %s', async (_name, lastError, count) => {
  for (const seconds of [0, 5]) await check(seconds, 'tcp_timeout');
  await db.notification.updateMany({ data: { failedAt: at(10), lastError } });
  for (const seconds of [30, 35]) await check(seconds);

  expect(await messages()).toHaveLength(count);
});

test('if the message can not be saved, neither is the incident', async () => {
  await check(0, 'tcp_timeout');
  const before = await states();
  await db.$executeRaw`
    ALTER TABLE notifications ADD CONSTRAINT test_refuse CHECK (chat_id <> '42')`;
  try {
    await expect(check(5, 'tcp_timeout')).rejects.toThrow('test_refuse');
  } finally {
    await db.$executeRaw`
      ALTER TABLE notifications DROP CONSTRAINT test_refuse`;
  }

  expect(await incidents()).toEqual([]);
  expect(await states()).toEqual(before);
});

test('a very long monitor name fits in a message', async () => {
  await db.monitor.updateMany({ data: { name: '😀'.repeat(50_000) } });
  await wholeOutage();

  const texts = (await messages()).map(({ text }) => text);
  expect(texts).toHaveLength(2);
  for (const text of texts) expect(text.length).toBeLessThan(4096);
});

test('a monitor that was always blocked has a state, but no incident or message', async () => {
  for (const seconds of [0, 30, 60]) {
    expect(await check(seconds, 'blocked_address')).toMatchObject({
      status: 'up',
      since: null,
      wasUp: false,
    });
  }

  expect(await states()).toMatchObject([
    { status: 'up', wasUp: false, lastScheduledAt: at(60) },
  ]);
  expect(await incidents()).toEqual([]);
  expect(await db.notification.count()).toBe(0);
  // Every blocked check is still saved, so the reason can be shown.
  expect(await db.checkResult.count()).toBe(3);
});

test('a site that worked and is then blocked has one incident and two messages', async () => {
  await check(0);
  expect(await states()).toMatchObject([{ wasUp: true }]);
  for (const seconds of [30, 35, 60]) await check(seconds, 'blocked_address');
  expect(await incidents()).toMatchObject([
    { openedAt: at(30), cause: 'blocked_address', closedAt: null },
  ]);

  for (const seconds of [90, 95]) await check(seconds);

  expect(await incidents()).toMatchObject([
    { closedAt: at(90), closeReason: 'recovered' },
  ]);
  const messages = await db.notification.findMany({ orderBy: { id: 'asc' } });
  expect(messages.map(({ text }) => text.split('\n').slice(0, 2))).toEqual([
    [
      'DOWN: Example (old.test)',
      'Reason: the site leads to an address that is not public, so Vitals does not check it',
    ],
    ['BACK UP: Example (old.test)', 'The outage lasted 1 min.'],
  ]);
});

test('blocked checks do not close the incident of a site that never worked', async () => {
  for (const seconds of [0, 5]) await check(seconds, 'connection_refused');
  const before = await incidents();
  expect(before).toMatchObject([{ cause: 'connection_refused' }]);

  for (const seconds of [30, 60, 90]) await check(seconds, 'blocked_address');

  expect(await incidents()).toEqual(before);
  expect(await states()).toMatchObject([{ status: 'down', wasUp: false }]);
  expect(await db.notification.count()).toBe(1);
});

const edit = (target = 'http://new.test/') => editTarget(db, monitorId, target);
const FAIL = 'tcp_timeout';

test('an edit during an outage ends the incident and cancels its message', async () => {
  await check(0);
  await check(30, FAIL);
  await check(35, FAIL);

  await edit();

  expect(await incidents()).toMatchObject([
    { openedAt: at(30), closeReason: 'edited' },
  ]);
  expect(await db.notification.findMany()).toMatchObject([
    { kind: 'down', sentAt: null, lastError: CANCELLED.edited },
  ]);
  expect(await states()).toEqual([]);
});

test('a result of the old target changes nothing after an edit', async () => {
  await edit();

  const run = await save(0, FAIL, 1);
  const state = await applyResults(db, run, { alertsOn });
  expect(state).toMatchObject({ status: 'up', since: null });
  expect(await states()).toEqual([]);

  // So the first failure of the new target is only the first.
  const next = await save(30, FAIL, 2);
  await applyResults(db, next, { alertsOn });
  expect(await states()).toMatchObject([{ status: 'suspect', since: at(30) }]);
  expect(await incidents()).toEqual([]);
});

test('a late result of the old target does not end an outage of the new one', async () => {
  await edit();
  for (const seconds of [0, 5]) {
    const run = await save(seconds, FAIL, 2);
    await applyResults(db, run, { alertsOn });
  }
  const before = [await states(), await incidents()];

  for (const seconds of [6, 7]) {
    const run = await save(seconds, null, 1);
    await applyResults(db, run, { alertsOn });
  }

  expect([await states(), await incidents()]).toEqual(before);
  expect(before[1]).toMatchObject([{ openedAt: at(0), closedAt: null }]);
});

test('after a change and back, results from before still do not count', async () => {
  const { target } = await db.monitor.findFirstOrThrow();
  await edit();
  await edit(target);

  const run = await save(0, FAIL, 1);
  await applyResults(db, run, { alertsOn });

  expect(await db.monitor.findFirst()).toMatchObject({
    target,
    targetVersion: 3,
  });
  expect(await states()).toEqual([]);
});

test('a site that worked before the edit does not make the new one count as working', async () => {
  await check(0);
  await edit();

  for (const seconds of [30, 35]) {
    const run = await save(seconds, 'blocked_address', 2);
    await applyResults(db, run, { alertsOn });
  }

  expect(await incidents()).toEqual([]);
  expect(await states()).toMatchObject([{ wasUp: false }]);
});

/** Resolves once this many sessions wait for a lock that another one holds. */
const waitForBlocked = (blocked = 1) =>
  expect
    .poll(
      () => db.$queryRaw`
        SELECT count(*)::int AS blocked FROM pg_stat_activity
        WHERE datname = current_database()
          AND cardinality(pg_blocking_pids(pid)) > 0`,
      { timeout: 3000 },
    )
    .toEqual([{ blocked }]);

test('a result that waits for the lock during an edit is not applied', async () => {
  await check(0);
  const run = await save(30, FAIL);
  const locked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const editing = db.$transaction(async (tx) => {
    await tx.monitor.update({
      where: { id: monitorId },
      data: { target: 'http://127.0.0.1:2/', targetVersion: 2 },
    });
    await tx.monitorState.deleteMany();
    locked.resolve();
    await gate.promise;
  });
  await locked.promise;

  const applying = applyResults(otherDb, run, { alertsOn });
  await waitForBlocked();
  gate.resolve();
  await editing;
  await applying;

  expect(await states()).toEqual([]);
});

test('an edit that waits for a worker also ends what that worker opened', async () => {
  await check(0, FAIL);
  await save(5, FAIL);
  const release = await lockMonitor();
  const applying = applyResults(
    otherDb,
    { monitorId, scheduledAt: at(5) },
    { alertsOn },
  );
  await waitForBlocked();
  const editing = edit();
  await waitForBlocked(2);
  await release();
  await Promise.all([applying, editing]);

  expect(await states()).toEqual([]);
  expect(await db.incident.count({ where: { closedAt: null } })).toBe(0);
});
