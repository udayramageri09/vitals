import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import type { RequestListener } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createDb } from '@vitals/db';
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
import { dropPartitions, listPartitions } from '../test/partitions.ts';
import { FAKE_TOKEN, reply, startFakeTelegram } from '../test/fake-telegram.ts';
import { createProxy } from '../test/proxy.ts';
import { checkTestRedisUrl } from '../test/redis-url.ts';
import { connectTestRedis, resetRedis } from '../test/redis.ts';
import { workerEnv } from '../test/worker-env.ts';
import { runId } from './due-set.ts';
import { createCheckQueue } from './queue.ts';

const postgresUrl = testTarget().url;
const redisUrl = checkTestRedisUrl(process.env.TEST_REDIS_URL);
const db = createDb(postgresUrl);
const redis = connectTestRedis();
const queue = createCheckQueue(redis);
const workers: ChildProcess[] = [];
/** While true, the site accepts requests but never answers them. */
let siteHangs = false;
const answer: RequestListener = (_request, response) => {
  if (!siteHangs) response.end();
};
type Server = Awaited<ReturnType<typeof startHttpServer>>;
let server: Server;
/** Always answers, so the workers think that they are online. */
let online: Server;
/** Sites of one test only. */
const ownSites: Server[] = [];

beforeAll(async () => {
  server = await startHttpServer(answer);
  online = await startHttpServer((_request, response) => response.end());
});

beforeEach(async () => {
  siteHangs = false;
  await queue.waitUntilReady();
  await resetRedis(redis);
  await resetDatabase(db);
  await dropPartitions(db);
  // One monitor is due in each second of the 30 s interval.
  const user = await db.user.create({
    data: { githubId: 1n, login: 'uday', monitorLimit: 30 },
  });
  await db.monitor.createMany({
    data: Array.from({ length: 30 }, () => ({
      userId: user.id,
      name: 'Example',
      type: 'http' as const,
      target: `http://127.0.0.1:${server.port}/`,
      intervalSeconds: 30,
    })),
  });
  // Last, so a late request of the test before doesn't count.
  server.paths.length = 0;
});

afterEach(async () => {
  // Until it is gone, a worker could still check the sites of the next test.
  await Promise.all(workers.splice(0).map(killAndWait));
  for (const site of ownSites.splice(0)) site.close();
});

afterAll(async () => {
  server.close();
  online.close();
  await dropPartitions(db);
  await db.$disconnect();
  await queue.close();
  await resetRedis(redis);
  await redis.quit();
});

/** Gives every monitor its own address, so the limit per host is never hit. */
async function useOwnSites(): Promise<void> {
  for (const { id } of await db.monitor.findMany()) {
    const host = `127.0.2.${id}`;
    const site = await startHttpServer(answer, undefined, host);
    ownSites.push(site);
    await db.monitor.update({
      where: { id },
      data: { target: `http://${host}:${site.port}/` },
    });
  }
}

async function killAndWait(worker: ChildProcess): Promise<void> {
  if (worker.exitCode !== null || worker.signalCode !== null) return;
  const exited = once(worker, 'exit');
  worker.kill('SIGKILL');
  await exited;
}

/** What npm start runs. */
const REAL_WORKER = new URL('index.ts', import.meta.url);
/** The same, but for sites on this machine. */
const LOCAL_WORKER = new URL('../test/local-worker.ts', import.meta.url);

/** Starts a worker process. */
function startWorker(
  env: {
    DATABASE_URL: string;
    REDIS_URL: string;
    CHECK_CONCURRENCY?: string;
    LOG_CHECKS?: string;
    ONLINE_CHECK_URLS?: string;
    TELEGRAM_BOT_TOKEN?: string;
    TELEGRAM_API_URL?: string;
    NODE_OPTIONS?: string;
    OWN_ADDRESSES?: string;
  },
  program = LOCAL_WORKER,
) {
  const worker = spawn(process.execPath, [fileURLToPath(program)], {
    env: workerEnv({
      ONLINE_CHECK_URLS: `http://127.0.0.1:${online.port}/`,
      ...env,
    }),
  });
  workers.push(worker);
  let output = '';
  const collect = (data: Buffer) => (output += data.toString());
  worker.stdout.on('data', collect);
  worker.stderr.on('data', collect);
  const exited = once(worker, 'exit');
  return {
    output: () => output,
    /** The IDs of the runs it has probed. */
    probed: () => [...output.matchAll(/^Probe (\S+)$/gm)].map(([, id]) => id!),
    signal: (signal: NodeJS.Signals) => worker.kill(signal),
    running: () => worker.exitCode === null && worker.signalCode === null,
    /** Waits until it ends by itself, and returns its exit code. */
    exitCode: async () => ((await exited) as [number | null])[0],
    async stop(signal: NodeJS.Signals) {
      const start = Date.now();
      worker.kill(signal);
      const [code] = (await exited) as [number | null];
      return { code, ms: Date.now() - start };
    },
  };
}

/** A log line about a failure, but not the summary's "0 failed". */
const FAILURE = /(?<!\b0) failed/;

