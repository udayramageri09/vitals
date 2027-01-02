import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { spyOnCommands } from './spy-on-commands.ts';

const deploy = fileURLToPath(new URL('../../../deploy/', import.meta.url));
const read = (name: string) => readFileSync(join(deploy, name), 'utf8');
// Made up. Nothing connects to it.
const ip = '11.22.33.44';
const OLD = 'POSTGRES_PASSWORD=old$1\nTELEGRAM_BOT_TOKEN=\nPUBLIC_URL=a=b\n';
const NEW = `${OLD}OWN_ADDRESSES=${ip}\n`;
const RULE = `add element inet vitals own4 { ${ip} }\n`;

let folder: string;
const saved = (name: string) => readFileSync(join(folder, name), 'utf8');
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'vitals-ip-'));
  writeFileSync(join(folder, '.env'), OLD, { mode: 0o600 });
});
afterEach(() => rmSync(folder, { recursive: true }));

function setPublicIp(
  input: string,
  { bashArgs = [] as string[], path = '' } = {},
) {
  const { status, stdout, stderr } = spawnSync(
    'bash',
    [...bashArgs, join(deploy, 'set-public-ip.sh'), folder],
    { input, encoding: 'utf8', env: { PATH: `${path}${process.env.PATH}` } },
  );
  return { status, output: stdout + stderr };
}

/** Runs some bash with the functions of common.sh. */
function withCommon(code: string, ...args: string[]) {
  const source = `source '${deploy}common.sh'\n${code}`;
  return spawnSync('bash', ['-c', source, 'bash', ...args], {
    encoding: 'utf8',
  });
}

test('saves the address for the guard and the firewall, only for root', () => {
  expect(setPublicIp(`${ip}\n`).status).toBe(0);

  expect(saved('.env')).toBe(NEW);
  expect(saved('own-addresses.nft')).toBe(RULE);
  // No copy of the old .env is left.
  expect(readdirSync(folder).sort()).toEqual(['.env', 'own-addresses.nft']);
  for (const name of ['.env', 'own-addresses.nft']) {
    expect(statSync(join(folder, name)).mode & 0o777).toBe(0o600);
  }
});

test('a new address replaces the old one', () => {
  setPublicIp('11.22.33.45\n');

  expect(setPublicIp(`${ip}\n`).status).toBe(0);
  expect(saved('.env')).toBe(NEW);
  expect(saved('own-addresses.nft')).toBe(RULE);
});

test.each([
  '',
  'hunter2',
  '11.22.33',
  '11.22.33.444',
  '11.22.33.044',
  '11.22.33.44 ',
  '11.22.33.44/24',
  '11.22.33.44,11.22.33.45',
  '11.22.33.44 } ; flush ruleset',
  '2606:4700:4700::1111',
  // Not public, at the edges of the ranges too.
  '10.0.0.5',
  '100.64.0.1',
  '127.0.0.1',
  '168.63.129.16',
  '169.254.169.254',
  '172.31.255.255',
  '192.168.1.1',
  '203.0.113.10',
  '255.255.255.255',
  // The worker needs them.
  '1.1.1.1',
  '8.8.8.8',
])('refuses %j, and changes nothing', (value) => {
  const { status, output } = setPublicIp(`${value}\n`);

  expect(status).toBe(1);
  expect(output).toContain('Try again.');
  expect(output).toContain('Nothing was changed');
  if (value) expect(output).not.toContain(value.trim());
  expect(saved('.env')).toBe(OLD);
  expect(readdirSync(folder)).toEqual(['.env']);
});

test.each(['172.32.0.1', '100.128.0.1', '168.63.129.17', '9.255.255.255'])(
  'accepts %s, next to a private range',
  (value) => {
    expect(setPublicIp(`${value}\n`).status).toBe(0);
  },
);

test('a wrong address can be entered again', () => {
  expect(setPublicIp(`10.0.0.5\n${ip}\n`).status).toBe(0);
  expect(saved('.env')).toBe(NEW);
});

test.each([
  ['normally', []],
  ['with bash -x', ['-x']],
])('does not show the address when run %s', (_how, bashArgs) => {
  const { status, output } = setPublicIp(`${ip}\n`, { bashArgs });

  expect(status).toBe(0);
  expect(output).toContain('Saved.');
  for (const value of [ip, 'old$1']) expect(output).not.toContain(value);
});

