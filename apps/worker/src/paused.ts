import type { Db } from '@vitals/db';
import { describeError, startLoop, type Log, type Loop } from './loop.ts';
import { cancelMessages } from './notifications.ts';
import { lockMonitor, TRANSACTION_WAIT_MS } from './monitor-lock.ts';

/** An incident ends within about this long after its monitor is paused. */
const LOOK_MS = 10_000;
const RETRY_MS = 5000;

/** Ends the incidents of paused monitors, now and then every 10 seconds. */
export function startPausedLoop(db: Db, log: Log): Loop {
  return startLoop({
    name: 'Closing the incidents of paused monitors',
    retryMs: RETRY_MS,
    log,
    async run() {
      await forgetPaused(db);
      return LOOK_MS;
    },
  });
}

/**
 * Closes the open incidents of paused monitors, cancels their unsent messages and
 * deletes their states, so they start again from nothing once they are resumed.
 * If a monitor can't be handled, the others still are. Then this throws, and the
 * next call tries again.
 */
export async function forgetPaused(
  db: Db,
  { waitMs = TRANSACTION_WAIT_MS } = {},
): Promise<void> {
  const monitors = await db.monitor.findMany({
    where: {
      isActive: false,
      OR: [
        { state: { isNot: null } },
        { incidents: { some: { closedAt: null } } },
      ],
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  const errors: string[] = [];
  for (const { id } of monitors) {
    try {
      await forget(db, id, waitMs);
    } catch (error) {
      errors.push(`monitor ${id}: ${describeError(error)}`);
    }
  }
  if (errors.length > 0) {
    throw new Error(
      `${errors.length} of ${monitors.length} not done, first ${errors[0]}`,
    );
  }
}

function forget(db: Db, monitorId: number, waitMs: number): Promise<void> {
  return db.$transaction(
    async (tx) => {
      const monitor = await lockMonitor(tx, monitorId);
      // Deleted or resumed since the query. A resumed one keeps its incident.
      if (!monitor || monitor.isActive) return;
      // Both or neither: with an open incident but no state, the next outage
      // could not be saved, because only one incident may be open.
      await tx.$executeRaw`
        UPDATE incidents
        SET closed_at = GREATEST(opened_at, now()), close_reason = 'paused'
        WHERE monitor_id = ${monitorId} AND closed_at IS NULL`;
      // Or an old alert could arrive hours later, if Telegram is down now.
      await cancelMessages(tx, monitorId);
      await tx.monitorState.deleteMany({ where: { monitorId } });
    },
    { maxWait: waitMs, timeout: waitMs },
  );
}
