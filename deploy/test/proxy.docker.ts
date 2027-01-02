import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { SETTINGS } from '../../apps/api/test/fake-github.ts';
import type { Ask, Reply } from './request.ts';

// npm run test:proxy
//
// Sign-in, addresses, certificates and logs through the real images of Caddy and
// the API. See compose.yml in this folder for what is different from production.

const run = promisify(execFile);
const PROJECT = 'vitals-proxy-test';
const SITE = 'https://vitals.finsphere.site';
const APPS = ['migrate', 'worker', 'api', 'caddy'];
const deploy = fileURLToPath(new URL('..', import.meta.url));
const folder = mkdtempSync(join(tmpdir(), 'vitals-proxy-'));

// All values are made up. Settings of this machine, such as a real token in the
// shell, must not get in.
writeFileSync(
  join(folder, 'env'),
  `POSTGRES_PASSWORD=throwaway
TELEGRAM_BOT_TOKEN=
GITHUB_CLIENT_ID=${SETTINGS.clientId}
GITHUB_CLIENT_SECRET=${SETTINGS.clientSecret}
ACME_CA=https://pebble:14000/dir
TEST_DIR=${folder}
`,
);
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    /^(PATH|HOME|DOCKER_.*|BUILDKIT_.*|XDG_RUNTIME_DIR)$/.test(name),
  ),
);

async function docker(...args: string[]): Promise<string> {
  const { stdout } = await run('docker', args, { env, maxBuffer: 1e8 });
  return stdout.trim();
}
const compose = (...args: string[]) =>
  docker(
    ...['compose', '--project-name', PROJECT],
    ...['--env-file', join(folder, 'env')],
    ...['-f', join(deploy, 'compose.yml')],
    ...['-f', join(deploy, 'test/compose.yml'), ...args],
  );

/** Sends requests from the container of a caller. */
function ask(caller: string, asks: Ask[]): Promise<Reply[]> {
  const container = `${PROJECT}-${caller}-1`;
  return new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      ['exec', '-i', container, 'node', '/repo/deploy/test/request.ts'],
      { env, maxBuffer: 1e8 },
      (error, stdout) =>
        error
          ? reject(new Error(error.message))
          : resolve(JSON.parse(stdout) as Reply[]),
    );
    child.stdin!.end(JSON.stringify(asks));
  });
}
const askOne = async (caller: string, one: Ask) =>
  (await ask(caller, [one]))[0]!;

const sql = (query: string) =>
  compose(
    ...['exec', '-T', 'postgres', 'psql', '-U', 'vitals', '-d', 'vitals'],
    ...['-XqAt', '-v', 'ON_ERROR_STOP=1', '-c', query],
  );
const header = (reply: Reply, name: string) =>
  reply.headers.filter(([key]) => key === name).map(([, value]) => value);
const logs = (...services: string[]) =>
  compose('logs', '--no-color', '--no-log-prefix', ...services);

/** Waits until it is true, and fails after the time. */
async function until(
  what: string,
  isTrue: () => Promise<boolean>,
  seconds = 60,
): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!(await isTrue())) {
    if (Date.now() > end) throw new Error(`Not after ${seconds} s: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** State and restarts of a container, such as "running 0". */
const stateOf = (service: string) =>
  docker(
    ...['inspect', `${PROJECT}-${service}-1`],
    ...['--format', '{{.State.Status}} {{.RestartCount}}'],
  );

/** If Caddy asks too early, it waits a minute before it tries again. */
const pebbleAnswers = () =>
  until(
    'Pebble answers',
    async () =>
      (await askOne('browser', { url: 'https://pebble:15000/roots/0' }))
        .status === 200,
  );

/** With a blocked name, Pebble refuses our certificate. */
function writePebbleConfig(blocked: string[]): void {
  const pebble = {
    listenAddress: '0.0.0.0:14000',
    managementListenAddress: '0.0.0.0:15000',
    certificate: '/certs/cert.pem',
    privateKey: '/certs/key.pem',
    httpPort: 80,
    // Nothing listens there. So a certificate can only come over port 80.
    tlsPort: 5001,
    domainBlocklist: blocked,
  };
  writeFileSync(join(folder, 'pebble.json'), JSON.stringify({ pebble }));
}

/** A CA that exists only for this run, and one certificate for all helpers. */
function makeCertificates(): void {
  const openssl = (...args: string[]) =>
    execFileSync('openssl', args, { cwd: folder, stdio: 'pipe' });
  const key = ['-newkey', 'rsa:2048', '-nodes', '-days', '2'];
  openssl(
    ...['req', '-x509', ...key, '-subj', '/CN=Vitals test CA'],
    ...['-keyout', 'ca-key.pem', '-out', 'ca.pem'],
  );
  const names = [
    'pebble',
    'github.com',
    'api.github.com',
    'acme-v02.api.letsencrypt.org',
    'acme-staging-v02.api.letsencrypt.org',
  ];
  openssl(
    ...['req', '-x509', ...key, '-subj', '/CN=Vitals test'],
    ...['-CA', 'ca.pem', '-CAkey', 'ca-key.pem'],
    ...['-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`],
    ...['-addext', 'basicConstraints=critical,CA:FALSE'],
    ...['-keyout', 'key.pem', '-out', 'cert.pem'],
  );
}

