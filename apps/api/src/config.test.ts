import { expect, test } from 'vitest';
import { readConfig } from './config.ts';

const DATABASE_URL = 'postgresql://user:hunter2@127.0.0.1:5432/vitals';

test('only the database URL is required, and only this machine can connect', () => {
  expect(readConfig({ DATABASE_URL })).toEqual({
    databaseUrl: DATABASE_URL,
    host: '127.0.0.1',
    port: 3001,
  });
});

test.each([
  ['DATABASE_URL', undefined],
  ['DATABASE_URL', 'user:hunter2@localhost/vitals'],
  ['API_PORT', '70000'],
  ['API_PORT', 'hunter2'],
])('a wrong %s (%s) is named, but not shown', (name, value) => {
  const read = () => readConfig({ DATABASE_URL, [name]: value });

  expect(read).toThrow(name);
  expect(read).not.toThrow('hunter2');
});
