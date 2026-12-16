import express from 'express';
import fc from 'fast-check';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { bearer, createUser, tokenFor } from '../helpers/app';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();

function expectUniformError(res: request.Response, status: number): void {
  expect(res.status).toBe(status);
  expect(res.headers['content-type']).toMatch(/application\/json/);
  expect(res.body.status).toBe(status);
  expect(typeof res.body.code).toBe('string');
  expect(typeof res.body.message).toBe('string');
}

describe('uniform error shape', () => {
  // Feature: block-pages-backend, Property 46: Error responses have a uniform shape
  it('renders every failing request as { status, code, message }', async () => {
    const user = await createUser(ctx.pool);
    const token = tokenFor(ctx.env, user);
    const nonUuid = fc
      .stringMatching(/^[A-Za-z0-9_-]{1,40}$/)
      .filter((s) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s));

    await fc.assert(
      fc.asyncProperty(nonUuid, async (id) => {
        // malformed identifier -> 400
        expectUniformError(await request(ctx.app).get(`/api/pages/${encodeURIComponent(id)}`).set(bearer(token)), 400);
        // unknown valid identifier -> 404
        expectUniformError(
          await request(ctx.app).get('/api/pages/00000000-0000-4000-8000-000000000000').set(bearer(token)),
          404,
        );
        // missing token -> 401
        expectUniformError(await request(ctx.app).get('/api/pages'), 401);
        // invalid token -> 401
        expectUniformError(await request(ctx.app).get('/api/pages').set(bearer(id)), 401);
      }),
      { numRuns: 100 },
    );
  });

  it('includes field-level details for validation errors', async () => {
    const user = await createUser(ctx.pool);
    const res = await request(ctx.app).post('/api/pages').set(bearer(tokenFor(ctx.env, user))).send({ title: '' });
    expectUniformError(res, 400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(res.body.details).toEqual([{ field: 'title', rule: expect.any(String) }]);
  });

  it('maps malformed JSON to 400', async () => {
    const res = await request(ctx.app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email": ');
    expectUniformError(res, 400);
  });

  it('maps a body over 1 MB to 413', async () => {
    const res = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: 'a@b.co', password: 'x'.repeat(1_100_000) });
    expectUniformError(res, 413);
  });

  it('maps an unknown route to 404', async () => {
    expectUniformError(await request(ctx.app).get('/api/nothing-here'), 404);
  });

  it('hides internal error details behind a generic 500', async () => {
    const app = express();
    app.get('/boom', () => {
      throw new Error('secret database password leaked');
    });
    app.use(createErrorHandler(pino({ level: 'silent' })));

    const res = await request(app).get('/boom');
    expectUniformError(res, 500);
    expect(res.body.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });
});

describe('health endpoint', () => {
  it('reports ok when the database answers', async () => {
    const res = await request(ctx.app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});
