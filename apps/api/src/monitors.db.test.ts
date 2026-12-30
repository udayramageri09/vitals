import { CANCELLED, createDb, lockMonitor } from '@vitals/db';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { signInAs, type Call } from '../test/sign-in-as.ts';
import { startApp, type ErrorBody, type TestApp } from '../test/start-app.ts';

const db = createDb(testTarget().url);
const otherDb = createDb(testTarget().url);
const site = { name: 'Shop', type: 'http', target: 'https://example.com/' };
const at = new Date('2026-12-30T10:00:00Z');
/** Run after each test, also after one that failed. */
const cleanUps: (() => Promise<void>)[] = [];
let app: TestApp;
let uday: Call;
/** Another user, who must never see or change what uday has. */
let mallory: Call;

beforeAll(async () => {
  app = await startApp(db);
});
beforeEach(async () => {
  await resetDatabase(db);
  await db.user.createMany({
    data: [
      { githubId: 987654321n, login: 'uday', telegramChatId: '4242' },
      { githubId: 123456789n, login: 'mallory', telegramChatId: '6666' },
    ],
  });
  uday = await signInAs(db, app, 1);
  mallory = await signInAs(db, app, 2);
});
afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0)) await cleanUp();
});
afterAll(async () => {
  app.close();
  await Promise.all([db.$disconnect(), otherDb.$disconnect()]);
});

type Monitor = Record<string, unknown> & { id: number; status: string | null };
async function add(call = uday, changes = {}): Promise<Monitor> {
  const reply = await call('POST', '/api/monitors', { ...site, ...changes });
  expect(reply.status).toBe(201);
  return (reply.body as { monitor: Monitor }).monitor;
}
const listOf = async (call: Call) =>
  ((await call('GET', '/api/monitors')).body as { monitors: Monitor[] })
    .monitors;
const errorOf = (reply: { body: unknown }) => (reply.body as ErrorBody).error;
const saveState = (monitorId: number, changes = {}) =>
  db.monitorState.create({
    data: {
      monitorId,
      status: 'up',
      lastScheduledAt: at,
      wasUp: true,
      ...changes,
    },
  });

test('adds a monitor, and shows it alone and in the list', async () => {
  const monitor = await add();

  // Exactly these fields, so nothing about the user or the engine.
  expect(monitor).toEqual({
    id: 1,
    ...site,
    intervalSeconds: 30,
    timeoutMs: 10_000,
    isActive: true,
    createdAt: expect.any(String) as string,
    status: null,
  });
  expect((await uday('GET', '/api/monitors/1')).body).toEqual({ monitor });
  expect(await listOf(uday)).toEqual([monitor]);
  expect(await db.monitor.findFirst()).toMatchObject({ userId: 1 });
});

test('every user has a list of their own, oldest first', async () => {
  await add(uday, { name: 'one' });
  await add(mallory, { name: 'other' });
  await add(uday, { name: 'two' });

  const names = async (call: Call) => (await listOf(call)).map((m) => m.name);
  expect(await names(uday)).toEqual(['one', 'two']);
  expect(await names(mallory)).toEqual(['other']);
});

test.each(['up', 'suspect', 'down', 'recovering'] as const)(
  'shows the status %s',
  async (status) => {
    const { id } = await add();
    const since = ['suspect', 'recovering'].includes(status) ? at : null;
    const reason = status === 'suspect' ? 'tcp_timeout' : null;
    await saveState(id, { status, since, reason });

    expect(await listOf(uday)).toMatchObject([{ status }]);
  },
);

test('no status while it is paused, or if every check was blocked', async () => {
  const { id } = await add();
  await saveState(id, { wasUp: false });
  expect(await listOf(uday)).toMatchObject([{ status: null }]);

  await db.monitorState.update({
    where: { monitorId: id },
    data: { wasUp: true },
  });
  expect(await listOf(uday)).toMatchObject([{ status: 'up' }]);
  // The worker deletes the state only some seconds later.
  const paused = await uday('PATCH', `/api/monitors/${id}`, {
    isActive: false,
  });
  expect(paused.body).toMatchObject({
    monitor: { isActive: false, status: null },
  });
});

test('pauses and resumes', async () => {
  const { id } = await add();
  for (const isActive of [false, true]) {
    const reply = await uday('PATCH', `/api/monitors/${id}`, { isActive });
    expect(reply).toMatchObject({
      status: 200,
      body: { monitor: { isActive } },
    });
    expect(await db.monitor.findFirst()).toMatchObject({ isActive });
  }
});

