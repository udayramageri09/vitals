import { expect, test } from 'vitest';
import { downMessage, upMessage } from './message.ts';

const site = { name: 'My shop', host: 'shop.test' };
const openedAt = new Date('2026-12-26T14:02:05.678Z');
const opened = { openedAt, cause: 'tcp_timeout', flapping: false };
const after = (seconds: number) =>
  new Date(openedAt.getTime() + seconds * 1000);

test('says what is down, why and since when', () => {
  expect(downMessage(site, opened)).toBe(
    'DOWN: My shop (shop.test)\n' +
      'Reason: connecting took too long\n' +
      'Since: 2026-12-26 14:02:05 UTC',
  );
});

test('says that a flapping site gets no more messages for now', () => {
  const text = downMessage(site, { ...opened, flapping: true });

  expect(text).toMatch(/^DOWN AGAIN: My shop/);
  expect(text).toContain('stayed up for 10 minutes');
});

test('says how long the outage lasted', () => {
  expect(upMessage(site, { openedAt, closedAt: after(252) })).toBe(
    'BACK UP: My shop (shop.test)\n' +
      'The outage lasted 4 min 12 s.\n' +
      'From: 2026-12-26 14:02:05 UTC\n' +
      'To: 2026-12-26 14:06:17 UTC',
  );
});

test.each([
  [0, '0 s'],
  [59, '59 s'],
  [60, '1 min'],
  [3605, '1 h 5 s'],
  [90_061, '1 d 1 h'],
])('%i seconds are written as %s', (seconds, text) => {
  const closed = { openedAt, closedAt: after(seconds) };
  expect(upMessage(site, closed)).toContain(`lasted ${text}.`);
});

// It must be true for a private target and for a redirect to one.
test('says that a blocked address is not checked', () => {
  expect(downMessage(site, { ...opened, cause: 'blocked_address' })).toContain(
    'Reason: the site leads to an address that is not public, so Vitals does not check it\n',
  );
});

test('a reason without a text is shown as it is', () => {
  expect(downMessage(site, { ...opened, cause: 'new_reason' })).toContain(
    'Reason: new_reason\n',
  );
});

test('a target without a host is left out', () => {
  expect(downMessage({ ...site, host: null }, opened)).toMatch(
    /^DOWN: My shop\n/,
  );
});

test('a name with line breaks stays on one line', () => {
  const name = ' My\r\nshop\t\u0000 BACK UP\n';
  expect(downMessage({ ...site, name }, opened).split('\n')[0]).toBe(
    'DOWN: My shop BACK UP (shop.test)',
  );
});

test.each([
  ['letters', 'a'],
  ['emoji, which count as two', '😀'],
])('a very long name of %s is shortened', (_name, character) => {
  const long = {
    name: character.repeat(100_000),
    host: 'h'.repeat(5000),
  };
  const cause = 'c'.repeat(5000);

  for (const text of [
    downMessage(long, { openedAt, cause, flapping: true }),
    upMessage(long, { openedAt, closedAt: after(1e9) }),
  ]) {
    expect(text.length).toBeLessThan(1000);
    expect(text).toContain(`: ${character.repeat(99)}… (`);
    // Half an emoji would make the text invalid.
    expect(text.isWellFormed()).toBe(true);
  }
});

test('a name of 100 characters is not shortened', () => {
  const name = 'a'.repeat(100);
  expect(downMessage({ ...site, name }, opened)).toContain(`: ${name} (`);
});
