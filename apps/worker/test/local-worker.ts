import { isLoopback } from '../src/config.ts';
import { runWorker } from '../src/run-worker.ts';
import { localProbe } from './local-probe.ts';

// The worker for tests and benchmarks, whose sites are on this machine. It must
// never run in production, so it refuses a database anywhere else. A missing
// or broken URL is left to the worker itself, which says what is wrong.
const url = URL.parse(process.env.DATABASE_URL ?? '');
// A host in the query replaces the one in the URL.
const host = url && (url.searchParams.get('host') ?? url.hostname);
if (host !== null && !isLoopback(host)) {
  console.error(
    'DATABASE_URL: the local worker only uses a database on this machine.',
  );
  process.exit(1);
}

runWorker({ probe: localProbe });
