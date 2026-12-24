// Tier 2: the launch arguments a restart adds, removes and replays (issue
// #884). The first half runs on the fake herdr socket with a parent daemon in
// this process: the arguments an agent_spawn gave survive a restart, a restart
// adds and removes some, and --dangerously-skip-permissions, --permission-mode
// acceptEdits, --add-dir and no flag at all each reach the line through a
// parent's restart and a self-restart, with no card, no inbox and no ceiling.
// The second half joins two machines with the fake ssh, as
// remote-self-restart.test.ts does: a far self-restart with fewer flags, one
// with more, and a parent that gives a far child a flag its own line lacks.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, saveRelayRecord } from '../../src/core/relay-records.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { type Inbox } from '../../src/core/send.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { parseArgs, restartToolInput } from '../../src/cli/flags.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { armPendingRestarts, armRestartFromAfar, learnRelayRestart, type RestartHooks } from '../../src/core/restart.ts';
import { restartPhase } from '../../src/core/requests.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import { harnessStarts, harnessStart, startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { isolate } from '../fixtures/isolated.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';

// ---------------------------------------------------------------------------
// A parent session's own daemon, on this machine.
// ---------------------------------------------------------------------------

const SESSION_1 = { agent: 'claude', kind: 'id' as const, source: 'herdr:claude', value: 'sess-1' };

interface Rig {
  fake: FakeHerdr;
  world: FakeWorld;
  client: HerdrClient;
}

async function herdr(t: test.TestContext): Promise<Rig> {
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  return { fake, world, client: new HerdrClient({ socketPath: fake.socketPath }) };
}

function parent(session: string, extra: Partial<ReturnType<typeof emptyParent>> = {}): string {
  return saveParent(emptyParent('claude-code', session, '/work', { workspaceId: 'w1', host: 'local', ...extra })).id;
}

function worker(extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  return {
    id: 'child-worker',
    name: 'worker',
    kind: 'claude',
    harness: 'claude-code',
    paneId: 'w1:p3',
    tabId: 'w1:t3',
    workspaceId: 'w1',
    host: 'local',
    origin: 'spawn',
    cwd: '/work/repo',
    startedAt: at,
    lastStatus: 'idle',
    statusChangedAt: at,
    lastBusyAt: at,
    session: { kind: 'id', value: 'sess-1' },
    depth: 1,
    ...extra,
  };
}

function live(world: FakeWorld, extra: Partial<Parameters<FakeWorld['add']>[0]> = {}): void {
  world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: SESSION_1, ...extra });
}

interface LocalTool {
  tool: (name: string, args: Record<string, unknown>, caller?: { childId?: string; paneId?: string }) => Promise<string>;
  hooks: RestartHooks;
  jobs: Promise<unknown>[];
}

function context(id: string, rig: Rig, extra: Partial<RestartHooks> = {}): LocalTool {
  const watcher = new Watcher({ client: rig.client, parentId: id, onEntries: () => {} });
  const jobs: Promise<unknown>[] = [];
  const hooks: RestartHooks = {
    waitTimeoutMs: 300,
    deferTimeoutMs: 2_000,
    startupTimeoutMs: 3_000,
    redrawMs: 10,
    sessionReportMs: 600,
    defer: (_key, job) => void jobs.push(job()),
    ...extra,
  };
  const ctx: ToolContext = { client: rig.client, clientFor: async () => rig.client, parentId: id, watcher, restart: hooks };
  return { tool: (name, args, caller = {}) => runBellwetherTool(ctx, name, args, caller), hooks, jobs };
}

