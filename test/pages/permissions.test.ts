import express from 'express';
import fc from 'fast-check';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { Forbidden, NotFound } from '../../src/lib/errors';
import { createAuthenticate } from '../../src/middleware/authenticate';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { createPagePermission } from '../../src/middleware/pagePermission';
import { AuthService } from '../../src/modules/auth/auth.service';
import {
  authorize,
  can,
  Capability,
  EffectiveRole,
  resolveRole,
} from '../../src/modules/pages/permissions';
import { bearer, createPageRow, createUser, insertBlockRow, tokenFor } from '../helpers/app';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();

const MATRIX: Record<EffectiveRole, Capability[]> = {
  admin: ['read', 'edit', 'share', 'publish', 'delete'],
  owner: ['read', 'edit', 'share', 'publish', 'delete'],
  editor: ['read', 'edit'],
  viewer: ['read'],
  none: [],
};
const ALL_CAPABILITIES: Capability[] = ['read', 'edit', 'share', 'publish', 'delete'];

describe('authorize', () => {
  it('follows the capability table for every role and capability', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<EffectiveRole>('admin', 'owner', 'editor', 'viewer', 'none'),
        fc.constantFrom(...ALL_CAPABILITIES),
        (role, capability) => {
          const allowed = MATRIX[role].includes(capability);
          expect(can(role, capability)).toBe(allowed);
          if (allowed) {
            expect(() => authorize(role, capability)).not.toThrow();
          } else if (role === 'none') {
            expect(() => authorize(role, capability)).toThrow(NotFound);
          } else {
            expect(() => authorize(role, capability)).toThrow(Forbidden);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('ranks admin above owner above share role', () => {
    const page = { ownerId: 'owner' };
    expect(resolveRole({ id: 'owner', role: 'super_admin' }, page, null)).toBe('admin');
    expect(resolveRole({ id: 'owner', role: 'general_user' }, page, 'viewer')).toBe('owner');
    expect(resolveRole({ id: 'x', role: 'general_user' }, page, 'editor')).toBe('editor');
    expect(resolveRole({ id: 'x', role: 'general_user' }, page, null)).toBe('none');
  });
});

describe('pagePermission resolved through a block', () => {
  function blockApp() {
    const auth = new AuthService(ctx.pool, ctx.env);
    const authenticate = createAuthenticate(auth);
    const pagePermission = createPagePermission(ctx.pool);
    const app = express();
    app.get('/blocks/:blockId', authenticate, pagePermission('read', 'block'), (req, res) => {
      res.json({ pageId: req.access!.page.id, role: req.access!.role });
    });
    app.patch('/blocks/:blockId', authenticate, pagePermission('edit', 'block'), (_req, res) => {
      res.json({ ok: true });
    });
    app.use(createErrorHandler(pino({ level: 'silent' })));
    return app;
  }

  it('applies the permissions of the page that contains the block', async () => {
    const owner = await createUser(ctx.pool);
    const viewer = await createUser(ctx.pool);
    const stranger = await createUser(ctx.pool);
    const pageId = await createPageRow(ctx.pool, owner.id);
    await ctx.pool.query(`INSERT INTO page_shares VALUES ($1, $2, 'viewer')`, [pageId, viewer.id]);
    const blockId = await insertBlockRow(ctx.pool, { pageId, key: 'a', deleted: true });
    const app = blockApp();
    const as = (user: typeof owner) => bearer(tokenFor(ctx.env, user));

    const read = await request(app).get(`/blocks/${blockId}`).set(as(viewer));
    expect(read.body).toEqual({ pageId, role: 'viewer' });
    expect((await request(app).patch(`/blocks/${blockId}`).set(as(viewer))).status).toBe(403);
    expect((await request(app).patch(`/blocks/${blockId}`).set(as(owner))).status).toBe(200);
    expect((await request(app).get(`/blocks/${blockId}`).set(as(stranger))).status).toBe(404);
    expect((await request(app).get('/blocks/00000000-0000-4000-8000-000000000000').set(as(owner))).status).toBe(404);
  });
});
