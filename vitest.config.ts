import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { defineConfig } from 'vitest/config';

// Take only the test values from .env, not the whole file: tests must never
// see the dev URLs. A value already in the environment wins, as in CI.
const envFile = new URL('.env', import.meta.url);
const fromFile = existsSync(envFile)
  ? parseEnv(readFileSync(envFile, 'utf8'))
  : {};
for (const name of ['TEST_DATABASE_URL', 'TEST_REDIS_URL']) {
  const value = process.env[name] || fromFile[name];
  if (value) process.env[name] = value;
}
// Also remove any that were exported in the shell.
delete process.env.DATABASE_URL;
delete process.env.REDIS_URL;

const ignored = ['**/node_modules/**', '**/dist/**', '**/.next/**'];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['**/*.test.ts'],
          exclude: [...ignored, '**/*.db.test.ts'],
        },
      },
      {
        test: {
          name: 'db',
          include: ['**/*.db.test.ts'],
          exclude: ignored,
          globalSetup: 'packages/db/test/global-setup.ts',
          // The files share one Postgres and one Redis database, so run
          // them one at a time.
          fileParallelism: false,
        },
      },
    ],
  },
});
