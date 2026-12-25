import { afterAll, beforeAll, expect, test } from 'vitest';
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
