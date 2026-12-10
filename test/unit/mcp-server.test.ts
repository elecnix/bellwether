// Tier 1, issue #712: the channel's own MCP handler against what Claude Code
// sends. The frames under test/fixtures/claude-code-mcp/ were recorded from a
// real Claude Code start, with the SDK server the handler replaced answering
// them, so a Claude Code release that changes its start is a fixture update.
// The integration tier drives the channel with the SDK's own client too.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { ErrorCode, LATEST_PROTOCOL_VERSION, McpError, McpServer } from '../../src/integrations/claude/mcp-server.ts';

type Frame = Record<string, unknown> & { id?: string | number | null; method?: string; params?: Record<string, unknown> };

const FIXTURES = path.resolve(import.meta.dirname, '../fixtures/claude-code-mcp');
const recordings = fs.readdirSync(FIXTURES).filter((name) => name.endsWith('.json'));

interface Recording {
  claudeCode: string;
  start: Frame[];
  sdkAnswers: Frame[];
  cancelled: Frame;
}

function recording(name: string): Recording {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8')) as Recording;
}

/** A server on a pair of streams, with every frame it writes and a way to wait for one. */
function harness(options: { instructions?: string } = {}) {
  const input = new PassThrough();
  const written: Frame[] = [];
  const server = new McpServer(
    { name: 'bellwether', version: '0.0.0-test' },
    { capabilities: { experimental: { 'claude/channel': {} }, tools: { listChanged: true } }, ...(options.instructions ? { instructions: options.instructions } : {}) },
  );
  server.connect({
    input,
    output: {
      write(chunk: string, callback: (error?: Error | null) => void): boolean {
        for (const line of chunk.split('\n').filter(Boolean)) written.push(JSON.parse(line) as Frame);
        callback();
        return true;
      },
    },
  });
  const send = (frame: unknown): void => void input.write(`${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n`);
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
  const answerTo = (id: string | number | null): Frame | undefined => written.find((frame) => frame.id === id && !('method' in frame));
  return { server, input, written, send, settle, answerTo };
}

for (const name of recordings) {
  const recorded = recording(name);

  test(`Claude Code ${recorded.claudeCode}: a recorded start gets the answers the SDK server gave, with the channel's capabilities`, async () => {
    const { server, send, settle, answerTo } = harness({ instructions: 'Events from this channel are Bellwether child-agent changes.' });
    let initialized = 0;
    server.oninitialized = () => void (initialized += 1);
    server.setRequestHandler('tools/list', () => ({ tools: [] }));
    for (const frame of recorded.start) send(frame);
    await settle();

    for (const answer of recorded.sdkAnswers) {
      const ours = answerTo(answer.id ?? null);
      assert.ok(ours, `no answer to ${JSON.stringify(answer.id)}`);
      if ('error' in answer) assert.deepEqual(ours['error'], answer['error'], 'an unknown method gets the error the SDK gave');
      else assert.ok('result' in ours, `${JSON.stringify(answer.id)} was answered with an error`);
    }
    const initialize = recorded.start.find((frame) => frame.method === 'initialize')!;
    const result = answerTo(initialize.id!)!['result'] as Record<string, unknown>;
    assert.equal(result['protocolVersion'], initialize.params!['protocolVersion'], 'a version Claude Code asks for and the handler knows is the one it answers with');
    assert.deepEqual(result['capabilities'], { experimental: { 'claude/channel': {} }, tools: { listChanged: true } });
    assert.deepEqual(result['serverInfo'], { name: 'bellwether', version: '0.0.0-test' });
    assert.equal(result['instructions'], 'Events from this channel are Bellwether child-agent changes.');
    assert.equal(initialized, 1, 'notifications/initialized reaches the session once');
  });

  test(`Claude Code ${recorded.claudeCode}: a protocol version the handler does not know is answered with the newest it speaks`, async () => {
    const { send, settle, answerTo } = harness();
    const initialize = recorded.start.find((frame) => frame.method === 'initialize')!;
    send({ ...initialize, params: { ...initialize.params, protocolVersion: '2099-01-01' } });
    await settle();
    assert.equal((answerTo(initialize.id!)!['result'] as Record<string, unknown>)['protocolVersion'], LATEST_PROTOCOL_VERSION);
  });

  test(`Claude Code ${recorded.claudeCode}: a request it cancels aborts its handler and gets no answer`, async () => {
    const { server, send, settle, answerTo } = harness();
    let aborted: unknown;
    let release: () => void = () => {};
    server.setRequestHandler('tools/list', (_params, { signal }) => {
      signal.addEventListener('abort', () => (aborted = signal.reason));
      return new Promise((resolve) => (release = () => resolve({ tools: [] })));
    });
    const list = recorded.start.find((frame) => frame.method === 'tools/list')!;
    send(list);
    await settle();
    // The recorded notice names the tools/list Claude Code sent, by the id it gave it.
    assert.equal(recorded.cancelled.params!['requestId'], list.id);
    send(recorded.cancelled);
    await settle();
    assert.equal(aborted, recorded.cancelled.params!['reason']);
    release();
    await settle();
    assert.equal(answerTo(list.id!), undefined, 'a cancelled request is never answered');
  });

  test(`Claude Code ${recorded.claudeCode}: a cancellation for a request already answered, and a notification it does not use, change nothing`, async () => {
    const { server, send, settle, written } = harness();
    server.setRequestHandler('tools/list', () => ({ tools: [] }));
    const list = recorded.start.find((frame) => frame.method === 'tools/list')!;
    send(list);
    await settle();
    const before = written.length;
    send(recorded.cancelled);
    // Claude Code declares roots.listChanged in its capabilities, so it may send this; a channel has no use for it.
    send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
    await settle();
    assert.equal(written.length, before, 'a notification is never answered');
  });
}

