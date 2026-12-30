import { createDb, maintainPartitions } from '@vitals/db';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { dropPartitions } from '../../worker/test/partitions.ts';
import { signInAs, type Call } from '../test/sign-in-as.ts';
import { startApp, type TestApp } from '../test/start-app.ts';

const { url } = testTarget();
const db = createDb(url);
let app: TestApp;

beforeAll(async () => {
  await maintainPartitions(url, { log: { info() {}, error() {} } });
  await resetDatabase(db);
  app = await startApp(db);
});
afterAll(async () => {
  app.close();
  await dropPartitions(db);
  await db.$disconnect();
});

/** Fills every column that a reply could show by mistake. */
async function addUser(name: string, id: number) {
  const now = new Date();
  await db.user.create({
    data: {
      githubId: 900719925474000n + BigInt(id),
      login: name,
      telegramChatId: `-10098765400${id}`,
      monitors: {
        create: {
          name: `${name}-monitor`,
          type: 'http',
          target: `https://${name}.example/`,
          state: {
            create: { status: 'down', lastScheduledAt: now, wasUp: true },
          },
          results: {
            create: {
              scheduledAt: now,
              startedAt: now,
              ok: false,
              failureReason: `${name}-reason`,
              totalMs: 1,
            },
          },
          incidents: {
            create: {
              openedAt: now,
              cause: `${name}-cause`,
              notifications: {
                create: {
                  kind: 'down',
                  chatId: `-10098765400${id}`,
                  text: `${name}-message`,
                  lastError: `${name}-error`,
                },
              },
            },
          },
        },
      },
    },
  });
}

test('no reply has a GitHub ID, a chat ID, a message or data of another user', async () => {
  await addUser('uday', 1);
  await addUser('mallory', 2);
  const call: Call = await signInAs(db, app, 1);
  // Until now, so that the result of just now is in it.
  const to = new Date(Date.now() + 60_000).toISOString();
  const monitor = { name: 'New', type: 'dns', target: 'new.example' };

  const requests: [method: string, path: string, body?: object][] = [
    ['GET', '/api/me'],
    ['GET', '/api/monitors'],
    ['POST', '/api/monitors', monitor],
    ['POST', '/api/monitors', { ...monitor, userId: 2 }],
  ];
  for (const id of [1, 2]) {
    const path = `/api/monitors/${id}`;
    requests.push(
      ['GET', path],
      ['GET', `${path}/results?to=${to}`],
      ['GET', `${path}/incidents?to=${to}`],
      ['GET', `${path}/incidents?limit=x`],
      ['PATCH', path, { name: 'Renamed' }],
      ['PATCH', path, { target: 'https://edited.example/' }],
      ['GET', `${path}/incidents?to=${to}`],
      ['PATCH', path, { target: 'http://10.0.0.5/' }],
      ['DELETE', path],
    );
  }
  const replies: string[] = [];
  for (const [method, path, body] of requests) {
    replies.push((await call(method, path, body)).text);
  }

  const all = replies.join('\n');
  // The user's own data is there, so the search below means something.
  for (const own of ['uday.example', 'uday-reason', 'uday-cause']) {
    expect(all).toContain(own);
  }
  for (const secret of [
    ...['90071992547400', '10098765400', 'mallory', '-message', '-error'],
    ...['github', 'chatId', 'chat_id', 'userId":2', 'targetVersion', 'wasUp'],
  ]) {
    expect(all).not.toContain(secret);
  }
  expect(app.lines.join('\n')).not.toMatch(/90071992547400|10098765400/);
});