/** Waits until more results are saved than there were. */
const waitForResults = async () => {
  const before = await db.checkResult.count();
  await vi.waitFor(
    async () =>
      expect(await db.checkResult.count()).toBeGreaterThan(before + 1),
    { timeout: 15_000, interval: 100 },
  );
};
const savedRuns = async () =>
  (await db.checkResult.findMany()).map((row) => runId(row));

test.each(['SIGTERM', 'SIGINT'] as const)(
  'creates partitions, checks sites and stops cleanly on %s',
  async (signal) => {
    const worker = startWorker({
      DATABASE_URL: postgresUrl,
      REDIS_URL: redisUrl,
    });
    await waitForResults();
    expect(await listPartitions(db)).toHaveLength(8);

    const { code, ms } = await worker.stop(signal);

    expect(code).toBe(0);
    expect(ms).toBeLessThan(5000);
    expect(worker.output()).toMatch(/Stopped\.\n$/);
    expect(worker.output()).not.toMatch(FAILURE);
    // Each check that began was also saved.
    expect(await db.checkResult.count()).toBe(server.paths.length);
    expect(await queue.getActiveCount()).toBe(0);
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
    await waitForResults();

    await Promise.all([postgresProxy.down(), redisProxy.down()]);
    await vi.waitFor(
      () => expect(worker.output()).toContain('Scheduler tick failed'),
      { timeout: 10_000 },
    );
    // Redis also comes back empty, so new jobs need both of them.
    await redis.flushdb();
    await Promise.all([postgresProxy.up(), redisProxy.up()]);
    await waitForResults();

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
  await waitForResults();

  const stopped = await Promise.all(both.map((w) => w.stop('SIGTERM')));

  expect(stopped.map(({ code }) => code)).toEqual([0, 0]);
  expect(await listPartitions(db)).toHaveLength(8);
  for (const worker of both) expect(worker.output()).not.toMatch(FAILURE);
  // Only one of them created the partitions.
  const created = both.filter((w) => w.output().includes('Partitions created'));
  expect(created).toHaveLength(1);
}, 30_000);

test('exits with an error if a setting is missing', async () => {
  const worker = startWorker(
    { DATABASE_URL: '', REDIS_URL: redisUrl },
    REAL_WORKER,
  );

  // No signal: one that arrived early would end it without an exit code.
  expect(await worker.exitCode()).toBe(1);
  await vi.waitFor(() => expect(worker.output()).toContain('DATABASE_URL'));
}, 15_000);

test.each(['hunter2', '8.8.8.8 hunter2', '8.8.8.0/24', '8.8.8.8,', ' '])(
  'a wrong OWN_ADDRESSES (%j) stops the worker at its start',
  async (value) => {
    const worker = startWorker(
      {
        DATABASE_URL: postgresUrl,
        REDIS_URL: redisUrl,
        OWN_ADDRESSES: value,
      },
      REAL_WORKER,
    );

    expect(await worker.exitCode()).toBe(1);
    // This one line, without the value, and it never says that it started.
    await vi.waitFor(() =>
      expect(worker.output()).toBe(
        'OWN_ADDRESSES must be IPs, separated by commas.\n',
      ),
    );
    expect(await queue.getWaitingCount()).toBe(0);
  },
  15_000,
);

test.each([
  'postgresql://user:hunter2@db.example.com/vitals',
  'postgresql://user:hunter2@127.0.0.1/vitals?host=db.example.com',
])(
  'the local worker refuses the database %s',
  async (url) => {
    const worker = startWorker({ DATABASE_URL: url, REDIS_URL: redisUrl });

    expect(await worker.exitCode()).toBe(1);
    await vi.waitFor(() =>
      expect(worker.output()).toBe(
        'DATABASE_URL: the local worker only uses a database on this machine.\n',
      ),
    );
  },
  15_000,
);

test('the real worker connects to no loopback site, not even for the online test', async () => {
  // Counts connections, so it would also notice one without a request.
  let connections = 0;
  const internal = createServer((socket) => {
    connections++;
    socket.destroy();
  }).listen(0, '127.0.0.1');
  await once(internal, 'listening');
  const { port } = internal.address() as AddressInfo;
  try {
    await db.monitor.updateMany({
      data: { target: `http://127.0.0.1:${port}/` },
    });
    const worker = startWorker(
      {
        DATABASE_URL: postgresUrl,
        REDIS_URL: redisUrl,
        LOG_CHECKS: '1',
        ONLINE_CHECK_URLS: `http://127.0.0.1:${port}/`,
      },
      REAL_WORKER,
    );
    await vi.waitFor(() => expect(worker.probed().length).toBeGreaterThan(1), {
      timeout: 15_000,
    });

    expect(await worker.stop('SIGTERM')).toMatchObject({ code: 0 });
    expect(worker.output()).toContain('Vitals looks offline');
    expect(worker.output()).toMatch(/[1-9]\d* vitals_offline/);
    expect(connections).toBe(0);
    expect(await db.checkResult.count()).toBe(0);
  } finally {
    internal.close();
  }
}, 30_000);

