import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { blocksRepo, BlocksRepo } from '../../src/modules/blocks/blocks.repo';
import { BlockService } from '../../src/modules/blocks/blocks.service';
import { pagesRepo } from '../../src/modules/pages/pages.repo';
import type { AccessContext } from '../../src/modules/pages/permissions';
import { Actor, blockApi, makeActor, newPage } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();
const NUM_RUNS = 100;

type Op = 'update' | 'badUpdate' | 'staleUpdate' | 'move' | 'selfMove' | 'delete' | 'restore' | 'deleteAgain';

describe('edit history', () => {
  // Feature: block-pages-backend, Property 42: One history entry per successful change
  it('records exactly one complete entry per successful change, newest first', async () => {
    const opArb = fc.constantFrom<Op>('update', 'badUpdate', 'staleUpdate', 'move', 'selfMove', 'delete', 'restore', 'deleteAgain');
    const owner = await makeActor(ctx);
    const editor = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    await ctx.pool.query(`INSERT INTO page_shares VALUES ($1, $2, 'editor')`, [pageId, editor.user.id]);

    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(opArb, fc.boolean()), { maxLength: 10 }), async (ops) => {
        const ownerApi = blockApi(ctx, owner.token);
        const toggle = (await ownerApi.toggle(pageId, 'anchor')).body;
        const block = (await ownerApi.create(pageId, { type: 'heading', data: { level: 1, text: 'v1' } })).body;
        const expected: { kind: string; editor: Actor; before: unknown; after: unknown; version: number }[] = [
          { kind: 'create', editor: owner, before: null, after: block.data, version: 1 },
        ];
        let version = 1;
        let deleted = false;
        let data: unknown = block.data;
        let position = { pageId, parentId: null as string | null, positionKey: block.positionKey };

        for (const [op, byEditor] of ops) {
          const who = byEditor ? editor : owner;
          const api = blockApi(ctx, who.token);
          if (op === 'update' && !deleted) {
            const next = { level: 2, text: `v${version + 1}` };
            const res = await api.update(block.id, { data: next, version });
            expect(res.status).toBe(200);
            expected.push({ kind: 'update', editor: who, before: data, after: next, version: (version += 1) });
            data = next;
          } else if (op === 'badUpdate') {
            expect((await api.update(block.id, { data: { level: 9, text: 'x' }, version })).status).toBe(deleted ? 404 : 400);
          } else if (op === 'staleUpdate') {
            expect((await api.update(block.id, { data: { level: 1, text: 'x' }, version: version + 5 })).status).toBe(
              deleted ? 404 : 409,
            );
          } else if (op === 'move' && !deleted) {
            const placement = position.parentId ? { type: 'top' } : { type: 'inside', referenceBlockId: toggle.id };
            const res = await api.move(block.id, { version, placement });
            expect(res.status).toBe(200);
            const next = { pageId, parentId: res.body.parentId, positionKey: res.body.positionKey };
            expected.push({ kind: 'move', editor: who, before: position, after: next, version: (version += 1) });
            position = next;
          } else if (op === 'selfMove') {
            const res = await api.move(block.id, { version, placement: { type: 'after', referenceBlockId: block.id } });
            expect(res.status).toBe(deleted ? 404 : 422);
          } else if (op === 'delete' && !deleted) {
            expect((await api.remove(block.id)).status).toBe(200);
            expected.push({ kind: 'delete', editor: who, before: data, after: null, version: (version += 1) });
            deleted = true;
          } else if (op === 'deleteAgain' && deleted) {
            expect((await api.remove(block.id)).status).toBe(404);
          } else if (op === 'restore' && deleted) {
            expect((await api.restore(block.id)).status).toBe(200);
            expected.push({ kind: 'restore', editor: who, before: null, after: data, version: (version += 1) });
            deleted = false;
          }
        }

        // History stays readable while the block is soft-deleted (Req 18.5).
        const res = await ownerApi.history(block.id, '?limit=100');
        expect(res.status).toBe(200);
        expect(res.body.total).toBe(expected.length);
        const newestFirst = [...expected].reverse();
        expect(res.body.items).toHaveLength(newestFirst.length);
        res.body.items.forEach((item: Record<string, unknown>, i: number) => {
          const want = newestFirst[i]!;
          expect(item).toMatchObject({
            blockId: block.id,
            pageId,
            kind: want.kind,
            editorId: want.editor.user.id,
            editorUsername: want.editor.user.username,
            dataBefore: want.before,
            dataAfter: want.after,
            versionAfter: want.version,
          });
          expect(Date.parse(item.createdAt as string)).not.toBeNaN();
        });
        for (let i = 1; i < res.body.items.length; i += 1) {
          expect(Date.parse(res.body.items[i - 1].createdAt)).toBeGreaterThanOrEqual(Date.parse(res.body.items[i].createdAt));
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('paginates history and hides it from users without read permission', async () => {
    const owner = await makeActor(ctx);
    const viewer = await makeActor(ctx);
    const stranger = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    await ctx.pool.query(`INSERT INTO page_shares VALUES ($1, $2, 'viewer')`, [pageId, viewer.user.id]);
    const api = blockApi(ctx, owner.token);
    const block = (await api.text(pageId, 'v1')).body;
    for (let v = 1; v <= 4; v += 1) await api.update(block.id, { data: { text: `v${v + 1}` }, version: v });

    const pages = [await api.history(block.id, '?limit=2&page=1'), await api.history(block.id, '?limit=2&page=2'), await api.history(block.id, '?limit=2&page=3')];
    expect(pages.map((p) => p.body.items.length)).toEqual([2, 2, 1]);
    expect(pages[0]!.body).toMatchObject({ total: 5, totalPages: 3, page: 1, limit: 2 });
    expect(pages.flatMap((p) => p.body.items.map((i: { versionAfter: number }) => i.versionAfter))).toEqual([5, 4, 3, 2, 1]);
    expect((await api.history(block.id, '?limit=101')).status).toBe(400);

    expect((await blockApi(ctx, viewer.token).history(block.id)).status).toBe(200);
    expect((await blockApi(ctx, stranger.token).history(block.id)).status).toBe(404);
  });
});

/** Everything a failed operation must leave untouched. */
async function snapshot() {
  const blocks = await ctx.pool.query(
    `SELECT id, page_id, parent_id, type, data, position_key, version, search_text, deleted_at, deletion_batch_id, updated_at
       FROM blocks ORDER BY id`,
  );
  const history = await ctx.pool.query('SELECT * FROM block_history ORDER BY id');
  const pages = await ctx.pool.query('SELECT id, updated_at FROM pages ORDER BY id');
  return { blocks: blocks.rows, history: history.rows, pages: pages.rows };
}

async function accessFor(actor: Actor, pageId: string): Promise<AccessContext> {
  const page = (await pagesRepo.findWithShare(ctx.pool, actor.user.id, pageId))!;
  return { user: actor.user, page, role: 'owner' };
}

describe('atomic failure', () => {
  // Feature: block-pages-backend, Property 38: Failed operations leave no partial state
  it('rolls back every write, history included, when a failure is injected after the first write', async () => {
    const failurePoints: (keyof BlocksRepo)[] = ['recordHistory', 'touchPages'];
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('create', 'update', 'move', 'moveAcrossPages', 'delete', 'restore'),
        fc.constantFrom(...failurePoints),
        async (operation, failAt) => {
          const owner = await makeActor(ctx);
          const api = blockApi(ctx, owner.token);
          const pageId = await newPage(ctx, owner.user.id);
          const otherPage = await newPage(ctx, owner.user.id);
          const toggle = (await api.toggle(pageId, 'parent')).body;
          await api.text(pageId, 'child', { type: 'inside', referenceBlockId: toggle.id });
          const loose = (await api.text(pageId, 'loose')).body;
          const removed = (await api.text(pageId, 'removed')).body;
          await api.remove(removed.id);

          const failing: BlocksRepo = {
            ...blocksRepo,
            [failAt]: async (...args: unknown[]) => {
              await (blocksRepo[failAt] as (...a: unknown[]) => Promise<unknown>)(...args);
              throw new Error('injected failure');
            },
          };
          // Cross-page moves also fail right after the descendants are re-homed.
          if (operation === 'moveAcrossPages') {
            failing.moveDescendantsToPage = async (...args) => {
              await blocksRepo.moveDescendantsToPage(...args);
              throw new Error('injected failure');
            };
          }
          const service = new BlockService(ctx.pool, failing);
          const access = await accessFor(owner, pageId);
          const before = await snapshot();

          const run = {
            create: () => service.create(access, { type: 'text', data: { text: 'new' }, placement: { type: 'inside', referenceBlockId: toggle.id } }),
            update: () => service.update(access, loose.id, { data: { text: 'changed' }, version: 1 }),
            move: () => service.move(access, loose.id, { version: 1, placement: { type: 'inside', referenceBlockId: toggle.id } }),
            moveAcrossPages: () => service.move(access, toggle.id, { version: 1, targetPageId: otherPage, placement: { type: 'top' } }),
            delete: () => service.softDelete(access, toggle.id),
            restore: () => service.restore(access, removed.id),
          }[operation];
          await expect(run()).rejects.toThrow('injected failure');
          expect(await snapshot()).toEqual(before);

          // The same call with the real repository succeeds afterwards.
          const ok = new BlockService(ctx.pool);
          const okRun = {
            create: () => ok.create(access, { type: 'text', data: { text: 'new' } }),
            update: () => ok.update(access, loose.id, { data: { text: 'changed' }, version: 1 }),
            move: () => ok.move(access, loose.id, { version: 1, placement: { type: 'top' } }),
            moveAcrossPages: () => ok.move(access, toggle.id, { version: 1, targetPageId: otherPage, placement: { type: 'top' } }),
            delete: () => ok.softDelete(access, toggle.id),
            restore: () => ok.restore(access, removed.id),
          }[operation];
          await expect(okRun()).resolves.toBeDefined();
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
