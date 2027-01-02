import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

// CI doesn't build the image, so this only reads the files. What Caddy really
// does is tested by "deploy/check-image.sh caddy".

const read = (path: string) =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
/** The settings, one per line, without comments. */
const caddyfile = read('deploy/Caddyfile')
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'));
const stage = read('Dockerfile').split(/^FROM caddy:/m)[1] ?? '';

test.each([
  ['the admin API is off', 'admin', ['admin off']],
  ['only HTTP/1.1 and HTTP/2', 'protocols', ['protocols h1 h2']],
  ['the log leaves out the request', 'request', ['request delete']],
  [
    'HSTS for one day and this name only',
    'header',
    ['header Strict-Transport-Security max-age=86400'],
  ],
  [
    'certificates come only from Let’s Encrypt',
    'acme_ca',
    ['acme_ca {$ACME_CA:https://acme-v02.api.letsencrypt.org/directory}'],
  ],
  // "write" would cut every SSE stream after that time.
  ['no time limit for a whole answer', 'write', []],
  ['a limit for callers who stop reading', 'write_idle', ['write_idle 30s']],
  [
    'port 80 sends everyone to our own name',
    'redir',
    ['redir /* https://vitals.finsphere.site{uri} 308'],
  ],
  // An access log, and certificates from or for anyone else.
  ['one log, which is not an access log', 'log', ['log {']],
  ['no other source of certificates', 'tls', []],
])('%s', (_what, name, lines) => {
  expect(caddyfile.filter((line) => line.split(' ')[0] === name)).toEqual(
    lines,
  );
});

test('the only log is in the global settings', () => {
  // They end where the first address starts.
  const sites = caddyfile.findIndex((line) => line.startsWith('http://'));

  expect(caddyfile[0]).toBe('{');
  expect(sites).toBeGreaterThan(0);
  expect(caddyfile.indexOf('log {')).toBeLessThan(sites);
});

test('the image has no email address, IP or setting of ours', () => {
  for (const text of [caddyfile.join('\n'), stage]) {
    expect(text).not.toMatch(/\S@\S/);
    expect(text).not.toMatch(/(\d{1,3}\.){3}\d{1,3}/);
  }
  expect(caddyfile.filter((line) => /^email\b/.test(line))).toEqual([]);
  // Only this one can be changed from outside.
  expect(caddyfile.join('\n').match(/\{\$\w+/g)).toEqual(['{$ACME_CA']);
  expect(stage).not.toMatch(/^(ENV|ARG)\b/m);
});

test('the build checks the Caddyfile, as a normal user', () => {
  const steps = stage.match(/^(COPY|USER|RUN|CMD|ENTRYPOINT)\b.*/gm)?.slice(1);

  expect(steps).toEqual([
    'COPY deploy/Caddyfile /etc/caddy/Caddyfile',
    'USER caddy',
    'RUN --network=none caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile',
  ]);
});
