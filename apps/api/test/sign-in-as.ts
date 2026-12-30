import type { Db } from '@vitals/db';
import type { Response as ExpressResponse } from 'express';
import { startSession } from '../src/sessions.ts';
import type { TestApp } from './start-app.ts';

/** Signs a user in without GitHub. Returns how that user calls the API. */
export async function signInAs(db: Db, app: TestApp, userId: number) {
  let token = '';
  const response = {
    cookie: (_name: string, value: string) => void (token = value),
  };
  await startSession(db, response as unknown as ExpressResponse, userId);

  return async (method: string, path: string, body?: unknown) => {
    const reply = await app.request(path, {
      method,
      headers: {
        cookie: `__Host-vitals=${token}`,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await reply.text();
    return {
      status: reply.status,
      text,
      body: (text === '' ? null : JSON.parse(text)) as unknown,
    };
  };
}

export type Call = Awaited<ReturnType<typeof signInAs>>;
