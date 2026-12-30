import { hash } from 'node:crypto';

/** The longest one request to GitHub may take, with reading the reply. */
const LIMIT_MS = 5000;
const WEB_URL = 'https://github.com';
const API_URL = 'https://api.github.com';
const API_HEADERS = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2026-03-10',
  // GitHub refuses requests without one.
  'user-agent': 'Vitals uptime monitor',
};

export interface GitHubSettings {
  clientId: string;
  clientSecret: string;
}

/** Other addresses and a shorter time, for tests with a fake GitHub. */
export interface GitHubOptions {
  webUrl?: string;
  apiUrl?: string;
  limitMs?: number;
}

export interface GitHubUser {
  /** Stays the same for good. A login can be renamed. */
  id: bigint;
  login: string;
}

export interface PublicUser extends GitHubUser {
  createdAt: Date;
}

/**
 * The only kind of error that this file throws. It never holds an original
 * error or any text from GitHub, because those could contain a secret.
 */
export class GitHubError extends Error {
  /**
   * "code": this sign-in can't work any more, but a new one can.
   * "email": the user must first verify their email address at GitHub.
   * "broken": GitHub or our settings have a problem.
   */
  readonly problem: 'code' | 'email' | 'broken';

  constructor(problem: GitHubError['problem'], message: string) {
    super(message);
    this.name = 'GitHubError';
    this.problem = problem;
  }
}

export interface GitHub {
  /** The page where the user agrees. It asks for no permissions (no scope). */
  signInUrl(state: string, verifier: string): string;
  /** Who agreed. The code works once. */
  readUser(code: string, verifier: string): Promise<GitHubUser>;
}

export function createGitHub(
  { clientId, clientSecret }: GitHubSettings,
  /** Must be the callback URL of the GitHub app. */
  callbackUrl: string,
  {
    webUrl = WEB_URL,
    apiUrl = API_URL,
    limitMs = LIMIT_MS,
  }: GitHubOptions = {},
): GitHub {
  return {
    signInUrl(state, verifier) {
      const url = new URL('/login/oauth/authorize', webUrl);
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: callbackUrl,
        state,
        // PKCE: a stolen code is worth nothing without the verifier, and this
        // URL has only its hash.
        code_challenge: hash('sha256', verifier, 'base64url'),
        code_challenge_method: 'S256',
      }).toString();
      return url.href;
    },

    async readUser(code, verifier) {
      // Only in this variable, and gone when this function ends.
      const token = await swapCode(code, verifier);
      const { status, body } = await ask(`${apiUrl}/user`, limitMs, {
        headers: { ...API_HEADERS, authorization: `Bearer ${token}` },
      });
      if (status !== 200) throw broken(`GET /user gave HTTP ${status}`);
      return readUser(body);
    },
  };

  /**
   * Returns the access token. If tokens expire, the reply also has a refresh
   * token. It isn't even read, because Vitals asks GitHub only once.
   */
  async function swapCode(code: string, verifier: string): Promise<string> {
    const { status, body } = await ask(
      `${webUrl}/login/oauth/access_token`,
      limitMs,
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'user-agent': API_HEADERS['user-agent'],
        },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: callbackUrl,
          code_verifier: verifier,
        }),
      },
    );
    // Also for a refused code, the status can be 200.
    switch (body.error) {
      case undefined:
        break;
      case 'bad_verification_code':
        throw new GitHubError('code', 'the code was used, expired or wrong');
      case 'unverified_user_email':
        throw new GitHubError('email', 'the user has no verified email');
      case 'incorrect_client_credentials':
      case 'redirect_uri_mismatch':
        throw broken(`it refused our settings (${body.error})`);
      default:
        // For example, a client ID that doesn't exist gives a 404.
        throw broken(`it refused the code (HTTP ${status})`);
    }
    const { access_token: token } = body;
    // Checked, because fetch repeats an invalid header in its error.
    if (typeof token !== 'string' || !/^[\x21-\x7e]{1,1000}$/.test(token)) {
      throw broken(`HTTP ${status}, but no access token`);
    }
    return token;
  }
}

/** Looks up a login without signing in. Null if nobody has it. */
export async function findGitHubUser(
  login: string,
  { apiUrl = API_URL, limitMs = LIMIT_MS }: GitHubOptions = {},
): Promise<PublicUser | null> {
  const { status, body } = await ask(
    `${apiUrl}/users/${encodeURIComponent(login)}`,
    limitMs,
    { headers: API_HEADERS },
  );
  if (status === 404) return null;
  if (status === 403 || status === 429) {
    throw broken('too many requests from here, so try again in an hour');
  }
  if (status !== 200) throw broken(`GET /users gave HTTP ${status}`);
  // An organization has an ID as well, but can't sign in.
  if (body.type !== 'User') return null;
  const createdAt = new Date(String(body.created_at));
  if (Number.isNaN(createdAt.getTime())) throw broken('no creation date');
  return { ...readUser(body), createdAt };
}

/** The same rule for every place that takes a login. */
export function isLogin(value: unknown): value is string {
  // Logins of companies can have an underscore.
  return typeof value === 'string' && /^[a-z\d][\w-]{0,38}$/i.test(value);
}

function readUser({ id, login }: Record<string, unknown>): GitHubUser {
  if (!Number.isSafeInteger(id) || (id as number) < 1 || !isLogin(login)) {
    throw broken('no valid ID and login');
  }
  return { id: BigInt(id as number), login };
}

/** Sends one request. A reply that isn't a JSON object counts as an empty one. */
async function ask(
  url: string,
  limitMs: number,
  options: RequestInit,
): Promise<{ status: number; body: Record<string, unknown> }> {
  // One signal for the headers and the body.
  const signal = AbortSignal.timeout(limitMs);
  let status: number;
  let text: string;
  try {
    // Following a redirect could send a secret to another address.
    const response = await fetch(url, {
      ...options,
      redirect: 'manual',
      signal,
    });
    status = response.status;
    text = await response.text();
  } catch {
    throw broken(
      signal.aborted
        ? `no full answer in ${limitMs / 1000} s`
        : 'it could not be reached',
    );
  }
  if (status >= 500) throw broken(`HTTP ${status}`);
  try {
    const body = JSON.parse(text) as unknown;
    if (typeof body === 'object' && body !== null) {
      return { status, body: body as Record<string, unknown> };
    }
  } catch {
    // Its error would repeat a part of the reply.
  }
  return { status, body: {} };
}

function broken(what: string): GitHubError {
  return new GitHubError('broken', what);
}
