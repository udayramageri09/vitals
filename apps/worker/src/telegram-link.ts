import { randomBytes } from 'node:crypto';
import { databaseProblem, type Db } from '@vitals/db';
import { TelegramError, type Telegram } from './telegram.ts';
import { TimeLimitError, withTimeout } from './time-limit.ts';

/** How long it tries to link a chat. After it, the code is worth nothing. */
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
  // It is only in this process, so it can't be used again after it ends.
  const code = randomBytes(16).toString('base64url');
  const endsAt = Date.now() + (options.codeMs ?? CODE_MS);
  const ask = createAsk(endsAt, options);
  const botName = await ask(() => telegram.getBotName());

  if (user.telegramChatId !== null) {
    print(
      `${login} already has a linked chat. It is replaced only after the ` +
        'new code arrives.',
    );
  }
  // Not "within 5 minutes", because some of them may be over by now.
  const time = new Date(endsAt).toLocaleTimeString('en-GB');
  print(`Open this link in Telegram before ${time} and press Start.`);
  print('Whoever opens it gets the alerts:');
  print(`https://t.me/${botName}?start=${code}`);

  const chatId = await waitForCode(code, telegram, ask);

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
  // GitHub ignores upper and lower case in logins.
  const users = await askDb(
    db.$queryRaw<
      { id: number; githubId: bigint; telegramChatId: string | null }[]
    >`
      SELECT id, github_id AS "githubId", telegram_chat_id AS "telegramChatId"
      FROM users
      WHERE lower(login) = lower(${login}) ORDER BY id`,
  );
  const [user, another] = users;
  if (!user) throw new LinkError(`There is no user with the login "${login}".`);
  // A login can be renamed on GitHub and then taken by somebody else.
  if (another) {
    const ids = users.map(({ githubId }) => githubId).join(' and ');
    throw new LinkError(
      `More than one user has the login "${login}": the GitHub IDs ${ids}. ` +
        'It is unclear who is meant, so nothing was changed. Each of them ' +
        'gets their current login once they sign in to Vitals.',
    );
  }
  return user;
}

/** Returns the ID of the private chat that sent the code in time. */
async function waitForCode(
  code: string,
  telegram: Telegram,
  ask: Ask,
): Promise<string> {
  let fromId = 0;
  for (;;) {
    const updates = await ask((leftMs) =>
      telegram.getUpdates(fromId, Math.min(POLL_MS, leftMs)),
    );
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
  }
}

type Ask = <T>(request: (leftMs: number) => Promise<T>) => Promise<T>;

/**
 * Returns a function that repeats a request until Telegram gives a clear
 * answer, but not after `endsAt`. A bad token or a 409 is a clear answer.
 */
function createAsk(
  endsAt: number,
  { print, retryMs = RETRY_MS }: LinkOptions,
): Ask {
  let isSaid = false;
  return async (request) => {
    for (;;) {
      const leftMs = endsAt - Date.now();
      if (leftMs <= 0) throw expired();
      try {
        const answer = await withTimeout(request(leftMs), leftMs, 'too late');
        // Such as after the computer was asleep.
        if (Date.now() >= endsAt) throw expired();
        return answer;
      } catch (error) {
        if (error instanceof TimeLimitError) throw expired();
        if (!(error instanceof TelegramError)) throw error;
        const { problem, waitMs, message } = error;
        if (problem !== 'unknown' && problem !== 'limited') throw error;
        if (!isSaid) {
          print(`Telegram is slow to reach, still trying: ${message}`);
        }
        isSaid = true;
        const pauseMs = Math.min(waitMs ?? retryMs, endsAt - Date.now());
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }
    }
  };
}

function expired(): LinkError {
  return new LinkError(
    'The 5 minutes are over, and no chat was linked. Run this again for a new code.',
  );
}

async function askDb<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch (error) {
    throw new LinkError(databaseProblem(error));
  }
}
