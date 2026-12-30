import { createHash } from 'node:crypto';
import { createDb } from '@vitals/db';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { createProxy } from '../../worker/test/proxy.ts';
import { checkTestRedisUrl } from '../../worker/test/redis-url.ts';
import { connectTestRedis, resetRedis } from '../../worker/test/redis.ts';
import {
  json,
  SETTINGS,
  startFakeGitHub,
  type Answer,
  type FakeGitHub,
} from '../test/fake-github.ts';
import {
  ORIGIN,
  startApp,
  type ErrorBody,
  type TestApp,
} from '../test/start-app.ts';
import type { AppOptions } from './app.ts';
import { createGitHub } from './github.ts';
import { connectRedis } from './redis.ts';

const SESSION = '__Host-vitals';
const SIGN_IN = '__Host-vitals-sign-in';
const LIMIT_MS = 500;
const db = createDb(testTarget().url);
const admin = connectTestRedis();
const REDIS_URL = checkTestRedisUrl(process.env.TEST_REDIS_URL);
const redis = connectRedis(REDIS_URL);
let gitHub: FakeGitHub;
let app: TestApp;
const apps: TestApp[] = [];

const UDAY = { id: 1000, login: 'uday', type: 'User' };

beforeEach(async () => {
  await resetRedis(admin);
  await resetDatabase(db);
  await db.user.create({
    data: { githubId: 1000n, login: 'uday', monitorLimit: 7 },
  });
  gitHub = await startFakeGitHub();
  app = await start();
  await vi.waitFor(() => expect(redis.status).toBe('ready'));
});
afterEach(() => {
  gitHub.close();
  for (const one of apps.splice(0)) one.close();
});
afterAll(async () => {
  await resetRedis(admin);
  await admin.quit();
  redis.disconnect();
  await db.$disconnect();
});

async function start(options: Partial<AppOptions> = {}) {
  const started = await startApp(db, {
    redis,
    github: createGitHub(SETTINGS, `${ORIGIN}/auth/github/callback`, {
      webUrl: gitHub.url,
      apiUrl: gitHub.url,
      limitMs: LIMIT_MS,
    }),
    ...options,
  });
  apps.push(started);
  return started;
}

/** Keeps cookies like a browser, and follows no redirect by itself. */
function openBrowser(on = app) {
  const cookies = new Map<string, string>();
  return {
    cookies,
    async open(path: string | URL, options: RequestInit = {}) {
      const target =
        typeof path === 'string' ? path : path.pathname + path.search;
      const cookie = [...cookies].map((pair) => pair.join('=')).join('; ');
      const response = await on.request(target, {
        ...options,
        headers: cookie ? { cookie } : {},
      });
      for (const line of response.headers.getSetCookie()) {
        const [name, value] = line.split(';')[0]!.split('=') as [
          string,
          string,
        ];
        if (/Expires=Thu, 01 Jan 1970/.test(line)) cookies.delete(name);
        else cookies.set(name, value);
      }
      return response;
    },
  };
}
type Browser = ReturnType<typeof openBrowser>;

/** Goes to GitHub and agrees. Returns the address that GitHub sends it to. */
async function agree(browser: Browser, user: object = UDAY): Promise<URL> {
  const response = await browser.open('/auth/github');
  expect(response.status).toBe(302);
  return gitHub.agree(response.headers.get('location')!, user);
}
async function signIn(browser: Browser, user: object = UDAY) {
  return await browser.open(await agree(browser, user));
}
const codeOf = async (response: Response) => [
  response.status,
  ((await response.json()) as ErrorBody).error.code,
];
const FAILED = [400, 'sign_in_failed'];

/** Nobody is signed in, and GitHub was asked this many times. */
async function expectNothing(browser: Browser, requests: number) {
  expect(browser.cookies.has(SESSION)).toBe(false);
  expect(await db.session.count()).toBe(0);
  expect(gitHub.requests).toHaveLength(requests);
}

test('a user signs in, and ends at our own page', async () => {
  const browser = openBrowser();

  const response = await signIn(browser);

  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe('/api/me');
  const me = await browser.open('/api/me');
  expect(await me.json()).toEqual({
    user: { login: 'uday', monitorLimit: 7, telegramLinked: false },
  });
  // The cookie of the sign-in is gone, and so is its key in Redis.
  expect([...browser.cookies.keys()]).toEqual([SESSION]);
  expect(await admin.keys('vitals:sign-in:*')).toEqual([]);
});

