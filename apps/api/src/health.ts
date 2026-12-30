import type { Db } from '@vitals/db';
import type { RequestHandler } from 'express';
import { unavailable } from './errors.ts';

const LIMIT_MS = 2000;

/** Works only if Postgres answers. It never says what is wrong. */
export function health(db: Db): RequestHandler {
  return async (_request, response) => {
    let timer: NodeJS.Timeout | undefined;
    const tooLate = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(unavailable()), LIMIT_MS);
    });
    try {
      await Promise.race([db.$queryRaw`SELECT 1`, tooLate]);
    } finally {
      clearTimeout(timer);
    }
    response.json({ status: 'ok' });
  };
}
