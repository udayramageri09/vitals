/** Reads a line that a worker logs before a probe, if LOG_CHECKS is on. */
export function parseStart(
  line: string,
): { id: string; isRecheck: boolean } | null {
  const [, kind, id] = /^(Probe|Re-check) (\d+-\d+)$/.exec(line) ?? [];
  return id ? { id, isRecheck: kind === 'Re-check' } : null;
}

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

/** What became of every expected run. Each one is in exactly one group. */
export function sortRuns(
  expected: Set<string>,
  { saved, busy, tooOld }: Record<'saved' | 'busy' | 'tooOld', Set<string>>,
  /** From the logs, which don't say which runs these were. */
  late: number,
) {
  const counts = { expected: expected.size, saved: 0, busy: 0, tooOld: 0 };
  const unknown: string[] = [];
  for (const run of expected) {
    if (saved.has(run)) counts.saved++;
    else if (busy.has(run)) counts.busy++;
    else if (tooOld.has(run)) counts.tooOld++;
    else unknown.push(run);
  }
  const missing = Math.max(0, unknown.length - late);
  return { ...counts, late, missing };
}

/** Null if every expected run was saved. */
export function unsavedWarning(
  runs: ReturnType<typeof sortRuns>,
): string | null {
  const { expected, saved, busy, late, tooOld, missing } = runs;
  if (saved === expected) return null;
  return (
    `WARNING: ${expected - saved} of ${expected} expected runs were not saved ` +
    `(${busy} busy, ${late} late, ${tooOld} too old, ${missing} missing).`
  );
}

/** The runs that are in the list more than once. */
export function findRepeats(runs: string[]): string[] {
  const seen = new Set<string>();
  const repeats = new Set<string>();
  for (const run of runs) {
    if (seen.has(run)) repeats.add(run);
    seen.add(run);
  }
  return [...repeats];
}

export function countByMonitor(runs: string[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const run of runs) {
    const { monitorId } = parseRunId(run);
    counts.set(monitorId, (counts.get(monitorId) ?? 0) + 1);
  }
  return counts;
}

/** The monitors that don't have the same number in every count. */
export function differentMonitors(...counts: Map<number, number>[]): number[] {
  const ids = new Set(counts.flatMap((count) => [...count.keys()]));
  return [...ids].filter(
    (id) => new Set(counts.map((count) => count.get(id) ?? 0)).size > 1,
  );
}