/** Also at the start, in case an earlier run was killed. */
async function cleanUp(): Promise<void> {
  await compose(
    ...['--profile', '*', 'down', '--volumes', '--remove-orphans'],
    ...['--timeout', '1'],
  );
  const images = APPS.map((app) => `${PROJECT}-${app}`);
  // The names only. Postgres, Redis and Pebble may be used by others.
  await docker('image', 'rm', '--force', ...images);
}

beforeAll(async () => {
  makeCertificates();
  writePebbleConfig(['vitals.finsphere.site']);
  const caddyfile = readFileSync(join(deploy, 'Caddyfile'), 'utf8');
  writeFileSync(
    join(folder, 'unfiltered.caddy'),
    caddyfile
      .replace(/^\tacme_ca .*$/m, '\tlocal_certs\n\tskip_install_trust')
      .replace(/^\tlog \{\n[^]*?^\t\}\n/m, ''),
  );
  // The containers run as other users. The keys are worth nothing.
  chmodSync(folder, 0o755);
  for (const name of readdirSync(folder)) chmodSync(join(folder, name), 0o644);

  await cleanUp();
  await compose('--profile', 'migrate', 'build', '--quiet');
  await compose('run', '--rm', 'migrate');
  await sql(`INSERT INTO users (github_id, login) VALUES (12345, 'old-name');
    INSERT INTO monitors (user_id, name, type, target)
    SELECT id, 'Site', 'http', 'http://site.test/' FROM users`);
  await compose(
    'up',
    '--detach',
    '--no-build',
    'pebble',
    'internet',
    'browser',
  );
  await pebbleAnswers();
  await compose('up', '--detach', '--no-build', '--wait');
});

afterAll(async () => {
  try {
    await cleanUp();
  } finally {
    rmSync(folder, { recursive: true });
  }
});

// Everything in these logs is made up, so CI may show them.
afterEach(async ({ task }) => {
  if (task.result?.state !== 'fail') return;
  for (const service of ['caddy', 'pebble', 'api', 'internet']) {
    console.error(`== ${service}\n${await logs('--tail', '25', service)}`);
  }
});

/** What must never be in a log. Filled by the sign-ins below. */
const secrets: string[] = [SETTINGS.clientSecret];
let session = '';

test('no container has a way to the internet', async () => {
  const ids = (await compose('ps', '--all', '--quiet')).split('\n');
  const used = await docker(
    ...['inspect', '--format'],
    '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}',
    ...ids,
  );
  const networks = [...new Set(used.split('\n').filter(Boolean))].sort();

  expect(networks).toEqual(
    ['data', 'edge', 'out', 'proxy'].map((name) => `${PROJECT}_${name}`),
  );
  const internal = await docker(
    ...['network', 'inspect', '--format', '{{.Internal}}', ...networks],
  );
  expect(new Set(internal.split('\n'))).toEqual(new Set(['true']));
  await expect(
    compose('exec', '-T', 'caddy', 'nc', '-z', '-w', '3', '1.1.1.1', '443'),
  ).rejects.toThrow();
});

