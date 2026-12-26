import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { workerEnv } from '../test/worker-env.ts';
import { DEFAULT_ONLINE_URLS } from './config.ts';

// Tests and benchmarks must not contact outside addresses.
const root = fileURLToPath(new URL('../../..', import.meta.url));
const urls = { DATABASE_URL: 'postgresql://x', REDIS_URL: 'redis://x' };

test('a worker with the default sites is not started', () => {
  expect(() => workerEnv(urls)).toThrow('Refusing to start a worker');
  for (const url of DEFAULT_ONLINE_URLS) {
    expect(() =>
      workerEnv({ ...urls, ONLINE_CHECK_URLS: `http://127.0.0.1:1/,${url}` }),
    ).toThrow(new URL(url).hostname);
  }
});

test('a worker with a token needs a local Telegram', () => {
  const settings = {
    ...urls,
    ONLINE_CHECK_URLS: 'http://127.0.0.1:1/',
    TELEGRAM_BOT_TOKEN: 'x',
  };
  expect(() => workerEnv(settings)).toThrow('api.telegram.org');
  const TELEGRAM_API_URL = 'http://127.0.0.1:1';
  expect(() => workerEnv({ ...settings, TELEGRAM_API_URL })).not.toThrow();
});

test('a worker with a local site is started', () => {
  const ONLINE_CHECK_URLS = 'http://127.0.0.1:1/';
  expect(workerEnv({ ...urls, ONLINE_CHECK_URLS })).toMatchObject({
    ONLINE_CHECK_URLS,
  });
});

test('every test and benchmark starts its workers with that check', () => {
  const files = globSync(['apps/worker/**/*.test.ts', 'benchmarks/*.ts'], {
    cwd: root,
    exclude: (name) => name.includes('node_modules'),
  }).map((name) => ({ name, code: readFileSync(`${root}/${name}`, 'utf8') }));
  const starters = files.filter(({ code }) => /\bspawn\(/.test(code));

  expect(starters.map(({ name }) => name).sort()).toEqual([
    'apps/worker/src/index.db.test.ts',
    'apps/worker/src/telegram-link.db.test.ts',
    'benchmarks/checks.ts',
    'benchmarks/scheduler.ts',
  ]);
  for (const { name, code } of starters) {
    const count = (pattern: RegExp) => code.match(pattern)?.length ?? 0;
    expect(count(/\benv: workerEnv\(/g), name).toBe(count(/\bspawn\(/g));
  }
});