test('an edit of the name, the times or a pause keeps the state and the incident', async () => {
  const { id } = await add();
  await saveState(id, { status: 'down' });
  await db.incident.create({
    data: {
      monitorId: id,
      openedAt: at,
      cause: 'tcp_timeout',
      notifications: { create: { kind: 'down', chatId: '4242', text: 'x' } },
    },
  });
  const saved = async () => [
    await db.monitorState.findMany(),
    await db.incident.findMany({ include: { notifications: true } }),
  ];
  const before = await saved();

  for (const change of [
    { name: 'New' },
    { intervalSeconds: 300 },
    { timeoutMs: 20_000 },
    { isActive: false },
    { isActive: true },
  ]) {
    const reply = await uday('PATCH', `/api/monitors/${id}`, change);
    expect(reply).toMatchObject({ status: 200, body: { monitor: change } });
    expect(await saved()).toEqual(before);
  }
  expect(await db.monitor.findFirst()).toMatchObject({
    name: 'New',
    intervalSeconds: 300,
    timeoutMs: 20_000,
    targetVersion: 1,
  });
});

test('an edit checks the times together with the saved ones', async () => {
  const { id } = await add(uday, { intervalSeconds: 60, timeoutMs: 30_000 });

  const shorter = await uday('PATCH', `/api/monitors/${id}`, {
    intervalSeconds: 30,
  });
  expect(shorter.status).toBe(400);
  expect(errorOf(shorter)).toMatchObject({
    code: 'invalid_input',
    fields: { timeoutMs: 'The timeout must be shorter than the interval.' },
  });

  const both = { intervalSeconds: 30, timeoutMs: 5000 };
  expect((await uday('PATCH', `/api/monitors/${id}`, both)).status).toBe(200);
});

/** Holds the monitor's lock until release() is called. */
async function holdLock(id: number) {
  const locked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const holder = otherDb.$transaction(
    async (tx) => {
      await lockMonitor(tx, id);
      locked.resolve();
      await gate.promise;
    },
    { timeout: 20_000 },
  );
  await locked.promise;
  const release = async () => {
    gate.resolve();
    await holder;
  };
  cleanUps.push(release);
  return release;
}

/** Resolves once this many sessions wait for a lock. */
const waitForBlocked = (blocked: number) =>
  expect
    .poll(
      () => otherDb.$queryRaw`
        SELECT count(*)::int AS blocked FROM pg_stat_activity
        WHERE datname = current_database()
          AND cardinality(pg_blocking_pids(pid)) > 0`,
      { timeout: 3000 },
    )
    .toEqual([{ blocked }]);

/** A monitor with an outage, whose message was not sent yet. */
async function addDown(changes = {}): Promise<number> {
  const { id } = await add(uday, changes);
  await saveState(id, { status: 'down' });
  await db.incident.create({
    data: {
      monitorId: id,
      openedAt: at,
      cause: 'tcp_timeout',
      notifications: { create: { kind: 'down', chatId: '4242', text: 'x' } },
    },
  });
  return id;
}

/** Everything that an edit of the target may change. */
const everything = async () => ({
  monitors: await db.monitor.findMany(),
  states: await db.monitorState.findMany(),
  incidents: await db.incident.findMany({ include: { notifications: true } }),
});

test('a new target ends the incident, its message and the state', async () => {
  const id = await addDown();

  const reply = await uday('PATCH', `/api/monitors/${id}`, {
    target: 'https://NEW.example.com#top',
    name: 'New',
  });

  const target = 'https://new.example.com/';
  expect(reply).toMatchObject({
    status: 200,
    body: { monitor: { target, name: 'New', status: null } },
  });
  expect(await everything()).toMatchObject({
    monitors: [{ target, name: 'New', targetVersion: 2 }],
    states: [],
    incidents: [
      {
        closedAt: expect.any(Date) as Date,
        closeReason: 'edited',
        notifications: [{ sentAt: null, lastError: CANCELLED.edited }],
      },
    ],
  });
});

test('the same target, written in another way, changes nothing', async () => {
  const id = await addDown();
  // As if it was added with SQL.
  await db.monitor.update({
    where: { id },
    data: { target: 'https://Example.com' },
  });
  const before = await everything();

  for (const target of [
    'https://example.com/#top',
    'HTTPS://EXAMPLE.COM:443',
  ]) {
    const reply = await uday('PATCH', `/api/monitors/${id}`, { target });
    expect(reply.status).toBe(200);
  }

  expect(await everything()).toEqual(before);
});

