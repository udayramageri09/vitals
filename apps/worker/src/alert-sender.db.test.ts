import { CANCELLED, createDb, type Db } from '@vitals/db';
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
  FAKE_TOKEN,
  reply,
  startFakeTelegram,
  type TelegramReply,
} from '../test/fake-telegram.ts';
import { editTarget } from '../test/edit-target.ts';
import { startAlertSender, type AlertSender } from './alert-sender.ts';
import { applyResults } from './apply-results.ts';
import { forgetPaused } from './paused.ts';
import { createTelegram } from './telegram.ts';

const url = testTarget().url;
const db = createDb(url);
const otherDb = createDb(url);
const at = (seconds: number) =>
  new Date(Date.parse('2026-01-01T10:00:00Z') + seconds * 1000);
let telegram: Awaited<ReturnType<typeof startFakeTelegram>>;
let accept: TelegramReply;
const log = { info: vi.fn(), error: vi.fn<Console['error']>() };
const senders: AlertSender[] = [];

beforeAll(async () => {
  await db.$executeRaw`
    CREATE TABLE check_results_20260101 PARTITION OF check_results
    FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-01-02 00:00:00+00')`;
});

beforeEach(async () => {
  vi.clearAllMocks();
  await resetDatabase(db);
  await db.user.create({
    data: {
      githubId: 1n,
      login: 'uday',
      telegramChatId: '42',
      monitorLimit: 60,
    },
  });
  telegram = await startFakeTelegram();
  accept = telegram.answer;
});

afterEach(async () => {
  await Promise.all(senders.splice(0).map((sender) => sender.stop()));
  telegram.close();
  // Whatever happened, the token must not be anywhere.
  const stored = await db.notification.findMany();
  const logged = [...log.info.mock.calls, ...log.error.mock.calls];
  expect(JSON.stringify([stored, logged])).not.toContain(FAKE_TOKEN);
});

afterAll(async () => {
  await db.$executeRaw`DROP TABLE IF EXISTS check_results_20260101`;
  await Promise.all([db.$disconnect(), otherDb.$disconnect()]);
});

function startSender(client: Db = db, times = {}) {
  const sender = startAlertSender({
    db: client,
    telegram: createTelegram({ token: FAKE_TOKEN, apiUrl: telegram.apiUrl }),
    log,
    times: { idleMs: 20, firstRetryMs: 50, longestRetryMs: 100, ...times },
  });
  senders.push(sender);
  return sender;
}

async function addMonitor(): Promise<number> {
  const { id } = await db.monitor.create({
    data: {
      userId: 1,
      name: 'Example',
      type: 'http',
      target: 'http://a.test/',
    },
  });
  return id;
}

/** Stores one waiting message, each for an incident of its own. */
async function addMessage(
  text: string,
  { chatId = '42', createdAt = new Date() } = {},
) {
  await db.incident.create({
    data: {
      monitorId: await addMonitor(),
      openedAt: at(0),
      cause: 'tcp_timeout',
      notifications: { create: { kind: 'down', chatId, text, createdAt } },
    },
  });
}

/** Saves a result and applies it, as a worker does. */
async function check(monitorId: number, seconds: number, ok: boolean) {
  const run = { monitorId, scheduledAt: at(seconds) };
  await db.checkResult.create({
    data: {
      ...run,
      startedAt: at(seconds),
      totalMs: 100,
      ok,
      failureReason: ok ? null : 'tcp_timeout',
    },
  });
  await applyResults(db, run, { alertsOn: true });
}

const messages = () => db.notification.findMany({ orderBy: { id: 'asc' } });
type Body = { chat_id: string; text: string };
const received = () => telegram.requests.map(({ body }) => body as Body);
/** The first line of each message received, without the site. */
const titles = () => received().map(({ text }) => text.split(':')[0]);
const waitForDone = () =>
  vi.waitFor(
    async () => {
      const waiting = { sentAt: null, failedAt: null };
      expect(await db.notification.count({ where: waiting })).toBe(0);
    },
    { timeout: 10_000, interval: 20 },
  );

