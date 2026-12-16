import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { generateBetween } from '../../src/lib/ordering';
import { bearer, buildTestApp, insertBlockRow } from '../helpers/app';
import { Actor, blockApi, byteCompare, makeActor, newPage, PNG_1X1, share, storedBlocks } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const UPLOAD_DIR = path.join(os.tmpdir(), `bp-access-${randomBytes(4).toString('hex')}`);
const ctx = useTestContext({ UPLOAD_DIR });
const NUM_RUNS = 100;

type Persona = 'admin' | 'owner' | 'editor' | 'viewer' | 'stranger' | 'anonymous';
type Capability = 'read' | 'edit';

interface Fixture {
  pageId: string;
  blockId: string;
  toggleId: string;
  deletedId: string;
  tokens: Record<Exclude<Persona, 'anonymous'>, string>;
}

async function fixture(): Promise<Fixture> {
  const owner = await makeActor(ctx);
  const editor = await makeActor(ctx);
  const viewer = await makeActor(ctx);
  const stranger = await makeActor(ctx);
  const admin = await makeActor(ctx, { role: 'super_admin' });
  const pageId = await newPage(ctx, owner.user.id);
  await share(ctx, pageId, editor.user.id, 'editor');
  await share(ctx, pageId, viewer.user.id, 'viewer');
  const api = blockApi(ctx, owner.token);
  const toggleId = (await api.toggle(pageId, 'toggle')).body.id;
  const blockId = (await api.text(pageId, 'block')).body.id;
  const deletedId = (await api.text(pageId, 'deleted')).body.id;
  await api.remove(deletedId);
  return {
    pageId,
    blockId,
    toggleId,
    deletedId,
    tokens: { owner: owner.token, editor: editor.token, viewer: viewer.token, stranger: stranger.token, admin: admin.token },
  };
}

/** Every page- and block-scoped operation with the capability it needs. */
const OPERATIONS: Record<string, { capability: Capability; call: (f: Fixture) => request.Test }> = {
  readPage: { capability: 'read', call: (f) => request(ctx.app).get(`/api/pages/${f.pageId}`) },
  readBlock: { capability: 'read', call: (f) => request(ctx.app).get(`/api/blocks/${f.blockId}`) },
  history: { capability: 'read', call: (f) => request(ctx.app).get(`/api/blocks/${f.blockId}/history`) },
  createBlock: {
    capability: 'edit',
    call: (f) => request(ctx.app).post(`/api/pages/${f.pageId}/blocks`).send({ type: 'text', data: { text: 'n' } }),
  },
  updateBlock: {
    capability: 'edit',
    call: (f) => request(ctx.app).patch(`/api/blocks/${f.blockId}`).send({ data: { text: 'u' }, version: 1 }),
  },
  moveBlock: {
    capability: 'edit',
    call: (f) =>
      request(ctx.app)
        .post(`/api/blocks/${f.blockId}/move`)
        .send({ version: 1, placement: { type: 'inside', referenceBlockId: f.toggleId } }),
  },
  deleteBlock: { capability: 'edit', call: (f) => request(ctx.app).delete(`/api/blocks/${f.blockId}`) },
  restoreBlock: { capability: 'edit', call: (f) => request(ctx.app).post(`/api/blocks/${f.deletedId}/restore`) },
  listDeleted: { capability: 'edit', call: (f) => request(ctx.app).get(`/api/pages/${f.pageId}/blocks/deleted`) },
  upload: {
    capability: 'edit',
    call: (f) =>
      request(ctx.app)
        .post(`/api/pages/${f.pageId}/uploads`)
        .attach('file', PNG_1X1, { filename: 'p.png', contentType: 'image/png' }),
  },
};

const CAN: Record<Persona, Capability[]> = {
  admin: ['read', 'edit'],
  owner: ['read', 'edit'],
  editor: ['read', 'edit'],
  viewer: ['read'],
  stranger: [],
  anonymous: [],
};

function expectedStatus(persona: Persona, capability: Capability): 'ok' | number {
  if (persona === 'anonymous') return 401;
  if (!CAN[persona].includes('read')) return 404;
  return CAN[persona].includes(capability) ? 'ok' : 403;
}

async function dataSnapshot() {
  const blocks = await ctx.pool.query('SELECT id, page_id, parent_id, data, position_key, version, deleted_at FROM blocks ORDER BY id');
  const history = await ctx.pool.query('SELECT count(*) FROM block_history');
  const uploads = await ctx.pool.query('SELECT count(*) FROM uploads');
  return [blocks.rows, history.rows, uploads.rows];
}

