import { Queryable } from '../../db/pool';
import type { PageRole } from './permissions';

export interface PageRow {
  id: string;
  ownerId: string;
  title: string;
  isPublished: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface PageWithShare extends PageRow {
  shareRole: 'editor' | 'viewer' | null;
}

export interface PageListRow extends PageRow {
  role: PageRole;
}

export interface ShareRow {
  userId: string;
  username: string;
  email: string;
  role: 'editor' | 'viewer';
  createdAt: Date;
}

const COLUMNS = `p.id, p.owner_id AS "ownerId", p.title, p.is_published AS "isPublished",
  p.created_at AS "createdAt", p.updated_at AS "updatedAt"`;

export const pagesRepo = {
  async insert(db: Queryable, ownerId: string, title: string): Promise<PageRow> {
    const { rows } = await db.query<PageRow>(
      `INSERT INTO pages (owner_id, title) VALUES ($1, $2)
       RETURNING id, owner_id AS "ownerId", title, is_published AS "isPublished",
                 created_at AS "createdAt", updated_at AS "updatedAt"`,
      [ownerId, title],
    );
    return rows[0]!;
  },

  /** Loads a page with the requester's share role in one query. */
  async findWithShare(db: Queryable, userId: string, pageId: string): Promise<PageWithShare | null> {
    const { rows } = await db.query<PageWithShare>(
      `SELECT ${COLUMNS}, s.role AS "shareRole"
         FROM pages p
         LEFT JOIN page_shares s ON s.page_id = p.id AND s.user_id = $1
        WHERE p.id = $2`,
      [userId, pageId],
    );
    return rows[0] ?? null;
  },

  async findPublished(db: Queryable, pageId: string): Promise<PageRow | null> {
    const { rows } = await db.query<PageRow>(
      `SELECT ${COLUMNS} FROM pages p WHERE p.id = $1 AND p.is_published`,
      [pageId],
    );
    return rows[0] ?? null;
  },

  /** Resolves a block to its page, soft-deleted blocks included. */
  async findPageIdOfBlock(db: Queryable, blockId: string): Promise<string | null> {
    const { rows } = await db.query<{ pageId: string }>(
      `SELECT page_id AS "pageId" FROM blocks WHERE id = $1`,
      [blockId],
    );
    return rows[0]?.pageId ?? null;
  },

  /** Visibility and role are computed in SQL so hidden pages are never loaded. */
  async listAccessible(
    db: Queryable,
    user: { id: string; isAdmin: boolean },
    limit: number,
    offset: number,
  ): Promise<PageListRow[]> {
    const { rows } = await db.query<PageListRow>(
      `SELECT ${COLUMNS},
              CASE WHEN $2::boolean THEN 'admin'
                   WHEN p.owner_id = $1 THEN 'owner'
                   ELSE s.role::text END AS role
         FROM pages p
         LEFT JOIN page_shares s ON s.page_id = p.id AND s.user_id = $1
        WHERE $2::boolean OR p.owner_id = $1 OR s.user_id IS NOT NULL
        ORDER BY p.updated_at DESC, p.id DESC
        LIMIT $3 OFFSET $4`,
      [user.id, user.isAdmin, limit, offset],
    );
    return rows;
  },

  async countAccessible(db: Queryable, user: { id: string; isAdmin: boolean }): Promise<number> {
    const { rows } = await db.query<{ count: string }>(
      `SELECT count(*) FROM pages p
         LEFT JOIN page_shares s ON s.page_id = p.id AND s.user_id = $1
        WHERE $2::boolean OR p.owner_id = $1 OR s.user_id IS NOT NULL`,
      [user.id, user.isAdmin],
    );
    return Number(rows[0]!.count);
  },

  async updateTitle(db: Queryable, pageId: string, title: string): Promise<PageRow> {
    const { rows } = await db.query<PageRow>(
      `UPDATE pages p SET title = $2, updated_at = now() WHERE p.id = $1
       RETURNING ${COLUMNS}`,
      [pageId, title],
    );
    return rows[0]!;
  },

  async setPublished(db: Queryable, pageId: string, published: boolean): Promise<PageRow> {
    const { rows } = await db.query<PageRow>(
      `UPDATE pages p SET is_published = $2, updated_at = now() WHERE p.id = $1
       RETURNING ${COLUMNS}`,
      [pageId, published],
    );
    return rows[0]!;
  },

  /** Blocks, history and shares go with the page through ON DELETE CASCADE. */
  async delete(db: Queryable, pageId: string): Promise<void> {
    await db.query('DELETE FROM pages WHERE id = $1', [pageId]);
  },

  async listShares(db: Queryable, pageId: string): Promise<ShareRow[]> {
    const { rows } = await db.query<ShareRow>(
      `SELECT s.user_id AS "userId", u.username, u.email, s.role, s.created_at AS "createdAt"
         FROM page_shares s JOIN users u ON u.id = s.user_id
        WHERE s.page_id = $1
        ORDER BY s.created_at ASC, s.user_id ASC`,
      [pageId],
    );
    return rows;
  },

  async upsertShare(
    db: Queryable,
    pageId: string,
    userId: string,
    role: 'editor' | 'viewer',
  ): Promise<void> {
    await db.query(
      `INSERT INTO page_shares (page_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (page_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [pageId, userId, role],
    );
  },

  async deleteShare(db: Queryable, pageId: string, userId: string): Promise<boolean> {
    const { rowCount } = await db.query(
      'DELETE FROM page_shares WHERE page_id = $1 AND user_id = $2',
      [pageId, userId],
    );
    return (rowCount ?? 0) > 0;
  },
};

export type PagesRepo = typeof pagesRepo;
