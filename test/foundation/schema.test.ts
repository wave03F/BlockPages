import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();

async function rows<T>(sql: string, values: unknown[] = []): Promise<T[]> {
  return (await ctx.pool.query(sql, values)).rows as T[];
}

describe('database schema', () => {
  it('creates every table through migrations on an empty database', async () => {
    const tables = await rows<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    expect(tables.map((t) => t.table_name)).toEqual(
      expect.arrayContaining(['users', 'pages', 'page_shares', 'uploads', 'blocks', 'block_history']),
    );
  });

  it('declares the foreign keys between users, pages, blocks, shares and history', async () => {
    const fks = await rows<{ table_name: string; foreign_table: string; delete_rule: string }>(
      `SELECT tc.table_name, ccu.table_name AS foreign_table, rc.delete_rule
         FROM information_schema.table_constraints tc
         JOIN information_schema.referential_constraints rc ON rc.constraint_name = tc.constraint_name
         JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = rc.unique_constraint_name
        WHERE tc.constraint_type = 'FOREIGN KEY'`,
    );
    const has = (table: string, foreign: string, rule: string) =>
      fks.some((fk) => fk.table_name === table && fk.foreign_table === foreign && fk.delete_rule === rule);

    expect(has('pages', 'users', 'CASCADE')).toBe(true);
    expect(has('page_shares', 'pages', 'CASCADE')).toBe(true);
    expect(has('page_shares', 'users', 'CASCADE')).toBe(true);
    expect(has('blocks', 'pages', 'CASCADE')).toBe(true);
    expect(has('blocks', 'blocks', 'CASCADE')).toBe(true);
    expect(has('block_history', 'blocks', 'CASCADE')).toBe(true);
    expect(has('block_history', 'users', 'SET NULL')).toBe(true);
  });

  it('creates the required indexes', async () => {
    const indexes = (await rows<{ indexname: string; indexdef: string }>(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`));
    const names = indexes.map((i) => i.indexname);
    expect(names).toEqual(
      expect.arrayContaining([
        'users_email_lower_uq',
        'pages_owner_idx',
        'page_shares_user_idx',
        'blocks_page_parent_pos_idx',
        'blocks_sibling_key_uq',
        'blocks_search_gin_idx',
      ]),
    );
    expect(indexes.find((i) => i.indexname === 'blocks_search_gin_idx')!.indexdef).toMatch(/USING gin/i);
    expect(indexes.find((i) => i.indexname === 'users_email_lower_uq')!.indexdef).toMatch(/UNIQUE/i);
  });

  it('stores position keys with the byte-wise C collation', async () => {
    const [column] = await rows<{ collation_name: string }>(
      `SELECT collation_name FROM information_schema.columns
        WHERE table_name = 'blocks' AND column_name = 'position_key'`,
    );
    expect(column!.collation_name).toBe('C');
  });

  it('rejects an email that differs only by case', async () => {
    await ctx.pool.query(
      `INSERT INTO users (username, email, password_hash) VALUES ('alpha', 'Dup@Example.com', 'x')`,
    );
    await expect(
      ctx.pool.query(`INSERT INTO users (username, email, password_hash) VALUES ('beta', 'dup@example.COM', 'x')`),
    ).rejects.toMatchObject({ code: '23505' });
  });
});

describe('configuration', () => {
  const projectRoot = path.resolve(__dirname, '../..');

  it('rejects a missing JWT_SECRET', () => {
    expect(() => parseEnv({ DATABASE_URL: 'postgres://x' })).toThrow(/JWT_SECRET/);
  });

  it('exits with a non-zero code when JWT_SECRET is missing at startup', () => {
    const { JWT_SECRET: _omitted, ...env } = process.env;
    const result = spawnSync(
      process.execPath,
      [path.join(projectRoot, 'node_modules/tsx/dist/cli.mjs'), 'src/server.ts'],
      {
        cwd: projectRoot,
        env: { ...env, DATABASE_URL: ctx.db.url },
        encoding: 'utf8',
        // tsx compiles the server on the fly, which is slow while the other suites run in parallel.
        timeout: 120_000,
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('JWT_SECRET');
  }, 150_000);
});