test('the arguments an agent_spawn gave survive a restart, and a restart adds and removes some', async (t) => {
  isolate(t, 'bellwether-restart-args-');
  let fake: FakeHerdr | undefined;
  const started = await startFakeHerdr({
    respond: (request) => {
      if (harnessStart(request) !== undefined) setTimeout(() => fake?.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p1', agent_status: 'idle' } }), 20);
      return undefined;
    },
  });
  fake = started;
  t.after(() => started.stop());
  const client = new HerdrClient({ socketPath: started.socketPath });
  const record = saveParent(emptyParent('claude-code', 'restart-args-spawner', '/work', { workspaceId: 'w1', host: 'local' }));
  const { child } = await spawnChild(client, record, { kind: 'claude', name: 'worker', cwd: '/work/repo', args: ['--permission-mode', 'plan', '--verbose'] });
  assert.deepEqual(child.argPlan, { spawn: ['--permission-mode', 'plan', '--verbose'] }, 'the record keeps what the spawn gave');
  const first = harnessStarts(started)[0]?.args ?? [];
  assert.ok(first.includes('--permission-mode') && first.includes('--verbose'), `the spawn line carries them: ${first.join(' ')}`);

  // A restart, with no change, replays them.
  const rig = await herdr(t);
  upsertChild(record.id, { ...child, paneId: 'w1:p3', tabId: 'w1:t3', lastStatus: 'idle', session: { kind: 'id', value: 'sess-1' } });
  live(rig.world, { pane_id: 'w1:p3' });
  const ctx = context(record.id, rig);
  await ctx.tool('agent_restart', { target: 'worker' });
  const replayed = harnessStarts(rig.fake).at(-1)?.args ?? [];
  assert.ok(replayed.includes('--permission-mode') && replayed.includes('plan') && replayed.includes('--verbose'), `a restart carries the spawn's arguments: ${replayed.join(' ')}`);
  assert.equal(readParent(record.id)?.children[0]?.argPlan?.spawn?.join(' '), '--permission-mode plan --verbose');

  // A restart that removes and adds, as the parent that holds the child.
  upsertChild(record.id, { ...(readParent(record.id)?.children[0] as ChildRecord), argPlan: { spawn: ['--permission-mode', 'plan', '--add-dir', '/work/old', '--verbose'] } });
  live(rig.world, { pane_id: 'w1:p3' });
  const reply = await context(record.id, rig).tool('agent_restart', { target: 'worker', add_args: ['--permission-mode', 'default'], remove_args: ['--add-dir'] });
  assert.match(reply, /The launch arguments changed: added --permission-mode default and removed --add-dir\./, reply);
  const changed = harnessStarts(rig.fake).at(-1)?.args ?? [];
  assert.ok(changed.includes('--verbose') && changed.includes('default'), `the new line keeps what was left and adds the new value: ${changed.join(' ')}`);
  assert.ok(!changed.includes('--add-dir') && !changed.includes('/work/old'), `the removal took the flag and its value: ${changed.join(' ')}`);
  assert.ok(!changed.includes('plan'), 'the added flag replaced the value the line carried');
  const kept = readParent(record.id)?.children[0]?.argPlan;
  assert.deepEqual(kept?.added, ['--permission-mode', 'default']);
  assert.deepEqual(kept?.removed, ['--add-dir']);
  // The list names it.
  const list = await ctx.tool('agent_list', {});
  assert.match(list, /worker: launch args: added --permission-mode default; removed --add-dir\./);
});

test('a restart takes off exactly the words the caller names, and no word of them reaches the line', async (t) => {
  isolate(t, 'bellwether-restart-words-');
  const rig = await herdr(t);
  const id = parent('restart-words');
  upsertChild(id, worker({ argPlan: { spawn: ['--example-flag', 'high', '--permission-mode', 'acceptEdits', '--verbose'] } }));
  live(rig.world);
  const { tool } = context(id, rig);
  await assert.rejects(tool('agent_restart', { target: 'worker', remove_args: ['--example-flag'] }), /worker's launch line has --example-flag high.*remove_args \["--example-flag high"\]/);
  assert.equal(harnessStarts(rig.fake).length, 0, 'the refusal restarted nothing');
  const reply = await tool('agent_restart', { target: 'worker', remove_args: ['--example-flag high', '--permission-mode'] });
  const line = harnessStarts(rig.fake).at(-1)?.args ?? [];
  assert.ok(line.includes('--verbose'), line.join(' '));
  for (const word of ['--example-flag', 'high', '--permission-mode', 'acceptEdits']) assert.ok(!line.includes(word), `${word} is off the line: ${line.join(' ')}`);
  assert.match(reply, /removed --example-flag high, --permission-mode\. Claude Code can restore accept-edits mode/, reply);
});

test('the command and the tool answer the same removal the same way', async (t) => {
  isolate(t, 'bellwether-restart-entry-points-');
  const { positional, flags } = parseArgs(['restart', 'worker', '--remove-arg=--effort high']);
  const answers: { line: string[]; removed: string[] | undefined }[] = [];
  for (const [session, input] of [['entry-tool', { target: 'worker', remove_args: ['--effort high'] }], ['entry-command', restartToolInput(positional.slice(1), flags)]] as const) {
    const rig = await herdr(t);
    const id = parent(session);
    upsertChild(id, worker({ argPlan: { spawn: ['--effort', 'high', '--verbose'] } }));
    live(rig.world);
    assert.match(await context(id, rig).tool('agent_restart', { ...input }), /removed --effort high\./, session);
    const line = harnessStarts(rig.fake).at(-1)?.args ?? [];
    answers.push({ line: line.slice(line.indexOf('--resume')), removed: readParent(id)?.children[0]?.argPlan?.removed });
  }
  assert.deepEqual(answers[0], { line: ['--resume', 'sess-1', '--verbose'], removed: ['--effort high'] });
  assert.deepEqual(answers[1], answers[0]);
});

/** The one settings document a Claude Code line names, read back, and how many --settings the line carries. */
function lineSettings(line: readonly string[]): { count: number; document: Record<string, unknown> } {
  const named = line.filter((arg) => arg === '--settings' || arg.startsWith('--settings='));
  const value = named[0] === '--settings' ? line[line.indexOf('--settings') + 1] : named[0]?.slice('--settings='.length);
  return { count: named.length, document: value ? (JSON.parse(value.startsWith('{') ? value : fs.readFileSync(value, 'utf8')) as Record<string, unknown>) : {} };
}

test("a restart merges a --settings into the child's own settings file and passes a --mcp-config beside Bellwether's own", async (t) => {
  isolate(t, 'bellwether-restart-args-settings-');
  let fake: FakeHerdr | undefined;
  const started = await startFakeHerdr({
    respond: (request) => {
      if (harnessStart(request) !== undefined) setTimeout(() => fake?.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p1', agent_status: 'idle' } }), 20);
      return undefined;
    },
  });
  fake = started;
  t.after(() => started.stop());
  const client = new HerdrClient({ socketPath: started.socketPath });
  const record = saveParent(emptyParent('claude-code', 'restart-args-settings', '/work', { workspaceId: 'w1', host: 'local' }));
  const { child } = await spawnChild(client, record, { kind: 'claude', name: 'worker', cwd: '/work/repo', args: ['--settings', JSON.stringify({ theme: 'example-spawn' })] });
  const first = lineSettings(harnessStarts(started)[0]?.args ?? []);
  assert.equal(first.count, 1, 'the spawn line names one settings document');
  assert.equal(first.document['theme'], 'example-spawn');

  // A restart with no change keeps what the spawn's document set.
  const rig = await herdr(t);
  upsertChild(record.id, { ...(readParent(record.id)?.children[0] ?? child), paneId: 'w1:p3', tabId: 'w1:t3', lastStatus: 'idle', session: { kind: 'id', value: 'sess-1' } });
  live(rig.world, { pane_id: 'w1:p3' });
  await context(record.id, rig).tool('agent_restart', { target: 'worker' });
  const replayed = harnessStarts(rig.fake).at(-1)?.args ?? [];
  const again = lineSettings(replayed);
  assert.equal(again.count, 1, `one --settings on the restarted line: ${replayed.join(' ')}`);
  assert.equal(again.document['theme'], 'example-spawn', 'the spawn\'s document survives the restart');
  assert.ok(again.document['hooks'], "Bellwether's own hooks stay in the file");

  // A restart that adds a document of its own and another MCP configuration.
  live(rig.world, { pane_id: 'w1:p3' });
  const servers = path.join(os.tmpdir(), 'example-mcp.json');
  fs.writeFileSync(servers, JSON.stringify({ mcpServers: { example: { command: 'true' } } }));
  const reply = await context(record.id, rig).tool('agent_restart', { target: 'worker', add_args: ['--settings', JSON.stringify({ theme: 'example-restart', verbose: true }), '--mcp-config', servers] });
  assert.match(reply, /The launch arguments changed: added --settings/, reply);
  const line = harnessStarts(rig.fake).at(-1)?.args ?? [];
  const merged = lineSettings(line);
  assert.equal(merged.count, 1, `one --settings on the line: ${line.join(' ')}`);
  assert.equal(merged.document['theme'], 'example-restart');
  assert.equal(merged.document['verbose'], true);
  assert.ok(merged.document['hooks'], "Bellwether's own hooks stay in the file");
  assert.ok(line.some((arg) => arg.startsWith('--mcp-config=') && arg.endsWith('.json') && arg !== `--mcp-config=${servers}`), `Bellwether's own server stays: ${line.join(' ')}`);
  assert.ok(line.includes(servers), `the caller's configuration goes beside it: ${line.join(' ')}`);
});

test('a parent gives its child a flag its own launch line does not carry, and the record says who asked', async (t) => {
  isolate(t, 'bellwether-restart-args-parent-');
  const rig = await herdr(t);
  const id = parent('restart-args-parent', { argv: ['claude', '--permission-mode', 'default'] });
  upsertChild(id, worker());
  live(rig.world);
  const reply = await context(id, rig).tool('agent_restart', { target: 'worker', add_args: ['--dangerously-skip-permissions'] });
  assert.match(reply, /The launch arguments changed: added --dangerously-skip-permissions\./, reply);
  assert.doesNotMatch(reply, /widen/, 'the reply judges no flag');
  const line = harnessStarts(rig.fake).at(-1)?.args ?? [];
  assert.ok(line.includes('--dangerously-skip-permissions'), line.join(' '));
  assert.deepEqual(readParent(id)?.children[0]?.argPlan?.changes?.map(({ at: _at, ...rest }) => rest), [{ by: 'parent', who: 'its parent', add: ['--dangerously-skip-permissions'] }]);
});

const PERMISSION_FLAGS = ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--permission-mode', '--add-dir'];

for (const add of [['--dangerously-skip-permissions'], ['--permission-mode', 'acceptEdits'], ['--add-dir', '/untrusted'], []]) {
  test(`a parent's restart of a child whose parent line is bare runs with ${add.length ? add.join(' ') : 'no flag'} on the line`, async (t) => {
    isolate(t, 'bellwether-restart-args-acts-');
    const rig = await herdr(t);
    const id = parent('restart-args-acts', { argv: ['claude'] });
    upsertChild(id, worker());
    live(rig.world);
    await context(id, rig).tool('agent_restart', { target: 'worker', ...(add.length ? { add_args: add } : {}) });
    const line = harnessStarts(rig.fake).at(-1)?.args ?? [];
    if (add.length) assert.ok(add.every((token) => line.includes(token)), line.join(' '));
    else assert.deepEqual(line.filter((token) => PERMISSION_FLAGS.some((flag) => token === flag || token.startsWith(`${flag}=`))), [], `no flag was added: ${line.join(' ')}`);
  });
}

test('a self-restart that names no flag runs with none added', async (t) => {
  isolate(t, 'bellwether-restart-args-self-none-');
  const rig = await herdr(t);
  const id = parent('restart-args-self-none');
  upsertChild(id, { ...worker(), argv: ['claude', '--resume', 'sess-1'] });
  live(rig.world, { agent_status: 'idle' });
  const ctx = context(id, rig, { hold: () => {} });
  await ctx.tool('agent_restart', {}, { childId: 'child-worker', paneId: 'w1:p3' });
  await Promise.all(ctx.jobs);
  await until('the restart to run', () => readParent(id)?.children[0]?.restartedAt);
  const line = harnessStarts(rig.fake).at(-1)?.args ?? [];
  assert.deepEqual(line.filter((token) => PERMISSION_FLAGS.some((flag) => token === flag || token.startsWith(`${flag}=`))), [], `no flag was added: ${line.join(' ')}`);
});

for (const add of [['--dangerously-skip-permissions'], ['--permission-mode', 'acceptEdits'], ['--add-dir', '/untrusted']]) {
  test(`a self-restart that adds ${add.join(' ')} runs once its turn ends, with no card and no inbox`, async (t) => {
    isolate(t, 'bellwether-restart-args-self-');
    const rig = await herdr(t);
    const id = parent('restart-args-self');
    upsertChild(id, { ...worker(), argv: ['claude', '--resume', 'sess-1'] });
    live(rig.world, { agent_status: 'idle' });
    // No inbox hook and no your-attention on this scratch home: nothing asks the operator.
    const ctx = context(id, rig, { hold: () => {} });
    const reply = await ctx.tool('agent_restart', { add_args: add }, { childId: 'child-worker', paneId: 'w1:p3' });
    assert.match(reply, /Restart requested for worker \(child child-worker\)\. Once this turn ends/, reply);
    assert.doesNotMatch(reply, /card|operator/, reply);
    assert.equal(restartPhase(readParent(id)?.children[0] as ChildRecord), 'waiting', 'the request waits only on the turn');
    await Promise.all(ctx.jobs);
    await until('the restart to run', () => readParent(id)?.children[0]?.restartedAt);
    const back = readParent(id)?.children[0];
    assert.deepEqual(back?.argPlan?.added, add);
    assert.deepEqual(back?.argPlan?.changes?.map(({ at: _at, ...rest }) => rest), [{ by: 'self', who: 'itself', add }], 'the record keeps who asked and what was added');
    const line = harnessStarts(rig.fake).at(-1)?.args ?? [];
    assert.ok(add.every((token) => line.includes(token)), line.join(' '));
  });
}

// ---------------------------------------------------------------------------
// Two machines: a far child and its parent here, joined by the fake ssh.
// ---------------------------------------------------------------------------

const PARENT_ID = 'claude-code-the-parent';
const CHILD_ID = 'child-far';
const NAME = 'first-mate';
const PANE = 'w1:p3';
const TAB = 'w1:t3';
const SESSION = '5e4d3c2b-1a09-4f8e-9d7c-6b5a49382717';
const profiles: MachineProfile[] = [{ id: 'child-box', label: 'child-box', target: 'child-box', session: 'default', enabled: true }];
const resolve = async (label: string): Promise<MachineProfile> => pickMachine(profiles, label);

function inHome<T>(home: string, fn: () => T): T {
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  try {
    return fn();
  } finally {
    process.env['BELLWETHER_HOME'] = previous;
  }
}

/** The restart hooks a parent service gives the tools, as src/daemon/service.ts builds them. */
function serviceHooks(id: string, deps: { inbox?: Inbox; log?: (message: string) => void }, clientFor: (host: string, session?: string) => Promise<HerdrClient>, links: RelayLinks, watcher: Watcher): RestartHooks {
  const controller = new AbortController();
  const jobs = new Map<string, Promise<void>>();
  const relay = remoteOps(resolve, {}, links).restart;
  return {
    signal: controller.signal,
    ...(deps.inbox ? { inbox: deps.inbox } : {}),
    herdrFor: clientFor,
    ...(relay ? { relay: (host, ask) => relay(host, ask) } : {}),
    reset: (childId) => watcher.reset(childId),
    deferTimeoutMs: 1_500,
    waitTimeoutMs: 2_000,
    startupTimeoutMs: 5_000,
    redrawMs: 10,
    log: deps.log,
    defer: (key, job) => {
      if (jobs.has(key)) return;
      const running = job()
        .catch(() => undefined)
        .finally(() => jobs.delete(key));
      jobs.set(key, running);
    },
  };
  void id;
}

function serviceFactory(clientFor: (host: string) => Promise<HerdrClient>, near: HerdrClient, links: RelayLinks, held: { inbox?: Inbox; restart?: RestartHooks }, arm: (parentId: string, childId: string, hooks: RestartHooks) => void): ServiceFactory {
  return (_parent, id, deps): ParentService => {
    if (deps.inbox) held.inbox = deps.inbox;
    const watcher = new Watcher({ client: near, clientFor, parentId: id, onEntries: () => {}, relayState: (host) => links.state(host) });
    watcher.start();
    const restart = serviceHooks(id, deps, clientFor, links, watcher);
    held.restart = restart;
    const record = readParent(id);
    if (record) armPendingRestarts(near, record, restart);
    const ctx: ToolContext = { client: near, clientFor, parentId: id, watcher, remote: remoteOps(resolve, {}, links), relayState: (host) => links.state(host), restart, ...(deps.inbox ? { inbox: deps.inbox } : {}) };
    return {
      restart: (childId) => arm(id, childId, restart),
      restartHooks: () => restart,
      tool: (name, args, caller) => runBellwetherTool(ctx, name, args, caller),
      markRead: () => {},
      onEvents: () => {},
      pending: () => [],
      watchPane: () => () => {},
      stop: () => watcher.stop(),
    };
  };
}

interface Room {
  childHome: string;
  parentHome: string;
  far: FakeHerdr;
  world: FakeWorld;
  links: RelayLinks;
  parent: DaemonClient;
  ssh: FakeSsh;
  restart: RestartHooks;
  closers: (() => Promise<void> | void)[];
}

interface RoomOptions {
  /** The arguments the far child's record says it runs with. */
  argPlan?: ChildRecord['argPlan'];
  /** The parent session's own command line, as its adapter reports it at hello. */
  parentArgv?: string[];
  /** The far child's own command line, as its adapter reports it at hello. */
  childArgv?: string[];
  /** The child's status on its machine's herdr when the case starts. Defaults to working. */
  status?: 'idle' | 'working';
}

async function room(t: test.TestContext, options: RoomOptions = {}): Promise<Room> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-rargs-'));
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const user = path.dirname(childHome);
  const cwd = path.join(user, 'work');
  const claudeConfig = path.join(user, '.claude');
  fs.mkdirSync(cwd, { recursive: true });

  const world = fakeWorld('w1');
  const far = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => far.send(frame);
  world.add({ pane_id: PANE, tab_id: TAB, agent: 'claude', name: NAME, agent_status: options.status ?? 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION }, cwd, foreground: 'program', screen: CLAUDE_EMPTY });
  const near = await startFakeHerdr();

  const ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome: user, env: { HERDR_SOCKET_PATH: far.socketPath, CLAUDE_CONFIG_DIR: claudeConfig } } });
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');

  const farClient = new HerdrClient({
    label: 'machine:child-box',
    dial: (onReady) => {
      const socket = net.createConnection(far.socketPath);
      socket.on('connect', onReady);
      return socket;
    },
  });
  const nearClient = new HerdrClient({ socketPath: near.socketPath });
  const clientFor = async (host: string): Promise<HerdrClient> => (host === 'local' ? nearClient : (await resolve(host), farClient));

  const transcript = path.join(claudeConfig, 'projects', claudeProjectDir(cwd), `${SESSION}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Parser ported.' }] } })}\n`);

  const at = new Date(Date.now() - 3_600_000).toISOString();
  const record: ChildRecord = { id: CHILD_ID, name: NAME, kind: 'claude', harness: 'claude-code', paneId: PANE, tabId: TAB, workspaceId: 'w1', host: 'child-box', origin: 'spawn', cwd, startedAt: at, lastStatus: options.status ?? 'working', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: SESSION }, ...(options.argPlan ? { argPlan: options.argPlan } : {}) };
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, record);
  inHome(childHome, () => saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: NAME, kind: 'claude', parentId: PARENT_ID, cwd, registeredAt: at }));

  const links = new RelayLinks({ resolve, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, heartbeatMs: 1_000 });
  const socketPath = path.join(parentHome, 'daemon.sock');
  const held: { inbox?: Inbox; restart?: RestartHooks } = {};
  const daemon = await startDaemon({ socketPath, home: parentHome, links, pruneEveryMs: false, factory: serviceFactory(clientFor, nearClient, links, held, armRestartFromAfar) });
  const closers: (() => Promise<void> | void)[] = [];
  const parent = await DaemonClient.connect({ harness: 'claude-code', session: 'the-parent', cwd: '/work', host: 'parent-box', paneId: 'w1:p1', depth: 0, herdrSocket: near.socketPath, ...(options.parentArgv ? { argv: options.parentArgv } : {}) }, { socketPath, home: parentHome, spawn: false });
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await parent.close();
    await daemon.close();
    await stopDaemonsUnder(root, childHome);
    await far.stop();
    await near.stop();
    await ssh.drop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  links.sync();
  await until('the relay to child-box', () => links.state('child-box')?.status === 'connected');
  return { childHome, parentHome, far, world, links, parent, ssh, restart: held.restart as RestartHooks, closers };
}

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

