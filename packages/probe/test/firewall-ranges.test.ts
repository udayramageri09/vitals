import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const read = (path: string) =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const guard = read('packages/probe/src/address.ts');
const firewall = read('deploy/firewall.nft');

/** The ranges of one list in address.ts, such as 10.0.0.0/8. */
function guardRanges(list: string, code = guard): string[] {
  const body = new RegExp(
    `const ${list} = listOf\\([^[]*\\[(.*?)\\n?\\]\\);`,
    's',
  );
  const found = body.exec(code)?.[1] ?? '';
  return [...found.matchAll(/^[^/\n]*?\['([^']+)', (\d+)\]/gm)]
    .map(([, network, prefix]) => `${network}/${prefix}`)
    .sort();
}

/** The ranges of one set in firewall.nft, without the comments. */
function firewallRanges(set: string, code = firewall): string[] {
  const body = new RegExp(`set ${set} \\{.*?elements = \\{(.*?)\\}`, 's');
  const found = body.exec(code.replace(/#.*/g, ''))?.[1] ?? '';
  return found
    .split(',')
    .map((range) => range.trim())
    .filter((range) => range !== '')
    .sort();
}

/** Everything outside 2000::/3, the only range that the guard allows. */
const notPublicIPv6 = ['::/3', '4000::/2', '8000::/1'];

test('the firewall blocks the same IPv4 ranges as the guard', () => {
  expect(guardRanges('blockedIPv4')).toHaveLength(16);
  expect(firewallRanges('blocked4')).toEqual(guardRanges('blockedIPv4'));
});

test('the firewall blocks the same IPv6 ranges as the guard', () => {
  expect(guardRanges('publicIPv6')).toEqual(['2000::/3']);
  expect(guardRanges('blockedIPv6')).toHaveLength(4);
  expect(firewallRanges('blocked6')).toEqual(
    [...guardRanges('blockedIPv6'), ...notPublicIPv6].sort(),
  );
});

test.each([
  ...firewallRanges('blocked4').map((range) => ['blocked4', range] as const),
  ...firewallRanges('blocked6').map((range) => ['blocked6', range] as const),
])('a firewall whose %s has no %s is noticed', (set, range) => {
  const line = new RegExp(`^ *${range.replaceAll('.', '\\.')},?\\n`, 'm');
  const changed = firewall.replace(line, '');

  expect(changed).not.toBe(firewall);
  expect(firewallRanges(set, changed)).not.toContain(range);
  expect(firewallRanges(set, changed)).not.toEqual(firewallRanges(set));
});

test('the firewall never deletes the rules of others', () => {
  const code = firewall.replace(/#.*/g, '');

  expect(code).not.toMatch(/\bflush\b/);
  expect(
    [...code.matchAll(/\btable .*/g)].map(([line]) => line.trim()),
  ).toEqual(['table inet vitals', 'table inet vitals', 'table inet vitals {']);
  expect(code).not.toMatch(/\b[io]if\b/); // Fails if the bridge doesn't exist.
});
