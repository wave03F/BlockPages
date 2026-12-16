import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  Actor,
  blockApi,
  BlockApi,
  flattenTree,
  makeActor,
  newPage,
  PlacementBody,
  share,
  storedBlocks,
  TreeNode,
  treeShape,
} from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();
const NUM_RUNS = 100;

interface Built {
  root: string;
  ids: string[];
  toggles: string[];
}

/**
 * Builds a toggle subtree on a page: a root toggle and `spec.length` children,
 * each placed inside a random existing toggle of the subtree while nesting
 * stays within 3 levels. Some children are soft-deleted afterwards.
 */
async function buildSubtree(
  api: BlockApi,
  pageId: string,
  spec: { toggle: boolean; parent: number; deleted: boolean }[],
): Promise<Built> {
  const root = (await api.toggle(pageId, 'root')).body.id as string;
  const ids = [root];
  const toggles = [root];
  const level = new Map([[root, 1]]);
  for (const child of spec) {
    const candidates = toggles.filter((t) => !child.toggle || level.get(t)! < 3);
    const parent = candidates[child.parent % candidates.length]!;
    const placement: PlacementBody = { type: 'inside', referenceBlockId: parent };
    const res = child.toggle ? await api.toggle(pageId, 't', placement) : await api.text(pageId, 'x', placement);
    expect(res.status).toBe(201);
    ids.push(res.body.id);
    if (child.toggle) {
      toggles.push(res.body.id);
      level.set(res.body.id, level.get(parent)! + 1);
    }
  }
  for (const [i, child] of spec.entries()) {
    if (child.deleted) await api.remove(ids[i + 1]!);
  }
  return { root, ids, toggles };
}

const subtreeSpec = fc.array(fc.record({ toggle: fc.boolean(), parent: fc.nat(), deleted: fc.boolean() }), {
  maxLength: 7,
});

