import { createServer, Server } from 'node:http';
import fc from 'fast-check';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { Hub, PageEvent } from '../../src/modules/notifications/hub';
import { blockApi, makeActor, newPage } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();

interface Published {
  pageId: string;
  event: PageEvent;
  exceptUserId: string | undefined;
}

/** A hub that records what the services publish, with no streams involved. */
class RecordingHub implements Hub {
  published: Published[] = [];
  closed: string[] = [];
  subscribe = () => () => undefined;
  publish(pageId: string, event: PageEvent, exceptUserId?: string) {
    this.published.push({ pageId, event, exceptUserId });
  }
  closeUser(pageId: string, userId: string) {
    this.closed.push(`user:${pageId}:${userId}`);
  }
  closeAllForUser(userId: string) {
    this.closed.push(`all:${userId}`);
  }
  closePage(pageId: string) {
    this.closed.push(`page:${pageId}`);
  }
}

const hub = new RecordingHub();
let server: Server;

beforeAll(async () => {
  server = createServer(createApp({ pool: ctx.pool, env: ctx.env, hub }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

const client = (token: string) => ({
  ...blockApi({ ...ctx, app: server } as typeof ctx, token),
});

type Op = 'create' | 'update' | 'move' | 'delete' | 'restore' | 'stale';
const EVENT_KEYS = ['at', 'blockId', 'editor', 'kind', 'pageId', 'version'];

describe('notification payload', () => {
  // Feature: block-pages-backend, Property 48: Notification payload exposes metadata only
  it('carries only kind, page, block, version, editor and time, and skips the editor', async () => {
    const owner = await makeActor(ctx);
    const opArb = fc.constantFrom<Op>('create', 'update', 'move', 'delete', 'restore', 'stale');

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 10 }), fc.nat(), async (ops, pick) => {
        const pageId = await newPage(ctx, owner.user.id);
        const otherPage = await newPage(ctx, owner.user.id);
        const api = client(owner.token);
        const live: { id: string; version: number }[] = [];
        const dead: { id: string; version: number }[] = [];
        let counter = 0;

        for (const op of ops) {
          const before = hub.published.length;
          const secret = `SECRET-${(counter += 1)}-${pick}`;
          let expected: { kind: string; blockId: string; version: number; pageIds: string[] } | null = null;

          if (op === 'create' || (live.length === 0 && op !== 'restore' && dead.length === 0)) {
            const res = await api.text(pageId, secret);
            expect(res.status).toBe(201);
            live.push({ id: res.body.id, version: res.body.version });
            expected = { kind: 'create', blockId: res.body.id, version: 1, pageIds: [pageId] };
          } else if (op === 'update' && live.length > 0) {
            const block = live[pick % live.length]!;
            const res = await api.update(block.id, { data: { text: secret }, version: block.version });
            expect(res.status).toBe(200);
            block.version = res.body.version;
            expected = { kind: 'update', blockId: block.id, version: block.version, pageIds: [pageId] };
          } else if (op === 'move' && live.length > 0) {
            const block = live[pick % live.length]!;
            const away = pick % 2 === 0;
            const res = await api.move(block.id, {
              version: block.version,
              placement: { type: 'top' },
              ...(away ? { targetPageId: otherPage } : {}),
            });
            expect(res.status).toBe(200);
            block.version = res.body.version;
            // Keep the model simple: a block that left the page is no longer addressed here.
            if (away) live.splice(live.indexOf(block), 1);
            expected = { kind: 'move', blockId: block.id, version: block.version, pageIds: away ? [pageId, otherPage] : [pageId] };
          } else if (op === 'delete' && live.length > 0) {
            const block = live.splice(pick % live.length, 1)[0]!;
            const res = await api.remove(block.id);
            expect(res.status).toBe(200);
            block.version = res.body.version;
            dead.push(block);
            expected = { kind: 'delete', blockId: block.id, version: block.version, pageIds: [pageId] };
          } else if (op === 'restore' && dead.length > 0) {
            const block = dead.splice(pick % dead.length, 1)[0]!;
            const res = await api.restore(block.id);
            expect(res.status).toBe(200);
            block.version = res.body.version;
            live.push(block);
            expected = { kind: 'restore', blockId: block.id, version: block.version, pageIds: [pageId] };
          } else if (live.length > 0) {
            // Stale version: rejected, so nothing may be published.
            const block = live[pick % live.length]!;
            const res = await api.update(block.id, { data: { text: secret }, version: block.version + 7 });
            expect(res.status).toBe(409);
          } else continue;

          const events = hub.published.slice(before);
          if (!expected) {
            expect(events).toEqual([]);
            continue;
          }
          expect(events.map((e) => e.pageId)).toEqual(expected.pageIds);
          for (const { pageId: target, event, exceptUserId } of events) {
            expect(Object.keys(event).sort()).toEqual(EVENT_KEYS);
            expect(event).toEqual({
              kind: expected.kind,
              pageId: target,
              blockId: expected.blockId,
              version: expected.version,
              editor: owner.user.username,
              at: expect.any(String),
            });
            expect(new Date(event.at).toISOString()).toBe(event.at);
            expect(exceptUserId).toBe(owner.user.id);
            expect(JSON.stringify(event)).not.toContain('SECRET');
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  it('closes streams through the hub on share revoke, page delete and user delete', async () => {
    const owner = await makeActor(ctx);
    const guest = await makeActor(ctx);
    const admin = await makeActor(ctx, { role: 'super_admin' });
    const pageId = await newPage(ctx, owner.user.id);
    await ctx.pool.query(`INSERT INTO page_shares VALUES ($1, $2, 'viewer')`, [pageId, guest.user.id]);
    const bearerOf = (t: string) => ({ Authorization: `Bearer ${t}` });

    hub.closed.length = 0;
    await request(server).delete(`/api/pages/${pageId}/shares/${guest.user.id}`).set(bearerOf(owner.token));
    expect(hub.closed).toEqual([`user:${pageId}:${guest.user.id}`]);

    hub.closed.length = 0;
    await request(server).delete(`/api/pages/${pageId}`).set(bearerOf(owner.token));
    expect(hub.closed).toEqual([`page:${pageId}`]);

    const victim = await makeActor(ctx);
    const victimPage = await newPage(ctx, victim.user.id);
    hub.closed.length = 0;
    await request(server).delete(`/api/users/${victim.user.id}`).set(bearerOf(admin.token));
    expect(hub.closed).toEqual([`page:${victimPage}`, `all:${victim.user.id}`]);
  });
});
