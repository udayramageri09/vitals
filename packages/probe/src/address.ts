import { BlockList, isIP, isIPv4 } from 'node:net';
import type { ProbeOptions } from './types.ts';

declare const checked: unique symbol;
// An IP that has passed checkAddresses(). connectTcp() takes nothing else.
export type CheckedAddress = string & { readonly [checked]: true };

// Never add an IPv6 range for IPv4 addresses (::ffff:0:0/96) to a BlockList:
// it would then match every plain IPv4 address too.

const blockedIPv4 = listOf('ipv4', [
  ['0.0.0.0', 8], // This machine.
  ['10.0.0.0', 8], // Private.
  ['100.64.0.0', 10], // Shared by providers. Alibaba's metadata is in it.
  ['127.0.0.0', 8], // Loopback.
  ['168.63.129.16', 32], // Azure's own services, although it looks public.
  ['169.254.0.0', 16], // Link-local, with the metadata of most clouds.
  ['172.16.0.0', 12], // Private. Docker uses it.
  ['192.0.0.0', 24], // Reserved. Oracle's metadata is in it.
  ['192.0.2.0', 24], // Documentation.
  ['192.88.99.0', 24], // Old 6to4 relays.
  ['192.168.0.0', 16], // Private.
  ['198.18.0.0', 15], // Tests inside a network.
  ['198.51.100.0', 24], // Documentation.
  ['203.0.113.0', 24], // Documentation.
  ['224.0.0.0', 4], // Multicast.
  ['240.0.0.0', 4], // Reserved, and broadcast.
]);

// The only range with public IPv6 addresses. Everything outside it is blocked,
// such as ::1, fe80::, fc00:: and IPv4 addresses written as ::ffff:127.0.0.1.
const publicIPv6 = listOf('ipv6', [['2000::', 3]]);

const blockedIPv6 = listOf('ipv6', [
  ['2001::', 23], // Reserved. Teredo is in it, which holds an IPv4 address.
  ['2001:db8::', 32], // Documentation.
  ['2002::', 16], // 6to4, which holds an IPv4 address.
  ['3fff::', 20], // Documentation.
]);

// Whether an IP belongs to the public internet. False for anything that isn't
// an IP.
export function isPublicAddress(ip: string): boolean {
  switch (isIP(ip)) {
    case 4:
      return !blockedIPv4.check(ip, 'ipv4');
    case 6:
      return publicIPv6.check(ip, 'ipv6') && !blockedIPv6.check(ip, 'ipv6');
    default:
      return false;
  }
}

// These names always mean this machine, whatever a DNS server says. Expects a
// host from parseTarget(), which is lowercase.
export function isLocalhostName(host: string): boolean {
  return /^(.+\.)?localhost\.?$/.test(host);
}

// Checks every address, also those that would never be tried. Returns null if
// even one of them is not public, or is in alsoBlocked: then none may be used.
export function checkAddresses(
  addresses: string[],
  {
    allowLoopback,
    alsoBlocked = [],
  }: Pick<ProbeOptions, 'allowLoopback' | 'alsoBlocked'> = {},
): CheckedAddress[] | null {
  // Compares the address and not its text: IPv6 can be written in many ways.
  const extra = new BlockList();
  for (const ip of alsoBlocked) extra.addAddress(ip, familyOf(ip));
  const isAllowed = (ip: string) =>
    !isIn(extra, ip) &&
    (isPublicAddress(ip) || (isLoopback(ip) && isIn(allowLoopback, ip)));
  return addresses.every(isAllowed) ? (addresses as CheckedAddress[]) : null;
}

function isLoopback(ip: string): boolean {
  return ip === '::1' || (isIPv4(ip) && ip.startsWith('127.'));
}

function isIn(list: BlockList | undefined, ip: string): boolean {
  return list?.check(ip, familyOf(ip)) ?? false;
}

function familyOf(ip: string): 'ipv4' | 'ipv6' {
  return isIPv4(ip) ? 'ipv4' : 'ipv6';
}

function listOf(
  family: 'ipv4' | 'ipv6',
  ranges: [network: string, prefix: number][],
): BlockList {
  const list = new BlockList();
  for (const [network, prefix] of ranges) {
    list.addSubnet(network, prefix, family);
  }
  return list;
}