test('GitHub is asked for no permissions, with a state and PKCE', async () => {
  const browser = openBrowser();

  const response = await browser.open('/auth/github');

  const url = new URL(response.headers.get('location')!);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: SETTINGS.clientId,
    redirect_uri: `${ORIGIN}/auth/github/callback`,
    state: browser.cookies.get(SIGN_IN),
    code_challenge: expect.stringMatching(/^[\w-]{43}$/) as string,
    code_challenge_method: 'S256',
  });
  const [cookie] = response.headers.getSetCookie();
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) {
    expect(cookie).toContain(flag);
  }
  expect(cookie).toContain('Max-Age=600');
  const [key] = await admin.keys('vitals:sign-in:*');
  expect(await admin.ttl(key!)).toBeGreaterThan(590);
  expect(await admin.ttl(key!)).toBeLessThanOrEqual(600);
});

test('GitHub refuses a code without the verifier of the same sign-in', async () => {
  const browser = openBrowser();
  const back = await agree(browser);
  const [key] = await admin.keys('vitals:sign-in:*');
  await admin.set(key!, 'x'.repeat(43), 'EX', 600);

  expect(await codeOf(await browser.open(back))).toEqual(FAILED);
  await expectNothing(browser, 1);
});

test.each<[string, (back: URL) => void]>([
  ['wrong', (back) => back.searchParams.set('state', 'a'.repeat(43))],
  ['missing', (back) => back.searchParams.delete('state')],
  ['empty', (back) => back.searchParams.set('state', '')],
  ['given twice', (back) => back.searchParams.append('state', 'a')],
])('a state that is %s does not sign in', async (_what, change) => {
  const browser = openBrowser();
  const back = await agree(browser);
  const right = new URL(back);
  change(back);

  expect(await codeOf(await browser.open(back))).toEqual(FAILED);
  await expectNothing(browser, 0);
  // Somebody else's link must not break a sign-in that is still going on.
  expect((await browser.open(right)).status).toBe(302);
});

test('a used state does not work again', async () => {
  const browser = openBrowser();
  const back = await agree(browser);
  const state = browser.cookies.get(SIGN_IN)!;
  await browser.open(back);
  const again = openBrowser();
  again.cookies.set(SIGN_IN, state);

  expect(await codeOf(await again.open(back))).toEqual(FAILED);
  expect(again.cookies.size).toBe(0);
  expect(await db.session.count()).toBe(1);
  expect(gitHub.requests).toHaveLength(2);
});

test('the same state twice at once signs in once', async () => {
  const browser = openBrowser();
  const back = await agree(browser);

  const all = await Promise.all([1, 2, 3, 4].map(() => browser.open(back)));

  expect(all.map(({ status }) => status).sort()).toEqual([302, 400, 400, 400]);
  expect(await db.session.count()).toBe(1);
});

test('an expired state does not work', async () => {
  const browser = openBrowser();
  const back = await agree(browser);
  const [key] = await admin.keys('vitals:sign-in:*');
  await admin.pexpire(key!, 1);
  await vi.waitFor(async () => expect(await admin.exists(key!)).toBe(0));

  expect(await codeOf(await browser.open(back))).toEqual(FAILED);
  await expectNothing(browser, 0);
});

test('a state from another browser does not work', async () => {
  const attacker = openBrowser();
  const back = await agree(attacker, { ...UDAY, login: 'attacker' });
  const victim = openBrowser();

  // Without a sign-in of their own, and in the middle of one.
  expect(await codeOf(await victim.open(back))).toEqual(FAILED);
  const own = await agree(victim);
  expect(await codeOf(await victim.open(back))).toEqual(FAILED);

  await expectNothing(victim, 0);
  expect((await victim.open(own)).status).toBe(302);
});

test('pressing Cancel says so, and the state is used up', async () => {
  const browser = openBrowser();
  const back = await agree(browser);
  back.searchParams.delete('code');
  back.searchParams.set('error', 'access_denied');

  const response = await browser.open(back);

  expect(await codeOf(response)).toEqual([400, 'sign_in_cancelled']);
  expect(browser.cookies.size).toBe(0);
  await expectNothing(browser, 0);
  expect(await admin.keys('vitals:sign-in:*')).toEqual([]);
});

test('Cancel without the state of this browser is not believed', async () => {
  const response = await openBrowser().open(
    '/auth/github/callback?error=access_denied',
  );

  expect(await codeOf(response)).toEqual(FAILED);
});

