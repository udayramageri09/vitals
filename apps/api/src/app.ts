import express, { type Express } from 'express';
import { errorHandler, notFound } from './errors.ts';
import { health } from './health.ts';
import { createHistory } from './history.ts';
import { jsonBody } from './json-body.ts';
import { logRequests } from './log.ts';
import { me } from './me.ts';
import { createMonitors } from './monitors.ts';
import { checkOrigin } from './origin.ts';
import { createRateLimits, type RateLimitOptions } from './rate-limit.ts';
import { securityHeaders } from './security-headers.ts';
import { requireSession, signOut } from './sessions.ts';
import { CALLBACK_PATH, createSignIn, type SignInOptions } from './sign-in.ts';

export type AppOptions = RateLimitOptions &
  SignInOptions & {
    /** Where users open Vitals, such as https://example.com. */
    publicOrigin: string;
    /** The proxy in front of the API, as an IP or a range. Null without one. */
    trustedProxy: string | null;
  };

/** The whole API, without a port. The order of these lines matters. */
export function createApp(options: AppOptions): Express {
  const { db, log, publicOrigin, trustedProxy } = options;
  const limits = createRateLimits(options);
  const signIn = createSignIn(options);
  const monitors = createMonitors(db);
  const history = createHistory(db);
  const app = express();
  app.disable('x-powered-by');
  // Replies are never cached, so nothing would use it.
  app.disable('etag');
  // Anyone can send X-Forwarded-For, so only this proxy is believed.
  app.set('trust proxy', trustedProxy ?? false);

  // First, so that a refused request is logged and has these headers too.
  app.use(logRequests(log));
  app.use(securityHeaders);
  // Before anything that costs more, such as asking Postgres for the session.
  app.use(limits.ip);
  // Before the body is read, and for every route, so none can be forgotten.
  app.use(checkOrigin(publicOrigin));
  app.use(jsonBody);

  app.get('/health', health(db));
  app.post('/auth/sign-out', signOut(db));
  app.use('/auth/github', limits.signIn);
  app.get('/auth/github', signIn.start);
  app.get(CALLBACK_PATH, signIn.callback);

  // For every route below, so none can be forgotten.
  app.use('/api', requireSession(db), limits.user);
  app.get('/api/me', me);
  app.get('/api/monitors', monitors.list);
  app.post('/api/monitors', monitors.add);
  app.get('/api/monitors/:id', monitors.get);
  app.patch('/api/monitors/:id', monitors.edit);
  app.delete('/api/monitors/:id', monitors.remove);
  app.get('/api/monitors/:id/results', history.results);
  app.get('/api/monitors/:id/incidents', history.incidents);

  app.use(notFound);
  app.use(errorHandler(log));
  return app;
}