test('sends everything that is due without waiting in between', async () => {
  for (let i = 0; i < 30; i++) await addMessage(`message ${i}`);

  // It looks again only after a minute, so one look must send them all.
  startSender(db, { idleMs: 60_000 });
  await waitForDone();

  expect(received().map(({ text }) => text)).toEqual(
    Array.from({ length: 30 }, (_, i) => `message ${i}`),
  );
  expect(await messages()).toMatchObject(
    Array.from({ length: 30 }, () => ({ attempts: 1, lastError: null })),
  );
  expect(log.error).not.toHaveBeenCalled();
});

test('no transaction is open while Telegram takes its time', async () => {
  await addMessage('slow');
  const gate = Promise.withResolvers<void>();
  telegram.answer = (response, request) =>
    void gate.promise.then(() => accept(response, request));
  startSender(otherDb);
  await vi.waitFor(() => expect(telegram.requests).toHaveLength(1));

  const open = await db.$queryRaw`
    SELECT count(*)::int AS count FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND xact_start IS NOT NULL`;
  // This fails if the row is still locked.
  const rows = await db.$queryRaw`
    SELECT id FROM notifications FOR UPDATE NOWAIT`;
  gate.resolve();

  expect(open).toEqual([{ count: 0 }]);
  expect(rows).toHaveLength(1);
  await waitForDone();
});

test('two senders at once send each message once, and each chat in order', async () => {
  for (let i = 0; i < 60; i++) {
    await addMessage(`message ${i}`, { chatId: String(i % 6) });
  }
  let open = 0;
  let most = 0;
  telegram.answer = (response, request) => {
    most = Math.max(most, ++open);
    setTimeout(() => {
      open--;
      accept(response, request);
    }, 5);
  };

  startSender(db);
  startSender(otherDb);
  await waitForDone();

  expect(most).toBe(2);
  expect(telegram.requests).toHaveLength(60);
  for (let chat = 0; chat < 6; chat++) {
    const texts = received()
      .filter(({ chat_id }) => chat_id === String(chat))
      .map(({ text }) => text);
    expect(texts).toEqual(
      Array.from({ length: 10 }, (_, i) => `message ${i * 6 + chat}`),
    );
  }
});

test('Telegram is down during a whole outage: both messages arrive later, in order', async () => {
  const id = await addMonitor();
  telegram.answer = (response) => response.destroy();
  startSender();
  startSender(otherDb);

  await check(id, 0, false);
  await check(id, 5, false);
  await vi.waitFor(() =>
    expect(telegram.requests.length).toBeGreaterThanOrEqual(2),
  );
  await check(id, 60, true);
  await check(id, 65, true);
  const soFar = telegram.requests.length;
  await vi.waitFor(() =>
    expect(telegram.requests.length).toBeGreaterThanOrEqual(soFar + 2),
  );
  // "Back up" is stored, but it isn't even tried before "down" has arrived.
  expect(await messages()).toMatchObject([
    { kind: 'down', sentAt: null, lastError: expect.any(String) as string },
    { kind: 'up', sentAt: null, attempts: 0 },
  ]);
  expect(new Set(titles())).toEqual(new Set(['DOWN']));

  telegram.requests.length = 0;
  telegram.answer = accept;
  await waitForDone();

  expect(titles()).toEqual(['DOWN', 'BACK UP']);
  expect(received()[1]!.text).toContain('The outage lasted 1 min.');
  // Not checked here: "Alerts can be sent again." Only a sender that had
  // trouble logs it, and the other one may have sent both messages.
});

