import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

export type Log = Pick<Console, 'info' | 'error'>;

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      /** Also in the reply, so that a user can tell us which request it was. */
      requestId: string;
    }
  }
}

/**
 * Gives each request an ID and logs one line when it ends:
 *   POST /auth/sign-out 204 12 ms 0b1c...
 *
 * It logs the pattern of the route and never the real path. The query, headers,
 * cookies and body can hold secrets, so they are never logged either.
 */
export function logRequests(log: Log): RequestHandler {
  return (request, response, next) => {
    // Never taken from the request: a caller could write its own text to the log.
    const requestId = randomUUID();
    response.locals.requestId = requestId;
    response.set('X-Request-Id', requestId);

    const start = performance.now();
    response.on('close', () => {
      // Set by Express once a route matches.
      const route = request.route as { path: string } | undefined;
      const status = response.writableFinished
        ? response.statusCode
        : 'cut off';
      const ms = Math.round(performance.now() - start);
      log.info(
        `${request.method} ${route?.path ?? '(no route)'} ${status} ${ms} ms ` +
          requestId,
      );
    });
    next();
  };
}
