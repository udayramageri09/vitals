import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { defineConfig } from 'vitest/config';

// Take one value from .env, not the whole file: tests must never see the
// dev DATABASE_URL. A value already in the environment wins, as in CI.
const envFile = new URL('.env', import.meta.url);
if (!process.env.TEST_DATABASE_URL && existsSync(envFile)) {
  const { TEST_DATABASE_URL } = parseEnv(readFileSync(envFile, 'utf8'));
  if (TEST_DATABASE_URL) process.env.TEST_DATABASE_URL = TEST_DATABASE_URL;
}
// Also remove one that was exported in the shell.
delete process.env.DATABASE_URL;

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
          // The files share one database, so run them one at a time.
          fileParallelism: false,
        },
      },
    ],
  },
});
