import {
  setImmediate as nextTurn,
  setTimeout as sleep,
} from 'node:timers/promises';
import { createDb, maintainPartitions } from '@vitals/db';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { startHttpServer } from '../../../packages/probe/test/http-server.ts';
import { editTarget } from '../test/edit-target.ts';
import { localProbe } from '../test/local-probe.ts';
import { checkTestRedisUrl } from '../test/redis-url.ts';
import { createProxy } from '../test/proxy.ts';
import { dropPartitions } from '../test/partitions.ts';
import { connectTestRedis, resetRedis } from '../test/redis.ts';
import type { CheckParts } from './check.ts';
import {
  createCheckParts,
  startCheckWorker,
  type CheckWorkerOptions,
} from './check-worker.ts';
import { runId, type Run } from './due-set.ts';
import { HostLimit } from './host-limit.ts';
import { createOnlineTest } from './online.ts';
import { forgetPaused } from './paused.ts';
import { RESULTS_CHANNEL } from './publish.ts';
import { addJobs, addRecheck, createCheckQueue } from './queue.ts';
import { readCheck, saveResult } from './results.ts';
import { TimeLimitError } from './time-limit.ts';

const url = testTarget().url;
const db = createDb(url);
const redis = connectTestRedis();
const listener = connectTestRedis();
const queue = createCheckQueue(redis);
const hosts = new HostLimit(redis);

/** What the site answers with, and after how long. */
const site = { status: 200, ms: 0 };
let server: Awaited<ReturnType<typeof startHttpServer>>;
/** The runs of this test. */
let runs = new Set<string>();
/** Those that were published, in order. */
let published: string[] = [];
const cleanUps: (() => Promise<void>)[] = [];

beforeAll(async () => {
  await maintainPartitions(url, { log: { info() {}, error() {} } });
  server = await startHttpServer((_request, response) => {
    setTimeout(() => response.writeHead(site.status).end(), site.ms);
  });
  // Every worker on this Redis server sends to the same channel, whatever its
  // database number is. So skip what a benchmark or a dev worker sends.
  listener.on('message', (_channel, text) => {
    const row = JSON.parse(text) as { monitorId: number; scheduledAt: string };
    const id = runId({ ...row, scheduledAt: new Date(row.scheduledAt) });
    if (runs.has(id)) published.push(id);
  });
  await listener.subscribe(RESULTS_CHANNEL);
});

beforeEach(async () => {
  await queue.waitUntilReady();
  await resetRedis(redis);
  await resetDatabase(db);
  await db.user.create({ data: { githubId: 1n, login: 'uday' } });
  Object.assign(site, { status: 200, ms: 0 });
  server.paths.length = 0;
  published = [];
  runs = new Set();
});

afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0)) await cleanUp();
  // A killed worker is not gone at once. The next test would count its wait as
  // one of its own workers, or empty a table that it still writes to.
  await waitForWaiting(0);
  while (atWork.size > 0) {
    await Promise.allSettled(atWork);
    await nextTurn(); // A check may go on with its next step.
  }
});

afterAll(async () => {
  server.close();
  await dropPartitions(db);
  await db.$disconnect();
  await queue.close();
  await resetRedis(redis);
  await redis.quit();
  await listener.quit();
});

/** The steps of all checks that are running now, also in killed workers. */
const atWork = new Set<Promise<unknown>>();
function tracked<A extends unknown[], T>(step: (...args: A) => Promise<T>) {
  return (...args: A): Promise<T> => {
    const work = step(...args);
    atWork.add(work);
    const done = () => void atWork.delete(work);
    work.then(done, done);
    return work;
  };
}

const never = () => new Promise<never>(() => {});

/** Adds a monitor and returns a run of it that is due now. */
async function addMonitor(host = '127.0.0.1'): Promise<Run> {
  const { id } = await db.monitor.create({
    data: {
      userId: 1,
      name: 'Example',
      type: 'http',
      target: `http://${host}:${server.port}/`,
      intervalSeconds: 60,
      timeoutMs: 10_000,
    },
  });
  const run = { monitorId: id, scheduledAt: new Date() };
  runs.add(runId(run));
  return run;
}

const nextRun = (run: Run): Run => ({
  ...run,
  scheduledAt: new Date(run.scheduledAt.getTime() + 60_000),
});

function startWorker({
  changes = {},
  ...options
}: Partial<CheckWorkerOptions> & { changes?: Partial<CheckParts> } = {}) {
  const connection = redis.duplicate({ maxRetriesPerRequest: null });
  const log = {
    info: vi.fn<Console['info']>(),
    error: vi.fn<Console['error']>(),
  };
  const probed: string[] = [];
  const real = createCheckParts({
    db,
    redis,
    queue,
    probe: probeOther,
    isOnline: () => Promise.resolve(true),
    alertsOn: false,
    log,
    onProbe: (run) => probed.push(runId(run)),
  });
  const parts = {
    ...real,
    read: tracked(real.read),
    probe: tracked(real.probe),
    save: tracked(real.save),
    publish: tracked(real.publish),
    apply: tracked(real.apply),
    ...changes,
  };
  const worker = startCheckWorker({
    connection,
    parts,
    concurrency: 10,
    log,
    ...options,
    // A dead worker's job is noticed within a second.
    times: { lockMs: 300, stalledMs: 100, graceMs: 100, ...options.times },
  });
  /** Ends it without finishing or giving back its jobs, as in a crash. */
  const kill = async () => {
    await worker.bullWorker.close(true);
    connection.disconnect();
  };
  cleanUps.push(async () => {
    await kill();
    await worker.stop();
  });
  return { ...worker, log, probed, kill };
}

