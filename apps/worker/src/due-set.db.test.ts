import type { Redis } from 'ioredis';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { setMonitors } from '../test/monitors.ts';
import { connectTestRedis, resetRedis } from '../test/redis.ts';
import { DueSet, runId, type Run } from './due-set.ts';

// A whole minute, so a monitor with ID n and a 60 s interval runs at :n.
const start = Date.parse('2026-12-25T10:00:00Z');
const at = (seconds: number) => new Date(start + seconds * 1000);
const run = (monitorId: number, seconds: number): Run => ({
  monitorId,
  scheduledAt: at(seconds),
});

const redis = connectTestRedis();
const dueSet = new DueSet(redis);

beforeEach(() => resetRedis(redis));
afterAll(async () => {
  await resetRedis(redis);
  await redis.quit();
});

function monitors(count: number, intervalSeconds: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    intervalSeconds,
  }));
}

/** Takes what is due at one moment, clears it and returns it. */
async function takeAt(seconds: number): Promise<Run[]> {
  await dueSet.takeDue(at(seconds));
  const runs = await dueSet.pending();
  await dueSet.clearPending(runs);
  return runs;
}

test('takes a monitor when it is due, not before', async () => {
  await setMonitors(dueSet, [{ id: 7, intervalSeconds: 60 }], at(0));

  expect(await dueSet.takeDue(at(6.999))).toEqual({ taken: 0, skipped: 0 });
  expect(await dueSet.takeDue(at(7))).toEqual({ taken: 1, skipped: 0 });
  expect(await dueSet.pending()).toEqual([run(7, 7)]);
});

test('sets the next run in the same step', async () => {
  await setMonitors(dueSet, [{ id: 7, intervalSeconds: 60 }], at(0));

  expect(await takeAt(7)).toEqual([run(7, 7)]);
  expect(await takeAt(66)).toEqual([]);
  expect(await takeAt(67)).toEqual([run(7, 67)]);
});

test('a late tick changes neither this run nor the next one', async () => {
  await setMonitors(dueSet, [{ id: 7, intervalSeconds: 60 }], at(0));

  expect(await takeAt(10.4)).toEqual([run(7, 7)]);
  expect(await takeAt(67)).toEqual([run(7, 67)]);
});

test('spreads monitors evenly over the interval', async () => {
  await setMonitors(dueSet, monitors(600, 60), at(0));

  const perSecond: number[] = [];
  for (let second = 1; second <= 60; second++) {
    perSecond.push((await takeAt(second)).length);
  }

  expect(perSecond).toEqual(Array(60).fill(10));
});

test('a monitor with a long interval first runs within a minute', async () => {
  const day = 86_400;
  await setMonitors(dueSet, [{ id: 90, intervalSeconds: day }], at(0));

  expect(await takeAt(30)).toEqual([run(90, 30)]);
  // Then at 90 seconds after midnight UTC, because of its ID.
  const midnight = (Date.parse('2026-12-26T00:00:00Z') - start) / 1000;
  expect(await takeAt(midnight + 89)).toEqual([]);
  expect(await takeAt(midnight + 90)).toEqual([run(90, midnight + 90)]);
});

test('two schedulers never take the same run', async () => {
  const other = connectTestRedis();
  try {
    await setMonitors(dueSet, monitors(600, 60), at(0));
    // Only the last 5 seconds are recent enough, so 6 seconds of runs.
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        (i % 2 ? dueSet : new DueSet(other)).takeDue(at(60), 100),
      ),
    );

    const sum = (key: 'taken' | 'skipped') =>
      results.reduce((total, result) => total + result![key], 0);
    expect({ taken: sum('taken'), skipped: sum('skipped') }).toEqual({
      taken: 60,
      skipped: 540,
    });
    const ids = (await dueSet.pending()).map(runId);
    expect(new Set(ids).size).toBe(60);
  } finally {
    await other.quit();
  }
});

test('takes at most the limit, oldest first', async () => {
  await setMonitors(dueSet, monitors(5, 60), at(0));

  expect(await dueSet.takeDue(at(5), 2)).toEqual({ taken: 2, skipped: 0 });
  expect(await dueSet.pending()).toEqual([run(1, 1), run(2, 2)]);
  expect(await dueSet.takeDue(at(5), 10)).toEqual({ taken: 3, skipped: 0 });
});

test('after downtime, skips old runs and spreads out the new ones', async () => {
  await setMonitors(dueSet, monitors(600, 60), at(0));

  // Nothing ran for 10 minutes.
  const back = 600.5;
  expect(await dueSet.takeDue(at(back))).toEqual({ taken: 0, skipped: 600 });
  expect(await dueSet.pending()).toEqual([]);

  const perSecond: number[] = [];
  for (let second = 601; second <= 660; second++) {
    perSecond.push((await takeAt(second)).length);
  }
  expect(perSecond).toEqual(Array(60).fill(10));
});

test.each([
  ['5 s late is still queued', 12.999, { taken: 1, skipped: 0 }],
  ['6 s late is skipped', 13, { taken: 0, skipped: 1 }],
])('a run %s', async (_case, seconds, expected) => {
  await setMonitors(dueSet, [{ id: 7, intervalSeconds: 60 }], at(0));

  expect(await dueSet.takeDue(at(seconds))).toEqual(expected);
});

test('a daily monitor that missed its run gets one within a minute', async () => {
  await setMonitors(dueSet, [{ id: 90, intervalSeconds: 86_400 }], at(0));

  expect(await takeAt(40)).toEqual([]);
  expect(await takeAt(90)).toEqual([run(90, 90)]);
});

test('a scheduler that crashes after taking a run does not lose it', async () => {
  const crashing: Redis = connectTestRedis();
  await setMonitors(
    new DueSet(crashing),
    [{ id: 7, intervalSeconds: 60 }],
    at(0),
  );
  await new DueSet(crashing).takeDue(at(7));
  // It dies here: the run is taken, and no job was queued.
  crashing.disconnect();

  // Another one starts 10 minutes later. The old run must still be there,
  // although the runs missed in between are skipped.
  expect(await dueSet.takeDue(at(607.5))).toEqual({ taken: 0, skipped: 1 });
  expect(await dueSet.pending()).toEqual([run(7, 7)]);

  // It stays until its job is queued, and is then gone.
  expect(await dueSet.pending()).toEqual([run(7, 7)]);
  await dueSet.clearPending([run(7, 7)]);
  expect(await dueSet.pending()).toEqual([]);
});

test('clearing one run leaves the others pending', async () => {
  await setMonitors(dueSet, monitors(2, 60), at(0));
  await dueSet.takeDue(at(2));

  await dueSet.clearPending([run(1, 1)]);

  expect(await dueSet.pending()).toEqual([run(2, 2)]);
});

test('a new interval replaces the old one', async () => {
  await setMonitors(dueSet, [{ id: 7, intervalSeconds: 60 }], at(0));
  await setMonitors(dueSet, [{ id: 7, intervalSeconds: 30 }], at(0));

  expect(await takeAt(7)).toEqual([run(7, 7)]);
  expect(await takeAt(37)).toEqual([run(7, 37)]);
});

test('accepts an empty list of runs', async () => {
  await dueSet.clearPending([]);

  expect(await redis.dbsize()).toBe(0);
});
