/**
 * Requirement 24.2: scenario tests for moving blocks.
 *
 * Reorder, move into a toggle, move out of a toggle, move to another page with
 * descendants, and the rejected move into the block's own descendant.
 */
import { describe, expect, it } from 'vitest';
import { blockApi, makeActor, newPage, storedBlocks, TreeNode, treeShape } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();

type Node = TreeNode & { data: { text?: string; title?: string } };

/** A readable outline: text blocks by text, toggles by title with their children nested. */
function outline(nodes: Node[]): unknown[] {
  return nodes.map((node) =>
    node.type === 'toggle' ? { [node.data.title!]: outline(node.children as Node[]) } : node.data.text,
  );
}

async function setup() {
  const owner = await makeActor(ctx);
  const api = blockApi(ctx, owner.token);
  const pageId = await newPage(ctx, owner.user.id, 'source');
  const otherPageId = await newPage(ctx, owner.user.id, 'target');

  const text = async (page: string, value: string, placement?: Parameters<typeof api.text>[2]) => {
    const res = await api.text(page, value, placement);
    expect(res.status).toBe(201);
    return res.body as { id: string; version: number };
  };
  const toggle = async (page: string, title: string, placement?: Parameters<typeof api.toggle>[2]) => {
    const res = await api.toggle(page, title, placement);
    expect(res.status).toBe(201);
    return res.body as { id: string; version: number };
  };
  const outlineOf = async (page: string) => outline((await api.page(page)).body.blocks);
  return { owner, api, pageId, otherPageId, text, toggle, outlineOf };
}

