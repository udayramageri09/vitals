import { createDb } from '../src/index.ts';
import { runPrisma } from './prisma.ts';
import { testTarget, type TestTarget } from './test-url.ts';

/** Drops the test database if it exists and creates it empty. */
export async function recreateDatabase(target: TestTarget): Promise<void> {
  await dropDatabase(target);
  await runOnServer(target, `CREATE DATABASE "${target.database}"`);
}

export async function dropDatabase(target: TestTarget): Promise<void> {
  // FORCE closes connections left open by an earlier run or a DB viewer.
  await runOnServer(
    target,
    `DROP DATABASE IF EXISTS "${target.database}" WITH (FORCE)`,
  );
}

async function runOnServer(target: TestTarget, sql: string): Promise<void> {
  // Postgres can't drop the database you are connected to, so connect to
  // the built-in "postgres" one on the same server.
  const adminUrl = new URL(target.url);
  adminUrl.pathname = '/postgres';
  const admin = createDb(adminUrl.href);
  try {
    await admin.$executeRawUnsafe(sql);
  } finally {
    await admin.$disconnect();
  }
}

/** Vitest runs this once, before any database test. */
export default async function setup(): Promise<void> {
  const target = testTarget();
  await recreateDatabase(target);
  await runPrisma(['migrate', 'deploy'], target);
}