describe('cross-page move', () => {
  // Feature: block-pages-backend, Property 36: Cross-page move carries the subtree
  it('moves the block and every descendant to the target page and keeps their parents and keys', async () => {
    await fc.assert(
      fc.asyncProperty(subtreeSpec, fc.integer({ min: 0, max: 3 }), fc.constantFrom('top', 'after', 'inside'), fc.nat(),
        async (spec, targetBlocks, placementType, pick) => {
          const owner = await makeActor(ctx);
          const api = blockApi(ctx, owner.token);
          const source = await newPage(ctx, owner.user.id, 'source');
          const target = await newPage(ctx, owner.user.id, 'target');
          await api.text(source, 'stays');
          const built = await buildSubtree(api, source, spec);
          const targetIds: string[] = [];
          for (let i = 0; i < targetBlocks; i += 1) {
            targetIds.push((await (i % 2 ? api.toggle(target, `t${i}`) : api.text(target, `x${i}`))).body.id);
          }

          const subtreeBefore = await storedBlocks(ctx, 'id = ANY($1::uuid[])', [built.ids]);
          const shapeBefore = treeShape((await api.page(source)).body.blocks.find((b: { id: string }) => b.id === built.root).children);

          let placement: PlacementBody = { type: 'top' };
          const targetToggles = targetIds.filter((_, i) => i % 2 === 1);
          if (placementType === 'after' && targetIds.length) {
            placement = { type: 'after', referenceBlockId: targetIds[pick % targetIds.length]! };
          } else if (placementType === 'inside' && targetToggles.length) {
            placement = { type: 'inside', referenceBlockId: targetToggles[pick % targetToggles.length]! };
          }
          const res = await api.move(built.root, { version: 1, targetPageId: target, placement });

          // Moving into a toggle may exceed the nesting limit; that is the only allowed failure.
          if (res.status === 422) {
            expect(placement.type).toBe('inside');
            expect(await storedBlocks(ctx, 'id = ANY($1::uuid[])', [built.ids])).toEqual(subtreeBefore);
            return;
          }
          expect(res.status).toBe(200);
          expect(res.body.pageId).toBe(target);

          const subtreeAfter = await storedBlocks(ctx, 'id = ANY($1::uuid[])', [built.ids]);
          for (const row of subtreeAfter) {
            expect(row.pageId).toBe(target);
            if (row.id === built.root) continue;
            const old = subtreeBefore.find((b) => b.id === row.id)!;
            expect({ ...row, pageId: old.pageId }).toEqual(old);
          }
          const movedNode = flattenNodes<TreeNode>((await api.page(target)).body.blocks).find((b) => b.id === built.root)!;
          expect(treeShape(movedNode.children)).toEqual(shapeBefore);
          expect(flattenTree((await api.page(source)).body.blocks)).toHaveLength(1);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

function flattenNodes<T extends { children: T[] }>(nodes: T[]): T[] {
  return nodes.flatMap((node) => [node, ...flattenNodes(node.children)]);
}

describe('cycle rejection', () => {
  // Feature: block-pages-backend, Property 37: Cycles and self-references are rejected
  it('rejects moves into the block itself or its descendants with 422 and changes nothing', async () => {
    await fc.assert(
      fc.asyncProperty(
        subtreeSpec.map((spec) => spec.map((s) => ({ ...s, deleted: false }))),
        fc.constantFrom('insideSelf', 'afterSelf', 'insideDescendant', 'afterDescendant'),
        fc.nat(),
        async (spec, kind, pick) => {
          const owner = await makeActor(ctx);
          const api = blockApi(ctx, owner.token);
          const pageId = await newPage(ctx, owner.user.id);
          const built = await buildSubtree(api, pageId, spec);
          const descendants = built.ids.slice(1);
          const descendantToggles = built.toggles.slice(1);

          let placement: PlacementBody;
          if (kind === 'insideSelf' || (kind === 'insideDescendant' && descendantToggles.length === 0)) {
            placement = { type: 'inside', referenceBlockId: built.root };
          } else if (kind === 'afterSelf' || descendants.length === 0) {
            placement = { type: 'after', referenceBlockId: built.root };
          } else if (kind === 'insideDescendant') {
            placement = { type: 'inside', referenceBlockId: descendantToggles[pick % descendantToggles.length]! };
          } else {
            placement = { type: 'after', referenceBlockId: descendants[pick % descendants.length]! };
          }

          const before = await storedBlocks(ctx, 'page_id = $1', [pageId]);
          const res = await api.move(built.root, { version: 1, placement });
          expect(res.status).toBe(422);
          expect(res.body.code).toBe('UNPROCESSABLE');
          expect(await storedBlocks(ctx, 'page_id = $1', [pageId])).toEqual(before);
          expect(await ctx.pool.query(`SELECT 1 FROM block_history WHERE kind = 'move' AND block_id = $1`, [built.root]))
            .toMatchObject({ rowCount: 0 });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

type Role = 'owner' | 'editor' | 'viewer' | 'none' | 'admin';

async function pageWithRole(actor: Actor, other: Actor, role: Role): Promise<string> {
  if (role === 'owner') return newPage(ctx, actor.user.id);
  const pageId = await newPage(ctx, other.user.id);
  if (role === 'editor' || role === 'viewer') await share(ctx, pageId, actor.user.id, role);
  return pageId;
}

describe('cross-page move permissions', () => {
  // Feature: block-pages-backend, Property 11: Cross-page move requires edit on both pages
  it('succeeds only with edit permission on both the source and the target page', async () => {
    const roleArb = fc.constantFrom<Role>('owner', 'editor', 'viewer', 'none');
    await fc.assert(
      fc.asyncProperty(roleArb, roleArb, fc.boolean(), async (sourceRole, targetRole, asAdmin) => {
        const other = await makeActor(ctx);
        const actor = await makeActor(ctx, asAdmin ? { role: 'super_admin' } : {});
        const source = await pageWithRole(actor, other, sourceRole);
        const target = await pageWithRole(actor, other, targetRole);
        const ownerApi = blockApi(ctx, sourceRole === 'owner' ? actor.token : other.token);
        const block = (await ownerApi.toggle(source, 'moving')).body;
        await ownerApi.text(source, 'child', { type: 'inside', referenceBlockId: block.id });

        const before = await storedBlocks(ctx, 'page_id = ANY($1::uuid[])', [[source, target]]);
        const res = await blockApi(ctx, actor.token).move(block.id, {
          version: 1,
          targetPageId: target,
          placement: { type: 'top' },
        });

        const canEdit = (role: Role) => asAdmin || role === 'owner' || role === 'editor';
        if (canEdit(sourceRole) && canEdit(targetRole)) {
          expect(res.status).toBe(200);
          expect(res.body.pageId).toBe(target);
          return;
        }
        const expected = (role: Role) => (asAdmin ? 200 : role === 'none' ? 404 : role === 'viewer' ? 403 : 200);
        expect(res.status).toBe(expected(sourceRole) !== 200 ? expected(sourceRole) : expected(targetRole));
        expect(await storedBlocks(ctx, 'page_id = ANY($1::uuid[])', [[source, target]])).toEqual(before);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('move scenarios', () => {
  async function setup() {
    const owner = await makeActor(ctx);
    const api = blockApi(ctx, owner.token);
    const pageId = await newPage(ctx, owner.user.id);
    return { owner, api, pageId };
  }

  it('reorders blocks within a page', async () => {
    const { api, pageId } = await setup();
    const [a, b, c] = [
      (await api.text(pageId, 'a')).body,
      (await api.text(pageId, 'b')).body,
      (await api.text(pageId, 'c')).body,
    ];
    expect((await api.move(c.id, { version: 1, placement: { type: 'top' } })).status).toBe(200);
    expect((await api.move(a.id, { version: 1, placement: { type: 'after', referenceBlockId: b.id } })).status).toBe(200);
    expect(flattenTree((await api.page(pageId)).body.blocks)).toEqual([c.id, b.id, a.id]);
  });

  it('moves a block into a toggle and back out to the top level', async () => {
    const { api, pageId } = await setup();
    const toggle = (await api.toggle(pageId, 'fold')).body;
    const block = (await api.text(pageId, 'loose')).body;
    const inside = await api.move(block.id, { version: 1, placement: { type: 'inside', referenceBlockId: toggle.id } });
    expect(inside.body.parentId).toBe(toggle.id);
    const tree = (await api.page(pageId)).body.blocks;
    expect(tree.map((b: { id: string }) => b.id)).toEqual([toggle.id]);
    expect(tree[0].children.map((b: { id: string }) => b.id)).toEqual([block.id]);

    const out = await api.move(block.id, { version: 2, placement: { type: 'after', referenceBlockId: toggle.id } });
    expect(out.body.parentId).toBeNull();
    expect(flattenTree((await api.page(pageId)).body.blocks)).toEqual([toggle.id, block.id]);
  });

  it('records the previous and new position in a move history entry', async () => {
    const { owner, api, pageId } = await setup();
    const other = await newPage(ctx, owner.user.id);
    const block = (await api.text(pageId, 'x')).body;
    const moved = await api.move(block.id, { version: 1, targetPageId: other, placement: { type: 'top' } });
    const history = await api.history(block.id);
    expect(history.body.items[0]).toMatchObject({
      kind: 'move',
      pageId: other,
      dataBefore: { pageId, parentId: null, positionKey: block.positionKey },
      dataAfter: { pageId: other, parentId: null, positionKey: moved.body.positionKey },
      versionAfter: 2,
      editorId: owner.user.id,
      editorUsername: owner.user.username,
    });
  });

  it('answers 404 for a deleted block or a deleted reference, and 400 for a missing placement', async () => {
    const { api, pageId } = await setup();
    const a = (await api.text(pageId, 'a')).body;
    const b = (await api.text(pageId, 'b')).body;
    await api.remove(a.id);
    expect((await api.move(a.id, { version: 2, placement: { type: 'top' } })).status).toBe(404);
    expect((await api.move(b.id, { version: 1, placement: { type: 'after', referenceBlockId: a.id } })).status).toBe(404);
    expect((await api.move(b.id, { version: 1 })).status).toBe(400);
    const missingTarget = await api.move(b.id, {
      version: 1,
      targetPageId: '00000000-0000-4000-8000-000000000000',
      placement: { type: 'top' },
    });
    expect(missingTarget.status).toBe(404);
  });
});
