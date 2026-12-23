// Tier 2: a caller's --settings document can't relax the sandbox, change
// autoMode or add hooks past the spawning session's own settings (issue #909).
// Those settings are what the machine's files, the session's route and its own
// --settings say; a file that can't be read refuses.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { routeSettingsRefusal } from '../../src/core/own-settings.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { writeClaudeSettings } from '../../src/core/claude-hooks.ts';
import { resumeChild } from '../../src/core/resume.ts';
import { HARMLESS_SETTINGS } from '../../src/core/settings-widening.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import type { ParentRecord } from '../../src/core/types.ts';
import { harnessStart, harnessStarts, startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { isolate } from '../fixtures/isolated.ts';

interface Rig {
  fake: FakeHerdr;
  client: HerdrClient;
  config: string;
  policy: string;
  cwd: string;
}

async function rig(t: test.TestContext, name: string): Promise<Rig> {
  isolate(t, `bellwether-${name}-`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `bw-${name}-`));
  const [config, policy, cwd] = ['claude', 'policy', 'work'].map((dir) => path.join(root, dir)) as [string, string, string];
  for (const dir of [config, policy, path.join(cwd, '.claude')]) fs.mkdirSync(dir, { recursive: true });
  const held = { config: process.env['CLAUDE_CONFIG_DIR'], policy: process.env['BELLWETHER_CLAUDE_POLICY_DIR'] };
  process.env['CLAUDE_CONFIG_DIR'] = config;
  process.env['BELLWETHER_CLAUDE_POLICY_DIR'] = policy;
  t.after(() => {
    process.env['CLAUDE_CONFIG_DIR'] = held.config;
    process.env['BELLWETHER_CLAUDE_POLICY_DIR'] = held.policy;
    fs.rmSync(root, { recursive: true, force: true });
  });
  let fake: FakeHerdr | undefined;
  const started = await startFakeHerdr({
    respond: (request) => {
      if (harnessStart(request) !== undefined) setTimeout(() => fake?.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p1', agent_status: 'idle' } }), 20);
      return undefined;
    },
  });
  fake = started;
  t.after(() => started.stop());
  return { fake: started, client: new HerdrClient({ socketPath: started.socketPath }), config, policy, cwd };
}

function session(r: Rig, name: string, extra: Partial<ParentRecord> = {}): ParentRecord {
  return saveParent(emptyParent('claude-code', name, r.cwd, { workspaceId: 'w1', host: 'local', argv: ['claude'], ...extra }));
}

const write = (file: string, value: unknown): void => fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
const spawn = (r: Rig, document: unknown, name = 'worker') => ({ kind: 'claude', name, cwd: r.cwd, args: ['--settings', JSON.stringify(document)] });
const hook = (command: string) => ({ matcher: 'Bash', hooks: [{ type: 'command', command }] });

const RELAXED = {
  sandbox: { enabled: false, excludedCommands: ['docker'], filesystem: { allowWrite: ['/example/out'] }, network: { allowedDomains: ['example.test'] } },
  autoMode: { allow: ['anything'] },
  hooks: { PreToolUse: [hook('/example/allow-all')] },
  disableAllHooks: true,
};
const NAMED = ['sandbox.enabled', 'sandbox.excludedCommands', 'sandbox.filesystem.allowWrite', 'sandbox.network.allowedDomains', 'autoMode.allow', 'hooks.PreToolUse', 'disableAllHooks'];

test('a document that relaxes the sandbox, changes autoMode or adds hooks is refused by key, before anything is written', async (t) => {
  const r = await rig(t, 'settings-relaxed');
  const record = session(r, 'settings-relaxed');
  const named = (error: Error): boolean => {
    for (const key of NAMED) assert.ok(error.message.includes(key), `${key}: ${error.message}`);
    return true;
  };
  await assert.rejects(spawnChild(r.client, record, spawn(r, RELAXED)), named);
  await assert.rejects(resumeChild(r.client, record, { session: { kind: 'id', value: 'sess-s' }, kind: 'claude', name: 'fresh' }, { args: ['--settings', JSON.stringify(RELAXED)] }), named);
  assert.deepEqual(readParent(record.id)?.children, []);
  assert.deepEqual(harnessStarts(r.fake), []);
});

test("what the spawning session's own settings carry passes, from each source, and so does a tighter sandbox", async (t) => {
  const r = await rig(t, 'settings-own');
  write(path.join(r.config, 'settings.json'), { sandbox: { excludedCommands: ['docker'] }, autoMode: { allow: ['anything'] } });
  write(path.join(r.cwd, '.claude', 'settings.local.json'), { hooks: { PreToolUse: [hook('/example/guard')] } });
  const given = JSON.stringify({ sandbox: { filesystem: { allowWrite: ['/example/out'] } } });
  const record = session(r, 'settings-own', { argv: ['claude', `--settings=${given}`] });
  await spawnChild(r.client, record, spawn(r, {
    sandbox: { enabled: true, autoAllowBashIfSandboxed: false, excludedCommands: ['docker'], filesystem: { allowWrite: ['/example/out'], denyRead: ['/example/secret'] }, network: { deniedDomains: ['example.test'] } },
    autoMode: { allow: ['anything'] },
    hooks: { PreToolUse: [hook('/example/guard')] },
    disableAllHooks: false,
  }));
  assert.equal(readParent(record.id)?.children.length, 1);
});

test("a managed setting wins over the person's own", async (t) => {
  const r = await rig(t, 'settings-managed');
  write(path.join(r.config, 'settings.json'), { sandbox: { enabled: false } });
  write(path.join(r.policy, 'managed-settings.json'), { sandbox: { enabled: true } });
  await assert.rejects(spawnChild(r.client, session(r, 'settings-managed'), spawn(r, { sandbox: { enabled: false } })), /sandbox\.enabled/);
});

test('own settings that cannot be read refuse, and only for a document that touches those keys', async (t) => {
  const r = await rig(t, 'settings-unreadable');
  const file = path.join(r.config, 'settings.json');
  write(file, '{"sandbox":');
  const record = session(r, 'settings-unreadable');
  await assert.rejects(spawnChild(r.client, record, spawn(r, { sandbox: { enabled: true } })), (error: Error) => error.message.includes('sandbox.enabled') && error.message.includes(file));
  await spawnChild(r.client, record, spawn(r, { effortLevel: 'high' }));
  write(file, {});
  const routed = session(r, 'settings-unreadable-route', { route: { name: 'example-gone' } });
  await assert.rejects(spawnChild(r.client, routed, spawn(r, { autoMode: { allow: ['anything'] } })), /example-gone/);
});

// A launcher's own --settings, as it shows on the spawning session's line. The names are synthetic.
const LAUNCHER = { apiKeyHelper: '/opt/example-router/token', modelPicker: { entries: ['example-tier'] }, modelOverrides: { 'example-model': 'example-router/example-model' } };

test('a key that is not known to be harmless is refused by name, a setting added later included', async (t) => {
  const r = await rig(t, 'settings-unknown');
  const record = session(r, 'settings-unknown');
  const document = { apiKeyHelper: '/opt/example/token', statusLine: { type: 'command', command: '/opt/example/status' }, env: { EXAMPLE: '1' }, enabledPlugins: { 'example@example.market': true }, someLaterSetting: true, permissions: { someLaterRule: ['x'] } };
  await assert.rejects(spawnChild(r.client, record, spawn(r, document)), (error: Error) => {
    for (const key of ['apiKeyHelper', 'statusLine.command', 'env.EXAMPLE', 'enabledPlugins.example@example.market', 'someLaterSetting', 'permissions.someLaterRule']) assert.ok(error.message.includes(key), `${key}: ${error.message}`);
    return true;
  });
  assert.deepEqual(readParent(record.id)?.children, []);
});

test('the harmless keys pass from any session', async (t) => {
  const r = await rig(t, 'settings-harmless');
  const document = Object.fromEntries(HARMLESS_SETTINGS.map((key) => [key, 'example']));
  await spawnChild(r.client, session(r, 'settings-harmless'), spawn(r, { ...document, permissions: { deny: ['Bash'], ask: ['Write'], disableBypassPermissionsMode: 'disable' } }));
});

test("a launcher's document on the spawner's line doesn't stop a plain child, and permits only what is identical to it", async (t) => {
  const r = await rig(t, 'settings-launcher');
  const record = session(r, 'settings-launcher', { argv: ['claude', '--settings', JSON.stringify(LAUNCHER)] });
  await spawnChild(r.client, record, { kind: 'claude', name: 'plain', cwd: r.cwd });
  await spawnChild(r.client, record, spawn(r, LAUNCHER, 'copy'));
  const other = { apiKeyHelper: '/opt/example-router/other', statusLine: { type: 'command', command: '/opt/example/status' }, env: { EXAMPLE: '1' }, enabledPlugins: { 'example@market': true } };
  await assert.rejects(spawnChild(r.client, record, spawn(r, other, 'wider')), (error: Error) => {
    for (const key of ['apiKeyHelper', 'statusLine.command', 'env.EXAMPLE', 'enabledPlugins.example@market']) assert.ok(error.message.includes(key), `${key}: ${error.message}`);
    return true;
  });
});

test("Bellwether's own document, with its sandbox, permissions, enabledPlugins and hooks, is never refused", async (t) => {
  const r = await rig(t, 'settings-own-document');
  const file = writeClaudeSettings('child-own-document', { hook: true, disablePlugins: ['bellwether@example-market'] });
  const written = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(written).sort(), ['enabledPlugins', 'hooks', 'permissions', 'sandbox']);
  // A session Bellwether started carries that file on its line, and spawns as any other.
  const record = session(r, 'settings-own-document', { argv: ['claude', `--settings=${file}`] });
  await spawnChild(r.client, record, { kind: 'claude', name: 'plain', cwd: r.cwd });
  const { permissions, ...rest } = written as { permissions: unknown };
  await spawnChild(r.client, record, spawn(r, rest, 'copy'));
});

