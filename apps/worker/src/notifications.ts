import { downMessage, upMessage, type Site } from '@vitals/alerts';
import { targetHost } from '@vitals/probe';
import type { Transaction } from './monitor-lock.ts';

/** In last_error, for a message that must not be sent any more. */
export const CANCELLED = 'cancelled: the monitor was paused';

export interface OpenedIncident {
  id: number;
  openedAt: Date;
  cause: string;
  flapping: boolean;
}

/** Stores the "down" message, if the user has a linked chat. */
export async function saveDown(
  tx: Transaction,
  monitorId: number,
  incident: OpenedIncident,
): Promise<void> {
  const { chatId, site } = await readReceiver(tx, monitorId);
  if (chatId === null) return;
  const text = downMessage(site, incident);
  await tx.notification.create({
    data: { incidentId: incident.id, kind: 'down', chatId, text },
  });
}

/**
 * Stores the "back up" message, but only if there is a "down" message that was
 * not cancelled. The sender keeps the two in order.
 */
export async function saveUp(
  tx: Transaction,
  monitorId: number,
  incident: { id: number; openedAt: Date; closedAt: Date },
): Promise<void> {
  const down = await tx.notification.findUnique({
    where: { incidentId_kind: { incidentId: incident.id, kind: 'down' } },
  });
  if (!down || down.lastError === CANCELLED) return;
  const { chatId, site } = await readReceiver(tx, monitorId);
  if (chatId === null) return;
  const text = upMessage(site, incident);
  await tx.notification.create({
    data: { incidentId: incident.id, kind: 'up', chatId, text },
  });
}

/** Cancels every message of a monitor that is not sent and not given up. */
export async function cancelMessages(
  tx: Transaction,
  monitorId: number,
): Promise<void> {
  await tx.notification.updateMany({
    where: { incident: { monitorId }, sentAt: null, failedAt: null },
    data: { failedAt: new Date(), lastError: CANCELLED },
  });
}

async function readReceiver(
  tx: Transaction,
  monitorId: number,
): Promise<{ chatId: string | null; site: Site }> {
  const { name, type, target, user } = await tx.monitor.findUniqueOrThrow({
    where: { id: monitorId },
    select: {
      name: true,
      type: true,
      target: true,
      user: { select: { telegramChatId: true } },
    },
  });
  const site = { name, host: targetHost(type, target) };
  return { chatId: user.telegramChatId, site };
}
