import { PrismaPg } from '@prisma/adapter-pg';
import { createDb, maintainPartitions } from '@vitals/db';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { PrismaClient } from '../../../packages/db/src/generated/client.ts';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { dropPartitions } from '../../worker/test/partitions.ts';
import { signInAs, type Call } from '../test/sign-in-as.ts';
import { startApp, type ErrorBody, type TestApp } from '../test/start-app.ts';

const { url } = testTarget();
const db = createDb(url);
const HOUR = 60 * 60;
const DAY = 24 * HOUR;
/** Midnight UTC, three days ago. There is a partition for every day near it. */
const START = Math.floor(Date.now() / (DAY * 1000) - 3) * DAY * 1000;
const at = (seconds: number) => new Date(START + seconds * 1000);
const range = (from: number, to: number) =>
  `from=${at(from).toISOString()}&to=${at(to).toISOString()}`;

let app: TestApp;
let uday: Call;
let mallory: Call;
let monitorId: number;
let otherId: number;

beforeAll(async () => {
  await maintainPartitions(url, {
    now: at(-2 * DAY),
    log: { info() {}, error() {} },
  });
  app = await startApp(db);
});
beforeEach(async () => {
  await resetDatabase(db);
  await db.user.createMany({
    data: [
      { githubId: 1n, login: 'uday' },
      { githubId: 2n, login: 'mallory' },
    ],
  });
  uday = await signInAs(db, app, 1);
  mallory = await signInAs(db, app, 2);
  monitorId = await addMonitor(1);
  otherId = await addMonitor(2);
});
afterAll(async () => {
  app.close();
  await dropPartitions(db);
  await db.$disconnect();
});

async function addMonitor(userId: number): Promise<number> {
  const { id } = await db.monitor.create({
    data: { userId, name: 'Shop', type: 'http', target: 'https://a.example/' },
  });
  return id;
}

/** Saves one good result for each time. */
const saveResults = (seconds: number[], changes = {}) =>
  db.checkResult.createMany({
    data: seconds.map((second) => ({
      monitorId,
      scheduledAt: at(second),
      startedAt: at(second),
      ok: true,
      totalMs: 100,
      ...changes,
    })),
  });
/** Saves closed incidents, each a minute long. */
const saveIncidents = (seconds: number[], changes = {}) =>
  db.incident.createMany({
    data: seconds.map((second) => ({
      monitorId,
      openedAt: at(second),
      closedAt: at(second + 60),
      closeReason: 'recovered' as const,
      cause: 'tcp_timeout',
      ...changes,
    })),
  });

interface Page {
  from: string;
  to: string;
  nextCursor: string | null;
  results?: { scheduledAt: string }[];
  incidents?: { id: number; openedAt: string }[];
}
type Kind = 'results' | 'incidents';
async function read(kind: Kind, query = '', id = monitorId): Promise<Page> {
  const reply = await uday('GET', `/api/monitors/${id}/${kind}?${query}`);
  if (reply.status !== 200) throw new Error(reply.text);
  return reply.body as Page;
}
/** The times of the results or incidents, in seconds since START. */
const secondsOf = (page: Page) =>
  [
    ...(page.results ?? []).map(({ scheduledAt }) => scheduledAt),
    ...(page.incidents ?? []).map(({ openedAt }) => openedAt),
  ].map((time) => (Date.parse(time) - START) / 1000);

/** Reads every page. After each one, the callback may change the data. */
async function readAll(kind: Kind, query: string, after = async () => {}) {
  const pages: Page[] = [];
  let cursor = '';
  do {
    const page = await read(kind, `${query}${cursor}`);
    pages.push(page);
    cursor = page.nextCursor === null ? '' : `&cursor=${page.nextCursor}`;
    await after();
    if (pages.length > 50) throw new Error('The pages never end.');
  } while (cursor !== '');
  return pages;
}

