import fc from 'fast-check';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { bearer } from '../helpers/app';
import { Actor, blockApi, makeActor, MISSING_ID, newPage, share, uploadPng } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();
const NUM_RUNS = 100;

function search(token: string | null, query: Record<string, string | number>) {
  const call = request(ctx.app).get('/api/search').query(query);
  return token ? call.set(bearer(token)) : call;
}

type FieldType = 'heading' | 'text' | 'post-title' | 'post-body' | 'post-tag' | 'image-alt' | 'image-caption' | 'checklist' | 'toggle';

/** Where in the block the searchable term is placed. Every indexed field of Req 19.4 appears once. */
const FIELD_TYPES: FieldType[] = [
  'heading', 'text', 'post-title', 'post-body', 'post-tag', 'image-alt', 'image-caption', 'checklist', 'toggle',
];

async function createWithTerm(
  ctxActor: { token: string },
  pageId: string,
  field: FieldType,
  term: string,
  imageId: string,
  placement?: { type: 'inside'; referenceBlockId: string },
) {
  const api = blockApi(ctx, ctxActor.token);
  const bodies: Record<FieldType, { type: string; data: unknown }> = {
    heading: { type: 'heading', data: { level: 1, text: `Intro ${term}` } },
    text: { type: 'text', data: { text: `some ${term} text` } },
    'post-title': { type: 'post', data: { title: term, body: 'body', tags: [] } },
    'post-body': { type: 'post', data: { title: 't', body: `body ${term}`, tags: [] } },
    'post-tag': { type: 'post', data: { title: 't', body: 'b', tags: [term] } },
    'image-alt': { type: 'image', data: { imageId, alt: term, caption: '' } },
    'image-caption': { type: 'image', data: { imageId, alt: '', caption: `cap ${term}` } },
    checklist: { type: 'checklist', data: { items: [{ text: `item ${term}`, done: false }] } },
    toggle: { type: 'toggle', data: { title: term, collapsed: false } },
  };
  const res = await api.create(pageId, { ...bodies[field], ...(placement ? { placement } : {}) });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

let termCounter = 0;
const nextTerm = (prefix: string) => `${prefix}${(termCounter += 1)}z${Math.random().toString(36).slice(2, 8)}`;

describe('search visibility', () => {
  // Feature: block-pages-backend, Property 43: Search finds exactly the visible live blocks
  it('returns a block only when it is live, not under a deleted ancestor, and the requester can read its page', async () => {
    const stateArb = fc.constantFrom<'live' | 'deleted' | 'underDeletedToggle'>('live', 'deleted', 'underDeletedToggle');
    const specArb = fc.record({
      field: fc.constantFrom(...FIELD_TYPES),
      page: fc.constantFrom<'A' | 'B' | 'C'>('A', 'B', 'C'),
      state: stateArb,
    });

    const userA = await makeActor(ctx);
    const userB = await makeActor(ctx);
    const stranger = await makeActor(ctx);
    const admin = await makeActor(ctx, { role: 'super_admin' });
    const pages = {
      A: await newPage(ctx, userA.user.id, 'Page A'),
      B: await newPage(ctx, userB.user.id, 'Page B'),
      C: await newPage(ctx, userB.user.id, 'Page C shared'),
    };
    await share(ctx, pages.C, userA.user.id, 'viewer');
    const owners: Record<'A' | 'B' | 'C', Actor> = { A: userA, B: userB, C: userB };
    const readable: Record<string, Set<string>> = {
      a: new Set(['A', 'C']),
      b: new Set(['B', 'C']),
      stranger: new Set(),
      admin: new Set(['A', 'B', 'C']),
    };
    const requesters: Record<string, Actor> = { a: userA, b: userB, stranger, admin };
    const imageIds = {
      A: await uploadPng(ctx, userA.token, pages.A),
      B: await uploadPng(ctx, userB.token, pages.B),
      C: await uploadPng(ctx, userB.token, pages.C),
    };

    await fc.assert(
      fc.asyncProperty(fc.array(specArb, { minLength: 1, maxLength: 5 }), async (specs) => {
        const shared = nextTerm('shared');
        const created: { id: string; term: string; page: 'A' | 'B' | 'C'; visible: boolean; field: FieldType }[] = [];

        for (const spec of specs) {
          const owner = owners[spec.page];
          const term = nextTerm('term');
          const text = `${shared} ${term}`;
          const pageId = pages[spec.page];
          const imageId = imageIds[spec.page];
          let id: string;
          if (spec.state === 'underDeletedToggle') {
            const toggle = (await blockApi(ctx, owner.token).toggle(pageId, 'container')).body.id as string;
            id = await createWithTerm(owner, pageId, spec.field, text, imageId, { type: 'inside', referenceBlockId: toggle });
            expect((await blockApi(ctx, owner.token).remove(toggle)).status).toBe(200);
          } else {
            id = await createWithTerm(owner, pageId, spec.field, text, imageId);
            if (spec.state === 'deleted') expect((await blockApi(ctx, owner.token).remove(id)).status).toBe(200);
          }
          created.push({ id, term, page: spec.page, visible: spec.state === 'live', field: spec.field });
        }

        for (const [name, actor] of Object.entries(requesters)) {
          const res = await search(actor.token, { q: shared, limit: 100 });
          expect(res.status).toBe(200);
          const found = new Set((res.body.items as { blockId: string }[]).map((item) => item.blockId));
          const expected = created.filter((c) => c.visible && readable[name]!.has(c.page)).map((c) => c.id);
          expect([...found].sort()).toEqual(expected.sort());
          expect(res.body.total).toBe(expected.length);

          for (const item of res.body.items) {
            const source = created.find((c) => c.id === item.blockId)!;
            expect(item).toEqual({
              blockId: source.id,
              type: expect.any(String),
              snippet: expect.stringContaining('[['),
              pageId: pages[source.page],
              pageTitle: expect.any(String),
            });
            expect(item.snippet).toContain(']]');
          }
        }

        // A single block is found by its own term, for every reader of its page.
        const first = created[0]!;
        for (const [name, actor] of Object.entries(requesters)) {
          const res = await search(actor.token, { q: first.term });
          const shouldFind = first.visible && readable[name]!.has(first.page);
          expect(res.body.items.some((item: { blockId: string }) => item.blockId === first.id)).toBe(shouldFind);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('restricts results to the pageId filter and answers 404 when the page is not readable', async () => {
    const owner = await makeActor(ctx);
    const other = await makeActor(ctx);
    const stranger = await makeActor(ctx);
    const pageOne = await newPage(ctx, owner.user.id);
    const pageTwo = await newPage(ctx, owner.user.id);
    const api = blockApi(ctx, owner.token);
    const one = (await api.text(pageOne, 'filtertarget alpha')).body.id;
    const two = (await api.text(pageTwo, 'filtertarget beta')).body.id;
    await share(ctx, pageOne, other.user.id, 'viewer');

    const all = await search(owner.token, { q: 'filtertarget' });
    expect(all.body.items.map((i: { blockId: string }) => i.blockId).sort()).toEqual([one, two].sort());

    const filtered = await search(owner.token, { q: 'filtertarget', pageId: pageOne });
    expect(filtered.body.items.map((i: { blockId: string }) => i.blockId)).toEqual([one]);

    expect((await search(other.token, { q: 'filtertarget', pageId: pageOne })).status).toBe(200);
    expect((await search(other.token, { q: 'filtertarget', pageId: pageTwo })).status).toBe(404);
    expect((await search(stranger.token, { q: 'filtertarget', pageId: pageOne })).status).toBe(404);
    expect((await search(owner.token, { q: 'filtertarget', pageId: MISSING_ID })).status).toBe(404);
    expect((await search(owner.token, { q: 'filtertarget', pageId: 'not-a-uuid' })).status).toBe(400);
  });

  it('requires authentication', async () => {
    expect((await search(null, { q: 'anything' })).status).toBe(401);
  });

  it('reflects create, update, move and restore on the next search', async () => {
    const owner = await makeActor(ctx);
    const pageOne = await newPage(ctx, owner.user.id);
    const pageTwo = await newPage(ctx, owner.user.id);
    const api = blockApi(ctx, owner.token);
    const ids = async (q: string, pageId?: string) =>
      ((await search(owner.token, { q, ...(pageId ? { pageId } : {}) })).body.items as { blockId: string; pageId: string }[]).map(
        (item) => `${item.blockId}@${item.pageId}`,
      );

    const created = (await api.text(pageOne, 'freshterm')).body;
    expect(await ids('freshterm')).toEqual([`${created.id}@${pageOne}`]);

    const updated = (await api.update(created.id, { data: { text: 'renamedterm' }, version: 1 })).body;
    expect(await ids('freshterm')).toEqual([]);
    expect(await ids('renamedterm')).toEqual([`${created.id}@${pageOne}`]);

    const moved = (await api.move(created.id, { version: updated.version, targetPageId: pageTwo, placement: { type: 'top' } })).body;
    expect(await ids('renamedterm')).toEqual([`${created.id}@${pageTwo}`]);
    expect(await ids('renamedterm', pageOne)).toEqual([]);

    expect((await api.remove(created.id)).status).toBe(200);
    expect(await ids('renamedterm')).toEqual([]);
    expect((await api.restore(created.id)).status).toBe(200);
    expect(await ids('renamedterm')).toEqual([`${created.id}@${pageTwo}`]);
    expect(moved.version).toBe(3);
  });

  it('paginates results with total and totalPages', async () => {
    const owner = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    const api = blockApi(ctx, owner.token);
    const created: string[] = [];
    for (let i = 0; i < 5; i += 1) created.push((await api.text(pageId, `pagingterm ${i}`)).body.id);

    const seen: string[] = [];
    for (const page of [1, 2, 3]) {
      const res = await search(owner.token, { q: 'pagingterm', limit: 2, page });
      expect(res.body).toMatchObject({ total: 5, page, limit: 2, totalPages: 3 });
      seen.push(...res.body.items.map((i: { blockId: string }) => i.blockId));
    }
    expect([...seen].sort()).toEqual([...created].sort());
    expect(new Set(seen).size).toBe(5);
    expect((await search(owner.token, { q: 'pagingterm', limit: 101 })).status).toBe(400);
  });

  it('returns an empty result for a query that contains no searchable word', async () => {
    const owner = await makeActor(ctx);
    const res = await search(owner.token, { q: '!!! ???' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ items: [], total: 0 });
  });

  it('wraps matches in non-HTML markers and never emits markup from stored text', async () => {
    const owner = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    await blockApi(ctx, owner.token).text(pageId, '<script>alert(1)</script> markerword');
    const res = await search(owner.token, { q: 'markerword' });
    expect(res.body.items[0].snippet).toContain('[[markerword]]');
    expect(res.body.items[0].snippet).not.toContain('<b>');
  });
});

describe('search query bounds', () => {
  // Feature: block-pages-backend, Property 44: Search query bounds
  it('answers 400 for an empty or whitespace-only query and for one longer than 200 characters', async () => {
    const owner = await makeActor(ctx);
    const blank = fc.array(fc.constantFrom(' ', '\t', '\n', '\u00a0'), { maxLength: 30 }).map((chars) => chars.join(''));
    const tooLong = fc
      .array(fc.constantFrom('a', 'b', 'z', '9', 'ก', 'ข', ' ', '-'), { minLength: 199, maxLength: 260 })
      .map((chars) => `x${chars.join('')}x`);

    await fc.assert(
      fc.asyncProperty(fc.oneof(blank, tooLong), async (q) => {
        const res = await search(owner.token, { q });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('VALIDATION_ERROR');
        expect(res.body.details[0].field).toBe('q');
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('answers 400 when q is missing and accepts a query of exactly 200 characters', async () => {
    const owner = await makeActor(ctx);
    expect((await request(ctx.app).get('/api/search').set(bearer(owner.token))).status).toBe(400);
    expect((await search(owner.token, { q: 'a'.repeat(200) })).status).toBe(200);
    expect((await search(owner.token, { q: 'a'.repeat(201) })).status).toBe(400);
    expect((await search(owner.token, { q: 'ก'.repeat(200) })).status).toBe(200);
    expect((await search(owner.token, { q: 'ก'.repeat(201) })).status).toBe(400);
  });
});

describe('revoking a share', () => {
  // Feature: block-pages-backend, Property 17: Revoking a share removes access
  it('removes the page from reads, lists and search results of the former collaborator', async () => {
    const owner = await makeActor(ctx);
    const collaborator = await makeActor(ctx);

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<'editor' | 'viewer'>('editor', 'viewer'),
        fc.integer({ min: 1, max: 3 }),
        async (role, blockCount) => {
          const pageId = await newPage(ctx, owner.user.id);
          const word = nextTerm('revoke');
          const blockIds: string[] = [];
          for (let i = 0; i < blockCount; i += 1) {
            blockIds.push((await blockApi(ctx, owner.token).text(pageId, `${word} ${i}`)).body.id);
          }
          const granted = await request(ctx.app)
            .put(`/api/pages/${pageId}/shares/${collaborator.user.id}`)
            .set(bearer(owner.token))
            .send({ role });
          expect(granted.status).toBe(200);

          const asCollaborator = request(ctx.app);
          const listIds = async () => {
            const res = await asCollaborator.get('/api/pages?limit=100').set(bearer(collaborator.token));
            return (res.body.items as { id: string }[]).map((item) => item.id);
          };
          expect((await asCollaborator.get(`/api/pages/${pageId}`).set(bearer(collaborator.token))).status).toBe(200);
          expect(await listIds()).toContain(pageId);
          const before = await search(collaborator.token, { q: word });
          expect(before.body.items.map((i: { blockId: string }) => i.blockId).sort()).toEqual([...blockIds].sort());

          const revoked = await request(ctx.app)
            .delete(`/api/pages/${pageId}/shares/${collaborator.user.id}`)
            .set(bearer(owner.token));
          expect(revoked.status).toBe(204);

          expect((await asCollaborator.get(`/api/pages/${pageId}`).set(bearer(collaborator.token))).status).toBe(404);
          expect(await listIds()).not.toContain(pageId);
          const after = await search(collaborator.token, { q: word });
          expect(after.status).toBe(200);
          expect(after.body.items).toEqual([]);
          expect((await search(collaborator.token, { q: word, pageId })).status).toBe(404);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
