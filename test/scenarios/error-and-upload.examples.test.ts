/**
 * Requirement 24 / task 15.5: the remaining example tests.
 *
 *  - 20.3  a forced internal error gives a generic 500 and is logged, not returned
 *  - 20.6  a JSON body over 1 MB gives 413, on a block endpoint
 *  - 12.9  the uploader is recorded, for an editor as well as the owner
 *
 * Seed content and password hashing (27.1 to 27.3, 27.5, 27.7) are covered in
 * test/seed/seed.test.ts.
 */
import { Writable } from 'node:stream';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { bearer } from '../helpers/app';
import { blockApi, makeActor, newPage, share, uploadPng } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();

describe('internal errors', () => {
  it('answers a generic 500 for an unexpected failure and logs the details on the server only', async () => {
    const lines: string[] = [];
    const logger = pino(
      { level: 'error' },
      new Writable({
        write(chunk, _encoding, done) {
          lines.push(String(chunk));
          done();
        },
      }),
    );
    // A pool whose queries fail with a message that must never reach a client.
    const broken = { query: async () => { throw new Error('connection to db-internal-host:5432 refused'); } };
    const app = createApp({ pool: broken as never, env: ctx.env, logger });

    const res = await request(app).get('/api/pages').set(bearer((await makeActor(ctx)).token));
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ status: 500, code: 'INTERNAL_ERROR' });
    expect(JSON.stringify(res.body)).not.toContain('db-internal-host');
    expect(res.body.stack).toBeUndefined();

    const logged = lines.join('');
    expect(logged).toContain('db-internal-host');
    expect(logged).toContain(res.headers['x-request-id']);
  });
});

describe('request size limit', () => {
  it('answers 413 for a block body over 1 MB and stores nothing', async () => {
    const owner = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    const res = await request(ctx.app)
      .post(`/api/pages/${pageId}/blocks`)
      .set(bearer(owner.token))
      .send({ type: 'text', data: { text: 'x'.repeat(1_100_000) } });
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' });
    const { rows } = await ctx.pool.query('SELECT count(*)::int AS n FROM blocks WHERE page_id = $1', [pageId]);
    expect(rows[0].n).toBe(0);
  });

  it('still accepts the largest text block, which is far below the limit', async () => {
    const owner = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    const res = await blockApi(ctx, owner.token).text(pageId, 'x'.repeat(10_000));
    expect(res.status).toBe(201);
  });
});

describe('upload bookkeeping', () => {
  it('records who uploaded each image', async () => {
    const owner = await makeActor(ctx);
    const editor = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    await share(ctx, pageId, editor.user.id, 'editor');

    const byOwner = await uploadPng(ctx, owner.token, pageId);
    const byEditor = await uploadPng(ctx, editor.token, pageId);
    const { rows } = await ctx.pool.query<{ id: string; uploader_id: string; page_id: string }>(
      'SELECT id, uploader_id, page_id FROM uploads WHERE id = ANY($1::uuid[])',
      [[byOwner, byEditor]],
    );
    const uploaderOf = Object.fromEntries(rows.map((row) => [row.id, row.uploader_id]));
    expect(uploaderOf[byOwner]).toBe(owner.user.id);
    expect(uploaderOf[byEditor]).toBe(editor.user.id);
    expect(rows.every((row) => row.page_id === pageId)).toBe(true);
  });
});