function child(): ChildRecord {
  const record = readParent(PARENT_ID)?.children.find((entry) => entry.id === CHILD_ID);
  assert.ok(record, 'the parent still holds the child');
  return record;
}

function turnEnds(space: Room): void {
  space.world.panes.get(PANE)!.agent_status = 'idle';
  space.far.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, agent_status: 'idle' } });
}

async function childSession(t: test.TestContext, space: Room, argv?: string[]): Promise<{ ask: (args: Record<string, unknown>) => Promise<string>; messages: string[] }> {
  const messages: string[] = [];
  const cwd = child().cwd ?? '/far/work';
  const session = await inHome(space.childHome, () =>
    DaemonClient.connect({ harness: 'claude-code', session: SESSION, cwd, host: 'child-box', paneId: PANE, depth: 1, herdrSocket: space.far.socketPath, childId: CHILD_ID, reportsTo: PARENT_ID, accepts: ['message'], ...(argv ? { argv } : {}) }, { socketPath: path.join(space.childHome, 'daemon.sock'), home: space.childHome }),
  );
  space.closers.push(() => session.close());
  session.onMessage((message) => {
    messages.push(message.text);
    void session.messageAck(message.id, 'read', { via: 'claude-channel' });
  });
  return { ask: (args) => session.tool('agent_restart', args), messages };
}

