import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { purgeExpiredBlocks } from '../../src/modules/blocks/purge';
import { BlockApi, blockApi, countRows, makeActor, newPage, storedBlocks, treeShape } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();
const NUM_RUNS = 100;
const HOUR = 3_600_000;

/** Random tree: each node is top-level or inside an earlier toggle, nesting at most 3 toggles. */
const treeSpecArb = fc.array(fc.record({ toggle: fc.boolean(), parent: fc.nat(), nest: fc.boolean() }), {
  minLength: 1,
  maxLength: 10,
});

async function buildTree(api: BlockApi, pageId: string, spec: { toggle: boolean; parent: number; nest: boolean }[]) {
  const ids: string[] = [];
  const parentOf = new Map<string, string | null>();
  const level = new Map<string, number>();
  for (const node of spec) {
    const toggles = [...level.keys()].filter((t) => !node.toggle || level.get(t)! < 3);
    const parent = node.nest && toggles.length ? toggles[node.parent % toggles.length]! : null;
    const placement = parent ? ({ type: 'inside', referenceBlockId: parent } as const) : undefined;
    const res = node.toggle ? await api.toggle(pageId, 't', placement) : await api.text(pageId, 'x', placement);
    expect(res.status).toBe(201);
    ids.push(res.body.id);
    parentOf.set(res.body.id, parent);
    if (node.toggle) level.set(res.body.id, (parent ? level.get(parent)! : 0) + 1);
  }
  const descendantsOf = (id: string): string[] =>
    ids.filter((other) => {
      for (let p = parentOf.get(other) ?? null; p; p = parentOf.get(p) ?? null) if (p === id) return true;
      return false;
    });
  return { ids, descendantsOf };
}

async function pageState(api: BlockApi, pageId: string) {
  return {
    tree: treeShape((await api.page(pageId)).body.blocks),
    rows: (await storedBlocks(ctx, 'page_id = $1', [pageId])).map(({ version: _v, ...row }) => row),
  };
}

