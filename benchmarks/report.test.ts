import { expect, test } from 'vitest';
import { median, medianOfAll, percentile } from './report.ts';
import { countRuns, expectedRuns, parseRunId } from './runs.ts';

const oneToHundred = Array.from({ length: 100 }, (_, i) => 100 - i);

test.each([
  [50, 50],
  [99, 99],
  [100, 100],
])('p%i of 1 to 100 is %i', (percent, value) => {
  expect(percentile(oneToHundred, percent)).toBe(value);
});

test('a percentile of one value is that value, and of none an error', () => {
  expect(percentile([7], 99)).toBe(7);
  expect(() => percentile([], 99)).toThrow('No values');
});

test('takes the median of each number', () => {
  expect(median([3, 1, 2])).toBe(2);
  expect(
    medianOfAll([{ a: { b: 1 } }, { a: { b: 9 } }, { a: { b: 2 } }]),
  ).toEqual({ a: { b: 2 } });
});

test('expects each monitor once per interval, at its own second', () => {
  const minute = Date.parse('2026-12-25T10:00:00Z');
  const runs = expectedRuns(120, 60, minute, minute + 300_000);

  expect(runs.size).toBe(120 * 5);
  expect(runs).toContain(`7-${minute + 7000}`);
  expect(runs).toContain(`67-${minute + 7000}`);
  expect(runs).not.toContain(`7-${minute + 307_000}`);
});

test('every expected run is counted exactly once', () => {
  const expected = new Set(['1-1000', '2-2000', '3-3000', '4-4000', '5-5000']);
  const queued = new Set(['1-1000', '2-2000', '9-9000']);
  const busy = new Set(['3-3000']);

  expect(countRuns(expected, queued, busy, 1)).toEqual({
    expected: 5,
    queued: 2,
    busy: 1,
    late: 1,
    missing: 1,
  });
});

test('reads a run ID and rejects anything else', () => {
  expect(parseRunId('7-1000')).toEqual({ monitorId: 7, at: 1000 });
  expect(() => parseRunId('abc')).toThrow('Not a run ID');
});
