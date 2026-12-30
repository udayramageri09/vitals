import { z } from 'zod';
import { invalidInput, readInput } from './input.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
/** Nothing in Vitals is older. Postgres also refuses the year 0. */
const EARLIEST = Date.UTC(2000, 0, 1);

const TIME =
  'The time must be like 2026-12-30T10:00:00Z, in the year 2000 or later.';
const LIMIT = `The limit must be a whole number from 1 to ${MAX_LIMIT}.`;
export const CURSOR = 'Use the nextCursor of the page before, unchanged.';

const time = z.iso
  .datetime({ offset: true, error: TIME })
  .transform((text) => new Date(text))
  .refine((date) => date.getTime() >= EARLIEST, TIME);

// Strict, so a typing mistake such as form= doesn't give the default range.
const query = z.strictObject({
  from: time.optional(),
  to: time.optional(),
  limit: z
    .string(LIMIT)
    .regex(/^\d{1,4}$/, LIMIT)
    .transform(Number)
    .refine((limit) => limit >= 1 && limit <= MAX_LIMIT, LIMIT)
    .default(DEFAULT_LIMIT),
  cursor: z.string(CURSOR).optional(),
});

export interface Page {
  /** Included. */
  from: Date;
  /** Not included, so two ranges next to each other share nothing. */
  to: Date;
  limit: number;
  cursor: string | undefined;
}

/** Without a range, it is the last defaultDays until now. */
export function readPage(
  value: unknown,
  { defaultDays, maxDays }: { defaultDays: number; maxDays: number },
): Page {
  const { limit, cursor, ...range } = readInput(query, value);
  const to = range.to ?? new Date();
  const from = range.from ?? new Date(to.getTime() - defaultDays * DAY_MS);
  if (from >= to) throw invalidInput({ from: 'from must be before to.' });
  if (to.getTime() - from.getTime() > maxDays * DAY_MS) {
    throw invalidInput({ from: `The range can be at most ${maxDays} days.` });
  }
  return { from, to, limit, cursor };
}
