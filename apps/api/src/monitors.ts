import {
  isMonitorLimitError,
  resetMonitor,
  TRANSACTION_WAIT_MS,
  type Db,
  type Transaction,
} from '@vitals/db';
import { normalizeTarget, type TargetType } from '@vitals/probe';
import type { Request, RequestHandler, Response } from 'express';
import { ApiError, nothingHere } from './errors.ts';
import {
  checkTimes,
  readMonitorEdit,
  readNewMonitor,
  readTarget,
  type MonitorEdit,
} from './monitor-input.ts';

/** The largest ID that Postgres can hold. */
const MAX_ID = 2 ** 31 - 1;

/** Listed one by one, so a new column is never shown by mistake. */
const FIELDS = {
  id: true,
  name: true,
  type: true,
  target: true,
  intervalSeconds: true,
  timeoutMs: true,
  isActive: true,
  createdAt: true,
  state: { select: { status: true, wasUp: true } },
} as const;

type SavedMonitor = NonNullable<Awaited<ReturnType<typeof findMonitor>>>;

/** A monitor together with its owner. Every query must use both. */
export interface OwnMonitor {
  id: number;
  userId: number;
}

type ById = RequestHandler<{ id: string }>;

/** The routes for the monitors of the signed-in user. */
export function createMonitors(db: Db) {
  const list: RequestHandler = async (_request, response) => {
    // Without pages, because a user can't have more than their limit.
    const monitors = await db.monitor.findMany({
      where: { userId: response.locals.user.id },
      select: FIELDS,
      orderBy: { id: 'asc' },
    });
    response.json({ monitors: monitors.map(toReply) });
  };

  const add: RequestHandler = async (request, response) => {
    const { id: userId, monitorLimit } = response.locals.user;
    const input = readNewMonitor(request.body);
    try {
      const monitor = await db.monitor.create({
        data: { ...input, userId },
        select: FIELDS,
      });
      response.status(201).json({ monitor: toReply(monitor) });
    } catch (error) {
      // Postgres counts, so two requests at once can't both take the last one.
      if (!isMonitorLimitError(error)) throw error;
      throw new ApiError(
        409,
        'monitor_limit',
        `You can have ${monitorLimit} monitors, and paused ones count.`,
      );
    }
  };

  const get: ById = async (request, response) => {
    const monitor = await findMonitor(db, ownMonitor(request, response));
    if (!monitor) throw nothingHere();
    response.json({ monitor: toReply(monitor) });
  };

  const edit: ById = async (request, response) => {
    const own = ownMonitor(request, response);
    const input = readMonitorEdit(request.body);
    const monitor = await db.$transaction((tx) => editMonitor(tx, own, input), {
      maxWait: TRANSACTION_WAIT_MS,
      timeout: TRANSACTION_WAIT_MS,
    });
    response.json({ monitor: toReply(monitor) });
  };

  /** Postgres deletes its results, incidents and messages with it. */
  const remove: ById = async (request, response) => {
    const own = ownMonitor(request, response);
    const { count } = await db.monitor.deleteMany({ where: own });
    if (count === 0) throw nothingHere();
    response.status(204).end();
  };

  return { list, add, get, edit, remove };
}

/**
 * The monitor that a request is about. Throws the same 404 for an ID that can't
 * exist as for one that doesn't, or that is someone else's.
 */
export function ownMonitor(
  request: Request<{ id: string }>,
  response: Response,
): OwnMonitor {
  const { id } = request.params;
  if (!/^[1-9]\d{0,9}$/.test(id) || Number(id) > MAX_ID) throw nothingHere();
  return { id: Number(id), userId: response.locals.user.id };
}

function findMonitor(db: Db, own: OwnMonitor) {
  return db.monitor.findFirst({ where: own, select: FIELDS });
}

/**
 * Saves an edit. A new target is another site, so the monitor starts again from
 * nothing. Its incident ends, and checks of the old target no longer count. Any
 * other edit keeps all of that. For a pause, a worker ends the incident within
 * about 10 s.
 */
async function editMonitor(
  tx: Transaction,
  own: OwnMonitor,
  { target: typed, ...changes }: MonitorEdit,
) {
  const saved = await lockOwnMonitor(tx, own);
  if (!saved) throw nothingHere();
  checkTimes({ ...saved, ...changes });

  const target = typed === undefined ? null : readTarget(saved.type, typed);
  // The same site may have been saved in another way, by hand.
  const isNew =
    target !== null && target !== normalizeTarget(saved.type, saved.target);
  if (isNew) await resetMonitor(tx, own.id, 'edited');
  return tx.monitor.update({
    where: own,
    data: isNew
      ? { ...changes, target, targetVersion: { increment: 1 } }
      : changes,
    select: FIELDS,
  });
}

interface LockedMonitor {
  type: TargetType;
  target: string;
  intervalSeconds: number;
  timeoutMs: number;
}

/**
 * Takes the same lock as lockMonitor(), but never on the monitor of someone
 * else. Returns the values from after the wait, or null without such a monitor.
 */
async function lockOwnMonitor(
  tx: Transaction,
  { id, userId }: OwnMonitor,
): Promise<LockedMonitor | null> {
  const [monitor] = await tx.$queryRaw<LockedMonitor[]>`
    SELECT type, target, interval_seconds AS "intervalSeconds",
      timeout_ms AS "timeoutMs"
    FROM monitors
    WHERE id = ${id} AND user_id = ${userId} FOR NO KEY UPDATE`;
  return monitor ?? null;
}

function toReply({ state, ...monitor }: SavedMonitor) {
  return { ...monitor, status: statusOf(monitor.isActive, state) };
}

/** Null if nobody knows: paused, not checked yet, or never possible to check. */
function statusOf(isActive: boolean, state: SavedMonitor['state']) {
  if (!isActive || !state) return null;
  // The engine starts at "up", also if every check so far was blocked.
  if (state.status === 'up' && !state.wasUp) return null;
  return state.status;
}
