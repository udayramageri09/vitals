import { inspect } from 'node:util';
import { expect, test } from 'vitest';
import { FAKE_TOKEN } from '../test/fake-telegram.ts';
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
    ownAddresses: [],
    telegram: null,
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

test('OWN_ADDRESSES can have several IPs', () => {
  const OWN_ADDRESSES = '8.8.8.8, 2606:4700:4700::1111';
  expect(readConfig({ ...good, OWN_ADDRESSES }).ownAddresses).toEqual([
    '8.8.8.8',
    '2606:4700:4700::1111',
  ]);
});

test.each([
  'hunter2',
  '8.8.8',
  '8.8.8.0/24',
  '8.8.8.8,',
  '8.8.8.8 hunter2',
  'https://8.8.8.8',
  '[2606:4700:4700::1111]',
  'fe80::1%eth0',
])('rejects OWN_ADDRESSES %s without showing it', (value) => {
  const read = () => readConfig({ ...good, OWN_ADDRESSES: value });
  expect(read).toThrow(/^OWN_ADDRESSES must be IPs, separated by commas\.$/);
});

const withToken = { ...good, TELEGRAM_BOT_TOKEN: FAKE_TOKEN };

test('with a bot token, it uses the real Telegram', () => {
  expect(readConfig(withToken).telegram).toEqual({
    token: FAKE_TOKEN,
    apiUrl: 'https://api.telegram.org',
  });
});

test.each([
  'hunter2',
  '123456789',
  '123456789:short-hunter2',
  `${FAKE_TOKEN} hunter2`,
  `bot${FAKE_TOKEN}`,
  `${FAKE_TOKEN}\n`,
  `${FAKE_TOKEN}/../x`,
])('rejects a token with a wrong format without showing it: %j', (token) => {
  let error: unknown;
  try {
    readConfig({ ...good, TELEGRAM_BOT_TOKEN: token });
  } catch (e) {
    error = e;
  }
  expect(error).toMatchObject({
    message: 'TELEGRAM_BOT_TOKEN does not have the format of a bot token.',
  });
  expect(inspect(error, { showHidden: true })).not.toMatch(/hunter2|MADE-UP/);
});

test.each([
  ['https://telegram.example', 'https://telegram.example'],
  ['https://telegram.example/api/', 'https://telegram.example/api'],
  ['http://127.0.0.1:8081', 'http://127.0.0.1:8081'],
  ['http://127.9.9.9/', 'http://127.9.9.9'],
  ['http://localhost:8081/', 'http://localhost:8081'],
  ['http://[::1]:8081', 'http://[::1]:8081'],
])('accepts TELEGRAM_API_URL %s', (value, apiUrl) => {
  const env = { ...withToken, TELEGRAM_API_URL: value };
  expect(readConfig(env).telegram?.apiUrl).toBe(apiUrl);
});

test.each([
  'http://api.telegram.org',
  'http://10.0.0.5:8081',
  'http://0.0.0.0:8081',
  'http://127.0.0.1.example.com',
  'http://localhost.example.com',
  'http://127.0.0.1@example.com',
  'https://user:hunter2@telegram.example',
  'https://telegram.example/?a=hunter2',
  'ftp://127.0.0.1',
  'api.telegram.org',
])('rejects TELEGRAM_API_URL %s, even without a token', (value) => {
  const read = () => readConfig({ ...good, TELEGRAM_API_URL: value });
  expect(read).toThrow('TELEGRAM_API_URL must');
  expect(read).toThrow(/^(?!.*hunter2)/);
});
