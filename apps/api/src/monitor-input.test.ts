import { expect, test } from 'vitest';
import { ApiError } from './errors.ts';
import { readMonitorEdit, readNewMonitor } from './monitor-input.ts';

const site = { name: 'Shop', type: 'http', target: 'https://example.com' };

/** The problems that the caller sees, for each field. */
function problems(read: () => unknown) {
  try {
    read();
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    expect(error).toMatchObject({ status: 400, code: 'invalid_input' });
    return error.fields ?? error.message;
  }
  return null;
}
const adding = (changes: object) =>
  problems(() => readNewMonitor({ ...site, ...changes }));
const editing = (body: unknown) => problems(() => readMonitorEdit(body));

test('fills in the interval and the timeout, and writes the target one way', () => {
  expect(
    readNewMonitor({
      ...site,
      name: '  Shop ',
      target: ' HTTPS://Example.com#top ',
    }),
  ).toEqual({
    name: 'Shop',
    type: 'http',
    target: 'https://example.com/',
    intervalSeconds: 30,
    timeoutMs: 10_000,
  });
});

test.each([
  { name: 'x' },
  { name: '😀'.repeat(100) },
  { intervalSeconds: 30, timeoutMs: 29_999 },
  { intervalSeconds: 86_400, timeoutMs: 30_000 },
  { timeoutMs: 5000 },
  { type: 'tls', target: 'example.com' },
  { type: 'dns', target: 'example.com' },
  { type: 'tcp', target: '[2606:4700::1111]:53' },
  { target: `https://example.com/${'a'.repeat(1980)}` },
])('accepts %j', (changes) => {
  expect(adding(changes)).toBeNull();
});

test.each([
  ['name', { name: undefined }],
  ['name', { name: 5 }],
  ['name', { name: ' \n ' }],
  ['name', { name: '😀'.repeat(101) }],
  ['name', { name: 'two\nlines' }],
  ['name', { name: 'a\0b' }],
  ['type', { type: undefined }],
  ['type', { type: 'ping' }],
  ['target', { target: undefined }],
  ['target', { target: 'example.com' }],
  ['target', { target: 'ftp://example.com/' }],
  ['target', { target: 'https://user:pass@example.com/' }],
  ['target', { target: `https://example.com/${'a'.repeat(1981)}` }],
  // Shorter as typed, but every space is written as %20.
  ['target', { target: `https://example.com/${'a b'.repeat(500)}` }],
  ['target', { type: 'tls', target: 'https://example.com/' }],
  ['target', { type: 'dns', target: 'example.com:53' }],
  ['target', { type: 'tcp', target: 'example.com' }],
  ['intervalSeconds', { intervalSeconds: 29 }],
  ['intervalSeconds', { intervalSeconds: 86_401 }],
  ['intervalSeconds', { intervalSeconds: 60.5 }],
  ['intervalSeconds', { intervalSeconds: '60' }],
  ['intervalSeconds', { intervalSeconds: null }],
  ['timeoutMs', { timeoutMs: 4999 }],
  ['timeoutMs', { timeoutMs: 30_001, intervalSeconds: 60 }],
  // The default interval is 30 s.
  ['timeoutMs', { timeoutMs: 30_000 }],
  ['userId', { userId: 2 }],
  ['user_id', { user_id: 2 }],
  ['targetVersion', { targetVersion: 9 }],
  ['isActive', { isActive: false }],
])('refuses a wrong %s: %j', (field, changes) => {
  expect(adding(changes)).toEqual({ [field]: expect.any(String) as string });
});

test.each([
  ['http://127.0.0.1/', '127.0.0.1'],
  ['http://2130706433/', '127.0.0.1'],
  ['http://10.0.0.5:8080/admin', '10.0.0.5'],
  ['http://[::1]/', '::1'],
  ['http://169.254.169.254/latest', '169.254.169.254'],
  ['http://LOCALHOST./', 'localhost'],
])('refuses the private target %s with a clear message', (target, host) => {
  expect(adding({ target })).toEqual({
    target: `Can't monitor ${host}: private network addresses aren't allowed.`,
  });
});

test('names every wrong field at once', () => {
  const found = adding({ name: '', intervalSeconds: 1, monitorLimit: 500 });
  expect(Object.keys(found!).sort()).toEqual([
    'intervalSeconds',
    'monitorLimit',
    'name',
  ]);
});

test('an unknown field may have any name', () => {
  const body = JSON.parse('{"isActive":true,"__proto__":1}') as unknown;
  expect(Object.keys(editing(body)!)).toEqual(['__proto__']);
});

test.each([undefined, null, [], 'text', 5])(
  'a body that is %j is not a monitor',
  (body) => {
    const message = 'The body must be a JSON object.';
    expect(problems(() => readNewMonitor(body))).toBe(message);
    expect(editing(body)).toBe(message);
  },
);

test('an edit takes only the fields that it changes', () => {
  expect(readMonitorEdit({ isActive: false })).toEqual({ isActive: false });
  expect(readMonitorEdit({ name: ' New ' })).toEqual({ name: 'New' });
});

test("an edit says that the type can't be changed", () => {
  expect(editing({ type: 'http' })).toEqual({
    type: "The type can't be changed. Add a new monitor.",
  });
});

test('an edit without a change is refused', () => {
  expect(editing({})).toBe('There is nothing to change.');
});

test.each([
  ['isActive', { isActive: 'false' }],
  ['name', { name: null }],
  ['target', { target: 5 }],
  ['target', { target: 'a'.repeat(2001) }],
  ['userId', { userId: 2 }],
  ['targetVersion', { targetVersion: 2 }],
])('an edit refuses a wrong %s: %j', (field, body) => {
  expect(editing(body)).toEqual({ [field]: expect.any(String) as string });
});
