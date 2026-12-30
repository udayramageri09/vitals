import {
  isPublicTarget,
  normalizeTarget,
  targetHost,
  type TargetType,
} from '@vitals/probe';
import { z } from 'zod';
import { ApiError } from './errors.ts';
import { invalidInput, readInput } from './input.ts';

/** The same as in the messages, which shorten a longer name. */
const MAX_NAME = 100;
const MAX_TARGET = 2000;

const NAME = `The name must have 1 to ${MAX_NAME} characters.`;
const TARGET = `The target must be text of at most ${MAX_TARGET} characters.`;
const INTERVAL = 'The interval must be a whole number from 30 to 86400.';
// A DNS retry can take 2 s, so less than 5 s would fail for slow sites.
const TIMEOUT = 'The timeout must be a whole number from 5000 to 30000.';
const NOT_OBJECT = 'The body must be a JSON object.';

const EXAMPLES: Record<TargetType, string> = {
  http: 'a URL such as https://example.com/, without a username or password',
  tls: 'a host such as example.com or example.com:8443',
  dns: 'a hostname such as example.com, without a port',
  tcp: 'a host and port such as example.com:5432',
};

const name = z
  .string(NAME)
  .trim()
  // Counted like the messages do, so an emoji is one character.
  .refine((value) => value !== '' && Array.from(value).length <= MAX_NAME, NAME)
  .refine(
    (value) => !/\p{Cc}/u.test(value),
    'The name must be one line, without control characters.',
  );
const target = z.string(TARGET).trim().max(MAX_TARGET, TARGET);
const intervalSeconds = z.int(INTERVAL).min(30, INTERVAL).max(86_400, INTERVAL);
const timeoutMs = z.int(TIMEOUT).min(5000, TIMEOUT).max(30_000, TIMEOUT);

// Strict, so a field such as userId is refused and not silently ignored.
const newMonitor = z.strictObject(
  {
    name,
    type: z.enum(
      ['http', 'tls', 'dns', 'tcp'],
      'The type must be http, tls, dns or tcp.',
    ),
    target,
    intervalSeconds: intervalSeconds.default(30),
    timeoutMs: timeoutMs.default(10_000),
  },
  NOT_OBJECT,
);

const monitorEdit = z.strictObject(
  {
    name: name.optional(),
    type: z.never("The type can't be changed. Add a new monitor.").optional(),
    target: target.optional(),
    intervalSeconds: intervalSeconds.optional(),
    timeoutMs: timeoutMs.optional(),
    /** False pauses the monitor. */
    isActive: z.boolean('isActive must be true or false.').optional(),
  },
  NOT_OBJECT,
);

export type NewMonitor = z.infer<typeof newMonitor>;
export type MonitorEdit = z.infer<typeof monitorEdit>;

export function readNewMonitor(body: unknown): NewMonitor {
  const input = readInput(newMonitor, body);
  checkTimes(input);
  return { ...input, target: readTarget(input.type, input.target) };
}

/** Its times and target must still be checked against the saved monitor. */
export function readMonitorEdit(body: unknown): MonitorEdit {
  const input = readInput(monitorEdit, body);
  if (Object.keys(input).length === 0) {
    throw new ApiError(400, 'invalid_input', 'There is nothing to change.');
  }
  return input;
}

/** Otherwise a site that times out would miss its own next check. */
export function checkTimes(times: {
  intervalSeconds: number;
  timeoutMs: number;
}): void {
  if (times.timeoutMs < times.intervalSeconds * 1000) return;
  throw invalidInput({
    timeoutMs: 'The timeout must be shorter than the interval.',
  });
}

/**
 * Returns the target written in one way. It looks up no hostname: the probe
 * checks every address before each check anyway, because DNS can change.
 */
export function readTarget(type: TargetType, value: string): string {
  const normalized = normalizeTarget(type, value);
  if (normalized === null) {
    throw invalidInput({ target: `The target must be ${EXAMPLES[type]}.` });
  }
  // It can be longer now, because some characters are written as %XX.
  if (normalized.length > MAX_TARGET) throw invalidInput({ target: TARGET });
  if (!isPublicTarget(type, normalized)) {
    throw invalidInput({
      target:
        `Can't monitor ${targetHost(type, normalized)}: private network ` +
        "addresses aren't allowed.",
    });
  }
  return normalized;
}
