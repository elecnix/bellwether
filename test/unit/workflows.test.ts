// Tier 1: the transitions of a workflow's records (docs/design/workflows.md,
// "The journal"), against a scratch home. Each case names the invariant of
// model/Workflow.tla that its refusal keeps.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { holderOf } from '../../src/core/holder.ts';
import { workflowJournalPath } from '../../src/core/paths.ts';
import { store } from '../../src/core/store/index.ts';
import { budgetRefusal, endWorkflow, markDispatch, recordRunnerCrash, recordSpawned, removeWorkflow, replayOf, requestStop, settleStep, startWorkflow, WorkflowRefused, placeKey } from '../../src/core/workflows.ts';

const T0 = Date.parse('2026-12-10T00:00:00.000Z');

function started(id: string, budget = { maxSteps: 3, maxConcurrent: 2 }) {
  return startWorkflow(store(), { id, ownerId: 'claude-code-owner', scriptHash: 'example-hash', cwd: '/work', budget, host: 'example-host', ownerDepth: 0, now: T0 });
}

const place = (call: number, attempt = 1) => ({ call, hash: `h${call}`, attempt });

test('a start writes the record and a parent record a workflow holds, with no session', () => {
  const record = started('wf_start');
  assert.equal(record.workflowState, 'running');
  const holder = store().parent(record.holderId);
  assert.ok(holder, 'the holder record');
  assert.deepEqual(holderOf(holder), { kind: 'workflow', workflowId: 'wf_start' });
  assert.equal(holder.session, undefined);
  assert.equal(holder.harness, undefined);
  assert.equal(holder.depth, 1, 'one below its owner');
  assert.throws(() => started('wf_start'), WorkflowRefused);
});

test('a place is marked, spawned and settled once, and a replay reads it back (DispatchOnce, SettledNeverDispatched)', () => {
  started('wf_steps');
  markDispatch(store(), 'wf_steps', place(0), 'agent', T0);
  assert.throws(() => markDispatch(store(), 'wf_steps', place(0), 'agent', T0), /dispatched already/, 'DispatchOnce');
  recordSpawned(store(), 'wf_steps', place(0), 'child-1', T0);
  recordSpawned(store(), 'wf_steps', place(0), 'child-1', T0);
  assert.throws(() => recordSpawned(store(), 'wf_steps', place(0), 'child-2', T0), /spawned child-1 already/);
  assert.deepEqual(settleStep(store(), 'wf_steps', place(0), { ok: true, value: 'first' }, T0), { ok: true, value: 'first' });
  assert.deepEqual(settleStep(store(), 'wf_steps', place(0), { ok: true, value: 'late' }, T0), { ok: true, value: 'first' }, 'a late settle keeps the first result (ReplayDeterminism)');
  assert.throws(() => markDispatch(store(), 'wf_steps', place(0), 'agent', T0), /has settled/, 'SettledNeverDispatched');
  markDispatch(store(), 'wf_steps', place(0, 2), 'agent', T0);
  const replay = replayOf(store().journal('wf_steps'));
  assert.deepEqual(replay.get(placeKey(place(0)))?.settled, { ok: true, value: 'first' });
  assert.equal(replay.get(placeKey(place(0)))?.childId, 'child-1');
  assert.equal(replay.get(placeKey(place(0, 2)))?.dispatched, true, 'a retry is a new attempt');
  assert.equal(replay.get(placeKey(place(0, 2)))?.settled, undefined);
});

test('nothing spawns or settles for a place never marked (mark, spawn, record)', () => {
  started('wf_unmarked');
  assert.throws(() => recordSpawned(store(), 'wf_unmarked', place(4), 'child-x', T0), /never dispatched/);
  assert.throws(() => settleStep(store(), 'wf_unmarked', place(4), { ok: false, error: 'x' }, T0), /never dispatched/);
});

test('a stopping or ended workflow dispatches nothing, and its end is written once (EndedNoLiveStep)', () => {
  started('wf_stop');
  requestStop(store(), 'wf_stop', 'owner', 'enough', T0);
  assert.equal(store().workflow('wf_stop')?.workflowState, 'stopping');
  assert.throws(() => markDispatch(store(), 'wf_stop', place(0), 'agent', T0), /is stopping/);
  endWorkflow(store(), 'wf_stop', { outcome: 'stopped', reason: 'enough' }, T0);
  endWorkflow(store(), 'wf_stop', { outcome: 'done', result: 1 }, T0 + 1);
  assert.deepEqual(store().workflow('wf_stop')?.end, { at: new Date(T0).toISOString(), outcome: 'stopped', reason: 'enough' }, 'the first end stays');
  removeWorkflow(store(), 'wf_stop');
  assert.equal(store().workflow('wf_stop'), undefined);
  assert.equal(store().parent('workflow-wf_stop'), undefined, 'the holder goes with it');
});

test('three runner crashes of one cause in a row end the workflow, and another cause between them does not', () => {
  started('wf_crash');
  assert.equal(recordRunnerCrash(store(), 'wf_crash', { cause: 'memory' }, T0).ended, false);
  assert.equal(recordRunnerCrash(store(), 'wf_crash', { cause: 'throw' }, T0).ended, false);
  assert.equal(recordRunnerCrash(store(), 'wf_crash', { cause: 'memory' }, T0).ended, false);
  assert.equal(recordRunnerCrash(store(), 'wf_crash', { cause: 'memory' }, T0).ended, false);
  const third = recordRunnerCrash(store(), 'wf_crash', { cause: 'memory', detail: 'used 600 MiB' }, T0);
  assert.equal(third.ended, true);
  assert.equal(third.record?.end?.outcome, 'failed');
  assert.match(third.record?.end?.reason ?? '', /3 times in a row from the same cause, memory: used 600 MiB/);
});

test('the budget counts the steps a workflow started and the steps that run (WithinBudget)', () => {
  const record = started('wf_budget', { maxSteps: 2, maxConcurrent: 1 });
  assert.equal(budgetRefusal(record, store().journal('wf_budget'), 0), undefined);
  assert.match(budgetRefusal(record, store().journal('wf_budget'), 1) ?? '', /1 steps run now/);
  markDispatch(store(), 'wf_budget', place(0), 'agent', T0);
  markDispatch(store(), 'wf_budget', place(1), 'hint', T0);
  assert.equal(budgetRefusal(record, store().journal('wf_budget'), 0), undefined, 'a hint read is no step');
  markDispatch(store(), 'wf_budget', place(2), 'agent', T0);
  assert.match(budgetRefusal(record, store().journal('wf_budget'), 0) ?? '', /started 2 steps, its budget of 2/);
});

test('a journal line a crash left half written reads as nothing, and the next entry stays whole', () => {
  started('wf_torn');
  markDispatch(store(), 'wf_torn', place(0), 'agent', T0);
  fs.appendFileSync(workflowJournalPath('wf_torn'), '{"type":"settle","pla');
  markDispatch(store(), 'wf_torn', place(1), 'agent', T0);
  assert.deepEqual(store().journal('wf_torn').map((entry) => `${entry.type} ${entry.place.call}`), ['dispatch 0', 'dispatch 1']);
});
