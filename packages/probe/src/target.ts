import { isIP } from 'node:net';
import { isLocalhostName, isPublicAddress } from './address.ts';
import type { TargetType } from './types.ts';

export interface ParsedTarget {
  // A lowercase hostname or an IP. IPv6 has no brackets here.
  host: string;
  // Null for dns, which never connects.
  port: number | null;
  // Whether the check includes a TLS handshake.
  secure: boolean;
  // Path and query to request. Null unless the type is http.
  path: string | null;
}

// Returns null when the target is not valid for its type.
export function parseTarget(
  type: TargetType,
  target: string,
): ParsedTarget | null {
  switch (type) {
    case 'http':
      return parseHttpUrl(target);
    case 'tls': {
      const address = parseHostAndPort(target);
      if (!address) return null;
      const port = address.port ?? 443;
      return { host: address.host, port, secure: true, path: null };
    }
    case 'dns': {
      const address = parseHostAndPort(target);
      if (!address || address.port !== null) return null;
      return { host: address.host, port: null, secure: false, path: null };
    }
    case 'tcp': {
      const address = parseHostAndPort(target);
      if (!address || address.port === null) return null;
      return { ...address, secure: false, path: null };
    }
  }
}

// The host a target points at, written in one way, for counting checks per
// host. Null when the target is not valid.
export function targetHost(type: TargetType, target: string): string | null {
  const host = parseTarget(type, target)?.host;
  // 'example.com.' is the same host as 'example.com'.
  return host?.replace(/\.$/, '') ?? null;
}

// The target written in one way, to save it and to recognise it again. Null when
// it is not valid.
export function normalizeTarget(
  type: TargetType,
  target: string,
): string | null {
  const parsed = parseTarget(type, target);
  if (!parsed) return null;
  if (type === 'http') {
    const url = new URL(target);
    url.hash = ''; // It is never sent to the site.
    return url.href;
  }
  const { host, port } = parsed;
  const written = host.includes(':') ? `[${host}]` : host;
  return port === null ? written : `${written}:${port}`;
}

// False for a private IP, for localhost and for a target that is not valid. A
// hostname can still lead to a private IP, so the probe checks every address.
export function isPublicTarget(type: TargetType, target: string): boolean {
  const host = targetHost(type, target);
  if (host === null) return false;
  return isIP(host) ? isPublicAddress(host) : !isLocalhostName(host);
}

function parseHttpUrl(value: string): ParsedTarget | null {
  const url = URL.parse(value);
  if (!url) return null;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;

  const secure = url.protocol === 'https:';
  // The URL parser leaves the port empty when it is the default one.
  const port = url.port === '' ? (secure ? 443 : 80) : Number(url.port);
  if (port === 0) return null;

  return {
    host: withoutBrackets(url.hostname),
    port,
    secure,
    path: url.pathname + url.search,
  };
}

function parseHostAndPort(
  value: string,
): { host: string; port: number | null } | null {
  // IPv6 needs brackets, because '::1:443' could be read in two ways.
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(value);
  const rawHost = match?.[1];
  if (!rawHost) return null;

  const host = cleanHost(rawHost);
  if (!host) return null;

  if (match[2] === undefined) return { host, port: null };
  const port = Number(match[2]);
  if (port < 1 || port > 65535) return null;
  return { host, port };
}

// Uses the same parser as http targets, so '127.1' and '2130706433' become
// 127.0.0.1 for every type and can't hide a private address.
function cleanHost(rawHost: string): string | null {
  // These would end the host early, or be dropped, inside a URL.
  if (/[/\\?#@\s]/.test(rawHost)) return null;
  const url = URL.parse(`http://${rawHost}`);
  return url && withoutBrackets(url.hostname);
}

function withoutBrackets(hostname: string): string {
  return hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
}
