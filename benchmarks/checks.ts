// Runs 4 real workers against fake local sites and counts what they do.
//   npm run bench:checks                  1 hour: is any run checked twice?
//   npm run bench:checks -- --minutes 10  a shorter trial, not saved in results
//   npm run bench:kill                    kills a worker 3 times during checks:
//                                         is any run lost?
//   ... -- --smoke                        about a minute, to test the script;
//                                         the numbers mean nothing
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createDb, type Db } from '@vitals/db';
import { QueueEvents } from 'bullmq';
import { Redis } from 'ioredis';
import { CHECK_QUEUE } from '../apps/worker/src/queue.ts';
import { emptyRedis } from '../apps/worker/test/redis.ts';
import { workerEnv } from '../apps/worker/test/worker-env.ts';
import {
  dropDatabase,
  recreateDatabase,
} from '../packages/db/test/global-setup.ts';
import { runPrisma } from '../packages/db/test/prisma.ts';
import { startHttpServer } from '../packages/probe/test/http-server.ts';
import {
  BENCH_REDIS_DATABASE,
  checkBenchRedisUrl,
  checkBenchUrl,
} from './bench-url.ts';
import {
  hostFor,
  REPLIES,
  startFakeTarget,
  type FakeTarget,
} from './fake-target.ts';
import { percentile } from './report.ts';
import {
  countByMonitor,
  differentMonitors,
  expectedRuns,
  findRepeats,
  parseStart,
  sortRuns,
  unsavedWarning,
} from './runs.ts';
import { save } from './save.ts';

const FULL_MINUTES = 60;
const { values: flags } = parseArgs({
  options: {
    kill: { type: 'boolean' },
    minutes: { type: 'string' },
    smoke: { type: 'boolean' },
  },
});
const minutes = flags.smoke ? 0.5 : Number(flags.minutes ?? FULL_MINUTES);
if (!(minutes > 0)) throw new Error('--minutes must be a number above 0.');
if (flags.minutes && (flags.kill || flags.smoke)) {
  throw new Error('--minutes only works without --kill and --smoke.');
}

const target = checkBenchUrl(process.env.BENCH_DATABASE_URL);
const redisUrl = checkBenchRedisUrl(process.env.BENCH_REDIS_URL);
const size = {
  workers: 4,
  ...(flags.smoke
    ? { monitors: 600, everySeconds: 30, warmUpSeconds: 5 }
    : { monitors: 10_000, everySeconds: 60, warmUpSeconds: 65 }),
};
/** A killed worker's checks must be done after this long, or they are lost. */
const RECOVERY_LIMIT_MS = 120_000;

const redis = new Redis(redisUrl);
const db = createDb(target.url, { maxConnections: 2 });

/** What all workers did, from their logs and the events of BullMQ. */
const seen = {
  /** Every normal probe that started, in all workers. */
  starts: [] as string[],
  /** Every re-check that started. The scheduler doesn't plan these. */
  recheckStarts: [] as string[],
  busy: new Set<string>(),
  tooOld: new Set<string>(),
  late: 0,
  /** Outcomes added up over all summaries, such as host_full. */
  outcomes: {} as Record<string, number>,
  errors: [] as string[],
};

async function main() {
  const sites = await startFakeTarget();
  online = await startHttpServer((_request, response) => response.end());
  const eventsRedis = redis.duplicate({ maxRetriesPerRequest: null });
  const events = new QueueEvents(CHECK_QUEUE, { connection: eventsRedis });
  events.on('deduplicated', ({ deduplicatedJobId }) => {
    seen.busy.add(deduplicatedJobId);
  });
  events.on('completed', ({ jobId, returnvalue }) => {
    if ((returnvalue as unknown) === 'too_old') seen.tooOld.add(jobId);
  });
  events.on('error', (error) => seen.errors.push(`events: ${error.message}`));
  try {
    await emptyRedis(redis, BENCH_REDIS_DATABASE);
    await recreateDatabase(target);
    await runPrisma(['migrate', 'deploy'], target);
    await addMonitors(db, sites);
    await events.waitUntilReady();
    await measure(sites);
  } finally {
    await Promise.all(workers.map((worker) => worker.kill()));
    await events.close();
    eventsRedis.disconnect();
    sites.close();
    online.close();
    await db.$disconnect();
    await emptyRedis(redis, BENCH_REDIS_DATABASE);
    await redis.quit();
    await dropDatabase(target);
  }
}

