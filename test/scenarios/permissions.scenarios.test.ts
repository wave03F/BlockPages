/**
 * Requirement 24.4: permission enforcement scenarios.
 *
 * Six requesters (owner, editor, viewer, super admin, a user without access,
 * and an anonymous caller) against each endpoint group. Every row of a table
 * states the expected status per requester, so a reviewer can read the rules
 * straight off the tables:
 *
 *   401  no valid token
 *   404  the requester cannot read the page (its existence is not disclosed)
 *   403  the requester can read the page but may not do this
 */
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { bearer } from '../helpers/app';
import { Actor, blockApi, makeActor, MISSING_ID, newPage, PNG_1X1, share, uploadPng } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();

type Persona = 'owner' | 'editor' | 'viewer' | 'admin' | 'stranger' | 'anonymous';
const PERSONAS: Persona[] = ['owner', 'editor', 'viewer', 'admin', 'stranger', 'anonymous'];

interface World {
  pageId: string;
  blockId: string;
  deletedBlockId: string;
  toggleId: string;
  imageId: string;
  spareUserId: string;
  actors: Record<Exclude<Persona, 'anonymous'>, Actor>;
}

/** A fresh page with one live block, one deleted block, one toggle and one image. */
async function world(): Promise<World> {
  const [owner, editor, viewer, admin, stranger, spare] = await Promise.all([
    makeActor(ctx),
    makeActor(ctx),
    makeActor(ctx),
    makeActor(ctx, { role: 'super_admin' }),
    makeActor(ctx),
    makeActor(ctx),
  ]);
  const pageId = await newPage(ctx, owner.user.id, 'Scenario page');
  await share(ctx, pageId, editor.user.id, 'editor');
  await share(ctx, pageId, viewer.user.id, 'viewer');
  const api = blockApi(ctx, owner.token);
  const blockId = (await api.text(pageId, 'live block')).body.id;
  const toggleId = (await api.toggle(pageId, 'toggle')).body.id;
  const deletedBlockId = (await api.text(pageId, 'deleted block')).body.id;
  await api.remove(deletedBlockId);
  // Readers may fetch an image once a live block of a page they can read uses it.
  const imageId = await uploadPng(ctx, owner.token, pageId);
  const image = await api.create(pageId, { type: 'image', data: { imageId, alt: 'a', caption: 'c' } });
  expect(image.status).toBe(201);
  return { pageId, blockId, deletedBlockId, toggleId, imageId, spareUserId: spare.user.id, actors: { owner, editor, viewer, admin, stranger } };
}

type Expectation = Record<Persona, number>;
interface Row {
  name: string;
  call: (w: World) => request.Test;
  expected: Expectation;
}

const READ: Expectation = { owner: 200, editor: 200, viewer: 200, admin: 200, stranger: 404, anonymous: 401 };
const EDIT = (ok: number): Expectation => ({ owner: ok, editor: ok, viewer: 403, admin: ok, stranger: 404, anonymous: 401 });
const OWNER_ONLY = (ok: number): Expectation => ({ owner: ok, editor: 403, viewer: 403, admin: ok, stranger: 404, anonymous: 401 });
const ADMIN_ONLY: Expectation = { owner: 403, editor: 403, viewer: 403, admin: 200, stranger: 403, anonymous: 401 };

const api = () => request(ctx.app);

const PAGE_ROWS: Row[] = [
  { name: 'GET /pages/:id (read the page with its tree)', call: (w) => api().get(`/api/pages/${w.pageId}`), expected: READ },
  { name: 'PATCH /pages/:id (rename)', call: (w) => api().patch(`/api/pages/${w.pageId}`).send({ title: 'Renamed' }), expected: EDIT(200) },
  { name: 'PUT /pages/:id/publish', call: (w) => api().put(`/api/pages/${w.pageId}/publish`).send({ published: true }), expected: OWNER_ONLY(200) },
  { name: 'GET /pages/:id/shares', call: (w) => api().get(`/api/pages/${w.pageId}/shares`), expected: OWNER_ONLY(200) },
  {
    name: 'PUT /pages/:id/shares/:userId (grant access)',
    call: (w) => api().put(`/api/pages/${w.pageId}/shares/${w.spareUserId}`).send({ role: 'viewer' }),
    expected: OWNER_ONLY(200),
  },
  {
    name: 'DELETE /pages/:id/shares/:userId (revoke access)',
    call: (w) => api().delete(`/api/pages/${w.pageId}/shares/${w.actors.viewer.user.id}`),
    expected: OWNER_ONLY(204),
  },
  { name: 'DELETE /pages/:id', call: (w) => api().delete(`/api/pages/${w.pageId}`), expected: OWNER_ONLY(204) },
];

