// Tier 2: a parent restarts its child on another machine (issue #190). Two
// machines are two Bellwether homes in one temporary root, joined by the fake
// ssh, as in remote-message.test.ts. The parent's daemon runs in this process.
// The child's machine runs its own daemon, which `bellwether relay-bridge`
// starts there, and herdr on that machine is a fake world that opens tabs,
// closes them and starts the harness typed into a pane. The parent asks for
// the restart over the relay, and the daemon on the child's machine closes
// the old pane, opens a new tab and resumes the same session under the same
// child id. A far daemon that predates the request, a machine with no herdr
// and a session that is not on that machine are each refused by name, and
// none of them changes the parent's record or anything on the far machine.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { emptyParent, listParents, readParent, saveParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import { requestLines, requestsInFlight } from '../../src/core/requests.ts';
import { RELAY_SCHEMA, saveRelayRecord, updateRelayRecord } from '../../src/core/relay-records.ts';
import { outboxPath } from '../../src/core/paths.ts';
import { FarPredates } from '../../src/core/pane-claims.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { harnessStart, harnessStarts, startFakeHerdr, type FakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { installFakeSsh } from '../fixtures/fake-ssh.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';
import { answerLost, runEnds, runFailedToRestart } from '../../src/core/incarnation.ts';
import { claimUnconfirmed } from '../../src/core/authority.ts';
import { judgedFarEnded, judgedFarFrom, turnNumbered } from '../../src/core/turn.ts';
import { FEATURES } from '../../src/daemon/features.ts';

const PARENT_ID = 'claude-code-the-parent';
const CHILD_ID = 'child-far';
const NAME = 'first-mate';
const PANE = 'w1:p3';
const TAB = 'w1:t3';
const SESSION = '5e4d3c2b-1a09-4f8e-9d7c-6b5a49382716';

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

/** The line Bellwether typed at the shell prompt of the child's pane on its machine. */
function typedLines(fake: FakeHerdr): string[] {
  return fake.requests.filter((request) => request.method === 'pane.send_input' && Array.isArray(request.params['keys']) && (request.params['keys'] as string[]).includes('Enter')).map((request) => String(request.params['text']));
}

