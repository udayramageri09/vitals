import { lockMonitor, resetMonitor, type Db } from '@vitals/db';

/** Changes the target of a monitor in one transaction, as the API will do. */
export async function editTarget(
  db: Db,
  id: number,
  target: string,
): Promise<void> {
  await db.$transaction(async (tx) => {
    await lockMonitor(tx, id);
    await resetMonitor(tx, id, 'edited');
    await tx.monitor.update({
      where: { id },
      data: { target, targetVersion: { increment: 1 } },
    });
  });
}
