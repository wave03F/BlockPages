import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db/pool';
import {
  BlockType,
  ClientBlockData,
  parseBlockData,
  searchTextFor,
  StoredBlockData,
} from '../../lib/blockSchemas';
import { Conflict, Gone, NotFound, Unprocessable, ValidationError } from '../../lib/errors';
import {
  generateBetween,
  needsRebalance,
  neighborsFor,
  rebalance,
  SiblingScope,
  Slot,
  writeWithFreshKey,
} from '../../lib/ordering';
import { offsetOf, paginate, PageParams, Paginated } from '../../lib/pagination';
import { Hub, noopHub } from '../notifications/hub';
import { pagesRepo } from '../pages/pages.repo';
import { AccessContext, authorize, Capability, resolveRole } from '../pages/permissions';
import type { UserRow } from '../users/users.repo';
import {
  BlockDTO,
  BlockRecord,
  blocksRepo,
  BlocksRepo,
  ChangeKind,
  DeletedBlockDTO,
  HistoryRow,
  Position,
  RESTORE_WINDOW_DAYS,
  toBlockDTO,
} from './blocks.repo';

export const MAX_TOGGLE_NESTING = 3;

export type Placement =
  | { type: 'top' }
  | { type: 'after'; referenceBlockId: string }
  | { type: 'inside'; referenceBlockId: string };

export interface CreateBlockInput {
  type: BlockType;
  data: unknown;
  placement?: Placement;
}

export interface UpdateBlockInput {
  data: unknown;
  version: number;
}

export interface MoveBlockInput {
  version: number;
  targetPageId?: string;
  placement: Placement;
}

export interface DeleteResult {
  id: string;
  version: number;
  deletedAt: string;
  deletionBatchId: string;
  deletedCount: number;
}

export interface HistoryDTO {
  id: string;
  blockId: string;
  pageId: string;
  editorId: string | null;
  editorUsername: string;
  kind: HistoryRow['kind'];
  dataBefore: unknown;
  dataAfter: unknown;
  versionAfter: number;
  createdAt: string;
}

/** The block moved to another page between the unlocked lookup and the lock. The transaction is retried. */
class StaleLock extends Error {}
const LOCK_ATTEMPTS = 3;

export function uploadUrl(uploadId: string): string {
  return `/api/uploads/${uploadId}`;
}

function versionConflict(current: BlockRecord): Conflict {
  return new Conflict('The block was changed by someone else; reload it and retry', 'VERSION_CONFLICT', undefined, {
    current: toBlockDTO(current),
    currentVersion: current.version,
  });
}

function positionOf(block: Pick<BlockRecord, 'pageId' | 'parentId' | 'positionKey'>): Position {
  return { pageId: block.pageId, parentId: block.parentId, positionKey: block.positionKey };
}

function toDeletedDTO(row: BlockRecord): DeletedBlockDTO {
  const { children: _children, ...dto } = toBlockDTO(row);
  const deletedAt = row.deletedAt!;
  return {
    ...dto,
    deletedAt: deletedAt.toISOString(),
    deletedBy: row.deletedBy,
    deletionBatchId: row.deletionBatchId!,
    restorableUntil: new Date(deletedAt.getTime() + RESTORE_WINDOW_DAYS * 86_400_000).toISOString(),
  };
}

