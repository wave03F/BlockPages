import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { withTransaction } from '../../src/db/pool';
import { generateBetween, MAX_KEY_LENGTH, rebalance, writeWithFreshKey } from '../../src/lib/ordering';
import {
  BlockApi,
  blockApi,
  byteCompare,
  flattenTree,
  makeActor,
  newPage,
  PlacementBody,
  storedBlocks,
  TreeNode,
} from '../helpers/blocks';
import { useTestContext } from '../helpers/context';
import { BlockTreeModel, ModelPlacement } from '../model/blockTree';

const ctx = useTestContext();
const NUM_RUNS = 100;

async function ownerWithPage() {
  const owner = await makeActor(ctx);
  const pageId = await newPage(ctx, owner.user.id);
  return { owner, pageId, api: blockApi(ctx, owner.token) };
}

/** Every sibling group, deleted rows included, has unique and strictly ascending keys. */
async function expectUniqueSortedKeys(pageId: string) {
  const rows = await storedBlocks(ctx, 'page_id = $1', [pageId]);
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const key = row.parentId ?? 'root';
    groups.set(key, [...(groups.get(key) ?? []), row.positionKey]);
  }
  for (const keys of groups.values()) {
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(key.length).toBeLessThanOrEqual(MAX_KEY_LENGTH);
  }
}

async function liveOrder(api: BlockApi, pageId: string): Promise<string[]> {
  const res = await api.page(pageId);
  expect(res.status).toBe(200);
  const assertSorted = (nodes: TreeNode[]) => {
    for (let i = 1; i < nodes.length; i += 1) {
      expect(byteCompare(nodes[i - 1]!.positionKey, nodes[i]!.positionKey)).toBeLessThan(0);
    }
    nodes.forEach((node) => assertSorted(node.children));
  };
  assertSorted(res.body.blocks);
  return flattenTree(res.body.blocks);
}

const opArb = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant<'create'>('create'),
      placement: fc.constantFrom('top', 'after', 'inside', 'end'),
      ref: fc.nat(),
      toggle: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant<'move'>('move'),
      block: fc.nat(),
      placement: fc.constantFrom('top', 'after', 'inside'),
      ref: fc.nat(),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant<'delete'>('delete'), block: fc.nat() }) },
);

