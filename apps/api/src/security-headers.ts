import type { RequestHandler } from 'express';

const HEADERS = {
  // Replies are private, so neither browsers nor proxies may keep them.
  'Cache-Control': 'no-store',
  // If a browser ever shows a reply as a page, nothing in it can run or load.
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  // The callback URL of the sign-in has a code in it.
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export const securityHeaders: RequestHandler = (_request, response, next) => {
  response.set(HEADERS);
  next();
};