test('gives the address to no command as an argument', () => {
  const { path, readUsed } = spyOnCommands(folder);

  expect(setPublicIp(`${ip}\n`, { path }).status).toBe(0);

  const used = readUsed();
  expect(used).toContain('mktemp'); // The stand-ins really ran.
  for (const value of [ip, 'old$1']) expect(used).not.toContain(value);
});

test('if saving fails halfway, the old settings come back', () => {
  setPublicIp('11.22.33.45\n');
  const before = [saved('.env'), saved('own-addresses.nft')];
  // The last sync is the one of the new .env.
  const { path } = spyOnCommands(folder);
  writeFileSync(
    join(folder, 'bin/sync'),
    '#!/bin/sh\ncase $1 in *.env.*) exit 1;; esac\n',
    { mode: 0o755 },
  );

  const { status, output } = setPublicIp(`${ip}\n`, { path });

  expect(status).toBe(1);
  expect(output).toContain('The old settings are back.');
  expect([saved('.env'), saved('own-addresses.nft')]).toEqual(before);
  expect(readdirSync(folder).filter((name) => /\.\w{6}$/.test(name))).toEqual(
    [],
  );
});

test('without .env it stops before it asks', () => {
  rmSync(join(folder, '.env'));

  const { status, output } = setPublicIp(`${ip}\n`);

  expect(status).toBe(1);
  expect(output).toContain('make-env.sh first');
  expect(readdirSync(folder)).toEqual([]);
});

test('update.sh and the heartbeat read what the script saved', () => {
  setPublicIp(`${ip}\n`);
  const code = 'read_own_address "$1"; echo "[$own_address]"';

  expect(withCommon(code, join(folder, '.env')).stdout).toBe(`[${ip}]\n`);
  expect(withCommon(code, join(folder, 'missing')).stdout).toBe('[]\n');
  writeFileSync(join(folder, '.env'), OLD);
  expect(withCommon(code, join(folder, '.env')).stdout).toBe('[]\n');
});

test.each([
  [`{ ${ip} }`, 0],
  [`{ 9.9.9.9, ${ip} }`, 0],
  [`{ 1${ip} }`, 1],
  [`{ ${ip}5 }`, 1],
  ['{ 11.22133.44 }', 1],
  ['', 1],
])('a loaded set with %j has the address: exit code %i', (elements, code) => {
  // Instead of the real firewall.
  const nft = `nft() { echo 'set own4 { type ipv4_addr elements = ${elements} }'; }`;
  expect(withCommon(`${nft}\nown_address_loaded "$1"`, ip).status).toBe(code);
});

test('the DNS servers that the script refuses are those of the worker', () => {
  const refused = /for range in ([\d. ]+); do/.exec(read('common.sh'))?.[1];
  const used = /dns: &dns \[([\d., ]+)\]/.exec(read('compose.yml'))?.[1];

  expect(refused?.split(' ')).toEqual(used?.split(', '));
});

test('the firewall in git has no address, and drops what is in the set', () => {
  const rules = read('firewall.nft').replace(/#.*/g, '');

  expect(/set own4 \{([^}]*)\}/.exec(rules)?.[1]?.trim()).toBe(
    'type ipv4_addr',
  );
  // Before the private ranges, because that drop would hide its counter.
  const lines = rules.split('\n').map((line) => line.trim());
  const own = lines.indexOf(
    'iifname { "vitals-out", "vitals-edge" } ip daddr @own4 counter name own_address drop',
  );
  expect(own).toBeGreaterThan(0);
  expect(lines[own + 1]).toBe(
    'iifname { "vitals-out", "vitals-edge" } ip daddr @blocked4 drop',
  );
});

test('at boot, only the rules without the address can stop Docker', () => {
  const starts = read('docker-firewall.conf').match(/^ExecStartPre=.*/gm);

  expect(starts).toHaveLength(2);
  expect(starts![0]).toBe(
    'ExecStartPre=/usr/sbin/nft -f /etc/vitals/firewall.nft',
  );
  // "-" ignores an error, and the error would show the address.
  expect(starts![1]).toMatch(
    /^ExecStartPre=-.*own-addresses\.nft 2>\/dev\/null/,
  );
});

test('the worker gets the address, and may start without it', () => {
  expect(read('compose.yml')).toContain('OWN_ADDRESSES: ${OWN_ADDRESSES:-}');
});
