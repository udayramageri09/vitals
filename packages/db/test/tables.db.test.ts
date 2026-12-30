import { afterAll, beforeEach, expect, test } from 'vitest';
import { createDb } from '../src/index.ts';
import { resetDatabase } from './reset.ts';
import { testTarget } from './test-url.ts';

const db = createDb(testTarget().url);
const otherDb = createDb(testTarget().url);

beforeEach(async () => {
  await resetDatabase(db);
});

afterAll(async () => {
  await Promise.all([db.$disconnect(), otherDb.$disconnect()]);
});

const minutes = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n));

const message = {
  kind: 'down',
  chatId: '42',
  text: 'Example is down',
} as const;

function createUser(githubId = 1n) {
  return db.user.create({ data: { githubId, login: 'uday' } });
}

async function createMonitor(
  settings: { intervalSeconds?: number; timeoutMs?: number } = {},
) {
  const user = await createUser();
  return db.monitor.create({
    data: {
      userId: user.id,
      name: 'Example',
      type: 'http',
      target: 'https://example.com',
      ...settings,
    },
  });
}

test('the rules that Prisma cannot express are in the database', async () => {
  const checks = await db.$queryRaw`
    SELECT conname::text AS name FROM pg_constraint
    WHERE contype = 'c' AND conrelid IN (
      'users'::regclass, 'monitors'::regclass, 'monitor_states'::regclass,
      'incidents'::regclass, 'notifications'::regclass,
      'check_results'::regclass, 'sessions'::regclass)
    ORDER BY 1`;
  const partialIndexes = await db.$queryRaw`
    SELECT indexrelid::regclass::text AS name, indisunique AS "isUnique"
    FROM pg_index WHERE indpred IS NOT NULL
      AND indrelid IN ('incidents'::regclass, 'notifications'::regclass)
    ORDER BY 1`;

  expect(checks).toEqual([
    { name: 'check_results_failure_reason_check' },
    { name: 'incidents_close_reason_check' },
    { name: 'incidents_closed_after_opened_check' },
    { name: 'monitor_states_reason_check' },
    { name: 'monitor_states_since_check' },
    { name: 'monitors_interval_check' },
    { name: 'monitors_timeout_check' },
    { name: 'notifications_one_end_check' },
    { name: 'sessions_token_hash_check' },
    { name: 'users_monitor_limit_check' },
    { name: 'users_telegram_chat_id_check' },
  ]);
  expect(partialIndexes).toEqual([
    { name: 'incidents_one_open_key', isUnique: true },
    { name: 'notifications_waiting_idx', isUnique: false },
  ]);
});

test('a GitHub id can be larger than an int, and only used once', async () => {
  const user = await createUser(5_000_000_000n);
  expect(user.githubId).toBe(5_000_000_000n);

  await expect(createUser(5_000_000_000n)).rejects.toMatchObject({
    code: 'P2002',
  });
});

test('a new monitor is active, every 30 s with a 10 s timeout', async () => {
  expect(await createMonitor()).toMatchObject({
    intervalSeconds: 30,
    timeoutMs: 10_000,
    isActive: true,
  });
});

test.each([
  { intervalSeconds: 30 },
  { intervalSeconds: 86_400 },
  { timeoutMs: 1000 },
  { intervalSeconds: 31, timeoutMs: 30_000 },
  { intervalSeconds: 30, timeoutMs: 29_999 },
])('accepts a monitor with %j', async (settings) => {
  expect(await createMonitor(settings)).toMatchObject(settings);
});

test.each([
  [{ intervalSeconds: 29 }, 'monitors_interval_check'],
  [{ intervalSeconds: 86_401 }, 'monitors_interval_check'],
  [{ timeoutMs: 999 }, 'monitors_timeout_check'],
  [{ intervalSeconds: 60, timeoutMs: 30_001 }, 'monitors_timeout_check'],
  // As long as the interval, so checks could overlap.
  [{ intervalSeconds: 30, timeoutMs: 30_000 }, 'monitors_timeout_check'],
])('rejects a monitor with %j', async (settings, rule) => {
  await expect(createMonitor(settings)).rejects.toThrow(rule);
});

test('an incident must be given its opening time', async () => {
  const { id } = await createMonitor();

  await expect(
    db.$executeRaw`
      INSERT INTO incidents (monitor_id, cause) VALUES (${id}, 'timeout')`,
  ).rejects.toThrow('opened_at');
});

test('an incident can close when it opened, but not before', async () => {
  const { id: monitorId } = await createMonitor();
  const incident = { monitorId, openedAt: minutes(5), cause: 'timeout' };

  await db.incident.create({ data: { ...incident, closedAt: minutes(5) } });
  await expect(
    db.incident.create({ data: { ...incident, closedAt: minutes(4) } }),
  ).rejects.toThrow('incidents_closed_after_opened_check');
});

test('of two incidents opened at the same time, only one is saved', async () => {
  const { id: monitorId } = await createMonitor();
  const data = { monitorId, openedAt: minutes(0), cause: 'timeout' };
  const secondPid = Promise.withResolvers<number>();
  const firstInserted = Promise.withResolvers<void>();

  // The first transaction stays open until Postgres reports that the second
  // insert is waiting for it, so the two really do overlap.
  const first = db.$transaction(async (tx) => {
    await tx.incident.create({ data });
    firstInserted.resolve();
    const pid = await secondPid.promise;
    await expect
      .poll(
        () => db.$queryRaw`
          SELECT cardinality(pg_blocking_pids(${pid}::int)) AS blockers`,
        { timeout: 3000 },
      )
      .toEqual([{ blockers: 1 }]);
  });
  const second = otherDb.$transaction(async (tx) => {
    await firstInserted.promise;
    const [row] = await tx.$queryRaw<{ pid: number }[]>`
      SELECT pg_backend_pid() AS pid`;
    secondPid.resolve(row!.pid);
    await tx.incident.create({ data });
  });

  const results = await Promise.allSettled([first, second]);

  expect(results).toMatchObject([
    { status: 'fulfilled' },
    { status: 'rejected', reason: { code: 'P2002' } },
  ]);
  expect(await db.incident.count({ where: { closedAt: null } })).toBe(1);
});

