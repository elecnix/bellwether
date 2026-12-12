// Tier 1: the question a daemon asks before it answers a request that acts as
// a child's parent (issue #322). A freeing ends supervision, so the daemon that
// holds the child's record refuses a transcript read, a restart and a
// retirement, and names the freeing and the address that still reaches the
// child. The mark is in the child's relay record and in its peer book, and the
// peer book outlives the relay record that `relay-cleanup` removes. A peer
// message is not one of these: it carries the pair's token instead.
import assert from 'node:assert/strict';
import test from 'node:test';
import { freeingRefusal } from '../../src/core/free.ts';
import { emptyParent, mutateParent, readParent, saveParent } from '../../src/core/registry.ts';
import { namedChild } from '../../src/core/secret-actions.ts';
import { addPeer, newPeerToken } from '../../src/core/peers.ts';
import { RELAY_SCHEMA, saveRelayRecord } from '../../src/core/relay-records.ts';
import type { ParentRecord } from '../../src/core/types.ts';
import { isolate } from '../fixtures/isolated.ts';

const AT = '2026-11-28T01:00:00.000Z';

test('a freeing this machine recorded refuses a parent act by child id, and names the freeing and the address to use', (t) => {
  isolate(t, 'bellwether-freewire-');
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: 'child-a', name: 'writer', kind: 'claude', parentId: 'parent-p', registeredAt: '2026-11-28T00:00:00.000Z', freed: { at: AT, by: 'parent-p' } });

  const refusal = freeingRefusal({ childId: 'child-a' }, 'a restart');
  assert.match(refusal ?? '', new RegExp(`writer was freed by parent-p at ${AT}`));
  assert.match(refusal ?? '', /a restart is refused/);
  assert.match(refusal ?? '', /peer_send to child-a/);

  // A child this machine holds no freeing for is not refused here, so supervision goes on.
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: 'child-b', name: 'lighthouse', kind: 'claude', parentId: 'parent-p', registeredAt: '2026-11-28T00:00:00.000Z' });
  assert.equal(freeingRefusal({ childId: 'child-b' }, 'a restart'), undefined);
  assert.equal(freeingRefusal({}, 'a restart'), undefined, 'a request that names neither a child nor a session finds no freeing');
});

test('a freeing outlives its relay record, and a read that names only the session still finds it', (t) => {
  isolate(t, 'bellwether-freewire-');
  // The child's own book, which the freeing writes and nothing removes. `relay-cleanup`
  // removes the relay record of a departed child; the book stays.
  addPeer(
    { address: 'child-a', name: 'writer' },
    { address: 'parent-p', name: 'boss', token: newPeerToken(), since: 'then', relation: 'former-parent', registryId: 'parent-p' },
    { at: AT, by: 'parent-p', byName: 'boss', name: 'writer', kind: 'claude', session: '5e4d3c2b-1a09-4f8e-9d7c-6b5a49382716' },
  );

  assert.match(freeingRefusal({ childId: 'child-a' }, 'a transcript read') ?? '', /peer_send to child-a/);
  assert.match(freeingRefusal({ session: '5e4d3c2b-1a09-4f8e-9d7c-6b5a49382716' }, 'a transcript read') ?? '', new RegExp(`writer was freed by parent-p at ${AT}`));
  assert.equal(freeingRefusal({ session: 'another-session' }, 'a transcript read'), undefined);
});

test('a secret tool names the freeing when it is given a child this session freed', (t) => {
  isolate(t, 'bellwether-freewire-');
  const record = saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  mutateParent(record.id, (kept) => {
    kept.freed = [{ id: 'child-a', name: 'writer', kind: 'claude', harness: 'claude-code', host: 'local', startedAt: '2026-11-28T00:00:00.000Z', paneId: 'w1:p2', freedAt: AT, freedBy: record.id }];
  });
  assert.throws(() => namedChild(readParent(record.id) as ParentRecord, 'writer'), new RegExp(`writer is your peer, not your child, because this session freed it at ${AT}.*Adopt it back with agent_adopt.*Its address is child-a, and peer_send reaches it without adopting`));
});