const stateOf = async (run: Run) =>
  (await queue.getJob(runId(run)))?.getState();
const waitForState = (run: Run, state: string) =>
  vi.waitFor(async () => expect(await stateOf(run)).toBe(state), {
    timeout: 5000,
    interval: 20,
  });
const outcomeOf = async (run: Run) =>
  (await queue.getJob(runId(run)))?.returnvalue as unknown;
const rows = () => db.checkResult.findMany();

test('checks a queued run, saves it and publishes it', async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);

  const worker = startWorker();
  await waitForState(run, 'completed');

  expect(await outcomeOf(run)).toBe('saved');
  expect(await rows()).toMatchObject([{ ...run, ok: true, statusCode: 200 }]);
  expect(worker.probed).toEqual([runId(run)]);
  expect(server.paths).toHaveLength(1);
  await vi.waitFor(() => expect(published).toEqual([runId(run)]));
});

test('a site that is down completes its job, with one probe', async () => {
  site.status = 500;
  const run = await addMonitor();
  await addJobs(queue, [run]);

  const worker = startWorker();
  await waitForState(run, 'completed');

  expect(await rows()).toMatchObject([
    { ok: false, failureReason: 'http_status', statusCode: 500 },
  ]);
  expect(server.paths).toHaveLength(1);
  expect(worker.log.error).not.toHaveBeenCalled();
});

test("a killed worker's job is finished by another worker", async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const dying = startWorker({ changes: { probe: never } });
  await vi.waitFor(() => expect(dying.probed).toHaveLength(1));
  await dying.kill();

  const other = startWorker();
  await waitForState(run, 'completed');

  // The second probe can't be avoided: the first one's result is gone.
  expect(other.probed).toEqual([runId(run)]);
  expect(await rows()).toMatchObject([run]);
  await vi.waitFor(() => expect(published).toEqual([runId(run)]));
});

test('a job survives two workers dying, one after the other', async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);
  for (let i = 0; i < 2; i++) {
    const dying = startWorker({ changes: { probe: never } });
    await vi.waitFor(() => expect(dying.probed).toEqual([runId(run)]), {
      timeout: 5000,
    });
    await dying.kill();
  }

  const last = startWorker();
  await waitForState(run, 'completed');

  expect(last.probed).toEqual([runId(run)]);
  expect(await rows()).toMatchObject([run]);
  expect(await rows()).toHaveLength(1);
}, 20_000);

test('killed after saving: published by another worker, not probed again', async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const dying = startWorker({ changes: { publish: never } });
  await vi.waitFor(async () => expect(await rows()).toHaveLength(1));
  await dying.kill();
  const [saved] = await rows();
  expect(published).toEqual([]);

  const other = startWorker();
  await waitForState(run, 'completed');

  expect(await outcomeOf(run)).toBe('already_saved');
  expect(other.probed).toEqual([]);
  expect(await rows()).toEqual([saved]);
  await vi.waitFor(() => expect(published).toEqual([runId(run)]));
});

test('a worker that lost its lock leaves the job to its new owner', async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const wakeUp = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const heldBack =
    (until: Promise<void>): CheckParts['probe'] =>
    async (input) => {
      const result = await localProbe(input);
      await until;
      return result;
    };
  // One slot, so it can't take its own job back. A frozen process couldn't.
  const sleepy = startWorker({
    concurrency: 1,
    changes: { probe: heldBack(wakeUp.promise) },
  });
  await vi.waitFor(() => expect(sleepy.probed).toHaveLength(1));
  // What happens when a process is frozen for longer than its lock lasts.
  await redis.del(`bull:checks:${runId(run)}:lock`);
  const owner = startWorker({ changes: { probe: heldBack(release.promise) } });
  await vi.waitFor(() => expect(owner.probed).toHaveLength(1), {
    timeout: 5000,
  });

  // The first worker saves its result, but can't finish the job.
  wakeUp.resolve();
  await vi.waitFor(async () => expect(await rows()).toHaveLength(1));
  const [first] = await rows();
  await vi.waitFor(() =>
    expect(sleepy.log.error).toHaveBeenCalledWith(
      expect.stringMatching(/^Check worker: .*lock/i),
    ),
  );
  await sleep(200);
  expect(await stateOf(run)).toBe('active');
  expect(await addJobs(queue, [nextRun(run)])).toBe(0);

  release.resolve();
  await waitForState(run, 'completed');
  expect(await rows()).toEqual([first]);

  // It still works: with the other one gone, it takes the next job.
  await owner.stop();
  const next = await addMonitor();
  await addJobs(queue, [next]);
  await waitForState(next, 'completed');
  expect(sleepy.probed).toEqual([runId(run), runId(next)]);
});

