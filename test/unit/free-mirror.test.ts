// The mirror a freeing drops (issue #394). A session that was freed can still
// hold the session that freed it as a child of its own, and the match for that
// record is the address set the peer book uses, plus the harness session. One
// session can carry two ids, an adoption's child id and its registry id
// (issues #337, #347), and herdr can report a pi session as the path of its
// transcript while the record keeps the id (issue #358), so every way of
// naming one session is here on its own.
import assert from 'node:assert/strict';
import test from 'node:test';
import { dropMirrors, namesParty, ownRecordsOf, type FreeingParty } from '../../src/core/free.ts';
import { releaseClaims } from '../../src/core/pane-claims.ts';
import { sameSessionSpelling } from '../../src/core/peers.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, readRelayRecord, saveRelayRecord, type RelayRecord } from '../../src/core/relay-records.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';
import { isolate } from '../fixtures/isolated.ts';

const AT = new Date(Date.now() - 120_000).toISOString();

function child(id: string, name: string, session?: string): ChildRecord {
  return { id, name, kind: 'claude', harness: 'claude-code', paneId: `w1:${name}`, host: 'local', origin: 'adopt', startedAt: AT, lastStatus: 'idle', statusChangedAt: AT, lastBusyAt: AT, depth: 0, ...(session ? { session: { kind: 'id' as const, value: session } } : {}) };
}

/** A party of a freeing, named the way the peer book names it. */
function party(addresses: string[], session?: string): FreeingParty {
  return { by: addresses[0] as string, addresses, ...(session ? { session } : {}) };
}

function own(t: test.TestContext, session: string, children: ChildRecord[]): ParentRecord {
  isolate(t, 'bellwether-free-mirror-');
  const record = saveParent(emptyParent('claude-code', session, '/work', { paneId: 'w1:p1', host: 'local' }));
  for (const entry of children) upsertChild(record.id, entry);
  return record;
}

test('a mirror is matched by an address the party\'s peer book holds, whichever of the session\'s ids it is', () => {
  const adoption = 'a0d0b7e0a0d0b7e0';
  const registry = 'claude-code-the-parent';
  const both = party([adoption, registry], 'the-parent');
  assert.equal(namesParty(child(adoption, 'by-adoption'), both), true, 'the adoption child id names the party');
  assert.equal(namesParty(child(registry, 'by-registry'), both), true, 'the registry id names the party');
  assert.equal(namesParty(child('5f00df00df00df00', 'somebody-else'), both), false, 'a third address is nobody the party answers to');
});

test('a mirror is matched by the harness session when its record keeps no address the request carried', () => {
  const held = party(['a0d0b7e0a0d0b7e0'], 'the-parent');
  assert.equal(namesParty(child('5f00df00df00df00', 'by-session', 'the-parent'), held), true);
  assert.equal(namesParty(child('5f00df00df00df00', 'by-another-session', 'another-parent'), held), false);
  // A pi child's own record keeps the id its adapter said hello with, while the mirror and the freeing can spell it as the transcript's path.
  const path = '/work/.pi/sessions/2026-11-29T18-39-35-067Z_3f1c2a9e-0000-4000-8000-00000000c1a0.jsonl';
  assert.equal(namesParty(child('5f00df00df00df00', 'by-path', path), party(['a0d0b7e0a0d0b7e0'], '3f1c2a9e-0000-4000-8000-00000000c1a0')), true);
  assert.equal(sameSessionSpelling(path, '3f1c2a9e-0000-4000-8000-00000000c1a0'), true);
  assert.equal(sameSessionSpelling(path, '4f1c2a9e-0000-4000-8000-00000000c1a0'), false);
  assert.equal(sameSessionSpelling('', 'the-parent'), false, 'a missing spelling names nobody');
});

