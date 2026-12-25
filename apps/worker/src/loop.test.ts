import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { describeError, startLoop, type Loop } from './loop.ts';

const log = { info: vi.fn(), error: vi.fn() };
let loop: Loop;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(async () => {
  await loop.stop();
  vi.useRealTimers();
});

function start(run: () => Promise<number>) {
  loop = startLoop({ name: 'Tick', run, retryMs: 1000, log });
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

test('a run that is slower than the interval never overlaps', async () => {
  let running = 0;
  let mostAtOnce = 0;
  const startedAt: number[] = [];
  const zero = Date.now();
  start(async () => {
    startedAt.push(Date.now() - zero);
    mostAtOnce = Math.max(mostAtOnce, ++running);
    await sleep(1000);
    running--;
    return 250;
  });

  await vi.advanceTimersByTimeAsync(3000);

  expect(mostAtOnce).toBe(1);
  expect(startedAt).toEqual([0, 1250, 2500]);
  void loop.stop();
  await vi.advanceTimersByTimeAsync(1000);
});

test('a failed run is logged and tried again after the delay', async () => {
  const run = vi.fn<() => Promise<number>>().mockResolvedValue(250);
  run.mockRejectedValueOnce(new Error('redis is down'));
  start(run);

  await vi.advanceTimersByTimeAsync(999);
  expect(run).toHaveBeenCalledTimes(1);
  expect(log.error).toHaveBeenCalledWith(
    'Tick failed 1 time(s), trying again every 1 s: redis is down',
  );

  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(2);
  expect(log.info).toHaveBeenCalledWith('Tick works again.');
});

test('a run that keeps failing is logged once a minute', async () => {
  start(() => Promise.reject(new Error('redis is down')));

  await vi.advanceTimersByTimeAsync(59_000);
  expect(log.error).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(log.error).toHaveBeenCalledTimes(2);
});

test('waking runs it early, but not while it is failing', async () => {
  const run = vi.fn<() => Promise<number>>().mockResolvedValue(10_000);
  start(run);
  await vi.advanceTimersByTimeAsync(100);

  loop.wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledTimes(2);

  run.mockRejectedValueOnce(new Error('postgres is down'));
  loop.wake();
  await vi.advanceTimersByTimeAsync(0);
  loop.wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledTimes(3);
});

test('stopping waits for the current run and starts no other', async () => {
  let finished = 0;
  start(async () => {
    await sleep(500);
    finished++;
    return 0;
  });
  let stopped = false;
  void loop.stop().then(() => (stopped = true));

  await vi.advanceTimersByTimeAsync(499);
  expect(stopped).toBe(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect({ stopped, finished }).toEqual({ stopped: true, finished: 1 });
});

test('describes an error in one line, even without a message', async () => {
  start(() => Promise.resolve(1000));
  await loop.stop();
  const refused = Object.assign(new Error(''), { code: 'ECONNREFUSED' });

  expect(describeError(refused)).toBe('ECONNREFUSED');
  expect(describeError(new Error('\nInvalid call\n\nNo server'))).toBe(
    'No server',
  );
  expect(describeError('text')).toBe('text');
});
