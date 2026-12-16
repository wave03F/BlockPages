/**
 * In-memory reference model of a block tree, used as the oracle for the
 * ordering, move, delete and restore property tests. It uses plain arrays and
 * no position keys, so it cannot share a bug with the real implementation.
 */

export type ModelPlacement =
  | { type: 'top' }
  | { type: 'after'; referenceId: string }
  | { type: 'inside'; referenceId: string }
  | { type: 'end' };

interface ModelNode {
  id: string;
  isToggle: boolean;
  parentId: string | null;
  deleted: boolean;
}

export class BlockTreeModel {
  /** Sibling lists in display order. The key `null` is the top level. */
  private readonly siblings = new Map<string | null, string[]>();
  private readonly nodes = new Map<string, ModelNode>();

  insert(id: string, placement: ModelPlacement, isToggle = false): void {
    if (this.nodes.has(id)) throw new Error(`duplicate id ${id}`);
    const { parentId, index } = this.locate(placement);
    this.nodes.set(id, { id, isToggle, parentId, deleted: false });
    this.listOf(parentId).splice(index, 0, id);
  }

  move(id: string, placement: ModelPlacement): void {
    const node = this.requireNode(id);
    if (placement.type !== 'top' && placement.type !== 'end' && placement.referenceId === id) {
      throw new Error('a block cannot be placed relative to itself');
    }
    this.detach(node);
    const { parentId, index } = this.locate(placement);
    node.parentId = parentId;
    this.listOf(parentId).splice(index, 0, id);
  }

  /** Soft-deletes the block and its subtree. Deleted blocks stay in their sibling slot. */
  delete(id: string): void {
    for (const nodeId of this.subtree(id)) this.requireNode(nodeId).deleted = true;
  }

  restore(id: string): void {
    for (const nodeId of this.subtree(id)) this.requireNode(nodeId).deleted = false;
  }

  /** Ids of live siblings under `parentId` (null for the top level), in order. */
  childrenOf(parentId: string | null): string[] {
    return this.listOf(parentId).filter((id) => !this.requireNode(id).deleted);
  }

  /** Depth-first list of live ids, the order a client would render. */
  flatten(parentId: string | null = null): string[] {
    return this.childrenOf(parentId).flatMap((id) => [id, ...this.flatten(id)]);
  }

  has(id: string): boolean {
    return this.nodes.has(id);
  }

  isDeleted(id: string): boolean {
    return this.requireNode(id).deleted;
  }

  isToggle(id: string): boolean {
    return this.requireNode(id).isToggle;
  }

  parentOf(id: string): string | null {
    return this.requireNode(id).parentId;
  }

  /** Every live id at any depth. */
  liveIds(): string[] {
    return this.flatten();
  }

  /** True when `id` is `rootId` or one of its descendants. */
  isInSubtree(rootId: string, id: string): boolean {
    for (let current: string | null = id; current !== null; current = this.requireNode(current).parentId) {
      if (current === rootId) return true;
    }
    return false;
  }

  /** Toggles on the ancestor chain of `id`, the block itself included. */
  toggleLevel(id: string): number {
    let level = 0;
    for (let current: string | null = id; current !== null; current = this.requireNode(current).parentId) {
      if (this.requireNode(current).isToggle) level += 1;
    }
    return level;
  }

  /** Deepest toggle count on any path down from `id`, deleted descendants included. */
  subtreeToggleDepth(id: string): number {
    const own = this.requireNode(id).isToggle ? 1 : 0;
    return own + Math.max(0, ...this.listOf(id).map((child) => this.subtreeToggleDepth(child)));
  }

  private locate(placement: ModelPlacement): { parentId: string | null; index: number } {
    switch (placement.type) {
      case 'top':
        return { parentId: null, index: 0 };
      case 'end':
        return { parentId: null, index: this.listOf(null).length };
      case 'inside':
        return { parentId: placement.referenceId, index: 0 };
      case 'after': {
        const reference = this.requireNode(placement.referenceId);
        const list = this.listOf(reference.parentId);
        return { parentId: reference.parentId, index: list.indexOf(reference.id) + 1 };
      }
    }
  }

  private detach(node: ModelNode): void {
    const list = this.listOf(node.parentId);
    list.splice(list.indexOf(node.id), 1);
  }

  private subtree(id: string): string[] {
    const children = this.listOf(id);
    return [id, ...children.flatMap((child) => this.subtree(child))];
  }

  private listOf(parentId: string | null): string[] {
    let list = this.siblings.get(parentId);
    if (!list) {
      list = [];
      this.siblings.set(parentId, list);
    }
    return list;
  }

  private requireNode(id: string): ModelNode {
    const node = this.nodes.get(id);
    if (!node) throw new Error(`unknown id ${id}`);
    return node;
  }
}
