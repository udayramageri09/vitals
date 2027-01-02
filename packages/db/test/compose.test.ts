import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const deploy = fileURLToPath(new URL('../../../deploy/', import.meta.url));
const read = (name: string) =>
  readFileSync(`${deploy}${name}`, 'utf8').replace(/^\s*#.*\n/gm, '');
const compose = read('compose.yml');
const firewall = read('firewall.nft');

/** One entry of a part of compose.yml, such as services > caddy. */
function entry(part: string, name: string): string {
  const inPart = new RegExp(`^${part}:\\n((?: .*\\n|\\n)*)`, 'm').exec(compose);
  const found = new RegExp(`^  ${name}:\\n((?:    .*\\n)*)`, 'm').exec(
    inPart?.[1] ?? '',
  );
  if (!found) throw new Error(`compose.yml has no ${part} > ${name}.`);
  return found[1]!;
}
const names = (part: string) =>
  [
    ...new RegExp(`^${part}:\\n((?: .*\\n|\\n)*)`, 'm')
      .exec(compose)![1]!
      .matchAll(/^ {2}([\w-]+):/gm),
  ].map((match) => match[1]!);
/** The networks of a service, in either way to write them. */
function networksOf(service: string): string[] {
  const text = entry('services', service);
  const short = /^ {4}networks: \[(.*)\]$/m.exec(text)?.[1];
  if (short !== undefined) return short.split(', ');
  const long = /^ {4}networks:\n((?: {6}.*\n)*)/m.exec(text)?.[1] ?? '';
  return [...long.matchAll(/^ {6}([\w-]+):/gm)].map((match) => match[1]!);
}
const caddy = entry('services', 'caddy');

test('only Caddy publishes ports: 80 and 443, TCP', () => {
  // Without "/udp", Docker opens only TCP.
  expect(caddy).toContain("\n    ports: ['80:80', '443:443']\n");
  // The word is nowhere else, however it is written there.
  expect(compose.match(/\bports\b/g)).toHaveLength(1);
  // Other ways to open a port, or to bring in settings from elsewhere.
  expect(compose).not.toMatch(/\b(network_mode|extends|include|expose)\b/);
  expect(compose).not.toMatch(/host_ip|published/);
});

test('only Caddy has a way in, and it has no way to the data', () => {
  const byNetwork = Object.fromEntries(
    names('networks').map((network) => [
      network,
      names('services').filter((name) => networksOf(name).includes(network)),
    ]),
  );

  expect(byNetwork).toEqual({
    data: ['postgres', 'redis', 'migrate', 'worker', 'api'],
    out: ['worker', 'api'],
    edge: ['caddy'],
    proxy: ['api', 'caddy'],
  });
  for (const network of ['data', 'proxy']) {
    expect(entry('networks', network)).toContain('    internal: true\n');
  }
});

test('the API trusts only the one fixed address of Caddy', () => {
  const trusted = /TRUSTED_PROXY: (.*)/.exec(entry('services', 'api'))?.[1];

  expect(trusted).toBe('10.213.77.2');
  expect(caddy).toContain(`      proxy:\n        ipv4_address: ${trusted}\n`);
  expect(compose.match(/TRUSTED_PROXY/g)).toHaveLength(1);
  // The upper half is for the API, so it can't get the address of Caddy.
  const proxy = entry('networks', 'proxy');
  expect(proxy).toContain('- subnet: 10.213.77.0/28\n');
  expect(proxy).toContain('  ip_range: 10.213.77.8/29\n');
});

test('Caddy runs without rights, and may open only ports from 80 on', () => {
  for (const line of [
    'read_only: true',
    'cap_drop: [ALL]',
    'sysctls:\n      net.ipv4.ip_unprivileged_port_start: 80',
  ]) {
    expect(caddy).toContain(`\n    ${line}\n`);
  }
  expect(compose).not.toMatch(/cap_add|privileged: true|\buser:/);
});

test('every service keeps at most 3 log files of 10 MB', () => {
  expect(compose).toContain("options: { max-size: 10m, max-file: '3' }");
  for (const name of names('services')) {
    expect(entry('services', name)).toMatch(/^ {4}<<: \*defaults\n/);
  }
  // Nothing replaces it again.
  expect(compose.match(/logging:/g)).toHaveLength(1);
});

test('the address of the API is the one in the Caddyfile, and sign-ups are closed', () => {
  const site = /^(\S+) \{\n\theader/m.exec(read('Caddyfile'))?.[1];

  expect(site).toBe('vitals.finsphere.site');
  const api = entry('services', 'api');
  expect(api).toContain(`PUBLIC_URL: \${PUBLIC_URL:-https://${site}}\n`);
  expect(api).toContain('SIGN_UPS: ${SIGN_UPS:-closed}\n');
});

test('the certificates are in a named volume', () => {
  expect(caddy).toContain('\n    volumes:\n      - caddy-data:/data\n');
  expect(names('volumes')).toEqual([
    'postgres-data',
    'redis-data',
    'caddy-data',
  ]);
});

const deletesVolumes =
  /\bvolumes? (rm|remove|prune)\b|\b(compose|system) .*\b(down|prune)\b|\bdown\b.*(-v|--volumes)\b|prune.*--volumes/;
test.each(readdirSync(deploy).filter((name) => /\.sh$|cron/.test(name)))(
  '%s deletes no named volume',
  (name) => {
    expect(read(name)).not.toMatch(deletesVolumes);
  },
);

test.each([
  'docker volume rm vitals-prod_caddy-data',
  'docker volume prune --all',
  'docker system prune',
  'compose down --volumes',
  'docker compose -f x.yml down -v',
])('"%s" in a script would be noticed', (command) => {
  expect(command).toMatch(deletesVolumes);
});

test('every bridge has rules for the server and for everything else', () => {
  const bridges = names('networks').map(
    (name) => /bridge\.name: (\S+)/.exec(entry('networks', name))?.[1] ?? '',
  );
  const [, forward = '', input = ''] = firewall.split(/^ {2}chain \w+ \{/m);

  expect(bridges).toEqual([
    'vitals-data',
    'vitals-out',
    'vitals-edge',
    'vitals-proxy',
  ]);
  const ours = /iifname != \{ (.*) \} accept/.exec(input)?.[1];
  expect(ours?.replaceAll('"', '').split(', ').sort()).toEqual(
    [...bridges].sort(),
  );
  for (const bridge of bridges) {
    const short = bridge.replace('vitals-', '');
    expect(input).toContain(
      `iifname "${bridge}" counter name host_from_${short} drop`,
    );
  }
  for (const closed of ['data', 'proxy']) {
    expect(forward).toContain(
      `iifname "vitals-${closed}" oifname "vitals-${closed}" accept\n` +
        `    iifname "vitals-${closed}" counter name ${closed}_to_elsewhere drop\n`,
    );
  }
  for (const rule of [
    'ip daddr @own4 counter name own_address',
    'ip daddr @blocked4',
    'ip6 daddr @blocked6',
  ]) {
    expect(forward).toContain(
      `iifname { "vitals-out", "vitals-edge" } ${rule} drop`,
    );
  }
});

/** Runs the check of update.sh. `ip` is a stand-in with these routes. */
function checkRange(routes: string, ipCode = 0) {
  const code = `source '${deploy}common.sh'
    ip() { printf '%s\\n' "$ROUTES"; return ${ipCode}; }
    check_proxy_range; echo free`;
  return spawnSync('bash', ['-c', code], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ROUTES: routes },
  });
}
const usual = `default via 10.0.0.1 dev eth0 proto dhcp src 10.0.0.4 metric 100
10.0.0.0/24 dev eth0 proto kernel scope link src 10.0.0.4 metric 100
168.63.129.16 via 10.0.0.1 dev eth0 proto dhcp src 10.0.0.4 metric 100
172.18.0.0/16 dev vitals-data proto kernel scope link src 172.18.0.1
local 10.0.0.4 dev eth0 table local proto kernel scope host src 10.0.0.4
local 127.0.0.0/8 dev lo table local proto kernel scope host src 127.0.0.1`;

test.each([
  ['a usual server', ''],
  ['our own network, if it is there', '10.213.77.0/28 dev vitals-proxy proto'],
  [
    'our own address in it',
    'local 10.213.77.1 dev vitals-proxy table local proto kernel',
  ],
  ['the range just below', '10.213.76.240/28 dev eth1 scope link'],
  ['the range just above', '10.213.77.16/28 dev eth1 scope link'],
])('update.sh goes on with %s', (_what, route) => {
  const { status, stdout } = checkRange(`${usual}\n${route}`);

  expect(status).toBe(0);
  expect(stdout).toBe('free\n');
});

test.each([
  ['the same range', '10.213.77.0/28 dev eth1 proto kernel scope link'],
  ['a larger one', '10.0.0.0/8 via 10.0.0.1 dev eth0'],
  ['a smaller one', '10.213.77.12/30 dev br-123 linkdown'],
  ['one address', '10.213.77.2 dev tun0 scope link'],
  ['an address of the server', 'local 10.213.77.14 dev eth1 table local'],
  ['a blocked route', 'unreachable 10.213.0.0/16'],
  ['a name that only looks like ours', '10.213.77.0/28 dev vitals-proxy2'],
])('update.sh stops for %s', (_what, route) => {
  const { status, stdout, stderr } = checkRange(`${usual}\n${route}`);

  expect(status).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toContain('overlaps with 10.213.77.0/28');
  expect(stderr).toContain(route);
});

test('update.sh stops if it can not read the networks', () => {
  expect(checkRange('', 1).status).toBe(1);
});

test('update.sh checks the range before it builds or starts anything', () => {
  const steps = /^after_pull\(\) \{\n([^]*?)^\}/m.exec(read('update.sh'))?.[1];

  const at = (text: string) => steps?.indexOf(text) ?? -1;
  expect(at('check_proxy_range')).toBeGreaterThan(0);
  expect(at('check_proxy_range')).toBeLessThan(at('next '));
});
