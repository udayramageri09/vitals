import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDb } from '@vitals/db';
import { createApp } from './app.ts';
import { readConfig, type Config } from './config.ts';
import { errorType } from './errors.ts';

/**
 * Postgres allows 100. The worker uses up to 10, and one more for its partition
 * job, so both fit, with room for backups, migrations and a second worker.
 */
const MAX_DB_CONNECTIONS = 10;
const QUERY_TIMEOUT_MS = 5000;
/** The longest a caller may take to send a request, headers included. */
const REQUEST_MS = 15_000;
/** How long running requests may still take once the API stops. */
const GRACE_MS = 5000;
/** The longest a shutdown may take. After it, the process just ends. */
const SHUTDOWN_MS = 8000;

let config: Config;
try {
  config = readConfig(process.env);
} catch (error) {
  // These messages are our own.
  console.error((error as Error).message);
  process.exit(1);
}

const db = createDb(config.databaseUrl, {
  maxConnections: MAX_DB_CONNECTIONS,
  queryTimeoutMs: QUERY_TIMEOUT_MS,
});
const server = createServer(
  { requestTimeout: REQUEST_MS, headersTimeout: REQUEST_MS },
  createApp({ db, log: console, publicOrigin: config.publicOrigin }),
);
server.on('error', (error) => {
  console.error(`The API can't start: ${errorType(error)}`);
  process.exit(1);
});
server.listen(config.port, config.host, () => {
  const { port } = server.address() as AddressInfo;
  console.log(`API started on port ${port}.`);
});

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

async function stop(): Promise<void> {
  setTimeout(() => {
    console.error(`Not stopped after ${SHUTDOWN_MS / 1000} s, so exiting.`);
    process.exit(1);
  }, SHUTDOWN_MS).unref();
  // Takes no new connections, and waits for the requests that are running.
  const closed = new Promise((resolve) => server.close(resolve));
  const grace = setTimeout(() => server.closeAllConnections(), GRACE_MS);
  // Otherwise a connection stays open after its last reply, for a next request.
  const idle = setInterval(() => server.closeIdleConnections(), 50);
  await closed;
  clearTimeout(grace);
  clearInterval(idle);
  try {
    await db.$disconnect();
  } catch (error) {
    console.error(`Could not stop cleanly: ${errorType(error)}`);
    process.exit(1);
  }
  console.log('Stopped.');
  process.exit(0);
}
