import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { TestTarget } from './test-url.ts';

const run = promisify(execFile);
const packageDir = fileURLToPath(new URL('..', import.meta.url));

/** Runs a Prisma command on a test database and returns what it printed. */
export async function runPrisma(
  args: string[],
  target: TestTarget,
): Promise<string> {
  // prisma.config.ts reads DATABASE_URL. For this one command it is a test
  // URL that has passed the check in test-url.ts.
  const { stdout } = await run('npx', ['--no-install', 'prisma', ...args], {
    cwd: packageDir,
    env: { ...process.env, DATABASE_URL: target.url },
  });
  return stdout;
}

/** The SQL Prisma would run to make the database match schema.prisma. */
export function schemaDiff(target: TestTarget): Promise<string> {
  return runPrisma(
    [
      ...['migrate', 'diff', '--from-config-datasource'],
      ...['--to-schema', 'prisma/schema.prisma', '--script'],
    ],
    target,
  );
}
