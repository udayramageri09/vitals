import { checkAddresses, isLocalhostName } from './address.ts';
import { resolveHost } from './dns.ts';
import { hostHeader, requestHead } from './http.ts';
import { parseTarget, type ParsedTarget } from './target.ts';
import { connectTcp } from './tcp.ts';
import { startTls } from './tls.ts';
import type {
  FailureReason,
  ProbeInput,
  ProbeOptions,
  ProbeResult,
  TargetType,
} from './types.ts';

const maxRedirects = 5;
const redirectCodes = new Set([301, 302, 303, 307, 308]);

// One trip through the stages. Times are not rounded yet.
interface Hop {
  failureReason: FailureReason | null;
  dnsMs: number | null;
  tcpMs: number | null;
  tlsMs: number | null;
  ttfbMs: number | null;
  statusCode: number | null;
  certExpiresAt: Date | null;
  location: string | null;
}

interface HopOptions extends ProbeOptions {
  // Aborts at endsAt, a performance.now() time.
  signal: AbortSignal;
  endsAt: number;
}

// Checks a target once. A failed check is a result, not an exception.
export async function probe(
  { type, target, timeoutMs }: ProbeInput,
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  const startedAt = new Date();
  const start = performance.now();
  // One deadline for every stage and every redirect.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    const { hop, certExpiresAt } = await followRedirects(type, target, {
      ...options,
      signal: deadline.signal,
      endsAt: start + timeoutMs,
    });
    // The columns are whole numbers, so round here and nowhere earlier.
    return {
      startedAt,
      ok: hop.failureReason === null,
      failureReason: hop.failureReason,
      totalMs: Math.round(performance.now() - start),
      dnsMs: round(hop.dnsMs),
      tcpMs: round(hop.tcpMs),
      tlsMs: round(hop.tlsMs),
      ttfbMs: round(hop.ttfbMs),
      statusCode: hop.statusCode,
      certExpiresAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

// Returns the last hop, and the earliest certificate expiry of all hops.
async function followRedirects(
  type: TargetType,
  target: string,
  options: HopOptions,
): Promise<{ hop: Hop; certExpiresAt: Date | null }> {
  let certExpiresAt: Date | null = null;
  const first = parseTarget(type, target);
  if (!first) return { hop: emptyHop('invalid_target'), certExpiresAt };
  let current: ParsedTarget = first;

  for (let redirects = 0; ; redirects++) {
    const hop = await runHop(type, current, options);
    certExpiresAt = earliest(certExpiresAt, hop.certExpiresAt);

    const { statusCode, location } = hop;
    if (hop.failureReason || statusCode === null) return { hop, certExpiresAt };
    if (statusCode >= 200 && statusCode < 300) return { hop, certExpiresAt };

    const fail = (failureReason: FailureReason) => ({
      hop: { ...hop, failureReason },
      certExpiresAt,
    });
    if (!redirectCodes.has(statusCode)) return fail('http_status');
    if (redirects === maxRedirects) return fail('too_many_redirects');
    const next = location === null ? null : redirectTarget(location, current);
    if (!next) return fail('bad_redirect');
    current = next;
  }
}

// Always a new connection, closed before this returns.
async function runHop(
  type: TargetType,
  target: ParsedTarget,
  { signal, endsAt, dnsServers, ca, allowLoopback, alsoBlocked }: HopOptions,
): Promise<Hop> {
  const hop = emptyHop(null);
  const { host, port, secure } = target;
  if (isLocalhostName(host))
    return { ...hop, failureReason: 'blocked_address' };

  const dns = await resolveHost(host, { signal, dnsServers });
  hop.dnsMs = dns.ms;
  if (!dns.ok) return { ...hop, failureReason: dns.failureReason };

  // Before anything else, so that it also covers dns targets. The name is never
  // looked up again: only the IPs checked here are connected to.
  const addresses = checkAddresses(dns.addresses, {
    allowLoopback,
    alsoBlocked,
  });
  if (!addresses) return { ...hop, failureReason: 'blocked_address' };
  if (port === null) return hop;

  const tcp = await connectTcp(addresses, port, { signal, endsAt });
  hop.tcpMs = tcp.ms;
  if (!tcp.ok) return { ...hop, failureReason: tcp.failureReason };

  let socket = tcp.socket;
  try {
    if (secure) {
      const tls = await startTls(socket, host, { signal, ca });
      hop.tlsMs = tls.ms;
      hop.certExpiresAt = tls.certExpiresAt;
      if (!tls.ok) return { ...hop, failureReason: tls.failureReason };
      socket = tls.socket;
    }
    if (type !== 'http') return hop;

    const http = await requestHead(socket, target, { signal });
    hop.ttfbMs = http.ms;
    if (!http.ok) return { ...hop, failureReason: http.failureReason };
    hop.statusCode = http.statusCode;
    hop.location = http.location;
    return hop;
  } finally {
    // Closing the TLS socket also closes the TCP one under it.
    socket.destroy();
  }
}

// The address may be relative to the page that sent it. It goes through the
// same parser as the first target, so the same rules apply.
function redirectTarget(
  location: string,
  from: ParsedTarget,
): ParsedTarget | null {
  const scheme = from.secure ? 'https' : 'http';
  const base = `${scheme}://${hostHeader(from)}${from.path ?? '/'}`;
  const url = URL.parse(location, base);
  return url && parseTarget('http', url.href);
}

function emptyHop(failureReason: FailureReason | null): Hop {
  return {
    failureReason,
    dnsMs: null,
    tcpMs: null,
    tlsMs: null,
    ttfbMs: null,
    statusCode: null,
    certExpiresAt: null,
    location: null,
  };
}

function earliest(a: Date | null, b: Date | null): Date | null {
  if (!a || !b) return a ?? b;
  return a < b ? a : b;
}

function round(ms: number | null): number | null {
  return ms === null ? null : Math.round(ms);
}
