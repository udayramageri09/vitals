import { afterAll, expect, test } from 'vitest';
import { createDb } from '../src/index.ts';
import { recreateDatabase } from './global-setup.ts';
import { resetDatabase } from './reset.ts';
import { checkTestUrl, testTarget } from './test-url.ts';

const target = testTarget();
const db = createDb(target.url);

afterAll(async () => {
  await db.$disconnect();
});

test('connects to the test database, with no dev URL in reach', async () => {
  const rows = await db.$queryRaw`SELECT current_database()::text AS name`;

  expect(rows).toEqual([{ name: target.database }]);
  expect(process.env.DATABASE_URL).toBeUndefined();
});

test('recreates a database that still has an open connection', async () => {
  const url = new URL(target.url);
  url.pathname = '/vitals_force_test';
  const other = checkTestUrl(url.href);
  await recreateDatabase(other);
  const open = createDb(other.url);
  try {
    await open.$executeRaw`CREATE TABLE leftover (id int)`;

    await recreateDatabase(other);

    const tables = await open.$queryRaw`
      SELECT tablename::text FROM pg_tables WHERE schemaname = 'public'`;
    expect(tables).toEqual([]);
  } finally {
    await open.$disconnect();
    await db.$executeRaw`DROP DATABASE vitals_force_test WITH (FORCE)`;
  }
});

test('reset does nothing when there are no tables', async () => {
  const url = new URL(target.url);
  url.pathname = '/vitals_empty_test';
  const other = checkTestUrl(url.href);
  await recreateDatabase(other);
  const empty = createDb(other.url);
  try {
    // A TRUNCATE with no table names would be a syntax error.
    await expect(resetDatabase(empty)).resolves.toBeUndefined();
  } finally {
    await empty.$disconnect();
    await db.$executeRaw`DROP DATABASE vitals_empty_test WITH (FORCE)`;
  }
});

test('reset handles a table name that needs quotes', async () => {
  await db.$executeRaw`CREATE TABLE "Mixed Case" (id int)`;
  try {
    await db.$executeRaw`INSERT INTO "Mixed Case" VALUES (1)`;

    await resetDatabase(db);

    expect(await db.$queryRaw`SELECT * FROM "Mixed Case"`).toEqual([]);
  } finally {
    await db.$executeRaw`DROP TABLE "Mixed Case"`;
  }
});

test('reset empties tables but keeps the migration history', async () => {
  // Real migrations arrive later in this module, so the table may not exist.
  await db.$executeRaw`
    CREATE TABLE IF NOT EXISTS _prisma_migrations (
      id text PRIMARY KEY, checksum text NOT NULL, migration_name text NOT NULL)`;
  await db.$executeRaw`
    INSERT INTO _prisma_migrations (id, checksum, migration_name)
    VALUES ('reset-test', 'x', 'reset-test')`;
  await db.$executeRaw`CREATE TABLE reset_probe (id serial, note text)`;
  try {
    await db.$executeRaw`INSERT INTO reset_probe (note) VALUES ('a'), ('b')`;

    await resetDatabase(db);

    await db.$executeRaw`INSERT INTO reset_probe (note) VALUES ('c')`;
    // Only the new row is left, and its id starts at 1 again.
    expect(await db.$queryRaw`SELECT * FROM reset_probe`).toEqual([
      { id: 1, note: 'c' },
    ]);
    expect(
      await db.$queryRaw`
        SELECT id FROM _prisma_migrations WHERE id = 'reset-test'`,
    ).toEqual([{ id: 'reset-test' }]);
  } finally {
    await db.$executeRaw`DROP TABLE reset_probe`;
    await db.$executeRaw`DELETE FROM _prisma_migrations WHERE id = 'reset-test'`;
  }
});
