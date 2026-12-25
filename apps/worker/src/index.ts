import { createDb, maintainPartitions } from '@vitals/db';
import { Redis } from 'ioredis';
import { readConfig, type Config } from './config.ts';
import { DueSet } from './due-set.ts';
import { describeError } from './loop.ts';
import { startPartitionJob } from './partition-job.ts';
import { createCheckQueue } from './queue.ts';
import { startScheduler } from './scheduler.ts';
import { loadActiveMonitors } from './sync.ts';

/** The longest a shutdown may take. After it, the process just ends. */
const SHUTDOWN_MS = 10_000;

let config: Config;
try {
  config = readConfig(process.env);
} catch (error) {
  console.error(describeError(error));
  process.exit(1);
}

// The only client for normal queries. The partition job opens one more
// connection while it runs, because its lock belongs to a connection.
const db = createDb(config.databaseUrl);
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
    await Promise.all([scheduler.stop(), partitions.stop()]);
    await queue.close();
    // quit() needs a connection. Without one there is nothing to finish.
    if (redis.status === 'ready') await redis.quit();
    else redis.disconnect();
    await db.$disconnect();
    console.log('Stopped.');
  } catch (error) {
    console.error(`Could not stop cleanly: ${describeError(error)}`);
    process.exit(1);
  }
}
