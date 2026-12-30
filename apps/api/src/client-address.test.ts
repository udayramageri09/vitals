import type { Request } from 'express';
import { expect, test } from 'vitest';
import { clientAddress } from './client-address.ts';

const addressOf = (ip: string | undefined, remoteAddress?: string) =>
  clientAddress({ ip, socket: { remoteAddress } } as Request);

test.each([
  ['1.2.3.4', '1.2.3.4'],
  // The same address in three spellings.
  ['::ffff:1.2.3.4', '1.2.3.4'],
  ['::FFFF:102:304', '1.2.3.4'],
  ['0:0:0:0:0:ffff:0102:0304', '1.2.3.4'],
  ['::ffff:255.0.0.255', '255.0.0.255'],
  // One /64, whatever the last half is.
  ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
  ['2001:DB8:1:2::9', '2001:db8:1:2::/64'],
  ['2001:0db8:0001:0002:ffff:ffff:ffff:ffff', '2001:db8:1:2::/64'],
  ['2001:db8:1:3::9', '2001:db8:1:3::/64'],
  ['2001:db8::1', '2001:db8:0:0::/64'],
  ['::1', '0:0:0:0::/64'],
  ['fe80::1%eth0', 'fe80:0:0:0::/64'],
  // Not IPv4 written as IPv6.
  ['::1:ffff:1.2.3.4', '0:0:0:0::/64'],
])('%s counts as %s', (ip, expected) => {
  expect(addressOf(ip)).toBe(expected);
});

test('what is not an IP counts as the proxy that sent it', () => {
  expect(addressOf('hunter2', '172.20.0.5')).toBe('172.20.0.5');
  expect(addressOf('1.2.3.4:80', '172.20.0.5')).toBe('172.20.0.5');
});

test('without any address, it still counts', () => {
  expect(addressOf(undefined)).toBe('unknown');
});
