import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createDb } from '@vitals/db';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import { resetDatabase } from '../../../packages/db/test/reset.ts';
import { testTarget } from '../../../packages/db/test/test-url.ts';
import { startHttpServer } from '../../../packages/probe/test/http-server.ts';
import { localProbe } from '../test/local-probe.ts';
import { workerEnv } from '../test/worker-env.ts';
import { addSite, type AddSiteOptions } from './add-site.ts';

const { url: databaseUrl } = testTarget();
const db = createDb(databaseUrl);
const CHAT_ID = '777000777';
let status: number;
let server: Awaited<ReturnType<typeof startHttpServer>>;
let siteUrl: string;
let printed: string[];

beforeEach(async () => {
  await resetDatabase(db);
  status = 200;
  printed = [];
  server = await startHttpServer((_request, response) => {
    response.writeHead(status).end();
  });
  siteUrl = `http://127.0.0.1:${server.port}/`;
});
afterEach(() => server.close());
afterAll(() => db.$disconnect());

function add(
  site: Partial<AddSiteOptions['site']> = {},
  probe: AddSiteOptions['probe'] = localProbe,
) {
  const defaults = {
    githubId: '42',
    login: 'friend',
    url: siteUrl,
    name: 'My site',
  };
  return addSite({
    db,
    probe,
    site: { ...defaults, ...site },
    print: (line) => printed.push(line),
  });
}

const users = () => db.user.findMany({ orderBy: { id: 'asc' } });
const monitors = () => db.monitor.findMany({ orderBy: { id: 'asc' } });
async function expectNothingSaved() {
  expect(await users()).toEqual([]);
  expect(await monitors()).toEqual([]);
}

test('adds a new user and their site after a check', async () => {
  await add({ name: '  My site ' });

  const [user] = await users();
  expect(user).toMatchObject({ githubId: 42n, login: 'friend' });
  expect(await monitors()).toMatchObject([
    {
      userId: user!.id,
      name: 'My site',
      type: 'http',
      target: siteUrl,
      intervalSeconds: 30,
      timeoutMs: 10_000,
      isActive: true,
    },
  ]);
  expect(server.paths).toEqual(['/']); // One check.
  expect(printed.join('\n')).toContain('friend has no Telegram chat yet');
});

test('finds a user by the GitHub ID, and updates a new login', async () => {
  await add();
  await add({ login: 'new-name', url: `${siteUrl}two` });

  expect(await users()).toMatchObject([{ githubId: 42n, login: 'new-name' }]);
  expect(await monitors()).toHaveLength(2);
});

test.each(['friend', 'FRIEND'])(
  'stops if another user has the login, typed as %s',
  async (login) => {
    await add();
    server.paths.length = 0;

    await expect(add({ githubId: '43', login })).rejects.toThrow(
      'Another user, with the GitHub ID 42, already has the login "friend".',
    );

    expect(await users()).toHaveLength(1);
    expect(await monitors()).toHaveLength(1);
    expect(server.paths).toEqual([]); // Not even checked.
  },
);

test('a renamed user can not take the login of another user', async () => {
  await add();
  await add({ githubId: '43', login: 'other' });

  await expect(
    add({ githubId: '43', login: 'friend', url: `${siteUrl}two` }),
  ).rejects.toThrow('already has the login');

  expect((await users()).map(({ login }) => login)).toEqual([
    'friend',
    'other',
  ]);
});

test('the same site is added once, however it is written', async () => {
  await add();
  const same = [siteUrl, siteUrl.slice(0, -1), `${siteUrl}#top`];
  for (const url of same) await add({ url, name: 'Another name' });
  await add({ url: siteUrl.replace('http', 'HTTP') });

  expect(await monitors()).toMatchObject([{ id: 1, name: 'My site' }]);
  expect(printed.at(-1)).toBe(
    'friend already has this site: monitor 1. No site was added.',
  );
});

