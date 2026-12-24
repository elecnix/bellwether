// Tier 2: routes against the fake herdr socket. A child on a route starts
// behind the route's launcher, typed at the prompt of the pane its spawn
// created, and a bare child starts with herdr's agent.start. The cases cover
// the exact launch for a route, a route with a tier and a bare start, the
// refusals before any tab opens, a restart and a resume that change route in
// both directions on the same session, the record's route and key file path
// with the key never written anywhere, and a routed and a bare child side by
// side, both reporting. Every route, tier and variable name is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { DIALOG_NOTIFICATIONS } from '../../src/core/claude-hooks.ts';
import { bellwetherHome, claudeSettingsPath } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { hostName } from '../../src/core/spawn.ts';
import { requireHarness } from '../../src/core/harnesses/index.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { CallerIdentity, ChildRecord } from '../../src/core/types.ts';
import type { RestartHooks } from '../../src/core/restart.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr, type RecordedRequest, harnessStart, harnessStarts } from '../fixtures/fake-herdr.ts';
import { SHELL_PROMPT, fakeWorld, type FakePane, type FakeWorld } from '../fixtures/fake-world.ts';
import { CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { isolate } from '../fixtures/isolated.ts';

/** The model the claude entry gives a bare start, which a fixture never names itself. */
const BARE_MODEL = requireHarness('claude').bareModel as string;

const KEY_VALUE = 'example-tenant-key-value';

const ROUTES = {
  routes: {
    'example-router': {
      launcher: ['example-router', '--yes'],
      tiers: ['example-deep', 'example-fast'],
      defaultTier: 'example-deep',
      key: { env: 'EXAMPLE_ROUTER_KEY' },
      description: 'Its requests go through the example router.',
    },
  },
};

/** The credential document a launcher hands Claude Code on this route's behalf. */
const CREDENTIAL_SETTINGS = { apiKeyHelper: '/usr/local/bin/example-token', modelOverrides: { 'claude-opus-5': 'example-fast[1m]' } };

/** A route whose launcher supplies a credential through `--settings` of its own, as a routed harness does (issue #330). */
const CREDENTIAL_ROUTER = { routes: { 'example-router': { ...ROUTES.routes['example-router'], harnessArgs: { claude: ['--settings', JSON.stringify(CREDENTIAL_SETTINGS), '--dangerously-load-development-channels=server:example-one'] } } } };

interface Rig {
  fake: FakeHerdr;
  world: FakeWorld;
  client: HerdrClient;
  root: string;
  keyFile: string;
  tool: (name: string, args: Record<string, unknown>, caller?: CallerIdentity) => Promise<string>;
  parentId: string;
}

async function rig(t: test.TestContext, name: string, routes: unknown = ROUTES): Promise<Rig> {
  const { root } = isolate(t, 'bellwether-routes-');
  // The preload points BELLWETHER_ROUTES into its own root; each case writes its own file.
  const before = process.env['BELLWETHER_ROUTES'];
  const routesFile = path.join(root, 'routes.json');
  fs.writeFileSync(routesFile, JSON.stringify(routes));
  process.env['BELLWETHER_ROUTES'] = routesFile;
  t.after(() => {
    if (before === undefined) delete process.env['BELLWETHER_ROUTES'];
    else process.env['BELLWETHER_ROUTES'] = before;
  });
  const keyFile = path.join(root, 'tenant.key');
  fs.writeFileSync(keyFile, `${KEY_VALUE}\n`, { mode: 0o600 });

  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  const client = new HerdrClient({ socketPath: fake.socketPath });
  const parentId = saveParent(emptyParent('claude-code', name, '/work', { workspaceId: 'w1', host: hostName() })).id;
  const watcher = new Watcher({ client, parentId, onEntries: () => {} });
  const jobs = new Map<string, Promise<void>>();
  const hooks: RestartHooks = {
    defer: (key, job) => {
      if (!jobs.has(key)) jobs.set(key, job());
    },
    waitTimeoutMs: 300,
    deferTimeoutMs: 2_000,
    startupTimeoutMs: 3_000,
    redrawMs: 10,
  };
  const ctx: ToolContext = { client, clientFor: async () => client, parentId, watcher, restart: hooks };
  return { fake, world, client, root, keyFile, parentId, tool: (tool, args, caller) => runBellwetherTool(ctx, tool, args, caller) };
}

function calls(fake: FakeHerdr, method: string): RecordedRequest[] {
  return fake.requests.filter((request) => request.method === method);
}

function child(rig: Rig, name: string): ChildRecord {
  const found = readParent(rig.parentId)?.children.find((entry) => entry.name === name);
  assert.ok(found, `${name} is on the record`);
  return found;
}

function pane(rig: Rig, paneId: string): FakePane {
  const found = rig.world.panes.get(paneId);
  assert.ok(found, `pane ${paneId} exists`);
  return found;
}

/** The assignments of a typed routed line that set the tab's own variables, which every routed start names. */
function tabAssignments(started: FakePane): string[] {
  return (started.assignments ?? []).filter((word) => word.startsWith('BELLWETHER_'));
}

/** Everything Bellwether wrote under its home, as one string. */
function homeContents(): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(fs.readFileSync(full, 'utf8'));
    }
  };
  walk(bellwetherHome());
  return out.join('\n');
}

