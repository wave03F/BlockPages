/**
 * Requirement 24.1: scenario tests for block ordering.
 *
 * Each test reads like the sentence in the brief: insert at the top, between
 * two blocks, at the end, many times at the same spot, and keep keys unique.
 * Order is always read back through the page endpoint, the way a client sees it.
 */
import { describe, expect, it } from 'vitest';
import { blockApi, byteCompare, flattenTree, makeActor, newPage, TreeNode } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();

async function setup() {
  const owner = await makeActor(ctx);
  const pageId = await newPage(ctx, owner.user.id);
  const api = blockApi(ctx, owner.token);

  /** Creates a text block and returns its id. */
  const add = async (text: string, placement?: Parameters<typeof api.text>[2]) => {
    const res = await api.text(pageId, text, placement);
    expect(res.status).toBe(201);
    return res.body.id as string;
  };
  /** The top-level texts of the page, in the order a client renders them. */
  const topLevelTexts = async () => {
    const page = await api.page(pageId);
    return (page.body.blocks as (TreeNode & { data: { text: string } })[]).map((block) => block.data.text);
  };
  const tree = async () => (await api.page(pageId)).body.blocks as TreeNode[];
  return { owner, pageId, api, add, topLevelTexts, tree };
}

describe('ordering scenarios', () => {
  it('appends to the end when no placement is given', async () => {
    const { add, topLevelTexts } = await setup();
    await add('first');
    await add('second');
    await add('third');
    expect(await topLevelTexts()).toEqual(['first', 'second', 'third']);
  });

  it('inserts at the top of the page', async () => {
    const { add, topLevelTexts } = await setup();
    await add('b');
    await add('c');
    await add('a', { type: 'top' });
    expect(await topLevelTexts()).toEqual(['a', 'b', 'c']);
  });

  it('inserts between two siblings', async () => {
    const { add, topLevelTexts } = await setup();
    const a = await add('a');
    await add('c');
    await add('b', { type: 'after', referenceBlockId: a });
    expect(await topLevelTexts()).toEqual(['a', 'b', 'c']);
  });

  it('inserts after the last block, which is the end of the list', async () => {
    const { add, topLevelTexts } = await setup();
    await add('a');
    const b = await add('b');
    await add('c', { type: 'after', referenceBlockId: b });
    expect(await topLevelTexts()).toEqual(['a', 'b', 'c']);
  });

  it('inserts as the first child of a toggle, ahead of the existing children', async () => {
    const { api, pageId, add } = await setup();
    const toggle = (await api.toggle(pageId, 'toggle')).body.id;
    await add('second child', { type: 'inside', referenceBlockId: toggle });
    await add('first child', { type: 'inside', referenceBlockId: toggle });
    const page = await api.page(pageId);
    expect(page.body.blocks[0].children.map((c: { data: { text: string } }) => c.data.text)).toEqual([
      'first child',
      'second child',
    ]);
  });

  it('keeps the order when 60 blocks are inserted at the top, one after another', async () => {
    const { add, topLevelTexts } = await setup();
    const expected: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      await add(`n${i}`, { type: 'top' });
      expected.unshift(`n${i}`);
    }
    expect(await topLevelTexts()).toEqual(expected);
  });

  it('keeps the order when 60 blocks are inserted at the same spot between two siblings', async () => {
    const { add, topLevelTexts } = await setup();
    const left = await add('left');
    await add('right');
    // Every new block goes directly after "left", so each lands ahead of the previous one.
    const expected = ['left'];
    for (let i = 0; i < 60; i += 1) {
      await add(`m${i}`, { type: 'after', referenceBlockId: left });
      expected.splice(1, 0, `m${i}`);
    }
    expected.push('right');
    expect(await topLevelTexts()).toEqual(expected);
  });

  it('keeps the order when 60 blocks are inserted at the end', async () => {
    const { add, topLevelTexts } = await setup();
    const expected: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      await add(`e${i}`);
      expected.push(`e${i}`);
    }
    expect(await topLevelTexts()).toEqual(expected);
  });

  it('gives every sibling a unique position key that sorts in the displayed order', async () => {
    const { add, tree } = await setup();
    const first = await add('a');
    await add('d');
    for (let i = 0; i < 20; i += 1) {
      await add(`x${i}`, { type: 'top' });
      await add(`y${i}`, { type: 'after', referenceBlockId: first });
    }
    const keys = (await tree()).map((block) => block.positionKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toHaveLength(42);
    expect([...keys].sort(byteCompare)).toEqual(keys);
  });

  it('keeps keys unique among the children of one toggle and independent of other levels', async () => {
    const { api, pageId, add, tree } = await setup();
    const toggle = (await api.toggle(pageId, 'toggle')).body.id;
    for (let i = 0; i < 15; i += 1) {
      await add(`child${i}`, { type: 'inside', referenceBlockId: toggle });
      await add(`top${i}`);
    }
    const [root] = await tree();
    const childKeys = root!.children.map((child) => child.positionKey);
    expect(childKeys).toHaveLength(15);
    expect(new Set(childKeys).size).toBe(15);
    expect([...childKeys].sort(byteCompare)).toEqual(childKeys);
    expect(flattenTree(await tree())).toHaveLength(31);
  });

  it('assigns distinct keys when many blocks are inserted at the same spot at the same time', async () => {
    const { api, pageId, tree } = await setup();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => api.text(pageId, `parallel ${i}`, { type: 'top' })),
    );
    expect(results.map((res) => res.status)).toEqual(Array(12).fill(201));
    const keys = (await tree()).map((block) => block.positionKey);
    expect(keys).toHaveLength(12);
    expect(new Set(keys).size).toBe(12);
    expect([...keys].sort(byteCompare)).toEqual(keys);
  });

  it('places a new block after a soft-deleted neighbour without taking its reserved key', async () => {
    const { api, add, topLevelTexts, tree } = await setup();
    const a = await add('a');
    const gone = await add('gone');
    await add('c');
    await api.remove(gone);
    await add('b', { type: 'after', referenceBlockId: a });
    expect(await topLevelTexts()).toEqual(['a', 'b', 'c']);

    expect((await api.restore(gone)).status).toBe(200);
    const texts = await topLevelTexts();
    expect(texts).toHaveLength(4);
    expect(texts.indexOf('a')).toBeLessThan(texts.indexOf('gone'));
    expect(texts.indexOf('gone')).toBeLessThan(texts.indexOf('c'));
    const keys = (await tree()).map((block) => block.positionKey);
    expect(new Set(keys).size).toBe(4);
  });
});