describe('delete and restore', () => {
  // Feature: block-pages-backend, Property 39: Delete then restore returns the original state
  it('restores the tree exactly, leaving blocks deleted by an earlier action deleted', async () => {
    await fc.assert(
      fc.asyncProperty(treeSpecArb, fc.nat(), fc.option(fc.nat(), { nil: undefined }), fc.boolean(),
        async (spec, pick, earlierPick, moveFirst) => {
          const owner = await makeActor(ctx);
          const api = blockApi(ctx, owner.token);
          let pageId = await newPage(ctx, owner.user.id);
          const { ids, descendantsOf } = await buildTree(api, pageId, spec);
          const target = ids[pick % ids.length]!;

          // Optionally move the block to another page first (Req 17.14).
          if (moveFirst) {
            const other = await newPage(ctx, owner.user.id);
            expect((await api.move(target, { version: 1, targetPageId: other, placement: { type: 'top' } })).status).toBe(200);
            pageId = other;
          }
          // Optionally delete one descendant separately, before the block itself.
          const descendants = descendantsOf(target);
          if (earlierPick !== undefined && descendants.length > 0) {
            expect((await api.remove(descendants[earlierPick % descendants.length]!)).status).toBe(200);
          }

          const before = await pageState(api, pageId);
          const versionBefore = (await storedBlocks(ctx, 'id = $1', [target]))[0]!.version;

          const deleted = await api.remove(target);
          expect(deleted.status).toBe(200);
          expect(deleted.body.deletedCount).toBeGreaterThanOrEqual(1);
          const whileDeleted = await storedBlocks(ctx, 'page_id = $1', [pageId]);
          for (const id of [target, ...descendants]) {
            const row = whileDeleted.find((b) => b.id === id)!;
            expect(row.deleted).toBe(true);
            const original = before.rows.find((b) => b.id === id)!;
            // Parent, key and page are kept while deleted (Req 17.2).
            expect([row.parentId, row.positionKey, row.pageId]).toEqual([original.parentId, original.positionKey, original.pageId]);
          }

          const restored = await api.restore(target);
          expect(restored.status).toBe(200);
          expect(restored.body.pageId).toBe(pageId);
          expect(await pageState(api, pageId)).toEqual(before);
          expect((await storedBlocks(ctx, 'id = $1', [target]))[0]!.version).toBe(versionBefore + 2);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  // Feature: block-pages-backend, Property 40: Restore window and parent rules
  it('answers 410 after 7 days and 409 while the parent is deleted, leaving the block deleted', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.integer({ min: 0, max: 166 }), fc.integer({ min: 170, max: 24 * 30 })),
        fc.boolean(),
        async (ageHours, parentDeletedToo) => {
          const owner = await makeActor(ctx);
          const api = blockApi(ctx, owner.token);
          const pageId = await newPage(ctx, owner.user.id);
          const parent = (await api.toggle(pageId, 'parent')).body;
          const child = (await api.text(pageId, 'child', { type: 'inside', referenceBlockId: parent.id })).body;

          expect((await api.remove(child.id)).status).toBe(200);
          if (parentDeletedToo) expect((await api.remove(parent.id)).status).toBe(200);
          await ctx.pool.query(`UPDATE blocks SET deleted_at = now() - $2 * interval '1 hour' WHERE id = $1`, [
            child.id,
            ageHours,
          ]);
          const expired = ageHours > 168;

          const res = await api.restore(child.id);
          if (expired) {
            expect(res.status).toBe(410);
            expect(res.body.code).toBe('RESTORE_EXPIRED');
          } else if (parentDeletedToo) {
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('PARENT_DELETED');
            expect(res.body.message).toMatch(/restore the parent first/i);
          } else {
            expect(res.status).toBe(200);
            return;
          }
          expect((await storedBlocks(ctx, 'id = $1', [child.id]))[0]!.deleted).toBe(true);

          if (parentDeletedToo && !expired) {
            // Restoring the parent does not bring back the separately deleted child.
            expect((await api.restore(parent.id)).status).toBe(200);
            expect((await storedBlocks(ctx, 'id = $1', [child.id]))[0]!.deleted).toBe(true);
            expect((await api.restore(child.id)).status).toBe(200);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('answers 404 when restoring a live block or deleting a deleted one', async () => {
    const owner = await makeActor(ctx);
    const api = blockApi(ctx, owner.token);
    const pageId = await newPage(ctx, owner.user.id);
    const block = (await api.text(pageId, 'x')).body;
    expect((await api.restore(block.id)).status).toBe(404);
    expect((await api.remove(block.id)).status).toBe(200);
    expect((await api.remove(block.id)).status).toBe(404);
    expect((await api.get(block.id)).status).toBe(404);
  });
});

describe('deleted list and purge', () => {
  // Feature: block-pages-backend, Property 41: Deleted list and purge follow the 7-day window
  it('lists deletions within 7 days and purges exactly the older ones with their history', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.oneof(fc.integer({ min: 0, max: 166 }), fc.integer({ min: 170, max: 400 })), { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 0, max: 3 }),
        async (ages, liveCount) => {
          await ctx.db.reset();
          const owner = await makeActor(ctx);
          const api = blockApi(ctx, owner.token);
          const pageId = await newPage(ctx, owner.user.id);
          const live: string[] = [];
          for (let i = 0; i < liveCount; i += 1) live.push((await api.text(pageId, `live${i}`)).body.id);

          const deleted: { id: string; childId: string; age: number }[] = [];
          for (const age of ages) {
            const toggle = (await api.toggle(pageId, `d${age}`)).body;
            const child = (await api.text(pageId, 'c', { type: 'inside', referenceBlockId: toggle.id })).body;
            expect((await api.remove(toggle.id)).status).toBe(200);
            await ctx.pool.query(
              `UPDATE blocks SET deleted_at = now() - $2 * interval '1 hour' WHERE deletion_batch_id =
                 (SELECT deletion_batch_id FROM blocks WHERE id = $1)`,
              [toggle.id, age],
            );
            deleted.push({ id: toggle.id, childId: child.id, age });
          }
          const recent = deleted.filter((d) => d.age < 168);
          const old = deleted.filter((d) => d.age > 168);

          const list = await api.deleted(pageId);
          expect(list.status).toBe(200);
          const listed = new Set(list.body.map((b: { id: string }) => b.id));
          expect(listed).toEqual(new Set(recent.flatMap((d) => [d.id, d.childId])));
          for (const item of list.body) {
            expect(Date.parse(item.restorableUntil) - Date.parse(item.deletedAt)).toBe(7 * 24 * HOUR);
          }

          const removed = await purgeExpiredBlocks(ctx.pool);
          // The DELETE counts the batch roots; children go by cascade.
          expect(removed).toBeGreaterThanOrEqual(old.length);
          const remaining = new Set((await storedBlocks(ctx)).map((b) => b.id));
          for (const d of old) {
            expect(remaining.has(d.id)).toBe(false);
            expect(remaining.has(d.childId)).toBe(false);
            expect(await countRows(ctx, 'SELECT count(*) FROM block_history WHERE block_id = ANY($1::uuid[])', [[d.id, d.childId]])).toBe(0);
          }
          for (const d of recent) {
            expect(remaining.has(d.id)).toBe(true);
            expect(remaining.has(d.childId)).toBe(true);
          }
          for (const id of live) expect(remaining.has(id)).toBe(true);
          // A purged block can no longer be restored.
          if (old[0]) expect((await api.restore(old[0].id)).status).toBe(404);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('restricts the deleted list to editors of the page', async () => {
    const owner = await makeActor(ctx);
    const viewer = await makeActor(ctx);
    const stranger = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    await ctx.pool.query(`INSERT INTO page_shares VALUES ($1, $2, 'viewer')`, [pageId, viewer.user.id]);
    expect((await blockApi(ctx, viewer.token).deleted(pageId)).status).toBe(403);
    expect((await blockApi(ctx, stranger.token).deleted(pageId)).status).toBe(404);
    expect((await blockApi(ctx, owner.token).deleted(pageId)).status).toBe(200);
  });
});
