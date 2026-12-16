import { Queryable } from '../../db/pool';

export type ImageContentType = 'image/jpeg' | 'image/png' | 'image/webp';

export interface UploadRow {
  id: string;
  pageId: string | null;
  uploaderId: string | null;
  storedName: string;
  contentType: ImageContentType;
  sizeBytes: number;
  createdAt: Date;
}

const COLUMNS = `u.id, u.page_id AS "pageId", u.uploader_id AS "uploaderId", u.stored_name AS "storedName",
  u.content_type AS "contentType", u.size_bytes AS "sizeBytes", u.created_at AS "createdAt"`;

export const uploadsRepo = {
  async insert(db: Queryable, upload: Omit<UploadRow, 'createdAt'>): Promise<UploadRow> {
    const { rows } = await db.query<UploadRow>(
      `INSERT INTO uploads AS u (id, page_id, uploader_id, stored_name, content_type, size_bytes)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${COLUMNS}`,
      [upload.id, upload.pageId, upload.uploaderId, upload.storedName, upload.contentType, upload.sizeBytes],
    );
    return rows[0]!;
  },

  /**
   * Returns the upload only when the requester may see it (Req 12.7, 12.8):
   * anyone when a live image block on a published page references it; a
   * signed-in user also when they are a super admin, the uploader, or can read
   * a page with a live image block referencing it. Everything else is hidden.
   */
  async findVisible(
    db: Queryable,
    uploadId: string,
    requester: { id: string; isAdmin: boolean } | null,
  ): Promise<UploadRow | null> {
    const { rows } = await db.query<UploadRow>(
      `SELECT ${COLUMNS}
         FROM uploads u
        WHERE u.id = $1
          AND ( $3::boolean
                OR ($2::uuid IS NOT NULL AND u.uploader_id = $2::uuid)
                OR EXISTS (
                     SELECT 1
                       FROM blocks b JOIN pages p ON p.id = b.page_id
                      WHERE b.type = 'image'
                        AND b.data->>'imageId' = u.id::text
                        AND b.deleted_at IS NULL
                        AND ( p.is_published
                              OR ($2::uuid IS NOT NULL
                                  AND ( p.owner_id = $2::uuid
                                        OR EXISTS (SELECT 1 FROM page_shares s
                                                    WHERE s.page_id = p.id AND s.user_id = $2::uuid))))))`,
      [uploadId, requester?.id ?? null, requester?.isAdmin ?? false],
    );
    return rows[0] ?? null;
  },
};

export type UploadsRepo = typeof uploadsRepo;
