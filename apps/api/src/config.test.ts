import { expect, test } from 'vitest';
import { readConfig } from './config.ts';

const DATABASE_URL = 'postgresql://user:hunter2@127.0.0.1:5432/vitals';

test('only the database URL is required, and only this machine can connect', () => {
  expect(readConfig({ DATABASE_URL })).toEqual({
    databaseUrl: DATABASE_URL,
    host: '127.0.0.1',
    port: 3001,
    publicOrigin: 'http://localhost:3001',
  });
});

test.each([
  ['DATABASE_URL', undefined],
  ['DATABASE_URL', 'user:hunter2@localhost/vitals'],
  ['API_PORT', '70000'],
  ['API_PORT', 'hunter2'],
  ['PUBLIC_URL', 'hunter2'],
  ['PUBLIC_URL', 'http://hunter2.example'],
  ['PUBLIC_URL', 'https://user:hunter2@example.com'],
  ['PUBLIC_URL', 'https://example.com/hunter2'],
])('a wrong %s (%s) is named, but not shown', (name, value) => {
  const read = () => readConfig({ DATABASE_URL, [name]: value });

  expect(read).toThrow(name);
  expect(read).not.toThrow('hunter2');
});

test('PUBLIC_URL may end with a slash', () => {
  const env = { DATABASE_URL, PUBLIC_URL: 'https://Example.com/' };

  expect(readConfig(env).publicOrigin).toBe('https://example.com');
});