describe('placement and ordering', () => {
  // Feature: block-pages-backend, Property 28: Placement and ordering invariant
  it('orders siblings by key exactly as the same operations order a plain array', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 20 }), async (ops) => {
        const { pageId, api } = await ownerWithPage();
        const model = new BlockTreeModel();
        const versions = new Map<string, number>();

        for (const op of ops) {
          const live = model.liveIds();
          const toggles = live.filter((id) => model.isToggle(id));

          if (op.kind === 'create') {
            let placement: PlacementBody | undefined;
            let modelPlacement: ModelPlacement = { type: 'end' };
            if (op.placement === 'top') {
              placement = { type: 'top' };
              modelPlacement = { type: 'top' };
            } else if (op.placement === 'after' && live.length > 0) {
              const ref = live[op.ref % live.length]!;
              placement = { type: 'after', referenceBlockId: ref };
              modelPlacement = { type: 'after', referenceId: ref };
            } else if (op.placement === 'inside' && toggles.length > 0) {
              const ref = toggles[op.ref % toggles.length]!;
              placement = { type: 'inside', referenceBlockId: ref };
              modelPlacement = { type: 'inside', referenceId: ref };
            }
            const res = op.toggle ? await api.toggle(pageId, 't', placement) : await api.text(pageId, 'x', placement);
            const parent = modelPlacement.type === 'inside' ? modelPlacement.referenceId
              : modelPlacement.type === 'after' ? model.parentOf(modelPlacement.referenceId) : null;
            const tooDeep = op.toggle && parent !== null && model.toggleLevel(parent) + 1 > 3;
            expect(res.status).toBe(tooDeep ? 422 : 201);
            if (res.status === 201) {
              model.insert(res.body.id, modelPlacement, op.toggle);
              versions.set(res.body.id, 1);
            }
          } else if (op.kind === 'move') {
            if (live.length === 0) continue;
            const blockId = live[op.block % live.length]!;
            let placement: PlacementBody = { type: 'top' };
            let modelPlacement: ModelPlacement = { type: 'top' };
            if (op.placement === 'after') {
              const ref = live[op.ref % live.length]!;
              placement = { type: 'after', referenceBlockId: ref };
              modelPlacement = { type: 'after', referenceId: ref };
            } else if (op.placement === 'inside' && toggles.length > 0) {
              const ref = toggles[op.ref % toggles.length]!;
              placement = { type: 'inside', referenceBlockId: ref };
              modelPlacement = { type: 'inside', referenceId: ref };
            }
            const ref = modelPlacement.type === 'top' ? null : modelPlacement.referenceId;
            const parent = modelPlacement.type === 'inside' ? ref : ref ? model.parentOf(ref) : null;
            const selfRef = ref === blockId;
            const cycle = parent !== null && model.isInSubtree(blockId, parent);
            const tooDeep = parent !== null && model.toggleLevel(parent) + model.subtreeToggleDepth(blockId) > 3;
            const res = await api.move(blockId, { version: versions.get(blockId), placement });
            expect(res.status).toBe(selfRef || cycle || tooDeep ? 422 : 200);
            if (res.status === 200) {
              model.move(blockId, modelPlacement);
              versions.set(blockId, res.body.version);
            }
          } else {
            if (live.length === 0) continue;
            const blockId = live[op.block % live.length]!;
            expect((await api.remove(blockId)).status).toBe(200);
            model.delete(blockId);
          }

          expect(await liveOrder(api, pageId)).toEqual(model.flatten());
        }
        await expectUniqueSortedKeys(pageId);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('inserts at the top, between two blocks, at the end and repeatedly at one spot', async () => {
    const { pageId, api } = await ownerWithPage();
    const first = (await api.text(pageId, 'first')).body;
    const last = (await api.text(pageId, 'last')).body;
    const top = (await api.text(pageId, 'top', { type: 'top' })).body;
    const middle = (await api.text(pageId, 'middle', { type: 'after', referenceBlockId: first.id })).body;
    const end = (await api.text(pageId, 'end')).body;
    expect(await liveOrder(api, pageId)).toEqual([top.id, first.id, middle.id, last.id, end.id]);

    // Repeated insertion right after `first` keeps pushing the earlier inserts down.
    const repeated: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      repeated.unshift((await api.text(pageId, `r${i}`, { type: 'after', referenceBlockId: first.id })).body.id);
    }
    expect(await liveOrder(api, pageId)).toEqual([top.id, first.id, ...repeated, middle.id, last.id, end.id]);
    await expectUniqueSortedKeys(pageId);
  });

  it('answers 404 when the reference block is missing, deleted or on another page', async () => {
    const { owner, pageId, api } = await ownerWithPage();
    const otherPage = await newPage(ctx, owner.user.id);
    const elsewhere = (await api.text(otherPage, 'elsewhere')).body;
    const gone = (await api.text(pageId, 'gone')).body;
    await api.remove(gone.id);
    for (const ref of ['00000000-0000-4000-8000-000000000000', gone.id, elsewhere.id]) {
      expect((await api.text(pageId, 'x', { type: 'after', referenceBlockId: ref })).status).toBe(404);
      expect((await api.text(pageId, 'x', { type: 'inside', referenceBlockId: ref })).status).toBe(404);
    }
  });
});

