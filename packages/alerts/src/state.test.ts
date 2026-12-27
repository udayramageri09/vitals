import { expect, test } from 'vitest';
import {
  INITIAL_STATE,
  recheckAt,
  step,
  type AlertEvent,
  type AlertState,
  type Result,
} from './state.ts';

const START = Date.parse('2026-12-26T10:00:00Z');
const at = (seconds: number) => new Date(START + seconds * 1000);

/** A check that starts on time and takes 100 ms. */
function result(seconds: number, reason: string | null = null): Result {
  return {
    scheduledAt: at(seconds),
    startedAt: at(seconds),
    totalMs: 100,
    ok: reason === null,
    failureReason: reason,
  };
}
const up = (seconds: number) => result(seconds);
const down = (seconds: number, reason = 'tcp_timeout') =>
  result(seconds, reason);

function apply(results: Result[], from: AlertState = INITIAL_STATE) {
  let state = from;
  const events: AlertEvent[] = [];
  for (const one of results) {
    const next = step(state, one);
    state = next.state;
    if (next.event) events.push(next.event);
  }
  return { state, events };
}

/** Checks a site every 30 s, and again whenever recheckAt() asks for it. */
function simulate(minutes: number, isUp: (seconds: number) => boolean) {
  const due = Array.from({ length: minutes * 2 }, (_, i) => START + i * 30_000);
  let state: AlertState = INITIAL_STATE;
  const events: AlertEvent[] = [];
  while (due.length > 0) {
    due.sort((a, b) => a - b);
    const seconds = (due.shift()! - START) / 1000;
    const one = isUp(seconds) ? up(seconds) : down(seconds);
    const next = step(state, one);
    state = next.state;
    if (next.event) events.push(next.event);
    const again = recheckAt(state, one);
    // The simulation ends on time, even if a re-check is due after it.
    if (again && again < at(minutes * 60)) due.push(again.getTime());
  }
  return { state, events };
}

test('a site that stays up causes no events', () => {
  const { state, events } = apply([up(0), up(30), up(60)]);

  expect(state).toEqual({
    ...INITIAL_STATE,
    lastScheduledAt: at(60),
    wasUp: true,
  });
  expect(events).toEqual([]);
});

test('one blip causes no alert', () => {
  const { state, events } = apply([up(0), down(30), up(35), up(60)]);

  expect(state).toEqual({
    ...INITIAL_STATE,
    lastScheduledAt: at(60),
    wasUp: true,
  });
  expect(events).toEqual([]);
});

test('a real outage causes one alert, however long it lasts', () => {
  const failures = Array.from({ length: 100 }, (_, i) => down(30 + i * 30));

  const { state, events } = apply([up(0), ...failures]);

  expect(state.status).toBe('down');
  expect(events).toEqual([
    {
      type: 'opened',
      openedAt: at(30),
      cause: 'tcp_timeout',
      flapping: false,
    },
  ]);
});

test('the incident keeps the time and reason of the first failure', () => {
  const { events } = apply([
    down(0, 'cert_expired'),
    down(5, 'tls_timeout'),
    down(30, 'http_status'),
  ]);

  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ openedAt: at(0), cause: 'cert_expired' });
});

test('the incident starts when the first check started, not when it was due', () => {
  const late = { ...down(0), startedAt: at(20) };

  const { events } = apply([late, down(30)]);

  expect(events[0]).toMatchObject({ openedAt: at(20) });
});

test('recovery causes one event, at the first success', () => {
  const { state, events } = apply([
    down(0),
    down(5),
    up(30),
    up(35),
    up(60),
    up(90),
  ]);

  expect(state).toEqual({
    ...INITIAL_STATE,
    lastScheduledAt: at(90),
    lastClosedAt: at(30),
    wasUp: true,
  });
  expect(events.slice(1)).toEqual([{ type: 'closed', closedAt: at(30) }]);
});

test('one success during an outage changes nothing for the user', () => {
  const { state, events } = apply([down(0), down(5), up(30), down(35), up(60)]);

  expect(state).toMatchObject({ status: 'recovering', since: at(60) });
  expect(events).toHaveLength(1);
});

test('a repeated result changes nothing', () => {
  const { state } = apply([up(0), down(30)]);

  const repeated = step(state, down(30));

  expect(repeated.event).toBeNull();
  expect(repeated.state).toBe(state);
});

