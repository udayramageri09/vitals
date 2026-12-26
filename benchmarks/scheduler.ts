// Measures the scheduler with 10,000 monitors at 60 seconds. It starts the
// real worker process, and a dummy worker that finishes every job at once.
//   npm run bench:drift            3 runs, saves the results
//   npm run bench:redis-emptied    empties Redis once and checks that every
//                                  monitor comes back, saves the result
//   ... -- --smoke                 a short run with few monitors, to test the
//                                  script; the numbers mean nothing
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createDb } from '@vitals/db';
import { QueueEvents, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { CHECK_QUEUE } from '../apps/worker/src/queue.ts';
import { emptyRedis } from '../apps/worker/test/redis.ts';
import {
  dropDatabase,
  recreateDatabase,
} from '../packages/db/test/global-setup.ts';
import { runPrisma } from '../packages/db/test/prisma.ts';
import {
  BENCH_REDIS_DATABASE,
  checkBenchRedisUrl,
  checkBenchUrl,
} from './bench-url.ts';
import { medianOfAll, percentile, readMachine } from './report.ts';
import { countRuns, expectedRuns, parseRunId } from './runs.ts';

const { values: flags } = parseArgs({
  options: {
    'empty-redis': { type: 'boolean' },
    smoke: { type: 'boolean' },
  },
});
const target = checkBenchUrl(process.env.BENCH_DATABASE_URL);
const redisUrl = checkBenchRedisUrl(process.env.BENCH_REDIS_URL);

const size = flags.smoke
  ? { runs: 1, monitors: 600, everySeconds: 30, warmUpMinutes: 1, minutes: 1 }
  : {
      runs: 3,
      monitors: 10_000,
      everySeconds: 60,
      warmUpMinutes: 1,
      minutes: 5,
    };
const TARGET_P99_MS = 1000;

const redis = new Redis(redisUrl);

/** Everything the benchmark sees while the worker process runs. */
interface Observed {
  /** Run ID to when BullMQ stored its job, by the clock of Redis. */
  queuedAt: Map<string, number>;
  busy: Set<string>;
  /** Runs that were stored more than once. */
  duplicates: number;
  finished: Set<string>;
  errors: string[];
}

async function main() {
  try {
    if (flags['empty-redis']) await measureEmptiedRedis();
    else await measureDrift();
  } finally {
    await emptyRedis(redis, BENCH_REDIS_DATABASE);
    await redis.quit();
    await dropDatabase(target);
  }
}

async function measureDrift() {
  const runs: Awaited<ReturnType<typeof driftRun>>[] = [];
  for (let index = 0; index < size.runs; index++) {
    console.log(`Run ${index + 1} of ${size.runs}`);
    const run = await withWorker(driftRun);
    console.log(JSON.stringify(run));
    runs.push(run);
  }
  const median = medianOfAll(runs.map((run) => run.scheduledToQueuedMs));
  const allQueued = runs.every(({ runs: r }) => r.queued === r.expected);
  await save('scheduler-drift.json', {
    notes: [
      'scheduledToQueuedMs is from scheduled_at to when Redis stored the BullMQ job, by the clock of Redis. It is not the start of a check: no check runs here.',
      'A dummy worker finishes every job at once.',
      'Each expected run is in one group: queued, busy, late or missing. The number of late runs comes from the summaries of the worker.',
    ],
    target: `p99 under ${TARGET_P99_MS} ms, with every expected run queued`,
    targetMet:
      allQueued && runs.every((r) => r.scheduledToQueuedMs.p99 < TARGET_P99_MS),
    median: { scheduledToQueuedMs: median },
    runs,
  });
  console.table(
    [...runs, { scheduledToQueuedMs: median, runs: {} }].map((run, i) => ({
      run: i < runs.length ? i + 1 : 'median',
      ...run.scheduledToQueuedMs,
      ...run.runs,
    })),
  );
  if (!allQueued) console.log('WARNING: some expected runs were not queued.');
}

async function driftRun(seen: Observed, worker: WorkerProcess) {
  // The worker logs a summary each minute. Measuring from one summary to
  // another makes its count of late runs cover the same minutes.
  for (let i = 0; i < size.warmUpMinutes; i++) await worker.nextSummary();
  const from = Math.ceil(Date.now() / 1000) * 1000;
  const to = from + size.minutes * 60_000;
  let late = 0;
  for (let minute = 1; minute <= size.minutes; minute++) {
    late += (await worker.nextSummary()).late;
    console.log(`  measured ${minute} of ${size.minutes} minutes`);
  }
  // A run may be queued up to 5 s late, so wait for the last ones.
  await sleep(7000);

  const expected = expectedRuns(size.monitors, size.everySeconds, from, to);
  const delays: number[] = [];
  let finishedButNotSeen = 0;
  for (const run of expected) {
    const queuedAt = seen.queuedAt.get(run);
    if (queuedAt !== undefined) delays.push(queuedAt - parseRunId(run).at);
    else if (seen.finished.has(run)) finishedButNotSeen++;
  }
  if (finishedButNotSeen > 0) {
    // The event stream keeps only the last events, so this must not happen.
    throw new Error(`Missed the time of ${finishedButNotSeen} queued runs.`);
  }
  return {
    scheduledToQueuedMs: {
      p50: percentile(delays, 50),
      p99: percentile(delays, 99),
      max: percentile(delays, 100),
    },
    runs: countRuns(expected, new Set(seen.queuedAt.keys()), seen.busy, late),
    duplicates: seen.duplicates,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    workerErrors: seen.errors,
  };
}

async function measureEmptiedRedis() {
  const result = await withWorker(async (seen) => {
    const monitorsSeen = (since: number) => {
      const ids = new Set<number>();
      for (const [run, at] of seen.queuedAt) {
        if (at >= since) ids.add(parseRunId(run).monitorId);
      }
      return ids.size;
    };
    const waitForAll = async (since: number) => {
      const deadline = Date.now() + 2 * size.everySeconds * 1000;
      while (monitorsSeen(since) < size.monitors && Date.now() < deadline) {
        await sleep(200);
      }
      return monitorsSeen(since);
    };
    const queuedBefore = await waitForAll(0);
    if (queuedBefore < size.monitors) {
      throw new Error(`Only ${queuedBefore} monitors ran before the test.`);
    }

    console.log('Every monitor has run. Emptying Redis.');
    await emptyRedis(redis, BENCH_REDIS_DATABASE);
    const emptiedAt = await redisTime();
    const start = performance.now();
    const keysLeft = await redis.dbsize();
    while ((await redis.zcard('vitals:scheduler:due')) < size.monitors) {
      if (performance.now() - start > 60_000) break;
      await sleep(20);
    }
    const rebuildMs = Math.round(performance.now() - start);
    const back = await waitForAll(emptiedAt);
    const allBackMs = Math.round(performance.now() - start);

    const perSecond = new Map<number, number>();
    for (const [run, at] of seen.queuedAt) {
      if (at < emptiedAt) continue;
      const second = parseRunId(run).at;
      perSecond.set(second, (perSecond.get(second) ?? 0) + 1);
    }
    return {
      keysRightAfterEmptying: keysLeft,
      monitorsBefore: queuedBefore,
      monitorsBack: back,
      monitorsLost: size.monitors - back,
      rebuildMs,
      allQueuedAgainMs: allBackMs,
      mostRunsInOneSecond: Math.max(0, ...perSecond.values()),
      workerErrors: seen.errors,
    };
  });
  await save('scheduler-redis-emptied.json', {
    notes: [
      'Redis is emptied with FLUSHDB while the worker runs. The container is not restarted.',
      'rebuildMs is until the schedule holds every monitor again. allQueuedAgainMs is until each of them has had a new job, which is spread over one interval on purpose.',
    ],
    ...result,
  });
  console.log(
    result.monitorsLost === 0
      ? `All ${size.monitors} monitors came back.`
      : `WARNING: ${result.monitorsLost} monitors did not come back.`,
  );
}

/** The clock of Redis, which also stamps the events. */
async function redisTime(): Promise<number> {
  const [seconds, micros] = await redis.time();
  return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
}

interface WorkerProcess {
  /** Waits for the next summary line that the worker logs. */
  nextSummary(): Promise<{ late: number }>;
}

/** Sets up fresh databases and runs the real worker and the dummy one. */
async function withWorker<T>(
  measure: (seen: Observed, worker: WorkerProcess) => Promise<T>,
): Promise<T> {
  await emptyRedis(redis, BENCH_REDIS_DATABASE);
  await recreateDatabase(target);
  await runPrisma(['migrate', 'deploy'], target);
  await addMonitors();

  const seen: Observed = {
    queuedAt: new Map(),
    busy: new Set(),
    duplicates: 0,
    finished: new Set(),
    errors: [],
  };
  const options = { maxRetriesPerRequest: null };
  const eventsRedis = redis.duplicate(options);
  const dummyRedis = redis.duplicate(options);
  const events = new QueueEvents(CHECK_QUEUE, { connection: eventsRedis });
  // The ID of an event starts with the time at which Redis stored it.
  events.on('added', ({ jobId }, id) => {
    if (seen.queuedAt.has(jobId)) seen.duplicates++;
    else seen.queuedAt.set(jobId, Number(id.split('-')[0]));
  });
  events.on('deduplicated', ({ deduplicatedJobId }) => {
    seen.busy.add(deduplicatedJobId);
  });
  events.on('error', (error) => seen.errors.push(`events: ${error.message}`));
  await events.waitUntilReady();

  const dummy = new Worker(CHECK_QUEUE, () => Promise.resolve(), {
    connection: dummyRedis,
    concurrency: 50,
  });
  dummy.on('completed', (job) => seen.finished.add(job.id!));
  dummy.on('error', (error) => seen.errors.push(`dummy: ${error.message}`));
  await dummy.waitUntilReady();

  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../apps/worker/src/index.ts', import.meta.url))],
    {
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: target.url,
        REDIS_URL: redisUrl,
        // Only schedule. The dummy worker takes the jobs.
        CHECK_CONCURRENCY: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const exited = once(child, 'exit');
  let stopping = false;
  const died = exited.then(([code]) => {
    if (!stopping) throw new Error(`The worker process exited: ${code}`);
    return new Promise<never>(() => {});
  });
  died.catch(() => {}); // It is also handled in the races below.

  let summaryArrived = Promise.withResolvers<{ late: number }>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const late = /^Last minute: .* (\d+) late$/.exec(line)?.[1];
    if (late === undefined) return;
    console.log(`  worker: ${line}`);
    const arrived = summaryArrived;
    summaryArrived = Promise.withResolvers();
    arrived.resolve({ late: Number(late) });
  });
  createInterface({ input: child.stderr }).on('line', (line) => {
    console.log(`  worker error: ${line}`);
    seen.errors.push(`worker: ${line}`);
  });

  try {
    return await Promise.race([
      died,
      measure(seen, {
        nextSummary: () => Promise.race([died, summaryArrived.promise]),
      }),
    ]);
  } finally {
    stopping = true;
    child.kill('SIGTERM');
    await exited;
    await dummy.close();
    await events.close();
    dummyRedis.disconnect();
    eventsRedis.disconnect();
  }
}

