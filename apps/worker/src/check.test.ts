import { INITIAL_STATE, type AlertState } from '@vitals/alerts';
import type { CheckResult } from '@vitals/db';
import type { ProbeResult } from '@vitals/probe';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { JOB_MS } from './check-worker.ts';
import { LONGEST_CHECK_MS, runCheck, type CheckParts } from './check.ts';
import type { CheckState } from './results.ts';

const now = new Date('2026-12-25T10:00:00Z');
const minutesAgo = (minutes: number) => ({
  monitorId: 7,
  scheduledAt: new Date(now.getTime() - minutes * 60_000),
});
const run = minutesAgo(0);

const down: ProbeResult = {
  startedAt: now,
  ok: false,
  failureReason: 'connection_refused',
  totalMs: 12,
  dnsMs: 5,
  tcpMs: 7,
  tlsMs: null,
  ttfbMs: null,
  statusCode: null,
  certExpiresAt: null,
};
const row: CheckResult = {
  ...run,
  ...down,
  isRecheck: false,
  targetVersion: 3,
};

const ready = (intervalSeconds = 60): CheckState => ({
  state: 'ready',
  target: {
    type: 'http',
    target: 'http://Example.com/',
    timeoutMs: 10_000,
    intervalSeconds,
    targetVersion: 3,
  },
});
// As the driver reports it when Postgres stops replying.
const noReply = () => new Error('Query read timeout');
const never = () => new Promise<never>(() => {});

let calls: string[];
let stop: AbortController;

beforeEach(() => {
  vi.useFakeTimers({ now });
  calls = [];
  stop = new AbortController();
});
afterEach(() => void vi.useRealTimers());

/** Parts that all work. Each call is noted, to check the order. */
function parts(changes: Partial<CheckParts> = {}) {
  const all = {
    read: () => Promise.resolve(ready()),
    probe: () => Promise.resolve(down),
    isOnline: () => Promise.resolve(true),
    save: () => Promise.resolve(row),
    publish: () => Promise.resolve(),
    apply: () => Promise.resolve(null),
    queueRecheck: () => Promise.resolve(),
    hosts: {
      take: () => Promise.resolve('slot'),
      release: () => Promise.resolve(),
    },
    onProbe: () => {},
    log: { info: vi.fn(), error: vi.fn() },
    ...changes,
  };
  const note = <A extends unknown[], R>(
    name: string,
    call: (...args: A) => R,
  ) =>
    vi.fn((...args: A) => {
      calls.push(name);
      return call(...args);
    });
  return {
    read: note('read', all.read),
    probe: note('probe', all.probe),
    isOnline: note('isOnline', all.isOnline),
    save: note('save', all.save),
    publish: note('publish', all.publish),
    apply: note('apply', all.apply),
    queueRecheck: note('queueRecheck', all.queueRecheck),
    hosts: {
      take: note('take', all.hosts.take),
      release: note('release', all.hosts.release),
    },
    onProbe: note('onProbe', all.onProbe),
    log: all.log,
  };
}

const check = (p: CheckParts, r = run) => runCheck(r, p, stop.signal);

test('a site that is down is saved and published', async () => {
  const p = parts();

  expect(await check(p)).toBe('saved');

  // The slot is given back before saving, which can take much longer.
  expect(calls).toEqual([
    'read',
    'take',
    'onProbe',
    'probe',
    'release',
    'isOnline',
    'save',
    'publish',
    'apply',
  ]);
  expect(p.apply).toHaveBeenCalledWith(run);
  expect(p.probe).toHaveBeenCalledWith({
    type: 'http',
    target: 'http://Example.com/',
    timeoutMs: 10_000,
  });
  expect(p.hosts.take).toHaveBeenCalledWith('example.com');
  expect(p.hosts.release).toHaveBeenCalledWith('example.com', 'slot');
  expect(p.publish).toHaveBeenCalledWith(row);
});

test('if saving fails twice, the same result is saved without a new probe', async () => {
  const save = vi
    .fn<CheckParts['save']>()
    .mockRejectedValueOnce(noReply())
    .mockRejectedValueOnce(noReply())
    .mockResolvedValue(row);
  const p = parts({ save });

  const outcome = check(p);
  await vi.advanceTimersByTimeAsync(3000);

  expect(await outcome).toBe('saved');
  expect(p.probe).toHaveBeenCalledTimes(1);
  expect(save.mock.calls).toEqual([
    [run, down, 3],
    [run, down, 3],
    [run, down, 3],
  ]);
  expect(p.publish).toHaveBeenCalledTimes(1);
});

test('gives up saving after 30 s, and publishes nothing', async () => {
  const p = parts({ save: () => Promise.reject(noReply()) });

  const failed = expect(check(p)).rejects.toThrow('Query read timeout');
  await vi.advanceTimersByTimeAsync(30_000);

  await failed;
  expect(p.probe).toHaveBeenCalledTimes(1);
  expect(p.publish).not.toHaveBeenCalled();
});

