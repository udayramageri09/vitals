import { expect, test } from 'vitest';
import { checkTestRedisUrl } from './redis-url.ts';

test.each(['localhost', '127.0.0.1', '[::1]'])(
  'accepts the test database on %s',
  (host) => {
    const url = `redis://${host}:6379/15`;
    expect(checkTestRedisUrl(url)).toBe(url);
  },
);

test.each([undefined, ''])('rejects a missing URL (%j)', (value) => {
  expect(() => checkTestRedisUrl(value)).toThrow('is not set');
});

test.each(['127.0.0.1', 'postgresql://localhost/15', 'rediss://localhost/15'])(
  'rejects %s, which is not a redis:// URL',
  (value) => {
    expect(() => checkTestRedisUrl(value)).toThrow(
      /not a valid URL|must start/,
    );
  },
);

test.each(['redis.example.com', '10.0.0.5', 'localhost.example.com', ''])(
  'rejects host "%s"',
  (host) => {
    expect(() => checkTestRedisUrl(`redis://${host}/15`)).toThrow(
      'refusing to use host',
    );
  },
);

test.each(['db=0', 'host=redis.example.com'])(
  'rejects the query parameter %s',
  (query) => {
    expect(() => checkTestRedisUrl(`redis://localhost/15?${query}`)).toThrow(
      'must not have query parameters',
    );
  },
);

test.each(['', '/', '/0', '/1', '/14', '/150', '/015', '/15/', '/15/0'])(
  'rejects database path "%s"',
  (path) => {
    expect(() => checkTestRedisUrl(`redis://localhost:6379${path}`)).toThrow(
      'refusing to use database',
    );
  },
);

test('error messages do not reveal the password', () => {
  const url = 'redis://user:hunter2@localhost:6379/0';
  expect(() => checkTestRedisUrl(url)).toThrow(/^(?!.*hunter2)/);
});
