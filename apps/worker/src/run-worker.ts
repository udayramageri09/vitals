import { createDb, maintainPartitions } from '@vitals/db';
import type { ProbeInput, ProbeOptions, ProbeResult } from '@vitals/probe';
import { Redis } from 'ioredis';
import { startAlertSender } from './alert-sender.ts';
import { createCheckParts, startCheckWorker } from './check-worker.ts';
import { readConfig, type Config } from './config.ts';
import { allowSlowConnections } from './connect-time.ts';
import { DueSet, runId } from './due-set.ts';
import { describeError } from './loop.ts';
import { createOnlineTest } from './online.ts';
import { startPausedLoop } from './paused.ts';
import { startPartitionJob } from './partition-job.ts';
import { createCheckQueue } from './queue.ts';
import { startScheduler } from './scheduler.ts';
import { loadActiveMonitors } from './sync.ts';
import { createTelegram } from './telegram.ts';

/** The longest a shutdown may take. After it, the process just ends. */
const SHUTDOWN_MS = 10_000;
/** Postgres allows 100 by default, so several workers and the API fit. */
const MAX_DB_CONNECTIONS = 10;
/** A Postgres that stops replying must not hold up the checks for good. */
const QUERY_TIMEOUT_MS = 5000;

export interface WorkerOptions {
  /** Makes every check, also those of the online test. */
  probe: (
    input: ProbeInput,
    options: Pick<ProbeOptions, 'alsoBlocked'>,
  ) => Promise<ProbeResult>;
}

/** Runs the whole worker process, with the settings in process.env. */
export function runWorker(options: WorkerOptions): void {
  let config: Config;
  try {
    config = readConfig(process.env);
  } catch (error) {
    console.error(describeError(error));
    process.exit(1);
  }

  const probe = (input: ProbeInput) =>
    options.probe(input, { alsoBlocked: config.ownAddresses });
  if (config.ownAddresses.length === 0) {
    console.log(
      'OWN_ADDRESSES is not set, so checks can reach the public address of ' +
        'this server.',
    );
  }

  allowSlowConnections();

  // The only client for normal queries. The partition job opens one more
  // connection while it runs, because its lock belongs to a connection.
  const db = createDb(config.databaseUrl, {
    maxConnections: MAX_DB_CONNECTIONS,
    queryTimeoutMs: QUERY_TIMEOUT_MS,
  });
  const redis = new Redis(config.redisUrl, {
    // While Redis is down, fail each command at the next connection attempt
    // instead of holding it back. The loops try again.
    maxRetriesPerRequest: 0,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
    commandTimeout: 5000,
  });
  const queue = createCheckQueue(redis);
  // Without a listener, these would be printed at every attempt to reconnect.
  // The loops already log that they fail.
  redis.on('error', () => {});
  queue.on('error', () => {});

  const partitions = startPartitionJob(
    () => maintainPartitions(config.databaseUrl),
    console,
  );
  const scheduler = startScheduler({
    dueSet: new DueSet(redis),
    queue,
    load: () => loadActiveMonitors(db),
    canSchedule: () => partitions.todayReady(),
    log: console,
  });
  // After a restart, Redis may be empty or hold an older copy.
  redis.on('ready', () => scheduler.syncSoon());

  // BullMQ waits for new jobs on this one, so its commands may take long, and
  // they are held back while Redis is down.
  const jobsRedis = redis.duplicate({
    maxRetriesPerRequest: null,
    commandTimeout: undefined,
  });
  jobsRedis.on('error', () => {});
  const isOnline = createOnlineTest({
    urls: config.onlineUrls,
    probe,
    log: console,
  });
  const checks =
    config.checkConcurrency === 0
      ? null
      : startCheckWorker({
          connection: jobsRedis,
          parts: createCheckParts({
            db,
            redis,
            queue,
            probe,
            isOnline,
            alertsOn: config.telegram !== null,
            log: console,
            onProbe(run) {
              if (!config.logChecks) return;
              console.log(
                `${run.recheck ? 'Re-check' : 'Probe'} ${runId(run)}`,
              );
            },
          }),
          concurrency: config.checkConcurrency,
          log: console,
        });
  // Say it now if these sites can't be reached: no outage would be reported.
  if (checks) void isOnline();

  const paused = startPausedLoop(db, console);
  const alerts = config.telegram
    ? startAlertSender({
        db,
        telegram: createTelegram(config.telegram),
        log: console,
      })
    : null;
  if (!alerts) console.log('TELEGRAM_BOT_TOKEN is not set, so alerts are off.');

  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    // npm passes Ctrl+C on, so the same signal can arrive twice.
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      console.log(`Stopping (${signal}).`);
      void stop();
    });
  }
  console.log('Worker started.');

  async function stop(): Promise<void> {
    setTimeout(() => {
      console.error(`Not stopped after ${SHUTDOWN_MS / 1000} s, so exiting.`);
      process.exit(1);
    }, SHUTDOWN_MS).unref();
    try {
      await Promise.all([
        scheduler.stop(),
        partitions.stop(),
        paused.stop(),
        alerts?.stop(),
        checks?.stop(),
      ]);
      await queue.close();
      jobsRedis.disconnect(); // Every job is finished or given back.
      // quit() needs a connection. Without one there is nothing to finish.
      if (redis.status === 'ready') await redis.quit();
      else redis.disconnect();
      await db.$disconnect();
      console.log('Stopped.');
      // A probe that was cut off would keep the process alive until its limit.
      process.exit(0);
    } catch (error) {
      console.error(`Could not stop cleanly: ${describeError(error)}`);
      process.exit(1);
    }
  }
}
