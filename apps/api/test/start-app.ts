import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Db } from '@vitals/db';
import { createApp, type AppOptions } from '../src/app.ts';

/** Where the users of this app would open it. */
export const ORIGIN = 'https://vitals.example';

/** A Redis that lets every request through, for tests without limits. */
const noLimits = {
  eval: () => Promise.resolve(0),
} as unknown as AppOptions['redis'];

/** The app on a free port of this machine, with everything that it logs. */
export async function startApp(db: Db, options: Partial<AppOptions> = {}) {
  const lines: string[] = [];
  const add = (...values: unknown[]) => void lines.push(values.join(' '));
  const server = createApp({
    db,
    redis: noLimits,
    trustedProxy: null,
    github: null,
    signUps: 'closed',
    log: { info: add, error: add },
    publicOrigin: ORIGIN,
    ...options,
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    lines,
    /** Sends the right Origin, unless the headers have another one. */
    request: (path: string, options: RequestInit = {}) => {
      const headers = new Headers(options.headers);
      if (!headers.has('origin')) headers.set('origin', ORIGIN);
      return fetch(url + path, { redirect: 'manual', ...options, headers });
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

export type TestApp = Awaited<ReturnType<typeof startApp>>;

export interface ErrorBody {
  error: {
    code: string;
    message: string;
    fields?: Record<string, string>;
    requestId: string;
  };
}
