// Tier 1: which parent a session Bellwether did not start answers to, once a
// parent adopts its pane, and when a reused pane id answers to nobody.
import assert from 'node:assert/strict';
import test from 'node:test';
import { adoptedParentOf, resumedChildFor, sameSession } from '../../src/core/adopted-session.ts';
import { emptyParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, saveRelayRecord } from '../../src/core/relay-records.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { isolate } from '../fixtures/isolated.ts';

function adopted(id: string, paneId: string, session: string, extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = new Date().toISOString();
  return { id, name: id, kind: 'pi', harness: 'pi', paneId, host: 'local', origin: 'adopt', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'path', value: session }, ...extra };
}

test('a session matches the adopted one by Claude Code id or by the pi session file that ends in its id', () => {
  assert.equal(sameSession('abc-123', 'abc-123'), true);
  assert.equal(sameSession('01a2-uuid', '/sessions/--w--/2026-11-27T00-00-00-000Z_01a2-uuid.jsonl'), true);
  assert.equal(sameSession('other', 'abc-123'), false);
  assert.equal(sameSession(undefined, 'abc-123'), true, 'an adapter that names no session leaves it to the pane');
  assert.equal(sameSession('pid-4242', 'abc-123'), true, 'a Claude Code server started outside Claude Code does not know its session');
  assert.equal(sameSession('abc-123', undefined), true, 'an adoption whose pane reported no session leaves it to the pane');
});

test('a session answers to the parent that adopted its pane here, then to one on another machine by its claim, and to nobody otherwise', (t) => {
  isolate(t, 'bellwether-adopted-unit-');
  const here = saveParent(emptyParent('claude-code', 'here', '/w', { paneId: 'w1:p0' })).id;
  upsertChild(here, adopted('kid-here', 'w1:p3', '/s/x_sess-here.jsonl'));
  upsertChild(here, adopted('kid-gone', 'w1:p4', '/s/x_sess-gone.jsonl', { exitedAt: new Date().toISOString() }));
  upsertChild(here, { ...adopted('kid-spawned', 'w1:p6', '/s/x_sess-spawned.jsonl'), origin: 'spawn' });
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: 'kid-away', name: 'away', kind: 'claude', parentId: 'claude-code-far', registeredAt: new Date().toISOString(), paneId: 'w1:p5', adopted: true, session: 'sess-away' });

  assert.deepEqual(adoptedParentOf({ paneId: 'w1:p3', session: 'sess-here' }), { parentId: here, childId: 'kid-here', name: 'kid-here', where: 'here' });
  assert.deepEqual(adoptedParentOf({ paneId: 'w1:p5', session: 'sess-away' }), { parentId: 'claude-code-far', childId: 'kid-away', name: 'away', where: 'away' });
  assert.equal(adoptedParentOf({ paneId: 'w1:p3', session: 'sess-later' }), undefined, 'herdr reused the pane for another session');
  assert.equal(adoptedParentOf({ paneId: 'w1:p5', session: 'sess-later' }), undefined, 'the same holds for a claim from another machine');
  assert.equal(adoptedParentOf({ paneId: 'w1:p4', session: 'sess-gone' }), undefined, 'an exited child answers for nobody');
  assert.equal(adoptedParentOf({ paneId: 'w1:p6', session: 'sess-spawned' }), undefined, 'a spawned child gets its parent from its start, not from its pane');
  assert.equal(adoptedParentOf({ paneId: 'w1:p3', session: 'sess-here', childId: 'its-own' }), undefined, 'a session with a child id keeps it');
  assert.equal(adoptedParentOf({ session: 'sess-here' }), undefined, 'a session outside herdr has no pane to be adopted in');
});

test('the record a hello brings back is the adopted child that waits in that pane for that session, and nothing else (issue #529)', (t) => {
  isolate(t, 'bellwether-resumed-unit-');
  const here = saveParent(emptyParent('claude-code', 'here', '/w', { paneId: 'w1:p0' })).id;
  const at = new Date().toISOString();
  upsertChild(here, adopted('kid-waits', 'w1:p3', '/s/x_sess-waits.jsonl', { exitedAt: at, awaitsResume: at }));
  upsertChild(here, adopted('kid-live', 'w1:p4', '/s/x_sess-live.jsonl'));
  upsertChild(here, adopted('kid-ended', 'w1:p5', '/s/x_sess-ended.jsonl', { exitedAt: at }));
  upsertChild(here, adopted('kid-far', 'w1:p6', '/s/x_sess-far.jsonl', { host: 'child-box', exitedAt: at, awaitsResume: at }));

  const found = resumedChildFor({ paneId: 'w1:p3', session: 'sess-waits' });
  assert.equal(found?.parentId, here);
  assert.equal(found?.child.id, 'kid-waits');
  assert.equal(resumedChildFor({ paneId: 'w1:p3', session: 'sess-waits' })?.child.session?.value, '/s/x_sess-waits.jsonl', 'a pi session file matches the id the adapter names');
  assert.equal(resumedChildFor({ paneId: 'w1:p3', session: 'sess-other' }), undefined, 'another session in the pane is another agent');
  assert.equal(resumedChildFor({ paneId: 'w1:p4', session: 'sess-live' }), undefined, 'a live child needs no hello to bring it back');
  assert.equal(resumedChildFor({ paneId: 'w1:p5', session: 'sess-ended' }), undefined, 'a child that ended without waiting for its session stays ended');
  assert.equal(resumedChildFor({ paneId: 'w1:p6', session: 'sess-far' }), undefined, 'a child on another machine answers on its own daemon');
  assert.equal(resumedChildFor({ paneId: 'w1:p3', session: 'sess-waits', childId: 'its-own' }), undefined, 'a child that carries an id keeps it');
  assert.equal(resumedChildFor({ session: 'sess-waits' }), undefined, 'a session outside herdr has no pane to come back in');
});

test('two records that answer a hello leave it to neither, because nothing says which one the session is (issue #529)', (t) => {
  isolate(t, 'bellwether-resumed-both-');
  const at = new Date().toISOString();
  const first = saveParent(emptyParent('claude-code', 'first', '/w', { paneId: 'w1:p0' })).id;
  const second = saveParent(emptyParent('claude-code', 'second', '/w', { paneId: 'w2:p0' })).id;
  upsertChild(first, adopted('kid-one', 'w1:p3', '/s/x_sess-both.jsonl', { exitedAt: at, awaitsResume: at }));
  upsertChild(second, adopted('kid-two', 'w1:p3', '/s/x_sess-both.jsonl', { exitedAt: at, awaitsResume: at }));
  assert.equal(resumedChildFor({ paneId: 'w1:p3', session: 'sess-both' }), undefined);
});