test('a new incident can open once the old one is closed', async () => {
  const { id: monitorId } = await createMonitor();
  const old = await db.incident.create({
    data: { monitorId, openedAt: minutes(0), cause: 'timeout' },
  });
  const next = { monitorId, openedAt: minutes(10), cause: 'refused' };
  await expect(db.incident.create({ data: next })).rejects.toMatchObject({
    code: 'P2002',
  });

  await db.incident.update({
    where: { id: old.id },
    data: { closedAt: minutes(5) },
  });

  await expect(db.incident.create({ data: next })).resolves.toMatchObject({
    closedAt: null,
  });
});

test('two monitors can each have an open incident', async () => {
  const { userId, id } = await createMonitor();
  const other = await db.monitor.create({
    data: { userId, name: 'Other', type: 'dns', target: 'example.com' },
  });

  const { count } = await db.incident.createMany({
    data: [id, other.id].map((monitorId) => ({
      monitorId,
      openedAt: minutes(0),
      cause: 'timeout',
    })),
  });

  expect(count).toBe(2);
});

test.each(['user', 'monitor'])(
  'deleting a %s deletes what belongs to it, and nothing else',
  async (deleted) => {
    const monitor = await createMonitor();
    const otherUser = await createUser(2n);
    const kept = await db.monitor.create({
      data: {
        userId: otherUser.id,
        name: 'Kept',
        type: 'tcp',
        target: 'example.com:22',
      },
    });
    for (const monitorId of [monitor.id, kept.id]) {
      await db.incident.create({
        data: {
          monitorId,
          openedAt: minutes(0),
          cause: 'timeout',
          notifications: { create: message },
        },
      });
      await db.monitorState.create({
        data: { monitorId, status: 'down', lastScheduledAt: minutes(0) },
      });
    }

    if (deleted === 'user') {
      await db.user.delete({ where: { id: monitor.userId } });
    } else {
      await db.monitor.delete({ where: { id: monitor.id } });
    }

    expect(await db.monitor.findMany()).toMatchObject([{ id: kept.id }]);
    expect(
      await db.incident.findMany({ include: { notifications: true } }),
    ).toMatchObject([{ monitorId: kept.id, notifications: [message] }]);
    expect(await db.notification.count()).toBe(1);
    expect(await db.monitorState.findMany()).toMatchObject([
      { monitorId: kept.id },
    ]);
    expect(await db.user.count()).toBe(deleted === 'user' ? 1 : 2);
  },
);

test('each change of an incident has at most one message', async () => {
  const { id: monitorId } = await createMonitor();
  const { id: incidentId } = await db.incident.create({
    data: { monitorId, openedAt: minutes(0), cause: 'timeout' },
  });
  await db.notification.create({ data: { ...message, incidentId } });
  await db.notification.create({
    data: { ...message, incidentId, kind: 'up' },
  });

  await expect(
    db.notification.create({ data: { ...message, incidentId } }),
  ).rejects.toMatchObject({ code: 'P2002' });
});

test('a message cannot be both sent and given up', async () => {
  const { id: monitorId } = await createMonitor();

  await expect(
    db.incident.create({
      data: {
        monitorId,
        openedAt: minutes(0),
        cause: 'timeout',
        notifications: {
          create: { ...message, sentAt: minutes(1), failedAt: minutes(1) },
        },
      },
    }),
  ).rejects.toThrow('notifications_one_end_check');
});

test('an open incident cannot have a reason for closing', async () => {
  const { id: monitorId } = await createMonitor();
  const data = {
    monitorId,
    openedAt: minutes(0),
    cause: 'timeout',
    closeReason: 'paused',
  } as const;

  await expect(db.incident.create({ data })).rejects.toThrow(
    'incidents_close_reason_check',
  );
  await db.incident.create({ data: { ...data, closedAt: minutes(1) } });
});

test('a chat ID can be larger than an int or negative, and works in JSON', async () => {
  const { id } = await createUser();
  for (const telegramChatId of ['7000000000', '-1001234567890']) {
    const user = await db.user.update({
      where: { id },
      data: { telegramChatId },
      select: { telegramChatId: true },
    });
    expect(JSON.parse(JSON.stringify(user))).toEqual({ telegramChatId });
  }

  await expect(
    db.user.update({ where: { id }, data: { telegramChatId: '@uday' } }),
  ).rejects.toThrow('users_telegram_chat_id_check');
});

test.each([
  [{ status: 'up' }, null],
  [{ status: 'suspect', since: minutes(0), reason: 'timeout' }, null],
  [{ status: 'recovering', since: minutes(0) }, null],
  [{ status: 'down', since: minutes(0) }, 'monitor_states_since_check'],
  [{ status: 'recovering' }, 'monitor_states_since_check'],
  [{ status: 'suspect', since: minutes(0) }, 'monitor_states_reason_check'],
  [{ status: 'down', reason: 'timeout' }, 'monitor_states_reason_check'],
] as const)('the state %j breaks the rule: %s', async (state, rule) => {
  const { id: monitorId } = await createMonitor();
  const saved = db.monitorState.create({
    data: { monitorId, lastScheduledAt: minutes(0), ...state },
  });

  if (rule) await expect(saved).rejects.toThrow(rule);
  else await expect(saved).resolves.toMatchObject(state);
});
