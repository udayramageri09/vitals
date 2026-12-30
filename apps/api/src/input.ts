import type { z } from 'zod';
import { ApiError } from './errors.ts';

export const invalidInput = (fields: Record<string, string>) =>
  new ApiError(400, 'invalid_input', 'Some fields are not valid.', fields);

/** Checks a body or a query. Throws a 400 that names every wrong field. */
export function readInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const problems = new Map<string, string>();
  for (const issue of result.error.issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) problems.set(key, 'Unknown field.');
    } else if (issue.path.length === 0) {
      throw new ApiError(400, 'invalid_input', issue.message);
    } else {
      const field = String(issue.path[0]);
      // Only the first problem of each field.
      if (!problems.has(field)) problems.set(field, issue.message);
    }
  }
  throw invalidInput(Object.fromEntries(problems));
}
