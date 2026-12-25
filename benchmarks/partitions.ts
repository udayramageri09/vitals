// Measures check_results with 30 days of data. Run it with:
//   npm run bench:partitions              full run, saves the results
//   npm run bench:partitions -- --keep    also keeps the database afterwards
//   npm run bench:partitions -- --smoke   a few thousand rows, to test the
//                                         script; the numbers mean nothing
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createDb, maintainPartitions, type Db } from '@vitals/db';
import {
  dropDatabase,
  recreateDatabase,
} from '../packages/db/test/global-setup.ts';
import { runPrisma } from '../packages/db/test/prisma.ts';
import { checkBenchUrl } from './bench-url.ts';

const { values: flags } = parseArgs({
  options: { keep: { type: 'boolean' }, smoke: { type: 'boolean' } },
});
const target = checkBenchUrl(process.env.BENCH_DATABASE_URL);

const size = flags.smoke
  ? { rounds: 2, repeats: 3, monitors: 3, days: 10, everySeconds: 600 }
  : { rounds: 3, repeats: 50, monitors: 12, days: 30, everySeconds: 30 };
const rowsPerMonitorDay = 86_400 / size.everySeconds;
const totalRows = size.monitors * size.days * rowsPerMonitorDay;

// Fixed dates and a fixed random seed, so every round has the same rows.
const FIRST_DAY = Date.parse('2026-11-01T00:00:00Z');
const day = (index: number) => new Date(FIRST_DAY + index * 86_400_000);
const at = (time: Date) => `'${time.toISOString()}'::timestamptz`;
const partition = (index: number) =>
  `check_results_${day(index).toISOString().slice(0, 10).replaceAll('-', '')}`;

// "Now" for the queries: 18:00 on the last day.
const now = new Date(day(size.days - 1).getTime() + 18 * 3_600_000);
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
const inLast = (hours: number) =>
  `monitor_id = 1 AND scheduled_at >= ${at(hoursAgo(hours))} AND scheduled_at < ${at(now)}`;

const QUERIES = {
  chart24h: `SELECT * FROM check_results WHERE ${inLast(24)} ORDER BY scheduled_at`,
  latest: `SELECT * FROM check_results WHERE ${inLast(1)} ORDER BY scheduled_at DESC LIMIT 1`,
  uptime7d: `SELECT count(*) FILTER (WHERE ok) AS up, count(*) AS total FROM check_results WHERE ${inLast(24 * 7)}`,
};

interface QueryStats {
  planningMs: number;
  executionMs: number;
  totalMs: number;
  partitionsScanned: number;
  /** 8 kB pages used while running the query, found in Postgres's cache. */
  buffersHit: number;
  /** The same, but not in the cache, so read from the disk or the OS. */
  buffersRead: number;
}

interface PlanNode {
  'Relation Name'?: string;
  'Actual Loops': number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: PlanNode[];
}

interface Explained {
  Plan: PlanNode;
  'Planning Time': number;
  'Execution Time': number;
}

async function main() {
  const rounds: Awaited<ReturnType<typeof runRound>>['round'][] = [];
  let plans = '';
  let conditions = {};
  try {
    for (let index = 0; index < size.rounds; index++) {
      console.log(`Round ${index + 1} of ${size.rounds}`);
      const result = await runRound(index);
      rounds.push(result.round);
      ({ plans, conditions } = result);
    }
  } finally {
    if (flags.keep) console.log(`Kept database ${target.database}.`);
    else await dropDatabase(target);
  }

  const medians = medianOfAll(rounds);
  const report = {
    notes: [
      'Each round recreates the database. Query times are the median of the repeats in that round, on cached data after one untimed run.',
      'Insert time is for INSERT ... SELECT inside Postgres, not for rows sent by the workers.',
      'DELETE times do not include the VACUUM needed afterwards to make the space reusable. Dropping a partition needs no VACUUM.',
    ],
    addByHand: { power: 'plugged in or battery?', storage: 'Docker volume?' },
    conditions,
    size: { ...size, totalRows },
    pruningOffTimesOn: round(
      medians.queries.chart24hPruningOff.totalMs /
        medians.queries.chart24h.totalMs,
    ),
    median: medians,
    rounds,
  };

  const folder = flags.smoke
    ? mkdtempSync(path.join(os.tmpdir(), 'vitals-bench-'))
    : path.join(import.meta.dirname, 'results');
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'partitions.json');
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(path.join(folder, 'partitions-plans.txt'), plans);
  console.log(JSON.stringify(medians, null, 2));
  console.log(`Saved ${file}`);
}