test.each([
  ['a private target', { target: 'http://10.0.0.5/' }],
  ['a target of another type', { target: 'example.com:443' }],
  [
    'a good target with a bad time',
    { target: 'https://new.example.com/', timeoutMs: 30_000 },
  ],
])('%s changes nothing, also not the incident', async (_name, body) => {
  const id = await addDown();
  const before = await everything();

  const reply = await uday('PATCH', `/api/monitors/${id}`, body);

  expect([reply.status, errorOf(reply).code]).toEqual([400, 'invalid_input']);
  expect(await everything()).toEqual(before);
});

test('if the new target can not be saved, the incident stays open', async () => {
  const id = await addDown();
  const before = await everything();
  await db.$executeRaw`
    ALTER TABLE monitors ADD CONSTRAINT test_no_edit
    CHECK (target_version < 2) NOT VALID`;
  cleanUps.push(async () => {
    await db.$executeRaw`ALTER TABLE monitors DROP CONSTRAINT test_no_edit`;
  });

  const reply = await uday('PATCH', `/api/monitors/${id}`, {
    target: 'https://new.example.com/',
  });

  expect(reply.status).toBe(500);
  expect(await everything()).toEqual(before);
});

test('two new targets at once: both count, and the incident ends once', async () => {
  const id = await addDown();
  const release = await holdLock(id);
  const targets = ['https://a.example.com/', 'https://b.example.com/'];
  const edits = targets.map((target) =>
    uday('PATCH', `/api/monitors/${id}`, { target }),
  );
  await waitForBlocked(2);
  await release();

  const replies = await Promise.all(edits);
  expect(replies.map(({ status }) => status)).toEqual([200, 200]);
  const { monitors, states, incidents } = await everything();
  expect(monitors).toMatchObject([{ targetVersion: 3 }]);
  expect(targets).toContain(monitors[0]!.target);
  expect(states).toEqual([]);
  expect(incidents).toMatchObject([{ closeReason: 'edited' }]);
});

test('the same new target twice at once counts as one edit', async () => {
  const id = await addDown();
  const release = await holdLock(id);
  const edits = [1, 2].map(() =>
    uday('PATCH', `/api/monitors/${id}`, { target: 'https://a.example.com/' }),
  );
  await waitForBlocked(2);
  await release();

  await Promise.all(edits);
  expect(await db.monitor.findFirst()).toMatchObject({ targetVersion: 2 });
});

test('two edits at once can not make the timeout too long together', async () => {
  const { id } = await add(uday, { intervalSeconds: 60 });
  const release = await holdLock(id);
  // Each is fine alone. The second one must see what the first one saved.
  const edits = [{ intervalSeconds: 30 }, { timeoutMs: 30_000 }].map((edit) =>
    uday('PATCH', `/api/monitors/${id}`, edit),
  );
  await waitForBlocked(2);
  await release();

  const statuses = (await Promise.all(edits)).map(({ status }) => status);
  expect(statuses.sort()).toEqual([200, 400]);
});

test('an edit that waits too long is a 503, and changes nothing', async () => {
  const { id } = await add();
  // The API's own client has a time limit for each query too.
  const limitedDb = createDb(testTarget().url, { queryTimeoutMs: 500 });
  const limited = await startApp(limitedDb);
  cleanUps.push(async () => {
    limited.close();
    await limitedDb.$disconnect();
  });
  const call = await signInAs(db, limited, 1);
  const release = await holdLock(id);

  const reply = await call('PATCH', `/api/monitors/${id}`, { name: 'New' });
  await release();

  expect([reply.status, errorOf(reply).code]).toEqual([503, 'unavailable']);
  expect(await db.monitor.findFirst()).toMatchObject({ name: 'Shop' });
});

test('deletes a monitor with its history, and nothing else', async () => {
  const { id } = await add();
  const { id: other } = await add();
  for (const monitorId of [id, other]) {
    await saveState(monitorId);
    await db.incident.create({
      data: { monitorId, openedAt: at, cause: 'tcp_timeout' },
    });
  }

  const reply = await uday('DELETE', `/api/monitors/${id}`);

  expect([reply.status, reply.text]).toEqual([204, '']);
  const left = [{ monitorId: other }];
  expect(await db.monitorState.findMany()).toMatchObject(left);
  expect(await db.incident.findMany()).toMatchObject(left);
  expect((await uday('DELETE', `/api/monitors/${id}`)).status).toBe(404);
});