test('a row that Postgres refuses is not tried again', async () => {
  const refused = Object.assign(new Error('violates check constraint'), {
    code: 'P2039',
  });
  const p = parts({ save: () => Promise.reject(refused) });

  await expect(check(p)).rejects.toThrow(refused);
  expect(p.save).toHaveBeenCalledTimes(1);
});

test.each([
  ['fails', () => Promise.reject(new Error('Redis is down'))],
  ['hangs', never],
])('if publishing %s, the check still counts as saved', async (_, publish) => {
  const p = parts({ publish });

  const outcome = check(p);
  await vi.advanceTimersByTimeAsync(5000);

  expect(await outcome).toBe('saved');
  expect(p.log.error).toHaveBeenCalledWith(
    expect.stringContaining('monitor 7 saved but not published'),
  );
});

test('a run that is already saved is published without a probe', async () => {
  const p = parts({ read: () => Promise.resolve({ state: 'saved', row }) });

  // However old it is.
  expect(await check(p, minutesAgo(600))).toBe('already_saved');
  expect(calls).toEqual(['read', 'publish', 'apply']);
  expect(p.publish).toHaveBeenCalledWith(row);
});

test.each(['paused', 'deleted', 'state_changed'] as const)(
  'nothing is probed if the answer is "%s"',
  async (state) => {
    const p = parts({ read: () => Promise.resolve({ state }) });

    expect(await check(p)).toBe(state);
    expect(calls).toEqual(['read']);
  },
);

test('a monitor deleted during the check publishes nothing', async () => {
  const p = parts({ save: () => Promise.resolve(null) });

  expect(await check(p)).toBe('deleted');
  expect(p.publish).not.toHaveBeenCalled();
  expect(p.apply).not.toHaveBeenCalled();
});

test.each([
  ['a new result', 'ready', 'refuses', () => Promise.reject(noReply())],
  ['a new result', 'ready', 'hangs', never],
  ['a saved result', 'saved', 'refuses', () => Promise.reject(noReply())],
] as const)(
  'if applying %s (%s) fails because Postgres %s, the job is done again',
  async (_name, state, _how, apply) => {
    const p = parts({
      read: () => Promise.resolve(state === 'saved' ? { state, row } : ready()),
      apply,
    });

    const outcome = check(p);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await outcome).toBe('database_down');
    expect(p.publish).toHaveBeenCalledTimes(1);
    expect(p.apply).toHaveBeenCalledTimes(1);
  },
);

test('a bug while applying fails the check, but the result is published', async () => {
  const p = parts({ apply: () => Promise.reject(new TypeError('a bug')) });

  await expect(check(p)).rejects.toThrow('a bug');
  expect(p.publish).toHaveBeenCalledTimes(1);
});

test('a failure while vitals is offline is not saved', async () => {
  const p = parts({ isOnline: () => Promise.resolve(false) });

  expect(await check(p)).toBe('vitals_offline');
  // The slot is free before the online test, which can take seconds.
  expect(calls).toEqual([
    ...['read', 'take', 'onProbe', 'probe', 'release', 'isOnline'],
  ]);
});

// A login page or DNS filter can give a private address for every site.
test.each([
  [true, 'saved'],
  [false, 'vitals_offline'],
])(
  'a blocked check also asks if we are online (%s: %s)',
  async (online, outcome) => {
    const blocked = {
      ...down,
      failureReason: 'blocked_address',
      tcpMs: null,
    } as const;
    const p = parts({
      probe: () => Promise.resolve(blocked),
      isOnline: () => Promise.resolve(online),
    });

    expect(await check(p)).toBe(outcome);
    expect(p.isOnline).toHaveBeenCalledTimes(1);
    expect(p.save.mock.calls).toEqual(online ? [[run, blocked, 3]] : []);
  },
);

test('the online test starts only after the probe has failed', async () => {
  const probed = Promise.withResolvers<ProbeResult>();
  const p = parts({ probe: () => probed.promise });

  const outcome = check(p);
  await vi.advanceTimersByTimeAsync(9000);
  expect(p.isOnline).not.toHaveBeenCalled();
  probed.resolve(down);

  expect(await outcome).toBe('saved');
  expect(p.isOnline).toHaveBeenCalledTimes(1);
});

test.each([
  ['is up', { ok: true, failureReason: null }],
  ['is up, with a status', { ok: true, failureReason: null, statusCode: 200 }],
  ['sent an error', { failureReason: 'http_status', statusCode: 500 }],
] as const)('no online test if the site %s', async (_name, changes) => {
  const p = parts({
    probe: () => Promise.resolve({ ...down, ...changes }),
    isOnline: () => Promise.resolve(false),
  });

  expect(await check(p)).toBe('saved');
  expect(p.isOnline).not.toHaveBeenCalled();
});

/** The state after the row above, which was the first failure. */
const suspect: AlertState = {
  ...INITIAL_STATE,
  status: 'suspect',
  since: row.startedAt,
  reason: 'connection_refused',
  lastScheduledAt: row.scheduledAt,
};

