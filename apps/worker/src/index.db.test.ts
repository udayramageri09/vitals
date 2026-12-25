import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createDb } from '@vitals/db';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { createProxy } from '../test/proxy.ts';
import { checkTestRedisUrl } from '../test/redis-url.ts';
import { connectTestRedis, resetRedis } from '../test/redis.ts';
import { createCheckQueue } from './queue.ts';

const postgresUrl = testTarget().url;
const redisUrl = checkTestRedisUrl(process.env.TEST_REDIS_URL);
const db = createDb(postgresUrl);
const redis = connectTestRedis();
const queue = createCheckQueue(redis);
const workers: ChildProcess[] = [];

beforeEach(async () => {
  await queue.waitUntilReady();
  await resetRedis(redis);
  await resetDatabase(db);
  await dropPartitions();
  // One monitor is due in each second of the 30 s interval.
  const user = await db.user.create({ data: { githubId: 1n, login: 'uday' } });
  await db.monitor.createMany({
    data: Array.from({ length: 30 }, () => ({
      userId: user.id,
      name: 'Example',
      type: 'http' as const,
      target: 'https://example.com',
      intervalSeconds: 30,
    })),
  });
});

afterEach(() => {
  for (const worker of workers.splice(0)) worker.kill('SIGKILL');
});

afterAll(async () => {
  await dropPartitions();
  await db.$disconnect();
  await queue.close();
  await resetRedis(redis);
  await redis.quit();
});

async function partitions(): Promise<string[]> {
  const rows = await db.$queryRaw<{ name: string }[]>`
    SELECT inhrelid::regclass::text AS name FROM pg_inherits
    WHERE inhparent = 'check_results'::regclass ORDER BY name`;
  return rows.map((row) => row.name);
}

async function dropPartitions() {
  for (const name of await partitions()) {
    await db.$executeRawUnsafe(`DROP TABLE "${name}"`);
  }
}

/** Starts the real worker process, as npm start does. */
function startWorker(env: { DATABASE_URL: string; REDIS_URL: string }) {
  const worker = spawn(
    process.execPath,
    [fileURLToPath(new URL('index.ts', import.meta.url))],
    { env: { PATH: process.env.PATH, ...env } },
  );
  workers.push(worker);
  let output = '';
  const collect = (data: Buffer) => (output += data.toString());
  worker.stdout.on('data', collect);
  worker.stderr.on('data', collect);
  const exited = once(worker, 'exit');
  return {
    output: () => output,
    async stop(signal: NodeJS.Signals) {
      const start = Date.now();
      worker.kill(signal);
      const [code] = (await exited) as [number | null];
      return { code, ms: Date.now() - start };
    },
  };
}

const waitForJobs = () =>
  vi.waitFor(
    async () => expect(await queue.getWaitingCount()).toBeGreaterThan(1),
    { timeout: 15_000, interval: 100 },
  );

test.each(['SIGTERM', 'SIGINT'] as const)(
  'creates partitions, queues jobs and stops cleanly on %s',
  async (signal) => {
    const worker = startWorker({
      DATABASE_URL: postgresUrl,
      REDIS_URL: redisUrl,
    });
    await waitForJobs();
    expect(await partitions()).toHaveLength(8);

    const { code, ms } = await worker.stop(signal);

    expect(code).toBe(0);
    expect(ms).toBeLessThan(5000);
    expect(worker.output()).toMatch(/Stopped\.\n$/);
    expect(worker.output()).not.toContain('failed');
    expect(await redis.zcard('vitals:scheduler:pending')).toBe(0);
  },
  30_000,
);

test('recovers when Redis and Postgres are down at startup and later', async () => {
  const postgresProxy = await createProxy(new URL(postgresUrl));
  const redisProxy = await createProxy(new URL(redisUrl));
  try {
    const worker = startWorker({
      DATABASE_URL: postgresProxy.url,
      REDIS_URL: redisProxy.url,
    });
    await vi.waitFor(
      () => {
        expect(worker.output()).toContain('Partition job failed');
        expect(worker.output()).toContain('Monitor sync failed');
      },
      { timeout: 10_000 },
    );
    await Promise.all([postgresProxy.up(), redisProxy.up()]);
    await waitForJobs();

    await Promise.all([postgresProxy.down(), redisProxy.down()]);
    await vi.waitFor(
      () => expect(worker.output()).toContain('Scheduler tick failed'),
      { timeout: 10_000 },
    );
    // Redis also comes back empty, so new jobs need both of them.
    await redis.flushdb();
    await Promise.all([postgresProxy.up(), redisProxy.up()]);
    await waitForJobs();

    expect(await worker.stop('SIGTERM')).toMatchObject({ code: 0 });
  } finally {
    await Promise.all([postgresProxy.down(), redisProxy.down()]);
  }
}, 60_000);

test('stops cleanly while Redis and Postgres are down', async () => {
  const postgresProxy = await createProxy(new URL(postgresUrl));
  const redisProxy = await createProxy(new URL(redisUrl));
  const worker = startWorker({
    DATABASE_URL: postgresProxy.url,
    REDIS_URL: redisProxy.url,
  });
  await vi.waitFor(
    () => expect(worker.output()).toContain('Monitor sync failed'),
    { timeout: 10_000 },
  );

  const { code, ms } = await worker.stop('SIGTERM');

  expect(code).toBe(0);
  expect(ms).toBeLessThan(5000);
}, 30_000);

test('two workers starting together both start cleanly', async () => {
  const env = { DATABASE_URL: postgresUrl, REDIS_URL: redisUrl };
  const both = [startWorker(env), startWorker(env)];
  await waitForJobs();

  const stopped = await Promise.all(both.map((w) => w.stop('SIGTERM')));

  expect(stopped.map(({ code }) => code)).toEqual([0, 0]);
  expect(await partitions()).toHaveLength(8);
  for (const worker of both) expect(worker.output()).not.toContain('failed');
  // Only one of them created the partitions.
  const created = both.filter((w) => w.output().includes('Partitions created'));
  expect(created).toHaveLength(1);
}, 30_000);

test('exits with an error if a setting is missing', async () => {
  const worker = startWorker({ DATABASE_URL: '', REDIS_URL: redisUrl });
  await vi.waitFor(() => expect(worker.output()).toContain('DATABASE_URL'));

  expect((await worker.stop('SIGTERM')).code).toBe(1);
});
