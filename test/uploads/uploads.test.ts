import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { uploadsRepo } from '../../src/modules/uploads/uploads.repo';
import { UploadService } from '../../src/modules/uploads/uploads.service';
import { bearer } from '../helpers/app';
import {
  blockApi,
  GIF_HEADER,
  JPEG_HEADER,
  makeActor,
  newPage,
  PNG_1X1,
  share,
  uploadPng,
  WEBP_HEADER,
} from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const UPLOAD_DIR = path.join(os.tmpdir(), `bp-uploads-${randomBytes(4).toString('hex')}`);
const ctx = useTestContext({ UPLOAD_DIR });
const MAX = 5 * 1024 * 1024;

const CONTENT = {
  png: { bytes: PNG_1X1, mime: 'image/png' },
  jpeg: { bytes: JPEG_HEADER, mime: 'image/jpeg' },
  webp: { bytes: WEBP_HEADER, mime: 'image/webp' },
  gif: { bytes: GIF_HEADER, mime: 'image/gif' },
  text: { bytes: Buffer.from('hello, this is not an image'), mime: 'text/plain' },
  html: { bytes: Buffer.from('<html><script>alert(1)</script></html>'), mime: 'text/html' },
} as const;
type ContentKind = keyof typeof CONTENT;

const EXTENSIONS: Record<string, string[]> = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/webp': ['webp'],
};

function post(token: string, pageId: string, buffer: Buffer, filename: string, contentType: string) {
  return request(ctx.app)
    .post(`/api/pages/${pageId}/uploads`)
    .set(bearer(token))
    .attach('file', buffer, { filename, contentType });
}

