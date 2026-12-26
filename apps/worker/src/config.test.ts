import { expect, test } from 'vitest';
import { readConfig } from './config.ts';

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