test('recognises a site that was added with SQL', async () => {
  await db.user.create({
    data: {
      githubId: 42n,
      login: 'friend',
      monitors: {
        create: {
          name: 'By hand',
          type: 'http',
          target: siteUrl.slice(0, -1),
          isActive: false,
        },
      },
    },
  });
  await add({ login: 'new-name' });

  expect(await monitors()).toHaveLength(1);
  expect(await users()).toMatchObject([{ login: 'new-name' }]);
  expect(printed.join('\n')).toContain('monitor 1, which is paused');
});

test('two users can have the same site', async () => {
  await add();
  await add({ githubId: '43', login: 'other' });

  expect(await monitors()).toHaveLength(2);
});

test('several runs at once add the site once', async () => {
  await Promise.all([add(), add(), add(), add()]);

  expect(await users()).toHaveLength(1);
  expect(await monitors()).toHaveLength(1);
});

test('two users who ask for one login at once do not both get it', async () => {
  const runs = await Promise.allSettled([add(), add({ githubId: '43' })]);

  expect(runs.map(({ status }) => status).sort()).toEqual([
    'fulfilled',
    'rejected',
  ]);
  expect(await users()).toHaveLength(1);
});

test('saves nothing if the site answers with an error', async () => {
  status = 500;
  await expect(add()).rejects.toThrow(
    'The check of 127.0.0.1 failed: the site answered with an error ' +
      '(HTTP 500). Nothing was saved.',
  );

  status = 403;
  await expect(add()).rejects.toThrow('It may block programs like Vitals.');
  await expectNothingSaved();
});

test('a failed check changes no login either', async () => {
  await add();
  status = 500;

  await expect(
    add({ login: 'new-name', url: `${siteUrl}two` }),
  ).rejects.toThrow('Nothing was saved');

  expect(await users()).toMatchObject([{ login: 'friend' }]);
});

test('saves nothing if nobody answers', async () => {
  server.close();

  await expect(add()).rejects.toThrow('the connection was refused');
  await expectNothingSaved();
});

test('does not say that a site was added if saving it fails at the end', async () => {
  // Postgres checks this rule only when the transaction is committed.
  await db.$executeRaw`
    CREATE FUNCTION fail_at_commit() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'secret detail'; END $$`;
  await db.$executeRaw`
    CREATE CONSTRAINT TRIGGER fail_at_commit AFTER INSERT ON monitors
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_at_commit()`;
  try {
    const error: unknown = await add().catch((error: unknown) => error);

    expect(String(error)).toContain("The database can't be used");
    expect(String(error)).not.toContain('secret detail');
    expect(printed.join('\n')).not.toContain('Added');
    await expectNothingSaved();
  } finally {
    await db.$executeRaw`DROP FUNCTION fail_at_commit CASCADE`;
  }
});

test('says when the user has too many monitors', async () => {
  for (let i = 1; i <= 20; i++) await add({ url: siteUrl + i });
  await db.monitor.updateMany({ data: { isActive: false } });

  await expect(add({ login: 'new-name' })).rejects.toThrow(
    'new-name has reached the limit of 20 monitors, and paused ones count. ' +
      'Nothing was saved.',
  );

  expect(await monitors()).toHaveLength(20);
  expect(await users()).toMatchObject([{ login: 'friend' }]);
});

describe('refuses, without a check,', () => {
  const probe = vi.fn(localProbe);
  beforeEach(() => {
    probe.mockClear();
  });

  const wrong: [field: string, value: string, label?: string][] = [
    ['githubId', '0'],
    ['githubId', '-5'],
    ['githubId', '1.5'],
    ['githubId', '1e3'],
    ['githubId', 'friend'],
    ['githubId', '9223372036854775808'], // One too large for the database.
    ['login', ''],
    ['login', '-friend'],
    ['login', 'my friend'],
    ['login', 'a_b'],
    ['login', '%'],
    ['login', 'a'.repeat(40), 'of 40 characters'],
    ['url', 'example.com'],
    ['url', 'ftp://example.com'],
    ['url', 'https://user:password@example.com'],
    ['url', `https://example.com/${'a'.repeat(2000)}`, 'that is too long'],
    ['name', ' '],
    ['name', 'a'.repeat(101), 'of 101 characters'],
    ['name', 'two\nlines'],
    ['name', 'red \u001b[31m'],
  ];
  const cases = wrong.map(([field, value, label = JSON.stringify(value)]) => ({
    field,
    value,
    label,
  }));
  test.each(cases)('the $field $label', async ({ field, value }) => {
    await expect(add({ [field]: value }, probe)).rejects.toThrow(
      'Nothing was saved.',
    );
    expect(probe).not.toHaveBeenCalled();
    await expectNothingSaved();
  });
});