/** A parent daemon in this process whose service runs the real tools, with the far machine reached through the relay links. */
function serviceFactory(clientFor: (host: string) => Promise<HerdrClient>, near: HerdrClient, links: RelayLinks, sessions = false): ServiceFactory {
  return (_parent, id, deps): ParentService => {
    const watcher = new Watcher({ client: near, clientFor, parentId: id, onEntries: () => {}, relayState: (host) => links.state(host) });
    watcher.start();
    const ctx: ToolContext = { client: near, clientFor, parentId: id, watcher, remote: remoteOps(resolve, {}, links), relayState: (host) => links.state(host), ...(sessions && deps.inbox ? { inbox: deps.inbox } : {}), restart: { waitTimeoutMs: 2_000, startupTimeoutMs: 5_000, redrawMs: 10 } };
    return {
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
  far: FakeHerdr;
  world: FakeWorld;
  links: RelayLinks;
  parent: DaemonClient;
  transcript: string;
  ssh: ReturnType<typeof installFakeSsh>;
  /** Have every new herdr client for the child's machine fail from here on. */
  loseFarHerdr: () => void;
}

interface RoomOptions {
  /** Whether a message goes to the child's session, which needs an adapter there that answers. */
  sessions?: boolean;
  /**
   * What the child's machine defines in its routes file. Written to its home,
   * and named to its shell, so a restart there resolves a route from its own
   * file. Without it, that machine has no routes file at all.
   */
  routes?: Record<string, unknown>;
  /** A daemon on the child's machine that stands in for the real one. */
  farDaemon?: (socketPath: string) => Promise<() => Promise<void>>;
  /** Where the child's machine looks for herdr. Defaults to the fake world's socket. */
  farHerdrSocket?: string;
  /** Leave the child's session off the far machine. */
  noTranscript?: boolean;
  /** What the child's machine holds in its channel config file, under its own BELLWETHER_CONFIG. */
  farChannels?: Record<string, unknown>;
  /** What that machine's Claude Code settings define, written as its own `.claude.json`. */
  farSettings?: Record<string, unknown>;
  /** Every plugin id that machine's Claude Code record holds as installed. */
  farPlugins?: string[];
}

async function room(t: test.TestContext, options: RoomOptions = {}): Promise<Room> {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-rst-'));
  // The removal runs after every hook this case registers, so a client it closes last cannot reopen a daemon (issue #468).
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const user = path.dirname(childHome);
  const cwd = path.join(user, 'work');
  const claudeConfig = path.join(user, '.claude');
  fs.mkdirSync(cwd, { recursive: true });

  // herdr on the child's machine, with the child idle in its pane.
  const world = fakeWorld('w1');
  const far = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => far.send(frame);
  world.add({ pane_id: PANE, tab_id: TAB, agent: 'claude', name: NAME, agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION }, cwd });
  const near = await startFakeHerdr();

  const routesFile = path.join(user, 'routes.json');
  if (options.routes) fs.writeFileSync(routesFile, JSON.stringify({ routes: options.routes }));
  // That machine's own channel list and Claude Code settings, which its shell
  // names so no file of this machine's reaches it (issue #574).
  const farConfig = path.join(user, 'config.json');
  if (options.farChannels) fs.writeFileSync(farConfig, JSON.stringify(options.farChannels));
  // Claude Code reads its user scope beside CLAUDE_CONFIG_DIR when one is set.
  if (options.farSettings) {
    fs.mkdirSync(claudeConfig, { recursive: true });
    fs.writeFileSync(path.join(claudeConfig, '.claude.json'), JSON.stringify(options.farSettings));
  }
  if (options.farPlugins) {
    fs.mkdirSync(path.join(claudeConfig, 'plugins'), { recursive: true });
    const plugins = Object.fromEntries(options.farPlugins.map((id) => [id, [{ installPath: path.join(claudeConfig, 'plugins', 'cache', id), scope: 'user' }]]));
    fs.writeFileSync(path.join(claudeConfig, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
  }
  const ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome: user, env: { HERDR_SOCKET_PATH: options.farHerdrSocket ?? far.socketPath, CLAUDE_CONFIG_DIR: claudeConfig, BELLWETHER_CONFIG: farConfig, BELLWETHER_ROUTES: routesFile } } });
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');
  const stopFar = options.farDaemon ? await options.farDaemon(path.join(childHome, 'daemon.sock')) : undefined;

  const farClient = new HerdrClient({
    label: 'machine:child-box',
    dial: (onReady) => {
      const socket = net.createConnection(far.socketPath);
      socket.on('connect', onReady);
      return socket;
    },
  });
  const nearClient = new HerdrClient({ socketPath: near.socketPath });
  let farHerdr = true;
  const clientFor = async (host: string): Promise<HerdrClient> => {
    if (host === 'local') return nearClient;
    await resolve(host);
    if (!farHerdr) throw new Error('no herdr answers on child-box');
    return farClient;
  };

  // Claude Code on the child's machine has written the session's transcript there.
  const transcript = path.join(claudeConfig, 'projects', claudeProjectDir(cwd), `${SESSION}.jsonl`);
  if (!options.noTranscript) {
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Parser ported.' }] } })}\n`);
  }

  const at = new Date(Date.now() - 3_600_000).toISOString();
  const record: ChildRecord = { id: CHILD_ID, name: NAME, kind: 'claude', harness: 'claude-code', paneId: PANE, tabId: TAB, workspaceId: 'w1', host: 'child-box', origin: 'spawn', cwd, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: SESSION } };
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, record);
  // What the spawn's relay-register wrote on the child's machine.
  inHome(childHome, () => saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: NAME, kind: 'claude', parentId: PARENT_ID, cwd, registeredAt: at }));

  const links = new RelayLinks({ resolve, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, heartbeatMs: 1_000 });
  const socketPath = path.join(parentHome, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home: parentHome, links, factory: serviceFactory(clientFor, nearClient, links, options.sessions), pruneEveryMs: false });
  const parent = await DaemonClient.connect({ harness: 'claude-code', session: 'the-parent', cwd: '/work', host: 'parent-box', paneId: 'w1:p1', depth: 0, herdrSocket: near.socketPath }, { socketPath, home: parentHome, spawn: false });
  t.after(async () => {
    await parent.close();
    await daemon.close();
    await stopFar?.();
    await stopDaemonsUnder(root, childHome);
    await far.stop();
    await near.stop();
    // Last, so nothing left running can start another helper while the tree is removed.
    await ssh.drop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  links.sync();
  await until('the relay to child-box', () => links.state('child-box')?.status === 'connected');
  return { childHome, far, world, links, parent, transcript, ssh, loseFarHerdr: () => void (farHerdr = false) };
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

/** What a restart must leave as it was on the parent's record: everything but where the child runs, its state there, and when the watcher last saw its harness, which every restart clears. */
function identity(record: ChildRecord): Partial<ChildRecord> {
  const { paneId: _pane, tabId: _tab, workspaceId: _workspace, lastStatus: _status, statusChangedAt: _changed, lastBusyAt: _busy, resumedAt: _resumed, launchedAt: _launched, restartedAt: _restarted, toolSource: _tools, decisions: _decisions, harnessSeenAt: _seen, ...rest } = record;
  return rest;
}

function calls(fake: FakeHerdr, method: string): RecordedRequest[] {
  return fake.requests.filter((request) => request.method === method);
}

test("a parent restarts its child on another machine: same child id, a new pane, the same conversation, and the parent's record otherwise unchanged", async (t) => {
  const space = await room(t);
  const before = child();

  const reply = await space.parent.tool('agent_restart', { target: NAME });
  assert.match(reply, /^Restarted first-mate \(child child-far\) on machine child-box: closed pane w1:p3, started claude in pane /, reply);
  assert.match(reply, new RegExp(`--resume ${SESSION}`));
  assert.match(reply, /The session id matches\./);

  const after = child();
  // 1. The same child id: one record, and the new tab carries it.
  assert.equal(readParent(PARENT_ID)?.children.length, 1, 'no second child record');
  const created = calls(space.far, 'tab.create');
  assert.equal(created.length, 1, 'one new tab on the child machine');
  const env = created[0]?.params['env'] as Record<string, string>;
  assert.equal(env['BELLWETHER_CHILD'], CHILD_ID, 'the new tab runs under the same child id');
  assert.equal(env['BELLWETHER_PARENT'], PARENT_ID, 'and answers to the same parent');
  assert.equal(created[0]?.params['cwd'], before.cwd, 'in the same directory');

  // 2. A new pane, and the old one closed on the child's machine.
  assert.notEqual(after.paneId, PANE);
  assert.ok(space.world.panes.has(after.paneId), 'the record names the pane that now runs the child there');
  assert.equal(space.world.panes.has(PANE), false, 'the old pane is gone');
  assert.deepEqual(calls(space.far, 'tab.close').map((request) => request.params['tab_id']), [TAB]);
  assert.match(reply, new RegExp(`in pane ${after.paneId}`));

  // 3. The conversation resumed: the harness started on the same session.
  const [start] = harnessStarts(space.far);
  assert.ok(start, 'the harness started in the new pane');
  assert.deepEqual(start.args.slice(start.args.indexOf('--resume'), start.args.indexOf('--resume') + 2), ['--resume', SESSION]);
  assert.equal(space.world.panes.get(after.paneId)?.agent_session?.value, SESSION);
  assert.equal(after.session?.value, SESSION);

  // 4. The parent's record is otherwise unchanged, and it records the restart.
  assert.deepEqual(identity(after), identity(before));
  assert.ok(after.launchedAt, 'a restart starts the harness, so the record says Bellwether launched this run (issue #256)');
  assert.equal(after.host, 'child-box');
  assert.ok(after.restartedAt, 'the record carries the restart');
  assert.equal(after.startingUntil, undefined);
  assert.equal(after.exitedAt, undefined);
});

test('a failed restart on another machine whose new pane may still be open names that pane, and never says that the child is gone', async (t) => {
  const space = await room(t);
  const answer = space.world.answer.bind(space.world);
  space.world.answer = (request) =>
    harnessStart(request) !== undefined
      ? { error: { code: 'agent_start_failed', message: 'refused the start' } }
      : request.method === 'pane.close' || (request.method === 'tab.close' && request.params['tab_id'] !== TAB)
        ? { error: { code: 'busy', message: 'refused the close' } }
        : answer(request);

  const text = await space.parent.tool('agent_restart', { target: NAME }).then(() => '', (fault: Error) => fault.message);
  assert.match(text, /first-mate did not come back on machine child-box: .*refused the start/);
  assert.equal(space.world.panes.has(PANE), false, 'the old pane closed there');
  const [left] = [...space.world.panes.keys()].filter((pane) => pane !== PANE);
  assert.ok(left, 'the new pane is still open there');
  assert.doesNotMatch(text, /is gone/, 'the session may still run in the new pane');
  assert.ok(text.includes(`Closing pane ${left} failed, so it may still be open and something may still run in it: `), text);
  assert.ok(text.endsWith(`. Look at that pane before you start the session again. The session may still run in a pane there, so look at that machine's panes first. Then bring it back with agent_spawn and resume ${SESSION}.`), text);
});

test('a second restart on another machine starts nothing beside the pane the failed one left open there', async (t) => {
  const space = await room(t);
  const answer = space.world.answer.bind(space.world);
  space.world.answer = (request) =>
    harnessStart(request) !== undefined
      ? { error: { code: 'agent_start_failed', message: 'refused the start' } }
      : request.method === 'pane.close' || (request.method === 'tab.close' && request.params['tab_id'] !== TAB)
        ? { error: { code: 'busy', message: 'refused the close' } }
        : answer(request);
  await assert.rejects(space.parent.tool('agent_restart', { target: NAME }), /refused the start/);
  const left = child().restartFailed?.mayStillRun;
  assert.ok(left, "the parent's record names the pane left open there");
  const pane = space.world.panes.get(left);
  assert.ok(pane);
  Object.assign(pane, { agent: 'claude', agent_status: 'blocked', foreground: 'program' });
  space.world.answer = answer;
  const starts = harnessStarts(space.far).length;

  const again = await space.parent.tool('agent_restart', { target: NAME }).catch((fault: Error) => fault.message);
  assert.equal(harnessStarts(space.far).length, starts, `the restart started a second copy beside ${left}, and answered: ${again}`);
  assert.match(again, /^first-mate runs on machine child-box, and it was not restarted: /);
  assert.ok(again.includes(left), again);
  assert.equal(child().restartFailed?.mayStillRun, left, 'the record still names the pane');

  space.world.panes.delete(left);
  const then = await space.parent.tool('agent_restart', { target: NAME });
  assert.equal(harnessStarts(space.far).length, starts + 1, then);
  assert.equal(child().restartFailed, undefined);
});

test("a second restart on another machine starts nothing while that machine's herdr can't say what the open pane runs", async (t) => {
  const space = await room(t);
  updateChild(PARENT_ID, CHILD_ID, (entry) => runFailedToRestart(entry, { at: new Date().toISOString(), oldPane: PANE, session: SESSION, error: 'an example failure', reopen: 'an example command' }, 'w1:p10'));
  space.loseFarHerdr();
  const text = await space.parent.tool('agent_restart', { target: NAME }).then(() => '', (fault: Error) => fault.message);
  assert.match(text, /^first-mate runs on machine child-box, and it was not restarted: Bellwether could not ask herdr there about pane w1:p10, which the last failed start left open: no herdr answers on child-box/);
  assert.equal(harnessStarts(space.far).length, 0);
  assert.equal(child().restartFailed?.mayStillRun, 'w1:p10');
});

test('a second restart on another machine looks at the pane the failed one kept there', async (t) => {
  const cases = { 'its harness runs there': true, 'a program herdr does not recognize runs there': false };
  for (const [name, runs] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const space = await room(t);
      // That machine drops the record of a child its parent's list leaves out, unless the record is newer than the list.
      inHome(space.childHome, () => updateRelayRecord(CHILD_ID, (entry) => void (entry.registeredAt = new Date(Date.now() + 60_000).toISOString())));
      const pane = space.world.panes.get(PANE);
      assert.ok(pane);
      Object.assign(pane, { screen: CLAUDE_EMPTY, foreground: 'program' });
      if (!runs) {
        delete pane.agent;
        delete pane.agent_session;
        pane.agent_status = 'unknown';
      }
      updateChild(PARENT_ID, CHILD_ID, (entry) => runFailedToRestart(entry, { at: new Date().toISOString(), oldPane: PANE, session: SESSION, error: 'an example failure', reopen: 'an example command' }, PANE));
      const text = await space.parent.tool('agent_restart', { target: NAME }).catch((fault: Error) => fault.message);
      assert.equal(harnessStarts(space.far).length, runs ? 1 : 0, text);
      assert.match(text, runs ? /kept pane w1:p3/ : /^first-mate runs on machine child-box, and it was not restarted: .* runs in pane w1:p3, where first-mate last ran/);
    });
  }
});

