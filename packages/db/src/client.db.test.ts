import { afterAll, beforeAll, expect, test } from 'vitest';
import { startHangingProxy } from '../test/hanging-proxy.ts';
import { testTarget } from '../test/test-url.ts';
import { createDb } from './client.ts';

const target = testTarget();
const admin = createDb(target.url);

// New connections to the test database now start on India time by default.
beforeAll(async () => {
  await admin.$executeRawUnsafe(
    `ALTER DATABASE "${target.database}" SET timezone = 'Asia/Kolkata'`,
  );
});

afterAll(async () => {
  await admin.$executeRawUnsafe(
    `ALTER DATABASE "${target.database}" RESET timezone`,
  );
  await admin.$disconnect();
});

test.each([
  ['the database default is India time', ''],
  ['the URL asks for India time', '?options=-c%20timezone=Asia/Kolkata'],
])('times are saved and read as UTC when %s', async (_case, query) => {
  const db = createDb(target.url + query);
  const time = new Date('2026-01-01T00:00:00Z');
  try {
    const rows = await db.$queryRaw`
      SELECT ${time}::timestamptz = '2026-01-01 00:00:00+00' AS "sentRight",
             '2026-01-01 05:30:00+05:30'::timestamptz AS received,
             (SELECT reset_val FROM pg_settings WHERE name = 'TimeZone') AS zone`;

    expect(rows).toEqual([{ sentRight: true, received: time, zone: 'UTC' }]);
  } finally {
    await db.$disconnect();
  }
});

test('a query fails in time when Postgres stops replying', async () => {
  const proxy = await startHangingProxy(target.url, 'never answered', true);
  const db = createDb(proxy.url, { maxConnections: 1, queryTimeoutMs: 300 });
  try {
    await db.$queryRaw`SELECT 1`;
    const start = performance.now();

    await expect(db.$queryRaw`SELECT 'never answered'`).rejects.toThrow(
      'Query read timeout',
    );

    expect(proxy.hanging()).toBe(true);
    expect(performance.now() - start).toBeLessThan(2000);
  } finally {
    await db.$disconnect();
    await proxy.close();
  }
}, 10_000);

test('after a timeout, the next query gets a new connection', async () => {
  const db = createDb(target.url, { maxConnections: 1, queryTimeoutMs: 300 });
  const connectionId = async () => {
    const [row] = await db.$queryRaw<{ id: number }[]>`
      SELECT pg_backend_pid() AS id`;
    return row!.id;
  };
  try {
    const before = await connectionId();
    await expect(db.$queryRaw`SELECT pg_sleep(3)::text`).rejects.toThrow(
      'Query read timeout',
    );

    // On the old connection, this would wait for the sleep and time out too.
    expect(await connectionId()).not.toBe(before);
  } finally {
    await db.$disconnect();
  }
}, 10_000);