/** A bare claude child that ran on session sess-1, and its live pane. */
function liveBare(rig: Rig, extra: Partial<ChildRecord> = {}): void {
  const at = new Date(Date.now() - 60_000).toISOString();
  upsertChild(rig.parentId, { id: 'child-worker', name: 'worker', kind: 'claude', harness: 'claude-code', paneId: 'w1:p3', tabId: 'w1:t3', workspaceId: 'w1', host: LOCAL_HOST, origin: 'spawn', cwd: '/work/repo', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, session: { kind: 'id', value: 'sess-1' }, depth: 1, ...extra });
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-1' } });
}

test('via a route starts the launcher in front of claude, on the default tier, and records the route', async (t) => {
  const r = await rig(t, 'routes-spawn');
  const text = await r.tool('agent_spawn', { kind: 'claude', name: 'routed', cwd: '/work/repo', prompt: 'Do the thing.\nThen report.', via: 'example-router' });
  assert.match(text, /routed started as a claude agent in pane w1:p\d+, tab w1:t\d+, on route example-router:example-deep\./);
  const record = child(r, 'routed');
  assert.deepEqual(record.route, { name: 'example-router', tier: 'example-deep' });

  const started = pane(r, record.paneId);
  // The line names the tab's own variables in front of the launcher, as every routed start does (issue #681).
  assert.deepEqual(tabAssignments(started), started.assignments, 'the line assigns only the variables the tab carries');
  assert.deepEqual(started.launcher, ['example-router', '--yes', '--model', 'example-deep']);
  assert.equal(started.agent, 'claude');
  const mcp = path.join(bellwetherHome(), 'mcp', `${record.id}.json`);
  // The brief arrives after the start, as a message (issue #162).
  assert.deepEqual(started.args, [`--mcp-config=${mcp}`, `--settings=${claudeSettingsPath(record.id)}`, '--dangerously-load-development-channels=server:bellwether']);
  assert.equal(harnessStarts(r.fake).length, 0, 'herdr never started a bare claude');
  assert.deepEqual(calls(r.fake, 'agent.rename').map((request) => request.params), [{ target: record.paneId, name: 'routed' }]);
  // The startup dialog was answered, as for a bare claude child, and the
  // child is working on the brief herdr typed into its prompt.
  assert.equal(started.agent_status, 'working');
  assert.equal(started.name, 'routed');
});

test('via a route with a tier passes that tier, and a bare spawn types the harness behind `command`, with no launcher', async (t) => {
  const r = await rig(t, 'routes-tier');
  await r.tool('agent_spawn', { kind: 'claude', name: 'fast', cwd: '/work/repo', via: 'example-router', model: 'example-fast' });
  const fast = child(r, 'fast');
  assert.deepEqual(fast.route, { name: 'example-router', tier: 'example-fast' });
  assert.deepEqual(pane(r, fast.paneId).launcher, ['example-router', '--yes', '--model', 'example-fast']);
  assert.ok(!pane(r, fast.paneId).args?.includes('--model'), 'the harness gets no model of its own on a route');

  await r.tool('agent_spawn', { kind: 'claude', name: 'plain', cwd: '/work/repo', model: 'haiku' });
  const plain = child(r, 'plain');
  assert.equal(plain.route, undefined);
  const starts = harnessStarts(r.fake);
  assert.equal(starts.length, 1);
  assert.equal(starts[0]?.via, 'typed', 'a bare claude is typed behind `command`, so a shell function named claude cannot change it');
  assert.equal(starts[0]?.kind, 'claude');
  assert.deepEqual((starts[0]?.args as string[]).slice(0, 2), ['--model', 'haiku']);
  assert.equal(pane(r, plain.paneId).launcher, undefined);
});

test('a route that supplies its own --settings reaches claude as one document, holding the route\'s credential and Bellwether\'s own settings (issue #330)', async (t) => {
  const r = await rig(t, 'routes-settings', CREDENTIAL_ROUTER);
  await r.tool('agent_spawn', { kind: 'claude', name: 'credentialed', cwd: '/work/repo', via: 'example-router' });
  const record = child(r, 'credentialed');
  const started = pane(r, record.paneId);
  const flags = (started.args ?? []).filter((arg) => arg === '--settings' || arg.startsWith('--settings='));
  assert.equal(flags.length, 1, `Claude Code keeps one --settings, so one reaches it: ${JSON.stringify(started.args)}`);
  const file = claudeSettingsPath(record.id);
  assert.deepEqual(started.args, [
    '--dangerously-load-development-channels=server:example-one',
    `--mcp-config=${path.join(bellwetherHome(), 'mcp', `${record.id}.json`)}`,
    `--settings=${file}`,
    '--dangerously-load-development-channels=server:bellwether',
  ]);
  // The document the harness reads holds both sides: the route's credential,
  // and the hook, read set and channel that make the child report.
  const settings = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any>;
  assert.equal(settings['apiKeyHelper'], '/usr/local/bin/example-token', "the route's credential survived the merge");
  assert.deepEqual(settings['modelOverrides'], { 'claude-opus-5': 'example-fast[1m]' }, "and so did the route's model overrides");
  assert.equal(settings['hooks']?.Notification?.[0]?.matcher, DIALOG_NOTIFICATIONS.join('|'), "Bellwether's dialog hook is in the same document");
  assert.deepEqual(settings['permissions']?.additionalDirectories, [path.resolve(bellwetherHome())], 'and so is the read set');
  assert.deepEqual(settings['sandbox']?.filesystem?.allowRead, [path.resolve(bellwetherHome())]);
});

