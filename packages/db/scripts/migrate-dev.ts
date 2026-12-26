import { spawnSync } from 'node:child_process';
import { maintainPartitions } from '../src/index.ts';
import { databaseLabel } from '../src/database-label.ts';

const url = process.env.DATABASE_URL;
const args = process.argv.slice(2);

// Development only: production and CI use `prisma migrate deploy`.
try {
  console.log(`Migrating ${databaseLabel(url)}`);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

const { status } = spawnSync(
  'npx',
  ['--no-install', 'prisma', 'migrate', 'dev', ...args],
  { stdio: 'inherit' },
);
if (status !== 0) process.exit(status ?? 1);

// A new check_results table accepts no rows until it has partitions. With
// --create-only nothing was applied, so the table may not exist yet.
if (!args.includes('--create-only')) {
  const { ok } = await maintainPartitions(url!);
  process.exit(ok ? 0 : 1);
}