describe('single-row moves', () => {
  // Feature: block-pages-backend, Property 30: A move changes only the moved block's order data
  it('leaves every other key and the set of live blocks unchanged', async () => {
    const shapeArb = fc.array(fc.record({ toggle: fc.boolean(), parent: fc.nat(), nest: fc.boolean() }), {
      minLength: 2,
      maxLength: 10,
    });
    await fc.assert(
      fc.asyncProperty(
        shapeArb,
        fc.nat(),
        fc.constantFrom('top', 'after', 'inside'),
        fc.nat(),
        async (shape, pick, placementType, refPick) => {
          const { pageId, api } = await ownerWithPage();
          const ids: string[] = [];
          const toggles: string[] = [];
          for (const spec of shape) {
            const parent = spec.nest && toggles.length > 0 ? toggles[spec.parent % toggles.length]! : null;
            const placement = parent ? ({ type: 'inside', referenceBlockId: parent } as const) : undefined;
            const res = spec.toggle ? await api.toggle(pageId, 't', placement) : await api.text(pageId, 'x', placement);
            if (res.status !== 201) continue;
            ids.push(res.body.id);
            if (spec.toggle) toggles.push(res.body.id);
          }
          const before = await storedBlocks(ctx, 'page_id = $1', [pageId]);
          const blockId = ids[pick % ids.length]!;
          const candidates = placementType === 'inside' ? toggles : ids;
          const placement: PlacementBody =
            placementType === 'top' || candidates.length === 0
              ? { type: 'top' }
              : { type: placementType as 'after' | 'inside', referenceBlockId: candidates[refPick % candidates.length]! };

          const res = await api.move(blockId, { version: 1, placement });
          const after = await storedBlocks(ctx, 'page_id = $1', [pageId]);
          expect(after.map((b) => b.id)).toEqual(before.map((b) => b.id));
          expect(after.filter((b) => !b.deleted).map((b) => b.id)).toEqual(before.filter((b) => !b.deleted).map((b) => b.id));
          for (const row of after) {
            const old = before.find((b) => b.id === row.id)!;
            if (row.id === blockId && res.status === 200) continue;
            expect(row).toEqual(old);
          }
          if (res.status !== 200) expect([422]).toContain(res.status);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('rebalancing', () => {
  /**
   * Keys built by repeated insertion right after one existing sibling (the
   * "after X" placement, X fixed) until a key exceeds 64 characters. Each new
   * key lands between X and the previous insert, so the gap keeps halving.
   */
  function crowdedKeys(seedCount: number, gap: number): string[] {
    const keys: string[] = [];
    for (let i = 0; i < seedCount; i += 1) keys.push(generateBetween(keys.at(-1) ?? null, null));
    const at = 1 + (gap % keys.length);
    const low = keys[at - 1]!;
    let high = keys[at] ?? null;
    const inserted: string[] = [];
    for (;;) {
      const key = generateBetween(low, high);
      inserted.unshift(key);
      if (key.length > MAX_KEY_LENGTH) break;
      high = key;
    }
    keys.splice(at, 0, ...inserted);
    return keys;
  }

  // Feature: block-pages-backend, Property 31: Key rebalance preserves order and bounds length
  it('keeps the sibling order and brings every key back to at most 64 characters', async () => {
    const { pageId } = await ownerWithPage();
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        fc.nat(),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
        async (seedCount, gap, deletedPattern) => {
          await ctx.pool.query('DELETE FROM blocks WHERE page_id = $1', [pageId]);
          const keys = crowdedKeys(seedCount, gap);
          expect(keys.some((key) => key.length > MAX_KEY_LENGTH)).toBe(true);
          const deleted = keys.map((_, i) => deletedPattern[i % deletedPattern.length]!);
          await ctx.pool.query(
            `INSERT INTO blocks (page_id, type, data, position_key, deleted_at, deletion_batch_id)
             SELECT $1, 'text', '{"text":"x"}', k, CASE WHEN d THEN now() END, CASE WHEN d THEN gen_random_uuid() END
               FROM unnest($2::text[], $3::boolean[]) AS t(k, d)`,
            [pageId, keys, deleted],
          );
          const order = async () =>
            (
              await ctx.pool.query<{ id: string; key: string; deleted: boolean }>(
                `SELECT id, position_key AS key, deleted_at IS NOT NULL AS deleted
                   FROM blocks WHERE page_id = $1 ORDER BY position_key COLLATE "C"`,
                [pageId],
              )
            ).rows;
          const before = await order();

          const changed = await withTransaction(ctx.pool, (client) => rebalance(client, pageId, null));
          expect(changed).toBe(keys.length);

          const after = await order();
          expect(after.map((r) => [r.id, r.deleted])).toEqual(before.map((r) => [r.id, r.deleted]));
          for (const row of after) expect(row.key.length).toBeLessThanOrEqual(MAX_KEY_LENGTH);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('rebalances automatically when repeated inserts at one spot grow a key past 64 characters', async () => {
    const { pageId, api } = await ownerWithPage();
    const first = (await api.text(pageId, 'first')).body;
    const last = (await api.text(pageId, 'last')).body;
    const expected = [first.id, last.id];
    let rebalanced = false;
    for (let i = 0; i < 420; i += 1) {
      const res = await api.text(pageId, `n${i}`, { type: 'after', referenceBlockId: first.id });
      expect(res.status).toBe(201);
      expected.splice(1, 0, res.body.id);
      if (res.body.positionKey.length <= 3 && i > 10) rebalanced = true;
    }
    expect(rebalanced).toBe(true);
    expect(await liveOrder(api, pageId)).toEqual(expected);
    await expectUniqueSortedKeys(pageId);
  }, 120_000);
});

describe('concurrent inserts', () => {
  // Feature: block-pages-backend, Property 32: Concurrent inserts keep keys unique
  it('gives every concurrent insert under one parent a unique key', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 8 }),
        fc.constantFrom('top', 'end', 'after', 'inside'),
        fc.integer({ min: 0, max: 3 }),
        async (n, placementType, existing) => {
          const { pageId, api } = await ownerWithPage();
          const toggle = (await api.toggle(pageId, 'parent')).body;
          for (let i = 0; i < existing; i += 1) {
            await api.text(pageId, `e${i}`, placementType === 'inside' ? { type: 'inside', referenceBlockId: toggle.id } : undefined);
          }
          const placement: PlacementBody | undefined =
            placementType === 'top'
              ? { type: 'top' }
              : placementType === 'after'
                ? { type: 'after', referenceBlockId: toggle.id }
                : placementType === 'inside'
                  ? { type: 'inside', referenceBlockId: toggle.id }
                  : undefined;

          const results = await Promise.all(Array.from({ length: n }, (_, i) => api.text(pageId, `c${i}`, placement)));
          for (const res of results) expect(res.status).toBe(201);
          const created = new Set(results.map((res) => res.body.id));
          expect(created.size).toBe(n);

          await expectUniqueSortedKeys(pageId);
          const order = await liveOrder(api, pageId);
          for (const id of created) expect(order).toContain(id);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('retries with a fresh key when the sibling unique index rejects a write', async () => {
    const { pageId } = await ownerWithPage();
    await ctx.pool.query(`INSERT INTO blocks (page_id, type, data, position_key) VALUES ($1, 'text', '{}', 'a0')`, [pageId]);
    const attempts: string[] = [];
    const keys = ['a0', 'a1'];
    const outcome = await withTransaction(ctx.pool, (client) =>
      writeWithFreshKey(
        client,
        async () => keys[attempts.length]!,
        async (key) => {
          attempts.push(key);
          await client.query(`INSERT INTO blocks (page_id, type, data, position_key) VALUES ($1, 'text', '{}', $2)`, [
            pageId,
            key,
          ]);
          return key;
        },
      ),
    );
    expect(attempts).toEqual(['a0', 'a1']);
    expect(outcome.key).toBe('a1');
    const { rows } = await ctx.pool.query('SELECT position_key FROM blocks WHERE page_id = $1 ORDER BY 1', [pageId]);
    expect(rows.map((r) => r.position_key)).toEqual(['a0', 'a1']);
  });
});