test('a failed restart on another machine that kept the old pane never says that this pane is closed', async (t) => {
  const space = await room(t);
  const pane = space.world.panes.get(PANE);
  assert.ok(pane);
  // An empty input box lets the harness quit, and its shell keeps the pane.
  Object.assign(pane, { screen: CLAUDE_EMPTY, foreground: 'program' });
  const answer = space.world.answer.bind(space.world);
  space.world.answer = (request) => (harnessStart(request) !== undefined ? { error: { code: 'agent_start_failed', message: 'refused the start' } } : answer(request));

  const text = await space.parent.tool('agent_restart', { target: NAME }).then(() => '', (fault: Error) => fault.message);
  assert.match(text, /first-mate did not come back on machine child-box: .*refused the start/);
  assert.equal(space.world.panes.has(PANE), true, 'the old pane is still open there');
  assert.equal(calls(space.far, 'tab.create').length, 0, 'the restart opened no other pane');
  assert.doesNotMatch(text, /is closed/, 'the old pane is open');
  assert.ok(text.endsWith(`. The session may still run in a pane there, so look at that machine's panes first. Then bring it back with agent_spawn and resume ${SESSION}.`), text);
  assert.equal(child().restartFailed?.pane, 'open', 'the record says so too');
});

test("a child on another machine restarts behind the route that machine defines, and leaving the route starts it bare there", async (t) => {
  // The route's launcher exists on the child's machine and nowhere else, so a resolution made here could not name it.
  const space = await room(t, { routes: { 'example-router': { launcher: ['example-far-router', '--yes'], tierArgs: ['--tier', '{tier}'], tiers: ['example-fast'], defaultTier: 'example-fast' } } });
  // The parent's record, in this process's home, says how the child was started there.
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    entry.route = { name: 'example-router', tier: 'example-fast' };
  });

  const reply = await space.parent.tool('agent_restart', { target: NAME });
  assert.match(reply, /started claude in pane \S+ \S+ \S+ with example-far-router --yes --tier example-fast claude .*--resume /, reply);
  assert.match(reply, /Route example-router is the one machine child-box defines in .*child\/routes\.json/, reply);
  const first = typedLines(space.far);
  assert.equal(first.length, 1, first.join('\n'));
  // The far machine types the one routed line: the launcher through `env`, after the tab's variables (issue #681).
  assert.match(first[0] ?? '', / env (-u \S+ )*example-far-router --yes --tier example-fast claude .*--resume /, 'the child machine resolved the route against its own file');
  assert.deepEqual(child().route, { name: 'example-router', tier: 'example-fast' }, 'the record keeps the route that ran there');

  // A restart that leaves the route starts the harness bare there, on the same conversation.
  const bare = await space.parent.tool('agent_restart', { target: NAME, via: 'none' });
  assert.match(bare, /moved from route example-router:example-fast to bare/, bare);
  const lines = typedLines(space.far);
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[1] ?? '', /^command claude .*--resume /, 'a bare start runs the harness itself');
  assert.equal(child().route, undefined, 'the record no longer names a route');
});

test("a restart that asks for a route the child's machine does not define is refused there, and nothing closes", async (t) => {
  const space = await room(t, { routes: { 'example-plain': { launcher: ['example-plain'] } } });
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    entry.route = { name: 'example-router', tier: 'example-fast' };
  });
  await assert.rejects(space.parent.tool('agent_restart', { target: NAME }), /runs on machine child-box, and it was not restarted: route example-router is not defined on machine child-box; its routes are example-plain\.[^]*pass via none for a bare start/);
  assert.deepEqual(calls(space.far, 'tab.close'), [], 'no tab closed on the child machine');
  assert.equal(calls(space.far, 'tab.create').length, 0, 'and none opened');
  assert.ok(space.world.panes.has(PANE), 'the child still runs in its pane');
  assert.deepEqual(child().route, { name: 'example-router', tier: 'example-fast' }, 'the record still names the route it runs on');
});

test("a freed child's former parent restarts nothing over the relay that outlived the freeing", async (t) => {
  const space = await room(t);
  const before = child();
  const reply = await space.parent.tool('agent_free', { child: NAME });
  assert.match(reply, new RegExp(`first-mate is free.*address ${CHILD_ID}`, 's'));
  assert.ok(!readParent(PARENT_ID)?.children.some((entry) => entry.id === CHILD_ID), "the child left the parent's registry");

  // The former parent's own tools refuse the child. This asks the daemon that holds the child's record directly, as a session that kept the link would.
  const answer = await space.links.restart('child-box', {
    parentId: PARENT_ID,
    childId: CHILD_ID,
    child: { name: NAME, kind: 'claude', harness: 'claude-code', paneId: PANE, ...(before.tabId ? { tabId: before.tabId } : {}), ...(before.cwd ? { cwd: before.cwd } : {}), depth: 1, session: { kind: 'id', value: SESSION } },
  });
  assert.equal(answer.restarted, false);
  assert.match(answer.restarted ? '' : answer.reason, new RegExp(`first-mate was freed by ${PARENT_ID} at .*a restart is refused.*peer_send to ${CHILD_ID}`, 's'));
  assert.equal(calls(space.far, 'tab.create').length, 0, 'no tab opened on the child machine');
  assert.equal(calls(space.far, 'tab.close').length + calls(space.far, 'pane.close').length, 0, 'nothing closed on the child machine');
  assert.deepEqual(harnessStarts(space.far), [], 'no harness started');
  assert.ok(space.world.panes.has(PANE), 'the child still runs in its pane');
});

