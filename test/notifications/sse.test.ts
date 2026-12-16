import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { redactUrl } from '../../src/app';
import { bearer, buildTestApp } from '../helpers/app';
import { blockApi, makeActor, newPage, share } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';
import { isComment, isEvent, openStream, sleep, SseStream } from '../helpers/sse';

const ctx = useTestContext({ SSE_HEARTBEAT_MS: '100' });

const open: SseStream[] = [];
afterEach(() => {
  while (open.length > 0) open.pop()!.close();
});

async function stream(pageId: string, token: string): Promise<SseStream> {
  const s = await openStream(ctx.app, `/api/pages/${pageId}/events`, bearer(token));
  open.push(s);
  return s;
}

/** Waits until the stream has the initial comment, so later frames cannot be missed. */
async function ready(pageId: string, token: string): Promise<SseStream> {
  const s = await stream(pageId, token);
  expect(s.status).toBe(200);
  await s.waitFor((f) => f.comment === 'connected');
  return s;
}

async function scenario() {
  const owner = await makeActor(ctx);
  const editor = await makeActor(ctx);
  const viewer = await makeActor(ctx);
  const stranger = await makeActor(ctx);
  const pageId = await newPage(ctx, owner.user.id);
  await share(ctx, pageId, editor.user.id, 'editor');
  await share(ctx, pageId, viewer.user.id, 'viewer');
  return { owner, editor, viewer, stranger, pageId };
}