test('a route may name its settings file instead of inline JSON, and a key both documents state is decided by name', async (t) => {
  const routeFile = path.join(os.tmpdir(), `bw-route-settings-${process.pid}.json`);
  fs.writeFileSync(routeFile, JSON.stringify({ apiKeyHelper: '/usr/local/bin/example-token', permissions: { additionalDirectories: ['/example/route-dir'] } }));
  t.after(() => fs.rmSync(routeFile, { force: true }));
  const routes = { routes: { 'example-router': { ...ROUTES.routes['example-router'], harnessArgs: { claude: [`--settings=${routeFile}`] } } } };
  const r = await rig(t, 'routes-settings-file', routes);
  await r.tool('agent_spawn', { kind: 'claude', name: 'filed', cwd: '/work/repo', via: 'example-router' });
  const record = child(r, 'filed');
  const settings = JSON.parse(fs.readFileSync(claudeSettingsPath(record.id), 'utf8')) as Record<string, any>;
  assert.equal(settings['apiKeyHelper'], '/usr/local/bin/example-token', 'the file the route names was read');
  // A list both documents state keeps every entry, so neither side loses a directory.
  assert.deepEqual(settings['permissions']?.additionalDirectories, [path.resolve(bellwetherHome()), '/example/route-dir']);

  // A restart writes the document again, from the route that child still runs on.
  await r.tool('agent_restart', { target: 'filed' });
  const restarted = child(r, 'filed');
  const again = JSON.parse(fs.readFileSync(claudeSettingsPath(restarted.id), 'utf8')) as Record<string, any>;
  assert.equal(again['apiKeyHelper'], '/usr/local/bin/example-token', 'the restarted child keeps the route\'s credential');
  assert.equal(again['hooks']?.Notification?.[0]?.matcher, DIALOG_NOTIFICATIONS.join('|'));
});

