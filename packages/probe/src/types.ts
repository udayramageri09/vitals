import type { BlockList } from 'node:net';

export type TargetType = 'http' | 'tls' | 'dns' | 'tcp';

export interface ProbeInput {
  type: TargetType;
  // http: a URL. tls: host or host:port. dns: host. tcp: host:port.
  target: string;
  // The limit for the whole check, including redirects, not per stage.
  timeoutMs: number;
}

export interface ProbeOptions {
  // Ask these DNS servers instead of the system's, e.g. '127.0.0.1:5353'.
  dnsServers?: string[];
  // IPs that are blocked too, although they are public: those of our own
  // server. They win over allowLoopback.
  alsoBlocked?: string[];
  // For tests only: certificates (PEM) to trust instead of the usual ones.
  ca?: string[];
  // For tests only: loopback addresses that may be connected to. Any other
  // address in this list is still blocked.
  allowLoopback?: BlockList;
}

export type FailureReason =
  | 'invalid_target'
  // An address that isn't on the public internet. Nothing was sent to it.
  | 'blocked_address'
  | 'dns_not_found'
  | 'dns_failed'
  | 'dns_timeout'
  | 'connection_refused'
  | 'connection_failed'
  | 'tcp_timeout'
  | 'cert_expired'
  | 'cert_wrong_host'
  // Self-signed, from an unknown issuer, or not valid yet.
  | 'cert_untrusted'
  | 'tls_failed'
  | 'tls_timeout'
  | 'http_failed'
  | 'http_timeout'
  | 'http_status'
  | 'bad_redirect'
  | 'too_many_redirects';

// The names match the check_results columns. The caller adds monitorId and
// scheduledAt.
export interface ProbeResult {
  startedAt: Date;
  ok: boolean;
  // Null only when ok is true.
  failureReason: FailureReason | null;
  // Covers every redirect, so it can be more than the stages added up.
  totalMs: number;
  // Null when the check never got to that stage, or has no such stage. A
  // stage that failed keeps its time. After redirects, these are from the
  // last hop.
  dnsMs: number | null;
  tcpMs: number | null;
  tlsMs: number | null;
  // From sending the request to receiving the response headers.
  ttfbMs: number | null;
  statusCode: number | null;
  // The earliest expiry date across all hops.
  certExpiresAt: Date | null;
}
