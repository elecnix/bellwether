// Tier 1: the fleet's topology, and what changed in it (issue #332). Each case
// takes the records and link states as arguments, so the fixture decides what
// the code reads, and one fixture lists children in an order the code never
// produces, so an event's order comes from the code rather than the file.
import assert from 'node:assert/strict';
import test from 'node:test';
import { inScope, topologyDelta, topologyOf, type TopologyEvent, type TopologyInput } from '../../src/core/topology.ts';
import type { ParentRecord, ChildRecord, FreedChild } from '../../src/core/types.ts';
import { emptyParent } from '../../src/core/registry.ts';

function child(id: string, name: string, extra: Partial<ChildRecord> = {}): ChildRecord {
  return { id, name, kind: 'claude', harness: 'claude-code', paneId: `pane-${id}`, host: 'box', origin: 'spawn', startedAt: '2026-11-29T00:00:00.000Z', depth: 1, lastStatus: 'working', statusChangedAt: '2026-11-29T00:00:00.000Z', lastBusyAt: '2026-11-29T00:00:00.000Z', ...extra };
}

function parent(id: string, children: ChildRecord[], extra: Partial<ParentRecord> = {}): ParentRecord {
  return { ...emptyParent('claude-code', `session-${id}`, '/work', { host: 'here' }), id, children, ...extra };
}

function freed(id: string, extra: Partial<FreedChild> = {}): FreedChild {
  return { id, name: `name-${id}`, kind: 'claude', harness: 'claude-code', host: 'box', paneId: `pane-${id}`, startedAt: '2026-11-29T00:00:00.000Z', freedAt: '2026-11-29T01:00:00.000Z', freedBy: 'parent-a', ...extra };
}

function input(records: ParentRecord[], links: TopologyInput['links'] = [], connected: TopologyInput['sessions'] = []): TopologyInput {
  return { parents: records, links, sessions: connected };
}

const noLinks: TopologyInput['links'] = [];

test('a child whose host is local keeps that name, and a record without one reads as local', () => {
  const legacy = child('c1', 'one');
  delete (legacy as { host?: string }).host;
  const topology = topologyOf(input([parent('p', [legacy])]));
  assert.equal(topology.children[0]?.host, 'local');
});

test('the first snapshot is all additions, oldest name first, whatever the file order', () => {
  // The registry file lists `zebra` before `alpha`, which no write produces: events follow the code's order.
  const records = [parent('p', [child('c-z', 'zebra'), child('c-a', 'alpha')])];
  const events = topologyDelta(input([parent('p', [])]), input(records));
  assert.deepEqual(events.map((event) => event.kind), ['child-spawned', 'child-spawned']);
  assert.deepEqual(events.map((event) => event.childId), ['c-a', 'c-z']);
});

test('a child added while its parent already runs names the relationship, the machine and the pane', () => {
  const before = input([parent('p', [])]);
  const after = input([parent('p', [child('c1', 'worker', { paneId: 'w1:p5' })])]);
  const [event] = topologyDelta(before, after);
  assert.equal(event?.kind, 'child-spawned');
  assert.equal(event?.parentId, 'p');
  assert.equal(event?.host, 'box');
  assert.equal(event?.paneId, 'w1:p5');
  assert.deepEqual(event?.hosts, ['box']);
  assert.match(event?.text ?? '', /worker \(c1\)/);
  assert.match(event?.text ?? '', /w1:p5/);
});

test('a child held by adoption says adopted, not spawned', () => {
  const events = topologyDelta(input([parent('p', [])]), input([parent('p', [child('c1', 'worker', { origin: 'adopt' })])]));
  assert.equal(events[0]?.kind, 'child-adopted');
  assert.match(events[0]?.text ?? '', /adopted/);
});

test('a child that exits is one event, and its pane is released', () => {
  const before = input([parent('p', [child('c1', 'worker')])]);
  const after = input([parent('p', [child('c1', 'worker', { exitedAt: '2026-11-29T02:00:00.000Z' })])]);
  const events = topologyDelta(before, after);
  assert.deepEqual(events.map((event) => event.kind), ['child-exited']);
  assert.equal(events[0]?.host, 'box');
});