test.each([
  ['redirect_uri_mismatch', 'redirect_uri_mismatch'],
  ['hunter2\nnew line', 'unknown error'],
])('the error %j from GitHub is logged as %s', async (error, logged) => {
  const browser = openBrowser();
  const back = await agree(browser);
  back.searchParams.set('error', error);

  expect(await codeOf(await browser.open(back))).toEqual([
    502,
    'github_failed',
  ]);
  await expectNothing(browser, 0);
  expect(app.lines.join('\n')).toContain(`(${logged})`);
  expect(app.lines.join('\n')).not.toContain('hunter2');
});

test('a used code does not work, with a new state', async () => {
  const first = openBrowser();
  const back = await agree(first);
  await first.open(back);
  const second = openBrowser();
  const next = await agree(second);
  next.searchParams.set('code', back.searchParams.get('code')!);

  expect(await codeOf(await second.open(next))).toEqual(FAILED);
  expect(second.cookies.has(SESSION)).toBe(false);
  expect(await db.session.count()).toBe(1);
});

test.each<[string, string | null]>([
  ['no code', null],
  ['an empty code', ''],
  ['a code with a new line', 'a\nb'],
  ['a very long code', 'a'.repeat(501)],
])('%s is refused without asking GitHub', async (_what, code) => {
  const browser = openBrowser();
  const back = await agree(browser);
  back.searchParams.delete('code');
  if (code !== null) back.searchParams.set('code', code);

  expect(await codeOf(await browser.open(back))).toEqual(FAILED);
  await expectNothing(browser, 0);
});

const TOKEN_PATH = '/login/oauth/access_token';
const silent: Answer = () => {};
const half: Answer = (response) => void response.writeHead(200).write('{"a');
const cut: Answer = (response) => void response.destroy();
const html: Answer = (response) => void response.end('<h1>hunter2</h1>');
const away: Answer = (response) =>
  void response.writeHead(307, { location: `${gitHub.url}/stolen` }).end();

test.each<[string, string, Answer, string]>([
  ['never answers', TOKEN_PATH, silent, 'no full answer in 0.5 s'],
  ['never ends its answer', TOKEN_PATH, half, 'no full answer in 0.5 s'],
  ['cuts the connection', TOKEN_PATH, cut, 'could not be reached'],
  ['fails', TOKEN_PATH, json(500, { a: 'hunter2' }), 'HTTP 500'],
  ['sends HTML', TOKEN_PATH, html, 'no access token'],
  ['sends null', TOKEN_PATH, json(200, null), 'no access token'],
  ['sends a list', TOKEN_PATH, json(200, ['hunter2']), 'no access token'],
  [
    'sends a token that is no text',
    TOKEN_PATH,
    json(200, { access_token: { a: 'hunter2' } }),
    'no access token',
  ],
  [
    'sends a token with a new line',
    TOKEN_PATH,
    json(200, { access_token: 'hunter2\nX: y' }),
    'no access token',
  ],
  ['sends us elsewhere', TOKEN_PATH, away, 'no access token'],
  [
    'does not know the client ID',
    TOKEN_PATH,
    json(404, { error: 'Not Found' }),
    'refused the code (HTTP 404)',
  ],
  [
    'does not accept the secret',
    TOKEN_PATH,
    json(200, { error: 'incorrect_client_credentials' }),
    'incorrect_client_credentials',
  ],
  ['never says who it is', '/user', silent, 'no full answer in 0.5 s'],
  ['fails at the user', '/user', json(503, {}), 'HTTP 503'],
  ['limits the user', '/user', json(403, { id: 1000 }), 'HTTP 403'],
  ['sends HTML as the user', '/user', html, 'no valid ID'],
  ['sends the user elsewhere', '/user', away, 'HTTP 307'],
  ['sends no ID', '/user', json(200, { login: 'uday' }), 'no valid ID'],
  [
    'sends an ID as text',
    '/user',
    json(200, { ...UDAY, id: '1000' }),
    'no valid ID',
  ],
  [
    'sends an ID that is too large',
    '/user',
    json(200, { ...UDAY, id: 2 ** 60 }),
    'no valid ID',
  ],
  [
    'sends a broken login',
    '/user',
    json(200, { ...UDAY, login: 'hunter2 <b>' }),
    'no valid ID',
  ],
])('if GitHub %s, nobody is signed in', async (_what, path, answer, reason) => {
  const browser = openBrowser();
  const back = await agree(browser);
  gitHub.answers[path] = answer;
  const startedAt = performance.now();

  const response = await browser.open(back);

  expect(performance.now() - startedAt).toBeLessThan(LIMIT_MS * 3);
  expect(await codeOf(response)).toEqual([502, 'github_failed']);
  await expectNothing(browser, path === TOKEN_PATH ? 1 : 2);
  const logged = app.lines.join('\n');
  expect(logged).toContain(reason);
  expect(logged).not.toContain('hunter2');
  expect(await db.user.findMany()).toMatchObject([{ login: 'uday' }]);
  // A new try works once GitHub is back.
  gitHub.answers = {};
  expect((await signIn(browser)).status).toBe(302);
});