test('one sender logs that alerts can not be sent, and later that they can', async () => {
  telegram.answer = (response) => response.destroy();
  startSender();
  await addMessage('hello');
  await vi.waitFor(() =>
    expect(log.error).toHaveBeenCalledWith(
      expect.stringMatching(/^Alerts can't be sent, trying again: /),
    ),
  );
  expect(log.info).not.toHaveBeenCalled();

  telegram.requests.length = 0;
  telegram.answer = accept;
  await waitForDone();

  expect(received().map(({ text }) => text)).toEqual(['hello']);
  // It is logged just after the message was saved as sent.
  await vi.waitFor(
    () => expect(log.info.mock.calls).toEqual([['Alerts can be sent again.']]),
    { timeout: 2000 },
  );
});

test('"back up" waits for "down" even if the user has changed the chat', async () => {
  const id = await addMonitor();
  await check(id, 0, false);
  await check(id, 5, false);
  await db.user.updateMany({ data: { telegramChatId: '43' } });
  await check(id, 60, true);
  await check(id, 65, true);
  telegram.answer = reply(500, { ok: false });
  startSender();
  await vi.waitFor(() =>
    expect(telegram.requests.length).toBeGreaterThanOrEqual(3),
  );
  expect(new Set(titles())).toEqual(new Set(['DOWN']));

  telegram.requests.length = 0;
  telegram.answer = accept;
  await waitForDone();

  expect(received().map(({ chat_id }) => chat_id)).toEqual(['42', '43']);
  expect(titles()).toEqual(['DOWN', 'BACK UP']);
});

test('paused while Telegram is down: the old message never arrives', async () => {
  const id = await addMonitor();
  telegram.answer = reply(502, { ok: false });
  startSender();
  await check(id, 0, false);
  await check(id, 5, false);
  await vi.waitFor(() =>
    expect(telegram.requests.length).toBeGreaterThanOrEqual(2),
  );

  await db.monitor.update({ where: { id }, data: { isActive: false } });
  await forgetPaused(db);
  telegram.requests.length = 0;
  telegram.answer = accept;
  // Another message shows that the sender works again.
  await addMessage('later');
  await waitForDone();

  expect(received().map(({ text }) => text)).toEqual(['later']);
  expect((await messages())[0]).toMatchObject({
    sentAt: null,
    lastError: CANCELLED.paused,
  });
  expect(await db.incident.findFirst()).toMatchObject({
    closeReason: 'paused',
  });
});

test('paused while a message is on its way: that is not an error', async () => {
  const id = await addMonitor();
  await check(id, 0, false);
  await check(id, 5, false);
  const gate = Promise.withResolvers<void>();
  telegram.answer = (response, request) =>
    void gate.promise.then(() => accept(response, request));
  startSender();
  await vi.waitFor(() => expect(telegram.requests).toHaveLength(1));

  await db.monitor.update({ where: { id }, data: { isActive: false } });
  await forgetPaused(db);
  gate.resolve();
  telegram.answer = accept;
  await addMessage('later');
  await waitForDone();

  expect(telegram.requests).toHaveLength(2);
  expect(log.error).not.toHaveBeenCalled();
});

test.each([
  ['Telegram takes it', 200],
  ['Telegram fails', 502],
  ['the chat is at its limit', 429],
  ['the bot is blocked', 403],
])(
  'a target edited while its message is being sent: %s',
  async (_name, status) => {
    const id = await addMonitor();
    await check(id, 0, false);
    await check(id, 5, false);
    const gate = Promise.withResolvers<void>();
    const answer = status === 200 ? accept : reply(status, { ok: false });
    telegram.answer = (response, request) =>
      void gate.promise.then(() => answer(response, request));
    startSender();
    await vi.waitFor(() => expect(telegram.requests).toHaveLength(1));

    // The edit doesn't wait for Telegram, which has not answered yet.
    await editTarget(db, id, 'http://new.test/');
    const cancelled = { sentAt: null, lastError: CANCELLED.edited };
    expect(await messages()).toMatchObject([cancelled]);
    gate.resolve();
    telegram.answer = accept;
    // The site works again, and another message shows that the sender does.
    await check(id, 30, true);
    await check(id, 35, true);
    await addMessage('later');
    await waitForDone();

    // Not sent again, and no "back up" for an incident that was ended.
    const [first, ...others] = received().map(({ text }) => text);
    expect(first).toContain('a.test');
    expect(others).toEqual(['later']);
    expect((await messages())[0]).toMatchObject(cancelled);
    expect(await db.incident.findFirst()).toMatchObject({
      closeReason: 'edited',
    });
  },
);

test('a 429 waits as long as Telegram says, and other chats do not', async () => {
  await addMessage('limited', { chatId: '1' });
  await addMessage('same chat', { chatId: '1' });
  await addMessage('other chat', { chatId: '2' });
  const times: number[] = [];
  telegram.answer = (response, request) => {
    times.push(Date.now());
    if (times.length > 1) return accept(response, request);
    reply(429, { ok: false, parameters: { retry_after: 1 } })(
      response,
      request,
    );
  };
  startSender();
  await waitForDone();

  expect(received().map(({ text }) => text)).toEqual([
    'limited',
    'other chat',
    'limited',
    'same chat',
  ]);
  expect(times[2]! - times[0]!).toBeGreaterThanOrEqual(1000);
});

test('a 429 for two chats in a row stops all sending for a while', async () => {
  for (let i = 0; i < 5; i++) await addMessage(`${i}`, { chatId: String(i) });
  telegram.answer = reply(429, { ok: false, parameters: { retry_after: 60 } });
  startSender();
  await vi.waitFor(() => expect(telegram.requests).toHaveLength(2));
  await new Promise((resolve) => setTimeout(resolve, 200));

  expect(telegram.requests).toHaveLength(2);
});

test('a 403 gives up at once, and the next messages are still sent', async () => {
  await addMessage('blocked', { chatId: '1' });
  await addMessage('blocked too', { chatId: '1' });
  await addMessage('fine', { chatId: '2' });
  telegram.answer = (response, request) =>
    received().at(-1)!.chat_id === '1'
      ? reply(403, { ok: false })(response, request)
      : accept(response, request);
  startSender();
  await waitForDone();

  expect(telegram.requests).toHaveLength(3);
  const refused = {
    attempts: 1,
    sentAt: null,
    lastError: 'the bot may not write to this chat (HTTP 403)',
  };
  expect(await messages()).toMatchObject([
    refused,
    refused,
    { attempts: 1, failedAt: null, lastError: null },
  ]);
  expect(log.error).toHaveBeenCalledWith(
    'Alert 1 given up: the bot may not write to this chat (HTTP 403)',
  );
});

test('gives up after 24 hours, without sending it late', async () => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  await addMessage('too old', { createdAt: hoursAgo(24.1) });
  await addMessage('old', { createdAt: hoursAgo(23.9) });
  startSender();
  await waitForDone();

  expect(received().map(({ text }) => text)).toEqual(['old']);
  expect(await messages()).toMatchObject([
    { sentAt: null, lastError: 'not sent within 24 hours' },
    { failedAt: null },
  ]);
});

