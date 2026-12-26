import { setTimeout as sleep } from 'node:timers/promises';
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
import { RESULTS_CHANNEL } from './publish.ts';
import { addJobs, createCheckQueue } from './queue.ts';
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
  const parts = {
    ...createCheckParts(db, redis, log, (run) => probed.push(runId(run))),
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
      const result = await createCheckParts(db, redis, console).probe(input);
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
    const result = await createCheckParts(db, redis, console).probe(input);
    now--;
    return result;
  };
  site.ms = 200;

  startWorker({ changes: { probe: counted } });
  startWorker({ changes: { probe: counted } });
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

  expect(worker.log.error).toHaveBeenCalledWith(
    `Check ${runId(run)} failed: not finished after 0.3 s`,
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
