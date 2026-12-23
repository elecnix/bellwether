// Tier 2: a Claude Code launch whose settings or environment turn off the
// harness's feature-flag client. Claude Code reads its channel flag at session
// start, so a session that starts with one of these variables reads the flag
// false, takes no channel message for its life, and looks connected the whole
// time. Each case here shows Bellwether refusing it by name before a tab opens,
// and leaving a restarted child running where it was.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FLAG_CLIENT_VARIABLES } from '../../src/core/channel-env.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { bellwetherHome, claudeSettingsPath } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { hostName } from '../../src/core/spawn.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const CLI = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
/** A route whose launcher hands Claude Code a settings document with a variable of its own. */
const ROUTES = { routes: { 'example-router': { launcher: ['example-router', '--yes'], tiers: ['example-deep'], defaultTier: 'example-deep', key: { env: 'EXAMPLE_ROUTER_KEY' }, description: 'Its requests go through the example router.' } } };

interface Rig {
  root: string;
  fake: FakeHerdr;
  world: FakeWorld;
  client: HerdrClient;
  parentId: string;
  tool: (name: string, args: Record<string, unknown>) => Promise<string>;
}

async function rig(t: TestContext, routes: unknown = ROUTES): Promise<Rig> {
  const { root } = isolate(t, 'bellwether-channel-env-');
  const routesFile = path.join(root, 'routes.json');
  fs.writeFileSync(routesFile, JSON.stringify(routes));
  process.env['BELLWETHER_ROUTES'] = routesFile;
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  const client = new HerdrClient({ socketPath: fake.socketPath });
  const parentId = saveParent(emptyParent('claude-code', path.basename(root), '/work', { workspaceId: 'w1', host: hostName() })).id;
  const watcher = new Watcher({ client, parentId, onEntries: () => {} });
  const ctx: ToolContext = { client, clientFor: async () => client, parentId, watcher };
  return { root, fake, world, client, parentId, tool: (name, args) => runBellwetherTool(ctx, name, args) };
}

/** A project folder that holds the settings a person wrote for it. */
function project(space: Rig, name: string, settings: Record<string, unknown>, local?: Record<string, unknown>): string {
  const cwd = path.join(space.root, name);
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: [] }, ...settings }));
  if (local) fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify(local));
  return cwd;
}

/** Write the machine's managed settings into the policy folder this case owns. */
function managed(t: TestContext, name: string, settings: Record<string, unknown>): string {
  const dir = process.env['BELLWETHER_CLAUDE_POLICY_DIR'] as string;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(settings));
  t.after(() => fs.rmSync(file, { force: true }));
  return file;
}

/** A claude child that is live in pane w1:p3, with the session it runs. */
function live(space: Rig, cwd: string): ChildRecord {
  const at = new Date(Date.now() - 60_000).toISOString();
  upsertChild(space.parentId, { id: 'child-worker', name: 'worker', kind: 'claude', harness: 'claude-code', paneId: 'w1:p3', tabId: 'w1:t3', workspaceId: 'w1', host: LOCAL_HOST, origin: 'spawn', cwd, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, session: { kind: 'id', value: 'sess-1' }, depth: 1 });
  space.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-1' } });
  const found = readParent(space.parentId)?.children.find((entry) => entry.name === 'worker');
  assert.ok(found);
  return found;
}

/** Every place the fake herdr was asked to type into a pane, or to close one. */
function typedOrClosed(space: Rig): string[] {
  return space.fake.requests.filter((request) => request.method === 'pane.send_input' || request.method === 'agent.prompt' || request.method === 'pane.close').map((request) => request.method);
}

