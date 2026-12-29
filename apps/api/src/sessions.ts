import { hash, randomBytes } from 'node:crypto';
import type { Db } from '@vitals/db';
import type { CookieOptions, RequestHandler, Response } from 'express';
import { ApiError } from './errors.ts';

/**
 * Browsers accept a name with __Host- only with Secure and Path=/ and without a
 * Domain. So another subdomain can't set this cookie.
 */
const COOKIE = '__Host-vitals';
const COOKIE_OPTIONS: CookieOptions = {
  // Scripts can't read it.
  httpOnly: true,
  // Only over HTTPS. Browsers also accept it from http://localhost.
  secure: true,
  // Not sent with a POST from another site. origin.ts checks that as well.
  sameSite: 'lax',
  path: '/',
};
/** A session ends after this, however much it is used. */
const SESSION_MS = 14 * 24 * 60 * 60 * 1000;
/** 256 random bits, so nobody can guess one. */
const TOKEN_BYTES = 32;
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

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
    const token = readToken(request.headers.cookie);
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

/** Also works without a session, so signing out twice is not an error. */
export function signOut(db: Db): RequestHandler {
  return async (request, response) => {
    const token = readToken(request.headers.cookie);
    // First the row: a copy of the cookie must not work any more. If this
    // fails, the user keeps the cookie and sees the error.
    if (token !== null) {
      await db.session.deleteMany({ where: { tokenHash: hashOf(token) } });
    }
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

/** Null if there is no token, or if it can't be one of ours. */
function readToken(header: string | undefined): string | null {
  for (const pair of header?.split(';') ?? []) {
    const [name, value = ''] = pair.trim().split('=', 2);
    if (name === COOKIE) return TOKEN_FORMAT.test(value) ? value : null;
  }
  return null;
}
