import { expect, test } from 'vitest';
import { checkTestUrl } from './test-url.ts';

test.each(['localhost', '127.0.0.1', '[::1]'])(
  'accepts a test database on %s',
  (host) => {
    const url = `postgresql://user:password@${host}:5434/vitals_test`;
    expect(checkTestUrl(url)).toEqual({ url, database: 'vitals_test' });
  },
);

test.each([undefined, ''])('rejects a missing URL (%j)', (value) => {
  expect(() => checkTestUrl(value)).toThrow('is not set');
});

test.each(['vitals_test', 'mysql://localhost/vitals_test'])(
  'rejects %s, which is not a Postgres URL',
  (value) => {
    expect(() => checkTestUrl(value)).toThrow(/not a valid URL|must start/);
  },
);

test.each(['db.example.com', '10.0.0.5', 'localhost.example.com', ''])(
  'rejects host "%s"',
  (host) => {
    expect(() => checkTestUrl(`postgresql://${host}/vitals_test`)).toThrow(
      'Refusing to run tests on host',
    );
  },
);

test.each(['host=db.example.com', 'host=/var/run/postgresql', 'port=5432'])(
  'rejects the query parameter %s',
  (query) => {
    const url = `postgresql://localhost:5434/vitals_test?${query}`;
    expect(() => checkTestUrl(url)).toThrow('must not have query parameters');
  },
);

test.each([
  'vitals',
  'vitals_test2',
  'vitals_test_old',
  '_test',
  'Vitals_test',
  'vitals-test',
  'vitals%5Ftest',
  'vitals"; drop database vitals; --_test',
  'vitals/other_test',
  '',
])('rejects database name "%s"', (name) => {
  expect(() => checkTestUrl(`postgresql://localhost:5434/${name}`)).toThrow(
    'Refusing to run tests on database',
  );
});

test('error messages do not reveal the password', () => {
  const url = 'postgresql://user:hunter2@localhost:5434/vitals';
  expect(() => checkTestUrl(url)).toThrow(/^(?!.*hunter2)/);
});