test('without a certificate, the worker and the API keep working', async () => {
  // Pebble refuses our name now.
  await until('Caddy was refused', async () =>
    /rejectedIdentifier/.test(await logs('caddy')),
  );
  const [secure, plain] = await ask('browser', [
    { url: `${SITE}/health` },
    { url: 'http://vitals.finsphere.site/a?b=c' },
  ]);
  expect(secure!.status).toBe(0);
  expect(plain!.status).toBe(308);

  const before = Number(await sql('SELECT count(*) FROM check_results'));
  await until(
    'the worker saved a new check',
    async () =>
      Number(await sql('SELECT count(*) FROM check_results')) > before,
    90,
  );
  expect(await sql('SELECT DISTINCT status_code FROM check_results')).toBe(
    '200',
  );
  const health = await compose(
    ...['exec', '-T', 'worker', 'node', '--eval'],
    "fetch('http://api:3001/health').then((r) => console.log(r.status))",
  );
  expect(health).toBe('200');
  for (const service of ['worker', 'api', 'caddy']) {
    expect(await stateOf(service)).toBe('running 0');
  }
});

test('Pebble gives a certificate over port 80', async () => {
  writePebbleConfig([]);
  // Caddy tries again by itself, but only after a minute.
  await compose('restart', '--timeout', '1', 'pebble');
  await pebbleAnswers();
  // Pebble forgets its accounts when it restarts. Let's Encrypt doesn't.
  await compose('exec', '-T', 'caddy', 'rm', '-r', '/data/caddy/acme');
  await compose('restart', 'caddy');

  // The caller trusts only the root of Pebble here.
  await until(
    'a valid certificate',
    async () =>
      (await askOne('browser', { url: `${SITE}/health` })).status === 200,
  );
  const log = await logs('caddy');
  expect(log).toMatch(/"challenge_type":"http-01"/);
  expect(log).toMatch(/certificate obtained successfully/);
  expect(log).not.toMatch(/served key authentication certificate/);
});

test('port 80 sends callers only to our own name', async () => {
  const replies = await ask('browser', [
    { url: 'http://vitals.finsphere.site/a?b=c' },
    {
      url: 'http://vitals.finsphere.site/a?b=c',
      headers: { host: 'evil.test' },
    },
  ]);

  for (const reply of replies) {
    expect(reply.status).toBe(308);
    expect(header(reply, 'location')).toEqual([`${SITE}/a?b=c`]);
  }
});

/** Goes to GitHub and back, but doesn't open the callback URL yet. */
async function startSignIn(): Promise<{ back: string; cookie: string }> {
  const start = await askOne('browser', { url: `${SITE}/auth/github` });
  expect(start.status).toBe(302);
  const [cookie] = header(start, 'set-cookie');
  const agreed = await askOne('browser', {
    url: header(start, 'location')[0]!,
  });
  const back = header(agreed, 'location')[0]!;
  const { searchParams } = new URL(back);
  const pair = cookie!.split(';')[0]!;
  secrets.push(
    searchParams.get('code')!,
    searchParams.get('state')!,
    pair.split('=')[1]!,
  );
  return { back, cookie: cookie! };
}
/** A cookie without the two parts that differ each time. */
const flagsOf = (cookie: string) =>
  cookie.replace(/=[^;]*/, '=x').replace(/Expires=[^;]+/, 'Expires=x');