async function measure(sites: FakeTarget) {
  for (let i = 0; i < size.workers; i++) workers.push(startWorker());
  console.log(`${size.workers} workers started, warming up`);
  await sleep(size.warmUpSeconds * 1000);

  const from = Math.ceil(Date.now() / 1000) * 1000;
  const kills = flags.kill
    ? await killWorkers()
    : await waitUntil(from + minutes * 60_000);
  const to = Math.floor(Date.now() / 1000) * 1000;
  const expected = expectedRuns(size.monitors, size.everySeconds, from, to);
  // Stopping lets checks finish, but queued jobs would stay behind.
  await waitForQueue();
  const codes = await Promise.all(workers.map((worker) => worker.stop()));

  const rows = await savedRuns(false);
  const recheckRows = await savedRuns(true);
  const groups = { saved: new Set(rows), busy: seen.busy, tooOld: seen.tooOld };
  const repeats = findRepeats(seen.starts);
  const common = {
    size: { ...size, minutes: (to - from) / 60_000 },
    replies: REPLIES,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    runs: sortRuns(expected, groups, seen.late),
    totals: {
      probesStarted: seen.starts.length,
      recheckProbesStarted: seen.recheckStarts.length,
      requestsReceived: [...sites.requests.values()].reduce((a, b) => a + b, 0),
      rowsSaved: rows.length,
      recheckRowsSaved: recheckRows.length,
    },
    recheckDuplicates: findRepeats(seen.recheckStarts).length,
    scheduledToStartedMs: await readDrift(from, to),
    mostAtOnce: sites.most,
    outcomes: seen.outcomes,
    workerExitCodes: codes,
    workerErrors: {
      count: seen.errors.length,
      first: seen.errors.slice(0, 20),
    },
  };

  if (kills) {
    const cutOff = kills.flatMap((kill) => kill.cutOff);
    const lost = cutOff.filter((run) => !groups.saved.has(run));
    const recovery = kills.map(({ cutOff, lastSavedMs }) => ({
      cutOff: cutOff.length,
      lastSavedMs,
    }));
    const result = {
      notes: [
        'Each time, one of the workers gets SIGKILL while it has checks running, and a new one replaces it afterwards.',
        'cutOff is the number of its checks that had started but had no saved row. lastSavedMs is from the kill until the last of them was saved by another worker.',
        'outcomes leaves out the last part of a minute of the workers that were killed.',
        'A check that was cut off has to start again, so it is expected to start twice.',
        'All of this is about normal runs. Re-checks are only counted in totals and recheckDuplicates: one that was cut off may start twice, or be skipped because it is no longer needed.',
      ],
      target: 'no run that was cut off is lost, and nothing else starts twice',
      targetMet:
        cutOff.length > 0 &&
        lost.length === 0 &&
        repeats.every((run) => cutOff.includes(run)),
      kills: recovery,
      cutOff: cutOff.length,
      lost: lost.length,
      startedTwice: repeats.length,
      startedTwiceButNotCutOff: repeats.filter((run) => !cutOff.includes(run))
        .length,
      ...common,
    };
    await save('checks-kill.json', redis, flags.smoke, result);
    console.table(recovery);
    report(result);
  } else {
    const different = differentMonitors(
      // The sites can't tell a re-check from a normal check, so count both.
      countByMonitor([...seen.starts, ...seen.recheckStarts]),
      sites.requests,
      countByMonitor([...rows, ...recheckRows]),
    );
    const result = {
      notes: [
        'A duplicate is a run (monitor and scheduled_at) whose probe started more than once in any of the workers. All starts count, also those of the warm-up.',
        'The fake sites count requests on their own. For every monitor, starts, requests and rows must be equal, with the re-checks.',
        'duplicates, runs, probesStarted and rowsSaved are about normal runs only. Re-checks have their own counts.',
        'scheduledToStartedMs is started_at - scheduled_at. It is the real drift, because probes ran.',
        'outcomes covers the whole run, with the warm-up. host_full counts jobs that were put back, not runs.',
        'late comes from the logs of the workers, which leave out the last part of a minute.',
      ],
      target: 'no duplicates, and starts = requests = rows for every monitor',
      targetMet:
        repeats.length === 0 &&
        common.recheckDuplicates === 0 &&
        different.length === 0,
      duplicates: repeats.length,
      monitorsWithDifferentCounts: different.length,
      ...common,
    };
    const trial = flags.smoke || minutes !== FULL_MINUTES;
    await save('checks-hour.json', redis, trial, result);
    report(result);
  }
}