/** A daemon on the child's machine from 0.1.9: it serves the relay and answers anything newer with unknown_type. */
interface DaemonHello {
  version: string;
  build: string;
  protocol: number;
  /** Every feature it lists. Absent leaves it without a list, and then only its protocol answers. */
  features?: string[];
}

async function olderDaemon(socketPath: string, seen: string[] = [], hello: DaemonHello = { protocol: 4, version: '0.1.9', build: '150094f' }): Promise<() => Promise<void>> {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const request = JSON.parse(line) as { type: string };
        seen.push(request.type);
        if (request.type === 'relay-subscribe') {
          socket.write(`${JSON.stringify({ type: 'relay-hello', protocol: hello.protocol, pid: process.pid, waiting: 0, version: hello.version, build: hello.build, ...(hello.features ? { features: hello.features } : {}) })}\n`);
          socket.write(`${JSON.stringify({ type: 'relay-drained', sent: 0 })}\n`);
        } else {
          socket.write(`${JSON.stringify({ type: 'error', code: 'unknown_type', message: `unknown request type ${JSON.stringify(request.type)}` })}\n`);
        }
      }
    });
  });
  await new Promise<void>((done) => server.listen(socketPath, done));
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  };
}

/** Nothing happened on the child's machine, and the parent's record is as it was. */
function unchanged(space: Room, before: ChildRecord): void {
  assert.deepEqual(child(), before, "the parent's record is exactly as it was");
  assert.equal(calls(space.far, 'tab.create').length, 0, 'no tab opened on the child machine');
  assert.equal(calls(space.far, 'tab.close').length + calls(space.far, 'pane.close').length, 0, 'nothing closed on the child machine');
  assert.deepEqual(harnessStarts(space.far), [], 'no harness started');
  assert.ok(space.world.panes.has(PANE), 'the child still runs in its pane');
}

test('a far daemon that predates the restart request is refused by name, with the release that brings it, and nothing changes', async (t) => {
  const space = await room(t, { farDaemon: olderDaemon });
  const before = child();
  await assert.rejects(space.parent.tool('agent_restart', { target: NAME }), /first-mate runs on machine child-box, and it was not restarted: machine child-box runs bellwether 0\.1\.9 build 150094f, which does not serve relay-restart: that takes the relay-restart request, which came with bellwether 0\.1\.10\. Update @elecnix\/bellwether on machine child-box\./);
  unchanged(space, before);
  assert.notEqual(space.links.state('child-box')?.status, 'reconnecting', 'an unknown request does not end the relay');
});

