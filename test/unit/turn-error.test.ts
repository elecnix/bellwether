// Tier 1: the error a child's turn ended on, read from its transcript (#401,
// #471). A harness writes a turn it could not take as an assistant message, and
// the newest assistant message decides: an error there is the turn the child
// just took. pi writes `stopReason: "error"` with an `errorMessage`, and Claude
// Code writes a synthetic message flagged `isApiErrorMessage`. Every provider
// name and variable here is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { lastTurnError } from '../../src/core/transcript.ts';

function scratch(t: test.TestContext): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-turn-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function transcript(root: string, name: string, entries: unknown[]): string {
  const file = path.join(root, `${name}.jsonl`);
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n'));
  return file;
}

const assistant = (extra: Record<string, unknown>): unknown => ({ type: 'message', message: { role: 'assistant', content: [], provider: 'example-host', model: 'example-model', timestamp: '2026-11-29T19:40:00.000Z', ...extra } });

test('a turn that ended on a refused key is read as an authentication failure, in the provider words', (t) => {
  const root = scratch(t);
  const file = transcript(root, 'failed', [
    { type: 'session', version: 3 },
    assistant({ stopReason: 'stop', content: [{ type: 'text', text: 'before' }] }),
    assistant({ stopReason: 'error', errorMessage: 'API key auth failed for provider "example-host": Failed to resolve API key for provider "example-host" from environment variable: EXAMPLE_ROUTER_KEY' }),
  ]);
  const failure = lastTurnError(file);
  assert.ok(failure);
  assert.equal(failure.auth, true, 'a refused key is an authentication failure');
  assert.equal(failure.provider, 'example-host');
  assert.equal(failure.model, 'example-model');
  assert.equal(failure.at, '2026-11-29T19:40:00.000Z');
  assert.match(failure.message, /Failed to resolve API key/);
});

test('a provider error that is not about a credential is still a failed turn, and says which', (t) => {
  const root = scratch(t);
  const file = transcript(root, 'overloaded', [assistant({ stopReason: 'error', errorMessage: 'provider returned 503 Service Unavailable' })]);
  const failure = lastTurnError(file);
  assert.ok(failure);
  assert.equal(failure.auth, false);
});

test('a turn that finished after a failed one reports no failure', (t) => {
  const root = scratch(t);
  const file = transcript(root, 'recovered', [
    assistant({ stopReason: 'error', errorMessage: 'Failed to resolve API key for provider "example-host"' }),
    assistant({ stopReason: 'stop', content: [{ type: 'text', text: 'the work is done' }] }),
  ]);
  assert.equal(lastTurnError(file), undefined);
});

test('a transcript with no failed turn, and a file that is not there, give no failure', (t) => {
  const root = scratch(t);
  assert.equal(lastTurnError(transcript(root, 'fine', [assistant({ stopReason: 'stop' })])), undefined);
  assert.equal(lastTurnError(path.join(root, 'missing.jsonl')), undefined);
});

// Claude Code writes a turn its provider refused as a synthetic assistant
// message: `isApiErrorMessage` set, the provider's line as its content, the
// status and the error code beside it, and the ordinary `stop_sequence`.
const CLAUDE_REFUSED = 'Please run /login · API Error: 401 Invalid API key.';

function claudeEntry(top: Record<string, unknown>, message: Record<string, unknown> = {}): unknown {
  return {
    type: 'assistant',
    isSidechain: false,
    timestamp: '2026-11-30T18:16:11.905Z',
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: CLAUDE_REFUSED }], stop_reason: 'stop_sequence', ...message },
    ...top,
  };
}

test('a Claude Code turn the provider refused is read as an authentication failure, in the provider words', (t) => {
  const root = scratch(t);
  const file = transcript(root, 'claude-refused', [
    claudeEntry({}, { model: 'example-model', content: [{ type: 'text', text: 'before' }] }),
    claudeEntry({ isApiErrorMessage: true, error: 'authentication_failed', apiErrorStatus: 401 }),
  ]);
  const failure = lastTurnError(file);
  assert.ok(failure, 'a refused turn is read');
  assert.equal(failure.auth, true);
  assert.equal(failure.message, CLAUDE_REFUSED);
  assert.equal(failure.at, '2026-11-30T18:16:11.905Z');
  assert.equal(failure.model, undefined, 'the synthetic model is not a model to report');
  assert.equal(failure.provider, undefined);
});

test("a Claude Code subagent's failed turn says nothing about the child's own turn", (t) => {
  const root = scratch(t);
  const file = transcript(root, 'claude-sidechain', [
    claudeEntry({}, { model: 'example-model', content: [{ type: 'text', text: 'the main turn is still working' }] }),
    claudeEntry({ isSidechain: true, isApiErrorMessage: true, error: 'authentication_failed', apiErrorStatus: 401 }),
  ]);
  assert.equal(lastTurnError(file), undefined);
});

test('a Claude Code turn that finished after a refused one reports no failure', (t) => {
  const root = scratch(t);
  const file = transcript(root, 'claude-recovered', [
    claudeEntry({ isApiErrorMessage: true, error: 'authentication_failed', apiErrorStatus: 401 }),
    claudeEntry({}, { model: 'example-model', content: [{ type: 'text', text: 'the work is done' }] }),
  ]);
  assert.equal(lastTurnError(file), undefined);
});

test('a Claude Code error entry with no line names its code, and a server error is not an auth failure', (t) => {
  const root = scratch(t);
  const file = transcript(root, 'claude-server', [claudeEntry({ isApiErrorMessage: true, error: 'server_error', apiErrorStatus: 503, message: { content: [] } })]);
  const failure = lastTurnError(file);
  assert.ok(failure);
  assert.equal(failure.message, 'server_error');
  assert.equal(failure.auth, false);
});
