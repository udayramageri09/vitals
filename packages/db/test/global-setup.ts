import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDb } from '../src/index.ts';
import { testTarget, type TestTarget } from './test-url.ts';

const run = promisify(execFile);
const packageDir = fileURLToPath(new URL('..', import.meta.url));

/** Drops the test database if it exists and creates it empty. */
export async function recreateDatabase(target: TestTarget): Promise<void> {
  // Postgres can't drop the database you are connected to, so connect to
  // the built-in "postgres" one on the same server.
  const adminUrl = new URL(target.url);
  adminUrl.pathname = '/postgres';
  const admin = createDb(adminUrl.href);
  try {
    // FORCE closes connections left open by an earlier run or a DB viewer.
    await admin.$executeRawUnsafe(
      `DROP DATABASE IF EXISTS "${target.database}" WITH (FORCE)`,
    );
    await admin.$executeRawUnsafe(`CREATE DATABASE "${target.database}"`);
  } finally {
    await admin.$disconnect();
  }
}

/** Vitest runs this once, before any database test. */
export default async function setup(): Promise<void> {
  const target = testTarget();
  await recreateDatabase(target);
  // prisma.config.ts reads DATABASE_URL. For this one command it is the
  // test URL that passed the check above.
  await run('npx', ['--no-install', 'prisma', 'migrate', 'deploy'], {
    cwd: packageDir,
    env: { ...process.env, DATABASE_URL: target.url },
  });
}
