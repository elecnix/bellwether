// Tier 1: the plugin/1 plugin protocol (docs/design/watch-plugins.md, "The
// plugin protocol"): NDJSON both ways, 64 KiB per frame, a closed set of
// frame types, and the 32-event window a plugin waits on.
import assert from 'node:assert/strict';
import test from 'node:test';
import { FRAME_MAX_BYTES, FrameError, FrameSplitter, INFLIGHT_WINDOW, InflightWindow, formatDaemonFrame, lineEvent, parsePluginFrame } from '../../src/core/watch-protocol.ts';

test('a splitter yields whole lines across chunks and keeps a partial one for the next', () => {
  const splitter = new FrameSplitter();
  assert.deepEqual(splitter.push(Buffer.from('{"type":"heart')), { lines: [], oversize: 0 });
  assert.deepEqual(splitter.push(Buffer.from('beat"}\n{"type":"heartbeat"}\n{"a"')), { lines: ['{"type":"heartbeat"}', '{"type":"heartbeat"}'], oversize: 0 });
  assert.deepEqual(splitter.push(Buffer.from(':1}\n')), { lines: ['{"a":1}'], oversize: 0 });
});

test('a frame over 64 KiB is dropped whole, and the line after it reads', () => {
  const splitter = new FrameSplitter();
  const big = 'x'.repeat(FRAME_MAX_BYTES + 10);
  assert.equal(FRAME_MAX_BYTES, 64 * 1024);
  const first = splitter.push(Buffer.from(big.slice(0, 40_000)));
  assert.deepEqual(first, { lines: [], oversize: 0 }, 'nothing is known yet');
  const second = splitter.push(Buffer.from(`${big.slice(40_000)}\n{"type":"heartbeat"}\n`));
  assert.deepEqual(second, { lines: ['{"type":"heartbeat"}'], oversize: 1 }, 'the oversize line is counted and skipped, never buffered whole');
});

test('each plugin frame type parses, with its fields checked', () => {
  assert.deepEqual(parsePluginFrame('{"type":"event","id":"e1","cursor":{"ts":"1"},"at":"2026-01-01T00:00:00Z","kind":"dm","text":"hi","meta":{"chat_id":"C0EXAMPLE"},"coalesce":"k","files":["a.txt"]}'), {
    type: 'event',
    id: 'e1',
    cursor: { ts: '1' },
    hasCursor: true,
    at: '2026-01-01T00:00:00.000Z',
    kind: 'dm',
    text: 'hi',
    meta: { chat_id: 'C0EXAMPLE' },
    coalesce: 'k',
    files: ['a.txt'],
  });
  assert.deepEqual(parsePluginFrame('{"type":"cursor","cursor":5}'), { type: 'cursor', cursor: 5 });
  assert.deepEqual(parsePluginFrame('{"type":"status","status":"waiting","reason":"another process holds the lock"}'), { type: 'status', status: 'waiting', reason: 'another process holds the lock' });
  assert.deepEqual(parsePluginFrame('{"type":"heartbeat"}'), { type: 'heartbeat' });
  assert.deepEqual(parsePluginFrame('{"type":"result","request":"r1","ok":true,"text":"posted"}'), { type: 'result', request: 'r1', ok: true, text: 'posted' });
  assert.deepEqual(parsePluginFrame('{"type":"done","reason":"merged"}'), { type: 'done', reason: 'merged' });
});

test('a frame that is not JSON, of an unknown type, or missing a field is refused by name', () => {
  const code = (line: string): string => {
    try {
      parsePluginFrame(line);
    } catch (error) {
      assert.ok(error instanceof FrameError);
      return error.code;
    }
    return 'accepted';
  };
  assert.equal(code('not json'), 'invalid_json');
  assert.equal(code('[1,2]'), 'not_an_object');
  assert.equal(code('{"type":"exec","command":"rm"}'), 'unknown_type');
  assert.equal(code('{"type":"event","id":"","at":"2026-01-01T00:00:00Z","kind":"k","text":"t"}'), 'bad_field');
  assert.equal(code('{"type":"event","id":"e1","at":"yesterday","kind":"k","text":"t"}'), 'bad_field');
  assert.equal(code('{"type":"event","id":"e1","at":"2026-01-01T00:00:00Z","kind":"k","text":5}'), 'bad_field');
  assert.equal(code('{"type":"status","status":"fine"}'), 'bad_field');
  assert.equal(code('{"type":"event","id":"e1","at":"2026-01-01T00:00:00Z","kind":"k","text":"t","files":["../x"]}'), 'bad_field');
});