test('a full host does not hold up another site, and stays one job', async () => {
  const blocked = await addMonitor('127.0.0.1');
  // Nothing listens there, but "refused" is a result too.
  const other = await addMonitor('127.0.0.2');
  const slots: string[] = [];
  for (let i = 0; i < 5; i++) slots.push((await hosts.take('127.0.0.1'))!);
  await addJobs(queue, [blocked, other]);

  const worker = startWorker({ concurrency: 1 });
  await waitForState(other, 'completed');

  expect(worker.probed).toEqual([runId(other)]);
  await waitForState(blocked, 'delayed');
  // Still the monitor's one unfinished job, so its next run is skipped.
  expect(await addJobs(queue, [nextRun(blocked)])).toBe(0);
  expect(await queue.getJob(runId(nextRun(blocked)))).toBeUndefined();

  for (const slot of slots) await hosts.release('127.0.0.1', slot);
  await waitForState(blocked, 'completed');
  expect(await outcomeOf(blocked)).toBe('saved');
  expect(server.paths).toHaveLength(1);
  // Now the monitor is free again.
  expect(await addJobs(queue, [nextRun(blocked)])).toBe(1);
});

test('never more than 5 checks on one host, with two workers', async () => {
  const all: Run[] = [];
  for (let i = 0; i < 12; i++) all.push(await addMonitor());
  await addJobs(queue, all);
  let now = 0;
  let most = 0;
  const counted: CheckParts['probe'] = async (input) => {
    most = Math.max(most, ++now);
    const result = await localProbe(input);
    now--;
    return result;
  };
  site.ms = 200;

  // Long locks: on a busy computer, a check could outlast a lock of 300 ms and
  // would then rightly be done twice.
  startWorker({ changes: { probe: counted }, times: LONG_LOCKS });
  startWorker({ changes: { probe: counted }, times: LONG_LOCKS });
  for (const run of all) {
    await vi.waitFor(async () => expect(await stateOf(run)).toBe('completed'), {
      timeout: 15_000,
    });
  }

  expect(most).toBe(5);
  expect(await rows()).toHaveLength(12);
  expect(server.paths).toHaveLength(12);
}, 20_000);

test('a job over its time limit fails and frees its monitor', async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);

  const worker = startWorker({
    changes: { probe: never },
    times: { jobMs: 300 },
  });
  await waitForState(run, 'failed');

  // Redis knows it a moment before the worker does.
  await vi.waitFor(() =>
    expect(worker.log.error).toHaveBeenCalledWith(
      `Check ${runId(run)} failed: not finished after 0.3 s`,
    ),
  );
  expect(await rows()).toEqual([]);
  expect(await addJobs(queue, [nextRun(run)])).toBe(1);
});

test('without Postgres the job is put back and nothing is probed', async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);

  // As after 15 s of trying, which check.test.ts covers.
  const worker = startWorker({
    changes: { read: () => Promise.reject(new TimeLimitError('no answer')) },
  });
  await waitForState(run, 'delayed');

  expect(worker.probed).toEqual([]);
});

test('if Redis gives no host slot, the job is put back', async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const down = () => Promise.reject(new Error('Command timed out'));

  const worker = startWorker({
    changes: { hosts: { take: down, release: down } },
  });
  await waitForState(run, 'delayed');

  expect(worker.probed).toEqual([]);
  expect(worker.log.error).not.toHaveBeenCalled();
});

test('stopping lets a check finish that is nearly done', async () => {
  site.ms = 300;
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const worker = startWorker({ times: { graceMs: 5000 } });
  await vi.waitFor(() => expect(server.paths).toHaveLength(1));

  await worker.stop();

  expect(await stateOf(run)).toBe('completed');
  expect(await rows()).toHaveLength(1);
  expect(worker.log.info).toHaveBeenCalledWith(
    expect.stringContaining('1 saved, 0 already_saved'),
  );
});

test('stopping gives back a slow check, and another worker finishes it', async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const stopping = startWorker({
    changes: { probe: never },
    // Long locks: only giving it back can make it free this quickly.
    times: { lockMs: 60_000, stalledMs: 60_000 },
  });
  await vi.waitFor(() => expect(stopping.probed).toHaveLength(1));

  await stopping.stop();
  expect(await stateOf(run)).toBe('delayed');
  expect(stopping.log.info).toHaveBeenCalledWith(
    expect.stringContaining('1 given_back, 0 failed'),
  );

  startWorker({ times: { lockMs: 60_000, stalledMs: 60_000 } });
  await waitForState(run, 'completed');
  expect(await rows()).toHaveLength(1);
});

/**
 * BullMQ's connection to Redis, which it doesn't export a type for. The tests
 * below hold back its calls, to get an order that rarely happens by itself.
 */
interface Backend {
  moveToActive(...args: unknown[]): Promise<unknown>;
  waitForJob(seconds: number): Promise<unknown>;
  disconnectBlocking(wait?: boolean): Promise<void>;
}
const backendOf = ({ bullWorker }: ReturnType<typeof startWorker>) =>
  (bullWorker as unknown as { backend: Backend }).backend;
/** Until this many workers wait in Redis for a job ("b" is "blocked"). */
const waitForWaiting = (count: number) =>
  vi.waitFor(
    async () => {
      const clients = String(await redis.client('LIST'));
      const waiting = clients
        .split('\n')
        .filter((line) => / flags=\w*b\w* db=15 .* cmd=bzpopmin /.test(line));
      expect(waiting).toHaveLength(count);
    },
    { timeout: 3000, interval: 10 },
  );