test('the local worker still blocks private and metadata addresses', async () => {
  const redirecting = await startHttpServer((_request, response) => {
    response.writeHead(302, { location: 'http://169.254.169.254/' }).end();
  });
  ownSites.push(redirecting);
  const targets = [
    'http://10.0.0.5/',
    'http://169.254.169.254/latest/meta-data/',
    `http://127.0.0.1:${redirecting.port}/`,
  ];
  for (const { id } of await db.monitor.findMany()) {
    await db.monitor.update({
      where: { id },
      data: { target: targets[id % 3] },
    });
  }
  const worker = startWorker({
    DATABASE_URL: postgresUrl,
    REDIS_URL: redisUrl,
  });
  const checkedTargets = async () =>
    new Set(
      (await db.checkResult.findMany({ include: { monitor: true } })).map(
        ({ monitor }) => monitor.target,
      ),
    );
  await vi.waitFor(
    async () => expect(await checkedTargets()).toEqual(new Set(targets)),
    { timeout: 20_000, interval: 100 },
  );

  expect(await worker.stop('SIGTERM')).toMatchObject({ code: 0 });
  for (const row of await db.checkResult.findMany()) {
    expect(row).toMatchObject({
      ok: false,
      failureReason: 'blocked_address',
      tcpMs: null,
      statusCode: null,
    });
  }
  expect(redirecting.paths).not.toHaveLength(0);
  // None of them ever worked, so this is no outage.
  expect(await db.incident.count()).toBe(0);
  expect(await db.checkResult.count({ where: { isRecheck: true } })).toBe(0);
}, 30_000);

test('no check reaches an address in OWN_ADDRESSES', async () => {
  // Its sites are on 127.0.2.x, and one of them plays our own server.
  await useOwnSites();
  const own = await startHttpServer(answer, undefined, '127.0.3.1');
  ownSites.push(own);
  await db.monitor.updateMany({
    where: { id: { gt: 15 } },
    data: { target: `http://127.0.3.1:${own.port}/` },
  });
  const worker = startWorker({
    DATABASE_URL: postgresUrl,
    REDIS_URL: redisUrl,
    OWN_ADDRESSES: '127.0.3.1',
  });

  await vi.waitFor(
    async () => {
      const results = await db.checkResult.findMany();
      expect(results.some(({ monitorId }) => monitorId > 15)).toBe(true);
      expect(results.some(({ monitorId }) => monitorId <= 15)).toBe(true);
    },
    { timeout: 35_000, interval: 200 },
  );
  expect(await worker.stop('SIGTERM')).toMatchObject({ code: 0 });

  for (const { monitorId, failureReason } of await db.checkResult.findMany()) {
    expect(failureReason).toBe(monitorId > 15 ? 'blocked_address' : null);
  }
  expect(own.paths).toEqual([]);
  expect(worker.output()).not.toContain('OWN_ADDRESSES is not set');
  expect(worker.output()).not.toContain('127.0.3.1');
}, 50_000);

/** Every row of every table, as text. */
async function everythingSaved(): Promise<string> {
  const tables = await db.$queryRaw<{ name: string }[]>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = 'public'`;
  const rows = await Promise.all(
    tables.map(({ name }) =>
      db.$queryRawUnsafe(`SELECT t::text AS row FROM "${name}" t`),
    ),
  );
  return JSON.stringify(rows);
}

test('an outage because of OWN_ADDRESSES shows the address nowhere', async () => {
  const OWN = '127.0.3.1';
  const telegram = await startFakeTelegram();
  const channel = redis.duplicate();
  const published: string[] = [];
  channel.on('message', (_channel, text) => published.push(text));
  try {
    await channel.subscribe('vitals:results');
    const own = await startHttpServer(answer, undefined, OWN);
    // A site that worked, and now redirects to our own server.
    const site = await startHttpServer((_request, response) => {
      const location = `http://${OWN}:${own.port}/`;
      response.writeHead(302, { location }).end();
    });
    ownSites.push(own, site);
    await db.user.updateMany({ data: { telegramChatId: '42' } });
    await db.monitor.updateMany({
      data: { target: `http://127.0.0.1:${site.port}/` },
    });
    const lastScheduledAt = new Date(Date.now() - 30_000);
    await db.monitorState.createMany({
      data: (await db.monitor.findMany()).map(({ id }) => ({
        monitorId: id,
        status: 'up' as const,
        wasUp: true,
        lastScheduledAt,
      })),
    });
    const worker = startWorker({
      DATABASE_URL: postgresUrl,
      REDIS_URL: redisUrl,
      LOG_CHECKS: '1',
      TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
      TELEGRAM_API_URL: telegram.apiUrl,
      OWN_ADDRESSES: OWN,
    });
    await vi.waitFor(() => expect(telegram.requests).not.toHaveLength(0), {
      timeout: 25_000,
    });
    expect(await worker.stop('SIGTERM')).toMatchObject({ code: 0 });

    // It really was blocked, saved, published and reported.
    const saved = await everythingSaved();
    const sent = JSON.stringify(telegram.requests);
    expect(site.paths.length).toBeGreaterThan(1);
    expect(own.paths).toEqual([]);
    expect(saved).toContain('blocked_address');
    expect(published.join()).toContain('blocked_address');
    expect(sent).toContain('an address that is not public');
    expect(worker.output()).toMatch(/^Probe /m);

    // The address that the user typed is there, so the search can find one.
    for (const text of [saved, sent]) expect(text).toContain('127.0.0.1');
    for (const text of [saved, sent, published.join(), worker.output()]) {
      expect(text).not.toContain(OWN);
    }
  } finally {
    channel.disconnect();
    telegram.close();
  }
}, 50_000);