test('a user without a verified email is told so', async () => {
  const browser = openBrowser();
  const back = await agree(browser);
  gitHub.answers[TOKEN_PATH] = json(200, { error: 'unverified_user_email' });

  expect(await codeOf(await browser.open(back))).toEqual([
    403,
    'email_not_verified',
  ]);
  await expectNothing(browser, 1);
});

test('without Redis no sign-in starts or ends, and the rest works', async () => {
  const proxy = await createProxy(new URL(REDIS_URL));
  await proxy.up();
  const own = connectRedis(proxy.url);
  await vi.waitFor(() => expect(own.status).toBe('ready'));
  const other = await start({ redis: own });
  const browser = openBrowser(other);
  const back = await agree(browser);
  await proxy.down();
  await vi.waitFor(() => expect(own.status).not.toBe('ready'));
  try {
    const down = [503, 'unavailable'];
    expect(await codeOf(await browser.open(back))).toEqual(down);
    expect(await codeOf(await openBrowser(other).open('/auth/github'))).toEqual(
      down,
    );
    await expectNothing(browser, 0);
    expect((await browser.open('/health')).status).toBe(200);
  } finally {
    own.disconnect();
  }
});

test('while sign-ups are closed, a stranger gets no row and no session', async () => {
  const browser = openBrowser();

  // Also not with the login of a user: only the ID counts.
  const response = await signIn(browser, { ...UDAY, id: 2000 });

  expect(await codeOf(response)).toEqual([403, 'sign_ups_closed']);
  await expectNothing(browser, 2);
  expect(await db.user.count()).toBe(1);
});

test('while sign-ups are open, a new user gets a row, only once', async () => {
  app = await start({ signUps: 'open' });
  const user = { ...UDAY, id: 2 ** 40, login: 'new_company' };
  const browsers = [openBrowser(), openBrowser(), openBrowser()];
  const backs: URL[] = [];
  for (const browser of browsers) backs.push(await agree(browser, user));

  const all = await Promise.all(browsers.map((b, i) => b.open(backs[i]!)));

  expect(all.map(({ status }) => status)).toEqual([302, 302, 302]);
  expect(await db.user.findMany({ orderBy: { id: 'asc' } })).toMatchObject([
    { githubId: 1000n },
    { githubId: 2n ** 40n, login: 'new_company', monitorLimit: 20 },
  ]);
});

test.each(['open', 'closed'] as const)(
  'a changed login keeps the user and is saved (sign-ups %s)',
  async (signUps) => {
    app = await start({ signUps });
    const browser = openBrowser();

    await signIn(browser, { ...UDAY, login: 'uday-2' });

    expect(await (await browser.open('/api/me')).json()).toMatchObject({
      user: { login: 'uday-2', monitorLimit: 7 },
    });
    expect(await db.user.findMany()).toMatchObject([
      { id: 1, githubId: 1000n, login: 'uday-2' },
    ]);
  },
);

test('two rows with the same login: each person gets their own', async () => {
  // They had the login before, and somebody else took it.
  await db.user.create({
    data: { githubId: 2000n, login: 'uday', monitorLimit: 3 },
  });
  const [first, second] = [openBrowser(), openBrowser()];

  await signIn(first);
  await signIn(second, { ...UDAY, id: 2000 });

  const limits = [];
  for (const browser of [first, second]) {
    const me = (await (await browser.open('/api/me')).json()) as {
      user: { monitorLimit: number };
    };
    limits.push(me.user.monitorLimit);
  }
  expect(limits).toEqual([7, 3]);
});

test('each sign-in makes a new token, and ends the old session', async () => {
  const browser = openBrowser();
  await signIn(browser);
  const old = browser.cookies.get(SESSION)!;
  const elsewhere = openBrowser();
  await signIn(elsewhere);

  await signIn(browser);

  expect(browser.cookies.get(SESSION)).not.toBe(old);
  const copy = openBrowser();
  copy.cookies.set(SESSION, old);
  expect((await copy.open('/api/me')).status).toBe(401);
  // Another browser of the same user stays signed in.
  expect((await elsewhere.open('/api/me')).status).toBe(200);
  expect(await db.session.count()).toBe(2);
});