const LONG_LOCKS = { lockMs: 60_000, stalledMs: 60_000 };

test('a wait for a job that ends after the give-back takes no job', async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const stopping = startWorker({
    changes: { probe: never },
    times: LONG_LOCKS,
  });
  const backend = backendOf(stopping);
  const waitForJob = backend.waitForJob.bind(backend);
  const givenBack = Promise.withResolvers<void>();
  let heldBack = 0;
  backend.waitForJob = async (seconds) => {
    const marker = await waitForJob(seconds);
    heldBack++;
    await givenBack.promise;
    return marker;
  };
  await vi.waitFor(() => expect(stopping.probed).toHaveLength(1));
  await vi.waitFor(() => expect(heldBack).toBe(1));
  const later = {
    monitorId: run.monitorId,
    scheduledAt: new Date(Date.now() + 60_000),
    recheck: { status: 'suspect' as const, since: new Date() },
  };
  await addRecheck(queue, later);

  const stopped = stopping.stop();
  await waitForState(run, 'delayed');
  // So that the late request is made in a later millisecond than the give-back.
  await sleep(20);
  givenBack.resolve();
  await stopped;

  expect(stopping.log.info).toHaveBeenCalledWith(
    expect.stringContaining('1 given_back, 0 failed'),
  );
  expect(stopping.probed).toEqual([runId(run)]);
  expect(await stateOf(run)).toBe('delayed');

  const other = startWorker({ times: LONG_LOCKS });
  await waitForState(run, 'completed');
  expect(await outcomeOf(run)).toBe('saved');
  expect(other.probed).toEqual([runId(run)]);
  expect(server.paths).toHaveLength(1);
  expect(await rows()).toMatchObject([run]);
  expect(await rows()).toHaveLength(1);
  // A re-check that isn't due yet keeps its time.
  expect(await stateOf(later)).toBe('delayed');
  const recheck = await queue.getJob(runId(later));
  expect(recheck!.data.scheduledAt).toBe(later.scheduledAt.getTime());
  expect(recheck!.timestamp + recheck!.delay).toBeGreaterThanOrEqual(
    later.scheduledAt.getTime(),
  );
});

test('a second worker that is already waiting gets the job without delay', async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const stopping = startWorker({
    changes: { probe: never },
    times: LONG_LOCKS,
  });
  await vi.waitFor(() => expect(stopping.probed).toHaveLength(1));
  await waitForWaiting(1);
  let startedAt = 0;
  const other = startWorker({
    changes: {
      probe: (input) => {
        startedAt = performance.now();
        return localProbe(input);
      },
    },
    times: LONG_LOCKS,
  });
  await waitForWaiting(2);
  // Its wait stays open in Redis during the give-back. It has waited longer
  // than the other worker, so Redis gives the marker to this one.
  const backend = backendOf(stopping);
  const disconnect = backend.disconnectBlocking.bind(backend);
  backend.disconnectBlocking = async (wait) => {
    await waitForWaiting(1);
    await disconnect(wait);
  };
  let givenBackAt = 0;
  const { bullWorker } = stopping;
  bullWorker.on('closing', () => {
    givenBackAt = performance.now() + 100; // graceMs
  });

  await stopping.stop();
  await waitForState(run, 'completed');

  expect(stopping.log.info).toHaveBeenCalledWith(
    expect.stringContaining('1 given_back, 0 failed'),
  );
  // Without a new marker it would sleep for up to 5 s.
  expect(startedAt - givenBackAt).toBeLessThan(1000);
  expect(other.probed).toEqual([runId(run)]);
  expect(server.paths).toHaveLength(1);
  expect(await rows()).toHaveLength(1);
}, 15_000);

test('a check that ends after stop() does not fetch the next job', async () => {
  const [run, next] = [await addMonitor(), await addMonitor()];
  await addJobs(queue, [run]);
  const finish = Promise.withResolvers<void>();
  const stopping = startWorker({
    changes: {
      probe: async (input) => {
        await finish.promise;
        return localProbe(input);
      },
    },
    times: { ...LONG_LOCKS, graceMs: 5000 },
  });
  await vi.waitFor(() => expect(stopping.probed).toHaveLength(1));

  const stopped = stopping.stop();
  await addJobs(queue, [next]);
  finish.resolve();
  await stopped;

  expect(await stateOf(run)).toBe('completed');
  expect(await stateOf(next)).toBe('waiting');
  expect(stopping.probed).toEqual([runId(run)]);
});

test('during a stop it asks Redis for no job and writes one marker', async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const connection = redis.duplicate({ maxRetriesPerRequest: null });
  const stopping = startWorker({
    connection,
    changes: { probe: never },
    times: { ...LONG_LOCKS, graceMs: 1000 },
  });
  await vi.waitFor(() => expect(stopping.probed).toHaveLength(1));
  await waitForWaiting(1);
  const asks = vi.spyOn(backendOf(stopping), 'moveToActive');
  const writes = vi.spyOn(connection, 'zadd');

  const stoppedAt = performance.now();
  const stopped = stopping.stop();
  // A new job ends its wait, if that is still open.
  await addJobs(queue, [await addMonitor()]);
  await stopped;
  connection.disconnect();

  // The check ran for the whole grace time, so a loop had time to show.
  expect(performance.now() - stoppedAt).toBeGreaterThanOrEqual(990);
  expect(asks).not.toHaveBeenCalled();
  expect(writes.mock.calls).toEqual([['bull:checks:marker', 0, '0']]);
});

