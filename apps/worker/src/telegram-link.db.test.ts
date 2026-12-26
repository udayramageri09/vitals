import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createDb } from '@vitals/db';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import {
  FAKE_TOKEN,
  reply,
  startFakeTelegram,
  type TelegramReply,
} from '../test/fake-telegram.ts';
import { workerEnv } from '../test/worker-env.ts';
import { createTelegram } from './telegram.ts';
import { linkTelegram } from './telegram-link.ts';

const { url, database } = testTarget();
const db = createDb(url);
let telegram: Awaited<ReturnType<typeof startFakeTelegram>>;
/** What people have sent to the bot. */
let updates: { update_id: number; message: object }[];
/** The answers of some methods, instead of the normal ones. */
let answers: Record<string, TelegramReply>;
let printed: string[];

beforeEach(async () => {
  await resetDatabase(db);
  await db.user.createMany({
    data: [
      { githubId: 1n, login: 'uday' },
      { githubId: 2n, login: 'friend', telegramChatId: '7' },
    ],
  });
  updates = [];
  answers = {};
  printed = [];
  telegram = await startFakeTelegram();
  const accept = telegram.answer;
  telegram.answer = (response, request) => {
    const method = request.url!.split('/').at(-1)!;
    const answer = answers[method];
    if (answer) return answer(response, request);
    if (method === 'getMe') {
      return reply(200, { ok: true, result: { username: 'my_bot' } })(
        response,
        request,
      );
    }
    if (method !== 'getUpdates') return accept(response, request);
    // Like Telegram, it answers once there is something new.
    const { offset } = telegram.requests.at(-1)!.body as { offset: number };
    const timer = setInterval(() => {
      const result = updates.filter(({ update_id }) => update_id >= offset);
      if (result.length === 0) return;
      clearInterval(timer);
      reply(200, { ok: true, result })(response, request);
    }, 5);
    response.on('close', () => clearInterval(timer));
  };
});

afterEach(() => telegram.close());
afterAll(() => db.$disconnect());

function link(login = 'uday', codeMs = 5000) {
  const linked = linkTelegram({
    db,
    telegram: createTelegram({ token: FAKE_TOKEN, apiUrl: telegram.apiUrl }),
    login,
    print: (line) => printed.push(line),
    codeMs,
    retryMs: 20,
  });
  // A test looks at the outcome only later.
  linked.catch(() => {});
  return linked;
}

/** The code in the printed link. */
const readCode = (output = () => printed.join('\n')) =>
  vi.waitFor(
    () => {
      const link = /https:\/\/t\.me\/my_bot\?start=([\w-]+)$/m.exec(output());
      expect(link).not.toBeNull();
      return link![1]!;
    },
    { timeout: 10_000, interval: 10 },
  );

function send(text: string, chat: object = { id: 42, type: 'private' }) {
  updates.push({ update_id: 100 + updates.length, message: { chat, text } });
}

const chats = async () =>
  (await db.user.findMany({ orderBy: { id: 'asc' } })).map(
    ({ telegramChatId }) => telegramChatId,
  );
const requestsOf = (method: string) =>
  telegram.requests.filter(({ path }) => path!.endsWith(`/${method}`));

test('the right code links the chat, and the bot writes to it', async () => {
  const linked = link();
  send(`/start ${await readCode()}`);
  await linked;

  expect(await chats()).toEqual(['42', '7']);
  expect(requestsOf('sendMessage')).toMatchObject([
    {
      body: {
        chat_id: '42',
        text: expect.stringMatching(/^Linked\./) as string,
      },
    },
  ]);
  expect(printed.join('\n')).not.toContain('already');
});

test('each run has another code, long enough not to be guessed', async () => {
  const codes: string[] = [];
  for (let i = 0; i < 3; i++) {
    printed = [];
    const linked = link();
    codes.push(await readCode());
    send(`/start ${codes[i]}`);
    await linked;
  }

  expect(new Set(codes).size).toBe(3);
  // 16 random bytes. Telegram allows these characters, and 64 of them.
  for (const code of codes) expect(code).toMatch(/^[\w-]{22}$/);
});

