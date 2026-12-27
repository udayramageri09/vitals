import { once } from 'node:events';
import { connect, createServer, type AddressInfo } from 'node:net';
import { createDb } from '@vitals/db';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { connectTestRedis, resetRedis } from '../test/redis.ts';
import { DueSet, type Run } from './due-set.ts';
import { loadActiveMonitors, syncMonitors } from './sync.ts';

const start = Date.parse('2026-12-25T10:00:00Z');
const at = (seconds: number) => new Date(start + seconds * 1000);
const run = (monitorId: number, seconds: number): Run => ({
  monitorId,
  scheduledAt: at(seconds),
});

const { url } = testTarget();
const db = createDb(url);
const redis = connectTestRedis();
const dueSet = new DueSet(redis);

/** The default limit of a user. */
const PER_USER = 20;
let usersAdded = 0;

beforeEach(async () => {
  await resetRedis(redis);
  await resetDatabase(db);
  usersAdded = 0;
});

afterAll(async () => {
  await resetRedis(redis);
  await redis.quit();
  await db.$disconnect();
});

const load = () => loadActiveMonitors(db);
const syncAt = (seconds: number, loader = load) =>
  syncMonitors(loader, dueSet, () => at(seconds));

/**
 * Adds monitors with IDs from 1 up, because each test starts empty. They belong
 * to many new users: for every monitor, Postgres counts all those of its user,
 * so thousands for one user would be slow.
 */
async function addMonitors(count: number, intervalSeconds = 60) {
  const users = await db.user.createManyAndReturn({
    data: Array.from({ length: Math.ceil(count / PER_USER) }, () => ({
      githubId: ++usersAdded,
      login: `user-${usersAdded}`,
    })),
  });
  await db.monitor.createMany({
    data: Array.from({ length: count }, (_, index) => ({
      userId: users[Math.floor(index / PER_USER)]!.id,
      name: 'Example',
      type: 'http' as const,
      target: 'https://example.com',
      intervalSeconds,
    })),
  });
}

/** Everything the scheduler keeps in Redis, to show nothing has changed. */
async function redisState() {
  const key = (name: string) => `vitals:scheduler:${name}`;
  return {
    due: await redis.zrange(key('due'), 0, -1, 'WITHSCORES'),
    pending: await redis.zrange(key('pending'), 0, -1),
    ...(await dueSet.snapshot()),
  };
}

async function takeAt(seconds: number): Promise<Run[]> {
  await dueSet.takeDue(at(seconds));
  const runs = await dueSet.pending();
  await dueSet.clearPending(runs);
  return runs;
}

test('the first sync adds the active monitors only', async () => {
  await addMonitors(3);
  await db.monitor.update({ where: { id: 2 }, data: { isActive: false } });

  expect(await syncAt(0)).toEqual({ set: 2, removed: 0 });
  expect(await takeAt(3)).toEqual([run(1, 1), run(3, 3)]);
});

test('a sync does not move the next run of an unchanged monitor', async () => {
  // A daily monitor: a new first run would be within a minute.
  await addMonitors(1, 86_400);
  await syncAt(0);
  await takeAt(1);
  const before = await redisState();

  await addMonitors(1);
  expect(await syncAt(10)).toEqual({ set: 1, removed: 0 });

  const after = await redisState();
  expect(after.due.slice(-2)).toEqual(before.due);
  expect(after.due.at(-2)).toBe('1');
});

test('a sync with no changes writes nothing', async () => {
  await addMonitors(3);
  await syncAt(0);
  const before = await redisState();

  expect(await syncAt(10)).toEqual({ set: 0, removed: 0 });
  expect(await redisState()).toEqual(before);
});

test('picks up a new monitor, a new interval and a resumed one', async () => {
  await addMonitors(2);
  await db.monitor.update({ where: { id: 2 }, data: { isActive: false } });
  await syncAt(0);

  await addMonitors(1);
  await db.monitor.update({ where: { id: 1 }, data: { intervalSeconds: 30 } });
  await db.monitor.update({ where: { id: 2 }, data: { isActive: true } });

  expect(await syncAt(0)).toEqual({ set: 3, removed: 0 });
  expect(await takeAt(3)).toEqual([run(1, 1), run(2, 2), run(3, 3)]);
  // Only monitor 1 now runs every 30 seconds.
  expect(await takeAt(33)).toEqual([run(1, 31)]);
});

test('a paused or deleted monitor also loses its pending runs', async () => {
  // Monitor 11 must stay, although its ID starts like that of monitor 1.
  await addMonitors(11);
  await syncAt(0);
  for (const second of [5, 11]) await dueSet.takeDue(at(second));
  expect(await dueSet.pending()).toHaveLength(11);

  await db.monitor.update({ where: { id: 1 }, data: { isActive: false } });
  await db.monitor.delete({ where: { id: 2 } });

  expect(await syncAt(12)).toEqual({ set: 0, removed: 2 });
  const left = [3, 4, 5, 6, 7, 8, 9, 10, 11];
  expect((await dueSet.pending()).map((r) => r.monitorId)).toEqual(left);
  await dueSet.clearPending(await dueSet.pending());
  expect((await takeAt(65)).map((r) => r.monitorId)).toEqual([3, 4, 5]);
});

test('removes the last monitor when Postgres really has none', async () => {
  await addMonitors(1);
  await syncAt(0);
  await db.monitor.deleteMany();

  expect(await syncAt(10)).toEqual({ set: 0, removed: 1 });
  expect((await redisState()).due).toEqual([]);
});

