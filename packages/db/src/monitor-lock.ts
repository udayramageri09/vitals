import type { Db } from './client.ts';

export type Transaction = Parameters<Parameters<Db['$transaction']>[0]>[0];

/** The longest to wait for a free connection, and then for a transaction. */
export const TRANSACTION_WAIT_MS = 4000;

/**
 * Locks a monitor until the transaction ends. Everything that changes a
 * monitor's state or incident must call this first, so that only one worker does
 * it at a time. Saving results doesn't wait for this lock.
 *
 * Returns if the monitor is active, as it is after waiting, or null if it was
 * deleted. Read the state only after this, in a query of its own: a join here
 * would still return the state from before the wait.
 */
export async function lockMonitor(
  tx: Transaction,
  monitorId: number,
): Promise<{ isActive: boolean } | null> {
  const [monitor] = await tx.$queryRaw<{ isActive: boolean }[]>`
    SELECT is_active AS "isActive" FROM monitors
    WHERE id = ${monitorId} FOR NO KEY UPDATE`;
  return monitor ?? null;
}
