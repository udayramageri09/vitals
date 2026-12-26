import { randomBytes } from 'node:crypto';
import type { Db } from '@vitals/db';
import { TelegramError, type Telegram } from './telegram.ts';
import { TimeLimitError, withTimeout } from './time-limit.ts';

/** How long the code in the link can be used. */
const CODE_MS = 5 * 60_000;
/** How long one request waits for a message. Then the next one starts. */
const POLL_MS = 25_000;
/** How long to wait after a request that failed. */
const RETRY_MS = 2000;

/** Its message is meant for the person who runs the script. */
export class LinkError extends Error {}

export interface LinkOptions {
  db: Db;
  telegram: Telegram;
  login: string;
  print: (line: string) => void;
  /** Shorter times, for tests. */
  codeMs?: number;
  retryMs?: number;
}

/**
 * Links the Telegram chat that sends the code in the printed link to a user.
 * Throws a LinkError or a TelegramError if that doesn't work out.
 */
export async function linkTelegram(options: LinkOptions): Promise<void> {
  const { db, telegram, login, print } = options;
  const user = await findUser(db, login);
  const botName = await telegram.getBotName();

  // It is only in this process, so it can't be used again after it ends.
  const code = randomBytes(16).toString('base64url');
  const codeMs = options.codeMs ?? CODE_MS;
  const endsAt = Date.now() + codeMs;
  if (user.telegramChatId !== null) {
    print(
      `${login} already has a linked chat. It is replaced only after the ` +
        'new code arrives.',
    );
  }
  print(`Open this link in Telegram within ${codeMs / 60_000} minutes and`);
  print('press Start. Whoever opens it gets the alerts:');
  print(`https://t.me/${botName}?start=${code}`);

  const chatId = await waitForCode(code, endsAt, options);

  const { count } = await askDb(
    db.user.updateMany({
      where: { id: user.id },
      data: { telegramChatId: chatId },
    }),
  );
  if (count === 0) throw new LinkError(`${login} was deleted meanwhile.`);
  print(`Saved: alerts for ${login} go to this chat.`);

  try {
    await telegram.sendMessage(
      chatId,
      `Linked. You get a message here when a site of ${login} goes down ` +
        'or is back up.',
    );
  } catch (error) {
    if (!(error instanceof TelegramError)) throw error;
    throw new LinkError(
      `The chat is saved, but the test message failed: ${error.message}`,
    );
  }
  print('The bot has sent a "linked" message there.');
}

async function findUser(db: Db, login: string) {
  const [user, another] = await askDb(db.user.findMany({ where: { login } }));
  if (!user) throw new LinkError(`There is no user with the login "${login}".`);
  // A login can be renamed on GitHub and then taken by somebody else.
  if (another) {
    throw new LinkError(`More than one user has the login "${login}".`);
  }
  return user;
}

/** Returns the ID of the private chat that sent the code in time. */
async function waitForCode(
  code: string,
  endsAt: number,
  { telegram, print, retryMs = RETRY_MS }: LinkOptions,
): Promise<string> {
  let fromId = 0;
  let isFailing = false;
  for (;;) {
    const leftMs = endsAt - Date.now();
    if (leftMs <= 0) throw expired();
    try {
      const updates = await withTimeout(
        telegram.getUpdates(fromId, Math.min(POLL_MS, leftMs)),
        leftMs,
        'the code has expired',
      );
      // Such as after the computer was asleep.
      if (Date.now() >= endsAt) throw expired();
      isFailing = false;
      for (const { id, message } of updates) {
        fromId = Math.max(fromId, id + 1);
        if (message?.isPrivate && message.text === `/start ${code}`) {
          return message.chatId;
        }
        if (message && !message.isPrivate && message.text.includes(code)) {
          throw new LinkError(
            'The code was sent in a group, where others can read it, so it ' +
              'no longer works. Only a private chat can be linked. Run this again.',
          );
        }
      }
    } catch (error) {
      if (error instanceof TimeLimitError) throw expired();
      if (!(error instanceof TelegramError)) throw error;
      const { problem, waitMs, message } = error;
      if (problem !== 'unknown' && problem !== 'limited') throw error;
      if (!isFailing) print(`Still waiting, but ${message}`);
      isFailing = true;
      const pauseMs = Math.min(waitMs ?? retryMs, endsAt - Date.now());
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
}

function expired(): LinkError {
  return new LinkError(
    'The code has expired, and no chat was linked. Run this again for a new one.',
  );
}

/** Keeps only the code of an error, because the rest can name the user. */
async function askDb<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch (error) {
    const code =
      error instanceof Error && 'code' in error
        ? ` (${String(error.code)})`
        : '';
    throw new LinkError(`The database can't be used${code}.`);
  }
}