function toHistoryDTO(row: HistoryRow): HistoryDTO {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

/**
 * Block writes. Each mutating method runs in one transaction that locks the
 * affected page rows (ascending id), then the block row, validates, writes,
 * records history and touches the page timestamps (Req 18.1, 21.6).
 */
export class BlockService {
  constructor(
    private readonly pool: Pool,
    private readonly repo: BlocksRepo = blocksRepo,
    private readonly hub: Hub = noopHub,
  ) {}

  /**
   * Called after the transaction committed, so a client never hears about a
   * change that was rolled back. The event carries metadata only (Req 22.3, 22.7)
   * and skips the editor's own streams (Req 22.2).
   */
  private notify(kind: ChangeKind, editor: UserRow, block: { id: string; version: number }, pageIds: string[]): void {
    const at = new Date().toISOString();
    for (const pageId of pageIds) {
      try {
        this.hub.publish(
          pageId,
          { kind, pageId, blockId: block.id, version: block.version, editor: editor.username, at },
          editor.id,
        );
      } catch {
        // The change is committed; a notification failure must not fail the request.
      }
    }
  }

  async get(access: AccessContext, blockId: string): Promise<BlockDTO> {
    const block = await this.repo.findLiveInPage(this.pool, blockId, access.page.id);
    if (!block) throw new NotFound('Block not found');
    return toBlockDTO(block);
  }

  async create(access: AccessContext, input: CreateBlockInput): Promise<BlockDTO> {
    const parsed = parseBlockData(input.type, input.data);
    const pageId = access.page.id;
    const user = access.user;

    const created = await withTransaction(this.pool, async (client) => {
      const locked = await this.repo.lockPages(client, [pageId]);
      if (locked.length === 0) throw new NotFound('Page not found');

      const { parentId, slot } = await this.resolvePlacement(client, pageId, input.placement, null);
      if (parentId !== null && input.type === 'toggle') {
        const { level } = await this.repo.ancestry(client, parentId, null);
        if (level + 1 > MAX_TOGGLE_NESTING) throw this.nestingError();
      }
      const data = await this.completeData(client, input.type, parsed, user, null);
      const scope: SiblingScope = { pageId, parentId };

      let { result: block } = await writeWithFreshKey(
        client,
        () => this.keyFor(client, scope, slot),
        (positionKey) =>
          this.repo.insert(client, {
            pageId,
            parentId,
            type: input.type,
            data,
            positionKey,
            searchText: searchTextFor(input.type, data),
            createdBy: user.id,
          }),
      );
      block = await this.rebalanceIfNeeded(client, block);

      await this.repo.recordHistory(client, {
        blockId: block.id,
        pageId,
        editorId: user.id,
        editorUsername: user.username,
        kind: 'create',
        dataBefore: null,
        dataAfter: block.data,
        versionAfter: block.version,
      });
      await this.repo.touchPages(client, [pageId]);
      return toBlockDTO(block);
    });
    this.notify('create', user, created, [pageId]);
    return created;
  }

  async update(access: AccessContext, blockId: string, input: UpdateBlockInput): Promise<BlockDTO> {
    const updated = await this.withBlockLock(access, blockId, 'edit', async (client, current) => {
      if (current.deletedAt) throw new NotFound('Block not found');
      const parsed = parseBlockData(current.type, input.data);
      const data = await this.completeData(client, current.type, parsed, access.user, current.data);

      const updated = await this.repo.updateDataIfVersion(
        client,
        current.id,
        input.version,
        data,
        searchTextFor(current.type, data),
      );
      if (!updated) throw versionConflict(current);

      await this.repo.recordHistory(client, {
        blockId: updated.id,
        pageId: updated.pageId,
        editorId: access.user.id,
        editorUsername: access.user.username,
        kind: 'update',
        dataBefore: current.data,
        dataAfter: updated.data,
        versionAfter: updated.version,
      });
      await this.repo.touchPages(client, [updated.pageId]);
      return toBlockDTO(updated);
    });
    this.notify('update', access.user, updated, [updated.pageId]);
    return updated;
  }

  async move(access: AccessContext, blockId: string, input: MoveBlockInput): Promise<BlockDTO> {
    const { block: result, pageIds } = await this.retryOnStaleLock(() =>
      withTransaction(this.pool, async (client) => {
        const sourcePageId = await this.repo.pageIdOf(client, blockId);
        if (!sourcePageId) throw new NotFound('Block not found');
        const targetPageId = input.targetPageId ?? sourcePageId;

        // Edit is required on both pages (Req 4.10). The guard checked the
        // source as resolved at request time; re-check if it has changed.
        if (sourcePageId !== access.page.id) await this.authorizeOn(client, access.user, sourcePageId, 'edit');
        if (targetPageId !== sourcePageId) await this.authorizeOn(client, access.user, targetPageId, 'edit');

        const pageIds = [...new Set([sourcePageId, targetPageId])];
        const locked = await this.repo.lockPages(client, pageIds);
        if (locked.length !== pageIds.length) throw new NotFound('Page not found');

        const block = await this.repo.lockBlock(client, blockId);
        if (!block || block.deletedAt) throw new NotFound('Block not found');
        if (block.pageId !== sourcePageId) throw new StaleLock();
        if (block.version !== input.version) throw versionConflict(block);

        const { parentId, slot } = await this.resolvePlacement(client, targetPageId, input.placement, block.id);
        if (parentId !== null) {
          const { level, containsBlock } = await this.repo.ancestry(client, parentId, block.id);
          if (containsBlock) {
            throw new Unprocessable('A block cannot be moved into itself or one of its descendants');
          }
          const depth = await this.repo.subtreeToggleDepth(client, block.id);
          if (level + depth > MAX_TOGGLE_NESTING) throw this.nestingError();
        }

        const scope: SiblingScope = { pageId: targetPageId, parentId, excludeId: block.id };
        let { result: moved } = await writeWithFreshKey(
          client,
          () => this.keyFor(client, scope, slot),
          (positionKey) =>
            this.repo.updatePositionIfVersion(client, block.id, input.version, {
              pageId: targetPageId,
              parentId,
              positionKey,
            }),
        );
        if (!moved) throw versionConflict(block);
        if (targetPageId !== sourcePageId) {
          await this.repo.moveDescendantsToPage(client, block.id, targetPageId);
        }
        moved = await this.rebalanceIfNeeded(client, moved);

        await this.repo.recordHistory(client, {
          blockId: block.id,
          pageId: targetPageId,
          editorId: access.user.id,
          editorUsername: access.user.username,
          kind: 'move',
          dataBefore: positionOf(block),
          dataAfter: positionOf(moved),
          versionAfter: moved.version,
        });
        await this.repo.touchPages(client, pageIds);
        return { block: toBlockDTO(moved), pageIds };
      }),
    );
    // A cross-page move changes both pages, so both get an event.
    this.notify('move', access.user, result, pageIds);
    return result;
  }

  async softDelete(access: AccessContext, blockId: string): Promise<DeleteResult> {
    const { result, pageId } = await this.withBlockLock(access, blockId, 'edit', async (client, block) => {
      if (block.deletedAt) throw new NotFound('Block not found');
      const batchId = randomUUID();
      const rows = await this.repo.softDeleteSubtree(client, block.id, access.user.id, batchId);
      const root = rows.find((row) => row.id === block.id)!;

      await this.repo.recordHistory(client, {
        blockId: block.id,
        pageId: block.pageId,
        editorId: access.user.id,
        editorUsername: access.user.username,
        kind: 'delete',
        dataBefore: block.data,
        dataAfter: null,
        versionAfter: root.version,
      });
      await this.repo.touchPages(client, [block.pageId]);
      return {
        pageId: block.pageId,
        result: {
          id: block.id,
          version: root.version,
          deletedAt: root.deletedAt!.toISOString(),
          deletionBatchId: batchId,
          deletedCount: rows.length,
        },
      };
    });
    this.notify('delete', access.user, result, [pageId]);
    return result;
  }

  async restore(access: AccessContext, blockId: string): Promise<BlockDTO> {
    const restored = await this.withBlockLock(access, blockId, 'edit', async (client, block) => {
      if (!block.deletedAt || !block.deletionBatchId) throw new NotFound('Deleted block not found');
      if (block.restoreExpired) {
        throw new Gone(`The ${RESTORE_WINDOW_DAYS}-day restore window of this block has elapsed`);
      }
      if (block.parentId !== null) {
        const parent = await this.repo.findById(client, block.parentId);
        if (!parent || parent.deletedAt) {
          throw new Conflict('The parent block is deleted; restore the parent first', 'PARENT_DELETED');
        }
      }

      // The key stayed reserved in the sibling unique index while the block
      // was deleted, so the original slot is always free (Req 17.5, 17.6).
      const rows = await this.repo.restoreBatch(client, block.deletionBatchId, block.id);
      const root = rows.find((row) => row.id === block.id)!;

      await this.repo.recordHistory(client, {
        blockId: block.id,
        pageId: block.pageId,
        editorId: access.user.id,
        editorUsername: access.user.username,
        kind: 'restore',
        dataBefore: null,
        dataAfter: root.data,
        versionAfter: root.version,
      });
      await this.repo.touchPages(client, [block.pageId]);
      return toBlockDTO(root);
    });
    this.notify('restore', access.user, restored, [restored.pageId]);
    return restored;
  }

  async listDeleted(access: AccessContext): Promise<DeletedBlockDTO[]> {
    const rows = await this.repo.listDeleted(this.pool, access.page.id);
    return rows.map(toDeletedDTO);
  }

  async history(access: AccessContext, blockId: string, params: PageParams): Promise<Paginated<HistoryDTO>> {
    const block = await this.repo.findById(this.pool, blockId);
    if (!block || block.pageId !== access.page.id) throw new NotFound('Block not found');
    const [rows, total] = await Promise.all([
      this.repo.listHistory(this.pool, blockId, params.limit, offsetOf(params)),
      this.repo.countHistory(this.pool, blockId),
    ]);
    return paginate(rows.map(toHistoryDTO), total, params);
  }

  // --- helpers ---------------------------------------------------------------

  /**
   * Runs `fn` in a transaction holding the page lock and the block row lock.
   * The page is read without a lock first; if the block moved to another page
   * before its row was locked, the transaction is retried so locks are always
   * taken page first.
   */
  private withBlockLock<T>(
    access: AccessContext,
    blockId: string,
    capability: Capability,
    fn: (client: PoolClient, block: BlockRecord) => Promise<T>,
  ): Promise<T> {
    return this.retryOnStaleLock(() =>
      withTransaction(this.pool, async (client) => {
        const pageId = await this.repo.pageIdOf(client, blockId);
        if (!pageId) throw new NotFound('Block not found');
        if (pageId !== access.page.id) await this.authorizeOn(client, access.user, pageId, capability);

        const locked = await this.repo.lockPages(client, [pageId]);
        if (locked.length === 0) throw new NotFound('Block not found');
        const block = await this.repo.lockBlock(client, blockId);
        if (!block) throw new NotFound('Block not found');
        if (block.pageId !== pageId) throw new StaleLock();
        return fn(client, block);
      }),
    );
  }

  private async retryOnStaleLock<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        if (!(error instanceof StaleLock)) throw error;
        if (attempt >= LOCK_ATTEMPTS) {
          throw new Conflict('The block is being moved by another request, retry', 'CONCURRENT_MOVE');
        }
      }
    }
  }

  private async authorizeOn(client: PoolClient, user: UserRow, pageId: string, capability: Capability) {
    const page = await pagesRepo.findWithShare(client, user.id, pageId);
    if (!page) throw new NotFound('Page not found');
    authorize(resolveRole(user, page, page.shareRole), capability);
  }

  /** Resolves a placement on `pageId` to the new parent and the slot among its children. */
  private async resolvePlacement(
    client: PoolClient,
    pageId: string,
    placement: Placement | undefined,
    movedId: string | null,
  ): Promise<{ parentId: string | null; slot: Slot }> {
    if (!placement) return { parentId: null, slot: { kind: 'last' } };
    if (placement.type === 'top') return { parentId: null, slot: { kind: 'first' } };

    if (movedId !== null && placement.referenceBlockId === movedId) {
      throw new Unprocessable('A block cannot be placed relative to itself');
    }
    const reference = await this.repo.findLiveInPage(client, placement.referenceBlockId, pageId);
    if (!reference) throw new NotFound('Reference block not found');

    if (placement.type === 'after') {
      return { parentId: reference.parentId, slot: { kind: 'after', key: reference.positionKey } };
    }
    if (reference.type !== 'toggle') {
      throw new ValidationError([{ field: 'placement.referenceBlockId', rule: 'must reference a toggle block' }]);
    }
    return { parentId: reference.id, slot: { kind: 'first' } };
  }

  private async keyFor(client: PoolClient, scope: SiblingScope, slot: Slot): Promise<string> {
    const [a, b] = await neighborsFor(client, scope, slot);
    return generateBetween(a, b);
  }

  /** Rewrites the sibling keys when the new key grew past 64 characters (Req 14.8). */
  private async rebalanceIfNeeded(client: PoolClient, block: BlockRecord): Promise<BlockRecord> {
    if (!needsRebalance(block.positionKey)) return block;
    await rebalance(client, block.pageId, block.parentId);
    return (await this.repo.findById(client, block.id))!;
  }

  private nestingError(): Unprocessable {
    return new Unprocessable(`Toggle blocks can be nested at most ${MAX_TOGGLE_NESTING} levels deep`);
  }

  /** Fills in the server-owned fields (Req 11.9 to 11.12, 12.6). */
  private async completeData(
    client: PoolClient,
    type: BlockType,
    parsed: ClientBlockData[BlockType],
    user: UserRow,
    previous: unknown,
  ): Promise<StoredBlockData[BlockType]> {
    if (type === 'post') {
      const before = (previous ?? {}) as Partial<StoredBlockData['post']>;
      return {
        ...(parsed as ClientBlockData['post']),
        authorName: before.authorName ?? user.username,
        createdAt: before.createdAt ?? new Date().toISOString(),
      };
    }
    if (type === 'image') {
      const image = parsed as ClientBlockData['image'];
      if (!(await this.repo.uploadExists(client, image.imageId))) {
        throw new ValidationError([{ field: 'data.imageId', rule: 'must reference an image uploaded to this system' }]);
      }
      return { ...image, url: uploadUrl(image.imageId) };
    }
    return parsed as StoredBlockData[Exclude<BlockType, 'post' | 'image'>];
  }
}