describe('image upload validation', () => {
  // Feature: block-pages-backend, Property 26: Upload validation by content
  it('accepts only JPEG, PNG and WebP whose declared type and extension agree with the content', async () => {
    const owner = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<ContentKind>('png', 'jpeg', 'webp', 'gif', 'text', 'html'),
        fc.constantFrom('image/png', 'image/jpeg', 'image/webp', 'image/gif', 'text/plain', 'application/octet-stream'),
        fc.constantFrom('png', 'PNG', 'jpg', 'jpeg', 'webp', 'gif', 'txt', 'html', ''),
        fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/),
        fc.oneof({ weight: 12, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
        async (kind, declared, extension, base, oversize) => {
          const content = CONTENT[kind];
          const bytes = oversize ? Buffer.concat([content.bytes, Buffer.alloc(MAX + 1 - content.bytes.length)]) : content.bytes;
          const filename = extension ? `${base}.${extension}` : base;
          const res = await post(owner.token, pageId, bytes, filename, declared);

          const accepted =
            !oversize &&
            content.mime in EXTENSIONS &&
            declared === content.mime &&
            EXTENSIONS[content.mime]!.includes(extension.toLowerCase());

          if (oversize) {
            expect(res.status).toBe(413);
            expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
          } else if (!accepted) {
            expect(res.status).toBe(415);
            expect(res.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
          } else {
            expect(res.status).toBe(201);
            expect(res.body).toMatchObject({ contentType: content.mime, sizeBytes: bytes.length });
            expect(res.body.url).toBe(`/api/uploads/${res.body.id}`);

            const { rows } = await ctx.pool.query(
              'SELECT stored_name, uploader_id, content_type, size_bytes FROM uploads WHERE id = $1',
              [res.body.id],
            );
            const row = rows[0]!;
            expect(row.stored_name).not.toBe(filename);
            expect(row.stored_name).toMatch(new RegExp(`^${res.body.id}\\.(png|jpg|webp)$`));
            expect(row.uploader_id).toBe(owner.user.id);
            expect(readFileSync(path.join(UPLOAD_DIR, row.stored_name)).equals(bytes)).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('accepts a file of exactly 5,242,880 bytes and rejects one byte more', async () => {
    const owner = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    const exact = Buffer.concat([PNG_1X1, Buffer.alloc(MAX - PNG_1X1.length)]);
    const ok = await post(owner.token, pageId, exact, 'big.png', 'image/png');
    expect(ok.status).toBe(201);
    expect(ok.body.sizeBytes).toBe(MAX);
    const tooBig = await post(owner.token, pageId, Buffer.concat([exact, Buffer.from([0])]), 'big.png', 'image/png');
    expect(tooBig.status).toBe(413);
  });

  it('requires a file, edit permission and a token', async () => {
    const owner = await makeActor(ctx);
    const viewer = await makeActor(ctx);
    const stranger = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    await share(ctx, pageId, viewer.user.id, 'viewer');

    const missing = await request(ctx.app).post(`/api/pages/${pageId}/uploads`).set(bearer(owner.token)).field('x', 'y');
    expect(missing.status).toBe(400);
    expect(missing.body.details).toContainEqual({ field: 'file', rule: expect.any(String) });

    expect((await post(viewer.token, pageId, PNG_1X1, 'a.png', 'image/png')).status).toBe(403);
    expect((await post(stranger.token, pageId, PNG_1X1, 'a.png', 'image/png')).status).toBe(404);
    const anonymous = await request(ctx.app)
      .post(`/api/pages/${pageId}/uploads`)
      .attach('file', PNG_1X1, { filename: 'a.png', contentType: 'image/png' });
    expect(anonymous.status).toBe(401);
  });

  it('removes the stored file when the database insert fails', async () => {
    const owner = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    const before = new Set(listUploadDir());
    const service = new UploadService(ctx.pool, UPLOAD_DIR, {
      ...uploadsRepo,
      async insert() {
        throw new Error('injected insert failure');
      },
    });
    const access = { user: owner.user, page: { id: pageId } as never, role: 'owner' as const };
    await expect(
      service.store(access, { buffer: PNG_1X1, mimetype: 'image/png', originalname: 'a.png', size: PNG_1X1.length }),
    ).rejects.toThrow('injected insert failure');
    expect(new Set(listUploadDir())).toEqual(before);
  });
});

function listUploadDir(): string[] {
  return existsSync(UPLOAD_DIR) ? readdirSync(UPLOAD_DIR) : [];
}

describe('serving images', () => {
  // Feature: block-pages-backend, Property 27: Anonymous image access follows publication
  it('serves an image anonymously only when a live block on a published page references it', async () => {
    const owner = await makeActor(ctx);
    const viewer = await makeActor(ctx);
    const stranger = await makeActor(ctx);

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ published: fc.boolean(), deleted: fc.boolean(), sharedWithViewer: fc.boolean() }), {
          maxLength: 3,
        }),
        async (pages) => {
          const scratch = await newPage(ctx, owner.user.id, 'scratch');
          const imageId = await uploadPng(ctx, owner.token, scratch);
          const api = blockApi(ctx, owner.token);

          for (const spec of pages) {
            const pageId = await newPage(ctx, owner.user.id);
            const block = await api.create(pageId, { type: 'image', data: { imageId, alt: 'a', caption: 'c' } });
            expect(block.status).toBe(201);
            if (spec.deleted) expect((await api.remove(block.body.id)).status).toBe(200);
            if (spec.published) await ctx.pool.query('UPDATE pages SET is_published = true WHERE id = $1', [pageId]);
            if (spec.sharedWithViewer) await share(ctx, pageId, viewer.user.id, 'viewer');
          }

          const publiclyVisible = pages.some((p) => p.published && !p.deleted);
          const viewerVisible = publiclyVisible || pages.some((p) => p.sharedWithViewer && !p.deleted);

          const anonymous = await request(ctx.app).get(`/api/uploads/${imageId}`);
          expect(anonymous.status).toBe(publiclyVisible ? 200 : 404);
          if (publiclyVisible) {
            expect(anonymous.headers['content-type']).toBe('image/png');
            expect(anonymous.headers['x-content-type-options']).toBe('nosniff');
            expect(Buffer.from(anonymous.body).equals(PNG_1X1)).toBe(true);
          }

          const asViewer = await request(ctx.app).get(`/api/uploads/${imageId}`).set(bearer(viewer.token));
          expect(asViewer.status).toBe(viewerVisible ? 200 : 404);
          const asStranger = await request(ctx.app).get(`/api/uploads/${imageId}`).set(bearer(stranger.token));
          expect(asStranger.status).toBe(publiclyVisible ? 200 : 404);
          // The uploader always sees their own upload.
          expect((await request(ctx.app).get(`/api/uploads/${imageId}`).set(bearer(owner.token))).status).toBe(200);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('answers 404 for unknown uploads, 400 for malformed ids and 401 for a bad token', async () => {
    expect((await request(ctx.app).get('/api/uploads/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await request(ctx.app).get('/api/uploads/not-a-uuid')).status).toBe(400);
    const res = await request(ctx.app)
      .get('/api/uploads/00000000-0000-4000-8000-000000000000')
      .set('Authorization', 'Bearer nonsense');
    expect(res.status).toBe(401);
  });

  it('lets a super admin see any upload', async () => {
    const owner = await makeActor(ctx);
    const admin = await makeActor(ctx, { role: 'super_admin' });
    const pageId = await newPage(ctx, owner.user.id);
    const imageId = await uploadPng(ctx, owner.token, pageId);
    const res = await request(ctx.app).get(`/api/uploads/${imageId}`).set(bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
  });
});
