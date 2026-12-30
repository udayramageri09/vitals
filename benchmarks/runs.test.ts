import { expect, test, vi } from 'vitest';
import { hostFor, replyFor, startFakeTarget } from './fake-target.ts';
import {
  countByMonitor,
  differentMonitors,
  findRepeats,
  parseStart,
  sortRuns,
  unsavedWarning,
} from './runs.ts';

test('every expected run is counted in one group', () => {
  const expected = new Set(['1-0', '2-0', '3-0', '4-0', '5-0', '6-0']);
  const groups = {
    saved: new Set(['1-0', '2-0', '9-0']),
    // Skipped as busy at first, but saved in the end.
    busy: new Set(['2-0', '3-0']),
    tooOld: new Set(['4-0']),
  };

  expect(sortRuns(expected, groups, 1)).toEqual({
    expected: 6,
    saved: 2,
    busy: 1,
    tooOld: 1,
    late: 1,
    missing: 1,
  });
});

test('late runs outside the measured time do not hide a missing one', () => {
  const none = {
    saved: new Set(['1-0']),
    busy: new Set(''),
    tooOld: new Set(''),
  };
  expect(sortRuns(new Set(['1-0']), none, 3).missing).toBe(0);
  expect(sortRuns(new Set(['1-0', '2-0']), none, 0).missing).toBe(1);
});

test('warns if an expected run was not saved', () => {
  const runs = { expected: 9, saved: 9, busy: 0, late: 0, tooOld: 0 };
  // A late run from outside the measured time is no reason to warn.
  expect(unsavedWarning({ ...runs, late: 2, missing: 0 })).toBeNull();
  expect(
    unsavedWarning({
      expected: 9,
      saved: 2,
      busy: 1,
      late: 3,
      tooOld: 2,
      missing: 1,
    }),
  ).toBe(
    'WARNING: 7 of 9 expected runs were not saved ' +
      '(1 busy, 3 late, 2 too old, 1 missing).',
  );
});

test('finds runs that started more than once', () => {
  expect(findRepeats(['1-0', '2-0', '1-60'])).toEqual([]);
  expect(findRepeats(['1-0', '2-0', '1-0', '1-0'])).toEqual(['1-0']);
});

test('finds monitors whose counts differ', () => {
  const starts = countByMonitor(['1-0', '1-60', '2-0', '3-0']);
  const requests = new Map([
    [1, 2],
    [2, 2],
  ]);
  expect(differentMonitors(starts, starts)).toEqual([]);
  expect(differentMonitors(starts, requests)).toEqual([2, 3]);
});

test('monitors that run in the same second have different hosts', () => {
  for (let second = 0; second < 60; second++) {
    const ids = Array.from({ length: 10_000 }, (_, i) => i + 1).filter(
      (id) => id % 60 === second,
    );
    expect(new Set(ids.map(hostFor)).size).toBe(ids.length);
    // The slow ones and the errors are not all in one second either.
    expect(new Set(ids.map(replyFor)).size).toBe(3);
  }
});

test('the fake target answers by monitor and counts its requests', async () => {
  const target = await startFakeTarget();
  try {
    const get = async (id: number) =>
      (await fetch(target.targetFor(id))).status;
    // Monitor 1 answers after 3 s. So both of its requests are still open during
    // the short one, also on a busy computer.
    const slow = [get(1), get(1)];
    await vi.waitFor(() => expect(target.requests.get(1)).toBe(2));
    const error = await get(19);

    expect([...(await Promise.all(slow)), error]).toEqual([200, 200, 500]);
    expect(target.requests).toEqual(
      new Map([
        [1, 2],
        [19, 1],
      ]),
    );
    expect(target.most).toEqual({ onOneHost: 2, forOneMonitor: 2, inTotal: 3 });
  } finally {
    target.close();
  }
}, 15_000);

test('normal probes and re-checks are told apart by the log', () => {
  expect(parseStart('Probe 7-60000')).toEqual({
    id: '7-60000',
    isRecheck: false,
  });
  expect(parseStart('Re-check 7-65050')).toEqual({
    id: '7-65050',
    isRecheck: true,
  });
  expect(parseStart('Re-check of monitor 7 not queued: x')).toBeNull();
  expect(parseStart('Worker started.')).toBeNull();
});