test('changes nothing when Postgres is unreachable', async () => {
  await addMonitors(3);
  await syncAt(0);
  await dueSet.takeDue(at(2));
  const before = await redisState();
  const down = new URL(url);
  down.port = '1'; // Nothing listens there.
  const downDb = createDb(down.href);
  try {
    await expect(
      syncAt(10, () => loadActiveMonitors(downDb)),
    ).rejects.toThrow();
    expect(await redisState()).toEqual(before);
  } finally {
    await downDb.$disconnect();
  }
});

test('changes nothing when the connection breaks halfway', async () => {
  await addMonitors(5000);
  await syncAt(0);
  const before = await redisState();
  await db.monitor.updateMany({
    where: { id: { gt: 10 } },
    data: { intervalSeconds: 30 },
  });

  const proxy = await startBreakingProxy(20_000);
  const proxied = new URL(url);
  proxied.port = String(proxy.port);
  const brokenDb = createDb(proxied.href);
  try {
    await expect(
      syncAt(10, () => loadActiveMonitors(brokenDb)),
    ).rejects.toThrow();
    // It really broke in the middle of the rows, not before them.
    expect(proxy.sent()).toBeGreaterThanOrEqual(20_000);
    expect(await redisState()).toEqual(before);
  } finally {
    await brokenDb.$disconnect();
    proxy.close();
  }
});

test('a slow sync does not remove a monitor added meanwhile', async () => {
  await addMonitors(1);
  await syncAt(0);
  let loads = 0;

  const slow = await syncAt(10, async () => {
    const active = await load();
    if (++loads === 1) {
      // After the slow sync has read Postgres, a monitor is added and
      // another scheduler syncs it.
      await addMonitors(1);
      expect(await syncAt(10)).toEqual({ set: 1, removed: 0 });
    }
    return active;
  });

  expect(slow).toEqual({ set: 0, removed: 0 });
  expect((await dueSet.snapshot()).intervals).toEqual(
    new Map([
      [1, 60],
      [2, 60],
    ]),
  );
});

test('a slow sync does not bring back a monitor paused meanwhile', async () => {
  await addMonitors(2);
  await syncAt(0);
  await addMonitors(1); // So the slow sync has something to write.
  let loads = 0;

  await syncAt(10, async () => {
    const active = await load();
    if (++loads === 1) {
      await db.monitor.update({ where: { id: 2 }, data: { isActive: false } });
      await syncAt(10);
    }
    return active;
  });

  expect(loads).toBe(2); // It saw the change and read again.
  expect([...(await dueSet.snapshot()).intervals.keys()]).toEqual([1, 3]);
});

test('gives up for now if the monitors keep changing', async () => {
  let id = 0;
  const result = await syncAt(0, async () => {
    const changes = { set: [{ id: ++id, intervalSeconds: 60 }], remove: [] };
    await dueSet.apply(changes, await dueSet.snapshot(), at(0));
    return [];
  });

  expect(result).toBeNull();
  expect((await dueSet.snapshot()).intervals.size).toBe(3);
});

test('two schedulers syncing at once end with every monitor once', async () => {
  await addMonitors(600);
  const otherRedis = connectTestRedis();
  try {
    const other = new DueSet(otherRedis);
    const results = await Promise.all([
      syncAt(0),
      syncMonitors(load, other, () => at(0)),
    ]);

    // One adds them all, and the other finds nothing left to do.
    expect(results.map((result) => result?.set).sort()).toEqual([0, 600]);
    expect((await dueSet.snapshot()).intervals.size).toBe(600);
    expect((await redisState()).due).toHaveLength(1200); // IDs and times.
  } finally {
    await otherRedis.quit();
  }
});

test('rebuilds an emptied Redis and spreads out the first runs', async () => {
  await addMonitors(600);
  await syncAt(0);
  await takeAt(1);
  await redis.flushdb();

  // The scheduler can tell this apart from having nothing due.
  expect(await dueSet.takeDue(at(2))).toBeNull();
  expect(await syncAt(2)).toEqual({ set: 600, removed: 0 });

  const perSecond: number[] = [];
  for (let second = 3; second <= 62; second++) {
    perSecond.push((await takeAt(second)).length);
  }
  expect(perSecond).toEqual(Array(60).fill(10));
});

test('having no monitors at all does not count as an emptied Redis', async () => {
  expect(await dueSet.takeDue(at(0))).toBeNull();

  expect(await syncAt(0)).toEqual({ set: 0, removed: 0 });

  expect(await dueSet.takeDue(at(0))).toEqual({ taken: 0, skipped: 0 });
});

/** Passes data on to the test Postgres, but breaks after so many bytes. */
async function startBreakingProxy(limit: number) {
  const { hostname, port } = new URL(url);
  let sent = 0;
  const server = createServer((client) => {
    const postgres = connect(Number(port || 5432), hostname);
    client.pipe(postgres);
    postgres.on('data', (data: Buffer) => {
      const part = data.subarray(0, limit - sent);
      sent += part.length;
      client.write(part);
      if (sent >= limit) {
        client.destroySoon();
        postgres.destroy();
      }
    });
    client.on('error', () => postgres.destroy());
    postgres.on('error', () => client.destroy());
    client.on('close', () => postgres.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    sent: () => sent,
    close: () => server.close(),
  };
}
