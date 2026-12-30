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

  expect(targets).toEqual(['migrate', 'worker', 'api']);
  for (const target of targets) {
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
