import { describe, expect, test } from 'vitest';
import {
  isPublicTarget,
  normalizeTarget,
  parseTarget,
  targetHost,
} from './target.ts';

// Each type's way of writing the same host.
const forms = [
  { type: 'http', wrap: (host: string) => `http://${host}/` },
  { type: 'tls', wrap: (host: string) => host },
  { type: 'dns', wrap: (host: string) => host },
  { type: 'tcp', wrap: (host: string) => `${host}:80` },
] as const;

describe.each(forms)('$type hostnames', ({ type, wrap }) => {
  test.each([
    ['Example.COM', 'example.com'],
    ['bücher.example', 'xn--bcher-kva.example'],
    ['127.0.0.1', '127.0.0.1'],
    ['127.1', '127.0.0.1'],
    ['2130706433', '127.0.0.1'],
    ['0x7f.1', '127.0.0.1'],
    ['0177.0.0.1', '127.0.0.1'],
    ['[::1]', '::1'],
    ['[0:0:0:0:0:0:0:1]', '::1'],
  ])('%s becomes %s', (written, host) => {
    expect(parseTarget(type, wrap(written))?.host).toBe(host);
  });

  test.each(['', 'a b', '1.2.3.999', '::1', '[::1', 'user@example.com'])(
    'rejects %j',
    (written) => {
      expect(parseTarget(type, wrap(written))).toBeNull();
    },
  );
});

test.each([
  ['http://example.com', 80, false, '/'],
  ['https://example.com', 443, true, '/'],
  ['https://example.com:8443/health?full=1#top', 8443, true, '/health?full=1'],
])('reads the port and path of %s', (url, port, secure, path) => {
  expect(parseTarget('http', url)).toEqual({
    host: 'example.com',
    port,
    secure,
    path,
  });
});

test.each([
  'example.com',
  'ftp://example.com',
  'https://user:secret@example.com',
  'https://user@example.com',
  'https://:secret@example.com',
  'http://example.com:0',
  'http://example.com:65536',
])('rejects the http target %s', (url) => {
  expect(parseTarget('http', url)).toBeNull();
});

test('tls uses port 443 unless another is given', () => {
  const expected = { host: 'example.com', secure: true, path: null };
  expect(parseTarget('tls', 'example.com')).toEqual({ ...expected, port: 443 });
  expect(parseTarget('tls', 'example.com:993')).toEqual({
    ...expected,
    port: 993,
  });
});

test('tcp needs a port', () => {
  expect(parseTarget('tcp', 'example.com')).toBeNull();
  expect(parseTarget('tcp', '[::1]:5432')).toEqual({
    host: '::1',
    port: 5432,
    secure: false,
    path: null,
  });
});

test('dns takes no port', () => {
  expect(parseTarget('dns', 'example.com:53')).toBeNull();
  expect(parseTarget('dns', 'example.com')).toEqual({
    host: 'example.com',
    port: null,
    secure: false,
    path: null,
  });
});

test.each([
  'example.com:0',
  'example.com:65536',
  'example.com:',
  'example.com:abc',
  'https://example.com',
  'example.com/path:80',
  'example.com?x:80',
  'example.com#x:80',
  'example.com\\x:80',
  'exam\tple.com:80',
])('tls and tcp reject %j', (target) => {
  expect(parseTarget('tls', target)).toBeNull();
  expect(parseTarget('tcp', target)).toBeNull();
});

test.each([
  ['http', 'https://Example.com:8443/path?x=1'],
  ['http', 'http://example.com./'],
  ['tls', 'EXAMPLE.com'],
  ['dns', 'example.com'],
  ['tcp', 'example.com:22'],
] as const)('the host of a %s target %s is example.com', (type, target) => {
  expect(targetHost(type, target)).toBe('example.com');
});

test('different ways to write an IP are one host', () => {
  expect(targetHost('http', 'http://127.1/')).toBe('127.0.0.1');
  expect(targetHost('tcp', '2130706433:80')).toBe('127.0.0.1');
});

test('an invalid target has no host', () => {
  expect(targetHost('http', 'not a url')).toBeNull();
});

test.each([
  ['http', 'HTTPS://Example.com:443#top', 'https://example.com/'],
  ['http', 'http://example.com/a b?q=1#x', 'http://example.com/a%20b?q=1'],
  ['tls', 'Example.com', 'example.com:443'],
  ['tls', 'example.com:8443', 'example.com:8443'],
  ['dns', 'bücher.example', 'xn--bcher-kva.example'],
  ['tcp', '[2606:4700::0:1111]:053', '[2606:4700::1111]:53'],
  ['tcp', 'example.com\0:80', 'example.com:80'],
  ['dns', 'example.com\0', 'example.com'],
  ['tcp', 'example.com', null],
] as const)('a %s target %j is written as %j', (type, target, written) => {
  expect(normalizeTarget(type, target)).toBe(written);
  if (written) expect(normalizeTarget(type, written)).toBe(written);
});

describe.each(forms)('$type targets', ({ type, wrap }) => {
  test.each([
    ...['127.0.0.1', '127.1', '127.0.0.1.', '2130706433', '0x7f.1'],
    ...['0177.0.0.1', '10.0.0.5', '169.254.169.254', '[::1]', '[fd00::1]'],
    ...['[::ffff:10.0.0.5]', 'localhost', 'LOCALHOST.', 'app.localhost'],
    'not a host',
  ])('%s is not public', (host) => {
    expect(isPublicTarget(type, wrap(host))).toBe(false);
  });

  test.each(['1.1.1.1', '[2606:4700::1111]', 'example.com', 'localhost.com'])(
    '%s may be public',
    (host) => {
      expect(isPublicTarget(type, wrap(host))).toBe(true);
    },
  );
});
