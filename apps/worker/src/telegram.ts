/** The longest one request may take, with reading the whole reply. */
const LIMIT_MS = 5000;
/** How long to wait after a 429 that doesn't say it in a way we understand. */
const DEFAULT_WAIT_SECONDS = 30;
const MAX_WAIT_SECONDS = 24 * 60 * 60;

export interface TelegramSettings {
  token: string;
  /** Without a slash at the end. */
  apiUrl: string;
}

export type TelegramProblem =
  /** Telegram will never accept this message for this chat. */
  | 'refused'
  /** The bot token is wrong or was revoked, so nothing can be sent. */
  | 'bad_token'
  /** Too many messages. Wait for `waitMs`. */
  | 'limited'
  /** Something else already reads the messages sent to this bot. */
  | 'conflict'
  /**
   * No clear answer, so try again. The message may have arrived, and then it
   * arrives twice.
   */
  | 'unknown';

/**
 * The only kind of error the client throws. The token is part of every URL, so
 * this never holds an original error, a URL or any text sent by the server.
 */
export class TelegramError extends Error {
  readonly problem: TelegramProblem;
  /** Only for "limited". */
  readonly waitMs: number | null;

  constructor(problem: TelegramProblem, message: string, waitMs?: number) {
    super(message);
    this.name = 'TelegramError';
    this.problem = problem;
    this.waitMs = waitMs ?? null;
  }
}

/** A message that somebody sent to the bot. */
export interface Update {
  id: number;
  /** Null if it has no text, or is something else than a message. */
  message: { chatId: string; isPrivate: boolean; text: string } | null;
}

export interface Telegram {
  /** Resolves once Telegram has accepted it. Else throws a TelegramError. */
  sendMessage(chatId: string, text: string): Promise<void>;
  /** The name of the bot, as in t.me/<name>. */
  getBotName(): Promise<string>;
  /**
   * The messages sent to the bot, from this update ID on. If there are none, it
   * waits for one, but not longer than `waitMs`. Telegram then forgets every
   * update before `fromId`.
   */
  getUpdates(fromId: number, waitMs: number): Promise<Update[]>;
}

export function createTelegram(
  { token, apiUrl }: TelegramSettings,
  { limitMs = LIMIT_MS } = {},
): Telegram {
  return {
    async sendMessage(chatId, text) {
      await call('sendMessage', {
        chat_id: chatId,
        // There is no parse_mode, so Telegram shows the text as it is.
        text,
        link_preview_options: { is_disabled: true },
      });
    },

    async getBotName() {
      const bot = await call('getMe', {});
      const name = isObject(bot) ? bot.username : undefined;
      if (typeof name !== 'string' || !/^\w{1,64}$/.test(name)) {
        throw brokenReply();
      }
      return name;
    },

    async getUpdates(fromId, waitMs) {
      const updates = await call(
        'getUpdates',
        {
          offset: fromId,
          timeout: Math.max(1, Math.floor(waitMs / 1000)),
          allowed_updates: ['message'],
        },
        waitMs + limitMs,
      );
      if (!Array.isArray(updates)) throw brokenReply();
      return updates.map(readUpdate);
    },
  };

  /** Returns the "result" of the reply. */
  async function call(
    method: string,
    parameters: object,
    limit = limitMs,
  ): Promise<unknown> {
    // One signal for the headers and the body.
    const signal = AbortSignal.timeout(limit);
    let response: Response;
    try {
      response = await fetch(`${apiUrl}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(parameters),
        // Following one would send the token to another address.
        redirect: 'manual',
        signal,
      });
    } catch (error) {
      throw new TelegramError('unknown', describeFailure(error, limit));
    }

    const { status } = response;
    if (status === 200) {
      const body = await readJson(response);
      if (isObject(body) && body.ok === true) return body.result;
      throw brokenReply();
    }
    if (status === 429) {
      const seconds = waitSeconds(await readJson(response));
      throw new TelegramError(
        'limited',
        `Telegram asks to wait ${seconds} s (HTTP 429)`,
        seconds * 1000,
      );
    }
    // The status says enough, so don't wait for the rest.
    response.body?.cancel().catch(() => {});
    if (status === 400 || status === 403) {
      throw new TelegramError(
        'refused',
        status === 403
          ? 'the bot may not write to this chat (HTTP 403)'
          : 'Telegram refused the chat ID or the text (HTTP 400)',
      );
    }
    if (status === 401 || status === 404) {
      throw new TelegramError(
        'bad_token',
        `Telegram does not know this bot token (HTTP ${status})`,
      );
    }
    if (status === 409) {
      throw new TelegramError(
        'conflict',
        'something else reads the messages of this bot: a webhook, or a ' +
          'second copy of this program (HTTP 409)',
      );
    }
    throw new TelegramError('unknown', `Telegram answered HTTP ${status}`);
  }
}

function brokenReply(): TelegramError {
  return new TelegramError(
    'unknown',
    'Telegram answered HTTP 200, but the reply was broken or incomplete',
  );
}

function readUpdate(update: unknown): Update {
  // Without the ID, the same update would come again and again.
  if (!isObject(update) || !Number.isSafeInteger(update.update_id)) {
    throw brokenReply();
  }
  const id = update.update_id as number;
  const { message } = update;
  if (!isObject(message) || !isObject(message.chat)) {
    return { id, message: null };
  }
  const { text, chat } = message;
  if (typeof text !== 'string' || !Number.isSafeInteger(chat.id)) {
    return { id, message: null };
  }
  const isPrivate = chat.type === 'private';
  return { id, message: { chatId: String(chat.id), isPrivate, text } };
}

/** Undefined if the body is not JSON, or did not arrive in time. */
async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function waitSeconds(body: unknown): number {
  const parameters = isObject(body) ? body.parameters : undefined;
  const seconds = isObject(parameters) ? parameters.retry_after : undefined;
  const isValid =
    typeof seconds === 'number' &&
    Number.isInteger(seconds) &&
    seconds > 0 &&
    seconds <= MAX_WAIT_SECONDS;
  return isValid ? seconds : DEFAULT_WAIT_SECONDS;
}

/** Takes nothing from the error but a code such as ECONNREFUSED. */
function describeFailure(error: unknown, limitMs: number): string {
  if (isObject(error) && error.name === 'TimeoutError') {
    return `no answer from Telegram in ${limitMs / 1000} s`;
  }
  const cause = isObject(error) ? error.cause : undefined;
  const code = isObject(cause) ? cause.code : undefined;
  const isPlainCode = typeof code === 'string' && /^[A-Z_]{1,50}$/.test(code);
  return `could not reach Telegram${isPlainCode ? ` (${code})` : ''}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