/**
 * Gives the monitors the IDs from 1 up, because the database is new. They must
 * never point at a real site: 10,000 monitors would flood it.
 */
async function addMonitors() {
  const db = createDb(target.url, { maxConnections: 1 });
  try {
    await db.$executeRaw`
      INSERT INTO users (github_id, login) VALUES (1, 'bench')`;
    await db.$executeRaw`
      INSERT INTO monitors (user_id, name, type, target, interval_seconds)
      SELECT 1, 'Monitor ' || n, 'http', 'http://127.0.0.1:1/' || n,
        ${size.everySeconds}::int
      FROM generate_series(1, ${size.monitors}::int) AS n`;
  } finally {
    await db.$disconnect();
  }
}

async function save(name: string, result: object) {
  const folder = flags.smoke
    ? mkdtempSync(path.join(os.tmpdir(), 'vitals-bench-'))
    : path.join(import.meta.dirname, 'results');
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, name);
  const report = {
    addByHand: { power: 'plugged in or battery?', otherLoad: 'other apps?' },
    conditions: { ...readMachine(), redis: await readRedis() },
    size,
    ...result,
  };
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Saved ${file}`);
}

async function readRedis() {
  const info = await redis.info('server');
  const [, saveRule] = await redis.config('GET', 'save');
  const [, appendOnly] = await redis.config('GET', 'appendonly');
  return {
    version: /redis_version:(\S+)/.exec(info)?.[1],
    save: saveRule,
    appendonly: appendOnly,
  };
}

await main();