test.each([
  ['failure after a newer success', [up(60)], down(30)],
  ['success after a newer outage', [down(60), down(65)], up(30)],
  ['failure after a newer first failure', [down(60)], down(30)],
])('an older result is ignored: %s', (_name, newer, older) => {
  const { state } = apply(newer);

  expect(step(state, older)).toEqual({ state, event: null });
});

test('two failures 2 minutes apart are an outage', () => {
  expect(apply([down(0), down(120)]).events).toHaveLength(1);
});

test('failures further apart are not in a row, so the first starts again', () => {
  const { state, events } = apply([down(0), down(121, 'dns_timeout')]);

  expect(events).toEqual([]);
  expect(state).toMatchObject({
    status: 'suspect',
    since: at(121),
    reason: 'dns_timeout',
  });
});

test('an outage goes on when there are no results for a while', () => {
  const { state, events } = apply([down(0), down(5), down(7200)]);

  expect(state.status).toBe('down');
  expect(events).toHaveLength(1);
});

test('a second outage within 30 minutes is marked as flapping', () => {
  const first = [down(0), down(5), up(30), up(35)];
  const secondsAfterClosing = 30 * 60;

  const soon = 30 + secondsAfterClosing - 1;
  expect(apply([...first, down(soon), down(soon + 5)]).events[2]).toMatchObject(
    { type: 'opened', flapping: true },
  );

  const later = 30 + secondsAfterClosing;
  expect(
    apply([...first, down(later), down(later + 5)]).events[2],
  ).toMatchObject({ type: 'opened', flapping: false });
});

test('a flapping site must stay up for 10 minutes', () => {
  const flapping = [down(0), down(5), up(30), up(35), down(60), down(65)];

  const waiting = apply([...flapping, up(90), up(120), up(689)]);
  expect(waiting.state.status).toBe('recovering');
  expect(waiting.events).toHaveLength(3);

  const { state, events } = apply([up(690)], waiting.state);
  expect(events).toEqual([{ type: 'closed', closedAt: at(90) }]);
  expect(state).toMatchObject({ status: 'up', flapping: false });
});

test('a failure starts the 10 minutes again', () => {
  const { state } = apply([
    ...[down(0), down(5), up(30), up(35), down(60), down(65)],
    ...[up(90), down(600), up(630), up(700)],
  ]);

  expect(state).toMatchObject({ status: 'recovering', since: at(630) });
});

test('an hour of flapping causes 3 events, and one more once it is stable', () => {
  // Down for a minute, up for a minute, and so on. Stable after an hour.
  const isUp = (seconds: number) =>
    seconds >= 3600 || Math.floor(seconds / 60) % 2 === 1;

  const hour = simulate(60, isUp);
  expect(hour.events.map(({ type }) => type)).toEqual([
    'opened',
    'closed',
    'opened',
  ]);

  const { state, events } = simulate(90, isUp);
  expect(events.map(({ type }) => type)).toEqual([
    ...['opened', 'closed', 'opened', 'closed'],
  ]);
  expect(state.status).toBe('up');
});

test('failures that alternate with successes never cause an alert', () => {
  let checks = 0;
  const { events } = simulate(60, () => checks++ % 2 === 0);

  expect(events).toEqual([]);
});

test('with the re-check, an outage is found 5 seconds after its first failure', () => {
  const failure = down(30);
  const { state } = apply([up(0), failure]);

  const again = recheckAt(state, failure)!;

  // The first check took 100 ms.
  expect(again).toEqual(at(35.1));
  const { events } = apply([down((again.getTime() - START) / 1000)], state);
  expect(events).toHaveLength(1);
});

test('the first success during an outage also asks for a re-check', () => {
  const success = up(30);
  const { state } = apply([down(0), down(5), success]);

  expect(recheckAt(state, success)).toEqual(at(35.1));
});

test('a flapping site is checked again after 10 minutes', () => {
  const success = up(90);
  const { state } = apply([
    ...[down(0), down(5), up(30), up(35), down(60), down(65)],
    success,
  ]);

  const again = recheckAt(state, success)!;

  // Late enough for the 10 minutes, and not on a whole second.
  expect(again).toEqual(at(690.001));
  const { events } = apply([up((again.getTime() - START) / 1000)], state);
  expect(events).toEqual([{ type: 'closed', closedAt: at(90) }]);
});

