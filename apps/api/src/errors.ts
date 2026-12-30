import { isConnectionError } from '@vitals/db';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Log } from './log.ts';

/** An error for the caller. Its message must be safe to show to anyone. */
export class ApiError extends Error {
  readonly status: number;
  /** For programs, which must not depend on the message. Never change one. */
  readonly code: string;
  /** What is wrong with each field of the input. */
  readonly fields: Record<string, string> | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    fields?: Record<string, string>,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

export const unavailable = () =>
  new ApiError(
    503,
    'unavailable',
    'Vitals has a problem right now. Try again soon.',
  );

/** Also for what belongs to someone else, so nobody learns that it exists. */
export const nothingHere = () =>
  new ApiError(404, 'not_found', 'There is nothing here.');

/** The last route, for every request that no other route has answered. */
export const notFound: RequestHandler = () => {
  throw nothingHere();
};

/** Every error ends here, so all of them have the same format. */
export function errorHandler(log: Log): ErrorRequestHandler {
  // Express finds an error handler by its four parameters.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return (error: unknown, _request, response, _next) => {
    const { requestId } = response.locals;
    const { status, code, message, fields } = toApiError(error);
    if (status >= 500) {
      log.error(`Request ${requestId} failed: ${errorType(error)}`);
    }
    if (response.headersSent) {
      // Too late for an error. A cut-off reply at least can't look complete.
      response.destroy();
      return;
    }
    // JSON leaves out the fields if there are none.
    response
      .status(status)
      .json({ error: { code, message, fields, requestId } });
  };
}

function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (isConnectionError(error)) return unavailable();
  const { type, status } = (error ?? {}) as { type?: string; status?: number };
  // The types are from body-parser. Its own messages can repeat the body.
  switch (type) {
    case 'entity.too.large':
      return new ApiError(413, 'body_too_large', 'The body is too large.');
    case 'entity.parse.failed':
      return new ApiError(400, 'invalid_json', 'The body is not valid JSON.');
    case 'charset.unsupported':
    case 'encoding.unsupported':
      return notJson();
  }
  // Express also refuses some requests, such as a path that can't be decoded.
  if (status !== undefined && status >= 400 && status < 500) {
    return new ApiError(400, 'bad_request', 'The request is not valid.');
  }
  return new ApiError(500, 'internal', 'Something went wrong in Vitals.');
}

export const notJson = () =>
  new ApiError(
    415,
    'not_json',
    'The body must be uncompressed JSON in UTF-8, with the content type application/json.',
  );

/**
 * What a log may say about an unexpected error. Its message can hold anything,
 * such as a value from the request or a URL with a password.
 */
export function errorType(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code = 'code' in error ? String(error.code) : '';
  return /^\w{1,40}$/.test(code) ? `${error.name} (${code})` : error.name;
}
