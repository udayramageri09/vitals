import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createDb } from '@vitals/db';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { json, type Answer } from '../test/fake-github.ts';
import { findGitHubUser } from './github.ts';
import { askYes, invite } from './invite.ts';

const db = createDb(testTarget().url);
const FRIEND = {
  id: 583_231,
  login: 'Friend',
  type: 'User',
  created_at: '2011-01-25T18:44:36Z',
};
let answer: Answer;
let paths: string[] = [];
let printed: string[] = [];
const server = createServer((request, response: ServerResponse) => {
  paths.push(request.url!);
  answer(response);
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
beforeEach(async () => {
  await resetDatabase(db);
  answer = json(200, FRIEND);
  paths = [];
  printed = [];
});
afterAll(async () => {
  server.closeAllConnections();
  server.close();
  await db.$disconnect();
});

function run(login: string, says = true) {
  const { port } = server.address() as AddressInfo;
  const confirm = vi.fn(() => Promise.resolve(says));
  const done = invite({
    db,
    login,
    confirm,
    findUser: (name) =>
      findGitHubUser(name, {
        apiUrl: `http://127.0.0.1:${port}`,
        limitMs: 300,
      }),
    print: (line) => printed.push(line),
  });
  return { confirm, done };
}

test('it looks up the ID, shows who it is, asks, and then adds a row', async () => {
  const { confirm, done } = run('friend');
  await done;

  expect(paths).toEqual(['/users/friend']);
  expect(confirm).toHaveBeenCalledWith('Let Friend sign in? Type yes: ');
  expect(printed).toEqual([
    'GitHub: Friend, ID 583231, has an account since 2011-01-25.',
    'Check that it is the right person: https://github.com/Friend',
    'Saved: Friend can sign in.',
  ]);
  expect(await db.user.findMany()).toMatchObject([
    { githubId: 583_231n, login: 'Friend', monitorLimit: 20 },
  ]);
});

test('without a yes nothing is saved', async () => {
  await run('friend', false).done;

  expect(printed.at(-1)).toBe('Nothing was saved.');
  expect(await db.user.count()).toBe(0);
});

test('somebody who can already sign in is not changed', async () => {
  const data = { githubId: 583_231n, login: 'old-name', monitorLimit: 5 };
  await db.user.create({ data });

  const { confirm, done } = run('friend');
  await done;

  expect(confirm).not.toHaveBeenCalled();
  expect(printed.at(-1)).toContain('can already sign in, as old-name');
  expect(await db.user.findMany()).toMatchObject([data]);
});

test('it warns if another user had the login before', async () => {
  await db.user.create({ data: { githubId: 9n, login: 'FRIEND' } });

  await run('friend').done;

  expect(printed.join('\n')).toContain('with the GitHub ID 9, had this login');
  expect(await db.user.count()).toBe(2);
});

test.each<[string, Answer, string]>([
  ['nobody has the login', json(404, {}), 'no person with the login'],
  [
    'it is an organization',
    json(200, { ...FRIEND, type: 'Organization' }),
    'no person with the login',
  ],
  [
    'the answer is about somebody else',
    json(200, { ...FRIEND, login: 'other' }),
    'no person with the login',
  ],
  ['there were too many requests', json(403, {}), 'too many requests'],
  ['GitHub fails', json(500, { a: 'hunter2' }), 'HTTP 500'],
  ['GitHub never answers', () => {}, 'no full answer in 0.3 s'],
  ['the ID is missing', json(200, { ...FRIEND, id: null }), 'no valid ID'],
  [
    'the date is broken',
    json(200, { ...FRIEND, created_at: 'hunter2' }),
    'no creation date',
  ],
])('if %s, it asks nothing and saves nothing', async (_what, reply, reason) => {
  answer = reply;

  const { confirm, done } = run('friend');

  await expect(done).rejects.toThrow(reason);
  await expect(done).rejects.not.toThrow('hunter2');
  expect(confirm).not.toHaveBeenCalled();
  expect(await db.user.count()).toBe(0);
});

test.each(['583231/../x', '../user', 'a b', '-a', 'a'.repeat(40), '%'])(
  '%s is no login, so GitHub is not asked',
  async (login) => {
    await expect(run(login).done).rejects.toThrow('not a GitHub login');
    expect(paths).toEqual([]);
  },
);

test.each([
  ['yes\n', true],
  [' YES \n', true],
  ['y\n', false],
  ['no\n', false],
  ['\n', false],
  // The input ends, such as in a script without a terminal.
  ['', false],
])('the answer %j counts as %s', async (typed, expected) => {
  const input = new PassThrough();
  const answered = askYes('Sure? ', input, new PassThrough());
  input.end(typed);

  expect(await answered).toBe(expected);
});

test.each([
  [[], {}, 'Usage: npm run invite -- <login>'],
  [['1', 'friend'], {}, 'Usage: npm run invite -- <login>'],
  [['friend'], {}, 'DATABASE_URL is not set'],
  [['friend'], { DATABASE_URL: 'user:hunter2@x' }, 'DATABASE_URL must be'],
  [['a b'], { DATABASE_URL: testTarget().url }, 'not a GitHub login'],
])('the script with %j says what is wrong', async (args, env, message) => {
  const script = fileURLToPath(
    new URL('../scripts/invite.ts', import.meta.url),
  );
  const { code, output } = await new Promise<{ code: unknown; output: string }>(
    (resolve) =>
      execFile(
        process.execPath,
        [script, ...args],
        { env: { PATH: process.env.PATH, ...env } },
        (error, stdout, stderr) =>
          resolve({ code: error?.code, output: stdout + stderr }),
      ),
  );

  expect(code).toBe(1);
  expect(output).toContain(message);
  expect(output).not.toContain('hunter2');
});