function report(result: {
  targetMet: boolean;
  notes: string[];
  runs: ReturnType<typeof sortRuns>;
}) {
  console.log(JSON.stringify({ ...result, notes: undefined }, null, 2));
  console.log(result.targetMet ? 'Target met.' : 'WARNING: target NOT met.');
  // Not part of the target, so it needs its own line.
  const warning = unsavedWarning(result.runs);
  if (warning) console.log(warning);
}

async function waitUntil(endsAt: number): Promise<null> {
  while (Date.now() < endsAt) {
    await sleep(Math.min(endsAt - Date.now() + 5, 60_000));
    failIfOneDied();
    console.log(
      `  ${Math.max(0, Math.round((endsAt - Date.now()) / 60_000))} minutes left: ` +
        `${seen.starts.length} probes started, ` +
        `${findRepeats(seen.starts).length} duplicates, ${seen.errors.length} errors`,
    );
  }
  return null;
}

interface Kill {
  cutOff: string[];
  lastSavedMs: number | null;
}

async function killWorkers(): Promise<Kill[]> {
  const kills: Kill[] = [];
  const rounds = flags.smoke ? 1 : 3;
  for (let round = 1; round <= rounds; round++) {
    const victim = workers.shift()!;
    await waitUntilBusy(victim);
    const killedAt = Date.now();
    await victim.kill();
    // Inserts that Postgres had already received may still finish.
    await sleep(500);
    const cutOff = await withoutRow(victim.starts);
    console.log(`Kill ${round} of ${rounds}: ${cutOff.length} checks cut off`);

    let left = cutOff;
    while (left.length > 0 && Date.now() - killedAt < RECOVERY_LIMIT_MS) {
      await sleep(250);
      left = await withoutRow(left);
    }
    const lastSavedMs = left.length > 0 ? null : Date.now() - killedAt;
    console.log(`  all saved after ${lastSavedMs ?? 'more than the limit'} ms`);
    kills.push({ cutOff, lastSavedMs });
    failIfOneDied();
    workers.push(startWorker());
    await sleep(flags.smoke ? 1000 : 10_000);
  }
  return kills;
}

/** Waits until the worker has checks running, so a kill cuts some off. */
async function waitUntilBusy(worker: WorkerProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while ((await withoutRow(worker.starts.slice(-200))).length === 0) {
    if (Date.now() > deadline) throw new Error('The worker has no checks.');
    await sleep(50);
  }
}

async function withoutRow(runs: string[]): Promise<string[]> {
  const saved = new Set(await savedRuns(false, runs));
  return runs.filter((run) => !saved.has(run));
}

/** The IDs of the saved normal runs or re-checks: all, or those in the list. */
async function savedRuns(
  isRecheck: boolean,
  among: string[] | null = null,
): Promise<string[]> {
  const parts = among?.map((run) => run.split('-').map(Number));
  const rows = parts
    ? await db.$queryRaw<{ id: string }[]>`
        SELECT monitor_id || '-' || at AS id
        FROM unnest(${parts.map(([id]) => id!)}::int[],
          ${parts.map(([, at]) => at!)}::bigint[]) AS run (id, at)
        JOIN check_results ON monitor_id = run.id
          AND scheduled_at = to_timestamp(run.at / 1000.0)
        WHERE is_recheck = ${isRecheck}`
    : await db.$queryRaw<{ id: string }[]>`
        SELECT monitor_id || '-' ||
          (extract(epoch FROM scheduled_at) * 1000)::bigint AS id
        FROM check_results WHERE is_recheck = ${isRecheck}`;
  return rows.map(({ id }) => id);
}