test('a child machine with no herdr is refused by name, and nothing changes', async (t) => {
  const space = await room(t, { farHerdrSocket: '/tmp/bw-no-herdr-here/herdr.sock' });
  const before = child();
  // The daemon there found no herdr to watch, so its machine file records none, and the refusal gives the command that names one (issue #504).
  await assert.rejects(space.parent.tool('agent_restart', { target: NAME }), /first-mate runs on machine child-box, and it was not restarted: .*this machine's daemon watches no herdr session: .*bellwether machine herdr --session NAME/);
  unchanged(space, before);
});

test('a session that is not on the child machine is refused by name, and nothing changes', async (t) => {
  const space = await room(t, { noTranscript: true });
  const before = child();
  await assert.rejects(space.parent.tool('agent_restart', { target: NAME }), new RegExp(`first-mate runs on machine child-box, and it was not restarted: session ${SESSION} is not on that machine: Claude Code has not written `));
  unchanged(space, before);
});

function parentRestartLog(): Record<string, unknown>[] {
  const file = path.join(process.env['BELLWETHER_HOME'] as string, 'restart.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}

// Issue #211, item 4: the relay drops after the far side closed the old tab.
// The far daemon finishes the restart, and its answer is lost with the
// connection. The parent must not claim an outcome it has not seen: its reply
// says it does not know, and it learns the outcome from the far side when the
// connection returns.
test('a restart whose relay drops before the answer says the outcome is unknown, and the parent learns it from the far side on reconnect', async (t) => {
  const space = await room(t);
  let dropped: Promise<number> | undefined;
  const answer = space.world.answer.bind(space.world);
  space.world.answer = (request) => {
    const result = answer(request);
    if (request.method === 'tab.close' && request.params['tab_id'] === TAB && !dropped) dropped = space.ssh.drop();
    return result;
  };

  const outcome = await space.parent.tool('agent_restart', { target: NAME }).then((text) => `ok: ${text}`, (error: Error) => `refused: ${error.message}`);
  await dropped;
  assert.doesNotMatch(outcome, /it was not restarted/, 'the parent did not see the outcome, so it must not assert one');
  assert.match(outcome, /does not know whether/);
  assert.equal(parentRestartLog().at(-1)?.['outcome'], 'unknown');

  const record = await until('the parent to learn the outcome from child-box', () => {
    const now = child();
    return now.restartInDoubt === undefined && now.paneId !== PANE ? now : undefined;
  });
  assert.equal(space.world.panes.get(record.paneId)?.agent_session?.value, SESSION, `the record names ${record.paneId}, where the session runs`);
  assert.equal(record.restartFailed, undefined);
  assert.equal(record.id, CHILD_ID);
  assert.equal(parentRestartLog().at(-1)?.['outcome'], 'restarted');
  assert.equal(parentRestartLog().at(-1)?.['learned'], true);
});

// While the outcome is unknown, a second restart could start a second copy of
// the session there, so it is refused, and doctor says what the record waits for.
test('a child whose restart outcome is unknown is refused a second restart, and doctor names the doubt', async (t) => {
  const space = await room(t);
  const at = new Date().toISOString();
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    answerLost(entry, { host: 'child-box', requestId: 'rs-example', at, oldPane: PANE, oldTab: TAB, error: 'the connection to machine child-box ended: example', launch: {} });
  });

  await assert.rejects(space.parent.tool('agent_restart', { target: NAME }), /the outcome of the last restart of first-mate on machine child-box is unknown since .*, so a second restart could start the session twice/);
  assert.equal(calls(space.far, 'tab.create').length, 0, 'nothing opened there');
  const lines = requestLines(requestsInFlight(listParents()));
  assert.ok(lines.some((line) => /^info  request: restart of first-mate \(child child-far of claude-code-the-parent\), in-doubt since \S+, ends by \S+\. Owner: the relay link to child-box, which asks the daemon there for the answer it kept, or, when that daemon stopped before it kept one, for the pane that holds the session \(issue #366\); the connection ended with: the connection to machine child-box ended: example/.test(line)), JSON.stringify(lines));
});

// Issue #366: the far daemon stopped between closing the old pane and keeping
// its answer, so its relay outbox holds nothing for the request. Each fixture
// writes the doubt for a request the far daemon never kept, then leaves that
// machine's herdr as the stopped restart left it, and drops the relay. Once
// the relay is back, the parent's daemon asks again with relay-restart-again,
// and the daemon there answers from its own pane list.
const LOST = 'rs-never-kept';

function lostAnswer(): void {
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    answerLost(entry, { host: 'child-box', requestId: LOST, at: new Date().toISOString(), oldPane: PANE, oldTab: TAB, error: 'the connection to machine child-box ended: example', launch: {} });
  });
}

test('a doubt the far daemon never kept an answer for settles once the relay returns: the session runs in a new pane there', async (t) => {
  const space = await room(t);
  // The stopped restart opened its tab, closed the old one and started the session in the new pane.
  const cwd = space.world.panes.get(PANE)?.cwd;
  space.world.panes.delete(PANE);
  space.world.add({ pane_id: 'w1:p9', tab_id: 'w1:t9', agent: 'claude', name: NAME, agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION }, ...(cwd ? { cwd } : {}) });
  lostAnswer();
  await space.ssh.drop();

  const record = await until('the parent to settle the doubt from child-box', () => (child().restartInDoubt === undefined ? child() : undefined));
  assert.equal(record.paneId, 'w1:p9', 'the record names the pane the session runs in');
  assert.equal(record.tabId, 'w1:t9');
  assert.equal(record.restartFailed, undefined);
  assert.equal(parentRestartLog().at(-1)?.['outcome'], 'restarted');
  assert.equal(parentRestartLog().at(-1)?.['learned'], true);
  assert.equal(calls(space.far, 'tab.create').length + calls(space.far, 'tab.close').length, 0, 'asking again changes nothing there');
});

test('a doubt the far daemon never kept an answer for settles as a failed restart when the session runs in no pane there', async (t) => {
  const space = await room(t);
  // The stopped restart closed the old tab and never started the session again.
  space.world.panes.delete(PANE);
  space.world.add({ pane_id: 'w1:p9', tab_id: 'w1:t9' });
  lostAnswer();
  await space.ssh.drop();

  const record = await until('the parent to settle the doubt from child-box', () => (child().restartInDoubt === undefined ? child() : undefined));
  assert.equal(record.restartFailed?.oldPane, PANE, 'the record says the restart closed the old pane and the session did not come back');
  assert.match(record.restartFailed?.error ?? '', new RegExp(`no pane on that machine holds session ${SESSION}`));
  assert.match(record.restartFailed?.error ?? '', /\. herdr may just not have reported it there yet, so look at the panes on that machine before you start the session again$/);
  assert.equal(parentRestartLog().at(-1)?.['outcome'], 'failed');
  assert.equal(parentRestartLog().at(-1)?.['learned'], true);
});

test('a doubt the far daemon never kept an answer for settles as nothing changed when the old pane still holds the session', async (t) => {
  const space = await room(t);
  lostAnswer();
  await space.ssh.drop();

  const record = await until('the parent to settle the doubt from child-box', () => (child().restartInDoubt === undefined ? child() : undefined));
  assert.equal(record.paneId, PANE, 'the record still names the pane the session runs in');
  assert.equal(record.restartFailed, undefined);
  assert.equal(parentRestartLog().at(-1)?.['outcome'], 'refused');
});

test('a far daemon that predates relay-restart-again leaves the doubt in place and keeps the relay', async (t) => {
  const seen: string[] = [];
  const space = await room(t, { farDaemon: (socketPath) => olderDaemon(socketPath, seen) });
  lostAnswer();
  await space.ssh.drop();
  await until('the parent to ask child-box again', () => seen.includes('relay-restart-again'));
  await until('the relay to child-box', () => space.links.state('child-box')?.status === 'connected');
  assert.equal(child().restartInDoubt?.requestId, LOST, 'an answer that cannot come leaves the doubt as it was');
  assert.equal(child().paneId, PANE);
});

test("a restart of a child on another machine loads that machine's channel list, and the record says what it decided", async (t) => {
  // The parent's own file names one channel, and that machine's names another.
  // Only the machine the child runs on decides what its line carries (issue #574).
  const space = await room(t, { farChannels: { harnesses: { claude: { channels: ['server:example-inbox'] } } } });
  const reply = await space.parent.tool('agent_restart', { target: NAME });
  assert.match(reply, /Restarted first-mate/, reply);
  const [start] = harnessStarts(space.far);
  assert.ok(start, 'the harness started in the new pane');
  const line = start.args.join(' ');
  assert.ok(line.includes('--dangerously-load-development-channels=server:example-inbox'), `that machine's list reached the line: ${line}`);
  assert.deepEqual(child().channelPlan, { listed: ['server:example-inbox'] }, 'the record keeps what that machine loaded');
});

test('a restart that adds a channel another machine cannot load is refused there by name, and nothing closes', async (t) => {
  // The parent asks for a server that machine's Claude Code never defines.
  const space = await room(t, { farSettings: { mcpServers: {} }, farPlugins: [] });
  const before = child();
  await assert.rejects(space.parent.tool('agent_restart', { target: NAME, add_channels: ['server:example-inbox'] }), (error: Error) => {
    assert.match(error.message, /first-mate runs on machine child-box, and it was not restarted: /, error.message);
    assert.ok(error.message.includes('server:example-inbox'), `the refusal names the entry: ${error.message}`);
    assert.match(error.message, /claude mcp add example-inbox/, `and says what to install there: ${error.message}`);
    return true;
  });
  unchanged(space, before);
});

test('a restart that adds a channel another machine has installed loads it there, and the record keeps it', async (t) => {
  // That machine's user scope defines the server, so the name resolves there.
  const space = await room(t, { farSettings: { mcpServers: { 'example-inbox': { command: 'example-inbox-server', args: [] } } }, farPlugins: [] });
  const reply = await space.parent.tool('agent_restart', { target: NAME, add_channels: ['server:example-inbox'] });
  assert.match(reply, /server:example-inbox/, reply);
  const [start] = harnessStarts(space.far);
  assert.ok(start?.args.join(' ').includes('--dangerously-load-development-channels=server:example-inbox'), start?.args.join(' '));
  assert.deepEqual(child().channelPlan, { added: ['server:example-inbox'] });
});

test('a far daemon that predates the channel change is refused by name, with the release that brings it, and nothing changes', async (t) => {
  // That machine runs 0.1.26: it serves the restart, and lists no channel
  // change, which a change it cannot resolve must not be dropped silently for.
  const seen: string[] = [];
  const features = FEATURES.map((feature) => feature.name).filter((name) => name !== 'relay-restart.channel-change');
  const space = await room(t, { farDaemon: (socketPath) => olderDaemon(socketPath, seen, { protocol: 6, version: '0.1.26', build: 'abc1234', features }) });
  const before = child();
  await assert.rejects(space.parent.tool('agent_restart', { target: NAME, add_channels: ['server:example-inbox'] }), /does not serve relay-restart\.channel-change: that takes the relay-restart\.channel-change request, which came with bellwether 0\.1\.27/);
  assert.equal(seen.includes('relay-restart'), false, 'the request never went out');
  unchanged(space, before);
});

/** A far daemon from before the bare model crossed with a restart (issue #883): it serves relay-restart and ignores any model field. */
async function beforeBareModel(socketPath: string, seen: Record<string, unknown>[], lacking = 'relay-restart.bareModel'): Promise<() => Promise<void>> {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  const sockets = new Set<net.Socket>();
  const features = FEATURES.map((feature) => feature.name).filter((name) => name !== lacking);
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const request = JSON.parse(line) as Record<string, unknown>;
        if (request['type'] === 'relay-subscribe') {
          socket.write(`${JSON.stringify({ type: 'relay-hello', protocol: 6, pid: process.pid, waiting: 0, version: '0.1.43', build: 'abc1234', features })}\n`);
          socket.write(`${JSON.stringify({ type: 'relay-drained', sent: 0 })}\n`);
        } else if (request['type'] === 'relay-restart') {
          seen.push(request);
          const child = (request['child'] ?? {}) as Record<string, unknown>;
          const answer = {
            restarted: true,
            outcome: { target: 'child', id: CHILD_ID, name: NAME, oldPane: PANE, newPane: PANE, session: SESSION, kind: 'claude', command: `resume ${SESSION}`, samePane: true },
            record: { paneId: PANE, session: { kind: 'id', value: SESSION } },
          };
          socket.write(`${JSON.stringify({ type: 'result', id: request['id'], text: JSON.stringify(answer) })}\n`);
          void child;
        } else {
          socket.write(`${JSON.stringify({ type: 'error', code: 'unknown_type', message: `unknown request type ${JSON.stringify(request['type'])}` })}\n`);
        }
      }
    });
  });
  await new Promise<void>((done) => server.listen(socketPath, done));
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  };
}

