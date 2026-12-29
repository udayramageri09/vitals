import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Db } from '@vitals/db';
import { createApp } from '../src/app.ts';

/** The app on a free port of this machine, with everything that it logs. */
export async function startApp(db: Db) {
  const lines: string[] = [];
  const add = (...values: unknown[]) => void lines.push(values.join(' '));
  const server = createApp({ db, log: { info: add, error: add } }).listen(
    0,
    '127.0.0.1',
  );
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    lines,
    request: (path: string, options?: RequestInit) =>
      fetch(url + path, { redirect: 'manual', ...options }),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

export type TestApp = Awaited<ReturnType<typeof startApp>>;

export interface ErrorBody {
  error: { code: string; message: string; requestId: string };
}