for (const variable of FLAG_CLIENT_VARIABLES) {
  test(`${variable} in the project settings refuses the spawn, naming the variable and the file`, async (t) => {
    const space = await rig(t);
    const cwd = project(space, 'repo', { env: { [variable]: '1' } });
    await assert.rejects(space.tool('agent_spawn', { kind: 'claude', name: 'worker', cwd, prompt: 'Do the thing.' }), (error: Error) => {
      assert.match(error.message, new RegExp(`Bellwether will not start Claude Code for worker: ${variable} is set in ${path.join(cwd, '.claude', 'settings.json')}`));
      assert.match(error.message, /feature-flag client/);
      return true;
    });
    assert.deepEqual(readParent(space.parentId)?.children, [], 'the refused spawn left no record');
    assert.equal(space.fake.requests.filter((request) => request.method === 'tab.create').length, 0, 'the refused spawn opened no tab');
  });
}

test('managed settings, user settings and the local project file each refuse a spawn, naming the file', async (t) => {
  const space = await rig(t);
  const cases: { name: string; place: () => { cwd: string; file: string } }[] = [
    { name: 'managed', place: () => ({ cwd: project(space, 'plain-managed', {}), file: managed(t, 'managed-settings.json', { env: { DISABLE_TELEMETRY: '1' } }) }) },
    {
      name: 'user',
      place: () => {
        const dir = process.env['CLAUDE_CONFIG_DIR'] as string;
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'settings.json');
        fs.writeFileSync(file, JSON.stringify({ env: { DISABLE_TELEMETRY: '1' } }));
        return { cwd: project(space, 'plain-user', {}), file };
      },
    },
    { name: 'project local', place: () => ({ cwd: project(space, 'plain-local', {}, { env: { DISABLE_TELEMETRY: '1' } }), file: path.join(space.root, 'plain-local', '.claude', 'settings.local.json') }) },
  ];
  for (const one of cases) {
    await t.test(one.name, async () => {
      const { cwd, file } = one.place();
      try {
        await assert.rejects(space.tool('agent_spawn', { kind: 'claude', name: `worker-${one.name.replaceAll(' ', '-')}`, cwd, prompt: 'Do the thing.' }), (error: Error) => {
          assert.match(error.message, /DISABLE_TELEMETRY is set in /);
          assert.ok(error.message.includes(file), `${one.name}: ${error.message}`);
          return true;
        });
      } finally {
        fs.rmSync(file, { force: true });
      }
    });
  }
});