test('a far restart replays the bare model the child last started on, both times in a row (issue #883)', async (t) => {
  const space = await room(t);
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    entry.bareModel = 'example-model-a';
  });
  const first = await space.parent.tool('agent_restart', { target: NAME });
  assert.match(first, /Restarted first-mate/, first);
  assert.match(first, /^first-mate started on model example-model-a\. That model came from its Bellwether record/m, first);
  const [startOne] = harnessStarts(space.far);
  assert.ok(startOne, 'the harness started in the new pane');
  assert.deepEqual(startOne.args.slice(startOne.args.indexOf('--model'), startOne.args.indexOf('--model') + 2), ['--model', 'example-model-a'], `first restart line: ${startOne.args.join(' ')}`);
  assert.equal(child().bareModel, 'example-model-a', 'the parent record keeps the model');

  const second = await space.parent.tool('agent_restart', { target: NAME });
  assert.match(second, /Restarted first-mate/, second);
  const starts = harnessStarts(space.far);
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1]?.args.slice(starts[1].args.indexOf('--model'), starts[1].args.indexOf('--model') + 2), ['--model', 'example-model-a'], `second restart line: ${starts[1]?.args.join(' ')}`);
  assert.equal(child().bareModel, 'example-model-a', 'and keeps it after the second restart');
});

test('a far restart that names another model starts on it, and a later restart keeps it (issue #883)', async (t) => {
  const space = await room(t);
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    entry.bareModel = 'example-model-a';
  });
  const named = await space.parent.tool('agent_restart', { target: NAME, model: 'example-model-b' });
  assert.match(named, /Restarted first-mate/, named);
  assert.doesNotMatch(named, /started on model/, named);
  const [start] = harnessStarts(space.far);
  assert.deepEqual(start?.args.slice(start.args.indexOf('--model'), start.args.indexOf('--model') + 2), ['--model', 'example-model-b'], `line: ${start?.args.join(' ')}`);
  assert.equal(child().bareModel, 'example-model-b', 'the record keeps the model the caller named');
  const again = await space.parent.tool('agent_restart', { target: NAME });
  assert.match(again, /Restarted first-mate/, again);
  const starts = harnessStarts(space.far);
  assert.deepEqual(starts[1]?.args.slice(starts[1].args.indexOf('--model'), starts[1].args.indexOf('--model') + 2), ['--model', 'example-model-b'], `second line: ${starts[1]?.args.join(' ')}`);
});

test('a far restart that moves the child onto a route starts there and leaves the bare model behind (issue #883)', async (t) => {
  const space = await room(t, { routes: { 'example-router': { launcher: ['example-far-router', '--yes'], tierArgs: ['--tier', '{tier}'], tiers: ['example-fast'], defaultTier: 'example-fast' } } });
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    entry.bareModel = 'example-model-a';
  });
  const moved = await space.parent.tool('agent_restart', { target: NAME, via: 'example-router' });
  assert.match(moved, /started claude in pane \S+ \S+ \S+ with example-far-router --yes --tier example-fast claude/, moved);
  const line = typedLines(space.far)[0] ?? '';
  assert.match(line, /example-far-router --yes --tier example-fast claude/);
  assert.doesNotMatch(line, /--model example-model-a/, 'the bare model is not on the routed line');
  assert.deepEqual(child().route, { name: 'example-router', tier: 'example-fast' });
  assert.equal(child().bareModel, undefined, 'the record no longer names a bare model');
  const again = await space.parent.tool('agent_restart', { target: NAME });
  assert.match(again, /Restarted first-mate/, again);
  assert.match(typedLines(space.far)[1] ?? '', /example-far-router --yes --tier example-fast claude/, 'a later restart keeps the route');
});

test('a far daemon that predates the bare model field starts the child without it, keeps the recorded model, and the reply says so (issue #883)', async (t) => {
  const seen: Record<string, unknown>[] = [];
  const space = await room(t, { farDaemon: (socketPath) => beforeBareModel(socketPath, seen) });
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    entry.bareModel = 'example-model-a';
  });
  const reply = await space.parent.tool('agent_restart', { target: NAME });
  assert.match(reply, /Restarted first-mate/, reply);
  assert.match(reply, /ran without the recorded model example-model-a/, reply);
  assert.match(reply, /bellwether 0\.1\.44/, reply);
  assert.doesNotMatch(reply, /started on model/, 'the reply names no model that was not on the line');
  const [ask] = seen;
  assert.ok(ask, 'the old daemon received the restart');
  const sent = ask['child'] as Record<string, unknown>;
  assert.equal(sent['bareModel'], undefined, 'the request carried no bare model field the old daemon cannot read');
  assert.equal(child().bareModel, 'example-model-a', 'the parent record keeps the model it had');
});

test('a far daemon whose answer names no model leaves the reply saying what was asked for and that the outcome is unknown', async (t) => {
  const space = await room(t, { farDaemon: (socketPath) => beforeBareModel(socketPath, [], '') });
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    entry.bareModel = 'example-model-a';
  });
  const reply = await space.parent.tool('agent_restart', { target: NAME });
  assert.match(reply, /Bellwether asked machine child-box to start first-mate on model example-model-a, which came from its Bellwether record\. The answer from child-box names no model, so the model it started on is unknown\./, reply);
});

test('an old far daemon starts a restart that names another model on it, and the reply says nothing about the recorded one (issue #883)', async (t) => {
  const seen: Record<string, unknown>[] = [];
  const space = await room(t, { farDaemon: (socketPath) => beforeBareModel(socketPath, seen) });
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    entry.bareModel = 'example-model-a';
  });
  const reply = await space.parent.tool('agent_restart', { target: NAME, model: 'example-model-b' });
  assert.match(reply, /Restarted first-mate/, reply);
  assert.doesNotMatch(reply, /ran without the recorded model/, reply);
  assert.doesNotMatch(reply, /keeps example-model-a/, reply);
  const ask = seen[0]?.['child'] as { change?: { model?: string }; bareModel?: string } | undefined;
  assert.equal(ask?.change?.model, 'example-model-b', 'the request named the new model');
  assert.equal(ask?.bareModel, undefined, 'and never the recorded one: the old daemon does not read it');
  assert.equal(child().bareModel, 'example-model-b', 'the record takes the model the restart named');
});

