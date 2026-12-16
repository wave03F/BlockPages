import fc from 'fast-check';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { bearer, createPageRow, createUser, insertBlockRow, tokenFor } from '../helpers/app';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();
const NUM_RUNS = 100;
const MISSING_ID = '00000000-0000-4000-8000-000000000000';

async function adminToken(): Promise<{ id: string; token: string }> {
  const admin = await createUser(ctx.pool, { role: 'super_admin' });
  return { id: admin.id, token: tokenFor(ctx.env, admin) };
}

describe('user list', () => {
  // Feature: block-pages-backend, Property 8: User list filtering and pagination
  it('filters by status and pages through every match exactly once', async () => {
    const statusArb = fc.constantFrom('pending', 'active') as fc.Arbitrary<'pending' | 'active'>;
    await fc.assert(
      fc.asyncProperty(
        fc.array(statusArb, { maxLength: 25 }),
        fc.option(statusArb, { nil: undefined }),
        fc.integer({ min: 1, max: 10 }),
        async (statuses, filter, limit) => {
          await ctx.db.reset();
          const admin = await adminToken();
          const created = await Promise.all(statuses.map((status) => createUser(ctx.pool, { status })));
          const expectedIds = [
            { id: admin.id, status: 'active' },
            ...created.map((u) => ({ id: u.id, status: u.status })),
          ]
            .filter((u) => !filter || u.status === filter)
            .map((u) => u.id);

          const seen: { id: string; status: string }[] = [];
          let page = 1;
          let totalPages = 1;
          do {
            const query = `page=${page}&limit=${limit}${filter ? `&status=${filter}` : ''}`;
            const res = await request(ctx.app).get(`/api/users?${query}`).set(bearer(admin.token));
            expect(res.status).toBe(200);
            expect(res.body.total).toBe(expectedIds.length);
            expect(res.body.page).toBe(page);
            expect(res.body.limit).toBe(limit);
            totalPages = res.body.totalPages;
            seen.push(...res.body.items);
            page += 1;
          } while (page <= totalPages);

          expect(totalPages).toBe(Math.ceil(expectedIds.length / limit));
          expect(seen.map((u) => u.id).sort()).toEqual([...expectedIds].sort());
          for (const user of seen) {
            expect(['pending', 'active']).toContain(user.status);
            if (filter) expect(user.status).toBe(filter);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('uses the defaults of 20 items per page and rejects bad pagination', async () => {
    await ctx.db.reset();
    const admin = await adminToken();
    const res = await request(ctx.app).get('/api/users').set(bearer(admin.token));
    expect(res.body).toMatchObject({ page: 1, limit: 20, total: 1, totalPages: 1 });

    for (const query of ['limit=101', 'limit=0', 'page=0', 'page=abc', 'limit=1.5', 'page=-1', 'status=banana']) {
      const bad = await request(ctx.app).get(`/api/users?${query}`).set(bearer(admin.token));
      expect(bad.status, query).toBe(400);
    }
  });

  it('answers 403 to a general user and 401 to an anonymous caller', async () => {
    const user = await createUser(ctx.pool);
    expect((await request(ctx.app).get('/api/users').set(bearer(tokenFor(ctx.env, user)))).status).toBe(403);
    expect((await request(ctx.app).get('/api/users')).status).toBe(401);
  });
});

describe('user management', () => {
  it('activates a pending user', async () => {
    const admin = await adminToken();
    const pending = await createUser(ctx.pool, { status: 'pending' });
    const res = await request(ctx.app).post(`/api/users/${pending.id}/activate`).set(bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('active');
  });

  it('edits username, email, role and status with the registration rules', async () => {
    const admin = await adminToken();
    const target = await createUser(ctx.pool);
    const other = await createUser(ctx.pool);
    const patch = (body: object) =>
      request(ctx.app).patch(`/api/users/${target.id}`).set(bearer(admin.token)).send(body);

    const ok = await patch({ username: 'new-name', email: 'New.Email@Example.com', role: 'super_admin', status: 'pending' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ username: 'new-name', email: 'new.email@example.com', role: 'super_admin', status: 'pending' });

    expect((await patch({ username: 'abc' })).status).toBe(400);
    expect((await patch({ email: 'nope' })).status).toBe(400);
    expect((await patch({ role: 'boss' })).status).toBe(400);
    expect((await patch({ password: 'new-password-1' })).status).toBe(400);
    const duplicate = await patch({ email: other.email.toUpperCase() });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.details[0].field).toBe('email');
  });

  it('refuses to delete or deactivate the caller', async () => {
    const admin = await adminToken();
    expect((await request(ctx.app).delete(`/api/users/${admin.id}`).set(bearer(admin.token))).status).toBe(400);
    const res = await request(ctx.app)
      .patch(`/api/users/${admin.id}`)
      .set(bearer(admin.token))
      .send({ status: 'pending' });
    expect(res.status).toBe(400);
  });

  it('answers 404 for a missing target and 400 for a malformed id', async () => {
    const admin = await adminToken();
    const call = (method: 'patch' | 'post' | 'delete', path: string) =>
      request(ctx.app)[method](path).set(bearer(admin.token)).send({});
    expect((await call('patch', `/api/users/${MISSING_ID}`)).status).toBe(404);
    expect((await call('post', `/api/users/${MISSING_ID}/activate`)).status).toBe(404);
    expect((await call('delete', `/api/users/${MISSING_ID}`)).status).toBe(404);
    expect((await call('delete', '/api/users/not-a-uuid')).status).toBe(400);
  });

  // Feature: block-pages-backend, Property 9: Deleting a user removes owned content and access
  it('deletes owned pages, blocks and shares while history on other pages survives', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 3 }),
        async (ownedPages, blocksPerPage, sharedPages) => {
          await ctx.db.reset();
          const admin = await adminToken();
          const victim = await createUser(ctx.pool, { username: 'victim-user' });
          const other = await createUser(ctx.pool);

          const ownedBlockIds: string[] = [];
          const ownedPageIds: string[] = [];
          for (let i = 0; i < ownedPages; i += 1) {
            const pageId = await createPageRow(ctx.pool, victim.id);
            ownedPageIds.push(pageId);
            for (let k = 0; k < blocksPerPage; k += 1) {
              const blockId = await insertBlockRow(ctx.pool, { pageId, key: `a${k}` });
              ownedBlockIds.push(blockId);
              await ctx.pool.query(
                `INSERT INTO block_history (block_id, page_id, editor_id, editor_username, kind, version_after)
                 VALUES ($1, $2, $3, 'victim-user', 'create', 1)`,
                [blockId, pageId, victim.id],
              );
            }
          }

          const otherPageIds: string[] = [];
          const otherHistoryBlocks: string[] = [];
          for (let i = 0; i < sharedPages; i += 1) {
            const pageId = await createPageRow(ctx.pool, other.id);
            otherPageIds.push(pageId);
            await ctx.pool.query(`INSERT INTO page_shares (page_id, user_id, role) VALUES ($1, $2, 'editor')`, [pageId, victim.id]);
            const blockId = await insertBlockRow(ctx.pool, { pageId, key: 'a0' });
            otherHistoryBlocks.push(blockId);
            await ctx.pool.query(
              `INSERT INTO block_history (block_id, page_id, editor_id, editor_username, kind, version_after)
               VALUES ($1, $2, $3, 'victim-user', 'update', 2)`,
              [blockId, pageId, victim.id],
            );
          }

          const res = await request(ctx.app).delete(`/api/users/${victim.id}`).set(bearer(admin.token));
          expect(res.status).toBe(204);

          const count = async (sql: string, values: unknown[]) =>
            Number((await ctx.pool.query<{ count: string }>(sql, values)).rows[0]!.count);

          expect(await count('SELECT count(*) FROM users WHERE id = $1', [victim.id])).toBe(0);
          expect(await count('SELECT count(*) FROM pages WHERE owner_id = $1', [victim.id])).toBe(0);
          expect(await count('SELECT count(*) FROM blocks WHERE id = ANY($1::uuid[])', [ownedBlockIds])).toBe(0);
          expect(await count('SELECT count(*) FROM block_history WHERE block_id = ANY($1::uuid[])', [ownedBlockIds])).toBe(0);
          expect(await count('SELECT count(*) FROM page_shares WHERE user_id = $1', [victim.id])).toBe(0);

          // Other users' content is untouched and their history keeps the editor's name.
          expect(await count('SELECT count(*) FROM pages WHERE id = ANY($1::uuid[])', [otherPageIds])).toBe(sharedPages);
          expect(await count('SELECT count(*) FROM blocks WHERE id = ANY($1::uuid[])', [otherHistoryBlocks])).toBe(sharedPages);
          const { rows } = await ctx.pool.query(
            'SELECT editor_id, editor_username FROM block_history WHERE block_id = ANY($1::uuid[])',
            [otherHistoryBlocks],
          );
          expect(rows).toHaveLength(sharedPages);
          for (const row of rows) {
            expect(row.editor_id).toBeNull();
            expect(row.editor_username).toBe('victim-user');
          }

          // The deleted user's token stops working.
          const stale = await request(ctx.app).get('/api/auth/me').set(bearer(tokenFor(ctx.env, victim)));
          expect(stale.status).toBe(401);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
