import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

/** Returns the one Postgres image in a YAML file, such as postgres:18.7. */
function postgresImage(yaml: string): string {
  const images = [...yaml.matchAll(/^\s*image:\s*['"]?(postgres:[^\s'"]+)/gm)];
  const image = images[0]?.[1];
  if (!image || images.length > 1) {
    throw new Error(`Expected one postgres image, found ${images.length}.`);
  }
  return image;
}

function readRepoFile(path: string): string {
  return readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
}

test('CI uses the same Postgres image as Compose', () => {
  const compose = postgresImage(readRepoFile('docker-compose.yml'));
  const ci = postgresImage(readRepoFile('.github/workflows/ci.yml'));

  expect(ci).toBe(compose);
});

test.each([
  ['no image at all', 'services:\n'],
  ['only another image', '    image: redis:8.12-alpine\n'],
  ['a commented-out image', '    # image: postgres:18.7-alpine\n'],
  ['two images', 'image: postgres:18.7\nimage: postgres:17\n'],
])('the image check fails on %s', (_case, yaml) => {
  expect(() => postgresImage(yaml)).toThrow('Expected one postgres image');
});