test('with CHECK_CONCURRENCY=0 it only queues jobs', async () => {
  const worker = startWorker(
    {
      DATABASE_URL: postgresUrl,
      REDIS_URL: redisUrl,
      CHECK_CONCURRENCY: '0',
    },
    REAL_WORKER,
  );
  await vi.waitFor(
    async () => expect(await queue.getWaitingCount()).toBeGreaterThan(1),
    { timeout: 15_000, interval: 100 },
  );

  expect(await worker.stop('SIGTERM')).toMatchObject({ code: 0 });
  expect(server.paths).toEqual([]);
}, 20_000);

test('stopping during slow checks gives them back to the queue', async () => {
  const env = {
    DATABASE_URL: postgresUrl,
    REDIS_URL: redisUrl,
    LOG_CHECKS: '1',
  };
  siteHangs = true;
  const worker = startWorker(env);
  await vi.waitFor(() => expect(server.paths.length).toBeGreaterThan(0), {
    timeout: 15_000,
  });

  const { code, ms } = await worker.stop('SIGTERM');

  expect(code).toBe(0);
  expect(ms).toBeLessThan(9000);
  const cutOff = worker.probed();
  expect(await queue.getActiveCount()).toBe(0);
  expect(await db.checkResult.count()).toBe(0);

  siteHangs = false;
  startWorker(env);
  await vi.waitFor(
    async () =>
      expect(await savedRuns()).toEqual(expect.arrayContaining(cutOff)),
    { timeout: 10_000 },
  );
}, 40_000);

test('ends after 10 s if Redis goes down while it stops during slow checks', async () => {
  const proxy = await createProxy(new URL(redisUrl));
  await proxy.up();
  siteHangs = true;
  try {
    const worker = startWorker({
      DATABASE_URL: postgresUrl,
      REDIS_URL: proxy.url,
    });
    await vi.waitFor(() => expect(server.paths.length).toBeGreaterThan(0), {
      timeout: 15_000,
    });

    const stopped = worker.stop('SIGTERM');
    await vi.waitFor(() =>
      expect(worker.output()).toContain('Stopping (SIGTERM).'),
    );
    await proxy.down();
    const { code, ms } = await stopped;

    // It can't give the checks back, so their locks have to run out.
    expect(code).toBe(1);
    expect(ms).toBeLessThan(11_500);
    expect(worker.output()).toContain('Not stopped after 10 s, so exiting.');
    expect(worker.output()).not.toMatch(/unhandled/i);
  } finally {
    siteHangs = false;
    await proxy.down();
  }
}, 40_000);

// With the real lock times, so this one is slow.
test('a killed and a frozen worker lose no check', async () => {
  // On one host, one worker could take all slots and the other get no check.
  await useOwnSites();
  const env = {
    DATABASE_URL: postgresUrl,
    REDIS_URL: redisUrl,
    LOG_CHECKS: '1',
  };
  siteHangs = true;
  const killed = startWorker(env);
  const frozen = startWorker(env);
  await vi.waitFor(
    () => {
      expect(killed.probed()).not.toHaveLength(0);
      expect(frozen.probed()).not.toHaveLength(0);
    },
    { timeout: 15_000 },
  );
  frozen.signal('SIGSTOP');
  await killed.stop('SIGKILL');
  // Inserts that Postgres had already received may still finish.
  await sleep(500);
  siteHangs = false;
  // A check that timed out before the kill already has its row.
  const savedBefore = await savedRuns();
  const cutOff = [...killed.probed(), ...frozen.probed()].filter(
    (id) => !savedBefore.includes(id),
  );
  expect(cutOff).not.toHaveLength(0);

  const other = startWorker(env);
  const missing = async () => {
    const saved = await savedRuns();
    return cutOff.filter((id) => !saved.includes(id));
  };
  try {
    await vi.waitFor(async () => expect(await missing()).toEqual([]), {
      timeout: 60_000,
      interval: 200,
    });
  } catch {
    // Rare and slow to repeat, so say all there is to know.
    const jobs = await Promise.all(
      (await missing()).map(async (id) => {
        const job = await queue.getJob(id);
        return { id, state: await job?.getState(), job: job?.asJSON() };
      }),
    );
    throw new Error(
      `Not saved: ${JSON.stringify(jobs)}\nKilled:\n${killed.output()}\n` +
        `Frozen:\n${frozen.output()}\nOther:\n${other.output()}`,
    );
  }
  expect(other.probed()).toEqual(expect.arrayContaining(cutOff));
  const rowsOf = async (ids: string[]) =>
    (await db.checkResult.findMany({ orderBy: { monitorId: 'asc' } })).filter(
      (row) => ids.includes(runId(row)),
    );
  const saved = await rowsOf(cutOff);
  expect(saved).toHaveLength(cutOff.length);

  // The frozen one wakes up with checks that others have finished.
  frozen.signal('SIGCONT');
  await vi.waitFor(
    () => expect(frozen.output()).toMatch(/Check worker: .*lock/i),
    { timeout: 15_000 },
  );
  expect(await rowsOf(cutOff)).toEqual(saved);
  expect(frozen.running()).toBe(true);

  const stopped = await Promise.all([
    frozen.stop('SIGTERM'),
    other.stop('SIGTERM'),
  ]);
  expect(stopped.map(({ code }) => code)).toEqual([0, 0]);
}, 120_000);

