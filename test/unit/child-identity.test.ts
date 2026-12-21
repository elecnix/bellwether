// Tier 1: which session holds a child id (issues #849 and #877). The verdict
// on a hello that claims a child id, the record that speaks for a child id
// several records claim, and why a message waits for a session that left.
import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyParent } from '../../src/core/registry.ts';
import { chooseHolder, heldReason, judgeClaim, needsPaneRead, sameHarnessSession, type ClaimFacts } from '../../src/core/child-identity.ts';

const LIVE = 'ec1a2128-0000-4000-8000-000000000001';
const PROBE = 'ae8ea8a5-0000-4000-8000-000000000002';
const base: ClaimFacts = { childId: 'c41dc41dc41dc41d', session: PROBE, paneId: 'w1:p1', instance: 'probe-process', recorded: LIVE, holders: [] };

test('a hello from the session the child record names holds the child id', () => {
  assert.deepEqual(judgeClaim({ ...base, session: LIVE, inPane: LIVE }), { holds: true });
  assert.equal(needsPaneRead({ ...base, session: LIVE }), false, 'nothing to compare, so herdr is not asked');
});

test('a child record that names no session, with no connection that holds the id, keeps the claim as before', () => {
  assert.deepEqual(judgeClaim({ ...base, recorded: undefined, inPane: undefined }), { holds: true });
});

test('a nested run is refused when herdr reports the recorded session in the pane', () => {
  assert.equal(needsPaneRead(base), true);
  const verdict = judgeClaim({ ...base, inPane: LIVE });
  assert.equal(verdict.holds, false);
  if (verdict.holds) return;
  assert.equal(verdict.holder, LIVE);
  assert.match(verdict.reason, new RegExp(`session ${PROBE} said hello as Bellwether child c41dc41dc41dc41d in pane w1:p1, and that child is session ${LIVE}`));
  assert.match(verdict.reason, /herdr reports session/);
});

test('a nested run is refused when a connection that holds the id is open, even when herdr is unread', () => {
  const verdict = judgeClaim({ ...base, recorded: undefined, holders: [{ session: LIVE, instance: 'child-process' }], inPane: undefined });
  assert.equal(verdict.holds, false);
  if (!verdict.holds) assert.match(verdict.reason, new RegExp(`a connection from session ${LIVE} holds child`));
});

test('a session herdr reports in the pane holds the claim, as after a resume herdr already saw', () => {
  assert.deepEqual(judgeClaim({ ...base, session: 'new-session', inPane: 'new-session' }), { holds: true });
});

test('a hello again from the adapter process the daemon accepted holds, as after a /resume (issue #184)', () => {
  const facts = { ...base, session: 'resumed-session', instance: 'child-process', lastInstance: 'child-process' };
  assert.equal(needsPaneRead(facts), false);
  assert.deepEqual(judgeClaim({ ...facts, inPane: LIVE }), { holds: true });
});

test('a record whose session neither herdr nor a connection shows keeps the claim, as a launch into a new session does', () => {
  assert.deepEqual(judgeClaim({ ...base, inPane: null }), { holds: true });
  assert.deepEqual(judgeClaim({ ...base, inPane: undefined }), { holds: true });
});

test('a session the adapter could not name yet is refused only against a connection that holds the id', () => {
  assert.deepEqual(judgeClaim({ ...base, session: 'pid-4242', inPane: LIVE }), { holds: true });
  assert.equal(judgeClaim({ ...base, session: 'pid-4242', holders: [{ session: LIVE, instance: 'child-process' }] }).holds, false);
});

test('a pi session herdr reports by its file matches the id the adapter names', () => {
  assert.equal(sameHarnessSession('/home/x/.pi/agent/sessions/--w--/2026-12-21T16-07-00_abc123.jsonl', 'abc123'), true);
  assert.equal(sameHarnessSession('abc123', 'abc124'), false);
});

test('the record that speaks for a child id is the recorded session, then a connected one, never the first listed', () => {
  const dead = { ...emptyParent('claude-code', PROBE, '/'), disconnectedAt: '2026-12-21T16:07:04.444Z', updatedAt: '2026-12-21T16:07:05.239Z' };
  const live = { ...emptyParent('claude-code', LIVE, '/'), updatedAt: '2026-12-21T16:29:25.000Z' };
  assert.equal(chooseHolder([dead, live], LIVE)?.id, live.id);
  assert.equal(chooseHolder([dead, live])?.id, live.id, 'without a recorded session, the connected one');
  const closed = { ...dead, disconnectedAt: undefined, paneEnd: { how: 'closed' as const, pane: 'w1:p1', at: '2026-12-21T16:07:05.000Z' } };
  assert.equal(chooseHolder([closed, live])?.id, live.id, 'a record whose pane ended speaks for nobody while another runs');
  assert.equal(chooseHolder([dead])?.id, dead.id, 'one claimant is the answer as it stands');
});

test('a message for a session that left waits, and the reason says when it left or how its pane ended', () => {
  assert.equal(heldReason({}), undefined);
  assert.match(heldReason({ disconnectedAt: '2026-12-21T16:07:04.444Z' }) ?? '', /left Bellwether at 2026-12-21T16:07:04.444Z/);
  assert.match(heldReason({ paneEnd: { how: 'closed', pane: 'w1:p1', at: '2026-12-21T16:07:05.000Z' } }) ?? '', /pane w1:p1 closed at 2026-12-21T16:07:05.000Z/);
});
