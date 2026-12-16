import fc from 'fast-check';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { charLength } from '../../src/lib/text';
import { pagesRepo } from '../../src/modules/pages/pages.repo';
import { PageService } from '../../src/modules/pages/pages.service';
import { bearer, createPageRow, createUser, insertBlockRow, tokenFor } from '../helpers/app';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();
const NUM_RUNS = 100;
const MISSING_ID = '00000000-0000-4000-8000-000000000000';

async function actor(options: Parameters<typeof createUser>[1] = {}) {
  const user = await createUser(ctx.pool, options);
  return { user, token: tokenFor(ctx.env, user) };
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  return Number((await ctx.pool.query<{ count: string }>(sql, values)).rows[0]!.count);
}

const titleArb = fc
  .string({ unit: 'grapheme', minLength: 0, maxLength: 260 })
  .filter((title) => !title.includes('\u0000'));

describe('page creation and title validation', () => {
  // Feature: block-pages-backend, Property 12: Page creation and title validation
  it('accepts titles of 1 to 200 characters on create and rename, and rejects the rest', async () => {
    const { user, token } = await actor();
    await fc.assert(
      fc.asyncProperty(titleArb, titleArb, async (title, newTitle) => {
        const validRule = (value: string) => charLength(value) >= 1 && charLength(value) <= 200;
        const before = await count('SELECT count(*) FROM pages');

        const created = await request(ctx.app).post('/api/pages').set(bearer(token)).send({ title });
        if (!validRule(title)) {
          expect(created.status).toBe(400);
          expect(created.body.details[0].field).toBe('title');
          expect(await count('SELECT count(*) FROM pages')).toBe(before);
          return;
        }

        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({ title, ownerId: user.id, isPublished: false });
        expect(created.body.id).toEqual(expect.any(String));
        expect(Date.parse(created.body.createdAt)).not.toBeNaN();
        expect(Date.parse(created.body.updatedAt)).not.toBeNaN();

        const fetched = await request(ctx.app).get(`/api/pages/${created.body.id}`).set(bearer(token));
        expect(fetched.body.blocks).toEqual([]);
        const shares = await request(ctx.app).get(`/api/pages/${created.body.id}/shares`).set(bearer(token));
        expect(shares.body).toEqual([]);

        const renamed = await request(ctx.app)
          .patch(`/api/pages/${created.body.id}`)
          .set(bearer(token))
          .send({ title: newTitle });
        if (validRule(newTitle)) {
          expect(renamed.status).toBe(200);
          expect(renamed.body.title).toBe(newTitle);
        } else {
          expect(renamed.status).toBe(400);
          const unchanged = await request(ctx.app).get(`/api/pages/${created.body.id}`).set(bearer(token));
          expect(unchanged.body.title).toBe(title);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects a missing or non-string title', async () => {
    const { token } = await actor();
    for (const body of [{}, { title: 5 }, { title: null }]) {
      expect((await request(ctx.app).post('/api/pages').set(bearer(token)).send(body)).status).toBe(400);
    }
  });

  it('stores text exactly as sent, including SQL metacharacters and HTML', async () => {
    const { token } = await actor();
    const title = `'; DROP TABLE pages; -- <script>alert(1)</script>`;
    const created = await request(ctx.app).post('/api/pages').set(bearer(token)).send({ title });
    expect(created.status).toBe(201);
    const fetched = await request(ctx.app).get(`/api/pages/${created.body.id}`).set(bearer(token));
    expect(fetched.body.title).toBe(title);
  });

  it('updates the page timestamp on rename', async () => {
    const { token } = await actor();
    const created = await request(ctx.app).post('/api/pages').set(bearer(token)).send({ title: 'Before' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const renamed = await request(ctx.app)
      .patch(`/api/pages/${created.body.id}`)
      .set(bearer(token))
      .send({ title: 'After' });
    expect(Date.parse(renamed.body.updatedAt)).toBeGreaterThan(Date.parse(created.body.updatedAt));
  });
});

describe('page list', () => {
  // Feature: block-pages-backend, Property 13: Page list visibility, role and omitted tree
  it('lists exactly the pages a user owns or has a share on, with the role and no tree', async () => {
    const shareArb = fc.constantFrom<'none' | 'editor' | 'viewer'>('none', 'editor', 'viewer');
    const pageArb = fc.record({
      owner: fc.integer({ min: 0, max: 2 }),
      shares: fc.array(shareArb, { minLength: 3, maxLength: 3 }),
    });

    await fc.assert(
      fc.asyncProperty(fc.array(pageArb, { maxLength: 8 }), async (pageSpecs) => {
        await ctx.db.reset();
        const users = await Promise.all([0, 1, 2].map(() => actor()));
        const admin = await actor({ role: 'super_admin' });

        const expected = new Map<string, Map<string, string>>(); // userId -> pageId -> role
        for (const u of [...users, admin]) expected.set(u.user.id, new Map());
        const allPageIds: string[] = [];

        for (const spec of pageSpecs) {
          const pageId = await createPageRow(ctx.pool, users[spec.owner]!.user.id);
          allPageIds.push(pageId);
          await insertBlockRow(ctx.pool, { pageId, key: 'a0' });
          expected.get(users[spec.owner]!.user.id)!.set(pageId, 'owner');
          for (const [index, share] of spec.shares.entries()) {
            if (share === 'none' || index === spec.owner) continue;
            await ctx.pool.query('INSERT INTO page_shares (page_id, user_id, role) VALUES ($1, $2, $3)', [
              pageId,
              users[index]!.user.id,
              share,
            ]);
            expected.get(users[index]!.user.id)!.set(pageId, share);
          }
          expected.get(admin.user.id)!.set(pageId, 'admin');
        }

        for (const u of [...users, admin]) {
          const res = await request(ctx.app).get('/api/pages?limit=100').set(bearer(u.token));
          expect(res.status).toBe(200);
          const actual = new Map<string, string>(res.body.items.map((p: { id: string; role: string }) => [p.id, p.role]));
          expect(actual).toEqual(expected.get(u.user.id));
          expect(res.body.total).toBe(expected.get(u.user.id)!.size);
          for (const item of res.body.items) expect(item).not.toHaveProperty('blocks');
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  // Feature: block-pages-backend, Property 14: Pagination consistency
  it('paginates consistently, newest first with the id as tiebreaker', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 30 }), fc.integer({ min: 1, max: 12 }), async (total, limit) => {
        await ctx.db.reset();
        const { user, token } = await actor();
        for (let i = 0; i < total; i += 1) await createPageRow(ctx.pool, user.id, `Page ${i}`);
        // Force ties on updated_at so the id tiebreaker matters.
        await ctx.pool.query(
          `UPDATE pages SET updated_at = timestamptz '2024-01-01' + (abs(hashtext(id::text)) % 3) * interval '1 minute'`,
        );
        const { rows } = await ctx.pool.query<{ id: string }>('SELECT id FROM pages ORDER BY updated_at DESC, id DESC');
        const expectedOrder = rows.map((r) => r.id);

        const collected: string[] = [];
        const totalPages = Math.ceil(total / limit);
        for (let page = 1; page <= Math.max(totalPages, 1); page += 1) {
          const res = await request(ctx.app).get(`/api/pages?page=${page}&limit=${limit}`).set(bearer(token));
          expect(res.status).toBe(200);
          expect(res.body).toMatchObject({ total, page, limit, totalPages });
          expect(res.body.items.length).toBeLessThanOrEqual(limit);
          collected.push(...res.body.items.map((p: { id: string }) => p.id));
        }
        expect(collected).toEqual(expectedOrder);
        expect(new Set(collected).size).toBe(collected.length);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects limit above 100 and non-positive-integer parameters', async () => {
    const { token } = await actor();
    const invalidArb = fc.oneof(
      fc.integer({ min: 101, max: 1_000_000 }).map((n) => `limit=${n}`),
      fc.integer({ min: -50, max: 0 }).map((n) => `page=${n}`),
      fc.integer({ min: -50, max: 0 }).map((n) => `limit=${n}`),
      fc.stringMatching(/^[a-z]{1,6}$/).map((s) => `page=${s}`),
      fc.double({ min: 0.1, max: 50, noInteger: true }).map((d) => `limit=${d}`),
    );
    await fc.assert(
      fc.asyncProperty(invalidArb, async (query) => {
        const res = await request(ctx.app).get(`/api/pages?${query}`).set(bearer(token));
        expect(res.status).toBe(400);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('defaults to 20 items per page', async () => {
    await ctx.db.reset();
    const { token } = await actor();
    const res = await request(ctx.app).get('/api/pages').set(bearer(token));
    expect(res.body).toMatchObject({ page: 1, limit: 20, total: 0, totalPages: 0, items: [] });
  });
});

describe('page tree', () => {
  it('returns live blocks as a tree ordered byte-wise by position key', async () => {
    const { user, token } = await actor();
    const pageId = await createPageRow(ctx.pool, user.id);
    // Byte order puts uppercase before lowercase: B < Z < a.
    const a = await insertBlockRow(ctx.pool, { pageId, key: 'a', data: { text: 'a' } });
    const z = await insertBlockRow(ctx.pool, { pageId, key: 'Z', data: { text: 'z' } });
    const b = await insertBlockRow(ctx.pool, { pageId, key: 'B', type: 'toggle', data: { title: 'b', collapsed: false } });
    const child2 = await insertBlockRow(ctx.pool, { pageId, key: 'b', parentId: b });
    const child1 = await insertBlockRow(ctx.pool, { pageId, key: 'A', parentId: b });
    const deleted = await insertBlockRow(ctx.pool, { pageId, key: 'C', deleted: true });

    const res = await request(ctx.app).get(`/api/pages/${pageId}`).set(bearer(token));
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('owner');
    expect(res.body.blocks.map((blk: { id: string }) => blk.id)).toEqual([b, z, a]);
    expect(res.body.blocks[0].children.map((blk: { id: string }) => blk.id)).toEqual([child1, child2]);
    expect(JSON.stringify(res.body)).not.toContain(deleted);
    expect(res.body.blocks[1]).toMatchObject({ type: 'text', version: 1, children: [] });
  });

  it('drops the live descendants of a deleted block', async () => {
    const { user, token } = await actor();
    const pageId = await createPageRow(ctx.pool, user.id);
    const toggle = await insertBlockRow(ctx.pool, { pageId, key: 'a', type: 'toggle', deleted: true });
    await insertBlockRow(ctx.pool, { pageId, key: 'a', parentId: toggle });
    const res = await request(ctx.app).get(`/api/pages/${pageId}`).set(bearer(token));
    expect(res.body.blocks).toEqual([]);
  });
});

describe('permission guard on pages', () => {
  it('applies the capability table to owner, editor, viewer, admin, stranger and anonymous', async () => {
    const owner = await actor();
    const editor = await actor();
    const viewer = await actor();
    const stranger = await actor();
    const admin = await actor({ role: 'super_admin' });
    const pageId = await createPageRow(ctx.pool, owner.user.id);
    await ctx.pool.query(`INSERT INTO page_shares VALUES ($1, $2, 'editor'), ($1, $3, 'viewer')`, [
      pageId,
      editor.user.id,
      viewer.user.id,
    ]);

    const statusOf = async (who: { token: string } | null, call: (r: ReturnType<typeof request>) => request.Test) => {
      const req = call(request(ctx.app));
      return (who ? req.set(bearer(who.token)) : req).then((res) => res.status);
    };
    const read = (r: ReturnType<typeof request>) => r.get(`/api/pages/${pageId}`);
    const rename = (r: ReturnType<typeof request>) => r.patch(`/api/pages/${pageId}`).send({ title: 'x' });
    const listShares = (r: ReturnType<typeof request>) => r.get(`/api/pages/${pageId}/shares`);
    const publish = (r: ReturnType<typeof request>) => r.put(`/api/pages/${pageId}/publish`).send({ published: true });

    expect(await statusOf(owner, read)).toBe(200);
    expect(await statusOf(admin, read)).toBe(200);
    expect(await statusOf(editor, read)).toBe(200);
    expect(await statusOf(viewer, read)).toBe(200);
    expect(await statusOf(stranger, read)).toBe(404);
    expect(await statusOf(null, read)).toBe(401);

    expect(await statusOf(editor, rename)).toBe(200);
    expect(await statusOf(viewer, rename)).toBe(403);
    expect(await statusOf(stranger, rename)).toBe(404);
    expect(await statusOf(null, rename)).toBe(401);

    for (const call of [listShares, publish]) {
      expect(await statusOf(editor, call)).toBe(403);
      expect(await statusOf(viewer, call)).toBe(403);
      expect(await statusOf(stranger, call)).toBe(404);
      expect(await statusOf(null, call)).toBe(401);
      expect(await statusOf(owner, call)).toBe(200);
      expect(await statusOf(admin, call)).toBe(200);
    }

    const remove = (r: ReturnType<typeof request>) => r.delete(`/api/pages/${pageId}`);
    expect(await statusOf(editor, remove)).toBe(403);
    expect(await statusOf(viewer, remove)).toBe(403);
    expect(await statusOf(stranger, remove)).toBe(404);
    expect(await count('SELECT count(*) FROM pages WHERE id = $1', [pageId])).toBe(1);
    expect(await statusOf(owner, remove)).toBe(204);
  });

  it('returns 404 for a page that does not exist', async () => {
    const { token } = await actor();
    expect((await request(ctx.app).get(`/api/pages/${MISSING_ID}`).set(bearer(token))).status).toBe(404);
    expect((await request(ctx.app).delete(`/api/pages/${MISSING_ID}`).set(bearer(token))).status).toBe(404);
  });
});

describe('sharing', () => {
  // Feature: block-pages-backend, Property 16: Share validation
  it('accepts only editor or viewer roles and active, existing, non-owner targets', async () => {
    const roleArb = fc.oneof(
      fc.constantFrom('editor', 'viewer'),
      fc.constantFrom('owner', 'admin', '', 'EDITOR'),
      fc.stringMatching(/^[a-z]{1,8}$/),
    );
    const targetArb = fc.constantFrom('active', 'pending', 'missing', 'owner');

    await fc.assert(
      fc.asyncProperty(roleArb, targetArb, fc.boolean(), async (role, targetKind, asAdmin) => {
        await ctx.db.reset();
        const owner = await actor();
        const admin = await actor({ role: 'super_admin' });
        const active = await actor();
        const pending = await actor({ status: 'pending' });
        const pageId = await createPageRow(ctx.pool, owner.user.id);
        const targetId = {
          active: active.user.id,
          pending: pending.user.id,
          missing: MISSING_ID,
          owner: owner.user.id,
        }[targetKind];
        const caller = asAdmin ? admin : owner;

        const res = await request(ctx.app)
          .put(`/api/pages/${pageId}/shares/${targetId}`)
          .set(bearer(caller.token))
          .send({ role });

        const valid = (role === 'editor' || role === 'viewer') && targetKind === 'active';
        if (valid) {
          expect(res.status).toBe(200);
          expect(res.body).toMatchObject({ userId: targetId, role });
          // Granting again updates the same entry.
          const other = role === 'editor' ? 'viewer' : 'editor';
          await request(ctx.app).put(`/api/pages/${pageId}/shares/${targetId}`).set(bearer(caller.token)).send({ role: other });
          const list = await request(ctx.app).get(`/api/pages/${pageId}/shares`).set(bearer(caller.token));
          expect(list.body).toHaveLength(1);
          expect(list.body[0]).toMatchObject({ userId: targetId, role: other, username: active.user.username });
        } else {
          expect(res.status).toBe(400);
          expect(await count('SELECT count(*) FROM page_shares')).toBe(0);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('revokes a share and answers 404 for a missing one', async () => {
    const owner = await actor();
    const collaborator = await actor();
    const pageId = await createPageRow(ctx.pool, owner.user.id);
    await request(ctx.app)
      .put(`/api/pages/${pageId}/shares/${collaborator.user.id}`)
      .set(bearer(owner.token))
      .send({ role: 'viewer' });
    expect((await request(ctx.app).get(`/api/pages/${pageId}`).set(bearer(collaborator.token))).status).toBe(200);

    const url = `/api/pages/${pageId}/shares/${collaborator.user.id}`;
    expect((await request(ctx.app).delete(url).set(bearer(owner.token))).status).toBe(204);
    expect((await request(ctx.app).get(`/api/pages/${pageId}`).set(bearer(collaborator.token))).status).toBe(404);
    expect((await request(ctx.app).delete(url).set(bearer(owner.token))).status).toBe(404);
  });

  it('forbids a collaborator from changing sharing', async () => {
    const owner = await actor();
    const editor = await actor();
    const target = await actor();
    const pageId = await createPageRow(ctx.pool, owner.user.id);
    await ctx.pool.query(`INSERT INTO page_shares VALUES ($1, $2, 'editor')`, [pageId, editor.user.id]);
    const res = await request(ctx.app)
      .put(`/api/pages/${pageId}/shares/${target.user.id}`)
      .set(bearer(editor.token))
      .send({ role: 'viewer' });
    expect(res.status).toBe(403);
  });
});

describe('page deletion', () => {
  async function buildPage(ownerId: string, withBlocks: number, sharedWith: string[]) {
    const pageId = await createPageRow(ctx.pool, ownerId);
    const blockIds: string[] = [];
    for (let i = 0; i < withBlocks; i += 1) {
      const blockId = await insertBlockRow(ctx.pool, { pageId, key: `k${i}` });
      blockIds.push(blockId);
      await ctx.pool.query(
        `INSERT INTO block_history (block_id, page_id, editor_username, kind, version_after)
         VALUES ($1, $2, 'someone', 'create', 1)`,
        [blockId, pageId],
      );
    }
    for (const userId of sharedWith) {
      await ctx.pool.query(`INSERT INTO page_shares VALUES ($1, $2, 'viewer')`, [pageId, userId]);
    }
    return { pageId, blockIds };
  }

  async function remainingRows(pageId: string, blockIds: string[]): Promise<number[]> {
    return [
      await count('SELECT count(*) FROM pages WHERE id = $1', [pageId]),
      await count('SELECT count(*) FROM blocks WHERE page_id = $1', [pageId]),
      await count('SELECT count(*) FROM block_history WHERE block_id = ANY($1::uuid[])', [blockIds]),
      await count('SELECT count(*) FROM page_shares WHERE page_id = $1', [pageId]),
    ];
  }

  // Feature: block-pages-backend, Property 18: Page deletion removes everything atomically
  it('removes the page, blocks, history and shares in one transaction', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 0, max: 3 }),
        fc.boolean(),
        async (blocks, collaborators, asAdmin) => {
          await ctx.db.reset();
          const owner = await actor();
          const admin = await actor({ role: 'super_admin' });
          const shared = await Promise.all(Array.from({ length: collaborators }, () => actor()));
          const { pageId, blockIds } = await buildPage(owner.user.id, blocks, shared.map((s) => s.user.id));
          const bystander = await buildPage(owner.user.id, 1, []);

          // A failure after the delete statement must leave everything in place.
          const failing = new PageService(ctx.pool, {
            ...pagesRepo,
            async delete(db, id) {
              await pagesRepo.delete(db, id);
              throw new Error('injected failure');
            },
          });
          await expect(failing.delete(pageId)).rejects.toThrow('injected failure');
          expect(await remainingRows(pageId, blockIds)).toEqual([1, blocks, blocks, collaborators]);

          const res = await request(ctx.app)
            .delete(`/api/pages/${pageId}`)
            .set(bearer((asAdmin ? admin : owner).token));
          expect(res.status).toBe(204);
          expect(await remainingRows(pageId, blockIds)).toEqual([0, 0, 0, 0]);
          expect(await remainingRows(bystander.pageId, bystander.blockIds)).toEqual([1, 1, 1, 0]);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('public pages', () => {
  // Feature: block-pages-backend, Property 19: Public access matches the publish flag
  it('serves published pages read-only and hides everything else', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 3 }),
        fc.boolean(),
        async (liveBlocks, deletedBlocks, publishFirst) => {
          await ctx.db.reset();
          const owner = await actor();
          const collaborator = await actor();
          const pageId = await createPageRow(ctx.pool, owner.user.id, 'Public title');
          await ctx.pool.query(`INSERT INTO page_shares VALUES ($1, $2, 'editor')`, [pageId, collaborator.user.id]);
          const live: string[] = [];
          const dead: string[] = [];
          for (let i = 0; i < liveBlocks; i += 1) live.push(await insertBlockRow(ctx.pool, { pageId, key: `l${i}` }));
          for (let i = 0; i < deletedBlocks; i += 1) {
            dead.push(await insertBlockRow(ctx.pool, { pageId, key: `d${i}`, deleted: true }));
          }

          const publish = (published: boolean) =>
            request(ctx.app).put(`/api/pages/${pageId}/publish`).set(bearer(owner.token)).send({ published });
          const fetchPublic = () => request(ctx.app).get(`/api/public/pages/${pageId}`);

          if (!publishFirst) {
            const hidden = await fetchPublic();
            expect(hidden.status).toBe(404);
          }

          expect((await publish(true)).status).toBe(200);
          const res = await fetchPublic();
          expect(res.status).toBe(200);
          expect(res.body.title).toBe('Public title');
          expect(res.body.blocks.map((b: { id: string }) => b.id)).toEqual(live);

          const text = JSON.stringify(res.body);
          for (const id of dead) expect(text).not.toContain(id);
          expect(text).not.toContain(owner.user.email);
          expect(text).not.toContain(collaborator.user.email);
          for (const key of ['shares', 'history', 'email', 'ownerId', 'role']) expect(text).not.toContain(`"${key}"`);

          expect((await publish(false)).status).toBe(200);
          expect((await fetchPublic()).status).toBe(404);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('answers 404 for an unknown page and 400 for a malformed identifier', async () => {
    expect((await request(ctx.app).get(`/api/public/pages/${MISSING_ID}`)).status).toBe(404);
    expect((await request(ctx.app).get('/api/public/pages/abc')).status).toBe(400);
  });

  it('answers 401 to every anonymous mutation', async () => {
    const owner = await actor();
    const other = await actor();
    const pageId = await createPageRow(ctx.pool, owner.user.id);
    const blockId = await insertBlockRow(ctx.pool, { pageId, key: 'a' });
    await ctx.pool.query('UPDATE pages SET is_published = true WHERE id = $1', [pageId]);

    const calls = [
      request(ctx.app).post('/api/pages').send({ title: 'x' }),
      request(ctx.app).patch(`/api/pages/${pageId}`).send({ title: 'x' }),
      request(ctx.app).delete(`/api/pages/${pageId}`),
      request(ctx.app).put(`/api/pages/${pageId}/publish`).send({ published: false }),
      request(ctx.app).put(`/api/pages/${pageId}/shares/${other.user.id}`).send({ role: 'viewer' }),
      request(ctx.app).delete(`/api/pages/${pageId}/shares/${other.user.id}`),
      request(ctx.app).post(`/api/pages/${pageId}/blocks`).send({ type: 'text', data: { text: 'x' } }),
    ];
    for (const call of calls) expect((await call).status).toBe(401);
    expect(await count('SELECT count(*) FROM blocks WHERE id = $1', [blockId])).toBe(1);
  });
});
