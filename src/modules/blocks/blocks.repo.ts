import { Queryable } from '../../db/pool';
import type { BlockType } from '../../lib/blockSchemas';

export type { BlockType } from '../../lib/blockSchemas';

export interface BlockRow {
  id: string;
  pageId: string;
  parentId: string | null;
  type: BlockType;
  data: unknown;
  version: number;
  positionKey: string;
  createdAt: Date;
  updatedAt: Date;
}

/** A block row with its soft-delete state, as read by the write paths. */
export interface BlockRecord extends BlockRow {
  deletedAt: Date | null;
  deletedBy: string | null;
  deletionBatchId: string | null;
  /** True when the block was deleted more than 7 days ago, computed by the database clock. */
  restoreExpired: boolean;
}

export interface BlockDTO {
  id: string;
  pageId: string;
  parentId: string | null;
  type: BlockType;
  data: unknown;
  version: number;
  positionKey: string;
  children: BlockDTO[];
  createdAt: string;
  updatedAt: string;
}

export interface DeletedBlockDTO extends Omit<BlockDTO, 'children'> {
  deletedAt: string;
  deletedBy: string | null;
  deletionBatchId: string;
  restorableUntil: string;
}

export type ChangeKind = 'create' | 'update' | 'move' | 'delete' | 'restore';

export interface HistoryEntry {
  blockId: string;
  pageId: string;
  editorId: string;
  editorUsername: string;
  kind: ChangeKind;
  dataBefore: unknown;
  dataAfter: unknown;
  versionAfter: number;
}

export interface HistoryRow extends Omit<HistoryEntry, 'editorId'> {
  id: string;
  editorId: string | null;
  createdAt: Date;
}

export const RESTORE_WINDOW_DAYS = 7;
const RESTORE_WINDOW = `interval '${RESTORE_WINDOW_DAYS} days'`;

