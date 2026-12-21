// AGENTS.md has a byte budget, so a change that adds text has to remove or move
// text first. Tier 1: the check is a pure function of the file's text, and the
// over-budget case runs on a copy in a temporary directory, never on the real file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AGENTS_BUDGET_BYTES, checkAgentsBudget } from '../../scripts/agents-budget.ts';

const root = path.resolve(import.meta.dirname, '../..');

test('AGENTS.md is within its byte budget', () => {
  const text = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  const result = checkAgentsBudget(text);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.bytes, Buffer.byteLength(text, 'utf8'));
});

test('a file one byte over the budget fails, and says to move text out', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-budget-'));
  try {
    const copy = path.join(scratch, 'AGENTS.md');
    const text = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    fs.writeFileSync(copy, text + 'x'.repeat(AGENTS_BUDGET_BYTES - Buffer.byteLength(text, 'utf8') + 1));
    const result = checkAgentsBudget(fs.readFileSync(copy, 'utf8'));
    assert.equal(result.ok, false);
    assert.equal(result.bytes, AGENTS_BUDGET_BYTES + 1);
    assert.match(result.message, /remove or move/);
    assert.match(result.message, /docs\//);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('the budget is the size AGENTS.md had when the budget was set', () => {
  assert.equal(AGENTS_BUDGET_BYTES, 85613);
});
