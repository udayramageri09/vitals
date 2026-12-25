import { isIP, type Socket } from 'node:net';
import { connect, type TLSSocket } from 'node:tls';
import type { FailureReason } from './types.ts';

type TlsFailure = Extract<FailureReason, `cert_${string}` | `tls_${string}`>;

export type TlsResult =
  // The caller must destroy the socket, which also closes the TCP one.
  | { ok: true; socket: TLSSocket; certExpiresAt: Date | null; ms: number }
  | {
      ok: false;
      failureReason: TlsFailure;
      // Known even for a bad certificate. Null if none was received.
      certExpiresAt: Date | null;
      ms: number;
    };

export interface TlsOptions {
  // Aborts at the deadline of the whole check.
  signal: AbortSignal;
  ca?: string[] | undefined;
}

// Does the TLS handshake on a connected socket and checks the certificate.
// On failure it closes the socket, so nothing is ever sent to a server with a
// bad certificate.
export async function startTls(
  tcpSocket: Socket,
  host: string,
  { signal, ca }: TlsOptions,
): Promise<TlsResult> {
  const start = performance.now();
  const socket = connect({
    socket: tcpSocket,
    // SNI can't hold an IP. Given as host, an IP is still checked against the
    // certificate. A final dot is valid in DNS but not in SNI.
    ...(isIP(host) ? { host } : { servername: host.replace(/\.$/, '') }),
    // Without ca, Node uses its usual list of trusted issuers.
    ca,
    // Otherwise Node closes the socket before the expiry date can be read.
    // The certificate is still checked: see authorizationError below.
    rejectUnauthorized: false,
  });

  const failure = await handshake(socket, signal);
  const certExpiresAt = failure
    ? null
    : (socket.getPeerX509Certificate()?.validToDate ?? null);
  const failureReason =
    failure ?? (socket.authorized ? null : certFailure(socket));
  const ms = performance.now() - start;

  if (failureReason) {
    socket.destroy();
    tcpSocket.destroy();
    return { ok: false, failureReason, certExpiresAt, ms };
  }
  return { ok: true, socket, certExpiresAt, ms };
}

// Resolves to null when the handshake completes.
function handshake(
  socket: TLSSocket,
  signal: AbortSignal,
): Promise<'tls_failed' | 'tls_timeout' | null> {
  return new Promise((resolve) => {
    const finish = (failure: 'tls_failed' | 'tls_timeout' | null) => {
      signal.removeEventListener('abort', onAbort);
      resolve(failure);
    };
    const onAbort = () => finish('tls_timeout');

    signal.addEventListener('abort', onAbort, { once: true });
    socket.once('secureConnect', () => finish(null));
    // Stays after the handshake, so a later reset can't crash the process.
    socket.on('error', () => finish('tls_failed'));
    socket.once('close', () => finish('tls_failed'));
    if (signal.aborted) onAbort();
  });
}

function certFailure(socket: TLSSocket): TlsFailure {
  // Node sets a code here, although its type says Error.
  switch (String(socket.authorizationError)) {
    case 'CERT_HAS_EXPIRED':
      return 'cert_expired';
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return 'cert_wrong_host';
    default:
      return 'cert_untrusted';
  }
}