async function runRound(index: number) {
  await recreateDatabase(target);
  await runPrisma(['migrate', 'deploy'], target);
  await createPartitions();

  // SET and setseed() belong to one connection, so use only one.
  const db = createDb(target.url, { maxConnections: 1 });
  try {
    await db.$executeRaw`
      INSERT INTO users (github_id, login) VALUES (1, 'bench')`;
    await db.$executeRaw`
      INSERT INTO monitors (user_id, name, type, target)
      SELECT 1, 'Monitor ' || n, 'http', 'https://example.com/' || n
      FROM generate_series(1, ${size.monitors}::int) AS n`;

    const insertMs = await insertResults(db);
    await expectRows(db, totalRows);
    await db.$executeRaw`ANALYZE`;
    await db.$executeRaw`CHECKPOINT`;

    const { queries, plans } = await measureQueries(db);
    const deleteMonitorMs = await deleteMonitor(db);
    // Clear the dead rows it left, so they don't slow the next step.
    await db.$executeRaw`VACUUM (ANALYZE) check_results`;
    await db.$executeRaw`CHECKPOINT`;

    // Two full days with the same number of rows. Swap the order each round.
    const oneDay =
      index % 2 === 0
        ? { ...(await deleteDay(db, 1)), ...(await dropDay(db, 2)) }
        : { ...(await dropDay(db, 2)), ...(await deleteDay(db, 1)) };

    return {
      round: { insertMs, queries, deleteMonitorMs, ...oneDay },
      plans,
      conditions: await readConditions(db),
    };
  } finally {
    await db.$disconnect();
  }
}

/** Uses the real job. It makes 8 days at a time, so move "now" forward. */
async function createPartitions() {
  for (let index = 0; index < size.days; index += 8) {
    const { ok } = await maintainPartitions(target.url, {
      now: day(index),
      log: { info: () => {}, error: console.error },
    });
    if (!ok) throw new Error('Could not create the partitions.');
  }
}

/** Fills the table in time order, one statement per day. */
async function insertResults(db: Db): Promise<number> {
  await db.$executeRaw`SELECT setseed(0.5)`;
  return timed(async () => {
    for (let index = 0; index < size.days; index++) {
      // About 1% fail: at DNS (0.3%), at connecting (0.3%), or with a 500.
      await db.$executeRawUnsafe(`
        INSERT INTO check_results (
          monitor_id, scheduled_at, started_at, ok, failure_reason, total_ms,
          dns_ms, tcp_ms, tls_ms, ttfb_ms, status_code, cert_expires_at)
        SELECT monitor_id, due, due + late * interval '1 ms', fate >= 0.01,
          CASE WHEN fate < 0.003 THEN 'dns_not_found'
               WHEN fate < 0.006 THEN 'timeout'
               WHEN fate < 0.01 THEN 'http_status' END,
          CASE WHEN fate < 0.003 THEN dns
               WHEN fate < 0.006 THEN 10000
               ELSE dns + tcp + tls + ttfb END,
          dns,
          CASE WHEN fate >= 0.006 THEN tcp END,
          CASE WHEN fate >= 0.006 THEN tls END,
          CASE WHEN fate >= 0.006 THEN ttfb END,
          CASE WHEN fate >= 0.01 THEN 200 WHEN fate >= 0.006 THEN 500 END,
          CASE WHEN fate >= 0.006 THEN timestamptz '2027-02-01 00:00:00+00' END
        FROM (
          SELECT m.id AS monitor_id, due, random() AS fate,
            (random() * 200)::int AS late,
            (2 + random() * 30)::int AS dns,
            (5 + m.id * 3 + random() * 20)::int AS tcp,
            (10 + m.id * 5 + random() * 40)::int AS tls,
            (20 + m.id * 10 - ln(1 - random()) * 60)::int AS ttfb
          FROM generate_series(
            ${at(day(index))},
            ${at(day(index + 1))} - interval '1 second',
            interval '${size.everySeconds} seconds') AS due
          CROSS JOIN monitors m
          ORDER BY due, m.id
        ) AS checks`);
    }
  });
}