test('an old far daemon starts a restart that moves the child onto a route on the route, with no note about the recorded model (issue #883)', async (t) => {
  const seen: Record<string, unknown>[] = [];
  const space = await room(t, { routes: { 'example-router': { launcher: ['example-far-router', '--yes'], tierArgs: ['--tier', '{tier}'], tiers: ['example-fast'], defaultTier: 'example-fast' } }, farDaemon: (socketPath) => beforeBareModel(socketPath, seen) });
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    entry.bareModel = 'example-model-a';
  });
  const reply = await space.parent.tool('agent_restart', { target: NAME, via: 'example-router' });
  assert.match(reply, /Restarted first-mate/, reply);
  assert.doesNotMatch(reply, /ran without the recorded model/, reply);
  assert.doesNotMatch(reply, /keeps example-model-a/, reply);
  const ask = seen[0]?.['child'] as { change?: { via?: string }; bareModel?: string } | undefined;
  assert.equal(ask?.change?.via, 'example-router', 'the request named the route');
  assert.equal(ask?.bareModel, undefined, 'and never the recorded model');
  assert.equal(child().route?.name, 'example-router', 'the record takes the route the restart named');
  assert.equal(child().bareModel, undefined, 'and no longer holds the bare model');
});

/** The child's line in agent_list once its run ended. */
const listedExited = new RegExp(`${NAME}.*exited`);

/** The events that wait for the parent. The spool also holds what a far machine sent and the parent may drop, so it proves nothing. */
function told(): string {
  const file = outboxPath(PARENT_ID);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

/** That machine's daemon serves a question without `register`, or no question at all. */
function olderMachine(space: Room, serves: 'plain' | 'none' = 'plain'): void {
  const confirm = space.links.confirm.bind(space.links);
  space.links.confirm = (host, ask) => (ask.register || serves === 'none' ? Promise.reject(new FarPredates(`machine child-box runs an older bellwether, which does not serve relay-confirm${ask.register ? '.register' : ''}. Update @elecnix/bellwether on machine child-box.`)) : confirm(host, ask));
}

/** The parent's record says that the child's machine tells its turns, its dialogs and its end. */
function judgedThere(epoch = 1): void {
  updateChild(PARENT_ID, CHILD_ID, (entry) => judgedFarFrom(entry, PANE, new Date().toISOString(), undefined, epoch, ['blocked', 'exited']));
}

/** The session in the child's pane works for a moment, and its turn ends. */
function turnEnds(space: Room): void {
  const pane = space.world.panes.get(PANE);
  assert.ok(pane);
  for (const [status, seq] of [['working', 7], ['idle', 8]] as const) {
    Object.assign(pane, { agent_status: status, completion_seq: seq });
    space.far.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, agent_status: status, completion_seq: seq } });
  }
}

/** Where the child's machine keeps its relay record. */
function relayFile(space: Room): string {
  return path.join(space.childHome, 'relay', 'children', `${CHILD_ID}.json`);
}

/**
 * A restart keeps the child's pane and fails there, because the harness stops
 * at a question herdr doesn't recognize. The next list drops the child, so its
 * machine removes the relay record. Then the session comes up in that pane
 * after all, and its adapter connects (issue #1045).
 */
async function lateChild(t: test.TestContext, space: Room, connects = true): Promise<{ adapter: DaemonClient; got: string[] }> {
  const pane = space.world.panes.get(PANE);
  assert.ok(pane);
  Object.assign(pane, { screen: CLAUDE_EMPTY, foreground: 'program' });
  const answer = space.world.answer.bind(space.world);
  space.world.answer = (request) => {
    if (harnessStart(request) === undefined) return answer(request);
    delete pane.agent;
    delete pane.agent_session;
    Object.assign(pane, { agent_status: 'unknown', foreground: 'program' });
    return { error: { code: 'agent_start_failed', message: 'example: no agent detected' } };
  };
  await assert.rejects(space.parent.tool('agent_restart', { target: NAME }));
  space.world.answer = answer;
  assert.ok(child().exitedAt, 'the failed restart marks the child exited');
  await space.parent.tool('agent_list', {});
  await until("the child's machine to remove its relay record", () => !fs.existsSync(relayFile(space)));
  Object.assign(pane, { agent: 'claude', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION }, screen: CLAUDE_EMPTY, foreground: 'program' });
  space.far.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, agent_status: 'idle' } });
  const got: string[] = [];
  const adapter = await DaemonClient.connect({ harness: 'claude-code', session: SESSION, cwd: child().cwd ?? '', host: 'child-box', paneId: PANE, depth: 1, childId: CHILD_ID, reportsTo: PARENT_ID, accepts: ['tools', 'message'], herdrSocket: space.far.socketPath }, { socketPath: path.join(space.childHome, 'daemon.sock'), home: space.childHome, spawn: false });
  t.after(() => adapter.close());
  if (!connects) await adapter.close();
  adapter.onMessage((message) => {
    got.push(message.text);
    void adapter.messageAck(message.id, 'read', { via: 'claude-channel' });
  });
  return { adapter, got };
}

test('a resume that finds a far child alive after a failed restart registers it on its machine again, so its reports and messages get through', async (t) => {
  const space = await room(t, { sessions: true });
  // That machine handed judging back once, so a judge there counts from the second epoch on.
  updateChild(PARENT_ID, CHILD_ID, (entry) => judgedFarEnded(entry, 1));
  judgedThere(2);
  const { adapter, got } = await lateChild(t, space);
  const starts = harnessStarts(space.far).length;

  const reply = await space.parent.tool('agent_spawn', { resume: NAME, prompt: 'example first message' });

  assert.match(reply, /treated it as alive/);
  assert.equal(harnessStarts(space.far).length, starts, 'no second copy starts');
  assert.ok(fs.existsSync(relayFile(space)), "the child's machine has its relay record again");
  assert.equal(JSON.parse(fs.readFileSync(relayFile(space), 'utf8')).judgeEpoch, 3, 'a later epoch than any the parent knows');
  await until('the prompt to reach the session', () => got.includes('example first message'));
  await adapter.tool('parent_report', { status: 'progress', text: 'example report after the resume' });
  await until('the report to reach the parent', () => told().includes('example report after the resume'));
  // The child's turn there ends, and somebody tells the parent.
  turnEnds(space);
  await until('the end of its turn to reach the parent', () => /"event": "idle"/.test(told()));

  // Registering is for a missing record alone: a second resume leaves the one there as it is.
  const before = fs.readFileSync(relayFile(space), 'utf8');
  await space.parent.tool('agent_spawn', { resume: NAME });
  assert.equal(JSON.parse(fs.readFileSync(relayFile(space), 'utf8')).registeredAt, JSON.parse(before).registeredAt);
  assert.equal(harnessStarts(space.far).length, starts);
});

test("a resume that finds a far child alive doesn't say it is back while its machine doesn't answer, and a later resume registers it", async (t) => {
  const space = await room(t, { sessions: true });
  await lateChild(t, space);
  const failed = child();
  const confirm = space.links.confirm.bind(space.links);
  // Meanwhile the parent's watcher numbers a turn, and its own question about the child fails too.
  space.links.confirm = () => {
    updateChild(PARENT_ID, CHILD_ID, (entry) => {
      turnNumbered(entry, 5, new Date().toISOString());
      claimUnconfirmed(entry, { host: 'child-box', reason: 'example: no answer' });
    });
    return Promise.reject(new Error('machine child-box did not answer a confirmation within 10000 ms'));
  };

  const refused = await space.parent.tool('agent_spawn', { resume: NAME }).then((reply) => `REPLIED ${reply}`, (error: Error) => error.message);
  assert.doesNotMatch(refused, /^REPLIED/);
  assert.match(refused, /machine child-box did not answer a confirmation/);
  assert.match(refused, /call agent_spawn with resume again/i);
  assert.equal(child().exitedAt, failed.exitedAt, 'nobody confirmed the child, so it still counts as exited');
  assert.deepEqual(child().restartFailed, failed.restartFailed, 'the record still names the pane the failed restart left open');
  assert.equal(child().completionSeq, 5, 'what others wrote meanwhile stays');
  assert.match(await space.parent.tool('agent_list', {}), listedExited, 'agent_list shows no live child');
  assert.equal(fs.existsSync(relayFile(space)), false);

  space.links.confirm = confirm;
  await space.parent.tool('agent_spawn', { resume: NAME });
  assert.ok(fs.existsSync(relayFile(space)));
  assert.equal(child().exitedAt, undefined);
  assert.doesNotMatch(await space.parent.tool('agent_list', {}), listedExited);
});

