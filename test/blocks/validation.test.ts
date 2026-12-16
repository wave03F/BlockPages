import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { payloadIsValid, typedPayloadArb, TYPES } from '../helpers/blockPayloads';
import { blockApi, makeActor, newPage, sampleData, storedBlocks, uploadPng } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();
const NUM_RUNS = 100;

async function ownerWithPage() {
  const owner = await makeActor(ctx);
  const pageId = await newPage(ctx, owner.user.id);
  return { owner, pageId, api: blockApi(ctx, owner.token) };
}

describe('block types', () => {
  // Feature: block-pages-backend, Property 20: Only the six block types are accepted
  it('creates only the six block types and never lets an update change the type', async () => {
    const { owner, pageId, api } = await ownerWithPage();
    const imageId = await uploadPng(ctx, owner.token, pageId);
    const validData: Record<string, unknown> = { ...sampleData, image: { imageId } };
    const existing = (await api.text(pageId, 'existing')).body;

    const typeArb = fc.oneof(
      fc.constantFrom(...TYPES),
      fc.constantFrom('Heading', 'TEXT', 'video', 'embed', '', 'toggle ', 'constructor', '__proto__'),
      fc.string({ maxLength: 12 }),
    );

    await fc.assert(
      fc.asyncProperty(typeArb, fc.constantFrom(...TYPES), async (type, updateType) => {
        const supported = (TYPES as readonly string[]).includes(type);
        const created = await api.create(pageId, { type, data: validData[type] ?? { text: 'x' } });
        if (supported) {
          expect(created.status).toBe(201);
          expect(created.body.type).toBe(type);
        } else {
          expect(created.status).toBe(400);
          expect(created.body.details).toContainEqual({ field: 'type', rule: expect.any(String) });
        }

        const current = (await api.get(existing.id)).body;
        const update = await api.update(existing.id, { type: updateType, data: { text: 'changed' }, version: current.version });
        expect(update.status).toBe(400);
        const after = (await api.get(existing.id)).body;
        expect(after).toEqual(current);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('per-type validation through the API', () => {
  // Feature: block-pages-backend, Property 21: Per-type validation matches the rules
  it('create and update accept a payload if and only if it satisfies its type rules', async () => {
    const { owner, pageId, api } = await ownerWithPage();
    const imageId = await uploadPng(ctx, owner.token, pageId);
    const validData: Record<string, unknown> = { ...sampleData, image: { imageId } };

    // One existing block per type to run updates against.
    const targets = new Map<string, { id: string; version: number }>();
    for (const type of TYPES) {
      const res = await api.create(pageId, { type, data: validData[type] });
      expect(res.status).toBe(201);
      targets.set(type, { id: res.body.id, version: res.body.version });
    }

    await fc.assert(
      fc.asyncProperty(typedPayloadArb([imageId]), async ({ type, data }) => {
        const rulesOk = payloadIsValid(type, data);
        const referenceOk = type !== 'image' || (data as { imageId?: string } | null)?.imageId === imageId;
        const valid = rulesOk && referenceOk;

        const created = await api.create(pageId, { type, data });
        expect(created.status).toBe(valid ? 201 : 400);
        if (!valid) {
          expect(created.body.code).toBe('VALIDATION_ERROR');
          for (const detail of created.body.details) expect(detail.field).toMatch(/^data(\.|$)/);
        }

        const target = targets.get(type)!;
        const before = (await api.get(target.id)).body;
        const updated = await api.update(target.id, { data, version: target.version });
        expect(updated.status).toBe(valid ? 200 : 400);
        if (valid) {
          expect(updated.body.version).toBe(target.version + 1);
          target.version = updated.body.version;
        } else {
          expect((await api.get(target.id)).body).toEqual(before);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('post blocks', () => {
  // Feature: block-pages-backend, Property 22: Post author and date are server-owned
  it('sets author and date on the server and keeps them on update', async () => {
    const { owner, pageId, api } = await ownerWithPage();
    const spoof = fc.record({
      authorName: fc.option(fc.string({ maxLength: 20 }), { nil: undefined }),
      createdAt: fc.option(
        fc.date({ noInvalidDate: true, min: new Date('1990-01-01'), max: new Date('2090-01-01') }).map((d) => d.toISOString()),
        { nil: undefined },
      ),
    });

    await fc.assert(
      fc.asyncProperty(spoof, spoof, fc.string({ minLength: 1, maxLength: 30 }).filter((t) => t.trim() !== ''), async (first, second, title) => {
        const before = Date.now();
        const created = await api.create(pageId, { type: 'post', data: { title, body: 'b', tags: [], ...first } });
        const after = Date.now();
        expect(created.status).toBe(201);
        expect(created.body.data.authorName).toBe(owner.user.username);
        const createdAt = Date.parse(created.body.data.createdAt);
        expect(createdAt).toBeGreaterThanOrEqual(before - 5);
        expect(createdAt).toBeLessThanOrEqual(after + 5);

        const updated = await api.update(created.body.id, {
          data: { title: `${title}!`, body: 'changed', tags: ['t'], ...second },
          version: 1,
        });
        expect(updated.status).toBe(200);
        expect(updated.body.data).toMatchObject({
          title: `${title}!`,
          authorName: owner.user.username,
          createdAt: created.body.data.createdAt,
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('keeps the original author when another user edits the post', async () => {
    const { owner, pageId, api } = await ownerWithPage();
    const editor = await makeActor(ctx);
    await ctx.pool.query(`INSERT INTO page_shares VALUES ($1, $2, 'editor')`, [pageId, editor.user.id]);
    const created = await api.create(pageId, { type: 'post', data: { title: 'Mine' } });
    const updated = await blockApi(ctx, editor.token).update(created.body.id, { data: { title: 'Edited' }, version: 1 });
    expect(updated.body.data.authorName).toBe(owner.user.username);
  });
});

describe('image blocks', () => {
  // Feature: block-pages-backend, Property 23: Image blocks reference only stored uploads
  it('accepts only existing uploads and derives the URL on the server', async () => {
    const { owner, pageId, api } = await ownerWithPage();
    const uploads = [await uploadPng(ctx, owner.token, pageId), await uploadPng(ctx, owner.token, pageId)];
    const target = (await api.create(pageId, { type: 'image', data: { imageId: uploads[0] } })).body;
    let version = target.version;

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.constantFrom(...uploads), fc.uuid()),
        fc.option(fc.constantFrom('https://evil.example/a.png', '/api/uploads/x', 'javascript:alert(1)'), { nil: undefined }),
        async (imageId, url) => {
          const exists = uploads.includes(imageId);
          const data = { imageId, alt: 'alt', caption: 'cap', ...(url ? { url } : {}) };

          const created = await api.create(pageId, { type: 'image', data });
          expect(created.status).toBe(exists ? 201 : 400);
          if (exists) {
            expect(created.body.data).toEqual({ imageId, alt: 'alt', caption: 'cap', url: `/api/uploads/${imageId}` });
          } else {
            expect(created.body.details).toContainEqual({ field: 'data.imageId', rule: expect.any(String) });
          }

          const updated = await api.update(target.id, { data, version });
          expect(updated.status).toBe(exists ? 200 : 400);
          if (exists) {
            version = updated.body.version;
            expect(updated.body.data.url).toBe(`/api/uploads/${imageId}`);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('holds an image URL, alt text and a caption', async () => {
    const { owner, pageId, api } = await ownerWithPage();
    const imageId = await uploadPng(ctx, owner.token, pageId);
    const res = await api.create(pageId, { type: 'image', data: { imageId } });
    expect(res.body.data).toEqual({ imageId, alt: '', caption: '', url: `/api/uploads/${imageId}` });
  });
});

/** Toggle nesting levels computed from stored rows (ancestor toggles including the block itself). */
async function toggleLevels(pageIds: string[]): Promise<Map<string, number>> {
  const rows = await storedBlocks(ctx, 'page_id = ANY($1::uuid[])', [pageIds]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const levels = new Map<string, number>();
  for (const row of rows) {
    if (row.type !== 'toggle') continue;
    let level = 0;
    for (let node: typeof row | undefined = row; node; node = node.parentId ? byId.get(node.parentId) : undefined) {
      if (node.type === 'toggle') level += 1;
    }
    levels.set(row.id, level);
  }
  return levels;
}

async function subtreeToggleDepth(rootId: string): Promise<number> {
  const rows = await storedBlocks(ctx);
  const children = new Map<string, typeof rows>();
  for (const row of rows) if (row.parentId) children.set(row.parentId, [...(children.get(row.parentId) ?? []), row]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const depth = (id: string): number => {
    const own = byId.get(id)!.type === 'toggle' ? 1 : 0;
    return own + Math.max(0, ...(children.get(id) ?? []).map((child) => depth(child.id)));
  };
  return depth(rootId);
}

async function isInSubtree(rootId: string, id: string): Promise<boolean> {
  const rows = await storedBlocks(ctx);
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (let node = byId.get(id); node; node = node.parentId ? byId.get(node.parentId) : undefined) {
    if (node.id === rootId) return true;
  }
  return false;
}

describe('toggle parents', () => {
  // Feature: block-pages-backend, Property 24: Parents must be toggles
  it('rejects create and move into a block that is not a toggle', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('heading', 'text', 'post', 'checklist', 'image'),
        fc.constantFrom('text', 'toggle', 'heading'),
        async (parentType, childType) => {
          await ctx.db.reset();
          const { owner, pageId, api } = await ownerWithPage();
          const data: Record<string, unknown> = { ...sampleData };
          if (parentType === 'image') data.image = { imageId: await uploadPng(ctx, owner.token, pageId) };
          const parent = (await api.create(pageId, { type: parentType, data: data[parentType] })).body;
          const mover = (await api.create(pageId, { type: childType, data: data[childType] })).body;
          const before = await storedBlocks(ctx);

          const created = await api.create(pageId, {
            type: childType,
            data: data[childType],
            placement: { type: 'inside', referenceBlockId: parent.id },
          });
          expect(created.status).toBe(400);
          expect(created.body.details).toContainEqual({ field: 'placement.referenceBlockId', rule: expect.any(String) });

          const moved = await api.move(mover.id, { version: 1, placement: { type: 'inside', referenceBlockId: parent.id } });
          expect(moved.status).toBe(400);
          expect(await storedBlocks(ctx)).toEqual(before);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('toggle nesting', () => {
  // Feature: block-pages-backend, Property 25: Toggle nesting never exceeds 3
  it('rejects with 422 exactly the creates and moves that would nest toggles deeper than 3', async () => {
    const opArb = fc.oneof(
      fc.record({ kind: fc.constant<'create'>('create'), parent: fc.nat(), top: fc.boolean(), toggle: fc.boolean() }),
      fc.record({ kind: fc.constant<'move'>('move'), block: fc.nat(), parent: fc.nat(), top: fc.boolean() }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 14 }), async (ops) => {
        await ctx.db.reset();
        const { pageId, api } = await ownerWithPage();
        const ids: string[] = [];
        const versions = new Map<string, number>();

        for (const op of ops) {
          const levels = await toggleLevels([pageId]);
          const toggles = [...levels.keys()];
          const parent = !op.top && toggles.length > 0 ? toggles[op.parent % toggles.length]! : null;
          const placement = parent ? { type: 'inside' as const, referenceBlockId: parent } : { type: 'top' as const };

          if (op.kind === 'create') {
            const isToggle = op.toggle;
            const res = isToggle ? await api.toggle(pageId, 't', placement) : await api.text(pageId, 'x', placement);
            const tooDeep = isToggle && parent !== null && levels.get(parent)! + 1 > 3;
            expect(res.status).toBe(tooDeep ? 422 : 201);
            if (res.status === 201) {
              ids.push(res.body.id);
              versions.set(res.body.id, 1);
            }
          } else {
            if (ids.length === 0) continue;
            const blockId = ids[op.block % ids.length]!;
            const cycle = parent !== null && (await isInSubtree(blockId, parent));
            const tooDeep =
              parent !== null && !cycle && levels.get(parent)! + (await subtreeToggleDepth(blockId)) > 3;
            const res = await api.move(blockId, { version: versions.get(blockId), placement });
            expect(res.status).toBe(cycle || tooDeep ? 422 : 200);
            if (res.status === 200) versions.set(blockId, res.body.version);
          }

          for (const level of (await toggleLevels([pageId])).values()) expect(level).toBeLessThanOrEqual(3);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('counts descendant toggles when moving a nested toggle', async () => {
    const { pageId, api } = await ownerWithPage();
    const a = (await api.toggle(pageId, 'a')).body;
    const b = (await api.toggle(pageId, 'b', { type: 'inside', referenceBlockId: a.id })).body;
    const outer = (await api.toggle(pageId, 'outer')).body;
    const inner = (await api.toggle(pageId, 'inner', { type: 'inside', referenceBlockId: outer.id })).body;
    // inner is level 2; a + b is two levels deep, so a would end at levels 3 and 4.
    const rejected = await api.move(a.id, { version: 1, placement: { type: 'inside', referenceBlockId: inner.id } });
    expect(rejected.status).toBe(422);
    const accepted = await api.move(b.id, { version: 1, placement: { type: 'inside', referenceBlockId: inner.id } });
    expect(accepted.status).toBe(200);
  });
});