async function measureQueries(db: Db) {
  await setPruning(db, true);
  const latest = await measure(() => explain(db, QUERIES.latest));
  const uptime7d = await measure(() => explain(db, QUERIES.uptime7d));

  // The same query with pruning on and off, taking turns to go first.
  const runs = { on: [] as QueryStats[], off: [] as QueryStats[] };
  const runChart = async (pruning: 'on' | 'off') => {
    await setPruning(db, pruning === 'on');
    return explain(db, QUERIES.chart24h);
  };
  await runChart('on');
  await runChart('off');
  for (let repeat = 0; repeat < size.repeats; repeat++) {
    const order =
      repeat % 2 === 0 ? (['on', 'off'] as const) : (['off', 'on'] as const);
    for (const pruning of order) runs[pruning].push(await runChart(pruning));
  }

  let plans = '';
  for (const [name, sql, pruning] of [
    ['chart24h', QUERIES.chart24h, true],
    ['chart24h, pruning off', QUERIES.chart24h, false],
    ['latest', QUERIES.latest, true],
    ['uptime7d', QUERIES.uptime7d, true],
  ] as const) {
    await setPruning(db, pruning);
    const lines = await db.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
      `EXPLAIN (ANALYZE, BUFFERS) ${sql}`,
    );
    const plan = lines.map((line) => line['QUERY PLAN']).join('\n');
    plans += `== ${name}\n${sql}\n\n${plan}\n\n`;
  }
  await setPruning(db, true);

  return {
    queries: {
      chart24h: medianOfAll(runs.on),
      chart24hPruningOff: medianOfAll(runs.off),
      latest,
      uptime7d,
    },
    plans,
  };
}

/** One untimed run, then the median of the repeats. */
async function measure(run: () => Promise<QueryStats>): Promise<QueryStats> {
  await run();
  const runs: QueryStats[] = [];
  for (let repeat = 0; repeat < size.repeats; repeat++) runs.push(await run());
  return medianOfAll(runs);
}

async function explain(db: Db, sql: string): Promise<QueryStats> {
  const [row] = await db.$queryRawUnsafe<{ 'QUERY PLAN': Explained[] }[]>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
  );
  const result = row!['QUERY PLAN'][0]!;
  const scanned = new Set<string>();
  const visit = (node: PlanNode) => {
    const name = node['Relation Name'];
    // No loops means that Postgres planned to read it but never had to.
    if (name && node['Actual Loops'] > 0) scanned.add(name);
    node.Plans?.forEach(visit);
  };
  visit(result.Plan);
  return {
    planningMs: result['Planning Time'],
    executionMs: result['Execution Time'],
    totalMs: result['Planning Time'] + result['Execution Time'],
    partitionsScanned: scanned.size,
    buffersHit: result.Plan['Shared Hit Blocks'],
    buffersRead: result.Plan['Shared Read Blocks'],
  };
}

