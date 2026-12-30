import { connect } from 'node:net';
import { text } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { createDb, type Db } from '@vitals/db';
import { afterEach, expect, test, vi } from 'vitest';
import {
  ORIGIN,
  startApp,
  type ErrorBody,
  type TestApp,
} from '../test/start-app.ts';

const SECRET = 'hunter2-secret';
/** Nothing listens there, and it is only asked by /health. */
const noDb = createDb('postgresql://user:password@127.0.0.1:1/nothing');

let app: TestApp;
afterEach(() => app.close());

/** A database that answers in this way. */
const fakeDb = (answer: () => Promise<unknown>) =>
  ({ $queryRaw: answer }) as unknown as Db;

/** Checks the format, and returns the status and the code. */
async function errorOf(response: Response) {
  const body = (await response.json()) as ErrorBody;
  expect(body).toEqual({
    error: {
      code: expect.any(String) as string,
      message: expect.any(String) as string,
      requestId: response.headers.get('x-request-id'),
    },
  });
  expect(response.headers.get('content-type')).toContain('application/json');
  return [response.status, body.error.code];
}

const post = (
  body: string | Buffer<ArrayBuffer>,
  type = 'application/json',
  headers = {},
) =>
  app.request('/nothing', {
    method: 'POST',
    body,
    headers: { 'content-type': type, ...headers },
  });
const waitForLog = () =>
  vi.waitFor(() => expect(app.lines).not.toHaveLength(0));

test('an unknown path has the error format, an ID and safe headers', async () => {
  app = await startApp(noDb);

  const response = await app.request('/nothing');

  const { headers } = response;
  expect(await errorOf(response)).toEqual([404, 'not_found']);
  expect(headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  expect(headers.get('cache-control')).toBe('no-store');
  expect(headers.get('content-security-policy')).toContain("'none'");
  expect(headers.get('x-content-type-options')).toBe('nosniff');
  expect(headers.get('referrer-policy')).toBe('no-referrer');
  expect(headers.has('x-powered-by')).toBe(false);
  expect(headers.has('access-control-allow-origin')).toBe(false);
});

test('a request ID from the caller is not used', async () => {
  app = await startApp(noDb);

  const response = await app.request('/nothing', {
    headers: { 'x-request-id': SECRET },
  });

  expect(response.headers.get('x-request-id')).not.toBe(SECRET);
  await waitForLog();
  expect(app.lines.join()).not.toContain(SECRET);
});

test('the log has one line, without the path, query, headers or body', async () => {
  app = await startApp(noDb);

  const response = await app.request(`/${SECRET}?code=${SECRET}`, {
    method: 'POST',
    body: JSON.stringify({ name: SECRET }),
    headers: {
      'content-type': 'application/json',
      cookie: `a=${SECRET}`,
      authorization: SECRET,
    },
  });

  await waitForLog();
  const id = response.headers.get('x-request-id');
  expect(app.lines).toEqual([
    expect.stringMatching(
      new RegExp(`^POST \\(no route\\) 404 \\d+ ms ${id}$`),
    ),
  ]);
  expect(await response.text()).not.toContain(SECRET);
});

test('a request that is cut off is logged as that', async () => {
  const asked = Promise.withResolvers<void>();
  app = await startApp(
    fakeDb(() => {
      asked.resolve();
      return new Promise(() => {});
    }),
  );
  const abort = new AbortController();
  const response = app.request('/health', { signal: abort.signal });
  await asked.promise;

  abort.abort();

  await expect(response).rejects.toThrow();
  await waitForLog();
  expect(app.lines[0]).toMatch(/^GET \/health cut off \d+ ms/);
});

test.each([
  ['a form', 'a=1', 'application/x-www-form-urlencoded'],
  ['plain text', '{"a":1}', 'text/plain'],
  ['something that only looks like JSON', '{}', 'application/jsonx'],
  ['another charset', '{}', 'application/json; charset=latin1'],
])('%s is not accepted as a body', async (_what, body, type) => {
  app = await startApp(noDb);

  expect(await errorOf(await post(body, type))).toEqual([415, 'not_json']);
});

test('a body without a type is not accepted, also if it is sent in chunks', async () => {
  app = await startApp(noDb);
  const { port } = new URL(app.url);
  const socket = connect(Number(port), '127.0.0.1');
  socket.end(
    'POST /nothing HTTP/1.1\r\nHost: x\r\nConnection: close\r\n' +
      `Origin: ${ORIGIN}\r\n` +
      'Transfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n',
  );

  expect(await text(socket)).toMatch(/^HTTP\/1.1 415 /);
});

test('a compressed body is not accepted', async () => {
  app = await startApp(noDb);

  const response = await post(gzipSync('{}'), 'application/json', {
    'content-encoding': 'gzip',
  });

  expect(await errorOf(response)).toEqual([415, 'not_json']);
});

test('broken JSON is refused without repeating it', async () => {
  app = await startApp(noDb);

  const response = await post(`{"token": ${SECRET}`);

  const copy = response.clone();
  expect(await errorOf(response)).toEqual([400, 'invalid_json']);
  expect(await copy.text()).not.toContain('hunter');
  await waitForLog();
  expect(app.lines.join()).not.toContain('hunter');
});

test('a body may have 10 kB, and not more', async () => {
  app = await startApp(noDb);
  const ofSize = (size: number) => JSON.stringify('x'.repeat(size - 4)) + '  ';
  const list = (size: number) => `[${ofSize(size - 2)}]`;

  expect(await errorOf(await post(list(10_240)))).toEqual([404, 'not_found']);
  expect(await errorOf(await post(list(10_241)))).toEqual([
    413,
    'body_too_large',
  ]);
});

test('a POST without a body needs no type', async () => {
  app = await startApp(noDb);

  const response = await app.request('/nothing', { method: 'POST' });

  expect(await errorOf(response)).toEqual([404, 'not_found']);
});

test('without Postgres, /health is a 503 that does not say why', async () => {
  app = await startApp(noDb);

  const response = await app.request('/health');

  const copy = response.clone();
  expect(await errorOf(response)).toEqual([503, 'unavailable']);
  expect(await copy.text()).not.toMatch(/postgres|database|127/i);
  await waitForLog();
  expect(app.lines.join()).not.toMatch(/password|127\.0/);
});

test('if Postgres never answers, /health fails after 2 s', async () => {
  app = await startApp(fakeDb(() => new Promise(() => {})));
  const start = Date.now();

  expect(await errorOf(await app.request('/health'))).toEqual([
    503,
    'unavailable',
  ]);
  expect(Date.now() - start).toBeLessThan(4000);
});

test('an unexpected error is a 500, and its message is shown nowhere', async () => {
  const error = Object.assign(new TypeError(`Bad value ${SECRET}`), {
    code: `with spaces ${SECRET}`,
  });
  app = await startApp(fakeDb(() => Promise.reject(error)));

  const response = await app.request('/health');

  const copy = response.clone();
  expect(await errorOf(response)).toEqual([500, 'internal']);
  expect(await copy.text()).not.toContain(SECRET);
  await vi.waitFor(() => expect(app.lines).toHaveLength(2));
  const id = response.headers.get('x-request-id');
  expect(app.lines[0]).toBe(`Request ${id} failed: TypeError`);
  expect(app.lines.join()).not.toContain(SECRET);
});
