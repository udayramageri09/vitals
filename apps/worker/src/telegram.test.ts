import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  FAKE_TOKEN,
  reply,
  startFakeTelegram,
  type TelegramReply,
} from '../test/fake-telegram.ts';
import { describeError } from './loop.ts';
import { createTelegram, TelegramError } from './telegram.ts';

let telegram: Awaited<ReturnType<typeof startFakeTelegram>>;
const cleanUps: (() => unknown)[] = [];

beforeEach(async () => {
  telegram = await startFakeTelegram();
});
afterEach(async () => {
  telegram.close();
  for (const cleanUp of cleanUps.splice(0)) await cleanUp();
  vi.restoreAllMocks();
});

const client = (limitMs?: number, apiUrl = telegram.apiUrl) =>
  createTelegram({ token: FAKE_TOKEN, apiUrl }, { limitMs });

/** The error of a message that must fail. */
async function failure(limitMs?: number, apiUrl?: string) {
  const error: unknown = await client(limitMs, apiUrl)
    .sendMessage('42', 'Example is down')
    .catch((e: unknown) => e);
  if (!(error instanceof TelegramError)) throw new Error('Not a TelegramError');
  return error;
}

test('sends plain text without a link preview', async () => {
  // It would be broken as Markdown, and hidden or refused as HTML.
  const text = '*my_site <b>[x](http://a.test) & `co* is down\nhttp://b.test';

  await client().sendMessage('-1001234567890', text);

  expect(telegram.requests).toEqual([
    {
      method: 'POST',
      path: `/bot${FAKE_TOKEN}/sendMessage`,
      // Exactly this, so there is no parse_mode.
      body: {
        chat_id: '-1001234567890',
        text,
        link_preview_options: { is_disabled: true },
      },
    },
  ]);
});

test.each([
  [400, 'refused'],
  [403, 'refused'],
  [401, 'bad_token'],
  [404, 'bad_token'],
  [409, 'conflict'],
  [500, 'unknown'],
  [502, 'unknown'],
] as const)('HTTP %i means: %s', async (status, problem) => {
  telegram.answer = reply(status, { ok: false, error_code: status });

  const error = await failure();

  expect(error).toMatchObject({ problem, waitMs: null });
  expect(error.message).toContain(`HTTP ${status}`);
});

test('a 429 says how long to wait', async () => {
  telegram.answer = reply(429, { ok: false, parameters: { retry_after: 7 } });

  expect(await failure()).toMatchObject({ problem: 'limited', waitMs: 7000 });
});

test.each([
  ['no parameters', { ok: false }],
  ['no retry_after', { ok: false, parameters: {} }],
  ['null', { parameters: { retry_after: null } }],
  ['text', { parameters: { retry_after: '7' } }],
  ['zero', { parameters: { retry_after: 0 } }],
  ['negative', { parameters: { retry_after: -5 } }],
  ['a fraction', { parameters: { retry_after: 0.001 } }],
  ['more than a day', { parameters: { retry_after: 86_401 } }],
])('a 429 with a wrong wait (%s) waits 30 s', async (_name, body) => {
  telegram.answer = reply(429, body);

  expect(await failure()).toMatchObject({ problem: 'limited', waitMs: 30_000 });
});

test.each<[string, TelegramReply]>([
  ['is not JSON', (response) => response.writeHead(429).end('<html>')],
  ['never ends', (response) => response.writeHead(429).write('{"ok":')],
])('a 429 whose body %s waits 30 s', async (_name, answer) => {
  telegram.answer = answer;

  expect(await failure(200)).toMatchObject({
    problem: 'limited',
    waitMs: 30_000,
  });
});

test.each<[string, TelegramReply]>([
  ['is not JSON', (response) => response.end('<html>Hello</html>')],
  ['is empty', (response) => response.end()],
  ['is null', (response) => response.end('null')],
  ['says ok: false', reply(200, { ok: false })],
  ['has no ok', reply(200, { result: {} })],
  [
    'is cut off',
    (response) => {
      response.writeHead(200, { 'content-length': '100' });
      response.write('{"ok":true', () => response.destroy());
    },
  ],
])('a 200 whose body %s means: unknown', async (_name, answer) => {
  telegram.answer = answer;

  const error = await failure();

  expect(error.problem).toBe('unknown');
  expect(error.message).toContain('broken or incomplete');
});

test('the limit covers the wait for the headers', async () => {
  telegram.answer = () => {};

  const error = await failure(200);

  expect(error.problem).toBe('unknown');
  expect(error.message).toBe('no answer from Telegram in 0.2 s');
});

test('the limit also covers a body that keeps coming slowly', async () => {
  telegram.answer = (response) => {
    response.writeHead(200);
    const timer = setInterval(() => response.write(' '), 20);
    response.on('close', () => clearInterval(timer));
  };
  const start = performance.now();

  expect((await failure(300)).problem).toBe('unknown');

  expect(performance.now() - start).toBeGreaterThan(250);
  expect(performance.now() - start).toBeLessThan(2000);
});

test('the real limit is 5 s', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');

  await client().sendMessage('42', 'x');

  expect(timeout.mock.calls).toEqual([[5000]]);
});

