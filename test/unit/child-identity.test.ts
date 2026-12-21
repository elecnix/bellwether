// Tier 1: which session holds a child id (issues #849, #877 and #893). The verdict
// on a hello that claims a child id, the record that speaks for a child id
// several records claim, and why a message waits for a session that left.
import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyParent } from '../../src/core/registry.ts';
import { chooseHolder, heldReason, judgeClaim, mismatchNote, nearestHarnessAncestor, sameHarnessSession, type ClaimFacts } from '../../src/core/child-identity.ts';

const LIVE = 'ec1a2128-0000-4000-8000-000000000001';
const PROBE = 'ae8ea8a5-0000-4000-8000-000000000002';
const base: ClaimFacts = { childId: 'c41dc41dc41dc41d', session: PROBE, paneId: 'w1:p1', instance: 'probe-process', harnessPid: 4243 };

test('a hello with no harness process among its ancestors holds the child id, whatever session it names', () => {
  assert.deepEqual(judgeClaim({ ...base, session: LIVE }), { holds: true });
  assert.deepEqual(judgeClaim(base), { holds: true }, 'a session other than the recorded one proves nothing on its own');
  assert.deepEqual(judgeClaim({ ...base, harnessPid: undefined, nestedUnder: { pid: 4242, session: LIVE } }), { holds: true }, 'with no process named, no ancestry is read');
});

test('a run nested under a harness process is refused, naming both processes and the session it runs under', () => {
  const verdict = judgeClaim({ ...base, nestedUnder: { pid: 4242, session: LIVE } });
  assert.equal(verdict.holds, false);
  if (verdict.holds) return;
  assert.equal(verdict.holder, LIVE);
  assert.match(verdict.reason, new RegExp(`session ${PROBE} said hello as Bellwether child c41dc41dc41dc41d in pane w1:p1, and that child is session ${LIVE}`));
  assert.match(verdict.reason, /its harness, process 4243, runs under the harness process 4242, which runs session/);
});

test('a hello again from the adapter process the daemon accepted holds, as after a /resume (issue #184)', () => {
  assert.deepEqual(judgeClaim({ ...base, instance: 'child-process', lastInstance: 'child-process', nestedUnder: { pid: 4242, session: LIVE } }), { holds: true });
});

test('a harness ancestor that runs the hello\'s own session is the same session, not a parent of it', () => {
  assert.deepEqual(judgeClaim({ ...base, nestedUnder: { pid: 4242, session: PROBE } }), { holds: true });
});

test('the ancestry walk finds the nearest harness process and stops at init, a loop and an unknown pid', () => {
  const parents = new Map([[30, 20], [20, 10], [10, 1], [7, 8], [8, 7]]);
  const harness = (pids: number[]) => (pid: number) => (pids.includes(pid) ? { pid, session: `s${pid}` } : undefined);
  assert.deepEqual(nearestHarnessAncestor(30, parents, harness([10, 20])), { pid: 20, session: 's20' });
  assert.equal(nearestHarnessAncestor(30, parents, harness([30])), undefined, 'the process itself is not its own ancestor');
  assert.equal(nearestHarnessAncestor(30, parents, harness([1])), undefined, 'init is never a harness');
  assert.equal(nearestHarnessAncestor(7, parents, harness([])), undefined, 'a loop in the table ends the walk');
  assert.equal(nearestHarnessAncestor(99, parents, harness([10])), undefined);
});

test('a claim that differs from the record or from herdr gets a log line, and one that agrees gets none (issue #893)', () => {
  assert.equal(mismatchNote({ childId: 'c1', session: LIVE, paneId: 'w1:p1', recorded: LIVE, inPane: LIVE }), undefined);
  const note = mismatchNote({ childId: 'c1', session: 'cleared', paneId: 'w1:p1', recorded: LIVE, inPane: LIVE }) ?? '';
  assert.match(note, new RegExp(`the child record names session ${LIVE}, and herdr reports session ${LIVE} in pane w1:p1`));
  assert.match(note, /so the claim holds, as after a \/clear in the pane/);
});

test('a pi session herdr reports by its file matches the id the adapter names', () => {
  assert.equal(sameHarnessSession('/home/x/.pi/agent/sessions/--w--/2026-12-21T16-07-00_abc123.jsonl', 'abc123'), true);
  assert.equal(sameHarnessSession('abc123', 'abc124'), false);
});

test('the record that speaks for a child id is a connected one, the recorded session first, never the first listed', () => {
  const dead = { ...emptyParent('claude-code', PROBE, '/'), disconnectedAt: '2026-12-21T16:07:04.444Z', updatedAt: '2026-12-21T16:07:05.239Z' };
  const live = { ...emptyParent('claude-code', LIVE, '/'), updatedAt: '2026-12-21T16:29:25.000Z' };
  assert.equal(chooseHolder([dead, live], LIVE)?.id, live.id);
  assert.equal(chooseHolder([dead, live])?.id, live.id, 'without a recorded session, the connected one');
  const closed = { ...dead, disconnectedAt: undefined, paneEnd: { how: 'closed' as const, pane: 'w1:p1', at: '2026-12-21T16:07:05.000Z' } };
  assert.equal(chooseHolder([closed, live])?.id, live.id, 'a record whose pane ended speaks for nobody while another runs');
  assert.equal(chooseHolder([dead])?.id, dead.id, 'one claimant is the answer as it stands');
  // After a /clear the record names a session that left, and the connected claimant speaks for the child (issue #893).
  const cleared = { ...emptyParent('claude-code', 'cleared-session', '/'), updatedAt: '2026-12-21T16:30:00.000Z' };
  assert.equal(chooseHolder([dead, cleared], PROBE)?.id, cleared.id);
  assert.equal(chooseHolder([dead, { ...cleared, disconnectedAt: '2026-12-21T16:31:00.000Z' }], PROBE)?.id, dead.id, 'with none connected, the recorded session');
});

test('a message for a session that left waits, and the reason says when it left or how its pane ended', () => {
  assert.equal(heldReason({}), undefined);
  assert.match(heldReason({ disconnectedAt: '2026-12-21T16:07:04.444Z' }) ?? '', /left Bellwether at 2026-12-21T16:07:04.444Z/);
  assert.match(heldReason({ paneEnd: { how: 'closed', pane: 'w1:p1', at: '2026-12-21T16:07:05.000Z' } }) ?? '', /pane w1:p1 closed at 2026-12-21T16:07:05.000Z/);
});
