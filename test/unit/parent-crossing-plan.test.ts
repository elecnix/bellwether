// Tier 1: the decisions a parent session's crossing makes, read without a
// daemon, a herdr or a second machine (issues #235, #383). The order itself is
// checked in parent-crossing.test.ts; these cases hold the vocabulary the
// order is stated in.
import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyParent } from '../../src/core/registry.ts';
import { CROSS_STAGES, before, childMachines, parentCrossRefusals, reachTargets, stageIndex, unreachableRefusal } from '../../src/core/parent-crossing-plan.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';

function child(extra: Partial<ChildRecord>): ChildRecord {
  const at = new Date(Date.now() - 60_000).toISOString();
  return { id: 'c1', name: 'worker', kind: 'claude', harness: 'claude-code', paneId: 'w1:p3', host: 'local', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, ...extra };
}

function parent(extra: Partial<ParentRecord> = {}): ParentRecord {
  return { ...emptyParent('claude-code', 'sess-1', '/work', { host: 'here', paneId: 'w1:p1' }), ...extra };
}

test('the stages are the model order, and a stage comes before the ones after it', () => {
  assert.deepEqual(CROSS_STAGES, ['checked', 'copied', 'relayed', 'stopped', 'released', 'taken', 'started', 'told', 'committed']);
  assert.equal(stageIndex('released'), 4);
  assert.equal(before('copied', 'released'), true, 'the release comes after the verified copy');
  assert.equal(before('released', 'taken'), true, 'the take comes after the release');
  assert.equal(before('taken', 'released'), false);
  assert.equal(before(undefined, 'checked'), true, 'a crossing that never started is before every stage');
});

test('the reach check names every machine that runs a child, and the source when a child runs there', () => {
  const record = parent({ children: [child({ id: 'here-child', host: 'local' }), child({ id: 'far-child', host: 'box' }), child({ id: 'gone', host: 'box', exitedAt: new Date().toISOString() })] });
  assert.deepEqual(childMachines(record), [{ host: 'local', ids: ['here-child'] }, { host: 'box', ids: ['far-child'] }]);
  assert.deepEqual(reachTargets(record, 'box'), ['local'], 'the destination is left out of its own reach list');
  assert.deepEqual(reachTargets({ ...record, children: [] }, 'box'), [], 'a tree with no live child needs no reach check');
});

test('a machine the destination cannot contact refuses the move by name', () => {
  assert.equal(unreachableRefusal('box', []), undefined);
  const refusal = unreachableRefusal('box', ['faraway']);
  assert.ok(refusal?.includes('machine faraway'), 'the refusal names the machine');
  assert.ok(refusal?.includes('machine box'), 'and the machine that could not contact it');
  assert.ok(refusal?.includes('refused before anything was copied'), 'and says nothing moved');
});

test('a record another machine took, or a crossing under way, refuses a second one', () => {
  const moved = parentCrossRefusals({ parentId: 'p', record: parent({ releasedAt: '2026-11-29T01:00:00.000Z', releasedTo: 'box' }), target: 'box', cwd: '/work' });
  assert.equal(moved.length, 1);
  assert.ok(moved[0]?.includes('box'));
  const busy = parentCrossRefusals({ parentId: 'p', record: parent({ crossing: { stage: 'copied', from: 'here', at: '2026-11-29T01:00:00.000Z' } }), target: 'box', cwd: '/work' });
  assert.equal(busy.length, 1);
  assert.ok(busy[0]?.includes('under way at stage copied'));
  const noSession = parentCrossRefusals({ parentId: 'p', record: { ...parent(), session: '' }, target: 'box', cwd: '/work' });
  assert.ok(noSession.some((line) => line.includes('names no harness session')));
  assert.deepEqual(parentCrossRefusals({ parentId: 'p', record: parent(), target: 'box', cwd: '/work' }), []);
});
