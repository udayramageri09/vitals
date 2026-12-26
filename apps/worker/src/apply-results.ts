import {
  INITIAL_STATE,
  step,
  type AlertEvent,
  type AlertState,
} from '@vitals/alerts';
import type { Db } from '@vitals/db';
import type { Run } from './due-set.ts';

type Transaction = Parameters<Parameters<Db['$transaction']>[0]>[0];

/**
 * Most results applied at once. Normally there is one. More are left only if
 * earlier jobs were lost, and the next check applies what is still missing.
 */
const MAX_RESULTS = 1000;
/** The longest to wait for a free connection, and then for the transaction. */
const WAIT_MS = 4000;

/**
 * Updates a monitor's state from every saved result that is newer than the last
 * one applied, and opens or closes its incident. All of it is saved, or nothing.
 * Safe to repeat: a result that was applied before changes nothing.
 *
 * Returns the state it is in now, or null if the monitor is paused or deleted.
 * Then nothing has changed.
 */
export function applyResults(
  db: Db,
  { monitorId, scheduledAt }: Run,
  { waitMs = WAIT_MS } = {},
): Promise<AlertState | null> {
  return db.$transaction(
    async (tx) => {
      // Another worker with a result of this monitor waits here until this
      // transaction ends. Saving results doesn't wait for this lock.
      const [monitor] = await tx.$queryRaw<{ isActive: boolean }[]>`
        SELECT is_active AS "isActive" FROM monitors
        WHERE id = ${monitorId} FOR NO KEY UPDATE`;
      if (!monitor?.isActive) return null;

      // Not in the query above: after waiting for the lock, that one would
      // still return the state from before the wait.
      const saved = await tx.monitorState.findUnique({
        where: { monitorId },
        omit: { monitorId: true },
      });
      const results = await tx.checkResult.findMany({
        where: {
          monitorId,
          // Without a state, start here: old history must not cause alerts.
          scheduledAt: saved
            ? { gt: saved.lastScheduledAt }
            : { gte: scheduledAt },
        },
        orderBy: { scheduledAt: 'asc' },
        take: MAX_RESULTS,
      });

      let state: AlertState = saved ?? INITIAL_STATE;
      for (const result of results) {
        const next = step(state, result);
        state = next.state;
        if (next.event) await saveEvent(tx, monitorId, next.event);
      }
      const { lastScheduledAt } = state;
      if (results.length > 0 && lastScheduledAt) {
        const data = { ...state, lastScheduledAt };
        await tx.monitorState.upsert({
          where: { monitorId },
          create: { monitorId, ...data },
          update: data,
        });
      }
      return state;
    },
    { maxWait: waitMs, timeout: waitMs },
  );
}

async function saveEvent(
  tx: Transaction,
  monitorId: number,
  event: AlertEvent,
): Promise<void> {
  if (event.type === 'opened') {
    const { openedAt, cause } = event;
    await tx.incident.create({ data: { monitorId, openedAt, cause } });
    return;
  }
  // A check that started late can have an earlier start than the one before
  // it, and an incident can't end before it began.
  await tx.$executeRaw`
    UPDATE incidents
    SET closed_at = GREATEST(opened_at, ${event.closedAt}),
      close_reason = 'recovered'
    WHERE monitor_id = ${monitorId} AND closed_at IS NULL`;
}
