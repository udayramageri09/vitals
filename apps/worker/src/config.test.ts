import { expect, test } from 'vitest';
import { readConfig } from './config.ts';

const good = {
  DATABASE_URL: 'postgresql://user:hunter2@localhost:5434/vitals',
  REDIS_URL: 'redis://localhost:6379/0',
};

test('reads both URLs', () => {
  expect(readConfig(good)).toEqual({
    databaseUrl: good.DATABASE_URL,
    redisUrl: good.REDIS_URL,
  });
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
