import { request } from 'node:http';
import { isIPv6, type Socket } from 'node:net';
import type { ParsedTarget } from './target.ts';
import type { FailureReason } from './types.ts';

type HttpFailure = Extract<FailureReason, 'http_failed' | 'http_timeout'>;

export type HttpResult =
  | { ok: true; statusCode: number; location: string | null; ms: number }
  | { ok: false; failureReason: HttpFailure; ms: number };

export interface HttpOptions {
  // Aborts at the deadline of the whole check.
  signal: AbortSignal;
}

// Sends one GET on an open socket (TCP or TLS) and waits for the response
// headers. Always closes the socket, so none of the body is processed.
export async function requestHead(
  socket: Socket,
  target: ParsedTarget,
  { signal }: HttpOptions,
): Promise<HttpResult> {
  const start = performance.now();
  try {
    const outcome = await sendGet(socket, target, signal);
    const ms = performance.now() - start;
    return typeof outcome === 'string'
      ? { ok: false, failureReason: outcome, ms }
      : { ok: true, ...outcome, ms };
  } finally {
    socket.destroy();
  }
}

function sendGet(
  socket: Socket,
  target: ParsedTarget,
  signal: AbortSignal,
): Promise<{ statusCode: number; location: string | null } | HttpFailure> {
  if (signal.aborted) return Promise.resolve('http_timeout');

  return new Promise((resolve) => {
    const onAbort = () => resolve('http_timeout');
    signal.addEventListener('abort', onAbort, { once: true });

    // With createConnection and no agent, Node uses exactly this socket.
    const get = request({
      createConnection: () => socket,
      path: target.path ?? '/',
      headers: {
        Host: hostHeader(target),
        'User-Agent': 'Vitals uptime monitor',
        Accept: '*/*',
      },
    });
    get.on('response', (response) => {
      // Closing the socket cuts the body off, which is expected.
      response.on('error', () => {});
      const { location } = response.headers;
      resolve({
        statusCode: response.statusCode ?? 0,
        // Node reads headers as latin1, but some sites send UTF-8.
        location:
          location === undefined
            ? null
            : Buffer.from(location, 'latin1').toString('utf8'),
      });
    });
    // These also fire after a response, when resolving again does nothing.
    get.on('error', () => resolve('http_failed'));
    get.on('close', () => {
      signal.removeEventListener('abort', onAbort);
      resolve('http_failed');
    });
    get.end();
  });
}

// The host as written in a URL: IPv6 in brackets, and the port only when it
// isn't the default one.
export function hostHeader({ host, port, secure }: ParsedTarget): string {
  const name = isIPv6(host) ? `[${host}]` : host;
  return port === (secure ? 443 : 80) ? name : `${name}:${port}`;
}
