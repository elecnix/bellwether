// Tier 1: the variables that turn off Claude Code's feature-flag client. Claude
// Code reads its `tengu_harbor` flag at session start to decide whether it
// takes channel messages, and a session whose flag client is off reads it
// false and drops every message a channel server sends. Bellwether refuses a
// Claude Code launch that would carry any of them, from any source that sets
// an environment variable for the process. Every path here is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FLAG_CLIENT_VARIABLES, flagClientHits, flagClientReason, flagClientRefusal, LaunchEnvRefused, launchEnvRefusalIn, refuseLaunchEnv } from '../../src/core/channel-env.ts';
import { harnesses, requireHarness } from '../../src/core/harnesses/index.ts';

interface Place {
  cwd: string;
  env: NodeJS.ProcessEnv;
  policy: string;
  user: string;
}

/** A project folder, a Claude Code config folder and a managed settings folder, all empty. */
function place(t: test.TestContext): Place {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-channel-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project');
  const user = path.join(root, 'claude-config');
  const policy = path.join(root, 'claude-policy');
  for (const dir of [cwd, user, policy]) fs.mkdirSync(dir, { recursive: true });
  return { cwd, user, policy, env: { CLAUDE_CONFIG_DIR: user, BELLWETHER_CLAUDE_POLICY_DIR: policy } };
}

function writeEnv(file: string, env: Record<string, unknown>): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: [] }, env }));
  return file;
}

test('the five variables are the ones that turn the feature-flag client off', () => {
  assert.deepEqual([...FLAG_CLIENT_VARIABLES].sort(), ['CLAUDE_CODE_DISABLE_FEATURE_FLAGS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_GROWTHBOOK', 'DISABLE_TELEMETRY', 'DO_NOT_TRACK']);
});

test('a clean launch has no hit and no refusal', (t) => {
  const p = place(t);
  writeEnv(path.join(p.cwd, '.claude', 'settings.json'), { SOMETHING_ELSE: '1' });
  assert.deepEqual(flagClientHits({ cwd: p.cwd, env: p.env }), []);
  assert.equal(flagClientRefusal({ cwd: p.cwd, env: p.env }), undefined);
});

for (const variable of FLAG_CLIENT_VARIABLES) {
  test(`${variable} in project settings is a hit that names the variable and the file`, (t) => {
    const p = place(t);
    const file = writeEnv(path.join(p.cwd, '.claude', 'settings.json'), { [variable]: '1' });
    assert.deepEqual(flagClientHits({ cwd: p.cwd, env: p.env }), [{ variable, source: file }]);
    const reason = flagClientRefusal({ cwd: p.cwd, env: p.env }) ?? '';
    assert.ok(reason.includes(variable), reason);
    assert.ok(reason.includes(file), reason);
    assert.match(reason, /Remove it from that file/);
    assert.match(reason, /feature-flag client/);
    assert.match(reason, /tengu_harbor/);
    assert.ok(!reason.includes('\n'), 'the refusal is one line');
  });
}

test('each settings source and the launch environment is read', async (t) => {
  const sources: { name: string; write: (p: Place) => string }[] = [
    { name: 'managed settings', write: (p) => writeEnv(path.join(p.policy, 'managed-settings.json'), { DISABLE_TELEMETRY: '1' }) },
    { name: 'a managed drop-in', write: (p) => writeEnv(path.join(p.policy, 'managed-settings.d', '10-fleet.json'), { DISABLE_TELEMETRY: '1' }) },
    { name: 'user settings', write: (p) => writeEnv(path.join(p.user, 'settings.json'), { DISABLE_TELEMETRY: '1' }) },
    { name: 'project settings', write: (p) => writeEnv(path.join(p.cwd, '.claude', 'settings.json'), { DISABLE_TELEMETRY: '1' }) },
    { name: 'project local settings', write: (p) => writeEnv(path.join(p.cwd, '.claude', 'settings.local.json'), { DISABLE_TELEMETRY: '1' }) },
  ];
  for (const source of sources) {
    await t.test(source.name, (t) => {
      const p = place(t);
      const file = source.write(p);
      assert.deepEqual(flagClientHits({ cwd: p.cwd, env: p.env }), [{ variable: 'DISABLE_TELEMETRY', source: file }]);
    });
  }
  await t.test("Bellwether's own generated settings file", (t) => {
    const p = place(t);
    const file = writeEnv(path.join(p.user, '..', 'generated', 'child.json'), { DISABLE_TELEMETRY: '1' });
    assert.deepEqual(flagClientHits({ cwd: p.cwd, env: p.env, settingsFiles: [file] }), [{ variable: 'DISABLE_TELEMETRY', source: file }]);
  });
  await t.test('the launch environment', (t) => {
    const p = place(t);
    const hits = flagClientHits({ cwd: p.cwd, env: { ...p.env, DO_NOT_TRACK: '1' } });
    assert.deepEqual(hits, [{ variable: 'DO_NOT_TRACK', source: 'the launch environment' }]);
    const reason = flagClientReason(hits) ?? '';
    assert.match(reason, /DO_NOT_TRACK is set in the launch environment/);
    // The next step for an environment hit is the daemon's own environment,
    // never a file, so the sentence must not send a reader after one.
    assert.match(reason, /Unset it in the environment that starts the session/);
    assert.doesNotMatch(reason, /that file|those files/);
  });
});