test('only /start with exactly the code links a chat', async () => {
  const linked = link();
  const code = await readCode();
  const wrong = [
    '/start',
    '/start wrong',
    code,
    `/start  ${code}`,
    `/start ${code} `,
    `/start ${code}x`,
    `/start ${code.slice(0, -1)}`,
    `/start ${code.toUpperCase()}`,
    `/START ${code}`,
    `/help ${code}`,
    `hi /start ${code}`,
  ];
  for (const text of wrong) send(text, { id: 13, type: 'private' });
  // It has read all of them once it asks for later ones.
  await vi.waitFor(() =>
    expect(requestsOf('getUpdates').at(-1)!.body).toMatchObject({
      offset: 100 + wrong.length,
    }),
  );
  expect(await chats()).toEqual([null, '7']);

  send(`/start ${code}`);
  await linked;

  expect(await chats()).toEqual(['42', '7']);
});

test('the code works once', async () => {
  const linked = link();
  const code = await readCode();
  send(`/start ${code}`);
  send(`/start ${code}`, { id: 13, type: 'private' });
  await linked;
  expect(await chats()).toEqual(['42', '7']);

  // The next run gets the old messages again, and ignores them.
  await expect(link('uday', 300)).rejects.toThrow('has expired');
  expect(await chats()).toEqual(['42', '7']);
});

test('without the code it stops when the time is over', async () => {
  const start = performance.now();
  await expect(link('friend', 300)).rejects.toThrow(
    'The code has expired, and no chat was linked.',
  );

  expect(performance.now() - start).toBeLessThan(2000);
  expect(await chats()).toEqual([null, '7']);
  expect(requestsOf('sendMessage')).toEqual([]);
});

test('a code that arrives after 5 minutes does not count', async () => {
  // Without codeMs, so with the real time.
  const linked = linkTelegram({
    db,
    telegram: createTelegram({ token: FAKE_TOKEN, apiUrl: telegram.apiUrl }),
    login: 'uday',
    print: (line) => printed.push(line),
  });
  linked.catch(() => {});
  const code = await readCode();
  await vi.waitFor(() => expect(requestsOf('getUpdates')).toHaveLength(1));
  expect(printed.join('\n')).toContain('within 5 minutes');
  // As if the computer was asleep: the clock went on, but no timer did.
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 5 * 60_000);
  try {
    send(`/start ${code}`);
    await expect(linked).rejects.toThrow('has expired');
  } finally {
    clock.mockRestore();
  }

  expect(await chats()).toEqual([null, '7']);
});

test.each(['group', 'supergroup', 'channel'])(
  'a %s can not be linked, and the code is lost',
  async (type) => {
    for (const command of ['/start', '/start@my_bot']) {
      printed = [];
      const linked = link();
      const code = await readCode();
      send(`${command} ${code}`, { id: -100, type });

      await expect(linked).rejects.toThrow('Only a private chat can be linked');
    }
    expect(await chats()).toEqual([null, '7']);
    expect(requestsOf('sendMessage')).toEqual([]);
  },
);

test('a linked chat is replaced only after the code arrives', async () => {
  const linked = link('friend');
  const code = await readCode();
  expect(printed[0]).toContain('friend already has a linked chat');
  expect(await chats()).toEqual([null, '7']);

  send(`/start ${code}`);
  await linked;

  expect(await chats()).toEqual([null, '42']);
});

test('stops at once if the login does not exist', async () => {
  await expect(link('nobody')).rejects.toThrow(
    'There is no user with the login "nobody".',
  );
  expect(telegram.requests).toEqual([]);
});

test('stops if two users have the login', async () => {
  await db.user.create({ data: { githubId: 3n, login: 'uday' } });

  await expect(link()).rejects.toThrow('More than one user');
  expect(telegram.requests).toEqual([]);
});

test('says so if the bot can not write to the chat', async () => {
  answers.sendMessage = reply(403, { ok: false });
  const linked = link();
  send(`/start ${await readCode()}`);

  await expect(linked).rejects.toThrow(
    'The chat is saved, but the test message failed: the bot may not write',
  );
});

