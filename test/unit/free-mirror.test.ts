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
import { sameSessionSpelling } from '../../src/core/peers.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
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