test('a monitor over the limit is a 409, and paused ones count', async () => {
  await db.user.update({ where: { id: 1 }, data: { monitorLimit: 2 } });
  await add();
  const { id } = await add();
  await uday('PATCH', `/api/monitors/${id}`, { isActive: false });

  const reply = await uday('POST', '/api/monitors', site);
  expect(reply.status).toBe(409);
  expect(errorOf(reply)).toMatchObject({
    code: 'monitor_limit',
    message: 'You can have 2 monitors, and paused ones count.',
  });

  await add(mallory); // Another user's limit is their own.
  await uday('DELETE', `/api/monitors/${id}`);
  await add();
});

test('ten requests at once can not go over the limit', async () => {
  await db.user.update({ where: { id: 1 }, data: { monitorLimit: 3 } });
  const replies = await Promise.all(
    Array.from({ length: 10 }, () => uday('POST', '/api/monitors', site)),
  );
  const added = replies.filter(({ status }) => status === 201);
  expect(added).toHaveLength(3);
  expect(replies.filter(({ status }) => status === 409)).toHaveLength(7);
  expect(await db.monitor.count()).toBe(3);
});

test('a wrong field gives a 400 with its name, and saves nothing', async () => {
  const reply = await uday('POST', '/api/monitors', { ...site, userId: 2 });
  expect(reply.status).toBe(400);
  expect(errorOf(reply)).toEqual({
    code: 'invalid_input',
    message: 'Some fields are not valid.',
    fields: { userId: 'Unknown field.' },
    requestId: expect.any(String) as string,
  });
  expect(await db.monitor.count()).toBe(0);
});

test('a PATCH can not give a monitor away or raise a limit', async () => {
  const { id } = await add();
  for (const body of [
    { userId: 2 },
    { user: { id: 2 } },
    { monitorLimit: 99 },
  ]) {
    const reply = await uday('PATCH', `/api/monitors/${id}`, body);
    expect(reply.status).toBe(400);
  }
  expect(await db.monitor.findFirst()).toMatchObject({ userId: 1 });
});

/** Every route for one monitor. */
const ROUTES: [method: string, path: string, body?: object][] = [
  ['GET', ''],
  ['PATCH', '', { name: 'Mine now' }],
  ['PATCH', '', { isActive: false }],
  ['PATCH', '', { target: 'https://mine.example.com/' }],
  ['DELETE', ''],
  ['GET', '/results'],
  ['GET', '/incidents'],
  // Also with a wrong query, or the reply would tell that it exists.
  ['GET', '/results?limit=0'],
  ['GET', '/incidents?limit=0'],
];

test.each(ROUTES)(
  "%s %s of someone else's monitor is the same 404 as of none",
  async (method, path, body) => {
    const { id } = await add();
    await saveState(id, { status: 'down' });
    const before = await db.monitor.findMany();

    const replies = [];
    for (const which of [id, 999, 0, -1, '01', '1.5', 'x', 2 ** 31, '1e0']) {
      const reply = await mallory(
        method,
        `/api/monitors/${which}${path}`,
        body,
      );
      const { requestId, ...error } = errorOf(reply);
      expect(requestId).toEqual(expect.any(String));
      replies.push({ status: reply.status, error });
    }

    const same = { code: 'not_found', message: 'There is nothing here.' };
    expect(replies).toEqual(replies.map(() => ({ status: 404, error: same })));
    expect(await db.monitor.findMany()).toEqual(before);
    // The owner still can.
    const own = await uday(method, `/api/monitors/${id}${path}`, body);
    const good = method === 'DELETE' ? 204 : 200;
    expect(own.status).toBe(path.includes('limit=0') ? 400 : good);
  },
);

test("someone else's edit does not even wait for the monitor's lock", async () => {
  const { id } = await add();
  const release = await holdLock(id);
  const reply = await mallory('PATCH', `/api/monitors/${id}`, { name: 'x' });
  expect(reply.status).toBe(404);
  await release();
});

test('without a session every route is a 401', async () => {
  const { id } = await add();
  for (const [method, path] of ROUTES) {
    const reply = await app.request(`/api/monitors/${id}${path}`, { method });
    expect(reply.status).toBe(401);
  }
  expect((await app.request('/api/monitors')).status).toBe(401);
  expect((await app.request('/api/monitors', { method: 'POST' })).status).toBe(
    401,
  );
});
