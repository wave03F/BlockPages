import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import type { Queryable } from '../db/pool';
import { Conflict } from './errors';

/**
 * Fractional position keys (Req 14). Keys come from `fractional-indexing` and
 * use only `0-9A-Za-z`, whose ASCII order is the byte order that the
 * `COLLATE "C"` column compares with (Req 14.9).
 */

export const MAX_KEY_LENGTH = 64;
export const SIBLING_KEY_CONSTRAINT = 'blocks_sibling_key_uq';

/** Nil UUID used in place of a NULL parent, matching the unique index expression. */
const ROOT = '00000000-0000-0000-0000-000000000000';

/** A key strictly between `a` and `b`; `null` is an open end. */
export function generateBetween(a: string | null, b: string | null): string {
  return generateKeyBetween(a, b);
}

/** `n` ascending keys strictly between `a` and `b`. */
export function generateN(a: string | null, b: string | null, n: number): string[] {
  return generateNKeysBetween(a, b, n);
}

export function needsRebalance(key: string): boolean {
  return key.length > MAX_KEY_LENGTH;
}

export interface SiblingScope {
  pageId: string;
  parentId: string | null;
  /** A block to leave out of neighbor lookups, the moved block during a move. */
  excludeId?: string | null;
}

/**
 * Sibling predicate written against the unique index expression, so the
 * lookups are index range scans. Soft-deleted siblings are included on
 * purpose: they keep their key reserved for a restore, so new keys must not
 * land on them.
 */
const SIBLINGS = `page_id = $1
  AND COALESCE(parent_id, '${ROOT}'::uuid) = COALESCE($2::uuid, '${ROOT}'::uuid)
  AND ($3::uuid IS NULL OR id <> $3::uuid)`;

function scopeValues(scope: SiblingScope): unknown[] {
  return [scope.pageId, scope.parentId, scope.excludeId ?? null];
}

async function oneKey(db: Queryable, sql: string, values: unknown[]): Promise<string | null> {
  const { rows } = await db.query<{ key: string }>(sql, values);
  return rows[0]?.key ?? null;
}

export function firstKey(db: Queryable, scope: SiblingScope): Promise<string | null> {
  return oneKey(
    db,
    `SELECT position_key AS key FROM blocks WHERE ${SIBLINGS} ORDER BY position_key COLLATE "C" LIMIT 1`,
    scopeValues(scope),
  );
}

export function lastKey(db: Queryable, scope: SiblingScope): Promise<string | null> {
  return oneKey(
    db,
    `SELECT position_key AS key FROM blocks WHERE ${SIBLINGS} ORDER BY position_key COLLATE "C" DESC LIMIT 1`,
    scopeValues(scope),
  );
}

export function keyAfter(db: Queryable, scope: SiblingScope, key: string): Promise<string | null> {
  return oneKey(
    db,
    `SELECT position_key AS key FROM blocks
      WHERE ${SIBLINGS} AND position_key COLLATE "C" > $4
      ORDER BY position_key COLLATE "C" LIMIT 1`,
    [...scopeValues(scope), key],
  );
}

/** Where a new or moved block goes, resolved to a parent and a gap between two keys. */
export type Slot =
  | { kind: 'first' }
  | { kind: 'last' }
  | { kind: 'after'; key: string };

/** The `(a, b)` neighbor pair for a slot (design table "Neighbor lookup for a placement"). */
export async function neighborsFor(
  db: Queryable,
  scope: SiblingScope,
  slot: Slot,
): Promise<[string | null, string | null]> {
  switch (slot.kind) {
    case 'first':
      return [null, await firstKey(db, scope)];
    case 'last':
      return [await lastKey(db, scope), null];
    case 'after':
      return [slot.key, await keyAfter(db, scope, slot.key)];
  }
}

export function isSiblingKeyViolation(error: unknown): boolean {
  const e = error as { code?: string; constraint?: string } | null;
  return e?.code === '23505' && e.constraint === SIBLING_KEY_CONSTRAINT;
}

export const KEY_ATTEMPTS = 3;

/**
 * Computes a key and writes it inside a savepoint. When the write hits the
 * sibling unique index (a concurrent writer took the same key), the savepoint
 * is rolled back, the neighbors are read again and a new key is generated
 * (Req 14.7). The surrounding transaction stays usable throughout.
 */
export async function writeWithFreshKey<T>(
  db: Queryable,
  computeKey: () => Promise<string>,
  write: (key: string) => Promise<T>,
  attempts = KEY_ATTEMPTS,
): Promise<{ key: string; result: T }> {
  for (let attempt = 1; ; attempt += 1) {
    const key = await computeKey();
    await db.query('SAVEPOINT position_key_write');
    try {
      const result = await write(key);
      await db.query('RELEASE SAVEPOINT position_key_write');
      return { key, result };
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT position_key_write');
      if (!isSiblingKeyViolation(error)) throw error;
      if (attempt >= attempts) {
        throw new Conflict('Could not allocate a position for the block, retry the request', 'POSITION_CONFLICT');
      }
    }
  }
}

/**
 * Regenerates the keys of every sibling under one parent, deleted siblings
 * included, keeping their order (Req 14.8). Must run inside a transaction.
 *
 * The unique index is checked row by row, so rewriting keys in place could
 * collide with a key that is about to change. Statement 1 parks every sibling
 * on a temporary key `~<id>` (`~` sorts above every base62 digit and ids are
 * unique), statement 2 writes the final keys.
 */
export async function rebalance(db: Queryable, pageId: string, parentId: string | null): Promise<number> {
  const scope = [pageId, parentId, null];
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM blocks WHERE ${SIBLINGS} ORDER BY position_key COLLATE "C" FOR UPDATE`,
    scope,
  );
  if (rows.length === 0) return 0;
  const keys = generateN(null, null, rows.length);

  await db.query(`UPDATE blocks SET position_key = '~' || id::text WHERE ${SIBLINGS}`, scope);
  await db.query(
    `UPDATE blocks b SET position_key = v.key
       FROM unnest($1::uuid[], $2::text[]) AS v(id, key)
      WHERE b.id = v.id`,
    [rows.map((row) => row.id), keys],
  );
  return rows.length;
}
