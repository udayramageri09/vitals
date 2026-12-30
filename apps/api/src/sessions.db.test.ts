import { createHash } from 'node:crypto';
import { createDb } from '@vitals/db';
import type { Response as ExpressResponse } from 'express';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import {
  ORIGIN,
  startApp,
  type ErrorBody,
  type TestApp,
} from '../test/start-app.ts';
import { startSession } from './sessions.ts';

const COOKIE = '__Host-vitals';
const DAY_MS = 24 * 60 * 60 * 1000;
const db = createDb(testTarget().url);
let app: TestApp;

beforeAll(async () => {
  app = await startApp(db);
});
beforeEach(async () => {
  await resetDatabase(db);
  await db.user.create({
    data: { githubId: 2n ** 40n, login: 'uday', telegramChatId: '4242' },
  });
});
afterEach(() => void (app.lines.length = 0));
afterAll(async () => {
  app.close();
  await db.$disconnect();
});

/** What the GitHub sign-in will do. Returns the token from the cookie. */
async function signIn(userId = 1): Promise<string> {
  const cookie = vi.fn<(name: string, value: string) => void>();
  await startSession(db, { cookie } as unknown as ExpressResponse, userId);
  return cookie.mock.calls[0]![1];
}
const me = (cookie?: string) =>
  app.request('/api/me', { headers: cookie ? { cookie } : {} });
const signOut = (cookie: string, options: RequestInit = {}) =>
  app.request('/auth/sign-out', {
    method: 'POST',
    ...options,
    headers: { cookie, ...(options.headers as Record<string, string>) },
  });
const codeOf = async (response: Response) =>
  [response.status, ((await response.json()) as ErrorBody).error.code] as const;

test('a signed-in user sees their own data, and no chat ID or GitHub ID', async () => {
  const token = await signIn();

  const response = await me(`other=1; ${COOKIE}=${token}; last=2`);

  expect(response.status).toBe(200);
  // Nothing else, so also no BigInt that JSON can't hold.
  expect(await response.json()).toEqual({
    user: { login: 'uday', monitorLimit: 20, telegramLinked: true },
  });
});

test('each session belongs to its own user', async () => {
  const other = await db.user.create({ data: { githubId: 2n, login: 'x' } });
  await signIn();

  const response = await me(`${COOKIE}=${await signIn(other.id)}`);

  expect(await response.json()).toMatchObject({
    user: { login: 'x', telegramLinked: false },
  });
});

test('the cookie has every flag and lasts 14 days, like the session', async () => {
  // Through a real Express response, to see the real header.
  const { default: express } = await import('express');
  const server = express()
    .get('/', async (_request, response) => {
      await startSession(db, response, 1);
      response.end();
    })
    .listen(0, '127.0.0.1');
  await vi.waitFor(() => expect(server.listening).toBe(true));
  const { port } = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${port}/`);
  server.close();

  const [value, ...flags] = response.headers.getSetCookie()[0]!.split('; ');
  expect(value).toMatch(/^__Host-vitals=[A-Za-z0-9_-]{43}$/);
  expect(flags.filter((flag) => !flag.startsWith('Expires='))).toEqual([
    `Max-Age=${(14 * DAY_MS) / 1000}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
  ]);
  const { expiresAt } = await db.session.findFirstOrThrow();
  const days = (expiresAt.getTime() - Date.now()) / DAY_MS;
  expect(days).toBeCloseTo(14, 2);
});

test('an expired session is refused, and deleted at the next sign-in', async () => {
  const token = await signIn();
  const current = await signIn();
  await db.session.updateMany({
    where: { tokenHash: sha256(token) },
    data: { expiresAt: new Date(Date.now() - 1) },
  });

  expect(await codeOf(await me(`${COOKIE}=${token}`))).toEqual([
    401,
    'not_signed_in',
  ]);
  await signIn();

  expect(await db.session.count()).toBe(2);
  expect((await me(`${COOKIE}=${current}`)).status).toBe(200);
});

test('using a session does not make it last longer', async () => {
  const token = await signIn();
  const before = await db.session.findFirstOrThrow();

  await me(`${COOKIE}=${token}`);

  expect(await db.session.findFirstOrThrow()).toEqual(before);
});

test.each([
  ['no cookie', undefined],
  ['another cookie', 'vitals=1'],
  ['an unknown token', `${COOKIE}=${'a'.repeat(43)}`],
  ['an empty token', `${COOKIE}=`],
  ['a cookie without a value', COOKIE],
  ['a short token', `${COOKIE}=abc`],
  ['a long token', `${COOKIE}=${'a'.repeat(5000)}`],
  ['a token with other characters', `${COOKIE}=${'%00'.repeat(15)}`],
  ['SQL', `${COOKIE}=' OR 1=1 --`],
])('%s is refused with the same answer', async (_what, cookie) => {
  await signIn();

  const response = await me(cookie);

  expect(await codeOf(response)).toEqual([401, 'not_signed_in']);
});

test('the hash from the database can not be used as a token', async () => {
  await signIn();
  const { tokenHash } = await db.session.findFirstOrThrow();

  for (const encoding of ['base64url', 'hex'] as const) {
    const copy = Buffer.from(tokenHash).toString(encoding);
    expect((await me(`${COOKIE}=${copy}`)).status).toBe(401);
  }
});

test('after signing out, a copy of the cookie does not work', async () => {
  const token = await signIn();
  const otherDevice = await signIn();

  const response = await signOut(`${COOKIE}=${token}`);

  expect(response.status).toBe(204);
  const [cleared] = response.headers.getSetCookie();
  expect(cleared).toMatch(/^__Host-vitals=; .*Expires=Thu, 01 Jan 1970/);
  // Without these, the browser would ignore it and keep the cookie.
  expect(cleared).toContain('Path=/');
  expect(cleared).toContain('Secure');
  expect((await me(`${COOKIE}=${token}`)).status).toBe(401);
  expect((await me(`${COOKIE}=${otherDevice}`)).status).toBe(200);
});

