import {
  INITIAL_STATE,
  step,
  type AlertEvent,
  type AlertState,
} from '@vitals/alerts';
import {
  lockMonitor,
  TRANSACTION_WAIT_MS,
  type Db,
  type Transaction,
} from '@vitals/db';
import type { Run } from './due-set.ts';
import { saveDown, saveUp } from './notifications.ts';

/**
 * Most results applied at once. Normally there is one. More are left only if
 * earlier jobs were lost, and the next check applies what is still missing.
 */
const MAX_RESULTS = 1000;

export interface ApplyOptions {
  /** False without a bot token. Then no messages are stored. */
  alertsOn: boolean;
  waitMs?: number;
}

/**
 * Updates a monitor's state from every saved result that is newer than the last
 * one applied, opens or closes its incident, and stores the message about it. All
 * of it is saved, or nothing.
 * Safe to repeat: a result that was applied before changes nothing. Results of an
 * earlier target are kept, but never applied.
 *
 * Returns the state it is in now, or null if the monitor is paused or deleted.
 * Then nothing has changed.
 */
export function applyResults(
  db: Db,
  { monitorId, scheduledAt }: Run,
  { alertsOn, waitMs = TRANSACTION_WAIT_MS }: ApplyOptions,
): Promise<AlertState | null> {
  return db.$transaction(
    async (tx) => {
      // Another worker with a result of this monitor waits here.
      const monitor = await lockMonitor(tx, monitorId);
      if (!monitor?.isActive) return null;

      const saved = await tx.monitorState.findUnique({
        where: { monitorId },
        omit: { monitorId: true },
      });
      const results = await tx.checkResult.findMany({
        where: {
          monitorId,
          // The target may have changed while a worker checked the old one.
          targetVersion: monitor.targetVersion,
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
        if (next.event) {
          await saveEvent(tx, monitorId, next.event, alertsOn);
        }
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
  alertsOn: boolean,
): Promise<void> {
  if (event.type === 'opened') {
    const { openedAt, cause, flapping } = event;
    const { id } = await tx.incident.create({
      data: { monitorId, openedAt, cause },
    });
    if (alertsOn) {
      await saveDown(tx, monitorId, { id, openedAt, cause, flapping });
    }
    return;
  }
  // A check that started late can have an earlier start than the one before
  // it, and an incident can't end before it began.
  const [incident] = await tx.$queryRaw<
    { id: number; openedAt: Date; closedAt: Date }[]
  >`
    UPDATE incidents
    SET closed_at = GREATEST(opened_at, ${event.closedAt}),
      close_reason = 'recovered'
    WHERE monitor_id = ${monitorId} AND closed_at IS NULL
    RETURNING id, opened_at AS "openedAt", closed_at AS "closedAt"`;
  if (alertsOn && incident) await saveUp(tx, monitorId, incident);
}
