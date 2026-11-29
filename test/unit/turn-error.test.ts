// Tier 1: the error a pi turn ended on, read from its transcript (#401). pi
// writes a turn it could not take as an assistant message with
// `stopReason: "error"` and an `errorMessage`, so the newest assistant message
// decides: an error there is the turn the child just took. Every provider name
// and variable here is synthetic.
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
