// Tier 1: a workflow's records have one writer (docs/design/workflows.md, "The
// journal"). The fields that say who holds a parent record, what a workflow
// may spend, how it stops and how it ended, and each journal entry's place
// and result, are written only in src/core/workflows.ts, through its
// transitions. These cases fail on a write anywhere else. The typecheck holds
// the other half: WorkflowRecord and JournalEntry declare each field
// readonly, and so does ParentRecord for `holder` and `workflowId`.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { WORKFLOW_FIELD_NAMES } from '../../src/core/workflows.ts';
import { ownerScanner } from '../fixtures/field-owner.ts';

const OWNER = path.join('src', 'core', 'workflows.ts');

/** Writes of a field of the same name on another kind of object, keyed by file and receiver. */
const NOT_A_WORKFLOW: Record<string, string> = {
  'src/core/child-lock.ts this': 'the process that holds a child lock, on the busy error, not a parent record\'s holder',
  'src/daemon/already-running.ts this': 'the daemon that holds the home, on the refusal, not a parent record\'s holder',
  'src/core/config-lock.ts this': 'the process that holds a config document\'s lock, on the ConfigLockHeld error, not a parent record\'s holder',
  'src/core/holder.ts this': 'the workflow a NotASession refusal names, on the error, not a parent record',
};

const SCANNER = ownerScanner({ owner: OWNER, fields: WORKFLOW_FIELD_NAMES, notMine: NOT_A_WORKFLOW, literalTypes: ['WorkflowRecord', 'JournalEntry', 'WorkflowEnd', 'WorkflowStopRequest', 'RunnerCrash'] });

test('the scan flags each way a module could write a workflow field without the owner', () => {
  const rules = (source: string): string[] => SCANNER.scanSource('src/daemon/example.ts', source).map((finding) => finding.rule);
  assert.deepEqual(rules("record.holder = 'workflow';"), ['write'], 'only the owner makes a record a workflow\'s');
  assert.deepEqual(rules("record.workflowId = id;"), ['write']);
  assert.deepEqual(rules("record.end = { at, outcome: 'done' };"), ['write'], 'the end is one write of the owner\'s');
  assert.deepEqual(rules('delete record.stopRequest;'), ['write']);
  assert.deepEqual(rules("Object.assign(record, { runnerCrashes: [] });"), ['assign']);
  assert.deepEqual(rules("const next: WorkflowRecord = { ...record, budget };"), ['literal']);
  assert.deepEqual(rules("const entry: JournalEntry = { type: 'settle', at, place, result };"), ['literal'], 'a journal entry too');
});

test('the scan leaves reads and the owner alone', () => {
  const rules = (source: string, file = 'src/daemon/example.ts'): string[] => SCANNER.scanSource(file, source).map((finding) => finding.rule);
  assert.deepEqual(rules("if (record.holder === 'workflow') skip();"), []);
  assert.deepEqual(rules("record.end = end;", OWNER), []);
});

test('no file but src/core/workflows.ts writes a workflow field', () => {
  assert.deepEqual(
    SCANNER.scanAll().map((finding) => `${finding.file}:${finding.line} ${finding.rule}: ${finding.text}`),
    [],
    'call a transition in src/core/workflows.ts instead. A field of the same name on another kind of object goes in NOT_A_WORKFLOW with the reason.',
  );
});

test('every exemption still names a write the scan would otherwise flag', () => {
  assert.deepEqual(SCANNER.staleExemptions(), [], 'these exemptions no longer name a workflow write, so remove them');
});
