import type { Db } from '@vitals/db';
import express, { type Express } from 'express';
import { errorHandler, notFound } from './errors.ts';
import { health } from './health.ts';
import { jsonBody } from './json-body.ts';
import { logRequests, type Log } from './log.ts';
import { securityHeaders } from './security-headers.ts';

export interface AppOptions {
  db: Db;
  log: Log;
}

/** The whole API, without a port. The order of these lines matters. */
export function createApp({ db, log }: AppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  // Replies are never cached, so nothing would use it.
  app.disable('etag');

  // First, so that a refused request is logged and has these headers too.
  app.use(logRequests(log));
  app.use(securityHeaders);
  app.use(jsonBody);

  app.get('/health', health(db));

  app.use(notFound);
  app.use(errorHandler(log));
  return app;
}