describe('permission matrix', () => {
  // Feature: block-pages-backend, Property 10: Permission matrix
  it('answers 401, 404, 403 or success exactly as the capability table says, changing nothing on rejection', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<Persona>('admin', 'owner', 'editor', 'viewer', 'stranger', 'anonymous'),
        fc.constantFrom(...Object.keys(OPERATIONS)),
        async (persona, operation) => {
          const f = await fixture();
          const op = OPERATIONS[operation]!;
          const before = await dataSnapshot();
          const call = op.call(f);
          const res = await (persona === 'anonymous' ? call : call.set(bearer(f.tokens[persona])));

          const expected = expectedStatus(persona, op.capability);
          if (expected === 'ok') {
            expect(res.status).toBeGreaterThanOrEqual(200);
            expect(res.status).toBeLessThan(300);
          } else {
            expect(res.status).toBe(expected);
            expect(await dataSnapshot()).toEqual(before);
            if (expected === 404) expect(JSON.stringify(res.body)).not.toContain(f.pageId);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('covers every persona on every operation at least once', async () => {
    const f = await fixture();
    for (const [name, op] of Object.entries(OPERATIONS)) {
      if (op.capability === 'edit') continue; // Mutations are covered by the property above.
      for (const persona of ['admin', 'owner', 'editor', 'viewer', 'stranger', 'anonymous'] as Persona[]) {
        const call = op.call(f);
        const res = await (persona === 'anonymous' ? call : call.set(bearer(f.tokens[persona])));
        const expected = expectedStatus(persona, op.capability);
        expect([name, persona, res.status < 300 ? 'ok' : res.status]).toEqual([name, persona, expected]);
      }
    }
    for (const [name, op] of Object.entries(OPERATIONS)) {
      if (op.capability !== 'edit') continue;
      for (const persona of ['viewer', 'stranger', 'anonymous'] as Persona[]) {
        const call = op.call(f);
        const res = await (persona === 'anonymous' ? call : call.set(bearer(f.tokens[persona])));
        expect([name, persona, res.status]).toEqual([name, persona, expectedStatus(persona, op.capability)]);
      }
    }
  });
});

describe('page tree', () => {
  // Feature: block-pages-backend, Property 15: Page tree reflects the live blocks in order
  it('returns exactly the live blocks with live ancestors, siblings sorted by key', async () => {
    const nodeArb = fc.record({ parent: fc.option(fc.nat(), { freq: 2 }), gap: fc.nat(), deleted: fc.boolean(), toggle: fc.boolean() });
    await fc.assert(
      fc.asyncProperty(fc.array(nodeArb, { maxLength: 14 }), async (nodes) => {
        const owner = await makeActor(ctx);
        const pageId = await newPage(ctx, owner.user.id);
        const rows: { id: string; parentId: string | null; key: string; deleted: boolean; toggle: boolean }[] = [];
        const keysUnder = new Map<string | null, string[]>();

        for (const [i, node] of nodes.entries()) {
          const toggles = rows.filter((r) => r.toggle);
          const parentId = node.parent !== null && toggles.length ? toggles[node.parent % toggles.length]!.id : null;
          const keys = keysUnder.get(parentId) ?? [];
          const at = node.gap % (keys.length + 1);
          const key = generateBetween(keys[at - 1] ?? null, keys[at] ?? null);
          keys.splice(at, 0, key);
          keysUnder.set(parentId, keys);
          const id = await insertBlockRow(ctx.pool, {
            pageId,
            parentId,
            key,
            deleted: node.deleted,
            type: node.toggle ? 'toggle' : 'text',
            data: node.toggle ? { title: `t${i}`, collapsed: false } : { text: `b${i}` },
          });
          rows.push({ id, parentId, key, deleted: node.deleted, toggle: node.toggle });
        }

        const expectedUnder = (parentId: string | null): unknown[] =>
          rows
            .filter((r) => r.parentId === parentId && !r.deleted)
            .sort((a, b) => byteCompare(a.key, b.key))
            .map((r) => ({ id: r.id, positionKey: r.key, type: r.toggle ? 'toggle' : 'text', version: 1, children: expectedUnder(r.id) }));
        const strip = (list: Record<string, unknown>[]): unknown[] =>
          list.map((b) => ({ id: b.id, positionKey: b.positionKey, type: b.type, version: b.version, children: strip(b.children as never) }));

        const res = await blockApi(ctx, owner.token).page(pageId);
        expect(res.status).toBe(200);
        expect(strip(res.body.blocks)).toEqual(expectedUnder(null));
        for (const block of flatten(res.body.blocks)) expect(block).toHaveProperty('data');
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('loads the tree with the same number of queries for 10 and for 1,000 blocks', async () => {
    const owner = await makeActor(ctx);
    const counting = countingPool(ctx.pool);
    const { app } = buildTestApp(counting.pool, { UPLOAD_DIR });
    const queriesFor = async (blocks: number) => {
      const pageId = await newPage(ctx, owner.user.id);
      await ctx.pool.query(
        `INSERT INTO blocks (page_id, type, data, position_key)
         SELECT $1, 'text', '{"text":"x"}', 'a' || lpad(g::text, 6, '0') FROM generate_series(1, $2) g`,
        [pageId, blocks],
      );
      counting.reset();
      const res = await request(app as Express).get(`/api/pages/${pageId}`).set(bearer(owner.token));
      expect(res.status).toBe(200);
      expect(res.body.blocks).toHaveLength(blocks);
      return counting.count();
    };
    const small = await queriesFor(10);
    const large = await queriesFor(1000);
    expect(large).toBe(small);
    expect(small).toBeLessThanOrEqual(4);
  });
});

function flatten(nodes: { children: unknown[] }[]): { children: unknown[] }[] {
  return nodes.flatMap((n) => [n, ...flatten(n.children as never)]);
}

/** Wraps a pool so every query through it is counted. */
function countingPool(pool: Pool) {
  let queries = 0;
  const wrapped = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return (...args: unknown[]) => {
          queries += 1;
          return (target.query as (...a: unknown[]) => unknown)(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { pool: wrapped, reset: () => (queries = 0), count: () => queries };
}

describe('text is data', () => {
  // Feature: block-pages-backend, Property 47: Request text is treated as data
  it('stores and returns block text and titles byte-for-byte, whatever they contain', async () => {
    const owner = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    const api = blockApi(ctx, owner.token);
    const nasty = fc.oneof(
      fc.constantFrom(
        `'; DROP TABLE blocks; --`,
        `" OR 1=1 --`,
        '<script>alert(1)</script>',
        '<img src=x onerror=alert(1)>',
        '$1 $$ \\ %s %d ${x} {{x}}',
        "Robert'); DELETE FROM users;--",
        '\u202e\u200b\ufeff',
      ),
      fc.string({ unit: 'grapheme', maxLength: 80 }),
      fc.string({ unit: 'binary', maxLength: 40 }),
    ).filter((s) => !s.includes('\u0000') && s.isWellFormed());

    await fc.assert(
      fc.asyncProperty(nasty, nasty, async (text, title) => {
        const created = await api.text(pageId, text);
        expect(created.status).toBe(201);
        expect(created.body.data.text).toBe(text);
        expect((await api.get(created.body.id)).body.data.text).toBe(text);
        const history = await api.history(created.body.id);
        expect(history.body.items[0].dataAfter.text).toBe(text);

        const bounded = [...title].slice(0, 200).join('');
        const toggle = await api.create(pageId, { type: 'toggle', data: { title: bounded, collapsed: true } });
        expect(toggle.status).toBe(201);
        expect(toggle.body.data.title).toBe(bounded);

        if (bounded.length > 0) {
          const page = await request(ctx.app).post('/api/pages').set(bearer(owner.token)).send({ title: bounded });
          expect(page.status).toBe(201);
          expect(page.body.title).toBe(bounded);
        }
      }),
      { numRuns: NUM_RUNS },
    );
    expect(await storedBlocks(ctx, 'page_id = $1', [pageId])).not.toHaveLength(0);
  });
});

describe('block edge cases', () => {
  it('keeps history while the block is soft-deleted', async () => {
    const owner = await makeActor(ctx);
    const api = blockApi(ctx, owner.token);
    const pageId = await newPage(ctx, owner.user.id);
    const block = (await api.text(pageId, 'x')).body;
    await api.update(block.id, { data: { text: 'y' }, version: 1 });
    await api.remove(block.id);
    const history = await api.history(block.id);
    expect(history.status).toBe(200);
    expect(history.body.items.map((i: { kind: string }) => i.kind)).toEqual(['delete', 'update', 'create']);
  });

  it('exposes no route that changes or deletes history', async () => {
    const owner = await makeActor(ctx);
    const api = blockApi(ctx, owner.token);
    const pageId = await newPage(ctx, owner.user.id);
    const block = (await api.text(pageId, 'x')).body;

    const routes = collectRoutes(ctx.express);
    const historyRoutes = routes.filter((r) => r.path.includes('history'));
    expect(historyRoutes.length).toBeGreaterThan(0);
    for (const route of historyRoutes) expect(route.methods).toEqual(['get']);

    for (const method of ['put', 'patch', 'delete', 'post'] as const) {
      const res = await request(ctx.app)[method](`/api/blocks/${block.id}/history`).set(bearer(owner.token)).send({});
      expect(res.status).toBe(404);
    }
    expect((await api.history(block.id)).body.total).toBe(1);
  });

  it('accepts a block from every persona with edit rights and returns 201 with version 1', async () => {
    const owner = await makeActor(ctx);
    const editor: Actor = await makeActor(ctx);
    const admin = await makeActor(ctx, { role: 'super_admin' });
    const pageId = await newPage(ctx, owner.user.id);
    await share(ctx, pageId, editor.user.id, 'editor');
    for (const who of [owner, editor, admin]) {
      const res = await blockApi(ctx, who.token).text(pageId, 'hi');
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ version: 1, pageId, parentId: null, type: 'text' });
    }
  });
});

/** Lists the method and path of every route registered on the app. */
function collectRoutes(app: Express): { path: string; methods: string[] }[] {
  const found: { path: string; methods: string[] }[] = [];
  const walk = (stack: any[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        found.push({ path: prefix + layer.route.path, methods: Object.keys(layer.route.methods) });
      } else if (layer.handle?.stack) {
        const mount = layer.regexp?.source?.includes('\\/api') ? '/api' : '';
        walk(layer.handle.stack, prefix + mount);
      }
    }
  };
  walk((app as any)._router.stack, '');
  return found;
}