test("a --settings in the caller's args merges into the child's own document, so Bellwether's hook and plugin switch stay on its line (issue #837)", async (t) => {
  // The caller's copy of a launcher's settings, as a session hands one through args.
  const callerFile = path.join(os.tmpdir(), `bw-caller-settings-${process.pid}.json`);
  fs.writeFileSync(callerFile, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://router.example.test' }, permissions: { deny: ['Read(/example/caller-dir/**)'] } }));
  t.after(() => fs.rmSync(callerFile, { force: true }));
  const r = await rig(t, 'routes-caller-settings', CREDENTIAL_ROUTER);
  await r.tool('agent_spawn', { kind: 'claude', name: 'twin', cwd: '/work/repo', via: 'example-router', args: ['--settings', callerFile, '--effort', 'high'] });
  const record = child(r, 'twin');
  const started = pane(r, record.paneId);
  const file = claudeSettingsPath(record.id);
  const flags = (started.args ?? []).filter((arg) => arg === '--settings' || arg.startsWith('--settings='));
  assert.deepEqual(flags, [`--settings=${file}`], `one --settings reaches Claude Code, and it is the child's own file: ${JSON.stringify(started.args)}`);
  assert.ok(started.args?.includes('--effort') && started.args.includes('high'), 'the caller\'s other arguments stay on the line');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any>;
  assert.equal(settings['hooks']?.Notification?.[0]?.matcher, DIALOG_NOTIFICATIONS.join('|'), "Bellwether's dialog hook survives the caller's document");
  assert.equal(settings['apiKeyHelper'], '/usr/local/bin/example-token', "and so does the route's credential");
  assert.equal(settings['env']?.ANTHROPIC_BASE_URL, 'https://router.example.test', "the caller's document is in the same file");
  assert.deepEqual(settings['permissions']?.additionalDirectories, [path.resolve(bellwetherHome())], "Bellwether's read set stays");
  assert.deepEqual(settings['permissions']?.deny, ['Read(/example/caller-dir/**)'], "beside the caller's own rule");

  // A bare spawn takes an inline document the same way.
  await r.tool('agent_spawn', { kind: 'claude', name: 'inline', cwd: '/work/repo', via: 'none', args: ['--settings={"effortLevel":"high"}'] });
  const bare = child(r, 'inline');
  const bareFlags = (pane(r, bare.paneId).args ?? []).filter((arg) => arg === '--settings' || arg.startsWith('--settings='));
  assert.deepEqual(bareFlags, [`--settings=${claudeSettingsPath(bare.id)}`]);
  const inline = JSON.parse(fs.readFileSync(claudeSettingsPath(bare.id), 'utf8')) as Record<string, any>;
  assert.equal(inline['effortLevel'], 'high');
  assert.equal(inline['hooks']?.Notification?.[0]?.matcher, DIALOG_NOTIFICATIONS.join('|'));
});

test("a --settings in the caller's args that names no readable JSON object stops the spawn before the record (issue #837)", async (t) => {
  const r = await rig(t, 'routes-caller-settings-refused');
  const missing = path.join(os.tmpdir(), `bw-caller-settings-missing-${process.pid}.json`);
  await assert.rejects(r.tool('agent_spawn', { kind: 'claude', name: 'lost', cwd: '/work/repo', args: ['--settings', missing] }), /lost was not started: args hands claude --settings file .* which cannot be read: .*ENOENT/);
  await assert.rejects(r.tool('agent_spawn', { kind: 'claude', name: 'listy', cwd: '/work/repo', args: ['--settings={"effortLevel":'] }), /listy was not started: args hands claude a --settings that is not JSON: /);
  assert.equal(calls(r.fake, 'tab.create').length, 0, 'no tab opened');
  assert.deepEqual(readParent(r.parentId)?.children, []);
});

test('a route that names --settings for a harness whose launch takes no settings document is refused by name', async (t) => {
  const r = await rig(t, 'routes-settings-refused', { routes: { 'example-router': { ...ROUTES.routes['example-router'], harnessArgs: { pi: ['--settings', '{"apiKeyHelper":"/x"}'] } } } });
  await assert.rejects(r.tool('agent_spawn', { kind: 'pi', name: 'piped', cwd: '/work/repo', via: 'example-router' }), /piped was not started: route example-router hands pi a --settings, and a pi child's launch takes no settings document to fold it into\. Drop it from harnessArgs for pi in .*routes\.json\./);
  assert.equal(calls(r.fake, 'tab.create').length, 0, 'no tab opened');
  assert.deepEqual(readParent(r.parentId)?.children, []);
});

test('a bare child starts behind `command`, so a shell function named after its harness cannot change its arguments (issue #133)', async (t) => {
  const r = await rig(t, 'routes-shell-function');
  // The operator's startup files wrap claude to add development channels of their own.
  r.world.shellFunctions.set('claude', ['--dangerously-load-development-channels', 'server:example-one', 'server:example-two']);
  r.world.shellFunctions.set('pi', ['--provider', 'example-provider']);

  await r.tool('agent_spawn', { kind: 'claude', name: 'plain', cwd: '/work/repo', prompt: 'Do the thing.' });
  const record = child(r, 'plain');
  const started = pane(r, record.paneId);
  assert.match(started.typed ?? '', /^command claude /, 'the launch line names claude behind `command`');
  const mcp = path.join(bellwetherHome(), 'mcp', `${record.id}.json`);
  assert.deepEqual(started.args, [`--mcp-config=${mcp}`, `--settings=${claudeSettingsPath(record.id)}`, '--dangerously-load-development-channels=server:bellwether'], 'the child got exactly the arguments Bellwether chose');
  assert.equal(started.agent_status, 'working', 'the channel question was answered, and the child took the brief herdr typed');
  assert.equal(started.name, 'plain', 'the agent is named after its detection');

  await r.tool('agent_spawn', { kind: 'pi', name: 'pi-plain', cwd: '/work/repo', model: 'example-model', provider: 'example-host' });
  const pi = pane(r, child(r, 'pi-plain').paneId);
  assert.match(pi.typed ?? '', /^command pi /);
  assert.ok(!pi.args?.includes('example-provider'), `the pi function ran: ${JSON.stringify(pi.args)}`);
});

test('each mismatch is refused by name before any tab opens', async (t) => {
  const r = await rig(t, 'routes-refusals');
  await assert.rejects(r.tool('agent_spawn', { kind: 'claude', name: 'a', model: 'example-fast' }), {
    message: 'a was not started: model example-fast is a tier of route example-router, not a model claude knows. Add via example-router.',
  });
  await assert.rejects(r.tool('agent_spawn', { kind: 'claude', name: 'b', via: 'example-router', model: 'haiku' }), /b was not started: model haiku is not a tier of route example-router, which takes example-deep, example-fast\. Drop model to run on its default tier example-deep, or drop via to run haiku bare\./);
  const missing = path.join(r.root, 'no-such.key');
  await assert.rejects(r.tool('agent_spawn', { kind: 'claude', name: 'c', via: 'example-router', key_file: missing }), {
    message: `c was not started: key_file ${missing} does not exist. Pass the path of a file that holds the key, or drop key_file.`,
  });
  const empty = path.join(r.root, 'empty.key');
  fs.writeFileSync(empty, '');
  await assert.rejects(r.tool('agent_spawn', { kind: 'claude', name: 'd', via: 'example-router', key_file: empty }), /d was not started: key_file .* is empty\./);
  await assert.rejects(r.tool('agent_spawn', { kind: 'claude', name: 'e', via: 'example-other' }), /via example-other names no route in .*routes\.json\. Routes defined there: example-router\./);
  await assert.rejects(r.tool('agent_spawn', { kind: 'claude', name: 'f', key_file: r.keyFile }), /key_file needs via/);
  // The first thing someone meets after installing: no routes file at all.
  fs.rmSync(process.env['BELLWETHER_ROUTES'] as string);
  await assert.rejects(r.tool('agent_spawn', { kind: 'claude', name: 'g', via: 'example-router' }), /g was not started: via example-router names a route, and the routes file .*routes\.json does not exist\. Create it with a route named example-router/);
  assert.equal(calls(r.fake, 'tab.create').length, 0, 'no tab opened');
  assert.deepEqual(readParent(r.parentId)?.children, [], 'no record left behind');
});

test('the record carries the route and the key file path, and the key itself appears nowhere', async (t) => {
  const r = await rig(t, 'routes-key');
  await r.tool('agent_spawn', { kind: 'claude', name: 'tenant', cwd: '/work/repo', via: 'example-router', key_file: r.keyFile });
  const record = child(r, 'tenant');
  assert.deepEqual(record.route, { name: 'example-router', tier: 'example-deep', keyFile: r.keyFile });
  const started = pane(r, record.paneId);
  assert.deepEqual(started.assignments?.filter((word) => !tabAssignments(started).includes(word)), [`EXAMPLE_ROUTER_KEY=$(cat ${r.keyFile})`]);
  assert.doesNotMatch(started.typed ?? '', new RegExp(KEY_VALUE));
  assert.doesNotMatch(JSON.stringify(r.fake.requests), new RegExp(KEY_VALUE), 'no herdr request carries the key');
  assert.doesNotMatch(homeContents(), new RegExp(KEY_VALUE), 'nothing Bellwether wrote holds the key');
  const listed = await r.tool('agent_list', {});
  assert.match(listed, /^name\tkind\tvia\troute\tstate/);
  assert.match(listed, /^tenant\tclaude\texample-router:example-deep \(key file\)\t/m);
});

test('a restart moves a bare child onto a route and back off it, keeping its session id both ways', async (t) => {
  const r = await rig(t, 'routes-restart');
  liveBare(r);

  const onto = await r.tool('agent_restart', { target: 'worker', via: 'example-router', model: 'example-fast' });
  assert.match(onto, /It moved from route bare to example-router:example-fast, on the same session\./);
  assert.match(onto, /The session id matches\./);
  let record = child(r, 'worker');
  assert.equal(record.id, 'child-worker');
  assert.deepEqual(record.route, { name: 'example-router', tier: 'example-fast' });
  assert.equal(record.session?.value, 'sess-1');
  let started = pane(r, record.paneId);
  assert.deepEqual(started.launcher, ['example-router', '--yes', '--model', 'example-fast']);
  assert.deepEqual(started.args?.slice(-2), ['--resume', 'sess-1']);
  assert.equal(started.agent_session?.value, 'sess-1');
  assert.equal(harnessStarts(r.fake).length, 0);

  // Without via, a restart keeps the route it runs on.
  await r.tool('agent_restart', { target: 'worker' });
  record = child(r, 'worker');
  assert.deepEqual(record.route, { name: 'example-router', tier: 'example-fast' });
  assert.deepEqual(pane(r, record.paneId).launcher, ['example-router', '--yes', '--model', 'example-fast']);

  const off = await r.tool('agent_restart', { target: 'worker', via: 'none' });
  assert.match(off, /It moved from route example-router:example-fast to bare, on the same session\./);
  record = child(r, 'worker');
  assert.equal(record.route, undefined);
  assert.equal(record.session?.value, 'sess-1');
  started = pane(r, record.paneId);
  assert.equal(started.launcher, undefined, 'a bare restart types no launcher');
  const bare = harnessStarts(r.fake);
  assert.equal(bare.length, 1);
  const args = bare[0]?.args as string[];
  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'sess-1']);
  assert.equal(started.agent_session?.value, 'sess-1');
});

