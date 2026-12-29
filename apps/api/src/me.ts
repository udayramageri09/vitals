import type { RequestHandler } from 'express';

/** The fields are listed one by one, so a new one is never shown by mistake. */
export const me: RequestHandler = (_request, response) => {
  const { login, monitorLimit, telegramLinked } = response.locals.user;
  response.json({ user: { login, monitorLimit, telegramLinked } });
};