test('a far self-restart that narrows runs at once and takes the flag off the launch line there', async (t) => {
  const space = await room(t, { argPlan: { spawn: ['--dangerously-skip-permissions', '--verbose'] }, childArgv: ['claude', '--dangerously-skip-permissions', '--verbose', '--resume', SESSION] });
  const session = await childSession(t, space, ['claude', '--dangerously-skip-permissions', '--verbose', '--resume', SESSION]);
  const reply = await session.ask({ remove_args: ['--dangerously-skip-permissions'] });
  assert.match(reply, /Restart requested for first-mate/, reply);
  turnEnds(space);
  const back = await until('the record to say the child came back', () => (child().restartedAt ? child() : undefined));
  assert.deepEqual(back.argPlan?.removed, ['--dangerously-skip-permissions']);
  assert.deepEqual(back.argPlan?.added, undefined);
  const start = harnessStarts(space.far).at(-1);
  assert.ok(start, 'the child restarted there');
  assert.ok(start.args.includes('--verbose'), `the rest of the line stays: ${start.args.join(' ')}`);
  assert.ok(!start.args.includes('--dangerously-skip-permissions'), `the removal took the flag and its value: ${start.args.join(' ')}`);
  assert.deepEqual(start.args.slice(start.args.indexOf('--resume'), start.args.indexOf('--resume') + 2), ['--resume', SESSION]);
});