/** Resolves once this many sessions wait for a lock that another one holds. */
const waitForBlocked = (count: number) =>
  vi.waitFor(
    async () =>
      expect(
        await db.$queryRaw`
          SELECT count(*)::int AS blocked FROM pg_stat_activity
          WHERE datname = current_database()
            AND cardinality(pg_blocking_pids(pid)) > 0`,
      ).toEqual([{ blocked: count }]),
    { timeout: 20_000, interval: 20 },
  );

// Also with the real lock times.
test('killed after saving but before updating the state: another worker opens the incident', async () => {
  // One monitor that is due in 5 s, and then not again for a day.
  await db.monitor.deleteMany();
  const site = await startHttpServer((_request, response) => {
    response.writeHead(500).end();
  });
  ownSites.push(site);
  const DAY_SECONDS = 86_400;
  const dueAt = Math.floor(Date.now() / 1000) + 5;
  const user = await db.user.findFirstOrThrow();
  const { id: monitorId } = await db.monitor.create({
    data: {
      id: (dueAt % DAY_SECONDS) + DAY_SECONDS,
      userId: user.id,
      name: 'Example',
      type: 'http',
      target: `http://127.0.0.1:${site.port}/`,
      intervalSeconds: DAY_SECONDS,
    },
  });
  // It has failed once, so the next failure opens an incident.
  const firstFailure = new Date(Date.now() - 10_000);
  const before = await db.monitorState.create({
    data: {
      monitorId,
      status: 'suspect',
      since: firstFailure,
      reason: 'http_timeout',
      lastScheduledAt: firstFailure,
    },
  });
  const env = {
    DATABASE_URL: postgresUrl,
    REDIS_URL: redisUrl,
    LOG_CHECKS: '1',
  };

  // While this lock is held, a result can be saved, but the state can't be
  // updated. So the worker stops exactly between the two.
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = db.$transaction(
    async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM monitors WHERE id = ${monitorId} FOR NO KEY UPDATE`;
      locked.resolve();
      await release.promise;
    },
    { timeout: 60_000 },
  );
  await locked.promise;
  const killed = startWorker(env);
  try {
    await waitForBlocked(1);
    await killed.stop('SIGKILL');
  } finally {
    release.resolve();
    await holder;
  }
  await waitForBlocked(0);

  // The result is saved. The state and the incident are not.
  const saved = await db.checkResult.findMany();
  expect(saved).toMatchObject([{ monitorId, ok: false, statusCode: 500 }]);
  expect(killed.probed()).toEqual([runId(saved[0]!)]);
  expect(await db.monitorState.findMany()).toEqual([before]);
  expect(await db.incident.count()).toBe(0);

  const other = startWorker(env);
  await vi.waitFor(async () => expect(await db.incident.count()).toBe(1), {
    timeout: 60_000,
    interval: 100,
  });

  expect(await db.incident.findMany()).toMatchObject([
    {
      monitorId,
      openedAt: firstFailure,
      cause: 'http_timeout',
      closedAt: null,
    },
  ]);
  expect(await db.monitorState.findMany()).toMatchObject([
    { status: 'down', lastScheduledAt: saved[0]!.scheduledAt },
  ]);
  // It used the saved result: no second probe, and the row is the same.
  expect(other.probed()).toEqual([]);
  expect(site.paths).toHaveLength(1);
  expect(await db.checkResult.findMany()).toEqual(saved);
  expect(await other.stop('SIGTERM')).toMatchObject({ code: 0 });
}, 90_000);

test('says at the start if it can not reach the internet', async () => {
  const worker = startWorker({
    DATABASE_URL: postgresUrl,
    REDIS_URL: redisUrl,
    // Nothing listens on port 1.
    ONLINE_CHECK_URLS: 'http://127.0.0.1:1/',
  });

  await vi.waitFor(
    () =>
      expect(worker.output()).toContain(
        'Vitals looks offline: no answer from 127.0.0.1:1.',
      ),
    { timeout: 10_000 },
  );
  // Checks that get an answer still count.
  await waitForResults();
  expect(await worker.stop('SIGTERM')).toMatchObject({ code: 0 });
}, 30_000);

test('two workers end the incident of a monitor that is paused while they run', async () => {
  const { id: monitorId } = await db.monitor.findFirstOrThrow();
  const openedAt = new Date(Date.now() - 60_000);
  // Only this one is checked, and its site hangs, so no result can change it.
  await db.monitor.updateMany({
    where: { id: { not: monitorId } },
    data: { isActive: false },
  });
  siteHangs = true;
  await db.incident.create({ data: { monitorId, openedAt, cause: 'timeout' } });
  await db.monitorState.create({
    data: { monitorId, status: 'down', lastScheduledAt: openedAt },
  });
  const env = { DATABASE_URL: postgresUrl, REDIS_URL: redisUrl };
  const both = [startWorker(env), startWorker(env)];
  await vi.waitFor(
    () => {
      for (const worker of both) {
        expect(worker.output()).toContain('Worker started.');
      }
    },
    { timeout: 10_000 },
  );

  await db.monitor.update({
    where: { id: monitorId },
    data: { isActive: false },
  });

  await vi.waitFor(async () => expect(await db.monitorState.count()).toBe(0), {
    timeout: 15_000,
    interval: 100,
  });
  expect(await db.incident.findMany()).toMatchObject([
    { monitorId, closeReason: 'paused' },
  ]);
  const stopped = await Promise.all(both.map((w) => w.stop('SIGTERM')));
  expect(stopped.map(({ code }) => code)).toEqual([0, 0]);
  for (const worker of both) expect(worker.output()).not.toMatch(FAILURE);
}, 40_000);

test('reports a bot token with a wrong format without showing it', async () => {
  const worker = startWorker(
    {
      DATABASE_URL: postgresUrl,
      REDIS_URL: redisUrl,
      TELEGRAM_BOT_TOKEN: '123456789:made-up-but-too-short',
      TELEGRAM_API_URL: 'http://127.0.0.1:1',
    },
    REAL_WORKER,
  );

  expect(await worker.exitCode()).toBe(1);
  await vi.waitFor(() =>
    expect(worker.output()).toBe(
      'TELEGRAM_BOT_TOKEN does not have the format of a bot token.\n',
    ),
  );
}, 15_000);

/** Stores a "down" message for an open incident of the first monitor. */
async function addMessage(): Promise<void> {
  const { id: monitorId } = await db.monitor.findFirstOrThrow();
  await db.incident.create({
    data: {
      monitorId,
      openedAt: new Date(),
      cause: 'tcp_timeout',
      notifications: {
        create: { kind: 'down', chatId: '42', text: 'DOWN: x' },
      },
    },
  });
}

test('killed after Telegram accepted a message, but before that is saved: it is sent twice', async () => {
  const telegram = await startFakeTelegram();
  const accept = telegram.answer;
  const env = {
    DATABASE_URL: postgresUrl,
    REDIS_URL: redisUrl,
    TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
    TELEGRAM_API_URL: telegram.apiUrl,
  };
  const release = Promise.withResolvers<void>();
  let holder: Promise<void> | undefined;
  try {
    await addMessage();
    // Telegram accepts it, but by then the test holds the message's row. So
    // the worker knows that it was sent, and can't save it.
    telegram.answer = (response, request) => {
      const locked = Promise.withResolvers<void>();
      holder = db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM notifications FOR UPDATE`;
          locked.resolve();
          await release.promise;
        },
        { timeout: 30_000 },
      );
      void locked.promise.then(() => accept(response, request));
    };
    const killed = startWorker(env);
    await waitForBlocked(1);
    await killed.stop('SIGKILL');
    // Postgres doesn't notice that the worker is gone while its update waits
    // for the lock, and would still run it. So the test ends that session.
    await db.$queryRaw`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database()
        AND cardinality(pg_blocking_pids(pid)) > 0`;
    await waitForBlocked(0);
    release.resolve();
    await holder;
    telegram.answer = accept;

    const [message] = await db.notification.findMany();
    expect(message).toMatchObject({ attempts: 1, sentAt: null });
    expect(telegram.requests).toHaveLength(1);
    // Nobody else takes it for a minute. The test doesn't wait that long.
    const claimedFor = message!.nextAttemptAt.getTime() - Date.now();
    expect(claimedFor).toBeGreaterThan(30_000);
    await db.notification.updateMany({ data: { nextAttemptAt: new Date() } });

    const other = startWorker(env);
    await vi.waitFor(
      async () =>
        expect(await db.notification.findMany()).toMatchObject([
          { attempts: 2, sentAt: expect.any(Date) as Date },
        ]),
      { timeout: 10_000, interval: 50 },
    );
    expect(telegram.requests).toHaveLength(2);
    expect(telegram.requests[1]).toEqual(telegram.requests[0]);
    expect(killed.output() + other.output()).not.toContain(FAKE_TOKEN);
    expect(await other.stop('SIGTERM')).toMatchObject({ code: 0 });
  } finally {
    release.resolve();
    telegram.close();
  }
}, 40_000);