test.each(['ready', 'saved'] as const)(
  'a row that changed the state asks for a re-check (%s)',
  async (state) => {
    const p = parts({
      read: () => Promise.resolve(state === 'saved' ? { state, row } : ready()),
      apply: () => Promise.resolve(suspect),
    });

    await check(p);

    // The same each time: 5 s after the check ended, which took 12 ms.
    expect(p.queueRecheck.mock.calls).toEqual([
      [
        {
          monitorId: 7,
          scheduledAt: new Date(now.getTime() + 5012),
          recheck: { status: 'suspect', since: now },
        },
      ],
    ]);
  },
);

test('no re-check if a newer row was the last one applied', async () => {
  const newer = { ...suspect, lastScheduledAt: new Date(now.getTime() + 1) };
  const p = parts({ apply: () => Promise.resolve(newer) });

  expect(await check(p)).toBe('saved');
  expect(p.queueRecheck).not.toHaveBeenCalled();
});

test.each([
  ['fails', () => Promise.reject(new Error('Redis is down'))],
  ['hangs', never],
])(
  'if queuing the re-check %s, the check still counts as saved',
  async (_, queueRecheck) => {
    const p = parts({ apply: () => Promise.resolve(suspect), queueRecheck });

    const outcome = check(p);
    await vi.advanceTimersByTimeAsync(5000);

    expect(await outcome).toBe('saved');
    expect(p.log.error).toHaveBeenCalledWith(
      expect.stringContaining('Re-check of monitor 7 not queued'),
    );
  },
);

test('a job has time for all parts of the slowest check', () => {
  // 15 read + 5 slot + 35 probe + 5 online + 30 save + 5 publish + 10 apply
  // + 5 queue the re-check
  expect(LONGEST_CHECK_MS).toBe(110_000);
  expect(JOB_MS).toBeGreaterThan(LONGEST_CHECK_MS);
});

test.each([
  { every: 60, late: 2, outcome: 'saved' },
  { every: 60, late: 2.1, outcome: 'too_old' },
  { every: 3600, late: 60, outcome: 'saved' },
  { every: 3600, late: 61, outcome: 'too_old' },
  { every: 86_400, late: 600, outcome: 'saved' },
])(
  'every $every s and $late minutes late: $outcome',
  async ({ every, late, outcome }) => {
    const p = parts({ read: () => Promise.resolve(ready(every)) });

    expect(await check(p, minutesAgo(late))).toBe(outcome);
    if (outcome === 'too_old') expect(calls).toEqual(['read']);
  },
);

test('a full host is not probed', async () => {
  const release = () => Promise.resolve();
  const p = parts({ hosts: { take: () => Promise.resolve(null), release } });

  expect(await check(p)).toBe('host_full');
  expect(calls).toEqual(['read', 'take']);
});

test('if Redis gives no slot because it is down, nothing is probed', async () => {
  const p = parts({
    hosts: {
      take: () => Promise.reject(new Error('Command timed out')),
      release: () => Promise.resolve(),
    },
  });

  expect(await check(p)).toBe('redis_down');
  expect(calls).toEqual(['read', 'take']);
});

test('an invalid target needs no slot and is still checked', async () => {
  const p = parts({
    read: () =>
      Promise.resolve({
        state: 'ready',
        target: {
          type: 'http',
          target: 'nonsense',
          timeoutMs: 1000,
          intervalSeconds: 60,
          targetVersion: 3,
        },
      }),
  });

  expect(await check(p)).toBe('saved');
  expect(p.hosts.take).not.toHaveBeenCalled();
  expect(p.hosts.release).not.toHaveBeenCalled();
});

test('a probe that never ends fails the check and frees its slot', async () => {
  const p = parts({ probe: never });

  const failed = expect(check(p)).rejects.toThrow('did not end within 15 s');
  await vi.advanceTimersByTimeAsync(14_999);
  expect(p.hosts.release).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);

  await failed;
  expect(p.hosts.release).toHaveBeenCalledTimes(1);
  expect(p.save).not.toHaveBeenCalled();
});

test('if the slot can not be given back, the result is still saved', async () => {
  const p = parts({
    hosts: {
      take: () => Promise.resolve('slot'),
      release: () => Promise.reject(new Error('Redis is down')),
    },
  });

  expect(await check(p)).toBe('saved');
});

test.each([
  ['refuses', () => Promise.reject(noReply())],
  ['hangs', never],
])('nothing is probed while Postgres %s', async (_, read) => {
  const p = parts({ read });

  const outcome = check(p);
  await vi.advanceTimersByTimeAsync(15_000);

  expect(await outcome).toBe('database_down');
  expect(p.probe).not.toHaveBeenCalled();
});

test('once it is told to stop, it starts no probe', async () => {
  const p = parts({
    hosts: {
      take: () => {
        stop.abort(new Error('stopping'));
        return Promise.resolve('slot');
      },
      release: () => Promise.resolve(),
    },
  });

  await expect(check(p)).rejects.toThrow('stopping');
  expect(calls).toEqual(['read', 'take', 'release']);
});
