import type { PartitionJobResult } from '@vitals/db';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { startPartitionJob, type PartitionJob } from './partition-job.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const good = { created: [], dropped: [], todayReady: true, ok: true };
const futureMissing = { ...good, ok: false };
const todayMissing = { ...good, todayReady: false, ok: false };

const log = { info: vi.fn(), error: vi.fn() };
const maintain = vi.fn<() => Promise<PartitionJobResult>>();
let job: PartitionJob;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-25T10:00:00Z') });
  vi.resetAllMocks();
  maintain.mockResolvedValue(good);
});
afterEach(async () => {
  await job.stop();
  vi.useRealTimers();
});

const start = () => (job = startPartitionJob(maintain, log));
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

test('runs at once and then once a day', async () => {
  start();
  expect(job.todayReady()).toBe(false); // Not before the first run ends.
  await pass(0);
  expect(job.todayReady()).toBe(true);

  await pass(24 * HOUR - 1);
  expect(maintain).toHaveBeenCalledTimes(1);
  await pass(1);
  expect(maintain).toHaveBeenCalledTimes(2);
});

test("without today's partition it logs an error and retries", async () => {
  maintain.mockResolvedValueOnce(todayMissing);
  start();
  await pass(0);
  expect(job.todayReady()).toBe(false);
  expect(log.error).toHaveBeenCalledWith(
    expect.stringContaining('No partition for today'),
  );

  await pass(30_000);
  expect(job.todayReady()).toBe(true);
});

test('if only future days are missing, it is ready and retries in an hour', async () => {
  maintain.mockResolvedValueOnce(futureMissing);
  start();
  await pass(0);
  expect(job.todayReady()).toBe(true);

  await pass(HOUR - 1);
  expect(maintain).toHaveBeenCalledTimes(1);
  await pass(1);
  expect(maintain).toHaveBeenCalledTimes(2);
});

test('checks again right after midnight if tomorrow was missing', async () => {
  vi.setSystemTime(new Date('2026-12-25T23:50:00Z'));
  maintain.mockResolvedValueOnce(futureMissing);
  maintain.mockResolvedValueOnce(todayMissing);
  start();
  await pass(10 * MINUTE + 1000);

  expect(maintain).toHaveBeenCalledTimes(2);
  expect(job.todayReady()).toBe(false);
});

test('is not ready while Postgres is down at startup', async () => {
  maintain.mockRejectedValueOnce(new Error('postgres is down'));
  start();
  await pass(0);
  expect(job.todayReady()).toBe(false);

  await pass(5000);
  expect(job.todayReady()).toBe(true);
});

test('stays ready if a later run fails', async () => {
  maintain.mockResolvedValueOnce(good);
  maintain.mockRejectedValueOnce(new Error('postgres is down'));
  start();
  await pass(24 * HOUR);

  expect(maintain).toHaveBeenCalledTimes(2);
  expect(job.todayReady()).toBe(true);
  await pass(5000);
  expect(maintain).toHaveBeenCalledTimes(3);
});