test('a token that Telegram rejects does not stop checks and incidents', async () => {
  const telegram = await startFakeTelegram();
  telegram.answer = reply(401, { ok: false, description: FAKE_TOKEN });
  try {
    await db.user.updateMany({ data: { telegramChatId: '42' } });
    // Every monitor has failed once. The next check says 500.
    const site = await startHttpServer((_request, response) => {
      response.writeHead(500).end();
    });
    ownSites.push(site);
    await db.monitor.updateMany({
      data: { target: `http://127.0.0.1:${site.port}/` },
    });
    const since = new Date(Date.now() - 1000);
    await db.monitorState.createMany({
      data: (await db.monitor.findMany()).map(({ id }) => ({
        monitorId: id,
        status: 'suspect' as const,
        since,
        reason: 'http_status',
        lastScheduledAt: since,
      })),
    });
    const worker = startWorker({
      DATABASE_URL: postgresUrl,
      REDIS_URL: redisUrl,
      TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
      TELEGRAM_API_URL: telegram.apiUrl,
    });

    await vi.waitFor(() => expect(telegram.requests).not.toHaveLength(0), {
      timeout: 15_000,
    });
    // It goes on: more results, more incidents, and all their messages wait.
    const before = await db.incident.count();
    await waitForResults();
    await vi.waitFor(async () =>
      expect(await db.incident.count()).toBeGreaterThan(before),
    );
    // Stopped first, because it opens more incidents between two counts.
    expect(await worker.stop('SIGTERM')).toMatchObject({ code: 0 });
    const incidents = await db.incident.count();
    expect(
      await db.notification.count({ where: { sentAt: null, failedAt: null } }),
    ).toBe(incidents);
    expect(await db.notification.count()).toBe(incidents);
    expect(worker.output()).toContain(
      "Alerts can't be sent, trying again: Telegram does not know this bot token (HTTP 401)",
    );
    expect(worker.output()).not.toContain(FAKE_TOKEN);
  } finally {
    telegram.close();
  }
}, 40_000);

