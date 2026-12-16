import { createServer, Server } from 'node:http';
import type { Express } from 'express';
import type { Pool } from 'pg';
import { afterAll, beforeAll } from 'vitest';
import type { Env } from '../../src/config/env';
import { buildTestApp } from './app';
import { createTestDatabase, TestDatabase } from './db';

export interface TestContext {
  readonly db: TestDatabase;
  readonly pool: Pool;
  /**
   * A server already listening on a local port, to pass to supertest.
   * supertest reuses a listening server instead of opening a new one per
   * request, and Node's keep-alive agent then reuses connections. Without
   * this, thousands of short-lived servers and sockets exhaust the Windows
   * ephemeral port range when all suites run in parallel.
   */
  readonly app: Server;
  /** The Express application behind `app`, for route inspection. */
  readonly express: Express;
  readonly env: Env;
}

/**
 * Provisions one throwaway database and one app for the surrounding test file
 * and drops the database afterwards.
 */
export function useTestContext(envOverrides: Record<string, string> = {}): TestContext {
  let db: TestDatabase;
  let express: Express;
  let server: Server;
  let env: Env;

  beforeAll(async () => {
    db = await createTestDatabase();
    ({ app: express, env } = buildTestApp(db.pool, envOverrides));
    server = createServer(express);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await db?.drop();
  });

  return {
    get db() {
      return db;
    },
    get pool() {
      return db.pool;
    },
    get app() {
      return server;
    },
    get express() {
      return express;
    },
    get env() {
      return env;
    },
  };
}
