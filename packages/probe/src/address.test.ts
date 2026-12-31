import { BlockList } from 'node:net';
import { expect, test } from 'vitest';
import { checkAddresses, isLocalhostName, isPublicAddress } from './address.ts';

// The first and last address of every blocked range.
test.each([
  ['0.0.0.0', '0.255.255.255'],
  ['10.0.0.0', '10.255.255.255'],
  ['100.64.0.0', '100.127.255.255'],
  ['127.0.0.0', '127.255.255.255'],
  ['168.63.129.16', '168.63.129.16'],
  ['169.254.0.0', '169.254.255.255'],
  ['172.16.0.0', '172.31.255.255'],
  ['192.0.0.0', '192.0.0.255'],
  ['192.0.2.0', '192.0.2.255'],
  ['192.88.99.0', '192.88.99.255'],
  ['192.168.0.0', '192.168.255.255'],
  ['198.18.0.0', '198.19.255.255'],
  ['198.51.100.0', '198.51.100.255'],
  ['203.0.113.0', '203.0.113.255'],
  ['224.0.0.0', '239.255.255.255'],
  ['240.0.0.0', '255.255.255.255'],
  ['::', '1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
  ['2001::', '2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff'],
  ['2001:db8::', '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff'],
  ['2002::', '2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
  ['3fff::', '3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff'],
  ['4000::', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
])('blocks %s to %s', (first, last) => {
  expect(isPublicAddress(first)).toBe(false);
  expect(isPublicAddress(last)).toBe(false);
});

// The public addresses just before and after those ranges.
test.each([
  '1.0.0.0',
  '9.255.255.255',
  '11.0.0.0',
  '100.63.255.255',
  '100.128.0.0',
  '126.255.255.255',
  '128.0.0.0',
  '168.63.129.15',
  '168.63.129.17',
  '169.253.255.255',
  '169.255.0.0',
  '172.15.255.255',
  '172.32.0.0',
  '191.255.255.255',
  '192.0.1.0',
  '192.0.1.255',
  '192.0.3.0',
  '192.88.98.255',
  '192.88.100.0',
  '192.167.255.255',
  '192.169.0.0',
  '198.17.255.255',
  '198.20.0.0',
  '198.51.99.255',
  '198.51.101.0',
  '203.0.112.255',
  '203.0.114.0',
  '223.255.255.255',
  '2000::',
  '2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
  '2001:200::',
  '2001:db7:ffff:ffff:ffff:ffff:ffff:ffff',
  '2001:db9::',
  '2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
  '2003::',
  '3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
  '3fff:1000::',
  '3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
])('allows %s, next to a blocked range', (ip) => {
  expect(isPublicAddress(ip)).toBe(true);
});

test.each(['8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888'])(
  'allows %s, a real public server',
  (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  },
);

test.each([
  ['169.254.169.254', 'most clouds'],
  ['100.100.100.200', 'Alibaba'],
  ['192.0.0.192', 'Oracle'],
  ['168.63.129.16', 'Azure'],
  ['fd00:ec2::254', 'AWS'],
  ['fd20:ce::254', 'Google'],
])('blocks %s, the metadata of %s', (ip) => {
  expect(isPublicAddress(ip)).toBe(false);
});

// Each holds an IPv4 address. Even a public one is blocked in this form.
test.each([
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '::ffff:169.254.169.254',
  '::ffff:8.8.8.8',
  '::127.0.0.1',
  '64:ff9b::169.254.169.254',
  '64:ff9b:1::7f00:1',
  '2002:7f00:1::',
  '2001:0:7f00:1::1',
])('blocks %s, an IPv4 address inside IPv6', (ip) => {
  expect(isPublicAddress(ip)).toBe(false);
});

test.each(['::1', 'fe80::1', 'fe80::1%eth0', 'fec0::1', 'fc00::1', 'ff02::1'])(
  'blocks %s, which is not public IPv6',
  (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  },
);

test.each(['', 'example.com', 'localhost', '8.8.8', '[::1]', '8.8.8.8:80'])(
  '%j is not an IP, so it is not public',
  (value) => {
    expect(isPublicAddress(value)).toBe(false);
  },
);

test.each(['localhost', 'localhost.', 'app.localhost', 'a.b.localhost.'])(
  '%s is this machine',
  (host) => {
    expect(isLocalhostName(host)).toBe(true);
  },
);

test.each([
  'example.com',
  'localhost.example.com',
  'mylocalhost',
  'localhost.localdomain',
  '.localhost',
])('%s is not a localhost name', (host) => {
  expect(isLocalhostName(host)).toBe(false);
});

test('one address that is not public blocks all of them', () => {
  const all = ['8.8.8.8', '1.1.1.1', '9.9.9.9'];
  expect(checkAddresses(all)).toEqual(all);
  expect(checkAddresses([...all, '10.0.0.5'])).toBeNull();
  expect(checkAddresses(['10.0.0.5', ...all])).toBeNull();
});

test('only loopback addresses can be allowed, and only those in the list', () => {
  const everything = new BlockList();
  everything.addSubnet('0.0.0.0', 0, 'ipv4');
  everything.addSubnet('::', 0, 'ipv6');
  const one = new BlockList();
  one.addAddress('127.0.0.1');

  for (const ip of ['127.0.0.1', '127.9.9.9', '::1']) {
    expect(checkAddresses([ip])).toBeNull();
    expect(checkAddresses([ip], { allowLoopback: everything })).toEqual([ip]);
  }
  for (const ip of [
    '10.0.0.5',
    '169.254.169.254',
    '0.0.0.0',
    'fd00:ec2::254',
  ]) {
    expect(checkAddresses([ip], { allowLoopback: everything })).toBeNull();
  }
  expect(checkAddresses(['127.0.0.1'], { allowLoopback: one })).toEqual([
    '127.0.0.1',
  ]);
  expect(checkAddresses(['127.0.0.2'], { allowLoopback: one })).toBeNull();
  expect(
    checkAddresses(['127.0.0.1', '10.0.0.5'], { allowLoopback: one }),
  ).toBeNull();
});

test.each([
  ['8.8.8.8', '8.8.8.8'],
  ['2606:4700:4700::1111', '2606:4700:4700:0:0:0:0:1111'],
  ['2606:4700:4700::ABCD', '2606:4700:4700::abcd'],
  // The same IPv4 address, if the setting has it as IPv6.
  ['::ffff:8.8.8.8', '8.8.8.8'],
  ['::ffff:808:808', '8.8.8.8'],
])('%s is blocked if our own server has it', (own, ip) => {
  const options = { alsoBlocked: ['9.9.9.9', own] };

  expect(checkAddresses([ip])).toEqual([ip]);
  expect(checkAddresses([ip], options)).toBeNull();
  expect(checkAddresses(['1.1.1.1', ip], options)).toBeNull();
  // Only that one address.
  expect(checkAddresses(['8.8.8.9', '2606:4700:4700::1112'], options)).toEqual([
    '8.8.8.9',
    '2606:4700:4700::1112',
  ]);
});

test.each(['::ffff:8.8.8.8', '::ffff:808:808', '::FFFF:0808:0808'])(
  'our own IPv4 address is blocked as %s too',
  (ip) => {
    expect(checkAddresses([ip], { alsoBlocked: ['8.8.8.8'] })).toBeNull();
  },
);

test('our own address stays blocked if loopback is allowed', () => {
  const allowLoopback = new BlockList();
  allowLoopback.addSubnet('127.0.0.0', 8);

  const options = { allowLoopback, alsoBlocked: ['127.0.0.2'] };
  expect(checkAddresses(['127.0.0.1'], options)).toEqual(['127.0.0.1']);
  expect(checkAddresses(['127.0.0.2'], options)).toBeNull();
});