test('a re-check is done on time if a stopping worker took its marker', async () => {
  const stopping = startWorker({ times: LONG_LOCKS });
  await waitForWaiting(1);
  let startedAt = 0;
  const other = startWorker({
    changes: {
      read: () => {
        startedAt = Date.now();
        return Promise.resolve({ state: 'state_changed' });
      },
    },
    times: LONG_LOCKS,
  });
  await waitForWaiting(2);
  const { monitorId } = await addMonitor();
  const recheck = {
    monitorId,
    scheduledAt: new Date(Date.now() + 1000),
    recheck: { status: 'suspect' as const, since: new Date() },
  };
  await addRecheck(queue, recheck);
  // The first worker has waited longer, so it takes the marker.
  await vi.waitFor(async () =>
    expect(await redis.exists('bull:checks:marker')).toBe(0),
  );

  await stopping.stop();
  await waitForState(recheck, 'completed');

  const lateMs = startedAt - recheck.scheduledAt.getTime();
  expect(lateMs).toBeGreaterThanOrEqual(-1);
  // Without a new marker, the other worker would sleep for up to 5 s.
  expect(lateMs).toBeLessThan(1000);
  expect(other.log.error).not.toHaveBeenCalled();
}, 15_000);

test.each(['is cut off', 'never answers'])(
  'a stop ends in time if Redis %s when another worker should be woken',
  async (problem) => {
    const proxy = await createProxy(
      new URL(checkTestRedisUrl(process.env.TEST_REDIS_URL)),
    );
    await proxy.up();
    const connection = redis.duplicate({
      port: Number(new URL(proxy.url).port),
      host: '127.0.0.1',
      maxRetriesPerRequest: null,
    });
    connection.on('error', () => {});
    const stopping = startWorker({ connection, times: LONG_LOCKS });
    await waitForWaiting(1);
    const zadd = connection.zadd.bind(connection) as () => Promise<never>;
    const write = vi.spyOn(connection, 'zadd').mockImplementation(async () => {
      if (problem === 'never answers') return await never();
      await proxy.down();
      return await zadd();
    });

    const stoppedAt = performance.now();
    await stopping.stop();
    const ms = performance.now() - stoppedAt;
    // Ends a write that is still held back. Vitest fails if nobody handles it.
    connection.disconnect();
    await proxy.down();
    await sleep(50);

    expect(write).toHaveBeenCalledTimes(1);
    expect(ms).toBeLessThan(2000);
    expect(stopping.log.error).not.toHaveBeenCalled();
  },
);

test('stopping while Redis is down still saves a check that ends in time', async () => {
  site.ms = 500;
  const proxy = await createProxy(
    new URL(checkTestRedisUrl(process.env.TEST_REDIS_URL)),
  );
  await proxy.up();
  const connection = redis.duplicate({
    port: Number(new URL(proxy.url).port),
    host: '127.0.0.1',
    maxRetriesPerRequest: null,
  });
  connection.on('error', () => {});
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const worker = startWorker({ connection, times: { graceMs: 3000 } });
  await vi.waitFor(() => expect(server.paths).toHaveLength(1));
  await proxy.down();
  await vi.waitFor(() => expect(connection.status).not.toBe('ready'));

  await worker.stop();
  connection.disconnect();

  expect(await rows()).toHaveLength(1);
  // With Redis back, another worker finds the job and finishes it.
  const other = startWorker();
  await waitForState(run, 'completed');
  expect(await outcomeOf(run)).toBe('already_saved');
  expect(other.probed).toEqual([]);
});

/** Adds a normal run of the monitor, some seconds after `run`, and does it. */
async function checkLater(run: Run, seconds: number): Promise<Run> {
  const later = {
    ...run,
    scheduledAt: new Date(run.scheduledAt.getTime() + seconds * 1000),
  };
  runs.add(runId(later));
  expect(await addJobs(queue, [later])).toBe(1);
  await waitForState(later, 'completed');
  return later;
}
const rechecks = () => queue.getDelayed();
const theState = () => db.monitorState.findFirstOrThrow();

test('an outage is confirmed by a re-check after 5 s', async () => {
  site.status = 500;
  const run = await addMonitor();
  await addJobs(queue, [run]);
  startWorker();
  await waitForState(run, 'completed');
  expect(await db.incident.count()).toBe(0);
  const [first] = await rows();

  await vi.waitFor(async () => expect(await db.incident.count()).toBe(1), {
    timeout: 10_000,
    interval: 50,
  });

  expect(await db.incident.findMany()).toMatchObject([
    { openedAt: first!.startedAt },
  ]);
  const [normal, again] = await db.checkResult.findMany({
    orderBy: { scheduledAt: 'asc' },
  });
  expect(normal).toMatchObject({ ...run, isRecheck: false });
  expect(again).toMatchObject({ ok: false, isRecheck: true });
  const endedAt = first!.startedAt.getTime() + first!.totalMs;
  const waited = again!.scheduledAt.getTime() - endedAt;
  expect(waited).toBeGreaterThanOrEqual(5000);
  expect(waited).toBeLessThanOrEqual(5001);
  // It confirmed the outage, so there is nothing more to re-check.
  expect(await rechecks()).toEqual([]);
}, 20_000);

