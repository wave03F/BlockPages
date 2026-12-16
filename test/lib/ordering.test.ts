import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  generateBetween,
  generateN,
  MAX_KEY_LENGTH,
  needsRebalance,
  writeWithFreshKey,
} from '../../src/lib/ordering';
import { byteCompare } from '../helpers/blocks';

/**
 * Builds a sorted key list the way the service does: each step inserts a key
 * at a random gap (start, between two neighbors, or end).
 */
const keyListArb = fc
  .array(fc.nat(), { minLength: 0, maxLength: 60 })
  .map((choices) => {
    const keys: string[] = [];
    for (const choice of choices) {
      const gap = choice % (keys.length + 1);
      const key = generateBetween(keys[gap - 1] ?? null, keys[gap] ?? null);
      keys.splice(gap, 0, key);
    }
    return keys;
  });

describe('fractional key generation', () => {
  // Feature: block-pages-backend, Property 29: Generated key lies strictly between its neighbors
  it('generates a key strictly between its neighbors, byte-wise, and distinct from every key', () => {
    fc.assert(
      fc.property(keyListArb, fc.nat(), (keys, pick) => {
        const gap = pick % (keys.length + 1);
        const a = keys[gap - 1] ?? null;
        const b = keys[gap] ?? null;
        const key = generateBetween(a, b);

        expect(key).toMatch(/^[0-9A-Za-z]+$/);
        if (a !== null) expect(byteCompare(a, key)).toBeLessThan(0);
        if (b !== null) expect(byteCompare(key, b)).toBeLessThan(0);
        expect(keys).not.toContain(key);
        // The generated list itself is strictly ascending under byte order.
        for (let i = 1; i < keys.length; i += 1) expect(byteCompare(keys[i - 1]!, keys[i]!)).toBeLessThan(0);
      }),
      { numRuns: 300 },
    );
  });

  it('orders keys the same way under JavaScript and byte comparison', () => {
    fc.assert(
      fc.property(keyListArb, (keys) => {
        const byJs = [...keys].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
        const byBytes = [...keys].sort(byteCompare);
        expect(byJs).toEqual(byBytes);
      }),
      { numRuns: 100 },
    );
  });

  it('generates n ascending keys between two bounds', () => {
    const keys = generateN('a0', 'a1', 10);
    expect(keys).toHaveLength(10);
    for (let i = 1; i < keys.length; i += 1) expect(byteCompare(keys[i - 1]!, keys[i]!)).toBeLessThan(0);
    expect(byteCompare('a0', keys[0]!)).toBeLessThan(0);
    expect(byteCompare(keys[9]!, 'a1')).toBeLessThan(0);
  });

  it('flags keys longer than 64 characters for rebalance', () => {
    expect(MAX_KEY_LENGTH).toBe(64);
    expect(needsRebalance('a'.repeat(64))).toBe(false);
    expect(needsRebalance('a'.repeat(65))).toBe(true);
  });
});

describe('writeWithFreshKey', () => {
  const siblingViolation = Object.assign(new Error('duplicate'), {
    code: '23505',
    constraint: 'blocks_sibling_key_uq',
  });

  function fakeDb() {
    const statements: string[] = [];
    return { statements, query: vi.fn(async (sql: string) => (statements.push(sql), { rows: [] }) as never) };
  }

  it('recomputes the key inside a savepoint when the sibling index rejects it', async () => {
    const db = fakeDb();
    const computeKey = vi.fn().mockResolvedValueOnce('a0').mockResolvedValueOnce('a1');
    const write = vi.fn().mockRejectedValueOnce(siblingViolation).mockResolvedValueOnce('row');

    const outcome = await writeWithFreshKey(db, computeKey, write);
    expect(outcome).toEqual({ key: 'a1', result: 'row' });
    expect(computeKey).toHaveBeenCalledTimes(2);
    expect(db.statements).toEqual([
      'SAVEPOINT position_key_write',
      'ROLLBACK TO SAVEPOINT position_key_write',
      'SAVEPOINT position_key_write',
      'RELEASE SAVEPOINT position_key_write',
    ]);
  });

  it('gives up with 409 after three collisions and rethrows other errors untouched', async () => {
    const write = vi.fn().mockRejectedValue(siblingViolation);
    await expect(writeWithFreshKey(fakeDb(), async () => 'a0', write)).rejects.toMatchObject({
      status: 409,
      code: 'POSITION_CONFLICT',
    });
    expect(write).toHaveBeenCalledTimes(3);

    const other = Object.assign(new Error('other'), { code: '23503' });
    await expect(writeWithFreshKey(fakeDb(), async () => 'a0', vi.fn().mockRejectedValue(other))).rejects.toBe(other);
  });
});
