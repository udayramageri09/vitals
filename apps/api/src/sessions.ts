import { hash, randomBytes } from 'node:crypto';
import type { Db } from '@vitals/db';
import type { Request, RequestHandler, Response } from 'express';
import { COOKIE_OPTIONS, readTokenCookie, TOKEN_BYTES } from './cookies.ts';
import { ApiError } from './errors.ts';

const COOKIE = '__Host-vitals';
/** A session ends after this, however much it is used. */
const SESSION_MS = 14 * 24 * 60 * 60 * 1000;

/** Only what is safe to show to the user themselves. */
export interface SignedInUser {
  id: number;
  login: string;
  monitorLimit: number;
  /** Not the chat ID, which no reply needs. */
  telegramLinked: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      /** Set by requireSession(). */
      user: SignedInUser;
    }
  }
}

/**
 * Signs a user in: saves a new session and gives its token to the browser. This
 * is the only place where the token exists. Expired sessions are deleted.
 */
export async function startSession(
  db: Db,
  response: Response,
  userId: number,
): Promise<void> {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  const now = Date.now();
  await db.session.deleteMany({ where: { expiresAt: { lte: new Date(now) } } });
  await db.session.create({
    data: {
      tokenHash: hashOf(token),
      userId,
      expiresAt: new Date(now + SESSION_MS),
    },
  });
  response.cookie(COOKIE, token, { ...COOKIE_OPTIONS, maxAge: SESSION_MS });
}

/** Lets only signed-in users through, and puts them in response.locals.user. */
export function requireSession(db: Db): RequestHandler {
  return async (request, response, next) => {
    const token = readTokenCookie(request.headers.cookie, COOKIE);
    const session =
      token === null
        ? null
        : await db.session.findFirst({
            where: {
              tokenHash: hashOf(token),
              expiresAt: { gt: new Date() },
            },
            select: {
              user: {
                select: {
                  id: true,
                  login: true,
                  monitorLimit: true,
                  telegramChatId: true,
                },
              },
            },
          });
    if (!session) {
      // The same for every reason, so it says nothing about a token.
      throw new ApiError(401, 'not_signed_in', 'Sign in first.');
    }
    const { telegramChatId, ...user } = session.user;
    response.locals.user = { ...user, telegramLinked: telegramChatId !== null };
    next();
  };
}

/** Deletes the session of this browser, if it has one. */
export async function endSession(db: Db, request: Request): Promise<void> {
  const token = readTokenCookie(request.headers.cookie, COOKIE);
  if (token === null) return;
  await db.session.deleteMany({ where: { tokenHash: hashOf(token) } });
}

/** Also works without a session, so signing out twice is not an error. */
export function signOut(db: Db): RequestHandler {
  return async (request, response) => {
    // First the row: a copy of the cookie must not work any more. If this
    // fails, the user keeps the cookie and sees the error.
    await endSession(db, request);
    response.clearCookie(COOKIE, COOKIE_OPTIONS);
    response.status(204).end();
  };
}

/**
 * A fast hash is enough here. Slow ones protect passwords, which people choose
 * and others can guess.
 */
function hashOf(token: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(hash('sha256', token, 'buffer'));
}
