import type { CheckResult } from '@vitals/db';
import { afterAll, expect, test } from 'vitest';
import { connectTestRedis } from '../test/redis.ts';
import { publishResult, RESULTS_CHANNEL } from './publish.ts';

const redis = connectTestRedis();
const listener = connectTestRedis();

afterAll(async () => {
  await listener.quit();
  await redis.quit();
});

const row: CheckResult = {
  monitorId: 7,
  scheduledAt: new Date('2026-01-01T10:00:00Z'),
  startedAt: new Date('2026-01-01T10:00:00.123Z'),
  ok: false,
  failureReason: 'http_status',
  totalMs: 120,
  dnsMs: 10,
  tcpMs: 20,
  tlsMs: null,
  ttfbMs: 60,
  statusCode: 503,
  certExpiresAt: null,
  isRecheck: false,
  targetVersion: 3,
};

test('a listener gets the whole row as JSON', async () => {
  // A dev worker on the same Redis server sends to this channel too.
  const message = new Promise<string>((resolve) =>
    listener.on('message', (_channel, text) => {
      if (text.includes('2026-01-01T10:00:00.123Z')) resolve(text);
    }),
  );
  await listener.subscribe(RESULTS_CHANNEL);

  await publishResult(redis, row);

  expect(JSON.parse(await message)).toEqual({
    ...row,
    scheduledAt: '2026-01-01T10:00:00.000Z',
    startedAt: '2026-01-01T10:00:00.123Z',
  });
});

test('publishing with nobody listening is not an error', async () => {
  await listener.unsubscribe();

  await expect(publishResult(redis, row)).resolves.toBeUndefined();
});
