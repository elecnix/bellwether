// Tier 1: what the daemon does about a parent session's own pane, given the
// agents one herdr lists (issue #479). The rules are pure, so a case states the
// record and herdr's answer and reads the decision.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { HerdrPane } from '../../src/core/herdr-client.ts';
import { helloKeepsFollowed, paneVerdict } from '../../src/core/parent-pane.ts';
import { closedAfterKeptRestart } from '../../src/core/pane-fate.ts';
import { emptyParent } from '../../src/core/registry.ts';
import type { ParentRecord } from '../../src/core/types.ts';

const SESSION = 'sess-479';
const AT = '2026-11-30T18:00:00.000Z';

function record(change: Partial<ParentRecord> = {}): ParentRecord {
  return { ...emptyParent('claude-code', SESSION, '/work', { host: 'local', paneId: 'w9F:p1' }), ...change };
}

function pane(paneId: string, session = SESSION): HerdrPane {
  const workspace = paneId.slice(0, paneId.indexOf(':'));
  return { paneId, workspaceId: workspace, tabId: `${workspace}:t1`, terminalId: `term-${paneId}`, focused: false, revision: 1, agent: 'claude', agentStatus: 'idle', agentSessionId: session };
}

test('a session herdr reports in another pane is followed there, keeping the pane it left', () => {
  const verdict = paneVerdict(record(), [pane('w32:p9M')], { connected: true });
  assert.equal(verdict.kind, 'follow');
  assert.equal(verdict.kind === 'follow' ? verdict.pane.paneId : '', 'w32:p9M');
  assert.equal(verdict.kind === 'follow' ? verdict.from : '', 'w9F:p1');
});

test('a session herdr reports in the pane the record names stays as it is', () => {
  assert.deepEqual(paneVerdict(record(), [pane('w9F:p1')], { connected: true }), { kind: 'keep', why: 'the record names pane w9F:p1' });
});

test('a pi session file in the pane counts as the session whose id it ends in', () => {
  const verdict = paneVerdict(record({ harness: 'pi', session: 'abc123' }), [pane('w32:p9M', '/home/x/.pi/sessions/abc123.jsonl')], { connected: false });
  assert.equal(verdict.kind, 'follow');
});

test('a session herdr lists in no pane has ended once no connection is open for it', () => {
  assert.deepEqual(paneVerdict(record({ workspaceId: 'w9F' }), [], { connected: false }), { kind: 'end', pane: 'w9F:p1', workspaceId: 'w9F' });
});

test('a connected session herdr has not reported yet is not read as ended', () => {
  assert.equal(paneVerdict(record(), [], { connected: true }).kind, 'keep');
});

test('a pane the record already says closed is not written twice', () => {
  assert.equal(paneVerdict(record({ paneEnd: { pane: 'w9F:p1', how: 'missing', at: AT } }), [], { connected: false }).kind, 'keep');
});

test('a failed restart, a crossing and a tombstone are each another act to write', () => {
  const failed = record({ restartFailed: { at: AT, oldPane: 'w9F:p1', session: SESSION, error: 'herdr refused', reopen: 'bellwether resume session' } });
  assert.equal(paneVerdict(failed, [], { connected: false }).kind, 'keep');
  assert.equal(paneVerdict(record({ crossing: { stage: 'copied', from: 'here', to: 'box', at: AT } }), [pane('w32:p9M')], { connected: false }).kind, 'keep');
  assert.equal(paneVerdict(record({ releasedAt: AT, releasedTo: 'box' }), [pane('w32:p9M')], { connected: false }).kind, 'keep');
});

test('a record with no pane is left alone, since there is nothing to follow from or to end', () => {
  const verdict = paneVerdict(record({ paneId: undefined }), [], { connected: false });
  assert.deepEqual(verdict, { kind: 'keep', why: 'the record names no pane' });
});

test('a hello that still reports the pane the record left keeps the pane herdr reported', () => {
  const followed = record({ paneId: 'w32:p9M', paneFollowed: { from: 'w9F:p1', to: 'w32:p9M', at: AT } });
  assert.equal(helloKeepsFollowed(followed, { paneId: 'w9F:p1' }), true);
  assert.equal(helloKeepsFollowed(followed, { paneId: 'w32:p9M' }), false, 'a hello from the pane the record names writes it again');
  assert.equal(helloKeepsFollowed(followed, {}), false);
  assert.equal(helloKeepsFollowed(record(), { paneId: 'w9F:p1' }), false, 'a record that never followed takes its hello');
});

test('a pane that closed after a restart reported keeping it is named as such, and a later close is not', () => {
  // A restart that keeps its pane still ends if the harness leaves afterwards
  // (2026-12-07: three pi restarts kept their pane, and the pane closed).
  const at = '2026-12-07T22:00:00.000Z';
  const kept = { paneId: 'w1:p1', restartedAt: at, paneEnd: { pane: 'w1:p1', how: 'closed' as const, at: '2026-12-07T22:01:00.000Z' } };
  assert.equal(closedAfterKeptRestart(kept), true);
  assert.equal(closedAfterKeptRestart({ ...kept, paneEnd: { pane: 'w1:p1', how: 'closed', at: '2026-12-07T23:00:00.000Z' } }), false, 'a close much later is another matter');
  assert.equal(closedAfterKeptRestart({ ...kept, restartedAt: undefined }), false, 'no restart kept it');
  assert.equal(closedAfterKeptRestart({ ...kept, paneEnd: { pane: 'w1:p2', how: 'closed', at: '2026-12-07T22:01:00.000Z' } }), false, 'another pane closed');
});
