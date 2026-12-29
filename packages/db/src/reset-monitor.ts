import type { Transaction } from './monitor-lock.ts';

/** In last_error, for a message that must not be sent any more. */
export const CANCELLED = 'cancelled: the monitor was paused';

/**
 * Closes the open incident of a monitor, cancels its unsent messages and
 * deletes its state, so it starts again from nothing. Call lockMonitor() first,
 * in the same transaction.
 */
export async function resetMonitor(
  tx: Transaction,
  monitorId: number,
): Promise<void> {
  // All or nothing: with an open incident but no state, the next outage could
  // not be saved, because only one incident may be open.
  await tx.$executeRaw`
    UPDATE incidents
    SET closed_at = GREATEST(opened_at, now()), close_reason = 'paused'
    WHERE monitor_id = ${monitorId} AND closed_at IS NULL`;
  // Or an old alert could arrive hours later, if Telegram is down now.
  await tx.notification.updateMany({
    where: { incident: { monitorId }, sentAt: null, failedAt: null },
    data: { failedAt: new Date(), lastError: CANCELLED },
  });
  await tx.monitorState.deleteMany({ where: { monitorId } });
}