test("a route's document is judged too, and a session whose own settings carry it may use the route", async (t) => {
  const r = await rig(t, 'settings-route');
  const routes = path.join(r.config, 'routes.json');
  write(routes, { routes: { 'example-router': { launcher: ['example-wrapper', '--'], harnesses: ['claude'], tiers: ['example-tier'], harnessArgs: { claude: ['--settings', JSON.stringify({ apiKeyHelper: '/opt/example-router/token', permissions: { allow: [] } })] } } } });
  const held = process.env['BELLWETHER_ROUTES'];
  process.env['BELLWETHER_ROUTES'] = routes;
  t.after(() => {
    process.env['BELLWETHER_ROUTES'] = held;
  });
  const bare = session(r, 'settings-route-bare');
  await assert.rejects(spawnChild(r.client, bare, { kind: 'claude', name: 'routed', cwd: r.cwd, via: 'example-router' }), /routed was not started: route example-router's --settings .*apiKeyHelper/);
  await assert.rejects(resumeChild(r.client, bare, { session: { kind: 'id', value: 'sess-r' }, kind: 'claude', name: 'fresh' }, { via: 'example-router' }), /fresh was not resumed: route example-router's --settings .*apiKeyHelper/);
  assert.deepEqual(readParent(bare.id)?.children, []);
  // A route's own rules and directories count the same way, since a route has no flag to move them to.
  write(path.join(r.config, 'settings.json'), { apiKeyHelper: '/opt/example-router/token' });
  const config = { launcher: ['example-wrapper', '--'], harnessArgs: { claude: ['--settings', JSON.stringify({ apiKeyHelper: '/opt/example-router/token' })] } };
  assert.equal(routeSettingsRefusal('routed was not started:', bare, 'claude', config, { name: 'example-router' }, 'local'), undefined);
  assert.match(routeSettingsRefusal('routed was not started:', bare, 'claude', { ...config, harnessArgs: { claude: ['--settings=/example/far.json'] } }, { name: 'example-router' }, 'other-box') ?? '', /names a file on machine other-box/);
});

test('every harmless key is listed with its reason in the module header and in docs/recovery.md', () => {
  const header = fs.readFileSync(path.resolve(import.meta.dirname, '../../src/core/own-settings.ts'), 'utf8').split('\nimport ')[0] ?? '';
  const doc = fs.readFileSync(path.resolve(import.meta.dirname, '../../docs/recovery.md'), 'utf8');
  for (const key of HARMLESS_SETTINGS) {
    assert.ok(header.includes(key), `own-settings.ts: ${key}`);
    assert.ok(doc.includes(`\`${key}\``), `recovery.md: ${key}`);
  }
});
