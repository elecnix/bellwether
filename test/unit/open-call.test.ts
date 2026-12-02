// Tier 1: the tool call a session is inside, read from its transcript (issue
// #592). A harness writes a call when it starts and the call's result when it
// ends, so a call in the newest assistant message with no result after it is
// one the child still runs. The watcher reads it before it calls a quiet child
// stuck: the quiet is the command's, not a frozen turn.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { backgroundWorkIn, openCallIn } from '../../src/core/transcript.ts';

const AT = '2026-12-02T15:20:52.562Z';

function scratch(t: test.TestContext): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-open-call-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function transcript(root: string, lines: unknown[]): string {
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return file;
}

/** A Claude Code assistant line: one content block of message `message`. */
function claudeCall(message: string, id: string, name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}): unknown {
  return { type: 'assistant', isSidechain: false, timestamp: AT, message: { id: message, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] }, ...extra };
}

function claudeResult(id: string): unknown {
  return { type: 'user', isSidechain: false, timestamp: AT, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'finished' }] } };
}

function claudeText(message: string, text: string): unknown {
  return { type: 'assistant', isSidechain: false, timestamp: AT, message: { id: message, role: 'assistant', content: [{ type: 'text', text }] } };
}

/** A pi assistant message that makes calls, and the result pi writes for one. */
function piCall(id: string, command: string): unknown {
  return { type: 'message', timestamp: AT, message: { role: 'assistant', content: [{ type: 'thinking', thinking: '' }, { type: 'toolCall', id, name: 'bash', arguments: { command } }] } };
}

function piResult(id: string): unknown {
  return { type: 'message', timestamp: AT, message: { role: 'toolResult', toolCallId: id, toolName: 'bash', content: [{ type: 'text', text: 'finished' }] } };
}

test('a Claude Code call with no result is the call the session is inside, named by its command', (t) => {
  const file = transcript(scratch(t), [claudeText('msg_1', 'Waiting three minutes'), claudeCall('msg_1', 'toolu_1', 'Bash', { command: "bash -c 'sleep 180; echo finished'", description: 'Wait' })]);
  assert.deepEqual(openCallIn(file), { id: 'toolu_1', tool: 'Bash', detail: "bash -c 'sleep 180; echo finished'", since: AT });
});

test('a call whose result landed is no longer open', (t) => {
  const file = transcript(scratch(t), [claudeCall('msg_1', 'toolu_1', 'Bash', { command: 'npm test' }), claudeResult('toolu_1')]);
  assert.equal(openCallIn(file), undefined);
});

test('entries a harness writes beside the conversation do not hide an open call', (t) => {
  const file = transcript(scratch(t), [claudeCall('msg_1', 'toolu_1', 'Bash', { command: 'npm test' }), { type: 'system', timestamp: AT }, { type: 'queue-operation', timestamp: AT }, { type: 'custom', customType: 'cpu-sample' }]);
  assert.equal(openCallIn(file)?.id, 'toolu_1');
});

test('of two calls made together, the one still without a result is open', (t) => {
  const file = transcript(scratch(t), [claudeCall('msg_1', 'toolu_1', 'Bash', { command: 'npm run build' }), claudeCall('msg_1', 'toolu_2', 'Read', { file_path: '/tmp/example.txt' }), claudeResult('toolu_2')]);
  assert.equal(openCallIn(file)?.id, 'toolu_1');
});

test('an older call the harness never answered is not open once a newer message follows it', (t) => {
  const file = transcript(scratch(t), [claudeCall('msg_1', 'toolu_1', 'Bash', { command: 'npm test' }), claudeText('msg_2', 'Moving on.')]);
  assert.equal(openCallIn(file), undefined);
});

test("a subagent's call is not the session's own", (t) => {
  const file = transcript(scratch(t), [claudeCall('msg_1', 'toolu_1', 'Bash', { command: 'npm test' }), claudeResult('toolu_1'), claudeCall('msg_9', 'toolu_9', 'Bash', { command: 'sleep 600' }, { isSidechain: true })]);
  assert.equal(openCallIn(file), undefined);
});

test('a pi call with no result is open, and its result closes it', (t) => {
  const root = scratch(t);
  assert.deepEqual(openCallIn(transcript(root, [piResult('call_0'), piCall('call_1', 'npm test')])), { id: 'call_1', tool: 'bash', detail: 'npm test', since: AT });
  assert.equal(openCallIn(transcript(root, [piCall('call_1', 'npm test'), piResult('call_1')])), undefined);
});

test('a long command is named on one shortened line', (t) => {
  const command = `printf 'a\\n'\n${'x'.repeat(400)}`;
  const detail = openCallIn(transcript(scratch(t), [piCall('call_1', command)]))?.detail ?? '';
  assert.ok(!detail.includes('\n'), detail);
  assert.ok(detail.length <= 160, `${detail.length} characters`);
  assert.ok(detail.endsWith('…'), detail);
});

test('an unreadable transcript names no call, and the background read over the same file still answers', (t) => {
  const root = scratch(t);
  assert.equal(openCallIn(path.join(root, 'no-such-session.jsonl')), undefined);
  const file = transcript(root, [claudeCall('msg_1', 'toolu_1', 'Bash', { command: 'npm test', run_in_background: true }), { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Command running in background with ID: bash_x1. Output is being written to: /tmp/example/bash_x1.output.' }] } }]);
  assert.equal(openCallIn(file), undefined, 'a call that put its work in the background has returned');
  assert.deepEqual(backgroundWorkIn(file), ['bash_x1']);
});
