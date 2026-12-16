import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { runMigrations } from '../../src/db/migrate';
import { createPool } from '../../src/db/pool';

/**
 * Server used to host throwaway databases. Set TEST_DATABASE_URL to any
 * connection string whose role may CREATE DATABASE.
 */
export const ADMIN_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';

export interface TestDatabase {
  url: string;
  pool: Pool;
  /** Removes every row, keeping the schema. */
  reset(): Promise<void>;
  drop(): Promise<void>;
}

function withDatabaseName(connectionString: string, name: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${name}`;
  return url.toString();
}

/** Creates a uniquely named database, migrates it and returns a pool for it. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `bp_test_${randomBytes(6).toString('hex')}`;
  const admin = createPool(ADMIN_DATABASE_URL, 1);
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }

  const url = withDatabaseName(ADMIN_DATABASE_URL, name);
  await runMigrations(url);
  const pool = createPool(url, 10);

  return {
    url,
    pool,
    async reset() {
      await pool.query('TRUNCATE users, pages, page_shares, uploads, blocks, block_history CASCADE');
    },
    async drop() {
      await pool.end();
      const dropper = createPool(ADMIN_DATABASE_URL, 1);
      try {
        await dropper.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await dropper.end();
      }
    },
  };
}