test('the window holds 32 events without an ack, and an ack frees one place', () => {
  assert.equal(INFLIGHT_WINDOW, 32);
  const window = new InflightWindow();
  for (let n = 0; n < 32; n += 1) assert.equal(window.add(`e${n}`), true);
  assert.equal(window.full, true);
  assert.equal(window.add('e32'), false, 'the 33rd event breaks the window');
  window.ack('e0');
  assert.equal(window.full, false);
  assert.equal(window.add('e32'), true);
});

test('a daemon frame is one line of JSON', () => {
  assert.equal(formatDaemonFrame({ type: 'ack', id: 'e1' }), '{"type":"ack","id":"e1"}\n');
  assert.equal(formatDaemonFrame({ type: 'stop' }), '{"type":"stop"}\n');
});

test('a line of a lines plugin becomes one event, and a JSON line may name its own fields', () => {
  assert.deepEqual(lineEvent('WATCHER-ERROR the query failed', { run: 'r1', n: 3, at: '2026-01-01T00:00:00.000Z', kind: 'line' }), { type: 'event', id: 'l-r1-3', at: '2026-01-01T00:00:00.000Z', kind: 'line', text: 'WATCHER-ERROR the query failed' });
  assert.deepEqual(lineEvent('{"id":"p-9","kind":"pattern","text":"new pattern"}', { run: 'r1', n: 4, at: '2026-01-01T00:00:00.000Z', kind: 'line' }), { type: 'event', id: 'p-9', at: '2026-01-01T00:00:00.000Z', kind: 'pattern', text: 'new pattern' });
  assert.equal(lineEvent('   ', { run: 'r1', n: 5, at: '2026-01-01T00:00:00.000Z', kind: 'line' }), undefined, 'a blank line is no event');
});

test('a resume-request carries by: person and nothing else in by, and the host a start names (issue #596, #861)', () => {
  assert.deepEqual(parsePluginFrame(JSON.stringify({ type: 'resume-request', key: 'c1:a1', to: 'session:x', text: 'yes', card: 'c1', by: 'person', host: 'example-self' })), { type: 'resume-request', key: 'c1:a1', to: 'session:x', text: 'yes', card: 'c1', by: 'person', host: 'example-self' });
  assert.deepEqual(parsePluginFrame(JSON.stringify({ type: 'resume-request', key: 'c1:a1', to: 'session:x', text: 'yes', card: 'c1', by: 'person' })), { type: 'resume-request', key: 'c1:a1', to: 'session:x', text: 'yes', card: 'c1', by: 'person' });
  assert.deepEqual(parsePluginFrame(JSON.stringify({ type: 'resume-request', key: 'c1:a1', to: 'session:x', text: 'yes' })), { type: 'resume-request', key: 'c1:a1', to: 'session:x', text: 'yes' });
  assert.throws(() => parsePluginFrame(JSON.stringify({ type: 'resume-request', key: 'c1:a1', to: 'session:x', text: 'yes', by: 'agent' })), /by is person or absent/);
});

test('a resume-request carries the time its plugin took it in UTC, and drops a value that is no time (issue #971)', () => {
  const frame = (asked: unknown) => parsePluginFrame(JSON.stringify({ type: 'resume-request', key: 'c1:a1', to: 'session:x', text: '', asked })) as { asked?: string };
  assert.equal(frame('2026-01-01T12:00:00+02:00').asked, '2026-01-01T10:00:00.000Z');
  assert.equal('asked' in frame('example'), false);
  assert.equal('asked' in frame(5), false);
});