test('a session token that was set before the sign-in is not used', async () => {
  const browser = openBrowser();
  const planted = 'a'.repeat(43);
  browser.cookies.set(SESSION, planted);

  await signIn(browser);

  expect(browser.cookies.get(SESSION)).not.toBe(planted);
});

test('no address from the request changes where the user ends', async () => {
  const browser = openBrowser();
  const evil = 'https://evil.example/';
  const names = ['redirect', 'redirect_uri', 'return_to', 'next', 'url'];
  const query = names.map((name) => `${name}=${evil}`).join('&');
  const first = await browser.open(`/auth/github?${query}`);
  const location = first.headers.get('location')!;
  expect(location).not.toContain('evil');
  const back = gitHub.agree(location, UDAY);
  for (const name of names) back.searchParams.set(name, evil);

  const response = await browser.open(back);

  expect(response.headers.get('location')).toBe('/api/me');
});

test('no secret is in any table, Redis key, log or reply', async () => {
  const replies: string[] = [];
  const keep = async (response: Response) => {
    const headers = [...response.headers].filter(
      ([name]) => name !== 'set-cookie' && name !== 'location',
    );
    replies.push(JSON.stringify(headers), await response.text());
  };
  const browser = openBrowser();
  const states: string[] = [];
  const start = async () => {
    const back = await agree(browser);
    states.push(browser.cookies.get(SIGN_IN)!);
    return back;
  };

  // One that works, a used state, a used code, a failure at each step, a
  // cancelled one, and one that is still open.
  const back = await start();
  const [firstKey] = await admin.keys('vitals:sign-in:*');
  const verifiers = [(await admin.get(firstKey!))!];
  await keep(await browser.open(back));
  await keep(await browser.open(back));
  const next = await start();
  next.searchParams.set('code', back.searchParams.get('code')!);
  await keep(await browser.open(next));
  for (const path of [TOKEN_PATH, '/user']) {
    const failing = await start();
    gitHub.answers[path] = json(500, { secret: SETTINGS.clientSecret });
    await keep(await browser.open(failing));
    gitHub.answers = {};
  }
  const cancelled = await start();
  cancelled.searchParams.set('error', 'access_denied');
  await keep(await browser.open(cancelled));
  await keep(await browser.open('/api/me'));
  await start();

  const session = browser.cookies.get(SESSION)!;
  const tokens = gitHub.secrets.filter((value) => /^gh[or]_/.test(value));
  expect(tokens.length).toBeGreaterThanOrEqual(4);
  const secrets = [
    SETTINGS.clientSecret,
    ...gitHub.secrets,
    ...states,
    session,
  ];
  const { tables, redisText } = await everythingStored();
  const logged = app.lines.join('\n');
  const all = { tables, redisText, logged, replies: replies.join('\n') };
  for (const [where, content] of Object.entries(all)) {
    expect(content, where).not.toBe('');
    for (const secret of secrets) {
      for (const form of [secret, Buffer.from(secret).toString('hex')]) {
        expect(content.includes(form), `${where}: ${secret}`).toBe(false);
      }
    }
  }
  // The search does find what is there: the hash of the session.
  const sessionHash = createHash('sha256').update(session).digest('hex');
  expect(tables).toContain(sessionHash);
  // Redis has only the verifier of the sign-in that is still open.
  expect(await admin.keys('vitals:sign-in:*')).toHaveLength(1);
  expect(redisText).not.toContain(verifiers[0]);
  expect(logged).not.toContain(verifiers[0]);
});

/** Every row of every table and every Redis key with its value, as text. */
async function everythingStored() {
  const names = await db.$queryRaw<{ name: string }[]>`
    SELECT quote_ident(tablename) AS name FROM pg_tables
    WHERE schemaname = 'public'`;
  let tables = '';
  for (const { name } of names) {
    const rows = await db.$queryRawUnsafe<{ row: string }[]>(
      `SELECT t::text AS row FROM ${name} AS t`,
    );
    tables += rows.map(({ row }) => row).join('\n');
  }
  let redisText = '';
  for (const key of await admin.keys('*')) {
    const value =
      (await admin.type(key)) === 'hash'
        ? JSON.stringify(await admin.hgetall(key))
        : await admin.get(key);
    redisText += `${key} ${value}\n`;
  }
  return { tables, redisText };
}
