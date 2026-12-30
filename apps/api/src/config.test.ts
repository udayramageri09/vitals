import { expect, test } from 'vitest';
import { readConfig } from './config.ts';

const DATABASE_URL = 'postgresql://user:hunter2@127.0.0.1:5432/vitals';
const REDIS_URL = 'redis://:hunter2@127.0.0.1:6379';
const REQUIRED = { DATABASE_URL, REDIS_URL };

test('only the two database URLs are required, and only this machine can connect', () => {
  expect(readConfig(REQUIRED)).toEqual({
    databaseUrl: DATABASE_URL,
    redisUrl: REDIS_URL,
    host: '127.0.0.1',
    port: 3001,
    publicOrigin: 'http://localhost:3001',
    trustedProxy: null,
    github: null,
    missingGitHub: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
    signUps: 'closed',
  });
});

test.each([
  ['DATABASE_URL', undefined],
  ['DATABASE_URL', 'user:hunter2@localhost/vitals'],
  ['REDIS_URL', undefined],
  ['REDIS_URL', 'http://:hunter2@localhost'],
  // These would let any caller fake its address.
  ['TRUSTED_PROXY', 'true'],
  ['TRUSTED_PROXY', '1'],
  ['TRUSTED_PROXY', 'loopback'],
  ['TRUSTED_PROXY', '0.0.0.0/0'],
  ['TRUSTED_PROXY', '10.0.0.0/7'],
  ['TRUSTED_PROXY', '10.0.0.0/33'],
  ['TRUSTED_PROXY', '10.0.0.0/255.0.0.0'],
  ['TRUSTED_PROXY', '10.0.0.0/8/8'],
  ['TRUSTED_PROXY', '10.0.0.1, 0.0.0.0/0'],
  ['TRUSTED_PROXY', '::/0'],
  ['TRUSTED_PROXY', '::/32'],
  ['TRUSTED_PROXY', '::ffff:0:0/96'],
  ['TRUSTED_PROXY', 'hunter2'],
  ['SIGN_UPS', 'yes'],
  ['SIGN_UPS', 'hunter2'],
  ['API_PORT', '70000'],
  ['API_PORT', 'hunter2'],
  ['PUBLIC_URL', 'hunter2'],
  ['PUBLIC_URL', 'http://hunter2.example'],
  ['PUBLIC_URL', 'https://user:hunter2@example.com'],
  ['PUBLIC_URL', 'https://example.com/hunter2'],
])('a wrong %s (%s) is named, but not shown', (name, value) => {
  const read = () => readConfig({ ...REQUIRED, [name]: value });

  expect(read).toThrow(name);
  expect(read).not.toThrow('hunter2');
});

test('PUBLIC_URL may end with a slash', () => {
  const env = { ...REQUIRED, PUBLIC_URL: 'https://Example.com/' };

  expect(readConfig(env).publicOrigin).toBe('https://example.com');
});

test.each(['172.20.0.5', '172.20.0.0/16', '::1', 'fd00:1::/64'])(
  'TRUSTED_PROXY may be %s',
  (value) => {
    const env = { ...REQUIRED, TRUSTED_PROXY: value };

    expect(readConfig(env).trustedProxy).toBe(value);
  },
);

test('the GitHub values are used only together', () => {
  const id = { GITHUB_CLIENT_ID: 'an-id' };
  const secret = { GITHUB_CLIENT_SECRET: 'hunter2' };
  const read = (env: object) => () => readConfig({ ...REQUIRED, ...env });

  expect(read({ ...id, ...secret, SIGN_UPS: 'open' })()).toMatchObject({
    github: { clientId: 'an-id', clientSecret: 'hunter2' },
    signUps: 'open',
  });
  // One alone only turns sign-in off.
  expect(read(id)()).toMatchObject({
    github: null,
    missingGitHub: ['GITHUB_CLIENT_SECRET'],
  });
  expect(read({ ...secret, GITHUB_CLIENT_ID: '' })()).toMatchObject({
    github: null,
    missingGitHub: ['GITHUB_CLIENT_ID'],
  });
  const broken = read({ ...id, GITHUB_CLIENT_SECRET: 'hunter2 \n' });
  expect(broken).toThrow('GITHUB_CLIENT_SECRET must not');
  expect(broken).not.toThrow('hunter2');
});
