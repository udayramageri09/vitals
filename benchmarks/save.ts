import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Redis } from 'ioredis';
import { readMachine } from './report.ts';

/**
 * Writes a result with the conditions it was measured in. A trial goes to a
 * temporary folder, so it can't replace a real result.
 */
export async function save(
  name: string,
  redis: Redis,
  trial: boolean | undefined,
  result: object,
): Promise<void> {
  const folder = trial
    ? mkdtempSync(path.join(os.tmpdir(), 'vitals-bench-'))
    : path.join(import.meta.dirname, 'results');
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, name);
  const report = {
    addByHand: { power: 'plugged in or battery?', otherLoad: 'other apps?' },
    conditions: { ...readMachine(), redis: await readRedis(redis) },
    ...result,
  };
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Saved ${file}`);
}

async function readRedis(redis: Redis) {
  const info = await redis.info('server');
  const [, saveRule] = await redis.config('GET', 'save');
  const [, appendOnly] = await redis.config('GET', 'appendonly');
  return {
    version: /redis_version:(\S+)/.exec(info)?.[1],
    save: saveRule,
    appendonly: appendOnly,
  };
}