test('a parent session restarts through a route, and its record keeps the route and the tier it ran', async (t) => {
  const r = await rig(t, 'routes-parent');
  const target = saveParent(emptyParent('claude-code', 'ops-routed', bellwetherHome(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p7' })).id;
  r.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', name: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-routed' }, screen: CLAUDE_EMPTY });

  const text = await r.tool('agent_restart', { target: 'ops-routed', via: 'example-router' });
  assert.match(text, /Restarted ops: kept pane w1:p7/);
  assert.match(text, /with example-router --yes --model example-deep claude .*--resume ops-routed/, 'the reply names the launcher that runs');
  const record = readParent(target);
  assert.deepEqual(record?.route, { name: 'example-router', tier: 'example-deep' });
  assert.equal(record?.bareModel, undefined);
  const kept = pane(r, 'w1:p7');
  assert.deepEqual(kept.launcher, ['example-router', '--yes', '--model', 'example-deep']);
  assert.deepEqual(kept.assignments, ['BELLWETHER_ROUTE=example-router', 'BELLWETHER_ROUTE_TIER=example-deep'], 'the kept pane carries the route its session reports');
  assert.equal(kept.agent_session?.value, 'ops-routed');
});

test('a parent session leaving a route keeps the model its bare start names', async (t) => {
  const r = await rig(t, 'routes-parent-off');
  const target = saveParent(emptyParent('claude-code', 'ops-leaving', bellwetherHome(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p7', route: { name: 'example-router', tier: 'example-deep' } })).id;
  r.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', name: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-leaving' }, screen: CLAUDE_EMPTY });

  const text = await r.tool('agent_restart', { target: 'ops-leaving', via: 'none' });
  assert.match(text, new RegExp(`It starts bare with --model ${BARE_MODEL}\\.`));
  const record = readParent(target);
  assert.equal(record?.route, undefined);
  assert.equal(record?.bareModel, BARE_MODEL);
  assert.equal(pane(r, 'w1:p7').launcher, undefined, 'a bare restart types no launcher');
  assert.deepEqual(pane(r, 'w1:p7').assignments, [], 'a session that left a route no longer reports one');
});

test('a self restart onto a route is kept on the record until the daemon acts', async (t) => {
  const r = await rig(t, 'routes-self');
  liveBare(r);
  const reply = await r.tool('agent_restart', { via: 'example-router' }, { childId: 'child-worker', paneId: 'w1:p3' });
  assert.match(reply, /Restart requested for worker/);
  assert.match(reply, /example-router --yes --model example-deep claude --resume sess-1/);
  assert.match(reply, /It moved from route bare to example-router:example-deep/);
  assert.deepEqual(child(r, 'worker').restartRoute, { via: 'example-router' });
});

