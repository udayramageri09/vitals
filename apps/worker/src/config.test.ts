import { expect, test } from 'vitest';
import { DEFAULT_ONLINE_URLS, readConfig } from './config.ts';

const good = {
  DATABASE_URL: 'postgresql://user:hunter2@localhost:5434/vitals',
  REDIS_URL: 'redis://localhost:6379/0',
};

test('reads both URLs, and has defaults for the rest', () => {
  expect(readConfig(good)).toEqual({
    databaseUrl: good.DATABASE_URL,
    redisUrl: good.REDIS_URL,
    checkConcurrency: 50,
    logChecks: false,
    onlineUrls: DEFAULT_ONLINE_URLS,
  });
});

test.each([
  ['0', 0],
  ['200', 200],
])('reads CHECK_CONCURRENCY %s', (value, checkConcurrency) => {
  expect(readConfig({ ...good, CHECK_CONCURRENCY: value })).toMatchObject({
    checkConcurrency,
  });
});

test.each(['-1', '1.5', 'many', '1000'])(
  'rejects CHECK_CONCURRENCY %s',
  (value) => {
    expect(() => readConfig({ ...good, CHECK_CONCURRENCY: value })).toThrow(
      'CHECK_CONCURRENCY must be a whole number',
    );
  },
);

test('LOG_CHECKS=1 turns the check log on', () => {
  expect(readConfig({ ...good, LOG_CHECKS: '1' }).logChecks).toBe(true);
});

test.each(['DATABASE_URL', 'REDIS_URL'])('rejects a missing %s', (name) => {
  expect(() => readConfig({ ...good, [name]: '' })).toThrow(
    `${name} is not set`,
  );
});

test.each([
  ['DATABASE_URL', 'user:hunter2@localhost/vitals'],
  ['DATABASE_URL', 'mysql://user:hunter2@localhost/vitals'],
  ['REDIS_URL', 'localhost'],
  ['REDIS_URL', 'http://:hunter2@localhost'],
])('rejects a wrong %s without showing it', (name, value) => {
  const read = () => readConfig({ ...good, [name]: value });
  expect(read).toThrow(`${name} must be a URL`);
  expect(read).toThrow(/^(?!.*hunter2)/);
});

test('ONLINE_CHECK_URLS replaces the default sites', () => {
  const ONLINE_CHECK_URLS = 'https://a.test/, http://127.0.0.1:8080/';
  expect(readConfig({ ...good, ONLINE_CHECK_URLS }).onlineUrls).toEqual([
    'https://a.test/',
    'http://127.0.0.1:8080/',
  ]);
});

test.each(['a.test', 'ftp://a.test/', 'https://a.test/,'])(
  'rejects ONLINE_CHECK_URLS %s',
  (value) => {
    expect(() => readConfig({ ...good, ONLINE_CHECK_URLS: value })).toThrow(
      'ONLINE_CHECK_URLS must be',
    );
  },
);
