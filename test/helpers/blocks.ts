import request from 'supertest';
import type { TestContext } from './context';
import { bearer, createPageRow, createUser, CreateUserOptions, tokenFor } from './app';

export const MISSING_ID = '00000000-0000-4000-8000-000000000000';

export interface Actor {
  user: Awaited<ReturnType<typeof createUser>>;
  token: string;
}

export async function makeActor(ctx: TestContext, options: CreateUserOptions = {}): Promise<Actor> {
  const user = await createUser(ctx.pool, options);
  return { user, token: tokenFor(ctx.env, user) };
}

export type PlacementBody =
  | { type: 'top' }
  | { type: 'after'; referenceBlockId: string }
  | { type: 'inside'; referenceBlockId: string };

export const sampleData = {
  heading: { level: 2, text: 'Heading' },
  text: { text: 'Some text' },
  post: { title: 'Post', body: 'Body', tags: ['a'] },
  checklist: { items: [{ text: 'one', done: false }] },
  toggle: { title: 'Toggle', collapsed: false },
} as const;

/** Thin HTTP client for the block endpoints, bound to one requester. */
export function blockApi(ctx: TestContext, token: string) {
  const auth = bearer(token);
  return {
    create: (pageId: string, body: { type: string; data?: unknown; placement?: PlacementBody }) =>
      request(ctx.app).post(`/api/pages/${pageId}/blocks`).set(auth).send(body),
    text: (pageId: string, text: string, placement?: PlacementBody) =>
      request(ctx.app)
        .post(`/api/pages/${pageId}/blocks`)
        .set(auth)
        .send({ type: 'text', data: { text }, ...(placement ? { placement } : {}) }),
    toggle: (pageId: string, title: string, placement?: PlacementBody) =>
      request(ctx.app)
        .post(`/api/pages/${pageId}/blocks`)
        .set(auth)
        .send({ type: 'toggle', data: { title, collapsed: false }, ...(placement ? { placement } : {}) }),
    get: (blockId: string) => request(ctx.app).get(`/api/blocks/${blockId}`).set(auth),
    update: (blockId: string, body: Record<string, unknown>) =>
      request(ctx.app).patch(`/api/blocks/${blockId}`).set(auth).send(body),
    move: (blockId: string, body: Record<string, unknown>) =>
      request(ctx.app).post(`/api/blocks/${blockId}/move`).set(auth).send(body),
    remove: (blockId: string) => request(ctx.app).delete(`/api/blocks/${blockId}`).set(auth),
    restore: (blockId: string) => request(ctx.app).post(`/api/blocks/${blockId}/restore`).set(auth),
    deleted: (pageId: string) => request(ctx.app).get(`/api/pages/${pageId}/blocks/deleted`).set(auth),
    history: (blockId: string, query = '') => request(ctx.app).get(`/api/blocks/${blockId}/history${query}`).set(auth),
    page: (pageId: string) => request(ctx.app).get(`/api/pages/${pageId}`).set(auth),
  };
}

export type BlockApi = ReturnType<typeof blockApi>;

export interface TreeNode {
  id: string;
  type: string;
  parentId: string | null;
  pageId: string;
  positionKey: string;
  version: number;
  data: unknown;
  children: TreeNode[];
}

/** Depth-first ids in render order. */
export function flattenTree(nodes: TreeNode[]): string[] {
  return nodes.flatMap((node) => [node.id, ...flattenTree(node.children)]);
}

/** Tree shape without volatile fields, for before/after comparisons. */
export function treeShape(nodes: TreeNode[]): unknown[] {
  return nodes.map((node) => ({
    id: node.id,
    type: node.type,
    parentId: node.parentId,
    positionKey: node.positionKey,
    data: node.data,
    children: treeShape(node.children),
  }));
}

export async function newPage(ctx: TestContext, ownerId: string, title = 'Page'): Promise<string> {
  return createPageRow(ctx.pool, ownerId, title);
}

export async function share(ctx: TestContext, pageId: string, userId: string, role: 'editor' | 'viewer') {
  await ctx.pool.query('INSERT INTO page_shares (page_id, user_id, role) VALUES ($1, $2, $3)', [pageId, userId, role]);
}

export interface StoredBlock {
  id: string;
  pageId: string;
  parentId: string | null;
  type: string;
  positionKey: string;
  version: number;
  deleted: boolean;
  deletionBatchId: string | null;
}

export async function storedBlocks(ctx: TestContext, where = 'TRUE', values: unknown[] = []): Promise<StoredBlock[]> {
  const { rows } = await ctx.pool.query<StoredBlock>(
    `SELECT id, page_id AS "pageId", parent_id AS "parentId", type, position_key AS "positionKey", version,
            deleted_at IS NOT NULL AS deleted, deletion_batch_id AS "deletionBatchId"
       FROM blocks WHERE ${where} ORDER BY id`,
    values,
  );
  return rows;
}

export async function countRows(ctx: TestContext, sql: string, values: unknown[] = []): Promise<number> {
  return Number((await ctx.pool.query<{ count: string }>(sql, values)).rows[0]!.count);
}

/** Byte-wise comparison, the order `COLLATE "C"` uses. */
export function byteCompare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

// --- image fixtures ----------------------------------------------------------

export const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

export const JPEG_HEADER = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('JFIF\0', 'latin1'),
  Buffer.from([0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  Buffer.alloc(32),
  Buffer.from([0xff, 0xd9]),
]);

export const WEBP_HEADER = Buffer.concat([
  Buffer.from('RIFF', 'latin1'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WEBPVP8 ', 'latin1'),
  Buffer.from([0x18, 0x00, 0x00, 0x00]),
  Buffer.alloc(24),
]);

export const GIF_HEADER = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(32)]);

/** Uploads a PNG through the API and returns its id. */
export async function uploadPng(ctx: TestContext, token: string, pageId: string): Promise<string> {
  const res = await request(ctx.app)
    .post(`/api/pages/${pageId}/uploads`)
    .set(bearer(token))
    .attach('file', PNG_1X1, { filename: 'pixel.png', contentType: 'image/png' });
  if (res.status !== 201) throw new Error(`upload failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id;
}