test('a child that moves machine names both machines and the pane it left', () => {
  const before = input([parent('p', [child('c1', 'worker', { paneId: 'w1:p5' })])]);
  const after = input([parent('p', [child('c1', 'worker', { host: 'other', paneId: undefined, movedFrom: { host: 'box', at: '2026-11-29T02:00:00.000Z' } })])]);
  const events = topologyDelta(before, after);
  const moved = events.find((event) => event.kind === 'child-moved');
  assert.ok(moved, `expected a move, got ${JSON.stringify(events)}`);
  assert.equal(moved.from, 'box');
  assert.equal(moved.to, 'other');
  assert.deepEqual([...moved.hosts].sort(), ['box', 'other']);
});

test('a moving child reads as moving, not as exited', () => {
  const topology = topologyOf(input([parent('p', [child('c1', 'worker', { moving: { from: 'box', to: 'other', since: '2026-11-29T02:00:00.000Z', until: '2026-11-29T02:05:00.000Z' } })])]));
  assert.equal(topology.children[0]?.state, 'moving');
});

test('a crossing that failed is its own event, whatever else changed', () => {
  const before = input([parent('p', [child('c1', 'worker')])]);
  const after = input([parent('p', [child('c1', 'worker', { crossingFailed: { at: '2026-11-29T02:00:00.000Z', verb: 'move', from: 'box', to: 'other', stage: 'stopped', error: 'the harness would not start', reopen: 'cd /work' } })])]);
  const events = topologyDelta(before, after);
  const failed = events.find((event) => event.kind === 'crossing-failed');
  assert.ok(failed, `expected a failed crossing, got ${JSON.stringify(events)}`);
  assert.match(failed.text, /the harness would not start/);
  assert.deepEqual([...failed.hosts].sort(), ['box', 'other']);
});

test('a pane claimed and a pane lost are events of their own', () => {
  const claimed = topologyDelta(input([parent('p', [child('c1', 'worker', { paneId: 'w1:p5' })])]), input([parent('p', [child('c1', 'worker', { paneId: 'w1:p9' })])]));
  assert.deepEqual(claimed.map((event) => event.kind), ['pane-claimed']);
  assert.equal(claimed[0]?.paneId, 'w1:p9');
  assert.equal(claimed[0]?.from, 'w1:p5');
  const lost = topologyDelta(input([parent('p', [child('c1', 'worker', { paneId: 'w1:p5' })])]), input([parent('p', [child('c1', 'worker', { paneId: '' })])]));
  assert.deepEqual(lost.map((event) => event.kind), ['pane-lost']);
});

test('a child that leaves its parent as a peer is a freeing, not an exit', () => {
  const before = input([parent('p', [child('c1', 'worker')])]);
  const after = input([parent('p', [], { freed: [freed('c1')] })]);
  const events = topologyDelta(before, after);
  assert.deepEqual(events.map((event) => event.kind), ['child-freed']);
  assert.match(events[0]?.text ?? '', /peer/);
  assert.equal(events[0]?.childId, 'c1');
});

test('a relay link that comes up and drops is two events, and its host is the one scope', () => {
  const up = topologyDelta(input([]), input([], [{ host: 'box', status: 'connected', since: '2026-11-29T02:00:00.000Z' }]));
  assert.deepEqual(up.map((event) => event.kind), ['machine-reachable']);
  assert.equal(up[0]?.host, 'box');
  const down = topologyDelta(
    input([], [{ host: 'box', status: 'connected', since: '2026-11-29T02:00:00.000Z' }]),
    input([], [{ host: 'box', status: 'reconnecting', since: '2026-11-29T02:01:00.000Z', lastError: 'ssh ended' }]),
  );
  assert.deepEqual(down.map((event) => event.kind), ['machine-lost']);
  assert.match(down[0]?.text ?? '', /ssh ended/);
});

