import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Redis } from 'ioredis';

const KEY_PREFIX = 'vitals:hosts:';

/** Browsers open about 6 connections to a host, so sites are used to this. */
const MAX_PER_HOST = 5;
/**
 * When a slot frees itself, in case its worker died. A probe ends within 35 s,
 * and the slot is given back before the result is saved.
 */
const SLOT_MS = 40_000;

const takeSlotScript = readFileSync(
  new URL('./take-host-slot.lua', import.meta.url),
  'utf8',
);

/** Limits how many checks run on one host at once, across all workers. */
export class HostLimit {
  readonly #redis: Redis;
  readonly #slotMs: number;

  constructor(redis: Redis, { slotMs = SLOT_MS } = {}) {
    this.#redis = redis;
    this.#slotMs = slotMs;
  }

  /** Returns a token for release(), or null if the host is full. */
  async take(host: string): Promise<string | null> {
    const token = randomUUID();
    const taken = await this.#redis.eval(
      takeSlotScript,
      1,
      KEY_PREFIX + host,
      ...[token, MAX_PER_HOST, this.#slotMs],
    );
    return taken === 1 ? token : null;
  }

  /** Does nothing if the slot has already run out. */
  async release(host: string, token: string): Promise<void> {
    await this.#redis.zrem(KEY_PREFIX + host, token);
  }
}
