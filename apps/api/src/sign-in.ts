import { hash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db } from '@vitals/db';
import type { RequestHandler, Response } from 'express';
import type { Redis } from 'ioredis';
import { COOKIE_OPTIONS, readTokenCookie, TOKEN_BYTES } from './cookies.ts';
import { ApiError, unavailable } from './errors.ts';
import { GitHubError, type GitHub, type GitHubUser } from './github.ts';
import type { Log } from './log.ts';
import { endSession, startSession } from './sessions.ts';

/** Must be the path of the callback URL in the GitHub app. */
export const CALLBACK_PATH = '/auth/github/callback';
/** Always this page, and never an address from the request. M9 changes it. */
const AFTER_SIGN_IN = '/api/me';

/** Ties a sign-in to the browser that started it. */
const COOKIE = '__Host-vitals-sign-in';
const KEY_PREFIX = 'vitals:sign-in:';
/** As long as a code from GitHub works. */
const SIGN_IN_SECONDS = 10 * 60;

export interface SignInOptions {
  db: Db;
  redis: Pick<Redis, 'set' | 'getdel'>;
  log: Log;
  /** Null without a client ID and secret. Then nobody can sign in. */
  github: GitHub | null;
  /** Closed: only for people who already have a row in "users". */
  signUps: 'open' | 'closed';
}

/** The two steps of a sign-in: to GitHub, and back. */
export function createSignIn({
  db,
  redis,
  log,
  github,
  signUps,
}: SignInOptions) {
  /** Sends the user to GitHub. */
  const start: RequestHandler = async (_request, response) => {
    const client = requireGitHub();
    const state = randomBytes(TOKEN_BYTES).toString('base64url');
    const verifier = randomBytes(TOKEN_BYTES).toString('base64url');
    await orUnavailable(
      redis.set(keyOf(state), verifier, 'EX', SIGN_IN_SECONDS),
    );
    response.cookie(COOKIE, state, {
      ...COOKIE_OPTIONS,
      maxAge: SIGN_IN_SECONDS * 1000,
    });
    response.redirect(client.signInUrl(state, verifier));
  };

  /** GitHub sends the user back to this one, with a code or an error. */
  const callback: RequestHandler = async (request, response) => {
    const client = requireGitHub();
    const { state, code, error } = request.query;

    // Somebody else could send the user a link with the state and code of their
    // own sign-in. The user would then use that person's account. The cookie
    // shows that this browser started it. If not, nothing is changed.
    const ownState = readTokenCookie(request.headers.cookie, COOKIE);
    if (ownState === null || !isSame(state, ownState)) throw startAgain();
    // Deleted in the same step, so a state works once.
    const verifier = await orUnavailable(redis.getdel(keyOf(ownState)));
    response.clearCookie(COOKIE, COOKIE_OPTIONS);
    if (verifier === null) throw startAgain();

    if (error !== undefined) throw refusal(error, response);
    if (typeof code !== 'string' || !/^[\x21-\x7e]{1,500}$/.test(code)) {
      throw startAgain();
    }
    let gitHubUser: GitHubUser;
    try {
      gitHubUser = await client.readUser(code, verifier);
    } catch (problem) {
      throw problem instanceof GitHubError
        ? toApiError(problem, response)
        : problem;
    }

    const userId = await saveUser(gitHubUser);
    // Its cookie is replaced, so nobody could sign it out any more.
    await endSession(db, request);
    await startSession(db, response, userId);
    response.redirect(AFTER_SIGN_IN);
  };

  return { start, callback };

  function requireGitHub(): GitHub {
    if (github) return github;
    throw new ApiError(503, 'sign_in_off', 'Signing in is not set up yet.');
  }

  /**
   * Finds the user by their GitHub ID and saves their current login. So it
   * doesn't matter if another row has the same login: that is somebody who had
   * it before.
   */
  async function saveUser({ id, login }: GitHubUser): Promise<number> {
    const where = { githubId: id };
    const select = { id: true };
    if (signUps === 'open') {
      const create = { githubId: id, login };
      const args = { where, create, update: { login }, select };
      return (await db.user.upsert(args)).id;
    }
    const data = { login };
    const [user] = await db.user.updateManyAndReturn({ where, data, select });
    if (!user) {
      throw new ApiError(
        403,
        'sign_ups_closed',
        'Vitals is not open for new users yet.',
      );
    }
    return user.id;
  }

  /** Why GitHub sent the user back without a code. */
  function refusal(error: unknown, response: Response): ApiError {
    if (error === 'access_denied') {
      return new ApiError(
        400,
        'sign_in_cancelled',
        'You cancelled the sign-in at GitHub.',
      );
    }
    // Anyone can write this value, so only known ones are logged.
    const known = ['redirect_uri_mismatch', 'application_suspended'];
    const reason = known.find((name) => name === error) ?? 'unknown error';
    return toApiError(
      new GitHubError('broken', `it refused the sign-in (${reason})`),
      response,
    );
  }

  function toApiError(
    { problem, message }: GitHubError,
    response: Response,
  ): ApiError {
    switch (problem) {
      case 'code':
        return startAgain();
      case 'email':
        return new ApiError(
          403,
          'email_not_verified',
          'Verify your email address at GitHub first.',
        );
      case 'broken':
        log.error(`GitHub in request ${response.locals.requestId}: ${message}`);
        return new ApiError(
          502,
          'github_failed',
          'Signing in with GitHub does not work right now. Try again soon.',
        );
    }
  }
}

/** The same for every reason, so it says nothing about a state or a code. */
const startAgain = () =>
  new ApiError(
    400,
    'sign_in_failed',
    'This sign-in is over or was started elsewhere. Start again.',
  );

/** Only a hash, so what is in Redis can't be used to finish a sign-in. */
const keyOf = (state: string) => KEY_PREFIX + hash('sha256', state, 'hex');

function isSame(value: unknown, expected: string): boolean {
  if (typeof value !== 'string') return false;
  const [a, b] = [Buffer.from(value), Buffer.from(expected)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A sign-in can't go on without Redis, unlike everything else. */
async function orUnavailable<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch {
    throw unavailable();
  }
}