test('stopping lets a message finish that is being sent', async () => {
  const telegram = await startFakeTelegram();
  const accept = telegram.answer;
  telegram.answer = (response, request) =>
    setTimeout(() => accept(response, request), 2000);
  try {
    await addMessage();
    const worker = startWorker({
      DATABASE_URL: postgresUrl,
      REDIS_URL: redisUrl,
      TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
      TELEGRAM_API_URL: telegram.apiUrl,
    });
    await vi.waitFor(() => expect(telegram.requests).toHaveLength(1), {
      timeout: 10_000,
    });

    const { code, ms } = await worker.stop('SIGTERM');

    expect(code).toBe(0);
    expect(ms).toBeLessThan(10_000);
    expect(await db.notification.findMany()).toMatchObject([
      { attempts: 1, sentAt: expect.any(Date) as Date },
    ]);
  } finally {
    telegram.close();
  }
}, 30_000);

test('the worker gives each address of Telegram 2 s to connect', async () => {
  const telegram = await startFakeTelegram();
  const preload = new URL('../test/print-connect-time.ts', import.meta.url);
  try {
    await addMessage();
    const worker = startWorker({
      DATABASE_URL: postgresUrl,
      REDIS_URL: redisUrl,
      TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
      TELEGRAM_API_URL: telegram.apiUrl,
      NODE_OPTIONS: `--import=${preload.href}`,
    });
    await vi.waitFor(() => expect(telegram.requests).toHaveLength(1), {
      timeout: 10_000,
    });

    expect(worker.output()).toContain('fetch with 2000 ms per address');
    expect(await worker.stop('SIGTERM')).toMatchObject({ code: 0 });
  } finally {
    telegram.close();
  }
}, 20_000);

test('without a bot token it says that alerts are off', async () => {
  await addMessage();
  const worker = startWorker({
    DATABASE_URL: postgresUrl,
    REDIS_URL: redisUrl,
  });
  await waitForResults();

  expect(worker.output()).toContain('so alerts are off.');
  expect(worker.output()).toContain('OWN_ADDRESSES is not set');
  expect(await db.notification.findMany()).toMatchObject([{ attempts: 0 }]);
  expect(await worker.stop('SIGTERM')).toMatchObject({ code: 0 });
}, 20_000);

/** A site that gives these answers in turn, and then the last one again. */
async function startScriptedSite(answers: number[]) {
  /** When each request arrived. */
  const times: number[] = [];
  const site = await startHttpServer((_request, response) => {
    times.push(Date.now());
    response.writeHead(answers[times.length - 1] ?? answers.at(-1)!).end();
  });
  ownSites.push(site);
  return { target: `http://127.0.0.1:${site.port}/`, times };
}

const utc = (time: Date) =>
  `${time.toISOString().slice(0, 19).replace('T', ' ')} UTC`;