test('a resume of a retired child changes route in both directions on the same session', async (t) => {
  const r = await rig(t, 'routes-resume');
  liveBare(r);
  r.world.panes.delete('w1:p3');

  const onto = await r.tool('agent_spawn', { resume: 'worker', prompt: 'Carry on.', via: 'example-router', key_file: r.keyFile });
  assert.match(onto, /worker resumed session sess-1 in pane w1:p\d+, as the same child child-worker, on route example-router:example-deep \(key file\)\./);
  let record = child(r, 'worker');
  assert.deepEqual(record.route, { name: 'example-router', tier: 'example-deep', keyFile: r.keyFile });
  let started = pane(r, record.paneId);
  assert.deepEqual(started.launcher, ['example-router', '--yes', '--model', 'example-deep']);
  assert.ok(started.args?.includes('--resume') && started.args.includes('sess-1'));

  // A resume that names a different route for a live child would only message it, so it is refused.
  await assert.rejects(r.tool('agent_spawn', { resume: 'worker', prompt: 'x', via: 'none' }), /worker is alive in pane .* on route example-router:example-deep \(key file\), so a resume would only message it and could not move it to bare\. Call agent_restart/);

  r.world.panes.delete(record.paneId);
  const off = await r.tool('agent_spawn', { resume: 'worker', prompt: 'Carry on bare.', via: 'none' });
  assert.match(off, /on route bare\./);
  record = child(r, 'worker');
  assert.equal(record.route, undefined);
  started = pane(r, record.paneId);
  assert.equal(started.launcher, undefined);
  assert.equal(started.agent_session?.value, 'sess-1');
});

test('a resume that names no route keeps the one the child ran on, with its key file', async (t) => {
  const r = await rig(t, 'routes-keep');
  liveBare(r, { route: { name: 'example-router', tier: 'example-fast', keyFile: r.keyFile } });
  r.world.panes.delete('w1:p3');
  await r.tool('agent_spawn', { resume: 'worker', prompt: 'Carry on.' });
  const record = child(r, 'worker');
  assert.deepEqual(record.route, { name: 'example-router', tier: 'example-fast', keyFile: r.keyFile });
  const resumed = pane(r, record.paneId);
  assert.deepEqual(resumed.assignments?.filter((word) => !tabAssignments(resumed).includes(word)), [`EXAMPLE_ROUTER_KEY=$(cat ${r.keyFile})`]);
});

/** The model flags on the line of the newest start of `worker`, each with its value. */
function modelFlags(rig: Rig): string[] {
  const args = pane(rig, child(rig, 'worker').paneId).args ?? [];
  return args.flatMap((arg, at) => (arg === '--model' ? [args[at + 1] ?? ''] : arg.startsWith('--model=') ? [arg.slice('--model='.length)] : []));
}

test('a resume that names no model starts on the model the last bare launch named, and the record keeps it', async (t) => {
  const r = await rig(t, 'routes-resume-model');
  liveBare(r, { bareModel: 'example-model-a' });
  r.world.panes.delete('w1:p3');

  const text = await r.tool('agent_spawn', { resume: 'worker', prompt: 'Carry on.' });
  assert.match(text, /^worker started on model example-model-a\. That model came from its Bellwether record/m, 'the reply says where the model came from');
  assert.deepEqual(modelFlags(r), ['example-model-a'], 'the harness starts on the recorded model');
  assert.equal(child(r, 'worker').bareModel, 'example-model-a', 'the record keeps the model for the next start');

  // A second resume replays it again, so nothing erased it on the way.
  r.world.panes.delete(child(r, 'worker').paneId);
  await r.tool('agent_spawn', { resume: 'worker', prompt: 'Carry on again.' });
  assert.deepEqual(modelFlags(r), ['example-model-a']);
});

test('a restart that takes its model from the record says so, and one that names a model does not', async (t) => {
  const r = await rig(t, 'routes-restart-model-note');
  liveBare(r, { bareModel: BARE_MODEL });
  pane(r, 'w1:p3').screen = CLAUDE_EMPTY;
  const kept = await r.tool('agent_restart', { target: 'worker' });
  assert.deepEqual(modelFlags(r), [BARE_MODEL]);
  assert.match(kept, new RegExp(`^worker started on model ${BARE_MODEL}, Claude Code's own default\\. That model came from its Bellwether record`, 'm'));

  const live = pane(r, child(r, 'worker').paneId);
  live.agent_status = 'idle';
  live.screen = CLAUDE_EMPTY;
  const named = await r.tool('agent_restart', { target: 'worker', model: 'example-model-b' });
  assert.deepEqual(modelFlags(r), ['example-model-b']);
  assert.doesNotMatch(named, /started on model/);
});

test('a resume that fails puts the recorded bare model back', async (t) => {
  const r = await rig(t, 'routes-resume-model-fails');
  liveBare(r, { bareModel: 'example-model-a' });
  r.world.panes.delete('w1:p3');

  const answer = r.world.respond.bind(r.world);
  let recorded: string | undefined;
  r.world.respond = (request) => {
    if (request.method !== 'tab.create') return answer(request);
    recorded = child(r, 'worker').bareModel;
    return { error: { code: 'internal', message: 'example refusal of the tab' } };
  };
  // The resume names a model of its own, so its launch reaches the record before the tab fails.
  await assert.rejects(r.tool('agent_spawn', { resume: 'worker', prompt: 'Carry on.', model: 'example-model-b' }), /example refusal of the tab/);
  assert.equal(recorded, 'example-model-b', 'the record named the new launch when the tab was asked for');
  assert.equal(child(r, 'worker').bareModel, 'example-model-a', 'the failed resume leaves the model the child had');
});