describe('block move scenarios', () => {
  it('reorders blocks within a page', async () => {
    const { api, pageId, text, outlineOf } = await setup();
    const a = await text(pageId, 'a');
    const b = await text(pageId, 'b');
    const c = await text(pageId, 'c');
    expect(await outlineOf(pageId)).toEqual(['a', 'b', 'c']);

    expect((await api.move(c.id, { version: c.version, placement: { type: 'top' } })).status).toBe(200);
    expect(await outlineOf(pageId)).toEqual(['c', 'a', 'b']);

    expect(
      (await api.move(c.id, { version: 2, placement: { type: 'after', referenceBlockId: b.id } })).status,
    ).toBe(200);
    expect(await outlineOf(pageId)).toEqual(['a', 'b', 'c']);

    expect(
      (await api.move(a.id, { version: a.version, placement: { type: 'after', referenceBlockId: c.id } })).status,
    ).toBe(200);
    expect(await outlineOf(pageId)).toEqual(['b', 'c', 'a']);
  });

  it('moves a block into a toggle', async () => {
    const { api, pageId, text, toggle, outlineOf } = await setup();
    const box = await toggle(pageId, 'box');
    const item = await text(pageId, 'item');
    await text(pageId, 'other');

    const res = await api.move(item.id, {
      version: item.version,
      placement: { type: 'inside', referenceBlockId: box.id },
    });
    expect(res.status).toBe(200);
    expect(res.body.parentId).toBe(box.id);
    expect(res.body.version).toBe(item.version + 1);
    expect(await outlineOf(pageId)).toEqual([{ box: ['item'] }, 'other']);
  });

  it('moves a block out of a toggle, to the top level and next to a chosen sibling', async () => {
    const { api, pageId, text, toggle, outlineOf } = await setup();
    const box = await toggle(pageId, 'box');
    const inner = await text(pageId, 'inner', { type: 'inside', referenceBlockId: box.id });
    const innerToo = await text(pageId, 'inner too', { type: 'inside', referenceBlockId: box.id });
    const last = await text(pageId, 'last');
    expect(await outlineOf(pageId)).toEqual([{ box: ['inner too', 'inner'] }, 'last']);

    // Out of the toggle to the top of the page.
    const toTop = await api.move(inner.id, { version: inner.version, placement: { type: 'top' } });
    expect(toTop.status).toBe(200);
    expect(toTop.body.parentId).toBeNull();
    expect(await outlineOf(pageId)).toEqual(['inner', { box: ['inner too'] }, 'last']);

    // Out of the toggle to the position after a top-level block.
    const afterLast = await api.move(innerToo.id, {
      version: innerToo.version,
      placement: { type: 'after', referenceBlockId: last.id },
    });
    expect(afterLast.status).toBe(200);
    expect(afterLast.body.parentId).toBeNull();
    expect(await outlineOf(pageId)).toEqual(['inner', { box: [] }, 'last', 'inner too']);
  });

  it('moves a toggle with its descendants to another page', async () => {
    const { api, pageId, otherPageId, text, toggle, outlineOf } = await setup();
    await text(otherPageId, 'already there');
    const outer = await toggle(pageId, 'outer');
    const a = await text(pageId, 'a', { type: 'inside', referenceBlockId: outer.id });
    const inner = await toggle(pageId, 'inner', { type: 'inside', referenceBlockId: outer.id });
    const deep = await text(pageId, 'deep', { type: 'inside', referenceBlockId: inner.id });
    await text(pageId, 'stays');
    const ids = [outer.id, a.id, inner.id, deep.id];
    const before = await storedBlocks(ctx, 'id = ANY($1::uuid[])', [ids]);

    const res = await api.move(outer.id, {
      version: outer.version,
      targetPageId: otherPageId,
      placement: { type: 'top' },
    });
    expect(res.status).toBe(200);
    expect(res.body.pageId).toBe(otherPageId);

    // The whole subtree is on the target page, in the same shape.
    expect(await outlineOf(otherPageId)).toEqual([{ outer: [{ inner: ['deep'] }, 'a'] }, 'already there']);
    expect(await outlineOf(pageId)).toEqual(['stays']);

    const after = await storedBlocks(ctx, 'id = ANY($1::uuid[])', [ids]);
    for (const block of after) expect(block.pageId).toBe(otherPageId);
    // Descendants keep parent and key; only the moved block's own order data and version changed.
    for (const block of after.filter((b) => b.id !== outer.id)) {
      const old = before.find((b) => b.id === block.id)!;
      expect({ parentId: block.parentId, positionKey: block.positionKey, version: block.version }).toEqual({
        parentId: old.parentId,
        positionKey: old.positionKey,
        version: old.version,
      });
    }
    expect(after.find((b) => b.id === outer.id)!.version).toBe(outer.version + 1);
  });

  it('rejects moving a toggle into itself', async () => {
    const { api, pageId, toggle, outlineOf } = await setup();
    const box = await toggle(pageId, 'box');
    const res = await api.move(box.id, {
      version: box.version,
      placement: { type: 'inside', referenceBlockId: box.id },
    });
    expect(res.status).toBe(422);
    expect(await outlineOf(pageId)).toEqual([{ box: [] }]);
  });

  it('rejects moving a toggle into its own child or grandchild and leaves the tree unchanged', async () => {
    const { api, pageId, text, toggle } = await setup();
    const outer = await toggle(pageId, 'outer');
    const child = await toggle(pageId, 'child', { type: 'inside', referenceBlockId: outer.id });
    const grandchild = await toggle(pageId, 'grandchild', { type: 'inside', referenceBlockId: child.id });
    await text(pageId, 'leaf', { type: 'inside', referenceBlockId: grandchild.id });
    const before = treeShape((await api.page(pageId)).body.blocks);

    for (const target of [child.id, grandchild.id]) {
      const res = await api.move(outer.id, {
        version: outer.version,
        placement: { type: 'inside', referenceBlockId: target },
      });
      expect(res.status).toBe(422);
    }
    // Placing "after" a descendant also targets a position inside the moved block.
    const after = await api.move(outer.id, {
      version: outer.version,
      placement: { type: 'after', referenceBlockId: child.id },
    });
    expect(after.status).toBe(422);

    expect(treeShape((await api.page(pageId)).body.blocks)).toEqual(before);
    expect((await api.get(outer.id)).body.version).toBe(outer.version);
  });

  it('rejects a move whose result would nest toggles deeper than 3 levels', async () => {
    const { api, pageId, toggle } = await setup();
    const one = await toggle(pageId, 'one');
    const two = await toggle(pageId, 'two', { type: 'inside', referenceBlockId: one.id });
    const three = await toggle(pageId, 'three', { type: 'inside', referenceBlockId: two.id });
    const loose = await toggle(pageId, 'loose');
    const res = await api.move(loose.id, {
      version: loose.version,
      placement: { type: 'inside', referenceBlockId: three.id },
    });
    expect(res.status).toBe(422);
  });
});