test('the wait after a failure doubles, up to a limit', async () => {
  await addMessage('x');
  const times: number[] = [];
  telegram.answer = (response, request) => {
    times.push(performance.now());
    reply(500, { ok: false })(response, request);
  };
  startSender(db, { firstRetryMs: 100, longestRetryMs: 400, idleMs: 10 });
  await vi.waitFor(() => expect(times).toHaveLength(6), { timeout: 5000 });

  const waits = times.slice(1).map((time, i) => time - times[i]!);
  // Each wait is at least this long. The loop may add a little.
  for (const [i, least] of [100, 200, 400, 400, 400].entries()) {
    expect(waits[i]).toBeGreaterThanOrEqual(least - 5);
    expect(waits[i]).toBeLessThan(least + 300);
  }
  // Logged once, not for each attempt.
  expect(log.error).toHaveBeenCalledTimes(1);
});

test('stopping finishes the message being sent, and starts no other', async () => {
  await addMessage('first');
  await addMessage('second');
  telegram.answer = (response, request) =>
    setTimeout(() => accept(response, request), 300);
  const sender = startSender();
  await vi.waitFor(() => expect(telegram.requests).toHaveLength(1));

  await sender.stop();

  expect(telegram.requests).toHaveLength(1);
  expect(await messages()).toMatchObject([
    { sentAt: expect.any(Date) as Date },
    { sentAt: null, attempts: 0 },
  ]);
});
