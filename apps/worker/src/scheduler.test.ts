import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { DueSet } from './due-set.ts';
import type { CheckQueue } from './queue.ts';
import { startScheduler } from './scheduler.ts';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-25T10:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

test('ticks every 250 ms and logs one summary a minute', async () => {
  const takeDue = vi.fn(() => Promise.resolve({ taken: 0, skipped: 1 }));
  const dueSet = {
    takeDue,
    pending: () => Promise.resolve([]),
    pendingCount: () => Promise.resolve(3),
    snapshot: () => Promise.resolve({ version: 'v', intervals: new Map() }),
  } as unknown as DueSet;
  const log = { info: vi.fn(), error: vi.fn() };
  const scheduler = startScheduler({
    dueSet,
    queue: {} as CheckQueue,
    load: () => Promise.resolve([]),
    canSchedule: () => true,
    log,
  });

  await vi.advanceTimersByTimeAsync(59_999);
  expect(takeDue).toHaveBeenCalledTimes(240);
  expect(log.info).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(60_001);
  await scheduler.stop();
  // The second one starts from zero again.
  expect(log.info.mock.calls).toEqual([
    [
      expect.stringMatching(
        /^Last minute: 0 queued, 0 busy, 3 pending, 24\d late$/,
      ),
    ],
    [
      expect.stringMatching(
        /^Last minute: 0 queued, 0 busy, 3 pending, 2[34]\d late$/,
      ),
    ],
  ]);
  expect(log.error).not.toHaveBeenCalled();
});
