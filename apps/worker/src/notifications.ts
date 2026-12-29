import { downMessage, upMessage, type Site } from '@vitals/alerts';
import { CANCELLED, type Transaction } from '@vitals/db';
import { targetHost } from '@vitals/probe';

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
  if (!down || isCancelled(down.lastError)) return;
  const { chatId, site } = await readReceiver(tx, monitorId);
  if (chatId === null) return;
  const text = upMessage(site, incident);
  await tx.notification.create({
    data: { incidentId: incident.id, kind: 'up', chatId, text },
  });
}

function isCancelled(lastError: string | null): boolean {
  return Object.values(CANCELLED).some((text) => text === lastError);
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
