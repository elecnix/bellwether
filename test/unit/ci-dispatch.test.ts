// A ci run that GitHub never starts ends startup_failure with no jobs, and
// GitHub refuses to re-run it. The release needs a green ci run on
// origin/main's commit, so ci.yml takes a manual dispatch: without one, only
// a new push to main could start ci on that commit again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

test('ci takes a manual dispatch, so a run GitHub never started can run again on the same commit', () => {
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  const on = workflow.slice(workflow.indexOf('\non:\n'), workflow.indexOf('\npermissions:'));
  assert.match(on, /^ {2}workflow_dispatch:\s*$/m, on);
  assert.match(on, /^ {2}push:\n {4}branches: \[main\]$/m, 'a push to main still runs ci');
});