test('a resume whose start fails after its tab opened undoes its pane first, then puts the record back, and names a pane it could not close', async (t) => {
  const r = await rig(t, 'routes-resume-start-fails');
  liveBare(r, { bareModel: 'example-model-a' });
  r.world.panes.delete('w1:p3');
  const before = child(r, 'worker');

  const answer = r.world.respond.bind(r.world);
  let atClose: ChildRecord | undefined;
  r.world.respond = (request) => {
    if (harnessStart(request) !== undefined) return { error: { code: 'agent_start_failed', message: 'example refusal of the start' } };
    if (request.method !== 'pane.close') return answer(request);
    atClose = child(r, 'worker');
    return { error: { code: 'busy', message: 'example refusal of the close' } };
  };
  const error = await r.tool('agent_spawn', { resume: 'worker', prompt: 'Carry on.', model: 'example-model-b' }).then(() => '', (fault: Error) => fault.message);
  const opened = atClose?.paneId ?? '';
  assert.ok(opened && opened !== before.paneId, 'the undo closes its pane while the record still names it');
  assert.equal(atClose?.bareModel, 'example-model-b', 'and still names the launch that failed');
  assert.match(error, /example refusal of the start/);
  assert.ok(error.includes(`Closing pane ${opened} failed, so it may still be open and something may still run in it: `), error);
  const after = child(r, 'worker');
  assert.equal(after.bareModel, 'example-model-a', 'the failed resume leaves the model the child had');
  assert.equal(after.paneId, before.paneId, 'and its last pane');
  assert.ok(after.exitedAt, 'and the child as exited');
});

test('a resume that names a model or a route never replays the recorded bare model', async (t) => {
  const r = await rig(t, 'routes-resume-model-wins');
  liveBare(r, { bareModel: 'example-model-a' });
  r.world.panes.delete('w1:p3');

  const named = await r.tool('agent_spawn', { resume: 'worker', prompt: 'Carry on.', model: 'example-model-b' });
  assert.doesNotMatch(named, /started on model/, 'the caller knows the model it named');
  assert.deepEqual(modelFlags(r), ['example-model-b'], 'the model the caller names wins');
  assert.equal(child(r, 'worker').bareModel, 'example-model-b', 'and the record takes it');

  r.world.panes.delete(child(r, 'worker').paneId);
  await r.tool('agent_spawn', { resume: 'worker', prompt: 'Carry on.', via: 'example-router' });
  assert.deepEqual(pane(r, child(r, 'worker').paneId).launcher, ['example-router', '--yes', '--model', 'example-deep'], 'the route picks the tier');
  assert.deepEqual(modelFlags(r), [], 'and the harness gets no model of its own');
  assert.equal(child(r, 'worker').bareModel, undefined, 'the route clears the bare model');

  r.world.panes.delete(child(r, 'worker').paneId);
  await r.tool('agent_spawn', { resume: 'worker', prompt: 'Carry on.', via: 'none' });
  assert.deepEqual(modelFlags(r), [BARE_MODEL], 'a child that leaves its route gets the entry default, not the model from before the route');
});

test('a routed child and a bare child run side by side, and both report', async (t) => {
  const r = await rig(t, 'routes-both');
  await r.tool('agent_spawn', { kind: 'claude', name: 'routed', cwd: '/work/a', via: 'example-router' });
  await r.tool('agent_spawn', { kind: 'claude', name: 'plain', cwd: '/work/b' });
  const routed = child(r, 'routed');
  const plain = child(r, 'plain');
  assert.equal(await r.tool('parent_report', { status: 'done', text: 'routed finished' }, { childId: routed.id, paneId: routed.paneId }), 'Reported done to the parent, as routed.');
  assert.equal(await r.tool('parent_report', { status: 'done', text: 'plain finished' }, { childId: plain.id, paneId: plain.paneId }), 'Reported done to the parent, as plain.');
  const listed = await r.tool('agent_list', {});
  assert.match(listed, /^routed\tclaude\texample-router:example-deep\t/m);
  assert.match(listed, /^plain\tclaude\tbare\t/m);
});

test('a pi child on a route runs behind the launcher with its extension, and inherits no provider and model pair', async (t) => {
  const r = await rig(t, 'routes-pi');
  const caller = { model: { provider: 'openrouter', id: 'example-parent-model' } };
  const ctxTool = (args: Record<string, unknown>): Promise<string> => runBellwetherTool({ client: r.client, clientFor: async () => r.client, parentId: r.parentId, watcher: new Watcher({ client: r.client, parentId: r.parentId, onEntries: () => {} }) }, 'agent_spawn', args, caller);
  // pi's own settings name a model the route never uses, so a guessed pair would contradict the route.
  const agentDir = process.env['PI_CODING_AGENT_DIR'] ?? '';
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ enabledModels: ['example-hosted/deepseek-v4.1-flash'] }));
  const reply = await ctxTool({ kind: 'pi', name: 'pirouted', cwd: '/work/repo', prompt: 'Do it.', via: 'example-router', model: 'example-fast' });
  assert.match(reply, /pirouted runs on route example-router on tier example-fast, and the launcher picks the provider and model there, so Bellwether names no pair it guessed\./);
  assert.doesNotMatch(reply, /deepseek-v4\.1-flash/, 'a prediction that contradicts the route is not made (issue #330)');
  const record = child(r, 'pirouted');
  assert.deepEqual(record.route, { name: 'example-router', tier: 'example-fast' });
  assert.equal(record.model, undefined, 'the tier picks the model, not the parent pair');
  const started = pane(r, record.paneId);
  assert.deepEqual(started.launcher, ['example-router', '--yes', '--model', 'example-fast']);
  assert.equal(started.agent, 'pi');
  assert.equal(started.args?.[0], '-e');
  assert.ok(!started.args?.includes('--provider') && !started.args?.includes('--model'));
  await assert.rejects(ctxTool({ kind: 'pi', name: 'pihalf', via: 'example-router', provider: 'openrouter' }), /provider applies to a bare pi start, and on route example-router the tier picks the model\. Drop provider, or pass via none\./);
});