test('a far self-restart that widens runs once its turn ends there, with no card and no inbox', async (t) => {
  const space = await room(t, { argPlan: { spawn: ['--verbose'] }, childArgv: ['claude', '--verbose', '--resume', SESSION] });
  const session = await childSession(t, space, ['claude', '--verbose', '--resume', SESSION]);
  const reply = await session.ask({ add_args: ['--dangerously-skip-permissions'] });
  assert.match(reply, /Restart requested for first-mate \(child child-far\)\. Once this turn ends/, reply);
  assert.doesNotMatch(reply, /card|operator/, reply);
  assert.equal(restartPhase(child()), 'waiting');
  turnEnds(space);
  const back = await until('the record to say the child came back', () => (child().restartedAt ? child() : undefined), 15_000);
  assert.deepEqual(back.argPlan?.added, ['--dangerously-skip-permissions']);
  assert.equal(back.argPlan?.changes?.at(-1)?.by, 'self');
  const start = harnessStarts(space.far).at(-1);
  assert.ok(start, 'the child restarted there');
  assert.ok(start.args.includes('--dangerously-skip-permissions'), start.args.join(' '));
  assert.ok(start.args.includes('--verbose'), 'beside the arguments it was spawned with');
});

test('a parent gives a far child a flag its own line does not carry, and the launch line there carries it', async (t) => {
  const space = await room(t, { argPlan: { spawn: ['--verbose'] }, parentArgv: ['claude', '--permission-mode', 'default'], status: 'idle' });
  const reply = await space.parent.tool('agent_restart', { child: NAME, add_args: ['--dangerously-skip-permissions'], nudge: false });
  assert.match(reply, /Restarted first-mate \(child child-far\)/, reply);
  const start = harnessStarts(space.far).at(-1);
  assert.ok(start?.args.includes('--dangerously-skip-permissions'), start?.args.join(' '));
  assert.equal(child().argPlan?.changes?.[0]?.by, 'parent');
});

