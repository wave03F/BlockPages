import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import type { Express } from 'express';
import type { Pool } from 'pg';
import { createApp } from '../../src/app';
import { Env, parseEnv } from '../../src/config/env';
import type { Role, Status, UserRow } from '../../src/modules/users/users.repo';
import { usersRepo } from '../../src/modules/users/users.repo';

export const TEST_PASSWORD = 'correct-horse-battery';

export function testEnv(overrides: Record<string, string> = {}): Env {
  return parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://unused',
    JWT_SECRET: 'test-secret-test-secret-test-secret-123',
    BCRYPT_COST: '4',
    LOG_LEVEL: 'silent',
    LOGIN_RATE_LIMIT: '100000',
    // Uploaded test images go to the system temp directory, never the workspace.
    UPLOAD_DIR: path.join(os.tmpdir(), 'block-pages-test-uploads'),
    ...overrides,
  });
}

export function buildTestApp(pool: Pool, overrides: Record<string, string> = {}): { app: Express; env: Env } {
  const env = testEnv(overrides);
  return { app: createApp({ pool, env }), env };
}

// Hashing once keeps the suites fast; every helper-created user shares this hash.
let sharedHash: string | undefined;
async function passwordHash(): Promise<string> {
  sharedHash ??= await bcrypt.hash(TEST_PASSWORD, 4);
  return sharedHash;
}

export interface CreateUserOptions {
  username?: string;
  email?: string;
  role?: Role;
  status?: Status;
}

/** Inserts a user directly, bypassing registration and activation. */
export async function createUser(pool: Pool, options: CreateUserOptions = {}): Promise<UserRow> {
  const id = randomUUID();
  return usersRepo.insert(pool, {
    username: options.username ?? `user-${id.slice(0, 8)}`,
    email: options.email ?? `${id}@example.com`,
    passwordHash: await passwordHash(),
    role: options.role ?? 'general_user',
    status: options.status ?? 'active',
  });
}

/** Signs a valid token without going through login. */
export function tokenFor(env: Env, user: Pick<UserRow, 'id' | 'role'>, options: jwt.SignOptions = {}): string {
  return jwt.sign({ role: user.role }, env.JWT_SECRET, {
    algorithm: 'HS256',
    subject: user.id,
    expiresIn: '24h',
    ...options,
  });
}

export function bearer(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

export async function createPageRow(pool: Pool, ownerId: string, title = 'A page'): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO pages (owner_id, title) VALUES ($1, $2) RETURNING id',
    [ownerId, title],
  );
  return rows[0]!.id;
}

export async function insertBlockRow(
  pool: Pool,
  block: {
    pageId: string;
    parentId?: string | null;
    type?: string;
    data?: unknown;
    key: string;
    deleted?: boolean;
  },
): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO blocks (page_id, parent_id, type, data, position_key, deleted_at, deletion_batch_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      block.pageId,
      block.parentId ?? null,
      block.type ?? 'text',
      JSON.stringify(block.data ?? { text: 'hello' }),
      block.key,
      block.deleted ? new Date() : null,
      block.deleted ? randomUUID() : null,
    ],
  );
  return rows[0]!.id;
}