test('results have exactly these fields, newest first', async () => {
  await saveResults([0]);
  await saveResults([30], {
    ok: false,
    failureReason: 'http_status',
    statusCode: 500,
    dnsMs: 1,
    tcpMs: 2,
    tlsMs: 3,
    ttfbMs: 4,
    certExpiresAt: at(DAY),
    isRecheck: true,
  });

  expect(await read('results', range(0, 60))).toEqual({
    from: at(0).toISOString(),
    to: at(60).toISOString(),
    nextCursor: null,
    results: [
      {
        scheduledAt: at(30).toISOString(),
        startedAt: at(30).toISOString(),
        ok: false,
        failureReason: 'http_status',
        totalMs: 100,
        dnsMs: 1,
        tcpMs: 2,
        tlsMs: 3,
        ttfbMs: 4,
        statusCode: 500,
        certExpiresAt: at(DAY).toISOString(),
        isRecheck: true,
      },
      expect.objectContaining({ scheduledAt: at(0).toISOString(), ok: true }),
    ],
  });
});

test('incidents have exactly these fields, newest first', async () => {
  await saveIncidents([0]);
  await saveIncidents([600], { closedAt: null, closeReason: null });

  const { incidents } = await read('incidents', range(0, HOUR));
  expect(incidents).toEqual([
    {
      id: 2,
      openedAt: at(600).toISOString(),
      closedAt: null,
      cause: 'tcp_timeout',
      closeReason: null,
    },
    {
      id: 1,
      openedAt: at(0).toISOString(),
      closedAt: at(60).toISOString(),
      cause: 'tcp_timeout',
      closeReason: 'recovered',
    },
  ]);
});

test('without a range: a day of results, and 30 days of incidents', async () => {
  const now = (Date.now() - START) / 1000;
  await saveResults([now - DAY - 60, now - DAY + 60, now - 60]);
  await saveIncidents([now - 31 * DAY, now - 29 * DAY, now - 600]);

  const results = await read('results');
  expect(results.results).toHaveLength(2);
  expect(Date.parse(results.to) - Date.parse(results.from)).toBe(DAY * 1000);
  const incidents = await read('incidents');
  expect(incidents.incidents).toHaveLength(2);
  expect(Date.parse(incidents.to) - Date.parse(incidents.from)).toBe(
    30 * DAY * 1000,
  );
});

test('the start of a range is in it, and the end is not', async () => {
  // The end is midnight, so it is also in another partition.
  await saveResults([-1, 0, DAY - 1, DAY]);
  await saveIncidents([-120, 0, DAY - 1, DAY]);

  const day = range(0, DAY);
  expect(secondsOf(await read('results', day))).toEqual([DAY - 1, 0]);
  expect(secondsOf(await read('incidents', day))).toEqual([DAY - 1, 0]);
});

test('an incident that was still open in the range is in it too', async () => {
  // Ended before it, ended in it, and never ended.
  await saveIncidents([-3 * DAY, -10]);
  await saveIncidents([-2 * DAY], { closedAt: null, closeReason: null });

  expect(secondsOf(await read('incidents', range(0, DAY)))).toEqual([
    -10,
    -2 * DAY,
  ]);
});

test('100 rows without a limit, and at most 1000', async () => {
  await saveResults(Array.from({ length: 1001 }, (_, i) => i));

  const query = range(0, HOUR);
  expect((await read('results', query)).results).toHaveLength(100);
  const most = await read('results', `${query}&limit=1000`);
  expect(most.results).toHaveLength(1000);
  expect(most.nextCursor).not.toBeNull();
});

test('pages of results have every row once, also if new ones are added', async () => {
  // On both sides of midnight.
  await saveResults([DAY - 60, DAY - 30, DAY, DAY + 30, DAY + 60]);
  let next = DAY + 90;

  const pages = await readAll('results', `${range(0, 2 * DAY)}&limit=2`, () =>
    saveResults([next++]).then(() => {}),
  );

  expect(pages.map(secondsOf)).toEqual([
    [DAY + 60, DAY + 30],
    [DAY, DAY - 30],
    [DAY - 60],
  ]);
});

