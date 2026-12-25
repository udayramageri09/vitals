import type { DueSet, ScheduledMonitor } from '../src/due-set.ts';

/** Adds monitors straight to Redis, for tests that don't need Postgres. */
export async function setMonitors(
  dueSet: DueSet,
  monitors: ScheduledMonitor[],
  now: Date,
): Promise<void> {
  const changes = { set: monitors, remove: [] };
  if (!(await dueSet.apply(changes, await dueSet.snapshot(), now))) {
    throw new Error('Something else changed the monitors during the test.');
  }
}