test('a resume that finds a far child alive takes nothing from another session that adopted its pane meanwhile', async (t) => {
  const space = await room(t, { sessions: true });
  await lateChild(t, space);
  const other = path.join(space.childHome, 'relay', 'children', 'child-other.json');
  fs.writeFileSync(other, JSON.stringify({ schema: RELAY_SCHEMA, childId: 'child-other', name: 'example-other', kind: 'claude', parentId: 'claude-code-other-parent', registeredAt: new Date().toISOString(), adopted: true, paneId: PANE, session: SESSION }));

  const refused = await space.parent.tool('agent_spawn', { resume: NAME }).then((reply) => `REPLIED ${reply}`, (error: Error) => error.message);
  assert.doesNotMatch(refused, /^REPLIED/);
  assert.match(refused, /claude-code-other-parent/);
  assert.equal(fs.existsSync(relayFile(space)), false, 'two parents never hold one pane');
  assert.match(await space.parent.tool('agent_list', {}), listedExited);
});

test('a resume that finds a far child alive with no adapter connected has the parent watch its turns itself', async (t) => {
  const space = await room(t, { sessions: true });
  judgedThere();
  await lateChild(t, space, false);

  await space.parent.tool('agent_spawn', { resume: NAME });
  assert.ok(fs.existsSync(relayFile(space)));
  turnEnds(space);

  await until('the end of its turn to reach the parent', () => /"event": "idle"/.test(told()));
});

test('a resume that nobody confirms leaves alone what ended the child while its machine was asked', async (t) => {
  const space = await room(t, { sessions: true });
  await lateChild(t, space);
  const later = new Date(Date.now() + 5_000).toISOString();
  space.links.confirm = () => {
    updateChild(PARENT_ID, CHILD_ID, (entry) => runEnds(entry, { at: later, paneEnd: { pane: PANE, how: 'closed', at: later } }));
    return Promise.reject(new Error('machine child-box did not answer a confirmation within 10000 ms'));
  };

  await assert.rejects(space.parent.tool('agent_spawn', { resume: NAME }));

  assert.equal(child().exitedAt, later);
  assert.equal(child().restartFailed, undefined, 'the closed pane is no longer one to look at');
});

test('a question about a far child that fails after the child ended leaves no doubt on its record', async (t) => {
  const space = await room(t);
  let fail: (error: Error) => void = () => {};
  const client = new HerdrClient({ socketPath: space.far.socketPath });
  const watcher = new Watcher({ client, clientFor: async () => client, parentId: PARENT_ID, onEntries: () => {}, confirmRemote: () => new Promise((_done, reject) => (fail = reject)) });
  t.after(() => watcher.stop());

  watcher.confirmClaims('child-box');
  updateChild(PARENT_ID, CHILD_ID, (entry) => runEnds(entry, { at: new Date().toISOString() }));
  fail(new Error('example: no answer'));
  await new Promise((done) => setImmediate(done));

  assert.equal(child().claimUnconfirmed, undefined, 'nobody would ask again about a child that ended, and a resume is refused while the doubt stays');
});

test('a resume that finds a far child alive has the parent watch its turns when the judge there fails before it speaks', async (t) => {
  const space = await room(t, { sessions: true });
  judgedThere();
  await lateChild(t, space);
  const answer = space.world.answer.bind(space.world);
  let refusals = 0;
  // Only the judge there names the pane whose exit it wants to hear of.
  space.world.answer = (request) => {
    if (request.method !== 'events.subscribe' || !JSON.stringify(request.params).includes(`{"type":"pane.exited","pane_id":"${PANE}"}`)) return answer(request);
    refusals += 1;
    return { error: { code: 'internal', message: 'example: no subscription' } };
  };

  await space.parent.tool('agent_spawn', { resume: NAME });
  await until('the judge there to fail', () => refusals > 0);
  turnEnds(space);

  await until('the end of its turn to reach the parent', () => /"event": "idle"/.test(told()));
});

test('a resume that finds a far child alive keeps a judge that announced itself while the answer was under way', async (t) => {
  const space = await room(t, { sessions: true });
  judgedThere();
  await lateChild(t, space);
  const confirm = space.links.confirm.bind(space.links);
  space.links.confirm = async (host, ask) => {
    const hold = await confirm(host, ask);
    judgedThere(2);
    return { ...hold, judged: false };
  };

  await space.parent.tool('agent_spawn', { resume: NAME });

  assert.equal(child().judgedFar?.epoch, 2);
  assert.equal(child().farReleased, 1, 'only the judge from before the question is over');
});

for (const kept of [true, false]) {
  test(`a resume that finds a far child alive on a machine that cannot write its record ${kept ? 'goes on when the record is there' : 'names the update when the record is missing'}`, async (t) => {
    const space = await room(t, { sessions: true });
    judgedThere();
    const { got } = await lateChild(t, space);
    if (kept) inHome(space.childHome, () => saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: NAME, kind: 'claude', parentId: PARENT_ID, registeredAt: new Date(Date.now() + 60_000).toISOString() }));
    olderMachine(space);

    const reply = await space.parent.tool('agent_spawn', { resume: NAME, prompt: 'example first message' }).then((text) => `REPLIED ${text}`, (error: Error) => error.message);

    if (kept) {
      assert.match(reply, /^REPLIED .*treated it as alive/);
      await until('the prompt to reach the session', () => got.includes('example first message'));
      // An older machine can't say whether it still tells the child's turns, so the parent does.
      turnEnds(space);
      await until('the end of its turn to reach the parent', () => /"event": "idle"/.test(told()));
    } else {
      assert.match(reply, /holds no record of child child-far .*Update @elecnix\/bellwether on machine child-box/);
      assert.match(reply, /first-mate still counts as exited/);
      assert.ok(child().exitedAt);
    }
  });
}

test('a resume that finds a far child alive on a machine that serves no question names the update, not another try', async (t) => {
  const space = await room(t, { sessions: true });
  await lateChild(t, space);
  olderMachine(space, 'none');

  const refused = await space.parent.tool('agent_spawn', { resume: NAME }).then((text) => `REPLIED ${text}`, (error: Error) => error.message);

  assert.match(refused, /Update @elecnix\/bellwether on machine child-box/);
  assert.match(refused, /with resume again after the update/);
  assert.doesNotMatch(refused, /once that machine answers/);
});

test('a resume of a running far child whose record an older machine lost still sends the prompt, and names the update', async (t) => {
  const space = await room(t, { sessions: true });
  const pane = space.world.panes.get(PANE);
  assert.ok(pane);
  Object.assign(pane, { screen: CLAUDE_EMPTY, foreground: 'program' });
  fs.rmSync(relayFile(space));
  olderMachine(space);

  const reply = await space.parent.tool('agent_spawn', { resume: NAME, prompt: 'example first message' });

  assert.match(reply, /holds no record of child child-far/);
  assert.match(reply, /Update @elecnix\/bellwether on machine child-box/);
  assert.ok(calls(space.far, 'agent.prompt').some((request) => JSON.stringify(request.params).includes('example first message')));
});
