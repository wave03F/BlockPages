import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcrypt';
import fc from 'fast-check';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { parseSeedEnv, runSeed, SAMPLE_PAGE_TITLE } from '../../src/db/seed';
import { TEST_PASSWORD } from '../helpers/app';
import { useTestContext } from '../helpers/context';

const UPLOAD_DIR = path.join(os.tmpdir(), `bp-seed-${randomBytes(4).toString('hex')}`);
const ctx = useTestContext({ UPLOAD_DIR });

const seedEnv = (overrides: Record<string, string> = {}) =>
  parseSeedEnv({
    DATABASE_URL: 'postgres://unused',
    BCRYPT_COST: '4',
    UPLOAD_DIR,
    SEED_ADMIN_EMAIL: 'Admin@Example.com',
    SEED_ADMIN_PASSWORD: 'admin-password-1',
    SEED_USER_EMAIL: 'user@example.com',
    SEED_USER_PASSWORD: 'user-password-1',
    SEED_USER2_EMAIL: 'user2@example.com',
    SEED_USER2_PASSWORD: 'user2-password-1',
    SEED_PENDING_EMAIL: 'pending@example.com',
    SEED_PENDING_PASSWORD: 'pending-password-1',
    ...overrides,
  });

/** Everything the seed owns, in a stable order, with volatile counters left in so changes show. */
async function snapshot() {
  const q = async (sql: string) => (await ctx.pool.query(sql)).rows;
  return {
    users: await q('SELECT id, username, email, password_hash, role, status, created_at, updated_at FROM users ORDER BY id'),
    pages: await q('SELECT id, owner_id, title, is_published, created_at, updated_at FROM pages ORDER BY id'),
    shares: await q('SELECT page_id, user_id, role FROM page_shares ORDER BY page_id, user_id'),
    blocks: await q(
      'SELECT id, page_id, parent_id, type, data, position_key, version, search_text FROM blocks ORDER BY id',
    ),
    history: await q('SELECT id, block_id, kind FROM block_history ORDER BY id'),
    uploads: await q('SELECT id, stored_name, content_type FROM uploads ORDER BY id'),
  };
}

