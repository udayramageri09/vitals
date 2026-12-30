import type { RequestHandler } from 'express';
import { ApiError } from './errors.ts';

/** These must never change anything, so another site may cause them. */
export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Protects against CSRF: another website that sends a request with the user's
 * cookie. Browsers add the Origin header to such a request, and a page can't
 * change it. So everything that may change something must come from our own.
 *
 * A request without the header is refused too. Browsers always send it here, and
 * a script of the user can add it.
 */
export function checkOrigin(ownOrigin: string): RequestHandler {
  return (request, _response, next) => {
    if (
      !SAFE_METHODS.has(request.method) &&
      request.headers.origin !== ownOrigin
    ) {
      throw new ApiError(
        403,
        'wrong_origin',
        'This request did not come from the Vitals website.',
      );
    }
    next();
  };
}
