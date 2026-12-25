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
  'CI uses the same %s image as Compose',
  (service) => {
    const compose = imageOf(service, readRepoFile('docker-compose.yml'));
    const ci = imageOf(service, readRepoFile('.github/workflows/ci.yml'));

    expect(ci).toBe(compose);
  },
);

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
