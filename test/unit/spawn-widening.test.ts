// Tier 1: the check a spawn or a resume runs on the arguments it was given.
// A session hands a child no permission its own launch line does not carry,
// by the rule a parent's widening restart follows (src/core/launch-args.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import { givenArgsRefusal } from '../../src/core/launch-args.ts';

const refusal = (line: string[] | undefined, args: string[], kind = 'claude', before: string[] = []) =>
  givenArgsRefusal('worker was not started:', { kind, ...(line ? { line } : {}) }, 'claude', before, [...before, ...args]);

test('a bare spawner gives no widening flag, and the refusal names each one', () => {
  const said = refusal(['claude'], ['--dangerously-skip-permissions', '--add-dir', '/work/other']);
  assert.match(said ?? '', /^worker was not started: args would widen what it may do without asking \(--dangerously-skip-permissions, --add-dir \/work\/other\)/);
  assert.match(said ?? '', /this session's own launch line/);
});

test('a spawner that holds the flag passes it on', () => {
  assert.equal(refusal(['claude', '--dangerously-skip-permissions'], ['--dangerously-skip-permissions']), undefined);
  assert.equal(refusal(['claude', '--permission-mode=bypassPermissions'], ['--permission-mode', 'acceptEdits']), undefined);
});

test('a list flag needs the same flag on the spawner line', () => {
  assert.match(refusal(['claude', '--dangerously-skip-permissions'], ['--add-dir', '/x']) ?? '', /does not carry --add-dir/);
});

test('narrowing and unrelated arguments pass', () => {
  assert.equal(refusal(['claude'], ['--permission-mode', 'plan', '--verbose']), undefined);
  assert.equal(refusal([], ['--verbose']), undefined);
});

test('the value the harness takes is the last one on the line', () => {
  assert.match(refusal(['claude'], ['--permission-mode', 'plan', '--permission-mode', 'bypassPermissions']) ?? '', /--permission-mode bypassPermissions/);
  assert.equal(refusal(['claude'], ['--permission-mode', 'bypassPermissions', '--permission-mode', 'plan']), undefined);
  assert.match(refusal(['claude', '--permission-mode', 'bypassPermissions', '--permission-mode', 'plan'], ['--permission-mode', 'auto']) ?? '', /auto/);
});

test('the other spelling of a flag widens as the first does', () => {
  assert.match(refusal(['claude'], ['--allowed-tools', 'Bash']) ?? '', /--allowedTools Bash/);
  assert.equal(refusal(['claude', '--allowedTools', 'Read'], ['--allowed-tools', 'Read']), undefined);
});

test('a resume is judged on what it adds to the plan', () => {
  assert.equal(refusal(['claude'], ['--verbose'], 'claude', ['--dangerously-skip-permissions']), undefined);
  assert.match(refusal(['claude'], ['--permission-mode', 'bypassPermissions'], 'claude', ['--permission-mode', 'plan']) ?? '', /bypassPermissions/);
});

test('a spawner of a harness with no widening flag limits none', () => {
  assert.equal(refusal(['pi'], ['--dangerously-skip-permissions'], 'pi'), undefined);
});
