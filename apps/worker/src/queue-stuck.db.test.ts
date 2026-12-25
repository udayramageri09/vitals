import { Worker } from 'bullmq';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { connectTestRedis, resetRedis } from '../test/redis.ts';
import type { Run } from './due-set.ts';
import { addJobs, CHECK_QUEUE, createCheckQueue } from './queue.ts';

const start = Date.parse('2026-12-25T10:00:00Z');
const first = { monitorId: 7, scheduledAt: new Date(start) };
const second = { monitorId: 7, scheduledAt: new Date(start + 60_000) };
const idOf = (run: Run) => `7-${run.scheduledAt.getTime()}`;
const minutesFromNow = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000);

const redis = connectTestRedis();
const queue = createCheckQueue(redis);
const cleanUps: (() => Promise<void>)[] = [];

beforeEach(async () => {
  await queue.waitUntilReady();
  await resetRedis(redis);
});

afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0)) await cleanUp();
});

afterAll(async () => {
  await queue.close();
  await resetRedis(redis);
  await redis.quit();
});

/** Starts a worker that notices a dead worker's job within a second. */
function startWorker(processor: () => Promise<void>) {
  const connection = redis.duplicate({ maxRetriesPerRequest: null });
  const worker = new Worker(CHECK_QUEUE, processor, {
    connection,
    lockDuration: 300,
    stalledInterval: 100,
  });
  // Killing it below breaks its connection, which it reports as an error.
  worker.on('error', () => {});
  /** Stops it at once, without finishing its job, as in a crash. */
  const kill = async () => {
    await worker.close(true);
    connection.disconnect();
  };
  cleanUps.push(kill);
  return { kill };
}

const hang = () => new Promise<void>(() => {});
const stateOf = async (run: Run) => (await queue.getJob(idOf(run)))?.getState();
const waitForState = (run: Run, state: string) =>
  vi.waitFor(async () => expect(await stateOf(run)).toBe(state), {
    timeout: 4000,
  });

test('a job that hangs in a live worker blocks for 5 minutes only', async () => {
  await addJobs(queue, [first]);
  startWorker(hang);
  await waitForState(first, 'active');

  expect(await addJobs(queue, [second], minutesFromNow(4))).toBe(0);
  expect(await addJobs(queue, [second], minutesFromNow(6))).toBe(1);
  expect(await queue.getJob(idOf(second))).toBeDefined();
});

test("a dead worker's job is finished by another worker", async () => {
  await addJobs(queue, [first]);
  const dying = startWorker(hang);
  await waitForState(first, 'active');
  await dying.kill();
  expect(await addJobs(queue, [second])).toBe(0);

  startWorker(() => Promise.resolve());
  await waitForState(first, 'completed');

  expect(await addJobs(queue, [second])).toBe(1);
});

test('a job that disappeared does not block its monitor', async () => {
  await addJobs(queue, [first]);
  expect(await redis.del(`bull:${CHECK_QUEUE}:${idOf(first)}`)).toBe(1);

  expect(await addJobs(queue, [second])).toBe(1);
});

test('a job that no worker can find does not block its monitor', async () => {
  await addJobs(queue, [first]);
  // The job still exists, but it is in no list.
  expect(await redis.lrem(`bull:${CHECK_QUEUE}:wait`, 1, idOf(first))).toBe(1);

  expect(await addJobs(queue, [second])).toBe(1);
});

test('a waiting job still blocks after an hour without workers', async () => {
  await addJobs(queue, [first]);

  expect(await addJobs(queue, [second], minutesFromNow(60))).toBe(0);
  expect(await queue.getWaitingCount()).toBe(1);
});
