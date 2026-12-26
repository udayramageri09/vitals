import type { Db } from '@vitals/db';
import { isConnectionError } from './db-errors.ts';
import { startLoop, type Log } from './loop.ts';
import { TelegramError, type Telegram } from './telegram.ts';
import { retryFor, withTimeout } from './time-limit.ts';

/**
 * How long a message belongs to the worker that took it. If that worker dies,
 * another one sends the message after this, so it can arrive twice. It must be
 * longer than one request (5 s) and saving the outcome together.
 */
const CLAIM_MS = 60_000;
const SAVE_MS = 30_000;
/** The first try to save. A stopping worker makes no other. */
const FIRST_SAVE_MS = 3000;

const DEFAULT_TIMES = {
  /** How often to look for messages once there are none left. */
  idleMs: 1000,
  /** The wait after a first failure. It doubles each time. */
  firstRetryMs: 5000,
  longestRetryMs: 5 * 60_000,
};

export interface AlertSenderOptions {
  db: Db;
  telegram: Telegram;
  log: Log;
  /** Shorter times, for tests. */
  times?: Partial<typeof DEFAULT_TIMES>;
}

export interface AlertSender {
  /** Lets the message that is being sent finish, and starts no other. */
  stop(): Promise<void>;
}

interface Message {
  id: number;
  chatId: string;
  text: string;
  /** Including this one. */
  attempts: number;
  isTooOld: boolean;
}

/** Sends the stored messages, until none is due. Then it looks every second. */
export function startAlertSender(options: AlertSenderOptions): AlertSender {
  const { db, telegram, log } = options;
  const { idleMs, firstRetryMs, longestRetryMs } = {
    ...DEFAULT_TIMES,
    ...options.times,
  };
  const stopping = new AbortController();
  /** What is logged only once while it lasts. */
  let trouble: string | null = null;

  const loop = startLoop({
    name: 'Alert sender',
    retryMs: firstRetryMs,
    log,
    run: sendAll,
  });
  return {
    async stop() {
      stopping.abort(new Error('The worker is stopping.'));
      await loop.stop();
    },
  };

  /** Returns how long to wait before looking again. */
  async function sendAll(): Promise<number> {
    let limitedInARow = 0;
    while (!stopping.signal.aborted) {
      const message = await claimNext(db);
      if (!message) return idleMs;
      if (message.isTooOld) {
        await giveUp(message, 'not sent within 24 hours');
        continue;
      }

      const error = await send(message);
      if (!error) {
        await save(() => markSent(db, message.id));
        noTrouble();
        limitedInARow = 0;
        continue;
      }
      if (error.problem === 'refused') {
        await giveUp(message, error.message);
        limitedInARow = 0;
        continue;
      }
      if (error.problem === 'limited') {
        const waitMs = error.waitMs ?? firstRetryMs;
        await save(() => putBack(db, message.id, waitMs, error.message));
        // One chat may be at its limit. Two in a row are different chats, so
        // then the whole bot has to wait.
        limitedInARow++;
        if (limitedInARow === 2) return waitMs;
        continue;
      }
      // Telegram is down or doesn't know the token, so the next message would
      // fail as well.
      const waitMs = Math.min(
        firstRetryMs * 2 ** (message.attempts - 1),
        longestRetryMs,
      );
      await save(() => putBack(db, message.id, waitMs, error.message));
      hasTrouble(error.message);
      return firstRetryMs;
    }
    return idleMs;
  }

  /** Null if it was sent. There is no open transaction while this waits. */
  async function send({
    chatId,
    text,
  }: Message): Promise<TelegramError | null> {
    try {
      await telegram.sendMessage(chatId, text);
      return null;
    } catch (error) {
      if (error instanceof TelegramError) return error;
      throw error;
    }
  }

  async function giveUp({ id }: Message, reason: string): Promise<void> {
    await save(() => markFailed(db, id, reason));
    log.error(`Alert ${id} given up: ${reason}`);
  }

  /**
   * Saves what happened to a message. If this fails, the message is sent again
   * later, so it tries hard, but not for longer than the claim lasts.
   */
  async function save(action: () => Promise<unknown>): Promise<void> {
    try {
      await withTimeout(action(), FIRST_SAVE_MS, 'no answer from Postgres');
    } catch {
      await retryFor(action, {
        forMs: SAVE_MS,
        retryIf: isConnectionError,
        signal: stopping.signal,
      });
    }
  }

  function hasTrouble(message: string): void {
    if (trouble === message) return;
    trouble = message;
    log.error(`Alerts can't be sent, trying again: ${message}`);
  }

  function noTrouble(): void {
    if (trouble === null) return;
    trouble = null;
    log.info('Alerts can be sent again.');
  }
}

/**
 * Takes the oldest message that is due, so that no other worker sends it for
 * now. A message waits until the earlier ones of its chat and of its incident
 * are done, so "back up" can't arrive before "down".
 */
async function claimNext(db: Db): Promise<Message | null> {
  const [message] = await db.$queryRaw<Message[]>`
    UPDATE notifications
    SET attempts = attempts + 1,
      next_attempt_at = now() + ${CLAIM_MS} * interval '1 millisecond'
    WHERE id = (
      SELECT id FROM notifications AS n
      WHERE sent_at IS NULL AND failed_at IS NULL AND next_attempt_at <= now()
        AND NOT EXISTS (
          SELECT FROM notifications AS earlier
          WHERE earlier.sent_at IS NULL AND earlier.failed_at IS NULL
            AND earlier.id < n.id
            AND (earlier.chat_id = n.chat_id
              OR earlier.incident_id = n.incident_id))
      ORDER BY id LIMIT 1
      FOR UPDATE SKIP LOCKED)
    RETURNING id, chat_id AS "chatId", text, attempts,
      created_at < now() - interval '24 hours' AS "isTooOld"`;
  return message ?? null;
}

// Each of these changes nothing if the message was cancelled meanwhile.

function markSent(db: Db, id: number): Promise<unknown> {
  return db.$executeRaw`
    UPDATE notifications SET sent_at = now(), last_error = NULL
    WHERE id = ${id} AND sent_at IS NULL AND failed_at IS NULL`;
}

function markFailed(db: Db, id: number, reason: string): Promise<unknown> {
  return db.$executeRaw`
    UPDATE notifications SET failed_at = now(), last_error = ${reason}
    WHERE id = ${id} AND sent_at IS NULL AND failed_at IS NULL`;
}

function putBack(
  db: Db,
  id: number,
  waitMs: number,
  reason: string,
): Promise<unknown> {
  return db.$executeRaw`
    UPDATE notifications
    SET next_attempt_at = now() + ${waitMs} * interval '1 millisecond',
      last_error = ${reason}
    WHERE id = ${id} AND sent_at IS NULL AND failed_at IS NULL`;
}
