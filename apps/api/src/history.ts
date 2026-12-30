import type { Db } from '@vitals/db';
import type { RequestHandler } from 'express';
import { nothingHere } from './errors.ts';
import { CURSOR, readPage, type Page } from './history-input.ts';
import { invalidInput } from './input.ts';
import { ownMonitor } from './monitors.ts';

/** Results are kept for 30 full days, and today. */
const RESULT_DAYS = { defaultDays: 1, maxDays: 31 };
/** Incidents are kept for as long as their monitor. */
const INCIDENT_DAYS = { defaultDays: 30, maxDays: 366 };

/** Listed one by one, so a new column is never shown by mistake. */
const RESULT_FIELDS = {
  scheduledAt: true,
  startedAt: true,
  ok: true,
  failureReason: true,
  totalMs: true,
  dnsMs: true,
  tcpMs: true,
  tlsMs: true,
  ttfbMs: true,
  statusCode: true,
  certExpiresAt: true,
  isRecheck: true,
} as const;

/** Its messages are left out, because they hold a chat ID. */
const INCIDENT_FIELDS = {
  id: true,
  openedAt: true,
  closedAt: true,
  cause: true,
  closeReason: true,
} as const;

type ById = RequestHandler<{ id: string }>;

/**
 * What happened to a monitor, newest first. The next page starts after the last
 * row of this one. So rows that are added meanwhile can't move the others, as
 * they would if pages were counted.
 */
export function createHistory(db: Db) {
  const results: ById = async (request, response) => {
    const { id: monitorId, userId } = ownMonitor(request, response);
    const monitor = await db.monitor.findFirst({
      where: { id: monitorId, userId },
      select: { targetVersion: true },
    });
    if (!monitor) throw nothingHere();
    const page = readPage(request.query, RESULT_DAYS);

    const rows = await db.checkResult.findMany({
      where: {
        monitorId,
        monitor: { userId },
        // Results from before the target was edited are of another site.
        targetVersion: monitor.targetVersion,
        // Both limits, so Postgres opens only the partitions of these days. A
        // monitor has one result for each time, so the time alone is enough.
        scheduledAt: { gte: page.from, lt: readTimeCursor(page) ?? page.to },
      },
      select: RESULT_FIELDS,
      orderBy: { scheduledAt: 'desc' },
      take: page.limit + 1,
    });
    const { shown, last } = cut(rows, page);
    response.json({
      from: page.from,
      to: page.to,
      results: shown,
      nextCursor: last && String(last.scheduledAt.getTime()),
    });
  };

  const incidents: ById = async (request, response) => {
    const { id: monitorId, userId } = ownMonitor(request, response);
    const monitor = await db.monitor.findFirst({
      where: { id: monitorId, userId },
      select: { id: true },
    });
    if (!monitor) throw nothingHere();
    const page = readPage(request.query, INCIDENT_DAYS);
    const after = readIncidentCursor(page);

    const rows = await db.incident.findMany({
      where: {
        monitorId,
        monitor: { userId },
        openedAt: { lt: page.to },
        AND: [
          // Also one that began earlier and was still open in this range.
          { OR: [{ closedAt: null }, { closedAt: { gte: page.from } }] },
          // Two incidents can begin at the same time, so the ID decides.
          after
            ? {
                OR: [
                  { openedAt: { lt: after.openedAt } },
                  { openedAt: after.openedAt, id: { lt: after.id } },
                ],
              }
            : {},
        ],
      },
      select: INCIDENT_FIELDS,
      orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
      take: page.limit + 1,
    });
    const { shown, last } = cut(rows, page);
    response.json({
      from: page.from,
      to: page.to,
      incidents: shown,
      nextCursor: last && `${last.openedAt.getTime()}_${last.id}`,
    });
  };

  return { results, incidents };
}

/** One row more than the limit was read, only to know if there is more. */
function cut<T>(rows: T[], { limit }: Page): { shown: T[]; last: T | null } {
  const shown = rows.slice(0, limit);
  return { shown, last: rows.length > limit ? shown.at(-1)! : null };
}

function readTimeCursor(page: Page): Date | null {
  if (page.cursor === undefined) return null;
  const time = /^\d{12,14}$/.test(page.cursor) ? Number(page.cursor) : NaN;
  // Also refuses NaN. A time before the range is fine: the default range moves
  // on between two pages, and then there is simply nothing left.
  if (!(time < page.to.getTime())) {
    throw invalidInput({ cursor: CURSOR });
  }
  return new Date(time);
}

function readIncidentCursor(page: Page): { openedAt: Date; id: number } | null {
  if (page.cursor === undefined) return null;
  const [, time, id] = /^(\d{12,14})_(\d{1,10})$/.exec(page.cursor) ?? [];
  // It can be before the range, if the incident was still open then.
  if (Number(id) > 2 ** 31 - 1 || !(Number(time) < page.to.getTime())) {
    throw invalidInput({ cursor: CURSOR });
  }
  return { openedAt: new Date(Number(time)), id: Number(id) };
}