test('dropping the mirror leaves every other child of the freed session, and tells its watcher to forget the one it took', (t) => {
  const record = own(t, 'parent-session', [child('a0d0b7e0a0d0b7e0', 'the-parent'), child('b175a4d0b175a4d0', 'lookout')]);
  const forgotten: string[] = [];
  const dropped = dropMirrors('parent-session', [record.id], party(['a0d0b7e0a0d0b7e0']), (ownerId, childId) => forgotten.push(`${ownerId}:${childId}`));
  assert.deepEqual(dropped.map((entry) => entry.childId), ['a0d0b7e0a0d0b7e0']);
  assert.deepEqual(forgotten, [`${record.id}:a0d0b7e0a0d0b7e0`]);
  assert.deepEqual(readParent(record.id)?.children.map((entry) => entry.id), ['b175a4d0b175a4d0'], 'the child it still holds stayed');
});

test('the freed session\'s own registry is found by its session, its child id, or the daemon\'s connection', (t) => {
  const record = own(t, 'parent-session', []);
  assert.deepEqual(ownRecordsOf('parent-session', []), [record], 'by the harness session it says hello with');
  assert.deepEqual(ownRecordsOf('someone-else', [record.id]), [record], 'by the registry id a child record of it carries');
  assert.deepEqual(ownRecordsOf(undefined, [], [record.id]), [record], 'by the daemon connection, for a record with no reported session');
  assert.deepEqual(ownRecordsOf(undefined, []), [], 'and by nothing else');
});

/** A claim a session left on a pane of this machine, under the id an adoption gave it. */
function claim(childId: string, parentId: string, paneId: string, adopted = true): RelayRecord {
  return { schema: RELAY_SCHEMA, childId, name: `held-by-${parentId}`, kind: 'claude', parentId, cwd: '/work', registeredAt: AT, paneId, ...(adopted ? { adopted: true } : {}), session: 'held' };
}

test('a freeing releases the claims its freed session left here, on both halves of the id the mirror names (issue #397)', (t) => {
  isolate(t, 'bellwether-release-claims-');
  const owner = 'claude-code-the-freed-session';
  const mirror = 'a0d0b7e0a0d0b7e0';
  saveRelayRecord(claim(mirror, owner, 'w1:p1'));
  // The same session adopted another pane under another adoption id, and the freeing names both mirrors.
  saveRelayRecord(claim('b175a4d0b175a4d0', owner, 'w1:p2'));
  // A started child of another parent, under a third id, stays, and so does another session's claim.
  saveRelayRecord(claim('d0d0b7e0d0d0b7e0', 'claude-code-somebody-else', 'w1:p3', false));
  saveRelayRecord(claim('c0d0b7e0c0d0b7e0', 'claude-code-somebody-else', 'w1:p4'));
  const logged: string[] = [];
  const removed = releaseClaims([{ ownerId: owner, childId: mirror }, { ownerId: owner, childId: 'b175a4d0b175a4d0' }], (line) => logged.push(line));
  assert.deepEqual(removed.map((entry) => entry.paneId).sort(), ['w1:p1', 'w1:p2']);
  assert.equal(readRelayRecord(mirror), undefined, 'the claim the mirror names went');
  assert.equal(readRelayRecord('b175a4d0b175a4d0'), undefined, 'and so did the other pane the same session adopted');
  assert.equal(readRelayRecord('c0d0b7e0c0d0b7e0')?.parentId, 'claude-code-somebody-else', 'another session\'s claim on another pane stays');
  assert.equal(readRelayRecord('d0d0b7e0d0d0b7e0')?.adopted, undefined, 'a started child\'s record stays, whether or not its id is one the freeing dropped');
  assert.equal(logged.length, 2, 'each removal says which pane it freed');
});

test('a freeing that learnt of no mirror releases nothing (issue #397)', (t) => {
  isolate(t, 'bellwether-release-claims-none-');
  saveRelayRecord(claim('a0d0b7e0a0d0b7e0', 'claude-code-the-freed-session', 'w1:p1'));
  assert.deepEqual(releaseClaims([]), []);
  assert.equal(readRelayRecord('a0d0b7e0a0d0b7e0')?.paneId, 'w1:p1', 'a daemon that predates the answer leaves the claim as it was');
});
