// The turn clock folds four events from the harness's own record into what a
// run is doing: when its turn started, which calls are open, and when it last
// produced something (issue #693). A redraw is no event here, so nothing on a
// screen moves it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { transcriptActivity } from '../../src/core/transcript.ts';
import { readAppended } from '../../src/core/transcript-cursor.ts';
import { ActivityBook, EMPTY_CLOCK, activityEventFrom, foldAll, oldestCall } from '../../src/core/turn-clock.ts';

test('a call that starts stays open until its result, and its result moves the clock', () => {
  const open = foldAll(EMPTY_CLOCK, [
    { kind: 'turn-start', at: 100 },
    { kind: 'produced', at: 110 },
    { kind: 'tool-start', at: 120, id: 'c1', tool: 'bash', detail: 'npm test' },
  ]);
  assert.deepEqual(oldestCall(open), { id: 'c1', tool: 'bash', detail: 'npm test', since: 120 });
  assert.equal(open.movedAt, 120);
  const done = foldAll(open, [{ kind: 'produced', at: 300, call: 'c1' }]);
  assert.equal(oldestCall(done), undefined);
  assert.equal(done.movedAt, 300);
});

test('a turn that starts or stops leaves no call of an earlier turn open', () => {
  const left = foldAll(EMPTY_CLOCK, [{ kind: 'tool-start', at: 10, id: 'old', tool: 'bash' }]);
  assert.equal(oldestCall(foldAll(left, [{ kind: 'turn-start', at: 50 }])), undefined);
  assert.equal(oldestCall(foldAll(left, [{ kind: 'turn-stop', at: 50 }])), undefined);
});

test('a model message closes the calls of an earlier message, and keeps its own', () => {
  const clock = foldAll(EMPTY_CLOCK, [
    { kind: 'produced', at: 10, message: 'm1' },
    { kind: 'tool-start', at: 10, id: 'a', tool: 'Bash', message: 'm1' },
    { kind: 'produced', at: 11, message: 'm1' },
    { kind: 'tool-start', at: 11, id: 'b', tool: 'Read', message: 'm1' },
  ]);
  assert.deepEqual(clock.calls.map((call) => call.id), ['a', 'b']);
  // The interrupted call never got its result, and the next message moved on.
  assert.deepEqual(foldAll(clock, [{ kind: 'produced', at: 40, message: 'm2' }]).calls, []);
});

test('a call read late from a turn that already stopped opens nothing', () => {
  const stopped = foldAll(EMPTY_CLOCK, [{ kind: 'turn-stop', at: 100 }]);
  assert.equal(oldestCall(foldAll(stopped, [{ kind: 'tool-start', at: 90, id: 'late', tool: 'bash' }])), undefined);
  assert.equal(oldestCall(foldAll(stopped, [{ kind: 'tool-start', at: 110, id: 'next', tool: 'bash' }]))?.id, 'next');
});

test('an adapter event reads from its arguments, and anything else is no event', () => {
  assert.deepEqual(activityEventFrom({ event: 'tool-start', id: 'c', tool: 'bash', detail: 'ls', at: 5 }, 9), { kind: 'tool-start', at: 5, id: 'c', tool: 'bash', detail: 'ls' });
  assert.deepEqual(activityEventFrom({ event: 'produced', call: 'c' }, 9), { kind: 'produced', at: 9, call: 'c' });
  assert.deepEqual(activityEventFrom({ event: 'turn-stop', at: '1970-01-01T00:00:01.000Z' }, 9), { kind: 'turn-stop', at: 1000 });
  assert.equal(activityEventFrom({ event: 'redraw' }, 9), undefined);
  assert.equal(activityEventFrom({ event: 'tool-start' }, 9), undefined);
});

