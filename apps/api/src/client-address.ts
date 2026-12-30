import { isIP } from 'node:net';
import type { Request } from 'express';

/**
 * Who a request counts for: an IPv4 address, or the first 64 bits of an IPv6
 * address. One home gets at least that many, so a caller could otherwise use a
 * new address for each request.
 *
 * request.ip is the address of the connection. Express reads X-Forwarded-For
 * only if the connection comes from TRUSTED_PROXY.
 */
export function clientAddress({ ip, socket }: Pick<Request, 'ip' | 'socket'>) {
  // A proxy could pass on something that isn't an IP. It then counts itself.
  const address = [ip, socket.remoteAddress].find((value) => isIP(value ?? ''));
  if (address === undefined) return 'unknown'; // The caller is already gone.
  if (isIP(address) === 4) return address;
  const groups = ipv6Groups(address);
  return ipv4Inside(groups) ?? `${groups.slice(0, 4).join(':')}::/64`;
}

/** The 8 parts of a valid IPv6 address, without leading zeros. */
export function ipv6Groups(address: string): string[] {
  // new URL() writes every spelling the same way, but knows no zone (%eth0).
  const { hostname } = new URL(`http://[${address.replace(/%.*/, '')}]`);
  const [start = '', end] = hostname.slice(1, -1).split('::');
  const split = (part: string) => (part === '' ? [] : part.split(':'));
  const first = split(start);
  const last = split(end ?? '');
  const zeros = Array<string>(8 - first.length - last.length).fill('0');
  return [...first, ...zeros, ...last];
}

/** 1.2.3.4 for ::ffff:1.2.3.4, which is the same address, or else null. */
function ipv4Inside(groups: string[]): string | null {
  if (groups.slice(0, 6).join(':') !== '0:0:0:0:0:ffff') return null;
  return groups
    .slice(6)
    .map((group) => parseInt(group, 16))
    .flatMap((value) => [value >> 8, value & 255])
    .join('.');
}