test('a short failure of Telegram does not end the wait', async () => {
  answers.getUpdates = reply(502, { ok: false });
  const linked = link();
  const code = await readCode();
  await vi.waitFor(() =>
    expect(requestsOf('getUpdates').length).toBeGreaterThan(2),
  );
  delete answers.getUpdates;
  send(`/start ${code}`);
  await linked;

  expect(await chats()).toEqual(['42', '7']);
  // Said once, not for each try.
  expect(printed.filter((line) => line.includes('HTTP 502'))).toHaveLength(1);
});

// From here on, the real script.

function runScript(args: string[], settings: Record<string, string> = {}) {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../scripts/link-telegram.ts', import.meta.url)),
      ...args,
    ],
    {
      env: workerEnv({
        DATABASE_URL: url,
        REDIS_URL: 'redis://127.0.0.1:1',
        ONLINE_CHECK_URLS: 'http://127.0.0.1:1/',
        TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
        TELEGRAM_API_URL: telegram.apiUrl,
        ...settings,
      }),
    },
  );
  let output = '';
  child.stdout.on('data', (data) => (output += String(data)));
  child.stderr.on('data', (data) => (output += String(data)));
  const ended = once(child, 'close').then(() => child.exitCode);
  return { output: () => output, ended };
}

function expectNoSecrets(output: string) {
  expect(output).not.toContain(FAKE_TOKEN);
  expect(output).not.toContain(FAKE_TOKEN.split(':')[1]);
  const { username, password } = new URL(url);
  expect(output).not.toContain(`${username}:`);
  if (password) expect(output).not.toContain(password);
}

test('the script says which database it uses, and links the chat', async () => {
  const script = runScript(['uday']);
  send(`/start ${await readCode(script.output)}`);

  expect(await script.ended).toBe(0);
  expect(script.output()).toMatch(
    new RegExp(`^Using database "${database}" on ${new URL(url).host}\\n`),
  );
  expectNoSecrets(script.output());
  expect(await chats()).toEqual(['42', '7']);
}, 20_000);

const echo = { ok: false, description: `/bot${FAKE_TOKEN}/getMe` };
test.each<[string, string, TelegramReply, string]>([
  ['getMe', '401', reply(401, echo), 'does not know this bot token (HTTP 401)'],
  ['getMe', '500', reply(500, echo), 'Telegram answered HTTP 500'],
  ['getMe', 'no reply', (r) => r.destroy(), 'could not reach Telegram'],
  [
    'getMe',
    'the token as the name',
    reply(200, { ok: true, result: { username: FAKE_TOKEN } }),
    'broken or incomplete',
  ],
  ['getUpdates', '401', reply(401, echo), 'does not know this bot token'],
  [
    'getUpdates',
    '409',
    reply(409, echo),
    'a webhook, or a second copy of this program (HTTP 409)',
  ],
])(
  'the script fails without showing the token: %s, %s',
  async (method, _name, answer, message) => {
    answers[method] = answer;
    const script = runScript(['uday']);

    expect(await script.ended).toBe(1);
    expect(script.output()).toContain(message);
    expectNoSecrets(script.output());
    expect(await chats()).toEqual([null, '7']);
  },
  20_000,
);

test('the script stops without a login, a token or a database', async () => {
  const wrongDb = new URL(url);
  wrongDb.port = '1';
  const runs: [string[], Record<string, string>, string][] = [
    [[], {}, 'Usage: npm run telegram:link -- <login>'],
    [['a', 'b'], {}, 'Usage: npm run telegram:link -- <login>'],
    [['nobody'], {}, 'There is no user with the login "nobody".'],
    [['uday'], { TELEGRAM_BOT_TOKEN: '' }, 'TELEGRAM_BOT_TOKEN is not set'],
    [['uday'], { DATABASE_URL: '' }, 'DATABASE_URL is not set'],
    [['uday'], { DATABASE_URL: wrongDb.href }, "The database can't be used"],
  ];
  await Promise.all(
    runs.map(async ([args, settings, message]) => {
      const script = runScript(args, settings);
      expect(await script.ended).toBe(1);
      expect(script.output()).toContain(`Failed: ${message}`);
      expectNoSecrets(script.output());
    }),
  );
  expect(telegram.requests).toEqual([]);
}, 20_000);