export function toBlockDTO(row: BlockRow): BlockDTO {
  return {
    id: row.id,
    pageId: row.pageId,
    parentId: row.parentId,
    type: row.type,
    data: row.data,
    version: row.version,
    positionKey: row.positionKey,
    children: [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Builds the nested tree from a flat list already ordered by position key.
 * Rows whose parent is missing from the list (for example under a deleted
 * block) are dropped, so only fully live branches remain.
 */
export function buildBlockTree(rows: BlockRow[]): BlockDTO[] {
  const nodes = new Map<string, BlockDTO>();
  for (const row of rows) nodes.set(row.id, toBlockDTO(row));

  const roots: BlockDTO[] = [];
  for (const row of rows) {
    const node = nodes.get(row.id)!;
    if (row.parentId === null) {
      roots.push(node);
    } else {
      nodes.get(row.parentId)?.children.push(node);
    }
  }
  return roots;
}

const COLUMNS = `id, page_id AS "pageId", parent_id AS "parentId", type, data, version,
  position_key AS "positionKey", created_at AS "createdAt", updated_at AS "updatedAt"`;

const RECORD_COLUMNS = `${COLUMNS}, deleted_at AS "deletedAt", deleted_by AS "deletedBy",
  deletion_batch_id AS "deletionBatchId",
  (deleted_at IS NOT NULL AND deleted_at < now() - ${RESTORE_WINDOW}) AS "restoreExpired"`;

export interface NewBlock {
  pageId: string;
  parentId: string | null;
  type: BlockType;
  data: unknown;
  positionKey: string;
  searchText: string;
  createdBy: string;
}

export interface Position {
  pageId: string;
  parentId: string | null;
  positionKey: string;
}

export const blocksRepo = {
  /** One query for every live block of a page, sorted byte-wise by position key. */
  async listLiveByPage(db: Queryable, pageId: string): Promise<BlockRow[]> {
    const { rows } = await db.query<BlockRow>(
      `SELECT ${COLUMNS}
         FROM blocks
        WHERE page_id = $1 AND deleted_at IS NULL
        ORDER BY position_key COLLATE "C"`,
      [pageId],
    );
    return rows;
  },

  /** The page a block is on, soft-deleted blocks included. No lock. */
  async pageIdOf(db: Queryable, blockId: string): Promise<string | null> {
    const { rows } = await db.query<{ pageId: string }>('SELECT page_id AS "pageId" FROM blocks WHERE id = $1', [
      blockId,
    ]);
    return rows[0]?.pageId ?? null;
  },

  /**
   * Locks page rows in ascending id order. Every block write takes its page
   * locks first and in this order, then block rows, so two writers can never
   * wait on each other in a cycle. Returns the ids that exist.
   */
  async lockPages(db: Queryable, pageIds: string[]): Promise<string[]> {
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM pages WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [pageIds],
    );
    return rows.map((row) => row.id);
  },

  async lockBlock(db: Queryable, blockId: string): Promise<BlockRecord | null> {
    const { rows } = await db.query<BlockRecord>(`SELECT ${RECORD_COLUMNS} FROM blocks WHERE id = $1 FOR UPDATE`, [
      blockId,
    ]);
    return rows[0] ?? null;
  },

  async findById(db: Queryable, blockId: string): Promise<BlockRecord | null> {
    const { rows } = await db.query<BlockRecord>(`SELECT ${RECORD_COLUMNS} FROM blocks WHERE id = $1`, [blockId]);
    return rows[0] ?? null;
  },

  /** A non-deleted block on the given page. */
  async findLiveInPage(db: Queryable, blockId: string, pageId: string): Promise<BlockRecord | null> {
    const { rows } = await db.query<BlockRecord>(
      `SELECT ${RECORD_COLUMNS} FROM blocks WHERE id = $1 AND page_id = $2 AND deleted_at IS NULL`,
      [blockId, pageId],
    );
    return rows[0] ?? null;
  },

  /**
   * Walks up from `startId` (included). Returns the number of toggles on the
   * chain, which is the nesting level of a toggle placed under `startId`, and
   * whether `blockId` is on the chain, which would make the move a cycle.
   */
  async ancestry(
    db: Queryable,
    startId: string,
    blockId: string | null,
  ): Promise<{ level: number; containsBlock: boolean }> {
    const { rows } = await db.query<{ level: number; containsBlock: boolean }>(
      `WITH RECURSIVE anc AS (
         SELECT id, parent_id, type, 1 AS steps FROM blocks WHERE id = $1
         UNION ALL
         SELECT b.id, b.parent_id, b.type, anc.steps + 1
           FROM blocks b JOIN anc ON b.id = anc.parent_id
          WHERE anc.steps < 64
       )
       SELECT (count(*) FILTER (WHERE type = 'toggle'))::int AS level,
              COALESCE(bool_or(id = $2::uuid), false) AS "containsBlock"
         FROM anc`,
      [startId, blockId],
    );
    return rows[0]!;
  },

  /**
   * The deepest toggle count on any path down from `blockId`, counting the
   * block itself when it is a toggle. Deleted descendants count too, because
   * a later restore brings them back without another depth check.
   */
  async subtreeToggleDepth(db: Queryable, blockId: string): Promise<number> {
    const { rows } = await db.query<{ depth: number }>(
      `WITH RECURSIVE sub AS (
         SELECT id, CASE WHEN type = 'toggle' THEN 1 ELSE 0 END AS depth, 1 AS steps
           FROM blocks WHERE id = $1
         UNION ALL
         SELECT b.id, sub.depth + CASE WHEN b.type = 'toggle' THEN 1 ELSE 0 END, sub.steps + 1
           FROM blocks b JOIN sub ON b.parent_id = sub.id
          WHERE sub.steps < 64
       )
       SELECT COALESCE(max(depth), 0)::int AS depth FROM sub`,
      [blockId],
    );
    return rows[0]!.depth;
  },

  async insert(db: Queryable, block: NewBlock): Promise<BlockRecord> {
    const { rows } = await db.query<BlockRecord>(
      `INSERT INTO blocks (page_id, parent_id, type, data, position_key, search_text, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${RECORD_COLUMNS}`,
      [
        block.pageId,
        block.parentId,
        block.type,
        JSON.stringify(block.data),
        block.positionKey,
        block.searchText,
        block.createdBy,
      ],
    );
    return rows[0]!;
  },

  /**
   * The optimistic-locking write (Req 15.4): the version comparison and the
   * update are one statement. Returns null when the version did not match.
   */
  async updateDataIfVersion(
    db: Queryable,
    blockId: string,
    version: number,
    data: unknown,
    searchText: string,
  ): Promise<BlockRecord | null> {
    const { rows } = await db.query<BlockRecord>(
      `UPDATE blocks
          SET data = $3, search_text = $4, version = version + 1, updated_at = clock_timestamp()
        WHERE id = $1 AND version = $2 AND deleted_at IS NULL
        RETURNING ${RECORD_COLUMNS}`,
      [blockId, version, JSON.stringify(data), searchText],
    );
    return rows[0] ?? null;
  },

  /** Writes the moved block's page, parent and key. No other row's key changes (Req 14.5). */
  async updatePositionIfVersion(
    db: Queryable,
    blockId: string,
    version: number,
    position: Position,
  ): Promise<BlockRecord | null> {
    const { rows } = await db.query<BlockRecord>(
      `UPDATE blocks
          SET page_id = $3, parent_id = $4, position_key = $5,
              version = version + 1, updated_at = clock_timestamp()
        WHERE id = $1 AND version = $2 AND deleted_at IS NULL
        RETURNING ${RECORD_COLUMNS}`,
      [blockId, version, position.pageId, position.parentId, position.positionKey],
    );
    return rows[0] ?? null;
  },

  /**
   * Cross-page move: every descendant, deleted or not, follows the moved
   * block. Parents and keys are untouched, so the subtree keeps its shape.
   */
  async moveDescendantsToPage(db: Queryable, blockId: string, pageId: string): Promise<number> {
    const { rowCount } = await db.query(
      `WITH RECURSIVE sub AS (
         SELECT id FROM blocks WHERE parent_id = $1
         UNION ALL
         SELECT b.id FROM blocks b JOIN sub ON b.parent_id = sub.id
       )
       UPDATE blocks SET page_id = $2 WHERE id IN (SELECT id FROM sub)`,
      [blockId, pageId],
    );
    return rowCount ?? 0;
  },

  /**
   * Marks the block and its live descendants with one batch id. Descendants
   * deleted earlier keep their own batch, so restoring this one leaves them
   * deleted. Only the root's version changes.
   */
  async softDeleteSubtree(db: Queryable, blockId: string, userId: string, batchId: string): Promise<BlockRecord[]> {
    const { rows } = await db.query<BlockRecord>(
      `WITH RECURSIVE sub AS (
         SELECT id FROM blocks WHERE id = $1 AND deleted_at IS NULL
         UNION ALL
         SELECT b.id FROM blocks b JOIN sub ON b.parent_id = sub.id WHERE b.deleted_at IS NULL
       )
       UPDATE blocks
          SET deleted_at = now(), deleted_by = $2, deletion_batch_id = $3,
              version = CASE WHEN id = $1 THEN version + 1 ELSE version END,
              updated_at = CASE WHEN id = $1 THEN clock_timestamp() ELSE updated_at END
        WHERE id IN (SELECT id FROM sub)
        RETURNING ${RECORD_COLUMNS}`,
      [blockId, userId, batchId],
    );
    return rows;
  },

  /** Clears the deletion of every block of one batch. Keys were kept, so blocks return to their slot. */
  async restoreBatch(db: Queryable, batchId: string, rootId: string): Promise<BlockRecord[]> {
    const { rows } = await db.query<BlockRecord>(
      `UPDATE blocks
          SET deleted_at = NULL, deleted_by = NULL, deletion_batch_id = NULL,
              version = CASE WHEN id = $2 THEN version + 1 ELSE version END,
              updated_at = CASE WHEN id = $2 THEN clock_timestamp() ELSE updated_at END
        WHERE deletion_batch_id = $1
        RETURNING ${RECORD_COLUMNS}`,
      [batchId, rootId],
    );
    return rows;
  },

  /** Deleted blocks still inside the restore window, newest deletion first. */
  async listDeleted(db: Queryable, pageId: string): Promise<BlockRecord[]> {
    const { rows } = await db.query<BlockRecord>(
      `SELECT ${RECORD_COLUMNS} FROM blocks
        WHERE page_id = $1 AND deleted_at IS NOT NULL AND deleted_at >= now() - ${RESTORE_WINDOW}
        ORDER BY deleted_at DESC, id`,
      [pageId],
    );
    return rows;
  },

  /** Permanently removes blocks deleted more than 7 days ago. History and children go by cascade. */
  async purgeExpired(db: Queryable): Promise<number> {
    const { rowCount } = await db.query(`DELETE FROM blocks WHERE deleted_at < now() - ${RESTORE_WINDOW}`);
    return rowCount ?? 0;
  },

  /** `clock_timestamp()` so a page touched by a transaction that waited on a lock never goes back in time. */
  async touchPages(db: Queryable, pageIds: string[]): Promise<void> {
    await db.query(
      'UPDATE pages SET updated_at = GREATEST(updated_at, clock_timestamp()) WHERE id = ANY($1::uuid[])',
      [pageIds],
    );
  },

  async uploadExists(db: Queryable, uploadId: string): Promise<boolean> {
    const { rows } = await db.query('SELECT 1 FROM uploads WHERE id = $1', [uploadId]);
    return rows.length > 0;
  },

  /** History rows are only ever inserted; no code path updates or deletes them (Req 18.8). */
  async recordHistory(db: Queryable, entry: HistoryEntry): Promise<void> {
    await db.query(
      `INSERT INTO block_history
         (block_id, page_id, editor_id, editor_username, kind, data_before, data_after, version_after, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp())`,
      [
        entry.blockId,
        entry.pageId,
        entry.editorId,
        entry.editorUsername,
        entry.kind,
        entry.dataBefore === null ? null : JSON.stringify(entry.dataBefore),
        entry.dataAfter === null ? null : JSON.stringify(entry.dataAfter),
        entry.versionAfter,
      ],
    );
  },

  async listHistory(db: Queryable, blockId: string, limit: number, offset: number): Promise<HistoryRow[]> {
    const { rows } = await db.query<HistoryRow>(
      `SELECT id::text AS id, block_id AS "blockId", page_id AS "pageId", editor_id AS "editorId",
              editor_username AS "editorUsername", kind, data_before AS "dataBefore",
              data_after AS "dataAfter", version_after AS "versionAfter", created_at AS "createdAt"
         FROM block_history
        WHERE block_id = $1
        ORDER BY created_at DESC, id DESC
        LIMIT $2 OFFSET $3`,
      [blockId, limit, offset],
    );
    return rows;
  },

  async countHistory(db: Queryable, blockId: string): Promise<number> {
    const { rows } = await db.query<{ count: string }>('SELECT count(*) FROM block_history WHERE block_id = $1', [
      blockId,
    ]);
    return Number(rows[0]!.count);
  },
};

export type BlocksRepo = typeof blocksRepo;