test('signing out twice, or with a broken cookie, is not an error', async () => {
  const token = await signIn();
  await signOut(`${COOKIE}=${token}`);

  expect((await signOut(`${COOKIE}=${token}`)).status).toBe(204);
  expect((await signOut(`${COOKIE}=broken`)).status).toBe(204);
});

test('deleting a user ends their sessions', async () => {
  const token = await signIn();

  await db.user.delete({ where: { id: 1 } });

  expect((await me(`${COOKIE}=${token}`)).status).toBe(401);
});

test.each([
  ['another site', 'https://evil.example'],
  ['a subdomain', `https://a.${ORIGIN.slice(8)}`],
  ['a longer name', `${ORIGIN}.evil.example`],
  ['our name without HTTPS', ORIGIN.replace('https', 'http')],
  ['another port', `${ORIGIN}:8443`],
  ['a sandboxed page', 'null'],
  ['an empty value', ''],
])('a POST from %s changes nothing', async (_what, origin) => {
  const cookie = `${COOKIE}=${await signIn()}`;

  const response = await signOut(cookie, { headers: { origin } });

  expect(response.headers.getSetCookie()).toEqual([]);
  expect(await codeOf(response)).toEqual([403, 'wrong_origin']);
  expect((await me(cookie)).status).toBe(200);
});

test('a POST without an Origin changes nothing', async () => {
  const cookie = `${COOKIE}=${await signIn()}`;

  const response = await fetch(`${app.url}/auth/sign-out`, {
    method: 'POST',
    headers: { cookie },
  });

  expect(await codeOf(response)).toEqual([403, 'wrong_origin']);
  expect((await me(cookie)).status).toBe(200);
});

test.each(['PUT', 'PATCH', 'DELETE'])(
  'a %s is checked too, also for an unknown path',
  async (method) => {
    const response = await fetch(`${app.url}/nothing`, { method });

    expect(await codeOf(response)).toEqual([403, 'wrong_origin']);
  },
);

test('reading needs no Origin, because it changes nothing', async () => {
  const cookie = `${COOKIE}=${await signIn()}`;

  const response = await fetch(`${app.url}/api/me`, { headers: { cookie } });

  expect(response.status).toBe(200);
});

test.each([
  ['text/plain', '{}', 415, 'not_json'],
  ['application/x-www-form-urlencoded', 'a=1', 415, 'not_json'],
  ['application/json', '{broken', 400, 'invalid_json'],
])('a %s body %s changes nothing', async (type, body, status, code) => {
  const cookie = `${COOKIE}=${await signIn()}`;

  const response = await signOut(cookie, {
    body,
    headers: { 'content-type': type },
  });

  expect(await codeOf(response)).toEqual([status, code]);
  expect((await me(cookie)).status).toBe(200);
});

test('the token is in no table and no log, only its hash', async () => {
  const token = await signIn();
  const cookie = `${COOKIE}=${token}`;
  await me(cookie);
  await app.request(`/api/me?token=${token}`, { headers: { cookie } });
  await app.request(`/${token}`, { headers: { cookie } });
  await signOut(cookie, { headers: { origin: 'https://evil.example' } });
  await signOut(cookie, {
    body: `{"token": ${token}`,
    headers: { 'content-type': 'application/json' },
  });

  // Every row of every table, as text. Bytes are shown as hex.
  const tables = await db.$queryRaw<{ name: string }[]>`
    SELECT quote_ident(tablename) AS name FROM pg_tables
    WHERE schemaname = 'public'`;
  let stored = '';
  for (const { name } of tables) {
    const rows = await db.$queryRawUnsafe<{ row: string }[]>(
      `SELECT t::text AS row FROM ${name} AS t`,
    );
    stored += rows.map(({ row }) => row).join('\n');
  }
  expect(stored).toContain(sha256(token).toString('hex'));
  const forms = [
    token,
    Buffer.from(token).toString('hex'),
    Buffer.from(token, 'base64url').toString('hex'),
  ];
  for (const form of forms) expect(stored).not.toContain(form);

  await vi.waitFor(() => expect(app.lines).toHaveLength(5));
  const logged = app.lines.join('\n');
  for (const form of [...forms, sha256(token).toString('hex')]) {
    expect(logged).not.toContain(form);
  }
});

test('a token that is saved instead of its hash is refused by Postgres', async () => {
  const token = new Uint8Array(Buffer.from(await signIn()));

  await expect(
    db.session.create({
      data: { tokenHash: token, userId: 1, expiresAt: new Date() },
    }),
  ).rejects.toThrow('sessions_token_hash_check');
});

test('without Postgres nobody is signed in or out, and the log has no token', async () => {
  const noDb = createDb('postgresql://user:password@127.0.0.1:1/nothing');
  const broken = await startApp(noDb);
  const token = 'b'.repeat(43);
  const headers = { cookie: `${COOKIE}=${token}` };
  try {
    const answers = [
      await broken.request('/api/me', { headers }),
      await broken.request('/auth/sign-out', { method: 'POST', headers }),
    ];

    for (const response of answers) {
      // The user keeps the cookie, because the session may still work later.
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await codeOf(response)).toEqual([503, 'unavailable']);
    }
    await vi.waitFor(() => expect(broken.lines).toHaveLength(4));
    expect(broken.lines.join()).not.toContain(token);
    expect(broken.lines.join()).not.toContain('password');
  } finally {
    broken.close();
  }
});

function sha256(value: string) {
  return createHash('sha256').update(value).digest();
}