test('a re-check is never due on a whole second', () => {
  const failure = { ...down(30), totalMs: 1000 };
  const { state } = apply([failure]);

  expect(recheckAt(state, failure)).toEqual(at(36.001));
});

test('a repeated job asks for the same re-check', () => {
  const failure = down(30);
  const { state } = apply([failure]);

  const repeated = step(state, failure);

  expect(recheckAt(repeated.state, failure)).toEqual(recheckAt(state, failure));
});

test.each([
  ['nothing changed', [up(0), up(30)]],
  ['the outage is confirmed', [down(0), down(5)]],
  ['the outage goes on', [down(0), down(5), down(30)]],
  ['it was only a blip', [down(0), up(5)]],
  ['the recovery is confirmed', [down(0), down(5), up(30), up(35)]],
])('no re-check when %s', (_name, results) => {
  const { state } = apply(results);

  expect(recheckAt(state, results.at(-1)!)).toBeNull();
});

test('an older result asks for no re-check', () => {
  const { state } = apply([down(60)]);

  expect(recheckAt(state, down(30))).toBeNull();
});

const blocked = (seconds: number) => result(seconds, 'blocked_address');

test('a monitor that was always blocked has no event and no re-check', () => {
  const all = Array.from({ length: 100 }, (_, i) => blocked(i * 30));
  let state: AlertState = INITIAL_STATE;
  for (const one of all) {
    const next = step(state, one);
    state = next.state;
    expect(next.event).toBeNull();
    expect(recheckAt(state, one)).toBeNull();
  }

  expect(state).toEqual({ ...INITIAL_STATE, lastScheduledAt: at(99 * 30) });
});

test.each([
  ['before', [blocked(0), down(30)]],
  ['after', [down(0), blocked(5), blocked(30)]],
])(
  'a blocked check %s a failure is not the second failure, if it never worked',
  (_name, results) => {
    const { state, events } = apply(results);

    expect(events).toEqual([]);
    expect(state).toMatchObject({ status: 'suspect', reason: 'tcp_timeout' });
    expect(
      recheckAt(apply([down(0), blocked(5)]).state, blocked(5)),
    ).toBeNull();
  },
);

test.each([
  'tcp_timeout',
  'connection_refused',
  'dns_not_found',
  'http_status',
])('a new site that fails with %s still alerts', (reason) => {
  const first = down(0, reason);
  expect(recheckAt(apply([first]).state, first)).toEqual(at(5.1));

  const { events } = apply([first, down(5, reason)]);

  expect(events).toMatchObject([{ type: 'opened', cause: reason }]);
});

test('real failures of a new site alert, also with a blocked check in between', () => {
  const { events } = apply([down(0), blocked(5), down(30)]);

  expect(events).toMatchObject([
    { type: 'opened', openedAt: at(0), cause: 'tcp_timeout' },
  ]);
});

test('a site that worked once and is then blocked has an outage', () => {
  // The success was long ago, and a real outage came in between.
  const before = [up(0), down(30), down(35), up(60), up(65)];
  const { state, events } = apply([...before, blocked(7200)]);
  expect(events).toHaveLength(2);
  expect(state).toMatchObject({ status: 'suspect', reason: 'blocked_address' });
  expect(recheckAt(state, blocked(7200))).toEqual(at(7205.1));

  expect(apply([blocked(7205)], state).events).toMatchObject([
    { type: 'opened', openedAt: at(7200), cause: 'blocked_address' },
  ]);
});

test.each([
  ['never worked', [down(0), down(5)]],
  ['worked before', [up(0), down(30), down(35)]],
  ['was about to recover', [down(0), down(5), up(30)]],
])('blocked checks never close an open incident: %s', (_name, results) => {
  const before = apply(results);
  expect(before.events).toHaveLength(1);

  const after = apply([blocked(60), blocked(90), blocked(120)], before.state);

  expect(after.events).toEqual([]);
  expect(after.state.status).toBe('down');
});

test('a blocked check does not count as a success', () => {
  const { state } = apply([blocked(0), blocked(30)]);
  expect(state.wasUp).toBe(false);
  expect(apply([down(60), down(65), up(90)], state).state.wasUp).toBe(true);
});

test('step does not change its input', () => {
  const state = Object.freeze({ ...INITIAL_STATE });

  step(state, down(0));

  expect(state).toEqual(INITIAL_STATE);
});