async function deleteMonitor(db: Db): Promise<number> {
  const ms = await timed(
    () => db.$executeRaw`DELETE FROM monitors WHERE id = ${size.monitors}`,
  );
  await expectRows(db, totalRows - size.days * rowsPerMonitorDay);
  return ms;
}

async function deleteDay(db: Db, index: number) {
  const name = partition(index);
  const deleteDayBytesBefore = await tableBytes(db, name);
  let deleted = 0;
  const deleteDayMs = await timed(async () => {
    deleted = await db.$executeRawUnsafe(`
      DELETE FROM check_results
      WHERE scheduled_at >= ${at(day(index))}
        AND scheduled_at < ${at(day(index + 1))}`);
  });
  expectDay(deleted);
  const deleteDayBytesAfter = await tableBytes(db, name);
  return { deleteDayMs, deleteDayBytesBefore, deleteDayBytesAfter };
}

async function dropDay(db: Db, index: number) {
  const name = partition(index);
  const [row] = await db.$queryRawUnsafe<{ count: number }[]>(
    `SELECT count(*)::int AS count FROM ${name}`,
  );
  expectDay(row!.count);
  const dropDayBytesBefore = await tableBytes(db, name);
  // The same two statements as the partition job.
  const dropDayMs = await timed(async () => {
    await db.$executeRawUnsafe(
      `ALTER TABLE check_results DETACH PARTITION ${name} CONCURRENTLY`,
    );
    await db.$executeRawUnsafe(`DROP TABLE ${name}`);
  });
  const dropDayBytesAfter = await tableBytes(db, name);
  return { dropDayMs, dropDayBytesBefore, dropDayBytesAfter };
}

/** Table and indexes. Zero once the table is gone. */
async function tableBytes(db: Db, name: string): Promise<number> {
  const [row] = await db.$queryRaw<{ bytes: number }[]>`
    SELECT coalesce(pg_total_relation_size(to_regclass(${name})), 0)::float8
      AS bytes`;
  return row!.bytes;
}

function expectDay(rows: number) {
  const expected = (size.monitors - 1) * rowsPerMonitorDay;
  if (rows !== expected) {
    throw new Error(`Expected ${expected} rows in the day, found ${rows}.`);
  }
}

async function expectRows(db: Db, expected: number) {
  const rows = await db.checkResult.count();
  if (rows !== expected) {
    throw new Error(`Expected ${expected} rows, found ${rows}.`);
  }
}

async function setPruning(db: Db, on: boolean) {
  await db.$executeRawUnsafe(
    `SET enable_partition_pruning = ${on ? 'on' : 'off'}`,
  );
}

async function readConditions(db: Db) {
  const settings = await db.$queryRaw<{ name: string; value: string }[]>`
    SELECT name, current_setting(name) AS value FROM pg_settings
    WHERE name IN ('server_version', 'shared_buffers', 'work_mem',
      'effective_cache_size', 'max_wal_size', 'random_page_cost', 'jit',
      'fsync', 'synchronous_commit', 'autovacuum')
    ORDER BY name`;
  return {
    date: new Date().toISOString(),
    cpu: os.cpus()[0]?.model.trim(),
    cpuThreads: os.cpus().length,
    // On WSL this is what Windows gives to Linux, not all of the RAM.
    memoryGb: round(os.totalmem() / 1024 ** 3),
    os: `${os.type()} ${os.release()}`,
    node: process.version,
    postgres: Object.fromEntries(
      settings.map(({ name, value }) => [name, value]),
    ),
  };
}

async function timed(run: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await run();
  return performance.now() - start;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Turns a list of same-shaped results into one, with each number's median. */
function medianOfAll<T extends object>(results: T[]): T {
  const combined = Object.keys(results[0]!).map((key) => {
    const values = results.map((result) => result[key as keyof T]);
    return [
      key,
      typeof values[0] === 'number'
        ? round(median(values as number[]))
        : medianOfAll(values as object[]),
    ];
  });
  return Object.fromEntries(combined) as T;
}

await main();
