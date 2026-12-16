import { z } from 'zod';

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

const positiveInteger = (name: string) =>
  z
    .string({ error: `${name} must be a positive integer` })
    .regex(/^[1-9]\d*$/, `${name} must be a positive integer`)
    .transform(Number)
    .refine(Number.isSafeInteger, `${name} must be a positive integer`);

/**
 * Zod shape for `page` and `limit` query parameters. Spread into a query schema.
 * `prefault` parses the default string like a client value, so it becomes a number.
 */
export const paginationShape = {
  page: positiveInteger('page').prefault('1'),
  limit: positiveInteger('limit')
    .refine((limit) => limit <= MAX_LIMIT, `limit must be at most ${MAX_LIMIT}`)
    .prefault(String(DEFAULT_LIMIT)),
};

export interface PageParams {
  page: number;
  limit: number;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export function offsetOf({ page, limit }: PageParams): number {
  return (page - 1) * limit;
}

export function paginate<T>(items: T[], total: number, { page, limit }: PageParams): Paginated<T> {
  return { items, total, page, limit, totalPages: Math.ceil(total / limit) };
}