test('killed before queuing the re-check: another worker queues it once', async () => {
  site.status = 500;
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const dying = startWorker({ changes: { queueRecheck: never } });
  await vi.waitFor(async () => {
    expect(await db.monitorState.count()).toBe(1);
  });
  await dying.kill();
  expect(await rechecks()).toEqual([]);

  startWorker();
  await waitForState(run, 'completed');

  expect(await outcomeOf(run)).toBe('already_saved');
  const [row] = await rows();
  const jobs = await rechecks();
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.data.recheck).toEqual({
    status: 'suspect',
    since: row!.startedAt.getTime(),
  });
});

test('if the re-check can not be queued, the next normal check takes over', async () => {
  site.status = 500;
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const worker = startWorker({
    changes: { queueRecheck: () => Promise.reject(new Error('Redis is down')) },
  });
  await waitForState(run, 'completed');
  expect(await outcomeOf(run)).toBe('saved');
  expect(worker.log.error).toHaveBeenCalledWith(
    `Re-check of monitor ${run.monitorId} not queued: Redis is down`,
  );
  expect(await rechecks()).toEqual([]);

  await checkLater(run, 30);

  expect(await db.incident.count()).toBe(1);
});

test('a re-check is skipped if a normal check has confirmed the outage', async () => {
  site.status = 500;
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const worker = startWorker();
  await waitForState(run, 'completed');
  await checkLater(run, 1);
  expect(await db.incident.count()).toBe(1);

  const [job] = await rechecks();
  await job!.promote();

  await vi.waitFor(async () => expect(await job!.getState()).toBe('completed'));
  expect((await queue.getJob(job!.id!))?.returnvalue).toBe('state_changed');
  expect(worker.probed).toHaveLength(2);
  expect(await rows()).toHaveLength(2);
});

test('a flapping site: only the re-check of its last recovery is done', async () => {
  const run = await addMonitor();
  const { monitorId } = run;
  const openedAt = new Date(Date.now() - 60_000);
  await db.incident.create({
    data: { monitorId, openedAt, cause: 'http_status' },
  });
  await db.monitorState.create({
    data: {
      monitorId,
      status: 'down',
      flapping: true,
      lastScheduledAt: openedAt,
    },
  });
  const worker = startWorker();

  // Up, down, up, down, up: three recoveries, each with its own re-check.
  await addJobs(queue, [run]);
  await waitForState(run, 'completed');
  for (const [seconds, status] of [
    [1, 500],
    [2, 200],
    [3, 500],
    [4, 200],
  ] as const) {
    site.status = status;
    await checkLater(run, seconds);
  }
  const jobs = (await rechecks()).sort(
    (a, b) => a.data.scheduledAt - b.data.scheduledAt,
  );
  expect(jobs).toHaveLength(3);
  // All have the same status, so only `since` tells them apart.
  expect(jobs.map(({ data }) => data.recheck?.status)).toEqual([
    ...['recovering', 'recovering', 'recovering'],
  ]);
  const last = jobs[2]!;
  const { since } = await theState();
  expect(last.data.recheck?.since).toBe(since!.getTime());
  const waitMs = last.data.scheduledAt - since!.getTime();
  expect(waitMs).toBeGreaterThanOrEqual(600_000);
  expect(waitMs).toBeLessThanOrEqual(600_001);

  // Don't wait the 10 minutes.
  for (const job of jobs) await job.promote();
  await vi.waitFor(async () => {
    for (const job of jobs) expect(await job.getState()).toBe('completed');
  });

  const outcomes = await Promise.all(
    jobs.map(
      async ({ id }) => (await queue.getJob(id!))?.returnvalue as unknown,
    ),
  );
  expect(outcomes).toEqual(['state_changed', 'state_changed', 'saved']);
  expect(worker.probed).toHaveLength(6);
  expect(await db.checkResult.count({ where: { isRecheck: true } })).toBe(1);
  // Less than 10 minutes have really passed, so it isn't back up yet.
  expect(await theState()).toMatchObject({ status: 'recovering', since });
}, 20_000);

test('no re-check of a monitor that was paused meanwhile', async () => {
  site.status = 500;
  const run = await addMonitor();
  await addJobs(queue, [run]);
  startWorker();
  await waitForState(run, 'completed');
  await db.monitor.updateMany({ data: { isActive: false } });

  const [job] = await rechecks();
  await job!.promote();

  await vi.waitFor(async () => expect(await job!.getState()).toBe('completed'));
  expect((await queue.getJob(job!.id!))?.returnvalue).toBe('paused');
  expect(await rows()).toHaveLength(1);
});

