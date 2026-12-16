import { z } from 'zod';

/** Number of Unicode code points, which is what PostgreSQL's char_length counts. */
export function charLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

/** True when the string can be stored in PostgreSQL text and round-trips unchanged. */
export function isStorableText(value: string): boolean {
  return !value.includes('\u0000') && value.isWellFormed();
}

/**
 * zod `error` option for a type check: "is required" when the value is missing,
 * otherwise the given rule. Replaces zod 3's `required_error` / `invalid_type_error`.
 */
export function requiredOr(rule: string) {
  return { error: (issue: { input?: unknown }) => (issue.input === undefined ? 'is required' : rule) };
}

/**
 * A string schema bounded by code point count. NUL characters and lone
 * surrogates are rejected because PostgreSQL cannot store them faithfully.
 */
export function boundedText(min: number, max: number, label: string) {
  return z
    .string(requiredOr('must be a string'))
    .refine(isStorableText, { message: 'contains characters that cannot be stored' })
    .refine((value) => charLength(value) >= min, {
      message: min === 1 ? 'must not be empty' : `must be at least ${min} characters`,
    })
    .refine((value) => charLength(value) <= max, {
      message: `must be at most ${max} characters`,
    })
    .describe(label);
}