describe('seed script', () => {
  // Feature: block-pages-backend, Property 49: Seed is idempotent
  it('leaves the same accounts and sample content after any number of runs', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (runs) => {
        await ctx.db.reset();
        const env = seedEnv();
        await runSeed(ctx.pool, env);
        const afterFirst = await snapshot();

        const later = [];
        for (let i = 1; i < runs; i += 1) later.push(await runSeed(ctx.pool, env));
        expect(await snapshot()).toEqual(afterFirst);
        for (const result of later) expect(result).toEqual({ createdUsers: [], samplePageCreated: false });

        const roles = (await ctx.pool.query('SELECT role, status, count(*)::int AS n FROM users GROUP BY role, status')).rows;
        expect(roles).toEqual(
          expect.arrayContaining([
            { role: 'super_admin', status: 'active', n: 1 },
            { role: 'general_user', status: 'active', n: 2 },
            { role: 'general_user', status: 'pending', n: 1 },
          ]),
        );
        expect(afterFirst.pages).toHaveLength(1);
      }),
      { numRuns: 100 },
    );
  });

  it('keeps existing accounts unchanged even when the configured credentials differ', async () => {
    await ctx.db.reset();
    await runSeed(ctx.pool, seedEnv());
    const before = await snapshot();
    const second = await runSeed(
      ctx.pool,
      seedEnv({ SEED_ADMIN_PASSWORD: 'a-different-password', SEED_USER_EMAIL: 'USER@example.com' }),
    );
    expect(second.createdUsers).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it('creates the Super_Admin, a General_User and a pending General_User with hashed passwords', async () => {
    await ctx.db.reset();
    const env = seedEnv();
    const result = await runSeed(ctx.pool, env);
    expect(result.createdUsers).toHaveLength(4);

    const users = (await ctx.pool.query('SELECT email, role, status, password_hash FROM users')).rows;
    const byEmail = Object.fromEntries(users.map((user) => [user.email, user]));
    expect(byEmail['admin@example.com']).toMatchObject({ role: 'super_admin', status: 'active' });
    expect(byEmail['user@example.com']).toMatchObject({ role: 'general_user', status: 'active' });
    expect(byEmail['user2@example.com']).toMatchObject({ role: 'general_user', status: 'active' });
    expect(byEmail['pending@example.com']).toMatchObject({ role: 'general_user', status: 'pending' });

    const passwords: Record<string, string> = {
      'admin@example.com': env.SEED_ADMIN_PASSWORD,
      'user@example.com': env.SEED_USER_PASSWORD,
      'user2@example.com': env.SEED_USER2_PASSWORD,
      'pending@example.com': env.SEED_PENDING_PASSWORD,
    };
    for (const [email, password] of Object.entries(passwords)) {
      const hash: string = byEmail[email].password_hash;
      expect(hash).not.toBe(password);
      expect(hash).toMatch(/^\$2[aby]\$04\$/);
      expect(await bcrypt.compare(password, hash)).toBe(true);
    }
  });

  it('creates a sample page with one block of each type, shared with the second account', async () => {
    await ctx.db.reset();
    await runSeed(ctx.pool, seedEnv());

    const { rows: pages } = await ctx.pool.query(
      `SELECT p.id, u.email AS owner FROM pages p JOIN users u ON u.id = p.owner_id WHERE p.title = $1`,
      [SAMPLE_PAGE_TITLE],
    );
    expect(pages).toEqual([{ id: expect.any(String), owner: 'user@example.com' }]);
    const pageId = pages[0].id;

    const types = (await ctx.pool.query('SELECT DISTINCT type FROM blocks WHERE page_id = $1', [pageId])).rows.map((r) => r.type);
    expect(types.sort()).toEqual(['checklist', 'heading', 'image', 'post', 'text', 'toggle']);

    const { rows: shares } = await ctx.pool.query(
      `SELECT u.email, s.role FROM page_shares s JOIN users u ON u.id = s.user_id WHERE s.page_id = $1`,
      [pageId],
    );
    expect(shares).toEqual([{ email: 'user2@example.com', role: 'editor' }]);

    // The seeded content is searchable and shown through the normal API, image included.
    const login = await request(ctx.app).post('/api/auth/login').send({ email: 'user2@example.com', password: 'user2-password-1' });
    expect(login.status).toBe(200);
    const page = await request(ctx.app).get(`/api/pages/${pageId}`).set('Authorization', `Bearer ${login.body.token}`);
    expect(page.status).toBe(200);
    expect(page.body.role).toBe('editor');
    const toggle = page.body.blocks.find((b: { type: string }) => b.type === 'toggle');
    expect(toggle.children).toHaveLength(1);
    const post = page.body.blocks.find((b: { type: string }) => b.type === 'post');
    expect(post.data.authorName).toBe('alice_user');
    const image = page.body.blocks.find((b: { type: string }) => b.type === 'image');
    const served = await request(ctx.app).get(image.data.url).set('Authorization', `Bearer ${login.body.token}`);
    expect(served.status).toBe(200);
    expect(served.headers['content-type']).toBe('image/png');
  });

  it('lets the seeded accounts log in, and refuses the pending one', async () => {
    await ctx.db.reset();
    await runSeed(ctx.pool, seedEnv());
    const login = (email: string, password: string) => request(ctx.app).post('/api/auth/login').send({ email, password });
    expect((await login('admin@example.com', 'admin-password-1')).body.user.role).toBe('super_admin');
    expect((await login('user@example.com', 'user-password-1')).status).toBe(200);
    expect((await login('pending@example.com', 'pending-password-1')).status).toBe(403);
    expect((await login('user@example.com', TEST_PASSWORD)).status).toBe(401);
  });

  it('rejects a configuration with a missing or weak credential', () => {
    expect(() => seedEnv({ SEED_ADMIN_PASSWORD: 'short' })).toThrow();
    expect(() => seedEnv({ SEED_USER_EMAIL: 'not-an-email' })).toThrow();
    expect(() => parseSeedEnv({ DATABASE_URL: 'postgres://unused' })).toThrow();
  });
});
