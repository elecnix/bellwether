// Tier 1: the launch line of a pi child. pi 1.6 asks `Trust project folder?`
// before `session_start` when the folder, or one above it, holds
// `.agents/skills` or project pi settings, and its Bellwether extension
// connects only at `session_start`, so an unanswered question is a child that
// never reaches its daemon (issue #508). The flag goes on a child Bellwether
// started, and never on one it adopted, whose session and pane are the person's.
import assert from 'node:assert/strict';
import test from 'node:test';
import { pi } from '../../src/core/harnesses/pi.ts';

const files = { piExtension: '/package/extensions/pi.js' };
const launched = ['-e', '/package/extensions/pi.js'];

test('a pi child Bellwether starts approves its folder, so pi asks nothing before its extension connects', () => {
  assert.deepEqual(pi.launchArgs({ files }), [...launched, '--approve'], 'a spawn');
  assert.deepEqual(pi.launchArgs({ files, origin: 'spawn' }), [...launched, '--approve'], 'a spawn with its record');
  assert.deepEqual(pi.launchArgs({ files, origin: 'resume' }), [...launched, '--approve'], 'a child resumed under the same child id');
});

test("an adopted pi child's launch line asks nothing of the folder, because that decision is the person's", () => {
  assert.deepEqual(pi.launchArgs({ files, origin: 'adopt' }), launched);
});

test('the approval goes before the arguments that reopen a session and before the caller\'s own', () => {
  assert.deepEqual(pi.launchArgs({ files, resume: ['--session', '/sessions/one.jsonl'], extra: ['--no-approve'] }), [...launched, '--approve', '--session', '/sessions/one.jsonl', '--no-approve']);
});