test('a full sign-in works, and the cookies arrive unchanged', async () => {
  const { back, cookie } = await startSignIn();
  expect(new URL(back).origin).toBe(SITE);
  expect(flagsOf(cookie)).toBe(
    '__Host-vitals-sign-in=x; Max-Age=600; Path=/; Expires=x; HttpOnly; Secure; SameSite=Lax',
  );
  // The same as without Caddy.
  const direct = await compose(
    ...['exec', '-T', 'worker', 'node', '--eval'],
    `fetch('http://api:3001/auth/github', { redirect: 'manual' })
      .then((r) => console.log(r.headers.getSetCookie().join()))`,
  );
  expect(flagsOf(cookie)).toBe(flagsOf(direct));

  const done = await askOne('browser', {
    url: back,
    headers: { cookie: cookie.split(';')[0]! },
  });
  expect(done.status).toBe(302);
  expect(header(done, 'location')).toEqual(['/api/me']);
  const cookies = header(done, 'set-cookie');
  expect(cookies.map(flagsOf)).toEqual([
    '__Host-vitals-sign-in=x; Path=/; Expires=x; HttpOnly; Secure; SameSite=Lax',
    '__Host-vitals=x; Max-Age=1209600; Path=/; Expires=x; HttpOnly; Secure; SameSite=Lax',
  ]);
  session = cookies[1]!.split(';')[0]!;
  secrets.push(session.split('=')[1]!);

  const [me, stranger] = await ask('browser', [
    { url: `${SITE}/api/me`, headers: { cookie: session } },
    { url: `${SITE}/api/me` },
  ]);
  expect(me!.status).toBe(200);
  expect(JSON.parse(me!.body)).toMatchObject({
    user: { login: 'tester' },
  });
  expect(stranger!.status).toBe(401);
});

test('HSTS is sent once, for one day and this name only', async () => {
  const replies = await ask('browser', [
    { url: `${SITE}/health` },
    { url: `${SITE}/auth/github/callback` },
    { url: `${SITE}/nothing-here` },
  ]);

  expect(replies.map(({ status }) => status)).toEqual([200, 400, 404]);
  for (const reply of replies) {
    expect(header(reply, 'strict-transport-security')).toEqual([
      'max-age=86400',
    ]);
  }
});

/**
 * The addresses that the API counted sign-ins for. Redis drops one as soon as its
 * limit is full again: 3 s after one request, 30 s after ten.
 */
async function countedAddresses(): Promise<string[]> {
  const keys = await compose(
    ...['exec', '-T', 'redis', 'redis-cli', '--scan', '--pattern'],
    'vitals:limits:signIn:*',
  );
  return keys
    .split('\n')
    .map((key) => key.replace('vitals:limits:signIn:', ''));
}
/** In the faked headers. */
const FAKED = /^8\.8\.4\.4$|^2001:db8:99:|^10\.213\.77\./;

const fakes: Record<string, string>[] = [
  { 'x-forwarded-for': '8.8.4.4' },
  { 'x-forwarded-for': '8.8.4.4, 10.213.77.2' },
  { 'x-forwarded-for': '2001:db8:99::1' },
  { forwarded: 'for=8.8.4.4;proto=https' },
  { 'x-real-ip': '8.8.4.4', 'x-client-ip': '8.8.4.4' },
];
test.each([
  [4, '203.0.113.10', '203.0.113.20'],
  [6, '2001:db8:77:1::/64', '2001:db8:77:2::/64'],
] as const)(
  'IPv%i: each caller has its own limit, and faked headers change nothing',
  async (family, addressA, addressB) => {
    const url = `${SITE}/auth/github`;
    // The limit is 20 per minute, so it gives one back every 3 s.
    const replies = await ask('caller-a', [
      ...Array<Ask>(30).fill({ url, family }),
      ...fakes.map((headers) => ({ url, family, headers })),
    ]);
    const statuses = replies.map(({ status }) => status);

    expect(statuses.slice(0, 20)).toEqual(Array(20).fill(302));
    expect(statuses.slice(-fakes.length)).toEqual(
      Array(fakes.length).fill(429),
    );
    const others = await ask('caller-b', Array<Ask>(10).fill({ url, family }));
    expect(others.map(({ status }) => status)).toEqual(Array(10).fill(302));

    const counted = await countedAddresses();
    expect(counted).toEqual(expect.arrayContaining([addressA, addressB]));
    expect(counted.filter((address) => FAKED.test(address))).toEqual([]);
  },
);

