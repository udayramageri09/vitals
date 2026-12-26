import { createDb, type Db } from '@vitals/db';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startHangingProxy } from '../../../packages/db/test/hanging-proxy.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { isConnectionError } from './db-errors.ts';

// Real errors, because their shape depends on Prisma and the driver.
const url = testTarget().url;
const db = createDb(url);
const row = {
  monitorId: 999,
  scheduledAt: new Date('2026-01-01T10:00:00Z'),
  startedAt: new Date('2026-01-01T10:00:00Z'),
  ok: true,
  totalMs: 1,
};

beforeAll(async () => {
  await db.$executeRaw`
    CREATE TABLE check_results_20260101 PARTITION OF check_results
    FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-01-02 00:00:00+00')`;
});
afterAll(async () => {
  await db.$executeRaw`DROP TABLE IF EXISTS check_results_20260101`;
  await db.$disconnect();
});

/** The error of an insert, which must fail. */
async function insertError(client: Db, data = row): Promise<unknown> {
  try {
    await client.checkResult.createMany({ data, skipDuplicates: true });
  } catch (error) {
    return error;
  }
  throw new Error('The insert worked.');
}

test('Postgres not running: try again', async () => {
  const client = createDb('postgresql://user:password@127.0.0.1:1/nothing');
  expect(isConnectionError(await insertError(client))).toBe(true);
});

test('no reply in time: try again', async () => {
  const proxy = await startHangingProxy(url, 'INSERT INTO', true);
  const client = createDb(proxy.url, { queryTimeoutMs: 200 });
  expect(isConnectionError(await insertError(client))).toBe(true);
  await client.$disconnect();
  await proxy.close();
});

test('connection lost during the insert: try again', async () => {
  const proxy = await startHangingProxy(url, 'INSERT INTO', true);
  const client = createDb(proxy.url);
  const error = insertError(client);
  await expect.poll(() => proxy.hanging()).toBe(true);
  await proxy.close();
  expect(isConnectionError(await error)).toBe(true);
  await client.$disconnect();
});

test('Postgres ends the connection, as when it shuts down: try again', async () => {
  const client = createDb(url, { maxConnections: 1 });
  const error = client.$queryRaw`
    SELECT pg_terminate_backend(pg_backend_pid())`.catch((e: unknown) => e);
  expect(isConnectionError(await error)).toBe(true);
  await client.$disconnect();
});

test.each([
  ['a broken rule', { ...row, ok: false }],
  ['a day without a partition', { ...row, scheduledAt: new Date(0) }],
  ['a value that is too large', { ...row, statusCode: 99_999 }],
  ['a missing monitor', row],
])('%s: do not try again', async (_case, data) => {
  expect(isConnectionError(await insertError(db, data))).toBe(false);
});

test('an unknown error: do not try again', () => {
  expect(isConnectionError(new TypeError('x is not a function'))).toBe(false);
  expect(isConnectionError('text')).toBe(false);
});
