import express, { type RequestHandler } from 'express';
import { notJson } from './errors.ts';

/** The largest body is a monitor with a URL of 2,000 characters. */
const MAX_BODY = '10kb';

/**
 * Accepts only JSON. A web page of someone else can send a form or plain text
 * without asking first, but not JSON.
 */
export const jsonBody: RequestHandler[] = [
  (request, _response, next) => {
    const { 'content-length': length, 'transfer-encoding': encoding } =
      request.headers;
    const hasBody = encoding !== undefined || Number(length ?? 0) > 0;
    if (hasBody && !request.is('application/json')) throw notJson();
    next();
  },
  // A small compressed body could become a huge one, so none is accepted.
  express.json({ limit: MAX_BODY, inflate: false }),
];