test('the book keeps one clock per run of a child', () => {
  const book = new ActivityBook();
  book.note('kid', 'w1:p1', [{ kind: 'tool-start', at: 1, id: 't', tool: 'bash' }]);
  assert.equal(book.read('kid', 'w1:p2'), undefined, 'another pane is another run');
  assert.equal(oldestCall(book.read('kid', 'w1:p1'))?.id, 't');
  // The child moved to another pane: its clock there starts afresh.
  book.note('kid', 'w1:p2', [{ kind: 'turn-start', at: 2 }]);
  assert.deepEqual(book.read('kid', 'w1:p2'), { turnStartedAt: 2, movedAt: 2, calls: [] });
  assert.equal(book.read('kid', 'w1:p1'), undefined);
  book.forget('kid');
  assert.equal(book.read('kid', 'w1:p2'), undefined);
});

test('Claude Code and pi transcripts give the same events', () => {
  const claude = [
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T00:00:00.000Z', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'jobs attach 4' } }] } }),
    JSON.stringify({ type: 'attachment', timestamp: '2026-12-01T00:00:01.000Z', attachment: { type: 'hook' } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, timestamp: '2026-12-01T00:00:02.000Z', message: { id: 'msg_s', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_s', name: 'Read', input: {} }] } }),
    JSON.stringify({ type: 'user', timestamp: '2026-12-01T00:00:03.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }] } }),
  ];
  const at = Date.parse('2026-12-01T00:00:00.000Z');
  assert.deepEqual(transcriptActivity(claude, 0), [
    { kind: 'produced', at, message: 'msg_1' },
    { kind: 'tool-start', at, id: 'toolu_1', tool: 'Bash', detail: 'jobs attach 4', message: 'msg_1' },
    { kind: 'produced', at: at + 3000, call: 'toolu_1' },
  ]);
  const pi = [
    JSON.stringify({ type: 'message', timestamp: '2026-12-01T00:00:00.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'sleep 1' } }] } }),
    JSON.stringify({ type: 'custom', customType: 'cpu-sample', data: {} }),
    JSON.stringify({ type: 'message', timestamp: '2026-12-01T00:00:05.000Z', message: { role: 'toolResult', toolCallId: 'call_1' } }),
  ];
  assert.deepEqual(transcriptActivity(pi, 0), [
    { kind: 'produced', at },
    { kind: 'tool-start', at, id: 'call_1', tool: 'bash', detail: 'sleep 1' },
    { kind: 'produced', at: at + 5000, call: 'call_1' },
  ]);
});

test('the cursor reads each whole line once, and a first look starts at the tail', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-cursor-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, `${'x'.repeat(50)}\n{"a":1}\n{"b":2}\n`);
  const first = readAppended(file, undefined, { tail: 12 });
  assert.deepEqual(first?.lines, ['{"b":2}'], 'the tail starts inside a line, which is skipped');
  fs.appendFileSync(file, '{"c":3}\n{"d":');
  const second = readAppended(file, first?.cursor);
  assert.deepEqual(second?.lines, ['{"c":3}'], 'a half-written line waits');
  assert.equal(second?.grew, 13);
  fs.appendFileSync(file, '4}\n');
  assert.deepEqual(readAppended(file, second?.cursor)?.lines, ['{"d":4}']);
  // A file put in the place of the old one starts again from its tail.
  fs.rmSync(file);
  fs.writeFileSync(file, '{"e":5}\n');
  assert.deepEqual(readAppended(file, second?.cursor)?.lines, ['{"e":5}']);
  assert.equal(readAppended(path.join(dir, 'missing.jsonl'), undefined), undefined);
});

test('readAppended says how many bytes each look read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-cursor-bytes-'));
  try {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, 'one\ntwo\n');
    const first = readAppended(file, undefined);
    assert.equal(first?.read, 8);
    fs.appendFileSync(file, 'three\npart');
    const second = readAppended(file, first?.cursor);
    // The look reads every byte appended, and keeps the partial line for the next one.
    assert.equal(second?.read, 10);
    assert.deepEqual(second?.lines, ['three']);
    const third = readAppended(file, second?.cursor);
    assert.equal(third?.read, 4);
    assert.deepEqual(third?.lines, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
