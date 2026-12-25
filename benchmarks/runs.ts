/** The part of a job ID that says which run it is: monitor and time. */
export function parseRunId(id: string): { monitorId: number; at: number } {
  const match = /^(\d+)-(\d+)$/.exec(id);
  if (!match) throw new Error(`Not a run ID: ${id}`);
  return { monitorId: Number(match[1]), at: Number(match[2]) };
}

/**
 * Every run that should be scheduled at or after `from` and before `to`, both
 * in epoch milliseconds. The rule is written again here on purpose: if it
 * came from the scheduler, a mistake there would not be noticed.
 */
export function expectedRuns(
  monitors: number,
  everySeconds: number,
  from: number,
  to: number,
): Set<string> {
  const runs = new Set<string>();
  for (let second = Math.ceil(from / 1000); second * 1000 < to; second++) {
    for (let id = 1; id <= monitors; id++) {
      if (second % everySeconds === id % everySeconds) {
        runs.add(`${id}-${second * 1000}`);
      }
    }
  }
  return runs;
}

/** Sorts every expected run into one group, so that none can go unnoticed. */
export function countRuns(
  expected: Set<string>,
  queued: Set<string>,
  busy: Set<string>,
  late: number,
) {
  let queuedRuns = 0;
  let busyRuns = 0;
  for (const run of expected) {
    if (queued.has(run)) queuedRuns++;
    else if (busy.has(run)) busyRuns++;
  }
  return {
    expected: expected.size,
    queued: queuedRuns,
    busy: busyRuns,
    late,
    missing: Math.max(0, expected.size - queuedRuns - busyRuns - late),
  };
}