test('our network fails and comes back, and one site is really down', async () => {
  // Everything is reached through ports that can be cut off.
  const target = new URL(`http://127.0.0.1:${server.port}/`);
  const outside = await createProxy(target);
  const healthySite = await createProxy(target);
  const brokenSite = await createProxy(target);
  cleanUps.push(() => outside.down());
  cleanUps.push(() => healthySite.down());
  const healthy = await addMonitor();
  const broken = await addMonitor();
  for (const [run, site] of [
    [healthy, healthySite],
    [broken, brokenSite],
  ] as const) {
    await db.monitor.update({
      where: { id: run.monitorId },
      data: { target: site.url },
    });
  }
  const log = { info: vi.fn(), error: vi.fn() };
  const worker = startWorker({
    changes: {
      isOnline: createOnlineTest({
        urls: [outside.url],
        probe: localProbe,
        log,
      }),
    },
  });

  // Our network is down, so both sites fail, twice each.
  await addJobs(queue, [healthy, broken]);
  await vi.waitFor(() => expect(worker.probed).toHaveLength(4), {
    timeout: 10_000,
  });
  await waitForState(healthy, 'delayed');
  await waitForState(broken, 'delayed');
  expect(await rows()).toEqual([]);
  expect(await db.monitorState.count()).toBe(0);
  expect(await db.incident.count()).toBe(0);
  expect(log.error).toHaveBeenCalledTimes(1);

  // The network is back, but one site is still down.
  const backAt = new Date();
  await outside.up();
  await healthySite.up();
  await vi.waitFor(async () => expect(await db.incident.count()).toBe(1), {
    timeout: 20_000,
    interval: 50,
  });
  await waitForState(healthy, 'completed');

  const [incident] = await db.incident.findMany();
  expect(incident).toMatchObject({
    monitorId: broken.monitorId,
    cause: 'connection_refused',
    closedAt: null,
  });
  // Nothing from the time offline counts, so it opens after that.
  expect(incident!.openedAt.getTime()).toBeGreaterThanOrEqual(backAt.getTime());
  expect(
    await db.monitorState.findMany({ orderBy: { monitorId: 'asc' } }),
  ).toMatchObject([
    { monitorId: healthy.monitorId, status: 'up' },
    { monitorId: broken.monitorId, status: 'down' },
  ]);
  expect(log.info.mock.calls).toEqual([['Vitals is online again.']]);
}, 40_000);

test.each([
  ['still paused', false, 'paused'],
  ['resumed', true, 'state_changed'],
])(
  'a re-check queued before a pause is not done once the monitor is %s',
  async (_name, resumed, outcome) => {
    site.status = 500;
    const run = await addMonitor();
    await addJobs(queue, [run]);
    const worker = startWorker();
    await waitForState(run, 'completed');
    const [job] = await rechecks();

    await db.monitor.updateMany({ data: { isActive: false } });
    await forgetPaused(db);
    if (resumed) await db.monitor.updateMany({ data: { isActive: true } });
    await job!.promote();

    await vi.waitFor(async () =>
      expect(await job!.getState()).toBe('completed'),
    );
    expect((await queue.getJob(job!.id!))?.returnvalue).toBe(outcome);
    expect(worker.probed).toEqual([runId(run)]);
    expect(await db.monitorState.count()).toBe(0);
  },
);

test.each(['paused', 'deleted'])(
  'a monitor %s during an outage, while its check is running',
  async (change) => {
    Object.assign(site, { status: 500, ms: 500 });
    const run = await addMonitor();
    const { monitorId } = run;
    const openedAt = new Date(Date.now() - 60_000);
    await db.incident.create({
      data: { monitorId, openedAt, cause: 'http_status' },
    });
    await db.monitorState.create({
      data: { monitorId, status: 'down', lastScheduledAt: openedAt },
    });
    await addJobs(queue, [run]);
    const worker = startWorker();
    await vi.waitFor(() => expect(server.paths).toHaveLength(1));

    if (change === 'deleted') await db.monitor.deleteMany();
    else await db.monitor.updateMany({ data: { isActive: false } });
    await forgetPaused(db);
    await waitForState(run, 'completed');

    expect(await db.monitorState.count()).toBe(0);
    expect(await rechecks()).toEqual([]);
    expect(worker.log.error).not.toHaveBeenCalled();
    if (change === 'deleted') {
      expect(await outcomeOf(run)).toBe('deleted');
      expect(await db.incident.count()).toBe(0);
    } else {
      expect(await outcomeOf(run)).toBe('saved');
      expect(await db.incident.findMany()).toMatchObject([
        { closeReason: 'paused' },
      ]);
    }
  },
);

/** Another site. The API refuses a private target, so it needs a name. */
const otherSite = () => `http://other.test:${server.port}/`;
/** Leads that name to the server of these tests. */
const probeOther: CheckParts['probe'] = (input) =>
  localProbe({
    ...input,
    target: input.target.replace('//other.test:', '//127.0.0.1:'),
  });

/** Holds up one part of the check until open() is called. */
function gate() {
  const reached = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    open: () => opened.resolve(),
    async wait() {
      reached.resolve();
      await opened.promise;
    },
  };
}

