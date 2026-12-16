import type { Pool } from 'pg';
import { NotFound } from '../../lib/errors';
import { offsetOf, paginate, PageParams, Paginated } from '../../lib/pagination';
import { thaiSegment } from '../../lib/thai';
import type { BlockType } from '../blocks/blocks.repo';
import { pagesRepo } from '../pages/pages.repo';
import { authorize, resolveRole } from '../pages/permissions';
import type { UserRow } from '../users/users.repo';

export const MAX_QUERY_LENGTH = 200;

/** Markers around matched terms. They are not HTML, so no markup is produced from user text (Req 20.8). */
export const HIGHLIGHT_START = '[[';
export const HIGHLIGHT_STOP = ']]';

export interface SearchResult {
  blockId: string;
  type: BlockType;
  snippet: string;
  pageId: string;
  pageTitle: string;
}

export interface SearchParams extends PageParams {
  q: string;
  pageId?: string;
}

/**
 * The permission predicate is part of the SQL (Req 19.12): a row the requester
 * may not read is never selected. Soft-deleting a block marks its whole
 * subtree, so `deleted_at IS NULL` also excludes descendants (Req 19.3).
 */
const VISIBLE_LIVE_BLOCKS = `
  FROM blocks b
  JOIN pages p ON p.id = b.page_id
 CROSS JOIN plainto_tsquery('simple', $1) AS q
 WHERE b.deleted_at IS NULL
   AND b.search_tsv @@ q
   AND ($2::uuid IS NULL OR b.page_id = $2::uuid)
   AND ($3::boolean
        OR p.owner_id = $4
        OR EXISTS (SELECT 1 FROM page_shares s WHERE s.page_id = p.id AND s.user_id = $4))`;

export class SearchService {
  constructor(private readonly pool: Pool) {}

  async search(user: UserRow, params: SearchParams): Promise<Paginated<SearchResult>> {
    if (params.pageId) {
      const page = await pagesRepo.findWithShare(this.pool, user.id, params.pageId);
      if (!page) throw new NotFound('Page not found');
      authorize(resolveRole(user, page, page.shareRole), 'read');
    }

    // Documents were segmented when written, so the query is segmented the same way.
    const segmented = thaiSegment(params.q);
    if (segmented === '') return paginate([], 0, params);

    const isAdmin = user.role === 'super_admin';
    const filter = [segmented, params.pageId ?? null, isAdmin, user.id];
    const [rows, count] = await Promise.all([
      this.pool.query<{ blockId: string; type: BlockType; snippet: string; pageId: string; pageTitle: string }>(
        `SELECT b.id AS "blockId", b.type, b.page_id AS "pageId", p.title AS "pageTitle",
                ts_headline('simple', b.search_text, q,
                  'StartSel="${HIGHLIGHT_START}", StopSel="${HIGHLIGHT_STOP}", MaxFragments=1, MaxWords=20, MinWords=5') AS snippet
         ${VISIBLE_LIVE_BLOCKS}
         ORDER BY ts_rank(b.search_tsv, q) DESC, b.id
         LIMIT $5 OFFSET $6`,
        [...filter, params.limit, offsetOf(params)],
      ),
      this.pool.query<{ count: string }>(`SELECT count(*) ${VISIBLE_LIVE_BLOCKS}`, filter),
    ]);
    return paginate(rows.rows, Number(count.rows[0]!.count), params);
  }
}
