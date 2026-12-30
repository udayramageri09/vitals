import type { CookieOptions } from 'express';

/**
 * For every cookie of Vitals. Its name must start with __Host-: browsers accept
 * that only with Secure and Path=/ and without a Domain. So another subdomain
 * can't set the cookie.
 */
export const COOKIE_OPTIONS: CookieOptions = {
  // Scripts can't read it.
  httpOnly: true,
  // Only over HTTPS. Browsers also accept it from http://localhost.
  secure: true,
  // Not sent with a POST from another site. origin.ts checks that as well. It
  // is sent when GitHub sends the user back, which "strict" would prevent.
  sameSite: 'lax',
  path: '/',
};

/** 32 random bytes in base64url. So 256 bits, and nobody can guess one. */
export const TOKEN_BYTES = 32;
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

/** Null if there is no such cookie, or if it can't be one of our tokens. */
export function readTokenCookie(
  header: string | undefined,
  cookie: string,
): string | null {
  for (const pair of header?.split(';') ?? []) {
    const [name, value = ''] = pair.trim().split('=', 2);
    if (name === cookie) return TOKEN_FORMAT.test(value) ? value : null;
  }
  return null;
}
