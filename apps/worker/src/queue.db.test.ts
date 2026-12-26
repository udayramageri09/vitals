import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { setMonitors } from '../test/monitors.ts';
import { connectTestRedis, resetRedis } from '../test/redis.ts';
import { DueSet, type Run } from './due-set.ts';
import {
  addJobs,
  addRecheck,
  CHECK_QUEUE,
  createCheckQueue,
  queuePending,
  runOf,
  type CheckJob,
} from './queue.ts';

// A whole minute, so monitor 7 with a 60 s interval runs at :07.
const start = Date.parse('2026-12-25T10:00:00Z');
const at = (seconds: number) => new Date(start + seconds * 1000);
const run7: Run = { monitorId: 7, scheduledAt: at(7) };
const job7 = {
  id: `7-${start + 7000}`,
  data: { monitorId: 7, scheduledAt: start + 7000 },
};

const redis = connectTestRedis();
const dueSet = new DueSet(redis);
const queue = createCheckQueue(redis);

beforeEach(async () => {
  vi.restoreAllMocks();
  // The queue writes a key of its own when it is ready.
  await queue.waitUntilReady();
  await resetRedis(redis);
});

afterAll(async () => {
  await queue.close();
  await resetRedis(redis); // Removes the BullMQ keys too.
  await redis.quit();
});

function addMonitors(count: number, firstId = 1) {
  const monitors = Array.from({ length: count }, (_, i) => ({
    id: firstId + i,
    intervalSeconds: 60,
  }));
  return setMonitors(dueSet, monitors, at(0));
}

async function waitingJobs() {
  const jobs = await queue.getWaiting();
  return jobs.map(({ id, data }) => ({ id, data }));
}

/** Runs one waiting job to the end, as the M5 worker will. */
async function finishOneJob(): Promise<void> {
  const connection = new Redis(redis.options.port!, redis.options.host!, {
    db: redis.options.db!,
    maxRetriesPerRequest: null, // BullMQ requires this for workers.
  });
  const worker = new Worker<CheckJob>(CHECK_QUEUE, () => Promise.resolve(), {
    connection,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      worker.once('completed', () => resolve());
      worker.once('error', reject);
    });
  } finally {
    await worker.close();
    connection.disconnect();
  }
}

test('queues a taken run and clears it from pending', async () => {
  await addMonitors(1, 7);
  await dueSet.takeDue(at(7));

  expect(await queuePending(dueSet, queue)).toEqual({ queued: 1, busy: 0 });

  expect(await waitingJobs()).toEqual([job7]);
  expect(await dueSet.pending()).toEqual([]);
});

test('does nothing when no run is pending', async () => {
  const addBulk = vi.spyOn(queue, 'addBulk');

  expect(await queuePending(dueSet, queue)).toEqual({ queued: 0, busy: 0 });
  expect(addBulk).not.toHaveBeenCalled();
});

test('a run stays pending if its job could not be added', async () => {
  await addMonitors(1, 7);
  await dueSet.takeDue(at(7));
  vi.spyOn(queue, 'addBulk').mockRejectedValueOnce(new Error('redis is full'));

  await expect(queuePending(dueSet, queue)).rejects.toThrow('redis is full');
  expect(await dueSet.pending()).toEqual([run7]);

  // The next tick tries again.
  expect(await queuePending(dueSet, queue)).toEqual({ queued: 1, busy: 0 });
  expect(await waitingJobs()).toEqual([job7]);
});

test('crash before the job is added: the next scheduler adds it', async () => {
  await addMonitors(1, 7);
  const crashing = connectTestRedis();
  await new DueSet(crashing).takeDue(at(7));
  crashing.disconnect(); // It dies with the run taken and nothing queued.
  expect(await waitingJobs()).toEqual([]);

  // Another one starts 10 minutes later. The job has the original time.
  await dueSet.takeDue(at(607.5));
  await queuePending(dueSet, queue);

  expect(await waitingJobs()).toEqual([job7]);
  expect(await dueSet.pending()).toEqual([]);
});