test.each([301, 302, 303, 307, 308])(
  'a redirect (%i) is not followed',
  async (status) => {
    const other = await startFakeTelegram();
    cleanUps.push(() => other.close());
    telegram.answer = (response, request) => {
      const location = `${other.apiUrl}${request.url}`;
      response.writeHead(status, { location }).end();
    };

    expect((await failure()).problem).toBe('unknown');

    expect(telegram.requests).toHaveLength(1);
    expect(other.requests).toEqual([]);
  },
);

/** A server that answers every connection with these bytes. */
async function startRawServer(text: string) {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => socket.end(text));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanUps.push(() => server.close());
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// Each of these servers tries to get the token into the error.
const echo = { ok: false, description: `/bot${FAKE_TOKEN}/sendMessage` };
const failures: [string, () => Promise<TelegramError>][] = [
  ...[400, 401, 403, 404, 409, 429, 500, 200].map(
    (status): [string, () => Promise<TelegramError>] => [
      `HTTP ${status}`,
      () => {
        telegram.answer = reply(status, echo);
        return failure();
      },
    ],
  ),
  [
    'a 200 with the token as a broken body',
    () => {
      telegram.answer = (response) => response.end(`{${FAKE_TOKEN}`);
      return failure();
    },
  ],
  [
    'a redirect',
    () => {
      telegram.answer = (response, { url }) =>
        response.writeHead(302, { location: `https://a.test${url}` }).end();
      return failure();
    },
  ],
  [
    'no answer in time',
    () => {
      telegram.answer = () => {};
      return failure(100);
    },
  ],
  [
    'a closed connection',
    () => {
      telegram.answer = (response) => response.destroy();
      return failure();
    },
  ],
  // Nothing listens on port 1.
  ['a refused connection', () => failure(1000, 'http://127.0.0.1:1')],
  // The error for this one normally holds the bytes that arrived.
  [
    'an answer that is not HTTP',
    async () =>
      failure(1000, `http://${await startRawServer(`${FAKE_TOKEN}\r\n\r\n`)}`),
  ],
  [
    'an answer that is not TLS',
    async () => failure(1000, `https://${await startRawServer(FAKE_TOKEN)}`),
  ],
  // The error for this one normally holds the whole URL.
  ['a URL that can not be used', () => failure(1000, 'not a url')],
];

test.each(failures)('the token is nowhere after %s', async (_name, fail) => {
  const output: unknown[] = [];
  for (const name of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, name).mockImplementation((...all) => output.push(all));
  }
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((data) => {
      output.push(data);
      return true;
    });
  }

  const error = await fail();
  // The ways in which it could be logged or stored later.
  console.error(error);
  console.error(describeError(error));

  const everything = [
    inspect(error, { depth: Infinity, showHidden: true }),
    inspect(error.cause, { depth: Infinity, showHidden: true }),
    error.message,
    error.stack ?? '',
    String(error),
    JSON.stringify(error),
    inspect(output, { depth: Infinity, maxStringLength: Infinity }),
  ].join('\n');
  vi.restoreAllMocks();
  expect(output).toHaveLength(2);
  expect(everything).toContain('TelegramError');
  expect(error.cause).toBeUndefined();
  const secret = FAKE_TOKEN.split(':')[1]!;
  for (const part of [FAKE_TOKEN, secret, encodeURIComponent(FAKE_TOKEN)]) {
    expect(everything.includes(part)).toBe(false);
  }
});

test('reads the name of the bot', async () => {
  telegram.answer = reply(200, { ok: true, result: { username: 'my_bot' } });

  expect(await client().getBotName()).toBe('my_bot');
  expect(telegram.requests).toMatchObject([
    { path: `/bot${FAKE_TOKEN}/getMe`, body: {} },
  ]);
});

test('reads updates, and keeps the ID of those it can not use', async () => {
  const chat = { id: 42, type: 'private' };
  telegram.answer = reply(200, {
    ok: true,
    result: [
      { update_id: 7, message: { chat, text: 'hello' } },
      { update_id: 8, message: { chat: { id: -9, type: 'group' }, text: 'x' } },
      { update_id: 9, message: { chat, photo: [] } },
      { update_id: 10, something_new: {} },
    ],
  });

  expect(await client().getUpdates(7, 25_000)).toEqual([
    { id: 7, message: { chatId: '42', isPrivate: true, text: 'hello' } },
    { id: 8, message: { chatId: '-9', isPrivate: false, text: 'x' } },
    { id: 9, message: null },
    { id: 10, message: null },
  ]);
  expect(telegram.requests[0]!.body).toEqual({
    offset: 7,
    timeout: 25,
    allowed_updates: ['message'],
  });
});

test.each([undefined, null, {}, 'x', [{}], [null], [{ update_id: '7' }]])(
  'a broken result (%j) is an error',
  async (result) => {
    telegram.answer = reply(200, { ok: true, result });

    for (const call of [client().getBotName(), client().getUpdates(0, 1000)]) {
      await expect(call).rejects.toMatchObject({ problem: 'unknown' });
    }
  },
);

test('waiting for updates has a longer limit', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  telegram.answer = reply(200, { ok: true, result: [] });

  await client().getUpdates(0, 25_000);

  expect(timeout.mock.calls).toEqual([[30_000]]);
});

test('the client does not show the token either', () => {
  expect(
    inspect(client(), { depth: Infinity, showHidden: true }),
  ).not.toContain('MADE-UP');
});