/** pi's own provider file for a case, on the agent directory the test preload points at. */
function piModels(apiKey: string, provider = 'example-host'): void {
  const agentDir = process.env['PI_CODING_AGENT_DIR'] ?? '';
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { [provider]: { baseUrl: 'https://example.invalid/v1', api: 'openai-completions', apiKey, models: [{ id: 'example-deep' }, { id: 'example-model' }] } } }));
}

/** The environment the spawn opened the child's tab with. */
function tabEnv(rig: Rig): Record<string, string> {
  const opened = calls(rig.fake, 'tab.create').at(-1);
  assert.ok(opened, 'a tab was created');
  return (opened.params['env'] ?? {}) as Record<string, string>;
}

/** Make this session a child of another parent here, so its route sits on its own child record. */
function underAParent(rig: Rig, route: { name: string; tier?: string }): void {
  const boss = saveParent(emptyParent('claude-code', 'boss', '/work', { workspaceId: 'w1', host: hostName() }));
  const at = new Date(Date.now() - 60_000).toISOString();
  upsertChild(boss.id, { id: 'child-session', name: 'session', kind: 'pi', harness: 'pi', paneId: 'w1:p2', host: LOCAL_HOST, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, route });
  const record = readParent(rig.parentId);
  assert.ok(record);
  record.depth = 1;
  record.childId = 'child-session';
  saveParent(record);
}

test('a bare pi spawn takes the route of the session that spawned it, so the launcher supplies its key (#401)', async (t) => {
  const r = await rig(t, 'routes-inherit');
  piModels('$EXAMPLE_ROUTER_KEY');
  underAParent(r, { name: 'example-router', tier: 'example-fast' });
  const caller = { paneId: 'w1:p2', childId: 'child-session', model: { provider: 'example-host', id: 'example-model' } };
  const reply = await r.tool('agent_spawn', { kind: 'pi', name: 'heir', cwd: '/work/repo', prompt: 'Do it.' }, caller);
  assert.match(reply, /The route came from this session: a bare pi child takes this session's provider and model, and the launcher of route example-router:example-fast supplies the key that pair reads\./);
  const record = child(r, 'heir');
  assert.deepEqual(record.route, { name: 'example-router', tier: 'example-fast' }, 'the route is on the record, not only the names');
  assert.equal(record.model, undefined, 'the tier picks the pair, so no guessed pair is recorded');
  const started = pane(r, record.paneId);
  assert.deepEqual(started.launcher, ['example-router', '--yes', '--model', 'example-fast']);
  assert.equal(started.agent, 'pi');
  assert.ok(!started.args?.includes('--provider'), 'the launcher picks the pair, so no provider flag reaches pi');
  assert.equal(tabEnv(r).BELLWETHER_ROUTE, 'example-router', 'the tab reports the route, so a child of this child can inherit it');
  assert.equal(tabEnv(r).BELLWETHER_ROUTE_TIER, 'example-fast');
});

test('a session whose record lives on another machine reports its own route, and its bare pi child inherits that (#401)', async (t) => {
  const r = await rig(t, 'routes-reported');
  piModels('$EXAMPLE_ROUTER_KEY');
  const caller = { model: { provider: 'example-host', id: 'example-model' }, route: { name: 'example-router', tier: 'example-deep' } };
  await r.tool('agent_spawn', { kind: 'pi', name: 'reported', cwd: '/work/repo' }, caller);
  const record = child(r, 'reported');
  assert.deepEqual(record.route, { name: 'example-router', tier: 'example-deep' });
  assert.deepEqual(pane(r, record.paneId).launcher, ['example-router', '--yes', '--model', 'example-deep']);
});

test('a bare pi spawn whose key only a route supplies is refused, and the route is named (#401)', async (t) => {
  const r = await rig(t, 'routes-needs-key');
  piModels('$EXAMPLE_ROUTER_KEY');
  const caller = { model: { provider: 'example-host', id: 'example-deep' } };
  await assert.rejects(r.tool('agent_spawn', { kind: 'pi', name: 'keyless', cwd: '/work/repo' }, caller), (error: Error) => {
    assert.match(error.message, /^keyless was not started: provider example-host takes its key from \$EXAMPLE_ROUTER_KEY in pi's models\.json, and a bare child starts with nothing that exports it, so every turn would fail to resolve the key\./);
    assert.match(error.message, /Model example-deep is a tier of route example-router, and passing via example-router with model example-deep starts the child behind the launcher that supplies it\./);
    assert.match(error.message, /A caller that names both provider and model starts the child bare/);
    return true;
  });
  assert.equal(calls(r.fake, 'tab.create').length, 0, 'no tab opened');
  assert.deepEqual(readParent(r.parentId)?.children, [], 'no record left behind');

  // The same provider with a literal key starts bare: nothing is refused that could work.
  piModels('example-literal-key');
  await r.tool('agent_spawn', { kind: 'pi', name: 'literal', cwd: '/work/repo' }, caller);
  assert.equal(child(r, 'literal').route, undefined);

  // A caller that names the pair itself has decided, so its bare child starts.
  piModels('$EXAMPLE_ROUTER_KEY');
  await r.tool('agent_spawn', { kind: 'pi', name: 'stated', cwd: '/work/repo', provider: 'example-host', model: 'example-model' }, caller);
  assert.equal(child(r, 'stated').route, undefined, 'a named pair starts bare, and a failed turn is reported');
});