const BLOCK_ROWS: Row[] = [
  {
    name: 'POST /pages/:id/blocks (create)',
    call: (w) => api().post(`/api/pages/${w.pageId}/blocks`).send({ type: 'text', data: { text: 'new' } }),
    expected: EDIT(201),
  },
  { name: 'GET /blocks/:id', call: (w) => api().get(`/api/blocks/${w.blockId}`), expected: READ },
  {
    name: 'PATCH /blocks/:id (update)',
    call: (w) => api().patch(`/api/blocks/${w.blockId}`).send({ data: { text: 'edited' }, version: 1 }),
    expected: EDIT(200),
  },
  {
    name: 'POST /blocks/:id/move',
    call: (w) => api().post(`/api/blocks/${w.blockId}/move`).send({ version: 1, placement: { type: 'inside', referenceBlockId: w.toggleId } }),
    expected: EDIT(200),
  },
  { name: 'DELETE /blocks/:id', call: (w) => api().delete(`/api/blocks/${w.blockId}`), expected: EDIT(200) },
  { name: 'POST /blocks/:id/restore', call: (w) => api().post(`/api/blocks/${w.deletedBlockId}/restore`), expected: EDIT(200) },
  { name: 'GET /pages/:id/blocks/deleted', call: (w) => api().get(`/api/pages/${w.pageId}/blocks/deleted`), expected: EDIT(200) },
  { name: 'GET /blocks/:id/history', call: (w) => api().get(`/api/blocks/${w.blockId}/history`), expected: READ },
];

const UPLOAD_ROWS: Row[] = [
  {
    name: 'POST /pages/:id/uploads',
    call: (w) => api().post(`/api/pages/${w.pageId}/uploads`).attach('file', PNG_1X1, { filename: 'p.png', contentType: 'image/png' }),
    expected: EDIT(201),
  },
  // The page is not published, so only people who can read it may fetch the image.
  // An anonymous caller is not asked to log in here: the image is simply not visible, so 404.
  {
    name: 'GET /uploads/:id (unpublished page)',
    call: (w) => api().get(`/api/uploads/${w.imageId}`),
    expected: { ...READ, anonymous: 404 },
  },
];

const SEARCH_ROWS: Row[] = [
  // Search never answers 404 for the whole endpoint: a user without access just gets no results.
  { name: 'GET /search', call: () => api().get('/api/search?q=live'), expected: { ...READ, stranger: 200 } },
  { name: 'GET /search?pageId=', call: (w) => api().get(`/api/search?q=live&pageId=${w.pageId}`), expected: READ },
];

const USER_ROWS: Row[] = [
  { name: 'GET /users', call: () => api().get('/api/users'), expected: ADMIN_ONLY },
  { name: 'PATCH /users/:id', call: (w) => api().patch(`/api/users/${w.spareUserId}`).send({ username: 'renamed' }), expected: ADMIN_ONLY },
  { name: 'POST /users/:id/activate', call: (w) => api().post(`/api/users/${w.spareUserId}/activate`), expected: ADMIN_ONLY },
  { name: 'DELETE /users/:id', call: (w) => api().delete(`/api/users/${w.spareUserId}`), expected: { ...ADMIN_ONLY, admin: 204 } },
];

function describeRows(group: string, rows: Row[]) {
  describe(group, () => {
    for (const row of rows) {
      it(`${row.name}`, async () => {
        const results: Record<string, number> = {};
        for (const persona of PERSONAS) {
          // A fresh world per requester, so one request cannot change what the next one sees.
          const w = await world();
          const call = row.call(w);
          const res = await (persona === 'anonymous' ? call : call.set(bearer(w.actors[persona].token)));
          results[persona] = res.status;
        }
        expect(results).toEqual(row.expected);
      });
    }
  });
}

