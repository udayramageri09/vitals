import type { Db } from '@vitals/db';
import type { DueSet, ScheduledMonitor } from './due-set.ts';

const MAX_TRIES = 3;

export interface SyncResult {
  /** New monitors, and existing ones with a new interval. */
  set: number;
  /** Monitors that were paused or deleted. */
  removed: number;
}

/** One query, so it returns every active monitor or throws. */
export function loadActiveMonitors(db: Db): Promise<ScheduledMonitor[]> {
  return db.monitor.findMany({
    where: { isActive: true },
    select: { id: true, intervalSeconds: true },
  });
}

/**
 * Makes the monitors in Redis match the active ones in Postgres. It writes
 * only the differences, so an unchanged monitor keeps its next run. If the
 * load fails it throws before it has changed anything. Returns null if other
 * schedulers kept changing the monitors; the next sync then tries again.
 */
export async function syncMonitors(
  load: () => Promise<ScheduledMonitor[]>,
  dueSet: DueSet,
  now: () => Date = () => new Date(),
): Promise<SyncResult | null> {
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    // Redis first. If another sync writes after this, apply() refuses, so a
    // slow sync can't undo what a newer one did.
    const snapshot = await dueSet.snapshot();
    const active = await load();

    const activeIds = new Set(active.map(({ id }) => id));
    const set = active.filter(
      ({ id, intervalSeconds }) =>
        snapshot.intervals.get(id) !== intervalSeconds,
    );
    const remove = [...snapshot.intervals.keys()].filter(
      (id) => !activeIds.has(id),
    );

    const result = { set: set.length, removed: remove.length };
    const nothingToDo = set.length + remove.length === 0;
    if (nothingToDo && snapshot.version !== null) return result;
    if (await dueSet.apply({ set, remove }, snapshot, now())) return result;
  }
  return null;
}
