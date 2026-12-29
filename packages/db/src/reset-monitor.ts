import type { Transaction } from './monitor-lock.ts';

/** Why a monitor starts again. It is also the reason its incident closes. */
export type ResetReason = 'paused' | 'edited';

/** In last_error, for a message that must not be sent any more. */
export const CANCELLED: Record<ResetReason, string> = {
  paused: 'cancelled: the monitor was paused',
  edited: 'cancelled: the target was changed',
};

/**
 * Closes the open incident of a monitor, cancels its unsent messages and
 * deletes its state, so it starts again from nothing. Call lockMonitor() first,
 * in the same transaction.
 *
 * After an edit, also raise target_version in that transaction. Otherwise a
 * check of the old target that is still running counts for the new one.
 */
export async function resetMonitor(
  tx: Transaction,
  monitorId: number,
  reason: ResetReason,
): Promise<void> {
  // All or nothing: with an open incident but no state, the next outage could
  // not be saved, because only one incident may be open.
  await tx.$executeRaw`
    UPDATE incidents
    SET closed_at = GREATEST(opened_at, now()),
      close_reason = ${reason}::close_reason
    WHERE monitor_id = ${monitorId} AND closed_at IS NULL`;
  // Or an old alert could arrive hours later, if Telegram is down now.
  await tx.notification.updateMany({
    where: { incident: { monitorId }, sentAt: null, failedAt: null },
    data: { failedAt: new Date(), lastError: CANCELLED[reason] },
  });
  await tx.monitorState.deleteMany({ where: { monitorId } });
}