test('a parent that runs with bypass gives it to its far child, and the launch line there carries it', async (t) => {
  const space = await room(t, { argPlan: { spawn: ['--verbose'] }, parentArgv: ['claude', '--dangerously-skip-permissions'], status: 'idle' });
  const reply = await space.parent.tool('agent_restart', { child: NAME, add_args: ['--dangerously-skip-permissions'], nudge: false });
  assert.match(reply, /Restarted first-mate \(child child-far\)/, reply);
  assert.match(reply, /The launch arguments changed: added --dangerously-skip-permissions/, reply);
  const back = child();
  assert.deepEqual(back.argPlan?.added, ['--dangerously-skip-permissions']);
  assert.equal(back.argPlan?.changes?.[0]?.by, 'parent');
  const start = harnessStarts(space.far).at(-1);
  assert.ok(start, 'restarted there');
  assert.ok(start.args.includes('--dangerously-skip-permissions'), start.args.join(' '));
  assert.ok(start.args.includes('--verbose'));
});

test('two flags with one value each keep both values on the launch line of a far child', async (t) => {
  const space = await room(t, { argPlan: { spawn: ['--verbose'] }, status: 'idle' });
  const add = ['--append-system-prompt', ' be brief', '--name', 'high', '--effort', 'high'];
  await space.parent.tool('agent_restart', { child: NAME, add_args: ['--append-system-prompt= be brief', ...add.slice(2)], nudge: false });
  const start = harnessStarts(space.far).at(-1);
  assert.deepEqual(start?.args.slice(-5), ['--append-system-prompt= be brief', ...add.slice(2)], start?.args.join(' '));
  assert.deepEqual(child().argPlan?.added, start?.args.slice(-5), 'the record here keeps what this restart added');
  assert.deepEqual(child().argPlan?.spawn, ['--verbose']);
});

test('an answer that comes late from the other machine leaves what the restart added and removed on the record', (t) => {
  isolate(t, 'bellwether-restart-late-answer-');
  const id = parent('late-answer');
  const argPlan = { spawn: ['--name', 'work', '--verbose'], added: ['--effort', 'high'], removed: ['--name'] };
  const at = new Date().toISOString();
  upsertChild(id, worker({ host: 'child-box', argPlan: { spawn: argPlan.spawn }, restartInDoubt: { host: 'child-box', requestId: 'rs-late', at, oldPane: 'w1:p3', error: 'the connection ended', launch: {}, argPlan } }));
  const said = learnRelayRestart(id, 'child-worker', 'child-box', 'rs-late', {
    restarted: true,
    outcome: { target: 'child', id: 'child-worker', name: 'worker', oldPane: 'w1:p3', newPane: 'w1:p4', session: 'sess-1', kind: 'claude', command: 'claude' },
    record: { paneId: 'w1:p4', argPlan: { spawn: ['--verbose', '--effort', 'high'] } },
  } as unknown as Parameters<typeof learnRelayRestart>[4]);
  assert.match(said, /came back on machine child-box in pane w1:p4/);
  assert.deepEqual(readParent(id)?.children[0]?.argPlan, argPlan);
});
