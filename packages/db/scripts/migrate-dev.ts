import { spawnSync } from 'node:child_process';
import { databaseLabel } from './database-label.ts';

// Development only: production and CI use `prisma migrate deploy`.
try {
  console.log(`Migrating ${databaseLabel(process.env.DATABASE_URL)}`);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

const { status } = spawnSync(
  'npx',
  ['--no-install', 'prisma', 'migrate', 'dev', ...process.argv.slice(2)],
  { stdio: 'inherit' },
);
process.exit(status ?? 1);