describe('server-sent events', () => {
  it('delivers a change to the other collaborators and not to the editor who made it', async () => {
    const { owner, editor, viewer, pageId } = await scenario();
    const ownerStream = await ready(pageId, owner.token);
    const editorStream = await ready(pageId, editor.token);
    const viewerStream = await ready(pageId, viewer.token);
    expect(editorStream.headers['content-type']).toContain('text/event-stream');
    expect(editorStream.headers['cache-control']).toContain('no-cache');

    const created = (await blockApi(ctx, owner.token).text(pageId, 'hello')).body;
    const toViewer = await viewerStream.waitFor(isEvent('create'));
    await editorStream.waitFor(isEvent('create'));
    expect(toViewer.data).toEqual({
      kind: 'create',
      pageId,
      blockId: created.id,
      version: 1,
      editor: owner.user.username,
      at: expect.any(String),
    });

    // The owner hears the editor's change, which proves the owner's own change was skipped:
    // the first change event on the owner's stream is the editor's update.
    const updated = await blockApi(ctx, editor.token).update(created.id, { data: { text: 'edited' }, version: 1 });
    expect(updated.status).toBe(200);
    const ownerEvent = await ownerStream.waitFor((f) => f.event !== null);
    expect(ownerEvent.data).toMatchObject({ kind: 'update', blockId: created.id, version: 2, editor: editor.user.username });
    expect(ownerStream.frames.filter((f) => f.event !== null)).toHaveLength(1);
    expect(editorStream.frames.filter((f) => f.event === 'update')).toHaveLength(0);
  });

  it('sends an event for create, update, move, delete and restore, and none for a rejected change', async () => {
    const { owner, editor, pageId } = await scenario();
    const watcher = await ready(pageId, editor.token);
    const api = blockApi(ctx, owner.token);

    const a = (await api.text(pageId, 'a')).body;
    const b = (await api.text(pageId, 'b')).body;
    await api.update(a.id, { data: { text: 'a2' }, version: 1 });
    await api.move(b.id, { version: 1, placement: { type: 'top' } });
    await api.remove(a.id);
    await api.restore(a.id);
    // Rejected: stale version, and a viewer-level failure on a missing block.
    expect((await api.update(b.id, { data: { text: 'x' }, version: 1 })).status).toBe(409);
    expect((await api.update(a.id, { data: { bad: true }, version: 3 })).status).toBe(400);
    await sleep(150);

    const kinds = watcher.frames.filter((f) => f.event !== null).map((f) => f.event);
    expect(kinds).toEqual(['create', 'create', 'update', 'move', 'delete', 'restore']);
    const versions = watcher.frames.filter((f) => f.event !== null).map((f) => (f.data as { version: number }).version);
    expect(versions).toEqual([1, 1, 2, 2, 3, 4]);
  });

  it('notifies both pages when a block moves between them', async () => {
    const { owner, editor, pageId } = await scenario();
    const otherPage = await newPage(ctx, owner.user.id);
    await share(ctx, otherPage, editor.user.id, 'viewer');
    const source = await ready(pageId, editor.token);
    const target = await ready(otherPage, editor.token);
    const block = (await blockApi(ctx, owner.token).text(pageId, 'travel')).body;
    await source.waitFor(isEvent('create'));

    await blockApi(ctx, owner.token).move(block.id, { version: 1, targetPageId: otherPage, placement: { type: 'top' } });
    expect((await source.waitFor(isEvent('move'))).data).toMatchObject({ pageId, blockId: block.id });
    expect((await target.waitFor(isEvent('move'))).data).toMatchObject({ pageId: otherPage, blockId: block.id });
  });

  it('exposes identifiers and metadata only, never block content', async () => {
    const { owner, editor, pageId } = await scenario();
    const watcher = await ready(pageId, editor.token);
    const api = blockApi(ctx, owner.token);
    const block = (await api.text(pageId, 'TOP-SECRET-CONTENT')).body;
    await api.update(block.id, { data: { text: 'ANOTHER-SECRET' }, version: 1 });
    await watcher.waitFor(isEvent('update'));
    expect(watcher.raw()).not.toContain('SECRET');
    for (const frame of watcher.frames.filter((f) => f.event !== null)) {
      expect(Object.keys(frame.data!).sort()).toEqual(['at', 'blockId', 'editor', 'kind', 'pageId', 'version']);
    }
  });

  it('answers 404 without opening a stream when the requester cannot read the page', async () => {
    const { stranger, pageId } = await scenario();
    const denied = await stream(pageId, stranger.token);
    expect(denied.status).toBe(404);
    await denied.closed();
  });

  it('answers 401 without a valid token and 400 for a malformed page id', async () => {
    const { pageId, owner } = await scenario();
    const anonymous = await openStream(ctx.app, `/api/pages/${pageId}/events`);
    expect(anonymous.status).toBe(401);
    const badToken = await openStream(ctx.app, `/api/pages/${pageId}/events?access_token=nope`);
    expect(badToken.status).toBe(401);
    const malformed = await openStream(ctx.app, '/api/pages/not-a-uuid/events', bearer(owner.token));
    expect(malformed.status).toBe(400);
  });

  it('accepts the token in the access_token query parameter for EventSource clients', async () => {
    const { editor, owner, pageId } = await scenario();
    const s = await openStream(ctx.app, `/api/pages/${pageId}/events?access_token=${editor.token}`);
    open.push(s);
    expect(s.status).toBe(200);
    await s.waitFor((f) => f.comment === 'connected');
    await blockApi(ctx, owner.token).text(pageId, 'via query token');
    await s.waitFor(isEvent('create'));
  });

  it('sends a heartbeat comment at least every 30 seconds', async () => {
    const { owner, pageId } = await scenario();
    const s = await ready(pageId, owner.token);
    const ping = await s.waitFor((f) => f.comment === 'ping');
    expect(isComment(ping)).toBe(true);
    // The test heartbeat is 100 ms, and the default is below the 30 s limit of Req 22.6.
    expect(ctx.env.SSE_HEARTBEAT_MS).toBeLessThanOrEqual(30_000);
    expect(buildTestApp(ctx.pool).env.SSE_HEARTBEAT_MS).toBeLessThanOrEqual(30_000);
  });

  it('closes only the revoked collaborator\'s streams when a share is removed', async () => {
    const { owner, editor, viewer, pageId } = await scenario();
    const editorStream = await ready(pageId, editor.token);
    const editorSecond = await ready(pageId, editor.token);
    const viewerStream = await ready(pageId, viewer.token);

    const revoked = await request(ctx.app).delete(`/api/pages/${pageId}/shares/${editor.user.id}`).set(bearer(owner.token));
    expect(revoked.status).toBe(204);
    await editorStream.closed();
    await editorSecond.closed();
    expect(viewerStream.isClosed()).toBe(false);

    // The revoked user cannot open a new stream either.
    expect((await stream(pageId, editor.token)).status).toBe(404);
  });

  it('closes every stream of a page when the page is deleted', async () => {
    const { owner, editor, viewer, pageId } = await scenario();
    const streams = [await ready(pageId, owner.token), await ready(pageId, editor.token), await ready(pageId, viewer.token)];
    const deleted = await request(ctx.app).delete(`/api/pages/${pageId}`).set(bearer(owner.token));
    expect(deleted.status).toBe(204);
    await Promise.all(streams.map((s) => s.closed()));
  });

  it('closes the streams of a user who is deleted by an administrator', async () => {
    const { owner, editor, pageId } = await scenario();
    const admin = await makeActor(ctx, { role: 'super_admin' });
    const own = await ready(pageId, editor.token);
    const other = await ready(pageId, owner.token);
    const res = await request(ctx.app).delete(`/api/users/${editor.user.id}`).set(bearer(admin.token));
    expect(res.status).toBe(204);
    await own.closed();
    expect(other.isClosed()).toBe(false);
  });

  it('does not open the endpoint when notifications are disabled', async () => {
    const { owner, pageId } = await scenario();
    const { app } = buildTestApp(ctx.pool, { ENABLE_SSE: 'false' });
    const res = await request(app).get(`/api/pages/${pageId}/events`).set(bearer(owner.token));
    expect(res.status).toBe(404);
  });

  it('stops delivering after the client disconnects', async () => {
    const { owner, editor, pageId } = await scenario();
    const gone = await ready(pageId, editor.token);
    const stays = await ready(pageId, owner.token);
    gone.close();
    await sleep(100);
    const created = await blockApi(ctx, editor.token).text(pageId, 'after disconnect');
    expect(created.status).toBe(201);
    await sleep(100);
    expect(gone.frames.filter((f) => f.event !== null)).toHaveLength(0);
    await stays.waitFor(isEvent('create'));
  });
});

describe('access_token redaction', () => {
  it('replaces the token value in logged URLs', () => {
    expect(redactUrl('/api/pages/1/events?access_token=abc.def.ghi')).toBe('/api/pages/1/events?access_token=[REDACTED]');
    expect(redactUrl('/x?a=1&access_token=secret&b=2')).toBe('/x?a=1&access_token=[REDACTED]&b=2');
    expect(redactUrl('/x?a=1')).toBe('/x?a=1');
    expect(redactUrl(undefined)).toBeUndefined();
  });
});
