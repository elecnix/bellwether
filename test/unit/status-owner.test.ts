// Tier 1: a status herdr reports reaches a child's record only through the
// classifier (issue #481). src/core/incarnation.ts owns the field and
// statusSeen is its one transition, so this gate counts who calls statusSeen.
// In src/core/watcher.ts that is settleRecord alone. observeStatus seeds the
// child's classifier state from the record and keeps the status in memory,
// and settleRecord writes it after the pass's offer, so a turn that ends
// before the watcher holds a state is a transition the classifier sees, and a
// daemon that stops before the write leaves the record as it was (#772). Elsewhere only the writers below may call it, each for the reason it
// gives. These cases fail on a new caller, or on a second call in the watcher.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ROOT, codeOnly } from '../fixtures/field-owner.ts';

const WATCHER = 'src/core/watcher.ts';
const DEFINED_IN = 'src/core/incarnation.ts';

/** The callers outside the watcher, with how many calls each makes and why it may. */
const OUTSIDE_THE_WATCHER: Record<string, { calls: number; reason: string }> = {
  'src/core/spawn.ts': { calls: 2, reason: "a spawn writes the first status of the run it starts, while startingUntil keeps the watcher away from the child, so no classifier state exists for that run yet" },
  'src/core/resume.ts': { calls: 1, reason: 'a resume writes the first status of the run it starts in the pane, and the incarnation it opens clears the state the watcher held for the last run' },
  'src/core/teleport.ts': { calls: 1, reason: "a deferred teleport records the turn end its own wait saw, on a run about to end on this machine; the crossing tells the parent itself, so no notice is owed through the classifier" },
};

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const relative = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(relative));
    else if (entry.name.endsWith('.ts')) out.push(relative);
  }
  return out;
}

/** The offsets of each call to statusSeen in a file's code, past comments and strings. */
function calls(code: string): number[] {
  return [...code.matchAll(/\bstatusSeen\s*\(/g)].map((match) => match.index ?? 0).filter((index) => !/function\s+$/.test(code.slice(Math.max(0, index - 20), index)));
}

/** The body of a method, from its signature to the closing brace at its own indentation. */
function methodBody(code: string, name: string): { start: number; end: number } {
  const start = code.search(new RegExp(`\\n  private ${name}\\(`));
  assert.ok(start >= 0, `${WATCHER} has no method ${name}`);
  const end = code.indexOf('\n  }\n', start);
  return { start, end };
}

test('the scan counts a call, and skips the definition, a comment and a string', () => {
  assert.equal(calls(codeOnly('statusSeen(entry, status);')).length, 1);
  assert.equal(calls(codeOnly('if (statusSeen(entry, s)) statusChanged(entry, at);')).length, 1);
  assert.equal(calls(codeOnly('export function statusSeen(record: ChildRecord, status: AgentStatus): boolean {')).length, 0);
  assert.equal(calls(codeOnly('// statusSeen(entry, status);\nconst text = "statusSeen(x)";')).length, 0);
});

test('in the watcher, only settleRecord writes a status to the record', () => {
  const code = codeOnly(fs.readFileSync(path.join(ROOT, WATCHER), 'utf8'));
  const body = methodBody(code, 'settleRecord');
  const outside = calls(code).filter((index) => index < body.start || index > body.end);
  const lines = outside.map((index) => `${WATCHER}:${code.slice(0, index).split('\n').length}`);
  assert.deepEqual(lines, [], 'a status written here skips the classifier and the offer: hand it to observeStatus, and settleRecord writes it after the pass');
  assert.equal(calls(code).length, 1, 'settleRecord writes the status once');
});

test('outside the watcher, only the writers named here call statusSeen, each as often as it says', () => {
  const found: Record<string, number> = {};
  for (const file of [...sources('src'), ...sources('bin')]) {
    if (file === WATCHER || file === DEFINED_IN) continue;
    const count = calls(codeOnly(fs.readFileSync(path.join(ROOT, file), 'utf8'))).length;
    if (count) found[file] = count;
  }
  const expected = Object.fromEntries(Object.entries(OUTSIDE_THE_WATCHER).map(([file, { calls: count }]) => [file, count]));
  assert.deepEqual(found, expected, 'a new caller writes a status the classifier never sees: route it through the watcher, or name it here with its reason');
});
