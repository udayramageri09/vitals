import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

/** Returns the one image of a service in a YAML file, such as redis:8.12. */
function imageOf(service: string, yaml: string): string {
  const images = [...yaml.matchAll(/^\s*image:\s*['"]?([^\s'"]+)/gm)]
    .map((match) => match[1])
    .filter((image) => image?.startsWith(`${service}:`));
  const image = images[0];
  if (!image || images.length > 1) {
    throw new Error(`Expected one ${service} image, found ${images.length}.`);
  }
  return image;
}

function readRepoFile(path: string): string {
  return readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
}

test.each(['postgres', 'redis'])(
  'CI and production use the same %s image as development',
  (service) => {
    const development = imageOf(service, readRepoFile('docker-compose.yml'));
    const ci = imageOf(service, readRepoFile('.github/workflows/ci.yml'));
    const production = imageOf(service, readRepoFile('deploy/compose.yml'));

    expect(ci).toBe(development);
    expect(production).toBe(development);
  },
);

test('the production images use the Node version in .nvmrc', () => {
  const dockerfile = readRepoFile('Dockerfile');
  const versions = [...dockerfile.matchAll(/^FROM node:([\d.]+)/gm)].map(
    (match) => match[1],
  );

  expect(versions).toEqual([readRepoFile('.nvmrc').trim()]);
});

/** The Caddy version of a Dockerfile. It fails unless that is an exact one. */
function caddyVersion(dockerfile: string): string {
  const images = [...dockerfile.matchAll(/^FROM caddy\S*/gm)].map(String);
  const version = /^FROM caddy:(\d+\.\d+\.\d+)-alpine$/.exec(
    images[0] ?? '',
  )?.[1];
  if (!version || images.length > 1) {
    throw new Error(`Expected one exact Caddy version: ${images.join(', ')}`);
  }
  return version;
}

test('the Caddy image has an exact version', () => {
  // Change it here too, after deploy/check-image.sh caddy has passed.
  expect(caddyVersion(readRepoFile('Dockerfile'))).toBe('2.11.9');
});

test.each([
  ['no Caddy', 'FROM node:26.15.1-slim AS base\n'],
  ['no version', 'FROM caddy AS caddy\n'],
  ['only "alpine"', 'FROM caddy:alpine AS caddy\n'],
  ['only a main version', 'FROM caddy:2-alpine AS caddy\n'],
  ['no last number', 'FROM caddy:2.11-alpine AS caddy\n'],
  ['a test version', 'FROM caddy:2.11.9-beta.1-alpine AS caddy\n'],
  [
    'two versions',
    'FROM caddy:2.11.9-alpine AS a\nFROM caddy:2.11.8-alpine AS b\n',
  ],
])('the Caddy check fails on %s', (_case, dockerfile) => {
  expect(() => caddyVersion(dockerfile)).toThrow(
    'Expected one exact Caddy version',
  );
});

test('production publishes no ports', () => {
  const compose = readRepoFile('deploy/compose.yml');

  expect(compose).not.toMatch(/^\s*['"]?(ports|network_mode)['"]?\s*:/m);
});

test('production has one image for each app that runs', () => {
  const targets = [
    ...readRepoFile('Dockerfile').matchAll(/^FROM \S+ AS (\S+)/gm),
  ]
    .map((match) => match[1])
    .filter((name) => name !== 'base');
  const compose = readRepoFile('deploy/compose.yml');

  expect(targets).toEqual(['migrate', 'worker', 'api', 'caddy']);
  // Nothing runs the image "caddy" yet.
  for (const target of targets.filter((name) => name !== 'caddy')) {
    expect(compose).toMatch(
      new RegExp(
        `image: vitals-${target}\n\\s+build:\n.*\n\\s+target: ${target}\n`,
      ),
    );
  }
});

test.each([
  ['no image at all', 'services:\n'],
  ['only another image', '    image: redis:8.12-alpine\n'],
  ['a commented-out image', '    # image: postgres:18.7-alpine\n'],
  ['two images', 'image: postgres:18.7\nimage: postgres:17\n'],
])('the image check fails on %s', (_case, yaml) => {
  expect(() => imageOf('postgres', yaml)).toThrow(
    'Expected one postgres image',
  );
});
