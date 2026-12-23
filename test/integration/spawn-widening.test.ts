// Tier 2: agent_spawn follows the widening rule of agent_restart. A session
// spawns a child with no permission its own launch line lacks, here and on
// another machine, a nested child is judged by its own line, a resume with
// args follows the same rule, and a refusal leaves no record, brief or tab.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { bellwetherHome } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import { resumeChild } from '../../src/core/resume.ts';
import type { ParentRecord } from '../../src/core/types.ts';
import { harnessStart, harnessStarts, startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { isolate } from '../fixtures/isolated.ts';

async function herdr(t: test.TestContext): Promise<{ fake: FakeHerdr; client: HerdrClient }> {
  let fake: FakeHerdr | undefined;
  const started = await startFakeHerdr({
    respond: (request) => {
      if (harnessStart(request) !== undefined) setTimeout(() => fake?.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p1', agent_status: 'idle' } }), 20);
      return undefined;
    },
  });
  fake = started;
  t.after(() => started.stop());
  return { fake: started, client: new HerdrClient({ socketPath: started.socketPath }) };
}

function session(name: string, extra: Partial<ParentRecord> = {}): ParentRecord {
  return saveParent(emptyParent('claude-code', name, '/work', { workspaceId: 'w1', host: 'local', ...extra }));
}

const BYPASS = ['--dangerously-skip-permissions'];
const spawn = (args: string[], extra: object = {}) => ({ kind: 'claude', name: 'worker', cwd: '/work/repo', args, ...extra });

/** Nothing under the home names the child: no record, no brief, and herdr was asked for no tab. */
function assertNoTrace(record: ParentRecord, fake: FakeHerdr): void {
  assert.deepEqual(readParent(record.id)?.children, []);
  const prompts = path.join(bellwetherHome(), 'prompts');
  assert.deepEqual(fs.existsSync(prompts) ? fs.readdirSync(prompts) : [], []);
  assert.deepEqual(fake.requests.filter((request) => request.method === 'tab.create' || request.method === 'workspace.create'), []);
  assert.deepEqual(harnessStarts(fake), []);
}

test('a widening spawn is refused before anything is written', async (t) => {
  isolate(t, 'bellwether-spawn-widening-');
  const { fake, client } = await herdr(t);
  const record = session('bare-spawner', { argv: ['claude'] });
  await assert.rejects(spawnChild(client, record, spawn(BYPASS)), /worker was not started: args would widen what it may do without asking \(--dangerously-skip-permissions\).*this session's own launch line/);
  assertNoTrace(record, fake);
});

test('a spawner that holds the flag passes it on', async (t) => {
  isolate(t, 'bellwether-spawn-widening-held-');
  const { fake, client } = await herdr(t);
  const { child } = await spawnChild(client, session('bypass-spawner', { argv: ['claude', ...BYPASS] }), spawn(BYPASS));
  assert.deepEqual(child.argPlan, { spawn: BYPASS });
  assert.ok(harnessStarts(fake)[0]?.args.includes(BYPASS[0]!));
});

test('a narrowing spawn passes from a bare spawner', async (t) => {
  isolate(t, 'bellwether-spawn-widening-narrow-');
  const { client } = await herdr(t);
  const { child } = await spawnChild(client, session('narrow-spawner', { argv: ['claude'] }), spawn(['--permission-mode', 'plan', '--verbose']));
  assert.deepEqual(child.argPlan, { spawn: ['--permission-mode', 'plan', '--verbose'] });
});

test('a far child is refused before its machine is asked for anything', async (t) => {
  isolate(t, 'bellwether-spawn-widening-far-');
  const { fake, client } = await herdr(t);
  const record = session('far-spawner', { argv: ['claude'] });
  const asked: string[] = [];
  await assert.rejects(
    spawnChild(client, record, spawn(BYPASS, { host: 'other-box' }), undefined, { registerRemote: async () => { asked.push('register'); return {} as never; } }),
    /args would widen/,
  );
  assert.deepEqual(asked, []);
  assertNoTrace(record, fake);
});

test('a session that was itself spawned is judged by the line its parent gave it', async (t) => {
  isolate(t, 'bellwether-spawn-widening-nested-');
  const { client } = await herdr(t);
  const top = session('top', { argv: ['claude', ...BYPASS] });
  const first = await spawnChild(client, top, spawn(BYPASS, { name: 'middle', maxDepth: 3, spawnerCeiling: 3 }));
  const own = session('middle-session', { childId: first.child.id, depth: 1 });
  const second = await spawnChild(client, own, spawn(BYPASS, { prompt: undefined, maxDepth: 3, spawnerCeiling: 3 }));
  assert.deepEqual(second.child.argPlan, { spawn: BYPASS });
});

test('a resume that carries widening args is refused and leaves the record as it was', async (t) => {
  isolate(t, 'bellwether-spawn-widening-resume-');
  const { fake, client } = await herdr(t);
  const record = session('resume-spawner', { argv: ['claude'] });
  const at = new Date().toISOString();
  upsertChild(record.id, { id: 'child-1', name: 'worker', kind: 'claude', harness: 'claude-code', paneId: 'w1:p9', host: 'local', origin: 'spawn', cwd: '/work/repo', startedAt: at, exitedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, session: { kind: 'id', value: 'sess-9' }, depth: 1 });
  const before = readParent(record.id)!.children[0]!;
  await assert.rejects(resumeChild(client, readParent(record.id)!, { child: before }, { args: BYPASS }), /worker was not resumed: args would widen/);
  assert.deepEqual(readParent(record.id)?.children[0], before);
  assert.deepEqual(harnessStarts(fake), []);
  await assert.rejects(resumeChild(client, record, { session: { kind: 'id', value: 'sess-other' }, kind: 'claude', name: 'fresh' }, { args: BYPASS }), /fresh was not resumed: args would widen/);
  assert.equal(readParent(record.id)?.children.length, 1);
});

test('a settings document in args that widens is refused before anything is written, each key named', async (t) => {
  isolate(t, 'bellwether-spawn-widening-settings-');
  const { fake, client } = await herdr(t);
  const record = session('settings-spawner', { argv: ['claude'] });
  const document = JSON.stringify({ permissions: { defaultMode: 'bypassPermissions', allow: ['Bash'], additionalDirectories: ['/work/other'] }, skipDangerousModePermissionPrompt: true });
  await assert.rejects(spawnChild(client, record, spawn(['--settings', document])), (error: Error) => {
    assert.match(error.message, /^worker was not started: /);
    for (const key of ['permissions.defaultMode', 'permissions.allow', 'permissions.additionalDirectories', 'skipDangerousModePermissionPrompt']) assert.ok(error.message.includes(key), `${key}: ${error.message}`);
    for (const flag of ['--permission-mode', '--allowedTools', '--add-dir', '--dangerously-skip-permissions']) assert.ok(error.message.includes(flag), `${flag}: ${error.message}`);
    return true;
  });
  assertNoTrace(record, fake);
  await assert.rejects(resumeChild(client, record, { session: { kind: 'id', value: 'sess-s' }, kind: 'claude', name: 'fresh' }, { args: [`--settings=${document}`] }), /fresh was not resumed: .*permissions\.allow/);
  assertNoTrace(record, fake);
});

test("a settings document that widens nothing passes, a mode no wider than the spawner's among it", async (t) => {
  isolate(t, 'bellwether-spawn-widening-settings-ok-');
  const { client } = await herdr(t);
  const record = session('settings-allowed', { argv: ['claude', '--permission-mode', 'acceptEdits'] });
  const document = JSON.stringify({ permissions: { defaultMode: 'acceptEdits', deny: ['Bash'], allow: [], additionalDirectories: [] }, skipDangerousModePermissionPrompt: false, env: { EXAMPLE: '1' } });
  const { child } = await spawnChild(client, record, spawn(['--settings', document]));
  assert.equal(child.name, 'worker');
});