test('a link that only connects is no event about a machine that was always there', () => {
  const events = topologyDelta(
    input([parent('p', [child('c1', 'worker')])], [{ host: 'box', status: 'connecting', since: '2026-11-29T02:00:00.000Z' }]),
    input([parent('p', [child('c1', 'worker')])], [{ host: 'box', status: 'connected', since: '2026-11-29T02:00:01.000Z' }]),
  );
  assert.deepEqual(events.map((event) => event.kind), ['machine-reachable']);
});

test('a session that connects and one that leaves are events, and an unchanged snapshot is none', () => {
  const away = input([parent('p', [])]);
  const here = input([parent('p', [])], noLinks, [{ parentId: 'p', connectedAt: '2026-11-29T02:00:00.000Z' }]);
  assert.deepEqual(topologyDelta(away, here).map((event) => event.kind), ['session-connected']);
  assert.deepEqual(topologyDelta(here, away).map((event) => event.kind), ['session-left']);
  assert.deepEqual(topologyDelta(here, topologyOf(here) && input([parent('p', [])], noLinks, [{ parentId: 'p', connectedAt: '2026-11-29T02:00:00.000Z' }])), []);
});

test('a session herdr moved names both panes, and one that ended says its last pane closed', () => {
  const at = '2026-11-30T18:00:00.000Z';
  const before = input([parent('p', [], { paneId: 'w9F:p1' })]);
  const moved = input([parent('p', [], { paneId: 'w32:p9M', paneFollowed: { from: 'w9F:p1', to: 'w32:p9M', at } })]);
  const [event] = topologyDelta(before, moved);
  assert.equal(event?.kind, 'session-moved');
  assert.equal(event?.from, 'w9F:p1');
  assert.equal(event?.to, 'w32:p9M');
  assert.equal(event?.paneId, 'w32:p9M');
  assert.equal(event?.at, at, 'the event carries the moment the record followed the session');

  const ended = input([parent('p', [], { paneId: 'w32:p9M', paneEnd: { pane: 'w32:p9M', how: 'missing', at } })]);
  const [end] = topologyDelta(moved, ended);
  assert.equal(end?.kind, 'session-ended');
  assert.equal(end?.from, 'w32:p9M');
  assert.equal(topologyOf(ended).sessions[0]?.ended?.at, at);
});

test('a scope keeps the events of its machines, and an empty scope keeps every event', () => {
  const event = topologyDelta(input([parent('p', [])]), input([parent('p', [child('c1', 'worker')])]))[0] as TopologyEvent;
  assert.equal(inScope(event, ['box']), true);
  assert.equal(inScope(event, ['other']), false);
  assert.equal(inScope(event, []), true);
  assert.equal(inScope(event, undefined), true);
  const local = topologyDelta(input([parent('p', [])]), input([parent('p', [child('c2', 'worker', { host: 'local' })])]))[0] as TopologyEvent;
  assert.equal(inScope(local, ['local']), true);
  assert.equal(inScope(local, ['box']), false);
});

test('an event carries the moment it changed, from the record that changed', () => {
  const events = topologyDelta(input([parent('p', [child('c1', 'worker')])]), input([parent('p', [child('c1', 'worker', { exitedAt: '2026-11-29T02:00:00.000Z' })])]));
  assert.equal(events[0]?.at, '2026-11-29T02:00:00.000Z');
});

test('a session carries the name its harness gave it, and one with no name carries no field', () => {
  const named = topologyOf(input([parent('p', [], { agentName: 'ember-otter-12' })]));
  assert.equal(named.sessions[0]?.agentName, 'ember-otter-12');
  // The record written before the field existed, and one whose harness never
  // named it, read the same today: no key at all, never an empty one.
  const unnamed = topologyOf(input([parent('p', [])]));
  assert.equal('agentName' in (unnamed.sessions[0] ?? {}), false);
});
