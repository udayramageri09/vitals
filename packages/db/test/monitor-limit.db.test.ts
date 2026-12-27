import { afterAll, beforeEach, expect, test } from 'vitest';
import { createDb, isMonitorLimitError, type Db } from '../src/index.ts';
import { resetDatabase } from './reset.ts';
import { testTarget } from './test-url.ts';

const db = createDb(testTarget().url);
const otherDb = createDb(testTarget().url);
let userId: number;
let otherUserId: number;

beforeEach(async () => {
  await resetDatabase(db);
  userId = (await db.user.create({ data: { githubId: 1n, login: 'uday' } })).id;
  otherUserId = (
    await db.user.create({ data: { githubId: 2n, login: 'friend' } })
  ).id;
});

afterAll(async () => {
  await Promise.all([db.$disconnect(), otherDb.$disconnect()]);
});

const monitor = (owner = userId) => ({
  userId: owner,
  name: 'Example',
  type: 'http' as const,
  target: 'https://example.com',
});
type Client = Pick<Db, 'monitor'>;
const add = (client: Client = db, owner = userId) =>
  client.monitor.create({ data: monitor(owner) });
const addMany = (count: number, owner = userId) =>
  db.monitor.createMany({
    data: Array.from({ length: count }, () => monitor(owner)),
  });
const count = (owner = userId) =>
  db.monitor.count({ where: { userId: owner } });
const setLimit = (monitorLimit: number) =>
  db.user.update({ where: { id: userId }, data: { monitorLimit } });

async function expectRefused(query: Promise<unknown>): Promise<void> {
  const error: unknown = await query.then(
    () => 'It was not refused.',
    (error: unknown) => error,
  );
  expect(error).toSatisfy(isMonitorLimitError);
}

test('a user can add 20 monitors one by one, but not 21', async () => {
  for (let i = 0; i < 20; i++) await add();

  await expectRefused(add());

  expect(await count()).toBe(20);
  // Another user has their own 20.
  await add(db, otherUserId);
});

test('one insert with several monitors is saved as a whole or not at all', async () => {
  await expectRefused(addMany(21));
  expect(await count()).toBe(0);

  await addMany(18);
  await expectRefused(addMany(3));
  expect(await count()).toBe(18);
  await addMany(2);
  expect(await count()).toBe(20);
});

test('one insert for two users is refused if one of them has too many', async () => {
  await addMany(20);

  await expectRefused(
    db.monitor.createMany({ data: [monitor(otherUserId), monitor()] }),
  );

  expect(await db.monitor.count()).toBe(20);
});

test('paused monitors count', async () => {
  await addMany(20);
  await db.monitor.updateMany({ data: { isActive: false } });

  await expectRefused(add());
});

test('deleting a monitor makes room for another one', async () => {
  await addMany(20);
  const { id } = await db.monitor.findFirstOrThrow();
  await db.monitor.delete({ where: { id } });

  await add();

  expect(await count()).toBe(20);
});

test('each user can have their own limit', async () => {
  await setLimit(25);
  await addMany(25);
  await expectRefused(add());

  await setLimit(0);
  await expectRefused(add());
  await expect(setLimit(-1)).rejects.toThrow('users_monitor_limit_check');
});

test('a user over the limit keeps their monitors and can still change them', async () => {
  await addMany(8);
  await setLimit(5);
  const { id } = await db.monitor.findFirstOrThrow();
  const change = (data: { name?: string; isActive?: boolean }) =>
    db.monitor.update({ where: { id }, data: { userId, ...data } });

  // Also when the update sets the same user again.
  expect(await change({ name: 'New name' })).toMatchObject({
    name: 'New name',
  });
  await change({ isActive: false });
  await change({ isActive: true });
  await db.monitor.updateMany({ data: { target: 'https://example.org' } });
  expect(await count()).toBe(8);

  // Deleting 3 is not enough, because 5 are left.
  await expectRefused(add());
  const ids = (await db.monitor.findMany({ take: 3 })).map((row) => row.id);
  await db.monitor.deleteMany({ where: { id: { in: ids } } });
  await expectRefused(add());
  await db.monitor.delete({
    where: { id: (await db.monitor.findFirstOrThrow()).id },
  });
  await add();
  expect(await count()).toBe(5);
});

test('a monitor can only move to a user who has room for it', async () => {
  await addMany(19);
  await addMany(2, otherUserId);
  const [first, second] = await db.monitor.findMany({
    where: { userId: otherUserId },
  });
  const move = (id: number) =>
    db.monitor.update({ where: { id }, data: { userId } });

  await move(first!.id);
  await expectRefused(move(second!.id));

  expect(await count()).toBe(20);
  expect(await count(otherUserId)).toBe(1);
});

// The first transaction stays open until Postgres reports that the second one
// is waiting for it, so the two really do overlap.
test.each(['insert', 'move'] as const)(
  'of two at the same moment only one gets the last place: insert and %s',
  async (kind) => {
    await addMany(19);
    const { id } = await add(db, otherUserId);
    const secondPid = Promise.withResolvers<number>();
    const firstAdded = Promise.withResolvers<void>();

    const first = db.$transaction(async (tx) => {
      await add(tx);
      firstAdded.resolve();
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
      await firstAdded.promise;
      const [row] = await tx.$queryRaw<{ pid: number }[]>`
        SELECT pg_backend_pid() AS pid`;
      secondPid.resolve(row!.pid);
      if (kind === 'insert') await add(tx);
      else await tx.monitor.update({ where: { id }, data: { userId } });
    });

    await Promise.all([first, expectRefused(second)]);

    expect(await count()).toBe(20);
  },
);

test('if the first of two is undone, the second one gets the place', async () => {
  await addMany(19);
  const added = Promise.withResolvers<void>();
  const undo = Promise.withResolvers<void>();
  const first = db.$transaction(async (tx) => {
    await add(tx);
    added.resolve();
    await undo.promise;
    throw new Error('undone');
  });
  await added.promise;
  // Prisma sends a query only once something waits for it.
  const second = Promise.resolve(add(otherDb));
  await expect
    .poll(
      () => db.$queryRaw`
        SELECT count(*)::int AS blocked FROM pg_stat_activity
        WHERE datname = current_database()
          AND cardinality(pg_blocking_pids(pid)) > 0`,
      { timeout: 3000 },
    )
    .toEqual([{ blocked: 1 }]);
  undo.resolve();

  await expect(first).rejects.toThrow('undone');
  await second;
  expect(await count()).toBe(20);
});

test('of 60 inserts at once, exactly 20 are saved, without a deadlock', async () => {
  const results = await Promise.allSettled(
    Array.from({ length: 60 }, (_, i) => add(i % 2 ? db : otherDb)),
  );

  const refused = results.filter((result) => result.status === 'rejected');
  expect(refused).toHaveLength(40);
  for (const { reason } of refused) {
    expect(reason).toSatisfy(isMonitorLimitError);
  }
  expect(await count()).toBe(20);
});

test.each(['RepeatableRead', 'Serializable'] as const)(
  'refuses a transaction that would not see new monitors: %s',
  async (isolationLevel) => {
    await expect(
      db.$transaction((tx) => add(tx), { isolationLevel }),
    ).rejects.toThrow('at the level read committed');
  },
);

test('other errors are not the limit', async () => {
  const error: unknown = await add(db, 999).catch((error: unknown) => error);

  expect(error).toMatchObject({ code: 'P2003' });
  expect(isMonitorLimitError(error)).toBe(false);
  expect(isMonitorLimitError(new Error('VT001'))).toBe(false);
  expect(isMonitorLimitError('VT001')).toBe(false);
});
