import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { connectTestRedis, resetRedis } from '../test/redis.ts';
import { DueSet } from './due-set.ts';
import { createCheckQueue } from './queue.ts';
import {
  startScheduler,
  type Scheduler,
  type SchedulerOptions,
} from './scheduler.ts';

// Real time and a real Redis. The interval is shorter than the database
// allows, so that the tests don't have to wait for it.
const monitor = { id: 7, intervalSeconds: 1 };

const redis = connectTestRedis();
const dueSet = new DueSet(redis);
const queue = createCheckQueue(redis);
const log = { info: vi.fn(), error: vi.fn() };
let scheduler: Scheduler;

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await queue.waitUntilReady();
  await resetRedis(redis);
});

afterEach(() => scheduler.stop());

afterAll(async () => {
  await queue.close();
  await resetRedis(redis);
  await redis.quit();
});

function start(options: Partial<SchedulerOptions> = {}) {
  scheduler = startScheduler({
    dueSet,
    queue,
    load: () => Promise.resolve([monitor]),
    canSchedule: () => true,
    log,
    ...options,
  });
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const waitForJob = () =>
  vi.waitFor(async () => expect(await queue.getWaitingCount()).toBe(1), {
    timeout: 4000,
  });

/** Makes adding jobs slow, and counts how many calls run at once. */
function slowDownQueue(ms: number) {
  const calls = { running: 0, mostAtOnce: 0, total: 0 };
  const addBulk = queue.addBulk.bind(queue);
  vi.spyOn(queue, 'addBulk').mockImplementation(async (jobs) => {
    calls.total++;
    calls.mostAtOnce = Math.max(calls.mostAtOnce, ++calls.running);
    await sleep(ms);
    const added = await addBulk(jobs);
    calls.running--;
    return added;
  });
  return calls;
}

test('queues a due monitor soon after its scheduled time', async () => {
  start();
  await waitForJob();

  const [job] = await queue.getWaiting();
  expect(job?.data.monitorId).toBe(7);
  const late = job!.timestamp - job!.data.scheduledAt;
  expect(late).toBeGreaterThanOrEqual(0);
  expect(late).toBeLessThan(1000);
});

test('ticks that take longer than 250 ms never overlap', async () => {
  const calls = slowDownQueue(600);
  start();

  await vi.waitFor(() => expect(calls.total).toBeGreaterThan(2), {
    timeout: 5000,
  });
  expect(calls.mostAtOnce).toBe(1);
}, 10_000);

test('a failed tick is logged, and the next one queues the run', async () => {
  vi.spyOn(queue, 'addBulk').mockRejectedValueOnce(new Error('no memory'));
  start();
  await waitForJob();

  expect(log.error).toHaveBeenCalledTimes(1);
  expect(log.error).toHaveBeenCalledWith(
    expect.stringMatching(/^Scheduler tick failed .*: no memory$/),
  );
  // Logged when the tick ends, a moment after its job is in the queue.
  await vi.waitFor(() =>
    expect(log.info).toHaveBeenCalledWith('Scheduler tick works again.'),
  );
});

test('rebuilds the schedule when Redis is emptied while it runs', async () => {
  start();
  await waitForJob();

  await redis.flushdb();

  // Well before the next regular sync, which is 10 s after the first.
  await waitForJob();
  expect((await dueSet.snapshot()).intervals).toEqual(new Map([[7, 1]]));
  expect(log.error).not.toHaveBeenCalled();
});

test('takes nothing until it may schedule', async () => {
  let allowed = false;
  start({ canSchedule: () => allowed });
  await sleep(1500);
  expect(await queue.getWaitingCount()).toBe(0);
  expect(await dueSet.pendingCount()).toBe(0);

  allowed = true;
  await waitForJob();
});

test('stopping finishes the current tick and starts no other', async () => {
  const calls = slowDownQueue(500);
  start();
  await vi.waitFor(() => expect(calls.running).toBe(1), { timeout: 3000 });

  await scheduler.stop();

  // The job is queued and confirmed, not left half done.
  expect(await queue.getWaitingCount()).toBe(1);
  expect(await dueSet.pendingCount()).toBe(0);
  await sleep(1300);
  expect(calls.total).toBe(1);
});
