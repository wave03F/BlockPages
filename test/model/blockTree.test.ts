import { describe, expect, it } from 'vitest';
import { BlockTreeModel } from './blockTree';

describe('BlockTreeModel', () => {
  it('places blocks at the top, after a sibling, inside a toggle and at the end', () => {
    const model = new BlockTreeModel();
    model.insert('a', { type: 'end' });
    model.insert('t', { type: 'top' }, true);
    model.insert('b', { type: 'after', referenceId: 't' });
    model.insert('c', { type: 'inside', referenceId: 't' });
    model.insert('d', { type: 'end' });

    expect(model.childrenOf(null)).toEqual(['t', 'b', 'a', 'd']);
    expect(model.childrenOf('t')).toEqual(['c']);
    expect(model.flatten()).toEqual(['t', 'c', 'b', 'a', 'd']);
  });

  it('moves a block between parents', () => {
    const model = new BlockTreeModel();
    model.insert('t', { type: 'end' }, true);
    model.insert('a', { type: 'end' });
    model.move('a', { type: 'inside', referenceId: 't' });
    expect(model.childrenOf(null)).toEqual(['t']);
    expect(model.childrenOf('t')).toEqual(['a']);
    model.move('a', { type: 'top' });
    expect(model.childrenOf('t')).toEqual([]);
    expect(model.childrenOf(null)).toEqual(['a', 't']);
  });

  it('hides a deleted subtree and brings it back on restore', () => {
    const model = new BlockTreeModel();
    model.insert('t', { type: 'end' }, true);
    model.insert('a', { type: 'inside', referenceId: 't' });
    model.insert('z', { type: 'end' });
    model.delete('t');
    expect(model.flatten()).toEqual(['z']);
    model.restore('t');
    expect(model.flatten()).toEqual(['t', 'a', 'z']);
  });
});