describe('permission scenarios', () => {
  describeRows('pages and sharing', PAGE_ROWS);
  describeRows('blocks', BLOCK_ROWS);
  describeRows('uploads', UPLOAD_ROWS);
  describeRows('search', SEARCH_ROWS);
  describeRows('user administration', USER_ROWS);

  describe('publishing and the public endpoint', () => {
    it('shows an unpublished page to nobody anonymous and a published page to everybody', async () => {
      const w = await world();
      const anonymousRead = () => api().get(`/api/public/pages/${w.pageId}`);
      expect((await anonymousRead()).status).toBe(404);
      expect((await api().get(`/api/uploads/${w.imageId}`)).status).toBe(404);

      // Only owner-level requesters can publish.
      const asEditor = await api().put(`/api/pages/${w.pageId}/publish`).set(bearer(w.actors.editor.token)).send({ published: true });
      expect(asEditor.status).toBe(403);
      const published = await api().put(`/api/pages/${w.pageId}/publish`).set(bearer(w.actors.owner.token)).send({ published: true });
      expect(published.status).toBe(200);

      const publicPage = await anonymousRead();
      expect(publicPage.status).toBe(200);
      expect(JSON.stringify(publicPage.body)).not.toContain('@example.com');
      expect(publicPage.body).not.toHaveProperty('ownerId');
      expect((await api().get(`/api/uploads/${w.imageId}`)).status).toBe(200);

      await api().put(`/api/pages/${w.pageId}/publish`).set(bearer(w.actors.owner.token)).send({ published: false });
      expect((await anonymousRead()).status).toBe(404);
      expect((await api().get(`/api/uploads/${w.imageId}`)).status).toBe(404);
    });

    it('rejects every anonymous mutation with 401', async () => {
      const w = await world();
      await api().put(`/api/pages/${w.pageId}/publish`).set(bearer(w.actors.owner.token)).send({ published: true });
      const attempts = [
        api().post('/api/pages').send({ title: 'x' }),
        api().patch(`/api/pages/${w.pageId}`).send({ title: 'x' }),
        api().delete(`/api/pages/${w.pageId}`),
        api().post(`/api/pages/${w.pageId}/blocks`).send({ type: 'text', data: { text: 'x' } }),
        api().patch(`/api/blocks/${w.blockId}`).send({ data: { text: 'x' }, version: 1 }),
        api().delete(`/api/blocks/${w.blockId}`),
        api().post(`/api/public/pages/${w.pageId}`).send({}),
        api().put(`/api/public/pages/${w.pageId}`).send({}),
      ];
      const statuses = (await Promise.all(attempts)).map((res) => res.status);
      // POST and PUT on the public path do not exist for anyone, so they are 404 rather than 401.
      expect(statuses).toEqual([401, 401, 401, 401, 401, 401, 404, 404]);
    });
  });

  describe('listing', () => {
    it('lists exactly the pages each requester may see', async () => {
      const w = await world();
      const list = async (persona: Exclude<Persona, 'anonymous'>) => {
        const res = await api().get('/api/pages?limit=100').set(bearer(w.actors[persona].token));
        expect(res.status).toBe(200);
        return (res.body.items as { id: string; role: string }[]).filter((p) => p.id === w.pageId).map((p) => p.role);
      };
      expect(await list('owner')).toEqual(['owner']);
      expect(await list('editor')).toEqual(['editor']);
      expect(await list('viewer')).toEqual(['viewer']);
      expect(await list('admin')).toEqual(['admin']);
      expect(await list('stranger')).toEqual([]);
      expect((await api().get('/api/pages')).status).toBe(401);
    });

    it('answers 404 for a page that does not exist, the same as for one the requester cannot read', async () => {
      const w = await world();
      const missing = await api().get(`/api/pages/${MISSING_ID}`).set(bearer(w.actors.owner.token));
      const hidden = await api().get(`/api/pages/${w.pageId}`).set(bearer(w.actors.stranger.token));
      expect(missing.status).toBe(404);
      expect(hidden.status).toBe(404);
      expect({ ...hidden.body, message: '' }).toEqual({ ...missing.body, message: '' });
    });
  });
});