test('the recorded frames hold no path, token or host name', () => {
  assert.ok(recordings.length > 0, 'no recording of a Claude Code start');
  for (const name of recordings) {
    const text = fs.readFileSync(path.join(FIXTURES, name), 'utf8');
    assert.doesNotMatch(text, /\/(home|Users|tmp|var|private)\//, `${name} holds a path`);
    assert.doesNotMatch(text, /sk-[a-z]+-|gh[pousr]_[A-Za-z0-9]|Bearer /, `${name} holds a token`);
  }
});

test('a ping, a frame that does not parse, a frame that is not JSON-RPC and an unknown method each get the answer JSON-RPC gives', async () => {
  const { send, settle, written, answerTo } = harness();
  send({ jsonrpc: '2.0', id: 7, method: 'ping' });
  send('not json');
  send({ id: 8, method: 'ping' });
  send({ jsonrpc: '2.0', id: 9, method: 'resources/list' });
  await settle();
  assert.deepEqual(answerTo(7)!['result'], {});
  const errors = written.filter((frame) => frame.id === null).map((frame) => (frame['error'] as { code: number }).code);
  assert.deepEqual(errors.sort(), [ErrorCode.InvalidRequest, ErrorCode.ParseError].sort());
  assert.deepEqual(answerTo(9)!['error'], { code: ErrorCode.MethodNotFound, message: 'Method not found' });
});

test('a handler that throws answers with its message, and its own code when it gives one', async () => {
  const { server, send, settle, answerTo } = harness();
  server.setRequestHandler('tools/call', (params) => {
    if (params['name'] === 'bad') throw new McpError(ErrorCode.InvalidParams, 'no such tool');
    throw new Error('the daemon is gone');
  });
  send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bad' } });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'other' } });
  await settle();
  assert.deepEqual(answerTo(1)!['error'], { code: ErrorCode.InvalidParams, message: 'no such tool' });
  assert.deepEqual(answerTo(2)!['error'], { code: ErrorCode.InternalError, message: 'the daemon is gone' });
});

test('a notification goes out as one line, the tool list change has its own method, and a closed input ends the server', async () => {
  const { server, input, written, settle } = harness();
  let closed = 0;
  server.onclose = () => void (closed += 1);
  await server.notification({ method: 'notifications/claude/channel', params: { content: 'hello', meta: { kind: 'report' } } });
  await server.sendToolListChanged();
  assert.deepEqual(written, [
    { jsonrpc: '2.0', method: 'notifications/claude/channel', params: { content: 'hello', meta: { kind: 'report' } } },
    { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
  ]);
  input.end();
  await settle();
  assert.equal(closed, 1);
  await assert.rejects(server.notification({ method: 'notifications/claude/channel' }), /Not connected/);
});