test('allows the longest ID, login and name', async () => {
  const site = {
    githubId: '9223372036854775807',
    login: `a${'-b'.repeat(19)}`,
    name: '🙂'.repeat(100),
  };
  await add(site);

  expect(await monitors()).toMatchObject([{ name: site.name }]);
});

test('never prints a chat ID', async () => {
  await db.user.create({
    data: { githubId: 42n, login: 'friend', telegramChatId: CHAT_ID },
  });
  await add();
  await add({ login: 'new-name' });
  const error: unknown = await add({ githubId: '43', login: 'new-name' }).catch(
    (error: unknown) => error,
  );

  expect(`${printed.join('\n')}\n${String(error)}`).not.toContain(CHAT_ID);
  expect(printed.join('\n')).not.toContain('no Telegram chat');
  expect(await users()).toMatchObject([{ telegramChatId: CHAT_ID }]);
});

// From here on, the real script, with the real guard.

async function runScript(
  args: string[],
  database = databaseUrl,
  settings: Record<string, string> = {},
) {
  const script = new URL('../scripts/add-site.ts', import.meta.url);
  const child = spawn(process.execPath, [fileURLToPath(script), ...args], {
    env: workerEnv({
      DATABASE_URL: database,
      REDIS_URL: 'redis://127.0.0.1:1',
      ONLINE_CHECK_URLS: 'http://127.0.0.1:1/',
      ...settings,
    }),
  });
  let output = '';
  child.stdout.on('data', (data) => (output += String(data)));
  child.stderr.on('data', (data) => (output += String(data)));
  await once(child, 'close');
  return { exitCode: child.exitCode, output };
}

test('the script refuses a private address, although it answers', async () => {
  const { exitCode, output } = await runScript(['42', 'friend', siteUrl, 'x']);

  expect(exitCode).toBe(1);
  expect(output).toContain('Failed: The check of 127.0.0.1 failed: the site');
  expect(output).toContain('not public');
  expect(server.paths).toEqual([]);
  await expectNothingSaved();
}, 20_000);

test('the script refuses the public address of its own server', async () => {
  // Public for the guard, but nobody has it, so nothing real is contacted.
  const { exitCode, output } = await runScript(
    ['42', 'friend', 'http://[2000::1]/', 'x'],
    databaseUrl,
    { OWN_ADDRESSES: '2000::1' },
  );

  expect(exitCode).toBe(1);
  expect(output).toContain('not public');
  await expectNothingSaved();
}, 20_000);

test('the script stops at a wrong OWN_ADDRESSES, without a check', async () => {
  const { exitCode, output } = await runScript(
    ['42', 'friend', siteUrl, 'x'],
    databaseUrl,
    { OWN_ADDRESSES: '8.8.8.8 hunter2' },
  );

  expect(exitCode).toBe(1);
  expect(output).toBe(
    'Failed: OWN_ADDRESSES must be IPs, separated by commas.\n',
  );
  await expectNothingSaved();
}, 20_000);

test('the script stops without all four values or a database', async () => {
  const down = new URL(databaseUrl);
  down.port = '1';
  const site = ['42', 'friend', siteUrl];
  const [few, many, noDatabase] = await Promise.all([
    runScript(site),
    runScript([...site, 'My', 'site']),
    runScript([...site, 'My site'], down.href),
  ]);

  for (const { exitCode, output } of [few, many]) {
    expect(exitCode).toBe(1);
    expect(output).toContain('Failed: Usage: add-site.ts <github-id>');
  }
  expect(noDatabase.exitCode).toBe(1);
  expect(noDatabase.output).toContain("Failed: The database can't be used");
  const { password } = new URL(databaseUrl);
  if (password) expect(noDatabase.output).not.toContain(password);
}, 20_000);
