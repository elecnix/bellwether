// Tier 1: the work a session still runs in the background, and the keys a
// restart may use to keep it (issue #573). A restart that quits a Claude Code
// session with background work meets a question whose middle option detaches
// that work and whose first option stops it, so the count comes from what the
// session reports, and the answer goes by the option's label and never by its
// position.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { keepKey, listedRows } from '../../src/core/startup-dialogs.ts';
import { backgroundWorkIn, sessionWorkIn } from '../../src/core/transcript.ts';
import { liveBackground } from '../../src/core/pane-reuse.ts';
import { backgroundWorkQuestion } from '../fixtures/claude-screens.ts';

const ASKS = /Background work is running/u;

function scratch(t: test.TestContext): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-background-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** The line Claude Code writes when a background shell starts, as its tool result carries it. */
function started(id: string): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: `Command running in background with ID: ${id}. Output is being written to: /tmp/claude-1000/example/tasks/${id}.output.` }] } });
}

/** The line a subagent launched in the background leaves, which names the id its report uses. */
function agentStarted(id: string): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: `Async agent launched successfully.\nagentId: ${id} (internal ID - do not mention to user.)` }] } });
}

/** The notification Claude Code queues when a task ends, whichever line carries it. */
function finished(id: string): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>` } });
}

function transcript(root: string, lines: string[]): string {
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, lines.join('\n'));
  return file;
}

test('the tasks a session still runs are the ones it started and never reported finished', (t) => {
  const file = transcript(scratch(t), [started('bash_x1'), finished('bash_x0'), agentStarted('agent_x1'), started('bash_x2'), finished('bash_x2')]);
  assert.deepEqual(backgroundWorkIn(file)?.sort(), ['agent_x1', 'bash_x1']);
});

test('a session with nothing in the background reports none, and a missing transcript reports nothing at all', (t) => {
  const root = scratch(t);
  assert.deepEqual(backgroundWorkIn(transcript(root, [started('bash_x1'), finished('bash_x1')])), []);
  assert.equal(backgroundWorkIn(path.join(root, 'no-such-session.jsonl')), undefined, 'an unreadable transcript never reads as a session with nothing running');
});

test('the question offers Stay last, and the answer is its digit rather than the marked first option', () => {
  const screen = backgroundWorkQuestion(2);
  assert.equal(keepKey(screen, 'Stay', ASKS), '3');
  assert.deepEqual(listedRows(screen, ASKS)?.rows.length, 2, 'the question names two tasks');
});

test('a question whose detaching option is selected first is still answered by label', () => {
  const screen = backgroundWorkQuestion(2, { detachFirst: true });
  // The marker starts on "Move to background and exit", so Enter, or the digit
  // of the marked line, would detach the work.
  assert.equal(keepKey(screen, 'Stay', ASKS), '3');
});

test('a question whose selection cannot be read is answered with Escape, never with a guess', () => {
  const twoMarked = backgroundWorkQuestion(2).replace('   3. Stay', ' ❯ 3. Stay');
  assert.equal(keepKey(twoMarked, 'Stay', ASKS), 'Escape');
  assert.equal(keepKey('no dialog here', 'Stay', ASKS), 'Escape');
});

test('the count adds the rows the question had no room to draw', () => {
  const screen = backgroundWorkQuestion(3);
  const lines = screen.split('\n');
  const options = lines.findIndex((line) => /1\. Exit and stop tasks/u.test(line));
  // A dialog dims the summary of the rows it left out, so it is text on the
  // pane and no content on the screen.
  const plain = [...lines.slice(0, options), '  4 items', ...lines.slice(options)].join('\n');
  const content = [...lines.slice(0, options), '         ', ...lines.slice(options)].join('\n');
  assert.deepEqual(listedRows({ plain, content }, ASKS), { rows: lines.slice(3, options).filter((line) => line.trim()).map((line) => line.trim()), hidden: 4 });
});

test('a shell task and a background agent are told apart, because only a shell task leaves a process to check', (t) => {
  const work = sessionWorkIn(transcript(scratch(t), [started('bash_x1'), agentStarted('agent_x1'), finished('bash_x2')]));
  assert.deepEqual(work?.shellBackground, ['bash_x1']);
  assert.deepEqual(work?.agentBackground, ['agent_x1']);
  assert.deepEqual(work?.background.sort(), ['agent_x1', 'bash_x1']);
});

test('a killed shell task leaves its start marker forever, and the process tree is what ends it', (t) => {
  // The case a person met on 2026-12-04: a session whose transcript carried 55
  // start markers with no end, because each task had been killed or stopped by
  // killing its process, so every later restart refused over work that was gone.
  const lines = Array.from({ length: 55 }, (_, index) => started(`bash_killed_${index}`));
  lines.push(agentStarted('agent_live'));
  const work = sessionWorkIn(transcript(scratch(t), lines));
  assert.equal(work?.shellBackground.length, 55);
  assert.equal(liveBackground(work!, []), 1, 'with no job in the process tree, only the agent counts');
  assert.equal(liveBackground(work!, [{ pid: 7, command: 'npm test' }]), 56, 'a job the tree shows keeps the transcript count as it stands');
  assert.equal(liveBackground(work!, { unknown: 'herdr did not report the pane' }), 56, 'an unreadable tree keeps the transcript count as it stands');
});

test('a shell task whose process still runs keeps its place in the count', (t) => {
  const work = sessionWorkIn(transcript(scratch(t), [started('bash_x1'), started('bash_x2')]));
  assert.equal(liveBackground(work!, [{ pid: 7, command: 'gh monitor 12 --until merged' }]), 2);
});
