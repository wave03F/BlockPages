/**
 * Requirement 24.3: scenario tests for concurrent editing.
 *
 * A stale version is rejected with a conflict response, and of two
 * simultaneous updates exactly one succeeds. The simultaneous cases fire real
 * HTTP requests with Promise.all against the shared connection pool, so the
 * database row lock decides the winner.
 */
import { describe, expect, it } from 'vitest';
import { blockApi, makeActor, newPage, share } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();

async function setup() {
  const alice = await makeActor(ctx);
  const bob = await makeActor(ctx);
  const pageId = await newPage(ctx, alice.user.id);
  await share(ctx, pageId, bob.user.id, 'editor');
  const aliceApi = blockApi(ctx, alice.token);
  const bobApi = blockApi(ctx, bob.token);
  const block = (await aliceApi.text(pageId, 'original')).body as { id: string; version: number };
  return { alice, bob, pageId, aliceApi, bobApi, block };
}

describe('concurrent editing scenarios', () => {
  it('rejects an update that carries a stale version and returns the current block', async () => {
    const { aliceApi, bobApi, block } = await setup();

    // Both users loaded version 1. Alice saves first.
    const saved = await aliceApi.update(block.id, { data: { text: 'alice edit' }, version: 1 });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe(2);

    const stale = await bobApi.update(block.id, { data: { text: 'bob edit' }, version: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
    expect(stale.body.currentVersion).toBe(2);
    expect(stale.body.current).toMatchObject({ id: block.id, version: 2, data: { text: 'alice edit' } });

    // Nothing of Bob's edit was stored, and he can retry with the version from the conflict body.
    expect((await aliceApi.get(block.id)).body.data).toEqual({ text: 'alice edit' });
    const retried = await bobApi.update(block.id, { data: { text: 'bob edit' }, version: stale.body.currentVersion });
    expect(retried.status).toBe(200);
    expect(retried.body.version).toBe(3);
  });

  it('rejects a move that carries a stale version', async () => {
    const { aliceApi, bobApi, pageId, block } = await setup();
    await aliceApi.text(pageId, 'second');
    await aliceApi.update(block.id, { data: { text: 'changed' }, version: 1 });
    const stale = await bobApi.move(block.id, { version: 1, placement: { type: 'top' } });
    expect(stale.status).toBe(409);
    expect(stale.body.currentVersion).toBe(2);
  });

  it('answers 428 when the version is missing', async () => {
    const { aliceApi, block } = await setup();
    const res = await aliceApi.update(block.id, { data: { text: 'no version' } });
    expect(res.status).toBe(428);
  });

  it('lets exactly one of two simultaneous updates succeed', async () => {
    const { aliceApi, bobApi, block } = await setup();
    const [fromAlice, fromBob] = await Promise.all([
      aliceApi.update(block.id, { data: { text: 'alice' }, version: 1 }),
      bobApi.update(block.id, { data: { text: 'bob' }, version: 1 }),
    ]);

    const statuses = [fromAlice.status, fromBob.status].sort();
    expect(statuses).toEqual([200, 409]);

    const winner = fromAlice.status === 200 ? fromAlice : fromBob;
    const loser = fromAlice.status === 200 ? fromBob : fromAlice;
    expect(winner.body.version).toBe(2);
    expect(loser.body.code).toBe('VERSION_CONFLICT');
    // The loser is told what the winner stored.
    expect(loser.body.current.data).toEqual(winner.body.data);

    const stored = (await aliceApi.get(block.id)).body;
    expect(stored.version).toBe(2);
    expect(stored.data).toEqual(winner.body.data);
  });

  it('keeps a single winner over many repeated rounds of two simultaneous updates', async () => {
    const { aliceApi, bobApi, block } = await setup();
    let version = 1;
    for (let round = 0; round < 15; round += 1) {
      const results = await Promise.all([
        aliceApi.update(block.id, { data: { text: `alice ${round}` }, version }),
        bobApi.update(block.id, { data: { text: `bob ${round}` }, version }),
      ]);
      expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
      version += 1;
      expect((await aliceApi.get(block.id)).body.version).toBe(version);
    }
  });

  it('lets exactly one of five simultaneous updates succeed', async () => {
    const { aliceApi, bobApi, block } = await setup();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        (i % 2 === 0 ? aliceApi : bobApi).update(block.id, { data: { text: `writer ${i}` }, version: 1 }),
      ),
    );
    expect(results.filter((res) => res.status === 200)).toHaveLength(1);
    expect(results.filter((res) => res.status === 409)).toHaveLength(4);
    expect((await aliceApi.get(block.id)).body.version).toBe(2);
  });

  it('lets exactly one of a simultaneous update and move succeed', async () => {
    const { aliceApi, bobApi, pageId, block } = await setup();
    await aliceApi.text(pageId, 'other');
    const [update, move] = await Promise.all([
      aliceApi.update(block.id, { data: { text: 'edited' }, version: 1 }),
      bobApi.move(block.id, { version: 1, placement: { type: 'top' } }),
    ]);
    expect([update.status, move.status].sort()).toEqual([200, 409]);
    expect((await aliceApi.get(block.id)).body.version).toBe(2);
  });

  it('records a history entry for the winner only', async () => {
    const { aliceApi, bobApi, block } = await setup();
    await Promise.all([
      aliceApi.update(block.id, { data: { text: 'alice' }, version: 1 }),
      bobApi.update(block.id, { data: { text: 'bob' }, version: 1 }),
    ]);
    const history = await aliceApi.history(block.id);
    expect(history.body.items.map((entry: { kind: string }) => entry.kind)).toEqual(['update', 'create']);
  });
});
