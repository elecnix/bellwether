// Tier 3: the model a resumed Claude Code session runs on, against the lab's
// scripted Anthropic endpoint. Claude Code resumes a session on the model its
// own file saved, so a session that ran on a route's tier kept asking for it
// after the route was gone, and every turn failed. This file pins the two facts
// a restart relies on: the bare model alias resolves to a model the endpoint is
// asked for, and naming it on a resume replaces the saved tier.
//
// The alias is read from the harness entry, never written here, so the case
// fails if the entry stops naming one. A machine without Claude Code skips the
// file, so CI stays green. The model the alias resolves to is the account's
// own recommendation, so no model name is asserted: only that the endpoint was
// asked for neither the alias nor the tier the session saved.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { requireHarness } from '../../src/core/harnesses/index.ts';
import { startScriptedModels, type RecordedModelRequest } from './scripted-models.ts';

const run = promisify(execFile);

async function claudeVersion(): Promise<string | undefined> {
  try {
    const { stdout } = await run('claude', ['--version'], { timeout: 15_000 });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

const version = await claudeVersion();
const bareModel = requireHarness('claude').bareModel;
const skip = version === undefined ? 'no claude on PATH' : bareModel === undefined ? 'the claude entry names no bare model' : false;

const TIER = 'example-tier[1m]';
const TIER_MODEL = 'example-tier';

/** The models the endpoint was asked for, in order, for the messages that carry a turn. */
function asked(models: RecordedModelRequest[], since: number): string[] {
  return models
    .slice(since)
    .filter((request) => request.path.startsWith('/v1/messages') && !request.path.startsWith('/v1/messages/count_tokens'))
    .map((request) => request.model ?? '');
}

/** How long a turn may take on a loaded machine. */
const TURN_MS = 90_000;

test('Claude Code resumes on the model its file saved, and a bare model replaces it', { skip }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-lab-model-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'work'), { recursive: true });
  // No setting of the operator's is read: the config directory is the lab's own.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    HOME: root,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    ANTHROPIC_BASE_URL: '',
    // A key the endpoint never checks, so no real account is spent.
    ANTHROPIC_API_KEY: 'test-key-from-the-lab',
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  const models = await startScriptedModels({ text: 'lab reply' });
  t.after(() => models.stop());
  env['ANTHROPIC_BASE_URL'] = models.url;
  const turn = async (args: string[]): Promise<number> => {
    const since = models.requests.length;
    await run('claude', args, { env, cwd: path.join(root, 'work'), timeout: TURN_MS });
    return since;
  };
  const session = '11111111-2222-4333-8444-555555555555';

  // A session that starts on a route's tier saves it.
  const first = await turn(['-p', '--session-id', session, '--model', TIER, 'example first turn']);
  assert.deepEqual(asked(models.requests, first), [TIER_MODEL], 'the tier reaches the endpoint without its context suffix');

  // Resumed with no flag, the session keeps the saved tier: the failure the
  // person saw after a relaunch carried no model.
  const second = await turn(['-p', '--resume', session, 'example second turn']);
  assert.deepEqual(asked(models.requests, second), [TIER_MODEL], 'a resume with no model keeps the one the session saved');

  // Resumed with the bare model, the endpoint is asked for that model instead.
  const third = await turn(['-p', '--resume', session, '--model', bareModel as string, 'example third turn']);
  const resumed = asked(models.requests, third);
  assert.equal(resumed.length, 1, 'the third turn asked the endpoint once');
  assert.notEqual(resumed[0], TIER_MODEL, 'the saved tier is replaced');
  assert.notEqual(resumed[0], bareModel, `the alias resolves before it reaches the endpoint: ${resumed[0]}`);
  assert.ok((resumed[0] ?? '').length > 0, 'the endpoint was told a model');
});
