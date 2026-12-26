import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { retryFor, TimeLimitError, withTimeout } from './time-limit.ts';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const never = () => new Promise<never>(() => {});
const always = () => true;
const { signal } = new AbortController();

test('a promise in time keeps its value and leaves no timer', async () => {
  expect(await withTimeout(Promise.resolve(7), 1000, 'late')).toBe(7);
  expect(vi.getTimerCount()).toBe(0);
});

test('a promise that takes too long fails with the message', async () => {
  const failed = expect(withTimeout(never(), 1000, 'late')).rejects.toThrow(
    new TimeLimitError('late'),
  );
  await vi.advanceTimersByTimeAsync(1000);
  await failed;
});

test('waits 1, 2, 4 and then 5 s, and stops within the limit', async () => {
  const start = Date.now();
  const at: number[] = [];
  const action = () => {
    at.push((Date.now() - start) / 1000);
    return Promise.reject(new Error('down'));
  };

  const failed = expect(
    retryFor(action, { forMs: 30_000, retryIf: always, signal }),
  ).rejects.toThrow('down');
  await vi.advanceTimersByTimeAsync(30_000);
  await failed;

  expect(at).toEqual([0, 1, 3, 7, 12, 17, 22, 27]);
});

test('an attempt that hangs also ends at the limit', async () => {
  const failed = expect(
    retryFor(never, { forMs: 15_000, retryIf: always, signal }),
  ).rejects.toThrow(TimeLimitError);
  await vi.advanceTimersByTimeAsync(15_000);
  await failed;
});

test('an error that would not go away is not tried again', async () => {
  const action = vi.fn(() => Promise.reject(new Error('refused')));

  await expect(
    retryFor(action, { forMs: 30_000, retryIf: () => false, signal }),
  ).rejects.toThrow('refused');
  expect(action).toHaveBeenCalledTimes(1);
});

test('stopping ends the wait at once', async () => {
  const stop = new AbortController();
  const action = vi.fn(() => Promise.reject(new Error('down')));
  const failed = expect(
    retryFor(action, { forMs: 30_000, retryIf: always, signal: stop.signal }),
  ).rejects.toThrow('stopping');
  await vi.advanceTimersByTimeAsync(500);

  stop.abort(new Error('stopping'));

  await failed;
  expect(action).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
