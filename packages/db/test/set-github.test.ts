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

const script = fileURLToPath(
  new URL('../../../deploy/set-github.sh', import.meta.url),
);
// All fake, but as long as the real ones.
const id = 'Iv23FakeClientId0000';
const secret = 'fa4e'.repeat(10);
const answers = `${id}\n${secret}\n`;
const OLD = 'POSTGRES_PASSWORD=old$1\nTELEGRAM_BOT_TOKEN=\nPUBLIC_URL=a=b\n';
const NEW = `${OLD}GITHUB_CLIENT_ID=${id}\nGITHUB_CLIENT_SECRET=${secret}\n`;

let folder: string;
const envFile = () => readFileSync(join(folder, '.env'), 'utf8');
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'vitals-github-'));
  writeFileSync(join(folder, '.env'), OLD, { mode: 0o600 });
});
afterEach(() => rmSync(folder, { recursive: true }));

function setGitHub(
  input: string,
  { bashArgs = [] as string[], path = '' } = {},
) {
  const { status, stdout, stderr } = spawnSync(
    'bash',
    [...bashArgs, script, folder],
    { input, encoding: 'utf8', env: { PATH: `${path}${process.env.PATH}` } },
  );
  return { status, output: stdout + stderr };
}

test('adds the two values, and keeps every other line as it is', () => {
  expect(setGitHub(answers).status).toBe(0);

  expect(envFile()).toBe(NEW);
  expect(statSync(join(folder, '.env')).mode & 0o777).toBe(0o600);
  expect(readdirSync(folder)).toEqual(['.env']);
});

test('replaces old values, also if the last line has no line end', () => {
  writeFileSync(
    join(folder, '.env'),
    `GITHUB_CLIENT_SECRET=x\nGITHUB_CLIENT_ID=y\n${OLD.trimEnd()}`,
  );

  expect(setGitHub(answers).status).toBe(0);
  expect(envFile()).toBe(NEW);
});

test.each([
  ['the two swapped', `${secret}\n`, /swap/],
  ['a client ID that is too short', `${id.slice(1)}\n`, /19 characters.* 20/],
  ['a client ID that is too long', `${id}0\n`, /21 characters.* 20/],
  ['no client ID', '\n', /0 characters/],
  ['a space in the client ID', `${id.slice(1)} \n`, /does not belong/],
  ['the client ID twice', `${id}\n${id}\n`, /swap/],
  ['a secret that is too short', `${id}\n${secret.slice(1)}\n`, /39 .* 40/],
  ['a secret that is too long', `${id}\n${secret}0\n`, /41 .* 40/],
  ['a "$" in the secret', `${id}\n${secret.slice(1)}$\n`, /does not belong/],
])('refuses %s, and changes nothing', (_name, input, message) => {
  const { status, output } = setGitHub(input);

  expect(status).toBe(1);
  expect(output).toMatch(message);
  expect(output).toContain('Nothing was changed');
  expect(output).not.toMatch(/Iv23Fake|v23Fake|a4efa4e/);
  expect(envFile()).toBe(OLD);
  expect(readdirSync(folder)).toEqual(['.env']);
});

test('swapped values can be entered again the right way', () => {
  expect(setGitHub(`${secret}\n${answers}`).status).toBe(0);
  expect(envFile()).toBe(NEW);
});

test.each([
  ['normally', []],
  ['with bash -x', ['-x']],
])('shows neither value when run %s', (_how, bashArgs) => {
  const { status, output } = setGitHub(answers, { bashArgs });

  expect(status).toBe(0);
  expect(output).toContain('Saved both');
  for (const value of [id, secret, 'old$1']) {
    expect(output).not.toContain(value);
  }
});

test('gives no value to a command as an argument', () => {
  const { path, readUsed } = spyOnCommands(folder);

  expect(setGitHub(answers, { path }).status).toBe(0);

  const used = readUsed();
  expect(used).toContain('mktemp'); // The stand-ins really ran.
  for (const value of [id, secret, 'old$1']) {
    expect(used).not.toContain(value);
  }
});

test('without .env it stops before it asks', () => {
  rmSync(join(folder, '.env'));

  const { status, output } = setGitHub(answers);

  expect(status).toBe(1);
  expect(output).toContain('make-env.sh first');
  expect(readdirSync(folder)).toEqual([]);
});