test('a faked header sent straight to the API changes nothing either', async () => {
  // The worker is not the proxy.
  const statuses = await compose(
    ...['exec', '-T', 'worker', 'node', '--eval'],
    `const ask = () => fetch('http://api:3001/auth/github', {
        redirect: 'manual', headers: { 'x-forwarded-for': '8.8.4.4' } });
      Promise.all(Array.from({ length: 10 }, ask))
        .then((all) => console.log(all.map((r) => r.status).join()))`,
  );
  expect(statuses).toBe(Array(10).fill(302).join());

  const workers = await docker(
    ...['inspect', `${PROJECT}-worker-1`, '--format'],
    '{{range .NetworkSettings.Networks}}{{println .IPAddress}}{{end}}',
  );
  const counted = await countedAddresses();
  // The worker can use either of its two networks.
  expect(
    counted.filter((address) => workers.split('\n').includes(address)),
  ).toHaveLength(1);
  expect(counted.filter((address) => FAKED.test(address))).toEqual([]);
});

test('no log has a cookie, code, state or token, also with the API down', async () => {
  // A sign-in that comes back while the API is down.
  const { back, cookie } = await startSignIn();
  const headers = {
    cookie: `${cookie.split(';')[0]}; ${session}`,
    authorization: 'Bearer made-up-AUTH',
    referer: back,
  };
  secrets.push('made-up-AUTH');
  await compose('stop', 'api');
  const down = await askOne('browser', { url: back, headers });
  expect(down.status).toBe(502);

  const state = await askOne('browser', {
    url: 'https://github.com/test/state',
  });
  // The access token is in here too.
  secrets.push(...(JSON.parse(state.body) as { secrets: string[] }).secrets);
  expect(secrets.length).toBeGreaterThan(9);
  expect(secrets.some((secret) => secret.startsWith('gho_'))).toBe(true);
  for (const secret of secrets) expect(secret.length).toBeGreaterThan(10);

  const log = await logs('caddy', 'api', 'worker');
  // The lines are there, or finding nothing would mean nothing.
  expect(log).toMatch(/"logger":"http.log.error"/);
  expect(log).toMatch(/GET \/auth\/github\/callback 302 /);
  const findIn = (text: string) =>
    secrets.filter((secret) => text.includes(secret));
  expect(findIn(log)).toEqual([]);
  // Nor the address of the callback with anything behind it.
  expect(log).not.toMatch(/callback\?/);

  // Caddy writes files too: the certificate and what belongs to it.
  const files = await compose(
    ...['exec', '-T', 'caddy', 'sh', '-c'],
    'find /data /config -type f -exec cat {} +',
  );
  expect(files).toContain('BEGIN CERTIFICATE');
  expect(findIn(files)).toEqual([]);

  // The same request to a Caddy without the filter. The search must find it.
  await compose('--profile', 'unfiltered', 'up', '--detach', 'unfiltered');
  const { pathname, search } = new URL(back);
  await until('the other Caddy answers', async () => {
    const reply = await askOne('browser', {
      url: `https://unfiltered${pathname}${search}`,
      headers: { ...headers, host: 'vitals.finsphere.site' },
      insecure: true,
    });
    return reply.status === 502;
  });
  const { searchParams } = new URL(back);
  expect(findIn(await logs('unfiltered'))).toEqual(
    expect.arrayContaining([
      searchParams.get('code'),
      searchParams.get('state'),
    ]),
  );
});

test('once the API is back, Caddy uses it again', async () => {
  await compose('start', 'api');

  await until(
    'the API answers',
    async () =>
      (await askOne('browser', { url: `${SITE}/health` })).status === 200,
  );
  const me = await askOne('browser', {
    url: `${SITE}/api/me`,
    headers: { cookie: session },
  });
  expect(me.status).toBe(200);
});

test('nothing asked the real Let’s Encrypt', async () => {
  const visited = async () => {
    const { body } = await askOne('browser', {
      url: 'https://github.com/test/state',
    });
    return (JSON.parse(body) as { names: string[] }).names.filter((name) =>
      name.includes('letsencrypt'),
    );
  };
  expect(await visited()).toEqual([]);

  // A request to it would have been noticed.
  await askOne('browser', {
    url: 'https://acme-v02.api.letsencrypt.org/directory',
  });
  expect(await visited()).toEqual(['acme-v02.api.letsencrypt.org']);
});
