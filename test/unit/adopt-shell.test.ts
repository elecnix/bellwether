// Tier 1: what `bellwether adopt` decides before it touches herdr (issue
// #575). The child id a shell names proves which session asks, the registry
// its new child goes into is keyed by that session's harness and id, and the
// panes above it in the tree are out of bounds, because adopting one would
// make one session its own ancestor.
import assert from 'node:assert/strict';
import test from 'node:test';
import { adoptRefusal, adoptingSession, panesAbove } from '../../src/core/adopt-shell.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { isolate } from '../fixtures/isolated.ts';

const AT = '2026-12-01T00:00:00.000Z';

function child(id: string, name: string, paneId: string, depth: number, extra: Partial<ChildRecord> = {}): ChildRecord {
  return { id, name, kind: 'claude', harness: 'claude-code', paneId, host: 'local', startedAt: AT, lastStatus: 'idle', statusChangedAt: AT, lastBusyAt: AT, depth, cwd: '/work', session: { kind: 'id', value: `session-${id}` }, ...extra };
}

/** An orchestrator holding one session, which is the session its own children go under. */
function tree(t: test.TestContext): { top: string; own: string } {
  isolate(t, 'bellwether-adopt-shell-');
  const top = saveParent(emptyParent('claude-code', 's-top', '/work', { paneId: 'w1:p0', host: 'local' })).id;
  upsertChild(top, child('child-a', 'code-safety', 'w1:p1', 1));
  return { top, own: 'child-a' };
}

test('the session a child id names gets a registry of its own, keyed by its harness and session', (t) => {
  tree(t);
  const adopting = adoptingSession({ childId: 'child-a', paneId: 'w1:p1', herdrSocket: '/tmp/herdr.sock' });
  assert.equal(adopting.registry.id, 'claude-code-session-child-a');
  assert.equal(adopting.registry.depth, 1, 'the children it adopts sit one below it');
  assert.equal(adopting.registry.childId, 'child-a', 'a hello from its adapter finds this registry');
  assert.equal(adopting.registry.host, 'local');
  assert.equal(adopting.created, true);
  assert.equal(adopting.child.name, 'code-safety');
  const second = adoptingSession({ childId: 'child-a', paneId: 'w1:p1' });
  assert.equal(second.created, false, 'a second call finds the registry the first made');
  assert.equal(readParent('claude-code-session-child-a')?.depth, 1);
});

test('a child id whose record holds another pane proves nothing', (t) => {
  tree(t);
  assert.throws(() => adoptingSession({ childId: 'child-a', paneId: 'w1:p9' }), /runs in pane w1:p1, and this shell names pane w1:p9/);
  assert.throws(() => adoptingSession({ childId: 'child-a', paneId: 'w1:p9' }, { sessionInPane: 'session-somebody-else' }), /proves nothing/);
  // A resume by hand leaves the record on the old pane, and herdr reports the same session in the new one.
  const resumed = adoptingSession({ childId: 'child-a', paneId: 'w1:p9' }, { sessionInPane: 'session-child-a' });
  assert.equal(resumed.child.id, 'child-a', 'herdr names the child session in the pane the shell runs in');
});

test('an unknown child id is refused by name', (t) => {
  tree(t);
  assert.throws(() => adoptingSession({ childId: 'child-z' }), /no Bellwether record on this machine holds child child-z/);
});

test('a session that exited adopts nothing, and one whose harness reported no session has no registry to write', (t) => {
  const { top } = tree(t);
  upsertChild(top, child('gone', 'gone-session', 'w1:p2', 1, { exitedAt: AT }));
  assert.throws(() => adoptingSession({ childId: 'gone' }), /exited at 2026-12-01T00:00:00.000Z/);
  upsertChild(top, child('nameless', 'nameless', 'w1:p3', 1, { session: undefined }));
  assert.throws(() => adoptingSession({ childId: 'nameless', paneId: 'w1:p3' }), /names no harness session/);
});

test('a child that runs on another machine keeps its registry there', (t) => {
  const { top } = tree(t);
  upsertChild(top, child('far', 'far-child', 'w9:p1', 1, { host: 'child-box' }));
  assert.throws(() => adoptingSession({ childId: 'far' }), /runs on machine child-box/);
});

test('a session cannot adopt its own pane, or the pane of a session above it', (t) => {
  const { top } = tree(t);
  const adopting = adoptingSession({ childId: 'child-a', paneId: 'w1:p1' });
  assert.match(adoptRefusal({ paneId: 'w1:p1' }, adopting) ?? '', /cannot adopt it/);
  // A resume by hand moves the session without moving the record, and herdr names the same session in the new pane.
  assert.match(adoptRefusal({ paneId: 'w1:p9', agentSessionId: 'session-child-a' }, adopting) ?? '', /runs the session code-safety itself runs/);
  assert.deepEqual(panesAbove('child-a'), [{ paneId: 'w1:p0', name: top }]);
  assert.match(adoptRefusal({ paneId: 'w1:p0' }, adopting) ?? '', /would make the tree a loop/);
  assert.equal(adoptRefusal({ paneId: 'w1:p8' }, adopting), undefined, 'a pane beside the tree is open');
});