// The whole path with real times: scheduler, probe, re-check, incident,
// message. What a site answers depends on how often it was asked, not on the
// time, so a slow machine sees the same outage, only later.
test('a blip, an outage, its recovery and a flapping site', async () => {
  const telegram = await startFakeTelegram();
  try {
    await db.monitor.deleteMany();
    const { id: userId } = await db.user.findFirstOrThrow();
    await db.user.update({
      where: { id: userId },
      data: { telegramChatId: '42' },
    });
    const sites = {
      Blip: await startScriptedSite([500, 200]),
      Shop: await startScriptedSite([500, 500, 200]),
      // Down, up for one check, and down again.
      Flappy: await startScriptedSite([500, 500, 200, 500]),
    };
    // All are due in about 5 s, and then every 30 s.
    const dueAt = (Math.floor(Date.now() / 1000) + 5) % 30;
    const names = Object.keys(sites) as (keyof typeof sites)[];
    const ids = { Blip: 0, Shop: 0, Flappy: 0 };
    for (const [i, name] of names.entries()) {
      ids[name] = 30 * (i + 1) + dueAt;
      await db.monitor.create({
        data: {
          id: ids[name],
          userId,
          name,
          type: 'http',
          target: sites[name].target,
          intervalSeconds: 30,
        },
      });
    }
    // Flappy had an outage that ended a minute ago.
    const startedAt = Date.now();
    const ago = (seconds: number) => new Date(startedAt - seconds * 1000);
    const { id: earlier } = await db.incident.create({
      data: {
        monitorId: ids.Flappy,
        openedAt: ago(120),
        closedAt: ago(60),
        cause: 'http_status',
        closeReason: 'recovered',
      },
    });
    await db.monitorState.create({
      data: {
        monitorId: ids.Flappy,
        status: 'up',
        lastScheduledAt: ago(30),
        lastClosedAt: ago(60),
      },
    });

    const worker = startWorker({
      DATABASE_URL: postgresUrl,
      REDIS_URL: redisUrl,
      TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
      TELEGRAM_API_URL: telegram.apiUrl,
    });

    const resultsOf = (monitorId: number) =>
      db.checkResult.findMany({
        where: { monitorId },
        orderBy: { scheduledAt: 'asc' },
      });
    // Until each site gave all its answers, and the last one was applied. A
    // message is stored with that, so after it none can be on its way there.
    await vi.waitFor(
      async () => {
        for (const [name, count] of [
          ['Blip', 3],
          ['Shop', 4],
          ['Flappy', 4],
        ] as const) {
          const results = await resultsOf(ids[name]);
          expect(results.length, name).toBeGreaterThanOrEqual(count);
          expect(
            await db.monitorState.findUnique({
              where: { monitorId: ids[name] },
            }),
            name,
          ).toMatchObject({ lastScheduledAt: results.at(-1)!.scheduledAt });
        }
        expect(await db.notification.count({ where: { sentAt: null } })).toBe(
          0,
        );
      },
      { timeout: 180_000, interval: 100 },
    );
    expect(await worker.stop('SIGTERM')).toMatchObject({ code: 0 });

    // One incident for each outage, and none for the blip.
    const incidents = await db.incident.findMany({
      where: { id: { not: earlier } },
    });
    expect(incidents).toHaveLength(2);
    const shop = incidents.find(({ monitorId }) => monitorId === ids.Shop)!;
    const flappy = incidents.find(({ monitorId }) => monitorId === ids.Flappy)!;
    expect(shop).toMatchObject({
      cause: 'http_status',
      closeReason: 'recovered',
    });
    expect(flappy).toMatchObject({ cause: 'http_status', closedAt: null });

    // It began at the first failure and ended at the first success, not at the
    // re-checks that confirmed them. Compared with the saved results, and with
    // what the site saw: a check starts just before its request arrives.
    const shopResults = await resultsOf(ids.Shop);
    expect(shopResults.slice(0, 4).map(({ ok }) => ok)).toEqual([
      false,
      false,
      true,
      true,
    ]);
    const closedAt = shop.closedAt!;
    expect(shop.openedAt).toEqual(shopResults[0]!.startedAt);
    expect(closedAt).toEqual(shopResults[2]!.startedAt);
    const [failed, failedAgain, worked] = sites.Shop.times;
    expect(shop.openedAt.getTime()).toBeGreaterThanOrEqual(startedAt);
    expect(shop.openedAt.getTime()).toBeLessThanOrEqual(failed!);
    expect(closedAt.getTime()).toBeGreaterThan(failedAgain!);
    expect(closedAt.getTime()).toBeLessThanOrEqual(worked!);

    // Exactly these messages, and each one once.
    const received = telegram.requests.map(({ path, body }) => {
      expect(path).toBe(`/bot${FAKE_TOKEN}/sendMessage`);
      const { chat_id, text } = body as { chat_id: string; text: string };
      expect(chat_id).toBe('42');
      return text;
    });
    const seconds = Math.round(
      (closedAt.getTime() - shop.openedAt.getTime()) / 1000,
    );
    const lasted = [
      [Math.floor(seconds / 60), 'min'],
      [seconds % 60, 's'],
    ]
      .filter(([count]) => count !== 0)
      .map((part) => part.join(' '))
      .join(' ');
    expect(received.filter((text) => text.includes('Shop'))).toEqual([
      'DOWN: Shop (127.0.0.1)\n' +
        'Reason: the site answered with an error\n' +
        `Since: ${utc(shop.openedAt)}`,
      'BACK UP: Shop (127.0.0.1)\n' +
        `The outage lasted ${lasted}.\n` +
        `From: ${utc(shop.openedAt)}\n` +
        `To: ${utc(closedAt)}`,
    ]);
    expect(received.filter((text) => text.includes('Flappy'))).toEqual([
      'DOWN AGAIN: Flappy (127.0.0.1)\n' +
        'Reason: the site answered with an error\n' +
        `Since: ${utc(flappy.openedAt)}\n` +
        'It keeps going up and down. The next message comes once it has ' +
        'stayed up for 10 minutes.',
    ]);
    expect(received).toHaveLength(3);

    expect(worker.output()).not.toContain(FAKE_TOKEN);
    expect(worker.output()).not.toContain(FAKE_TOKEN.split(':')[1]);
    expect(worker.output()).not.toMatch(FAILURE);
  } finally {
    telegram.close();
  }
}, 200_000);
