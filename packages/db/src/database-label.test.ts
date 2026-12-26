import { expect, test } from 'vitest';
import { databaseLabel } from './database-label.ts';

test('shows the host and database name, not the user or password', () => {
  expect(databaseLabel('postgresql://me:hunter2@127.0.0.1:5434/vitals')).toBe(
    'database "vitals" on 127.0.0.1:5434',
  );
});

test('shows the host that a query parameter switches to', () => {
  expect(
    databaseLabel('postgresql://me:hunter2@localhost/vitals?host=db.internal'),
  ).toBe('database "vitals" on db.internal');
});

test('fails when the URL is missing', () => {
  expect(() => databaseLabel(undefined)).toThrow('is not set');
});

test.each(['me:hunter2@localhost/vitals', 'postgresql://me:hunter2@:x/'])(
  'does not reveal the password in a malformed URL (%s)',
  (value) => {
    expect(() => databaseLabel(value)).toThrow(
      /^DATABASE_URL must be a URL like postgresql:\/\/\.\.\.$/,
    );
  },
);
