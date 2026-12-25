import { expect, test } from 'vitest';
import { checkBenchRedisUrl, checkBenchUrl } from './bench-url.ts';

test('accepts vitals_bench on this machine', () => {
  const url = 'postgresql://user:password@127.0.0.1:5434/vitals_bench';
  expect(checkBenchUrl(url)).toEqual({ url, database: 'vitals_bench' });
});

test.each([
  'vitals',
  'vitals_test',
  'postgres',
  'vitals_bench2',
  'my_vitals_bench',
  'Vitals_bench',
  '',
])('rejects database name "%s"', (name) => {
  expect(() =>
    checkBenchUrl(`postgresql://user:password@127.0.0.1:5434/${name}`),
  ).toThrow('BENCH_DATABASE_URL: refusing to use database');
});

test.each(['db.example.com', '10.0.0.5', ''])('rejects host "%s"', (host) => {
  expect(() => checkBenchUrl(`postgresql://${host}/vitals_bench`)).toThrow(
    'BENCH_DATABASE_URL: refusing to use host',
  );
});

test.each(['host=db.example.com', 'port=5432'])(
  'rejects the query parameter %s',
  (query) => {
    expect(() =>
      checkBenchUrl(`postgresql://127.0.0.1:5434/vitals_bench?${query}`),
    ).toThrow('must not have query parameters');
  },
);

test('rejects a missing URL', () => {
  expect(() => checkBenchUrl(undefined)).toThrow(
    'BENCH_DATABASE_URL is not set',
  );
});

test('accepts only Redis database 14 on this machine', () => {
  const url = 'redis://127.0.0.1:6379/14';
  expect(checkBenchRedisUrl(url)).toBe(url);
  for (const database of ['', '/0', '/15']) {
    expect(() =>
      checkBenchRedisUrl(`redis://127.0.0.1:6379${database}`),
    ).toThrow('BENCH_REDIS_URL: refusing to use database');
  }
  expect(() => checkBenchRedisUrl('redis://10.0.0.5/14')).toThrow(
    'refusing to use host',
  );
});