async function readDrift(from: number, to: number) {
  const rows = await db.$queryRaw<{ ms: number }[]>`
    SELECT (extract(epoch FROM started_at - scheduled_at) * 1000)::int AS ms
    FROM check_results
    WHERE scheduled_at >= ${new Date(from)} AND scheduled_at < ${new Date(to)}
      AND NOT is_recheck`;
  const delays = rows.map(({ ms }) => ms);
  return {
    p50: percentile(delays, 50),
    p99: percentile(delays, 99),
    max: percentile(delays, 100),
  };
}

/** Waits until most jobs are done, so few runs are cut off by the end. */
async function waitForQueue(): Promise<void> {
  await sleep(6000); // A run may be queued up to 5 s late.
  const deadline = Date.now() + RECOVERY_LIMIT_MS;
  const waiting = async () =>
    (await redis.llen(`bull:${CHECK_QUEUE}:wait`)) +
    (await redis.zcard(`bull:${CHECK_QUEUE}:delayed`));
  while ((await waiting()) > size.monitors / 100 && Date.now() < deadline) {
    await sleep(500);
  }
}

interface WorkerProcess {
  /** The normal probes it has started. */
  starts: string[];
  running(): boolean;
  /** Stops it cleanly and returns its exit code. */
  stop(): Promise<number | null>;
  /** Ends it at once, and reads the rest of its log. */
  kill(): Promise<void>;
}
const workers: WorkerProcess[] = [];
/** Tells the workers that they are online. Not one of the counted sites. */
let online: Awaited<ReturnType<typeof startHttpServer>>;

/** Starts the real worker, with its log of probes turned on. */
function startWorker(): WorkerProcess {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../apps/worker/src/index.ts', import.meta.url))],
    {
      env: workerEnv({
        DATABASE_URL: target.url,
        REDIS_URL: redisUrl,
        LOG_CHECKS: '1',
        ONLINE_CHECK_URLS: `http://127.0.0.1:${online.port}/`,
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  // "close" comes after the last line of its log, "exit" may come before.
  const closed = once(child, 'close') as Promise<[number | null]>;
  const starts: string[] = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    const start = parseStart(line);
    if (start?.isRecheck) {
      seen.recheckStarts.push(start.id);
      return;
    }
    if (start) {
      starts.push(start.id);
      seen.starts.push(start.id);
      return;
    }
    const late = /^Last minute: .* (\d+) late$/.exec(line)?.[1];
    if (late) seen.late += Number(late);
    const outcomes = /^Checks since the last summary: (.*)$/.exec(line)?.[1];
    for (const part of outcomes?.split(', ') ?? []) {
      const [count, name] = part.split(' ') as [string, string];
      seen.outcomes[name] = (seen.outcomes[name] ?? 0) + Number(count);
    }
  });
  createInterface({ input: child.stderr }).on('line', (line) => {
    if (seen.errors.length < 20) console.log(`  worker error: ${line}`);
    seen.errors.push(line);
  });
  const running = () => child.exitCode === null && child.signalCode === null;
  return {
    starts,
    running,
    async stop() {
      child.kill('SIGTERM');
      return (await closed)[0];
    },
    async kill() {
      child.kill('SIGKILL');
      await closed;
    },
  };
}

function failIfOneDied(): void {
  if (!workers.every((worker) => worker.running())) {
    throw new Error('A worker process ended on its own.');
  }
}

/** The database is new, so the IDs start at 1. All targets are local. */
async function addMonitors(db: Db, sites: FakeTarget): Promise<void> {
  if (!hostFor(1).startsWith('127.')) throw new Error('Not a local target.');
  const user = await db.user.create({ data: { githubId: 1n, login: 'bench' } });
  await db.monitor.createMany({
    data: Array.from({ length: size.monitors }, (_, i) => ({
      id: i + 1,
      userId: user.id,
      name: `Monitor ${i + 1}`,
      type: 'http' as const,
      target: sites.targetFor(i + 1),
      intervalSeconds: size.everySeconds,
    })),
  });
}

await main();
