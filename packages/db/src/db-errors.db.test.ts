import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { createDb, type Db } from './client.ts';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startHangingProxy } from '../test/hanging-proxy.ts';
import { testTarget } from '../test/test-url.ts';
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

test('Postgres not running, for a raw query: try again', async () => {
  const client = createDb('postgresql://user:password@127.0.0.1:1/nothing');
  const error: unknown = await client.$executeRaw`SELECT 1`.catch(
    (e: unknown) => e,
  );
  expect(error).toMatchObject({ code: 'P2010' });
  expect(isConnectionError(error)).toBe(true);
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

/** A Postgres that refuses every connection with this code. */
async function startRefusingPostgres(code: string) {
  const fields = `SFATAL\0VFATAL\0C${code}\0Mrefused by the test\0\0`;
  const reply = Buffer.alloc(5 + fields.length);
  reply.write('E');
  reply.writeInt32BE(4 + fields.length, 1);
  reply.write(fields, 5);
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => socket.end(reply));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    url: `postgresql://user:password@127.0.0.1:${port}/any`,
    close: () => server.close(),
  };
}

test.each([
  ['shutting down', '57P01'],
  ['crashed', '57P02'],
  ['starting up', '57P03'],
  ['too many connections', '53300'],
])('Postgres refuses, %s (%s): try again', async (_case, code) => {
  const postgres = await startRefusingPostgres(code);
  const client = createDb(postgres.url);
  const error = await insertError(client);
  expect(JSON.stringify(error)).toContain(code);
  expect(isConnectionError(error)).toBe(true);
  await client.$disconnect();
  postgres.close();
});

test('a transaction that waits too long for a lock: try again', async () => {
  const locked = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const holder = db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    locked.resolve();
    await done.promise;
  });
  await locked.promise;
  const waiting = db
    .$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await tx.user.count();
      },
      { timeout: 100 },
    )
    .catch((error: unknown) => error);
  setTimeout(done.resolve, 300);

  expect(await waiting).toMatchObject({ code: 'P2028' });
  expect(isConnectionError(await waiting)).toBe(true);
  await holder;
});

test('ended because of a deadlock: try again', async () => {
  // Raised by hand, because a real one takes a second to be noticed.
  const error: unknown = await db.$executeRaw`
    DO $$ BEGIN RAISE EXCEPTION 'deadlock' USING ERRCODE = '40P01'; END $$`.catch(
    (e: unknown) => e,
  );
  expect(JSON.stringify(error)).toMatch(/40P01|P2034/);
  expect(isConnectionError(error)).toBe(true);
});

// Made by hand: with the driver we use, a full pool gives the second one.
test.each([
  Object.assign(new Error('Timed out fetching a connection'), {
    code: 'P2024',
  }),
  new Error('timeout exceeded when trying to connect'),
])('no free connection in time ($message): try again', (error) => {
  expect(isConnectionError(error)).toBe(true);
});

test.each([
  ['a broken rule', { ...row, ok: false }],
  ['a day without a partition', { ...row, scheduledAt: new Date(0) }],
  ['a value that is too large', { ...row, statusCode: 99_999 }],
  ['a missing monitor', row],
])('%s: do not try again', async (_case, data) => {
  expect(isConnectionError(await insertError(db, data))).toBe(false);
});

test('a raw query that Postgres refuses: do not try again', async () => {
  const error: unknown = await db.$queryRaw`SELECT 1 / 0`.catch(
    (e: unknown) => e,
  );
  expect(error).toMatchObject({ code: 'P2010' });
  expect(isConnectionError(error)).toBe(false);
});

test('an unknown error: do not try again', () => {
  expect(isConnectionError(new TypeError('x is not a function'))).toBe(false);
  expect(isConnectionError('text')).toBe(false);
});
