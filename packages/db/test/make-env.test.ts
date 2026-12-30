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
import { parseEnv } from 'node:util';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { spyOnCommands } from './spy-on-commands.ts';

const script = fileURLToPath(
  new URL('../../../deploy/make-env.sh', import.meta.url),
);
// All fake.
const token = `123456789:${'FakeToken_'.repeat(4)}`;
const heartbeat = 'https://ping.invalid/fake-heartbeat';
const backup = 'https://ping.invalid/fake-backup';
const answers = `${token}\n${heartbeat}\n${backup}\n`;

let folder: string;
beforeEach(() => (folder = mkdtempSync(join(tmpdir(), 'vitals-env-'))));
afterEach(() => rmSync(folder, { recursive: true }));

function makeEnv(input: string, { bashArgs = [] as string[], path = '' } = {}) {
  const { status, stdout, stderr } = spawnSync(
    'bash',
    [...bashArgs, script, folder],
    {
      input,
      encoding: 'utf8',
      env: { PATH: `${path}${process.env.PATH}` },
    },
  );
  return { status, output: stdout + stderr };
}

const read = (name: string) =>
  parseEnv(readFileSync(join(folder, name), 'utf8'));

test('writes two files that only their owner can read', () => {
  expect(makeEnv(answers).status).toBe(0);

  expect(read('.env')).toEqual({
    POSTGRES_PASSWORD: expect.stringMatching(/^[0-9a-f]{48}$/) as string,
    TELEGRAM_BOT_TOKEN: token,
  });
  // The ping URLs are in a file that Compose doesn't read.
  expect(read('.env.cron')).toEqual({
    HEARTBEAT_PING_URL: heartbeat,
    BACKUP_PING_URL: backup,
  });
  for (const name of ['.env', '.env.cron']) {
    expect(statSync(join(folder, name)).mode & 0o777, name).toBe(0o600);
  }
});

test.each([
  ['normally', []],
  ['with bash -x', ['-x']],
])('prints no secret when run %s', (_how, bashArgs) => {
  const { status, output } = makeEnv(answers, { bashArgs });

  expect(status).toBe(0);
  expect(output).toContain('bot token: set');
  const password = read('.env').POSTGRES_PASSWORD!;
  for (const secret of [token, heartbeat, backup, password]) {
    expect(output).not.toContain(secret);
  }
});

test('gives no secret to a command as an argument', () => {
  const { path, readUsed } = spyOnCommands(folder);

  expect(makeEnv(answers, { path }).status).toBe(0);

  const used = readUsed();
  expect(used).toContain('od -An'); // The stand-ins really ran.
  const password = read('.env').POSTGRES_PASSWORD!;
  for (const secret of [token, heartbeat, backup, password]) {
    expect(used).not.toContain(secret);
  }
});

test('asks again after a value with the wrong format', () => {
  const { status, output } = makeEnv(`not-a-token\n${answers}`);

  expect(status).toBe(0);
  expect(output).toContain('does not have the right format');
  expect(output).not.toContain('not-a-token');
  expect(read('.env').TELEGRAM_BOT_TOKEN).toBe(token);
});

test('says which values were left empty', () => {
  const { status, output } = makeEnv('\n\n\n');

  expect(status).toBe(0);
  expect(output).toContain('bot token: EMPTY');
  expect(read('.env').TELEGRAM_BOT_TOKEN).toBe('');
});

test.each(['.env', '.env.cron'])('never replaces %s', (name) => {
  writeFileSync(join(folder, name), 'KEEP=1\n');

  const { status, output } = makeEnv(answers);

  expect(status).toBe(1);
  expect(output).toContain('already exists');
  expect(readdirSync(folder)).toEqual([name]);
  expect(read(name)).toEqual({ KEEP: '1' });
});

test('saves nothing if it is stopped halfway', () => {
  expect(makeEnv(`${token}\n`).status).toBe(1);
  expect(readdirSync(folder)).toEqual([]);
});