test('results of two monitors at the same times: each has its own pages', async () => {
  const times = [0, 30, 60, 90];
  await saveResults(times);
  await saveResults(times, { monitorId: otherId, totalMs: 666 });

  const pages = await readAll('results', `${range(0, HOUR)}&limit=2`);

  expect(pages.map(secondsOf)).toEqual([
    [90, 60],
    [30, 0],
  ]);
  expect(JSON.stringify(pages)).not.toContain('666');
});

test.each([1, 2, 3, 5])(
  'incidents that began at the same time, in pages of %i',
  async (limit) => {
    await saveIncidents([60, 0, 0, 0, 0, -60]);

    const pages = await readAll(
      'incidents',
      `${range(-120, HOUR)}&limit=${limit}`,
    );

    const ids = pages.flatMap((page) => page.incidents!.map(({ id }) => id));
    expect(ids).toEqual([1, 5, 4, 3, 2, 6]);
    expect(pages).toHaveLength(Math.ceil(6 / limit));
  },
);

test('a full last page says that there is no other one', async () => {
  await saveResults([0, 30]);
  const page = await read('results', `${range(0, HOUR)}&limit=2`);
  expect(page.results).toHaveLength(2);
  expect(page.nextCursor).toBeNull();
});

test('results from before a target edit are hidden, incidents are not', async () => {
  await saveResults([0, 30]);
  await saveIncidents([0], { closedAt: null, closeReason: null });
  const path = `/api/monitors/${monitorId}`;
  await uday('PATCH', path, { target: 'https://b.example/' });

  const query = range(0, HOUR);
  expect((await read('results', query)).results).toEqual([]);
  expect((await read('incidents', query)).incidents).toMatchObject([
    { openedAt: at(0).toISOString(), closeReason: 'edited' },
  ]);

  // A check of the old target can end later than the edit.
  await saveResults([60], { targetVersion: 1 });
  await saveResults([90], { targetVersion: 2 });
  expect(secondsOf(await read('results', query))).toEqual([90]);

  // Back to the first target: still another version, so still hidden.
  await uday('PATCH', path, { target: 'https://a.example/' });
  expect((await read('results', query)).results).toEqual([]);
});

const T = '2026-12-30T10:00:00Z';
describeKinds('refuses a wrong query', (kind) => [
  ['from', 'from=yesterday'],
  ['from', 'from='],
  ['from', 'from=2026-02-30T10:00:00Z'],
  ['from', 'from=2026-12-30'],
  ['from', 'from=2026-12-30T10:00:00'], // Which time zone?
  ['from', 'from=0000-01-01T00:00:00Z'],
  ['from', 'from=1999-12-31T23:59:59Z'],
  ['to', 'to=%2B275760-09-13T00:00:00Z'],
  ['from', `from=${T}&from=${T}`],
  ['from', `from=${T}&to=${T}`],
  ['from', `from=2026-12-30T11:00:00Z&to=${T}`],
  ['from', 'from=9999-12-31T23:59:59Z'], // After the default end, now.
  ['from', 'from=2000-01-01T00:00:00Z&to=9999-12-31T23:59:59Z'],
  [
    'from',
    kind === 'results'
      ? 'from=2026-11-01T00:00:00Z&to=2026-12-02T00:00:00.001Z'
      : 'from=2025-01-01T00:00:00Z&to=2026-01-02T00:00:00.001Z',
  ],
  ['limit', 'limit=0'],
  ['limit', 'limit=1001'],
  ['limit', 'limit=-1'],
  ['limit', 'limit=1e2'],
  ['limit', 'limit='],
  ['limit', 'limit=5&limit=6'],
  ['cursor', 'cursor='],
  ['cursor', 'cursor=x'],
  ['cursor', 'cursor=99999999999999999999'],
  ['cursor', `cursor=99999999999999${kind === 'results' ? '' : '_1'}`],
  ['cursor', `cursor=1767225600000${kind === 'results' ? '_1' : ''}`],
  ['cursor', `cursor=1767225600000_9999999999`],
  ['form', `form=${T}`],
  ['userId', 'userId=2'],
]);