test('crash after the job is added: there is still only one job', async () => {
  await addMonitors(1, 7);
  const crashing = connectTestRedis();
  const crashingQueue = createCheckQueue(crashing);
  await new DueSet(crashing).takeDue(at(7));
  await addJobs(crashingQueue, [run7]);
  await crashingQueue.close();
  crashing.disconnect(); // It dies before it clears the run.
  expect(await dueSet.pending()).toEqual([run7]);

  await queuePending(dueSet, queue);

  expect(await waitingJobs()).toEqual([job7]);
  expect(await dueSet.pending()).toEqual([]);
});

test('sending a run again after its job finished adds no copy', async () => {
  await addJobs(queue, [run7]);
  await finishOneJob();

  await addJobs(queue, [run7]);

  expect(await waitingJobs()).toEqual([]);
  expect(await queue.getCompletedCount()).toBe(1);
});

// This is the gap that only the check_results primary key covers.
test('once the finished job is removed, a copy has the same time', async () => {
  await addJobs(queue, [run7]);
  await finishOneJob();
  await (await queue.getJob(job7.id))!.remove();

  await addJobs(queue, [run7]);

  expect(await waitingJobs()).toEqual([job7]);
});

test('finished jobs are kept for 5 minutes', async () => {
  await addJobs(queue, [run7]);

  const job = await queue.getJob(job7.id);
  expect(job?.opts).toMatchObject({
    removeOnComplete: { age: 300 },
    removeOnFail: { age: 300 },
  });
});

test('a monitor has at most one unfinished job', async () => {
  await addMonitors(1, 7);
  await dueSet.takeDue(at(7));
  await queuePending(dueSet, queue);
  await dueSet.takeDue(at(67));

  // No worker has run the first job, so the second run is not added.
  expect(await queuePending(dueSet, queue)).toEqual({ queued: 0, busy: 1 });
  expect(await waitingJobs()).toEqual([job7]);
  expect(await dueSet.pending()).toEqual([]);

  await finishOneJob();
  await dueSet.takeDue(at(127));
  expect(await queuePending(dueSet, queue)).toEqual({ queued: 1, busy: 0 });
});

test('a large backlog is sent in batches, over several ticks', async () => {
  // 2,100 runs due in the same second, one tick's limit and 100 more.
  const monitors = Array.from({ length: 2100 }, (_, i) => ({
    id: (i + 1) * 60 + 7,
    intervalSeconds: 60,
  }));
  await setMonitors(dueSet, monitors, at(0));
  await dueSet.takeDue(at(7), 3000);
  const addBulk = vi.spyOn(queue, 'addBulk');

  expect(await queuePending(dueSet, queue)).toEqual({ queued: 2000, busy: 0 });
  expect(addBulk.mock.calls.map(([jobs]) => jobs.length)).toEqual([
    500, 500, 500, 500,
  ]);
  expect(await dueSet.pending()).toHaveLength(100);

  expect(await queuePending(dueSet, queue)).toEqual({ queued: 100, busy: 0 });
  expect(await queue.getWaitingCount()).toBe(2100);
});

const recheck7 = {
  monitorId: 7,
  scheduledAt: at(12.1),
  recheck: { status: 'suspect' as const, since: at(7) },
};

test('a re-check waits for its time and keeps the state it is for', async () => {
  await addRecheck(queue, recheck7, at(7.1));

  const [job, ...others] = await queue.getDelayed();
  expect(others).toEqual([]);
  expect(job).toMatchObject({ id: `7-${start + 12_100}`, delay: 5000 });
  expect(runOf(job!.data)).toEqual(recheck7);
});

test('asking for the same re-check twice queues it once', async () => {
  await addRecheck(queue, recheck7, at(7.1));
  await addRecheck(queue, recheck7, at(9));

  expect(await queue.getDelayedCount()).toBe(1);
});

test('a re-check and normal runs do not block each other', async () => {
  // A normal job is unfinished, and the re-check is still added.
  expect(await addJobs(queue, [run7])).toBe(1);
  await addRecheck(queue, recheck7, at(7.1));
  expect(await queue.getDelayedCount()).toBe(1);
  // The busy rule still holds for normal runs.
  expect(await addJobs(queue, [{ ...run7, scheduledAt: at(67) }])).toBe(0);

  // Once the normal job is done, only the re-check is left.
  await finishOneJob();
  expect(await addJobs(queue, [{ ...run7, scheduledAt: at(127) }])).toBe(1);
  expect(await queue.getDelayedCount()).toBe(1);
});