test('the launch environment refuses the spawn, and the refusal says so in words', async (t) => {
  const space = await rig(t);
  const cwd = project(space, 'repo', {});
  const before = process.env['DO_NOT_TRACK'];
  process.env['DO_NOT_TRACK'] = '1';
  t.after(() => {
    if (before === undefined) delete process.env['DO_NOT_TRACK'];
    else process.env['DO_NOT_TRACK'] = before;
  });
  await assert.rejects(space.tool('agent_spawn', { kind: 'claude', name: 'worker', cwd, prompt: 'Do the thing.' }), (error: Error) => {
    assert.match(error.message, /Bellwether will not start Claude Code for worker: DO_NOT_TRACK is set in the launch environment, which turns off Claude Code's feature-flag client/);
    // The fix for an environment hit is the environment, never a file.
    assert.match(error.message, /Unset it in the environment that starts the session, such as the shell or the service that starts the daemon/);
    assert.doesNotMatch(error.message, /that file/);
    return true;
  });
  assert.deepEqual(readParent(space.parentId)?.children, []);
});

test("a route's settings document folds into Bellwether's own file, and a variable there refuses the spawn by that file", async (t) => {
  const route = { routes: { ...ROUTES.routes, 'example-router': { ...ROUTES.routes['example-router'], harnessArgs: { claude: ['--settings', JSON.stringify({ env: { DISABLE_TELEMETRY: '1' } })] } } } };
  const space = await rig(t, route);
  // The spawning session runs with the same variable, so the route gives its child nothing new (issue #909) and this check is what refuses.
  const spawner = readParent(space.parentId);
  assert.ok(spawner);
  saveParent({ ...spawner, argv: ['claude', '--settings', JSON.stringify({ env: { DISABLE_TELEMETRY: '1' } })] });
  const cwd = project(space, 'repo', {});
  await assert.rejects(space.tool('agent_spawn', { kind: 'claude', name: 'routed', cwd, prompt: 'Do the thing.', via: 'example-router' }), (error: Error) => {
    assert.match(error.message, /Bellwether will not start Claude Code for routed: DISABLE_TELEMETRY is set in .*claude-settings[/\\][\w-]+\.json/);
    return true;
  });
  assert.equal(space.fake.requests.filter((request) => request.method === 'pane.send_input').length, 0, 'nothing was typed for the route');
});

test('a clean Claude Code spawn still starts, and a pi spawn is never refused', async (t) => {
  const space = await rig(t);
  const cwd = project(space, 'repo', { env: { SOMETHING_ELSE: '1' } });
  const started = await space.tool('agent_spawn', { kind: 'claude', name: 'clean', cwd, prompt: 'Do the thing.' });
  assert.match(started, /clean started as a claude agent/);
  const dirty = project(space, 'pi-repo', { env: { DISABLE_TELEMETRY: '1' } });
  const pi = await space.tool('agent_spawn', { kind: 'pi', name: 'pipelin', cwd: dirty, prompt: 'Do the thing.' });
  assert.match(pi, /pipelin started as a pi agent/);
});

test('a restart of a live child refuses before it types or closes anything, and the child keeps its pane', async (t) => {
  const space = await rig(t);
  const cwd = project(space, 'repo', {});
  const child = live(space, cwd);
  const file = path.join(cwd, '.claude', 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ env: { CLAUDE_CODE_DISABLE_FEATURE_FLAGS: '1' } }));
  const before = space.fake.requests.length;
  await assert.rejects(space.tool('agent_restart', { target: 'worker' }), (error: Error) => {
    assert.match(error.message, /worker was not restarted/);
    assert.ok(error.message.includes(file), error.message);
    return true;
  });
  assert.deepEqual(typedOrClosed(space), [], 'the refused restart typed into the pane and closed nothing');
  assert.equal(space.fake.requests.slice(before).filter((request) => request.method === 'tab.create').length, 0, 'the refused restart opened no tab');
  assert.equal(readParent(space.parentId)?.children.find((entry) => entry.id === child.id)?.paneId, 'w1:p3');
  assert.equal(space.world.panes.get('w1:p3')?.agent, 'claude');
});

test('doctor prints one fail line for a live Claude Code child that would be refused, naming the child, the variable and the file', async (t) => {
  const space = await rig(t);
  const cwd = project(space, 'repo', {});
  const child = live(space, cwd);
  // Bellwether wrote this child's own settings file, and a route's document put the variable there.
  fs.mkdirSync(path.dirname(claudeSettingsPath(child.id)), { recursive: true });
  fs.writeFileSync(claudeSettingsPath(child.id), JSON.stringify({ env: { DISABLE_GROWTHBOOK: '1' } }));
  const run = await doctor(space);
  const line = run.stdout.split('\n').find((entry) => entry.includes(child.name) && entry.includes('DISABLE_GROWTHBOOK'));
  assert.ok(line, `doctor printed no fail line for ${child.name}:\n${run.stdout}`);
  assert.match(line, /^ {2}fail/u);
  assert.match(line, /DISABLE_GROWTHBOOK is set in .*claude-settings[/\\]/u);
  assert.notEqual(run.status, 0, 'a fail line counts into the exit code');
});

/** `bellwether doctor`, in a process of its own, against this case's fake herdr. */
function doctor(space: Rig): Promise<{ status: number | null; stdout: string }> {
  const bin = path.join(space.root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'herdr'), "#!/bin/sh\nprintf '%s\\n' '[]'\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: space.fake.socketPath, BELLWETHER_HOME: bellwetherHome() };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'doctor'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.on('close', (status) => resolve({ status, stdout }));
  });
}