function describeKinds(
  name: string,
  cases: (kind: Kind) => [field: string, query: string][],
) {
  for (const kind of ['results', 'incidents'] as const) {
    test.each(cases(kind))(`${kind}: ${name}, %s: %s`, async (field, query) => {
      const path = `/api/monitors/${monitorId}/${kind}?${query}`;
      const { status, body } = await uday('GET', path);
      const { code, fields } = (body as ErrorBody).error;
      expect([status, code]).toEqual([400, 'invalid_input']);
      expect(Object.keys(fields!)).toEqual([field]);
    });
  }
}

test('the longest range works, and so does another time zone', async () => {
  await saveResults([0]);
  for (const kind of ['results', 'incidents'] as const) {
    const days = kind === 'results' ? 31 : 366;
    await read(kind, range(DAY - days * DAY, DAY));
  }
  const from = at(0)
    .toISOString()
    .replace('T00:00:00.000Z', 'T05:30:00%2B05:30');
  const page = await read('results', `from=${from}&to=${at(1).toISOString()}`);
  expect(secondsOf(page)).toEqual([0]);
});

test("a second user can't read them, or learn that they exist", async () => {
  await saveResults([0]);
  await saveIncidents([0]);
  for (const kind of ['results', 'incidents'] as const) {
    for (const id of [monitorId, 999]) {
      const path = `/api/monitors/${id}/${kind}?${range(0, HOUR)}`;
      const { status, body } = await mallory('GET', path);
      expect(status).toBe(404);
      expect((body as ErrorBody).error.code).toBe('not_found');
    }
  }
});

/** The queries that one request really sends, with their plans. */
async function plansOf(path: string): Promise<string[]> {
  const spy = new PrismaClient({
    adapter: new PrismaPg({ connectionString: url }),
    log: [{ emit: 'event', level: 'query' }],
  });
  const queries: { query: string; params: string }[] = [];
  spy.$on('query', ({ query, params }) => void queries.push({ query, params }));
  const spied = await startApp(spy);
  try {
    const call = await signInAs(db, spied, 1);
    expect((await call('GET', path)).status).toBe(200);
    const plans: string[] = [];
    for (const { query, params } of queries.slice()) {
      if (!query.includes('"check_results"')) continue;
      const lines = await db.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
        `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) ${query}`,
        ...(JSON.parse(params) as unknown[]),
      );
      plans.push(lines.map((line) => line['QUERY PLAN']).join('\n'));
    }
    return plans;
  } finally {
    spied.close();
    await spy.$disconnect();
  }
}
const partitionsIn = (plan: string) =>
  [...new Set(plan.match(/check_results_\d{8}(?!_)/g))].sort();
const partition = (seconds: number) =>
  `check_results_${at(seconds).toISOString().slice(0, 10).replaceAll('-', '')}`;

test('the results query reads only the partitions in its range', async () => {
  await saveResults([-HOUR, 0, HOUR, DAY, DAY + HOUR, 2 * DAY]);
  const path = `/api/monitors/${monitorId}/results`;

  const [oneDay, ...others] = await plansOf(`${path}?${range(0, DAY)}`);
  expect(others).toEqual([]); // One request, one query for results.
  expect(partitionsIn(oneDay!)).toEqual([partition(0)]);

  const [twoDays] = await plansOf(`${path}?${range(HOUR, DAY + 2 * HOUR)}`);
  expect(partitionsIn(twoDays!)).toEqual([partition(0), partition(DAY)]);

  // The cursor is in the first day, so the second one is not needed any more.
  const [secondPage] = await plansOf(
    `${path}?${range(0, 2 * DAY)}&cursor=${at(HOUR).getTime()}`,
  );
  expect(partitionsIn(secondPage!)).toEqual([partition(0)]);
});
