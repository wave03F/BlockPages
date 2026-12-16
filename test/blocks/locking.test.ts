import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { blockApi, countRows, makeActor, newPage } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();
const NUM_RUNS = 100;

async function ownerWithPage() {
  const owner = await makeActor(ctx);
  const pageId = await newPage(ctx, owner.user.id);
  return { owner, pageId, api: blockApi(ctx, owner.token) };
}

async function storedBlock(blockId: string) {
  const { rows } = await ctx.pool.query('SELECT data, version, position_key, parent_id, page_id FROM blocks WHERE id = $1', [
    blockId,
  ]);
  return rows[0];
}

async function pageUpdatedAt(pageId: string): Promise<number> {
  const { rows } = await ctx.pool.query<{ t: Date }>('SELECT updated_at AS t FROM pages WHERE id = $1', [pageId]);
  return rows[0]!.t.getTime();
}

describe('optimistic locking', () => {
  // Feature: block-pages-backend, Property 33: Optimistic locking on update
  it('applies an update only with the stored version and otherwise answers 409 or 428', async () => {
    const { pageId, api } = await ownerWithPage();
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 4 }),
        fc.oneof(
          fc.constant<'same'>('same'),
          fc.constant<'missing'>('missing'),
          fc.integer({ min: -3, max: 3 }).filter((d) => d !== 0),
        ),
        fc.boolean(),
        async (priorUpdates, submitted, viaMove) => {
          const block = (await api.text(pageId, 'v1')).body;
          let version = 1;
          for (let i = 0; i < priorUpdates; i += 1) {
            version = (await api.update(block.id, { data: { text: `v${i + 2}` }, version })).body.version;
          }
          const before = await storedBlock(block.id);
          const history = await countRows(ctx, 'SELECT count(*) FROM block_history WHERE block_id = $1', [block.id]);
          const sent = submitted === 'same' ? version : submitted === 'missing' ? undefined : version + submitted;
          const body = viaMove
            ? { placement: { type: 'top' }, ...(sent !== undefined ? { version: sent } : {}) }
            : { data: { text: 'new' }, ...(sent !== undefined ? { version: sent } : {}) };
          const res = viaMove ? await api.move(block.id, body) : await api.update(block.id, body);

          if (submitted === 'missing') {
            expect(res.status).toBe(428);
            expect(res.body.code).toBe('VERSION_REQUIRED');
          } else if (submitted === 'same') {
            expect(res.status).toBe(200);
            expect(res.body.version).toBe(version + 1);
            return;
          } else if (sent! < 1) {
            expect(res.status).toBe(400);
          } else {
            expect(res.status).toBe(409);
            expect(res.body.code).toBe('VERSION_CONFLICT');
            expect(res.body.currentVersion).toBe(version);
            expect(res.body.current).toMatchObject({ id: block.id, version, data: before.data });
          }
          expect(await storedBlock(block.id)).toEqual(before);
          expect(await countRows(ctx, 'SELECT count(*) FROM block_history WHERE block_id = $1', [block.id])).toBe(history);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects a stale version with 409 after another client updated the block', async () => {
    const { pageId, api } = await ownerWithPage();
    const block = (await api.text(pageId, 'original')).body;
    expect((await api.update(block.id, { data: { text: 'first writer' }, version: 1 })).status).toBe(200);
    const stale = await api.update(block.id, { data: { text: 'second writer' }, version: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.current.data).toEqual({ text: 'first writer' });
  });
});

describe('concurrent updates', () => {
  // Feature: block-pages-backend, Property 34: Concurrent updates have exactly one winner
  it('lets exactly one of N simultaneous updates with the same version win', async () => {
    const { pageId, api } = await ownerWithPage();
    const other = await makeActor(ctx);
    await ctx.pool.query(`INSERT INTO page_shares VALUES ($1, $2, 'editor')`, [pageId, other.user.id]);
    const otherApi = blockApi(ctx, other.token);

    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 6 }), fc.integer({ min: 0, max: 2 }), async (n, priorUpdates) => {
        const block = (await api.text(pageId, 'start')).body;
        let version = 1;
        for (let i = 0; i < priorUpdates; i += 1) {
          version = (await api.update(block.id, { data: { text: `p${i}` }, version })).body.version;
        }
        const results = await Promise.all(
          Array.from({ length: n }, (_, i) =>
            (i % 2 === 0 ? api : otherApi).update(block.id, { data: { text: `writer ${i}` }, version }),
          ),
        );
        const winners = results.filter((res) => res.status === 200);
        const losers = results.filter((res) => res.status === 409);
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(n - 1);

        const stored = await storedBlock(block.id);
        expect(stored.version).toBe(version + 1);
        expect(stored.data).toEqual(winners[0]!.body.data);
        expect(
          await countRows(ctx, `SELECT count(*) FROM block_history WHERE block_id = $1 AND kind = 'update'`, [block.id]),
        ).toBe(priorUpdates + 1);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('serializes concurrent moves of one block: one wins, the rest see a version conflict', async () => {
    const { pageId, api } = await ownerWithPage();
    const a = (await api.text(pageId, 'a')).body;
    const b = (await api.text(pageId, 'b')).body;
    const results = await Promise.all([
      api.move(b.id, { version: 1, placement: { type: 'top' } }),
      api.move(b.id, { version: 1, placement: { type: 'after', referenceBlockId: a.id } }),
      api.update(b.id, { data: { text: 'edited' }, version: 1 }),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(2);
    expect((await storedBlock(b.id)).version).toBe(2);
  });
});

describe('versions and timestamps', () => {
  // Feature: block-pages-backend, Property 35: Versions and timestamps follow mutations
  it('starts at version 1, raises it by 1 per mutation and moves page timestamps forward', async () => {
    const opArb = fc.constantFrom('update', 'move', 'moveAway', 'delete', 'restore');
    const { owner, pageId, api } = await ownerWithPage();
    const otherPage = await newPage(ctx, owner.user.id);

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 8 }), async (ops) => {
        const created = await api.text(pageId, 'tracked');
        expect(created.status).toBe(201);
        expect(created.body.version).toBe(1);
        const id = created.body.id;
        let version = 1;
        let deleted = false;
        let currentPage = pageId;

        for (const op of ops) {
          const touched = [pageId, otherPage];
          const before = await Promise.all(touched.map(pageUpdatedAt));
          let res;
          if (op === 'update' && !deleted) res = await api.update(id, { data: { text: op }, version });
          else if (op === 'move' && !deleted) res = await api.move(id, { version, placement: { type: 'top' } });
          else if (op === 'moveAway' && !deleted) {
            const target = currentPage === pageId ? otherPage : pageId;
            res = await api.move(id, { version, targetPageId: target, placement: { type: 'top' } });
            currentPage = target;
          } else if (op === 'delete' && !deleted) {
            res = await api.remove(id);
            deleted = true;
          } else if (op === 'restore' && deleted) {
            res = await api.restore(id);
            deleted = false;
          } else continue;

          expect(res.status).toBe(200);
          version += 1;
          expect((await storedBlock(id)).version).toBe(version);
          const after = await Promise.all(touched.map(pageUpdatedAt));
          after.forEach((t, i) => expect(t).toBeGreaterThanOrEqual(before[i]!));
          const affected = await pageUpdatedAt(currentPage);
          expect(affected).toBeGreaterThan(before[touched.indexOf(currentPage)]!);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
