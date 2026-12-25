import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { FailureReason } from './types.ts';

export type DnsResult =
  // ms is null when the host is already an IP, so no lookup was made.
  | { ok: true; addresses: string[]; ms: number | null }
  | {
      ok: false;
      failureReason: Extract<FailureReason, `dns_${string}`>;
      ms: number;
    };

export interface DnsOptions {
  // Aborts at the deadline of the whole check.
  signal: AbortSignal;
  dnsServers?: string[] | undefined;
}

// Finds the IPs of a host. It does not connect to them.
export async function resolveHost(
  host: string,
  { signal, dnsServers }: DnsOptions,
): Promise<DnsResult> {
  if (isIP(host)) return { ok: true, addresses: [host], ms: null };

  const start = performance.now();
  // One per check: cancel() stops every lookup its resolver is running.
  // A lost packet is sent again after 1 or 2 seconds: the library only looks
  // for expired queries once a second, and can just miss one. The tries are
  // enough to outlast the longest deadline (30 s), so the signal always ends
  // the wait.
  const resolver = new Resolver({ timeout: 1000, tries: 10 });
  if (dnsServers) resolver.setServers(dnsServers);

  const cancel = () => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    // Cancelling before a lookup starts does nothing, so check first.
    signal.throwIfAborted();
    let addresses = await resolver.resolve4(host).catch(emptyIfNoData);
    if (addresses.length === 0) {
      signal.throwIfAborted();
      addresses = await resolver.resolve6(host).catch(emptyIfNoData);
    }
    if (addresses.length === 0) {
      return {
        ok: false,
        failureReason: 'dns_not_found',
        ms: performance.now() - start,
      };
    }
    return { ok: true, addresses, ms: performance.now() - start };
  } catch (error) {
    return {
      ok: false,
      failureReason: signal.aborted ? 'dns_timeout' : failureReason(error),
      ms: performance.now() - start,
    };
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

// Node throws ENODATA for a reply with no records, but returns [] when the
// reply holds only an alias. This makes both an empty list.
function emptyIfNoData(error: unknown): string[] {
  if (errorCode(error) === 'ENODATA') return [];
  throw error;
}

function failureReason(error: unknown) {
  switch (errorCode(error)) {
    case 'ENOTFOUND': // The name doesn't exist.
    case 'EBADNAME': // It can't exist, e.g. 'a..example.com'.
      return 'dns_not_found';
    case 'ETIMEOUT':
      return 'dns_timeout';
    default:
      return 'dns_failed';
  }
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}