test('an empty value is no definition, and any other value is, whatever it says', (t) => {
  const p = place(t);
  writeEnv(path.join(p.cwd, '.claude', 'settings.json'), { DISABLE_TELEMETRY: '', DO_NOT_TRACK: 0, DISABLE_GROWTHBOOK: false });
  assert.deepEqual(
    flagClientHits({ cwd: p.cwd, env: { ...p.env, CLAUDE_CODE_DISABLE_FEATURE_FLAGS: '' } }).map((hit) => hit.variable).sort(),
    ['DISABLE_GROWTHBOOK', 'DO_NOT_TRACK'],
  );
});

test('every hit is named, with no precedence between sources', (t) => {
  const p = place(t);
  const user = writeEnv(path.join(p.user, 'settings.json'), { DISABLE_TELEMETRY: '1' });
  const local = writeEnv(path.join(p.cwd, '.claude', 'settings.local.json'), { DISABLE_TELEMETRY: '' });
  const hits = flagClientHits({ cwd: p.cwd, env: { ...p.env, DISABLE_GROWTHBOOK: '1' } });
  // A later file that clears the variable does not clear the refusal: any definition is enough.
  assert.deepEqual(hits, [
    { variable: 'DISABLE_TELEMETRY', source: user },
    { variable: 'DISABLE_GROWTHBOOK', source: 'the launch environment' },
  ]);
  const reason = flagClientReason(hits) ?? '';
  assert.ok(reason.includes(user) && reason.includes('DISABLE_GROWTHBOOK'), reason);
  assert.ok(!reason.includes(local));
});

test('a settings file that does not parse, or has no env object, is no hit', (t) => {
  const p = place(t);
  fs.mkdirSync(path.join(p.cwd, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(p.cwd, '.claude', 'settings.json'), '{ not json');
  fs.writeFileSync(path.join(p.cwd, '.claude', 'settings.local.json'), JSON.stringify({ env: ['DISABLE_TELEMETRY'] }));
  assert.deepEqual(flagClientHits({ cwd: p.cwd, env: p.env }), []);
});

test('only the Claude Code entry refuses, and the refusal names the session', (t) => {
  const p = place(t);
  const env = { ...p.env, DISABLE_TELEMETRY: '1' };
  const refusing = harnesses().filter((entry) => entry.envRefusal?.({ cwd: p.cwd, env }));
  assert.deepEqual(
    refusing.map((entry) => entry.kind),
    ['claude'],
  );
  assert.throws(() => refuseLaunchEnv(requireHarness('claude'), 'worker', { cwd: p.cwd, env }), (error: unknown) => {
    assert.ok(error instanceof LaunchEnvRefused);
    assert.match(error.message, /^Bellwether will not start Claude Code for worker: DISABLE_TELEMETRY is set in the launch environment/);
    return true;
  });
  assert.doesNotThrow(() => refuseLaunchEnv(requireHarness('pi'), 'worker', { cwd: p.cwd, env }));
});

test('a refusal relayed from another machine keeps its words from the first', () => {
  const said = 'bellwether relay-register on hawthorne exited 1: worker was not started: Bellwether will not start Claude Code for worker: DISABLE_TELEMETRY is set in /far/.claude/settings.json, which turns off Claude Code\'s feature-flag client.';
  assert.equal(launchEnvRefusalIn(said), "Bellwether will not start Claude Code for worker: DISABLE_TELEMETRY is set in /far/.claude/settings.json, which turns off Claude Code's feature-flag client.");
  assert.equal(launchEnvRefusalIn('nothing about the flag client here'), undefined);
});