test.each([
  'between reading the target and the probe',
  'during the probe',
  'between the probe and saving',
  'between saving and publishing',
  'between publishing and updating the state',
])(
  'a target that is edited %s: the old result does not count',
  async (when) => {
    site.status = 500;
    const run = await addMonitor();
    const { monitorId } = run;
    await addJobs(queue, [run]);
    const held = gate();
    const real = createCheckParts({
      db,
      redis,
      queue,
      probe: probeOther,
      isOnline: () => Promise.resolve(true),
      alertsOn: false,
      log: console,
    });
    const changes: Partial<CheckParts> = {
      'between reading the target and the probe': {
        read: async (r: Run) => {
          const state = await real.read(r);
          await held.wait();
          return state;
        },
      },
      'during the probe': {
        probe: async (input: Parameters<CheckParts['probe']>[0]) => {
          const result = await real.probe(input);
          await held.wait();
          return result;
        },
      },
      'between the probe and saving': {
        save: async (...args: Parameters<CheckParts['save']>) => {
          await held.wait();
          return real.save(...args);
        },
      },
      'between saving and publishing': {
        publish: async (...args: Parameters<CheckParts['publish']>) => {
          await held.wait();
          return real.publish(...args);
        },
      },
      'between publishing and updating the state': {
        apply: async (r: Run) => {
          await held.wait();
          return real.apply(r);
        },
      },
    }[when]!;
    const worker = startWorker({ changes });
    await held.reached;

    await editTarget(db, monitorId, otherSite());
    held.open();
    await waitForState(run, 'completed');

    expect(await outcomeOf(run)).toBe('saved');
    expect(await rows()).toMatchObject([{ ok: false, targetVersion: 1 }]);
    expect(await db.monitorState.count()).toBe(0);
    expect(await rechecks()).toEqual([]);

    // The next check is of the new target, and starts from nothing.
    await checkLater(run, 1);
    expect(await db.checkResult.count({ where: { targetVersion: 2 } })).toBe(1);
    expect(await theState()).toMatchObject({ status: 'suspect' });
    expect(await db.incident.count()).toBe(0);
    expect(worker.log.error).not.toHaveBeenCalled();
  },
);

test('a re-check queued before an edit is not done', async () => {
  site.status = 500;
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const worker = startWorker();
  await waitForState(run, 'completed');
  const [job] = await rechecks();

  await editTarget(db, run.monitorId, otherSite());
  await job!.promote();

  await vi.waitFor(async () => expect(await job!.getState()).toBe('completed'));
  expect((await queue.getJob(job!.id!))?.returnvalue).toBe('state_changed');
  expect(worker.probed).toHaveLength(1);
});

test('a target that is edited before it is read: the new one is checked', async () => {
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const held = gate();
  startWorker({
    changes: {
      read: async (r: Run) => {
        await held.wait();
        return readCheck(db, r);
      },
    },
  });
  await held.reached;

  await editTarget(db, run.monitorId, otherSite());
  held.open();
  await waitForState(run, 'completed');

  expect(await rows()).toMatchObject([{ ok: true, targetVersion: 2 }]);
  expect(await theState()).toMatchObject({ status: 'up', wasUp: true });
});

test('a target that is edited just before its re-check is queued: that one is skipped', async () => {
  site.status = 500;
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const held = gate();
  const worker = startWorker({
    changes: {
      queueRecheck: async (r) => {
        await held.wait();
        await addRecheck(queue, r);
      },
    },
  });
  await held.reached;

  await editTarget(db, run.monitorId, otherSite());
  held.open();
  await waitForState(run, 'completed');
  const [job] = await rechecks();
  await job!.promote();

  await vi.waitFor(async () => expect(await job!.getState()).toBe('completed'));
  expect((await queue.getJob(job!.id!))?.returnvalue).toBe('state_changed');
  expect(worker.probed).toHaveLength(1);
  expect(await db.monitorState.count()).toBe(0);
});

test.each([
  ['before', 'edited'],
  ['after', 'paused'],
])(
  'a target edited during a pause, %s the worker sees the pause',
  async (when, closeReason) => {
    site.status = 500;
    const run = await addMonitor();
    const { monitorId } = run;
    await addJobs(queue, [run]);
    startWorker();
    await waitForState(run, 'completed');
    await checkLater(run, 1);
    expect(await db.incident.count({ where: { closedAt: null } })).toBe(1);

    const setActive = (isActive: boolean) =>
      db.monitor.update({ where: { id: monitorId }, data: { isActive } });
    await setActive(false);
    if (when === 'after') await forgetPaused(db);
    await editTarget(db, monitorId, otherSite());
    await forgetPaused(db);

    // It stays paused, and its incident ended only once.
    expect(await outcomeOf(await checkLater(run, 2))).toBe('paused');
    expect(await db.incident.findMany()).toMatchObject([{ closeReason }]);
    expect(await db.monitorState.count()).toBe(0);

    // Once resumed, the new target starts from nothing.
    await setActive(true);
    await checkLater(run, 3);
    expect(await theState()).toMatchObject({ status: 'suspect' });
    expect(await db.incident.count()).toBe(1);
  },
);

test('a pause, an edit and a resume during one check: its result does not count', async () => {
  site.status = 500;
  const run = await addMonitor();
  await addJobs(queue, [run]);
  const held = gate();
  startWorker({
    changes: {
      save: async (...args) => {
        await held.wait();
        return saveResult(db, ...args);
      },
    },
  });
  await held.reached;

  await db.monitor.updateMany({ data: { isActive: false } });
  await editTarget(db, run.monitorId, otherSite());
  await db.monitor.updateMany({ data: { isActive: true } });
  held.open();
  await waitForState(run, 'completed');

  expect(await rows()).toMatchObject([{ targetVersion: 1 }]);
  expect(await db.monitorState.count()).toBe(0);
});
