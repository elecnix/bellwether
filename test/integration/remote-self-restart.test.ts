// Tier 2: a child on another machine restarts itself (issue #880). Its
// request goes to the daemon on the machine it runs on, which holds no
// registry for it, only the relay record a spawn or a move left there. As a
// retirement request and a teleport request do, it waits in that machine's
// relay outbox until the daemon that holds the child's record, the parent's,
// collects it. That daemon writes the request on the child's record, its
// service waits for the child's turn to end on the other machine, and then it
// restarts the child there as a parent's own agent_restart does
// (remote-restart.test.ts).
//
// Two machines are two Bellwether homes in one temporary root, joined by the
// fake ssh. The parent's daemon runs in this process, with a service that runs
// the real tools. The child's daemon is a real process that the relay bridge
// starts, and the child's own session connects to it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, listForwards, readRelayRecord, saveForward, saveRelayRecord } from '../../src/core/relay-records.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { type Inbox } from '../../src/core/send.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { acceptRestartFromAfar, armPendingRestarts, armRestartFromAfar, type RestartHooks } from '../../src/core/restart.ts';
import { harnessStarts, startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';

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

/** The restart hooks a parent service gives the tools, as src/daemon/service.ts builds them: the relay, the inbox, the wait jobs and the bound. */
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
}

/** A parent daemon in this process whose service runs the real tools, with the far machine reached through the relay links. */
function serviceFactory(clientFor: (host: string) => Promise<HerdrClient>, near: HerdrClient, links: RelayLinks, held: { inbox?: Inbox; restart?: RestartHooks }, arm: (parentId: string, childId: string, hooks: RestartHooks) => void): ServiceFactory {
  return (_parent, id, deps): ParentService => {
    if (deps.inbox) held.inbox = deps.inbox;
    const watcher = new Watcher({ client: near, clientFor, parentId: id, onEntries: () => {}, relayState: (host) => links.state(host) });
    watcher.start();
    const restart = serviceHooks(id, deps, clientFor, links, watcher);
    held.restart = restart;
    // As src/daemon/service.ts does when a session's service starts: finish or arm the restarts a stopped daemon left.
    const record = readParent(id);
    if (record) armPendingRestarts(near, record, restart);
    const ctx: ToolContext = { client: near, clientFor, parentId: id, watcher, remote: remoteOps(resolve, {}, links), relayState: (host) => links.state(host), restart, ...(deps.inbox ? { inbox: deps.inbox } : {}) };
    return {
      // The service of the parent, as the daemon hands a request from a far child to it (ParentService.restart).
      restart: (childId) => arm(id, childId, restart),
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
  /** The restart hooks of the parent's service, which the parent's own tools and the service's restarts share. */
  restart: RestartHooks;
  closers: (() => Promise<void> | void)[];
  /** Stop the parent's daemon and start a new one on the same home, as a daemon that stopped and the next client starts another. */
  restartDaemon: () => Promise<void>;
  /** Stop the parent's daemon, leaving no daemon of the parent connected. */
  stopDaemon: () => Promise<void>;
}

async function room(t: test.TestContext, options: { status?: 'idle' | 'working'; draft?: boolean; routes?: Record<string, unknown> } = {}): Promise<Room> {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-rself-'));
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

  // herdr on the child's machine. The child's pane shows an empty input box, so its harness can leave the pane cleanly.
  const world = fakeWorld('w1');
  const far = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => far.send(frame);
  world.add({ pane_id: PANE, tab_id: TAB, agent: 'claude', name: NAME, agent_status: options.status ?? 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION }, cwd, foreground: 'program', screen: options.draft ? '❯ draft nobody sent' : CLAUDE_EMPTY });
  const near = await startFakeHerdr();

  const routesFile = path.join(user, 'routes.json');
  if (options.routes) fs.writeFileSync(routesFile, JSON.stringify({ routes: options.routes }));
  const ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome: user, env: { HERDR_SOCKET_PATH: far.socketPath, CLAUDE_CONFIG_DIR: claudeConfig, BELLWETHER_ROUTES: routesFile } } });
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

  // Claude Code on the child's machine has written the session's transcript there.
  const transcript = path.join(claudeConfig, 'projects', claudeProjectDir(cwd), `${SESSION}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Parser ported.' }] } })}\n`);

  const at = new Date(Date.now() - 3_600_000).toISOString();
  const record: ChildRecord = { id: CHILD_ID, name: NAME, kind: 'claude', harness: 'claude-code', paneId: PANE, tabId: TAB, workspaceId: 'w1', host: 'child-box', origin: 'spawn', cwd, startedAt: at, lastStatus: options.status ?? 'working', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: SESSION } };
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, record);
  // What the spawn's relay-register wrote on the child's machine.
  inHome(childHome, () => saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: NAME, kind: 'claude', parentId: PARENT_ID, cwd, registeredAt: at }));

  const links = new RelayLinks({ resolve, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, heartbeatMs: 1_000 });
  const socketPath = path.join(parentHome, 'daemon.sock');
  const held: { inbox?: Inbox; restart?: RestartHooks } = {};
  let daemon = await startDaemon({ socketPath, home: parentHome, links, pruneEveryMs: false, factory: serviceFactory(clientFor, nearClient, links, held, armRestartFromAfar) });
  const closers: (() => Promise<void> | void)[] = [];
  const connectParent = (): Promise<DaemonClient> => DaemonClient.connect({ harness: 'claude-code', session: 'the-parent', cwd: '/work', host: 'parent-box', paneId: 'w1:p1', depth: 0, herdrSocket: near.socketPath }, { socketPath, home: parentHome, spawn: false });
  let parent = await connectParent();
  let stopped = false;
  let running: Awaited<typeof daemon> | undefined = daemon;
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await parent.close();
    await daemon.close();
    await running?.close();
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
  const stopDaemon = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await parent.close();
    await daemon.close();
  };
  const startDaemonAgain = async (): Promise<void> => {
    daemon = await startDaemon({ socketPath, home: parentHome, links, pruneEveryMs: false, factory: serviceFactory(clientFor, nearClient, links, held, armRestartFromAfar) });
    running = daemon;
    stopped = false;
    parent = await connectParent();
    links.sync();
    await until('the relay to child-box', () => links.state('child-box')?.status === 'connected');
  };
  const restartDaemon = async (): Promise<void> => {
    await stopDaemon();
    await startDaemonAgain();
  };
  return { childHome, parentHome, far, world, links, parent, ssh, restart: held.restart as RestartHooks, closers, restartDaemon, stopDaemon };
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

function calls(fake: FakeHerdr, method: string) {
  return fake.requests.filter((request) => request.method === method);
}

/** herdr on the child's machine reports the child's turn over. */
function turnEnds(space: Room): void {
  space.world.panes.get(PANE)!.agent_status = 'idle';
  space.far.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, agent_status: 'idle' } });
}

/** The child's own Bellwether server on its machine, connected to that machine's daemon, which is the session that asks. */
async function childSession(t: test.TestContext, space: Room): Promise<{ ask: (args: Record<string, unknown>) => Promise<string>; messages: string[]; close: () => Promise<void> }> {
  const messages: string[] = [];
  const cwd = child().cwd ?? '/far/work';
  const session = await inHome(space.childHome, () =>
    DaemonClient.connect({ harness: 'claude-code', session: SESSION, cwd, host: 'child-box', paneId: PANE, depth: 1, herdrSocket: space.far.socketPath, childId: CHILD_ID, reportsTo: PARENT_ID, accepts: ['message'] }, { socketPath: path.join(space.childHome, 'daemon.sock'), home: space.childHome }),
  );
  space.closers.push(() => session.close());
  session.onMessage((message) => {
    messages.push(message.text);
    void session.messageAck(message.id, 'read', { via: 'claude-channel' });
  });
  return { ask: (args) => session.tool('agent_restart', args), messages, close: () => session.close() };
}

test('a child on another machine restarts itself: its reply comes first, the parent records the request, and the restart runs there once its turn ends', async (t) => {
  const space = await room(t);
  const session = await childSession(t, space);

  const reply = await session.ask({ nudge_text: 'Carry on with the parser.' });
  assert.match(reply, /^Not this machine's child: the daemon here holds no registry for first-mate \(child child-far\)/, reply);
  assert.match(reply, /Restart requested for first-mate \(child child-far\)/, reply);
  assert.match(reply, /Once this turn ends/, reply);
  assert.equal(calls(space.far, 'tab.close').length + calls(space.far, 'pane.close').length, 0, 'the reply comes before anything closes');
  assert.deepEqual(harnessStarts(space.far), [], 'and before anything starts');
  assert.ok(space.world.panes.get(PANE)?.agent, 'the child still runs in its pane');

  // The request is on the parent's record, with what the child asked for, and nothing waits on the child's machine.
  const asked = child();
  assert.ok(asked.restartRequestedAt, 'the parent recorded the request');
  assert.equal(asked.restartNudge, 'Carry on with the parser.');
  assert.equal(asked.restartWait?.paneId, PANE, "the wait is on the child's pane, on its own machine");
  await until("the child's machine to drop its copy", () => (inHome(space.childHome, () => listForwards()).length === 0 ? true : undefined));
  assert.equal(inHome(space.childHome, () => readRelayRecord(CHILD_ID))?.restartRequest, undefined, 'nothing waits on the child machine');

  // A second call while the first waits is answered with the wait and records nothing new.
  const again = await session.ask({});
  assert.match(again, /has a restart pending since/, again);
  assert.equal(child().restartRequestedAt, asked.restartRequestedAt);

  // The turn ends: herdr on that machine reports idle, and only then does the parent's daemon restart the child there.
  turnEnds(space);
  const back = await until('the record to say the child came back', () => {
    const now = child();
    return now.restartedAt ? now : undefined;
  });
  assert.equal(harnessStarts(space.far).length, 1, 'one restart ran on the child machine');
  assert.equal(calls(space.far, 'tab.create').length, 0, 'the harness left the pane cleanly, so no new tab opened');
  assert.equal(back.id, CHILD_ID, 'the same child id');
  assert.equal(back.paneId, PANE, 'the same pane');
  assert.equal(back.tabId, TAB, 'the same tab');
  assert.equal(back.host, 'child-box');
  assert.equal(back.session?.value, SESSION);
  const [start] = harnessStarts(space.far);
  assert.deepEqual(start?.args.slice(start.args.indexOf('--resume'), start.args.indexOf('--resume') + 2), ['--resume', SESSION], 'the same conversation');
  assert.equal(space.world.panes.get(PANE)?.agent_session?.value, SESSION);
  assert.equal(back.restartRequestedAt, undefined, 'the request ended');
  assert.equal(back.restartStalled, undefined);
  assert.equal(back.restartFailed, undefined);
  assert.equal(back.exitedAt, undefined);

  // The session reads its nudge once, through its own session there.
  await until('the nudge to reach the child', () => (session.messages.length ? session.messages : undefined));
  assert.deepEqual(session.messages, ['Carry on with the parser.']);
});

test('a request whose wait runs out tells the child in its session why, closes nothing, and keeps the reason on the record', async (t) => {
  const space = await room(t);
  const session = await childSession(t, space);
  const reply = await session.ask({});
  assert.match(reply, /Restart requested for first-mate/, reply);
  // The turn never ends: herdr on that machine keeps reporting the child working.
  const told = await until('the child to hear why', () => (session.messages.length ? session.messages : undefined), 10_000);
  assert.equal(told.length, 1);
  assert.match(told[0] ?? '', /The restart of first-mate you asked for at .* did not run: .*did not end a turn within 1\.5 s/, told[0]);
  assert.equal(calls(space.far, 'tab.close').length + calls(space.far, 'pane.close').length, 0, 'nothing closed');
  assert.deepEqual(harnessStarts(space.far), [], 'nothing started');
  assert.ok(space.world.panes.get(PANE)?.agent, 'the child still runs in its pane');
  const record = child();
  assert.equal(record.restartRequestedAt, undefined, 'the request ended');
  assert.match(record.restartStalled?.reason ?? '', /Nothing was closed/);
  assert.equal(record.exitedAt, undefined);
});

test('with no parent daemon connected, the request waits on the child\'s machine, and the parent\'s daemon records it when it connects', async (t) => {
  const space = await room(t);
  await space.stopDaemon();
  const session = await childSession(t, space);

  const reply = await session.ask({ nudge_text: 'Back again.' });
  assert.match(reply, /That daemon (is not connected to this machine now|has not acknowledged it yet)/, reply);
  const waiting = inHome(space.childHome, () => listForwards()).filter((entry) => entry.restart);
  assert.equal(waiting.length, 1, 'the request waits in the relay outbox');
  assert.equal(inHome(space.childHome, () => readRelayRecord(CHILD_ID))?.restartRequest?.receipt, waiting[0]?.receipt);
  assert.equal(child().restartRequestedAt, undefined, 'nothing reached the parent yet');

  await space.restartDaemon();
  await until("the parent's daemon to take the request when it connects", () => (child().restartRequestedAt ? true : undefined));
  assert.equal(child().restartNudge, 'Back again.');
  await until("the child's machine to drop its copy", () => (inHome(space.childHome, () => listForwards()).filter((entry) => entry.restart).length === 0 ? true : undefined));
});

/** The line Bellwether typed at the shell prompt of the child's pane on its machine. */
function typedLines(fake: FakeHerdr): string[] {
  return fake.requests.filter((request) => request.method === 'pane.send_input' && Array.isArray(request.params['keys']) && (request.params['keys'] as string[]).includes('Enter')).map((request) => String(request.params['text']));
}

test("the route change the child asked for crosses to its machine, and nudge false sends it nothing", async (t) => {
  const space = await room(t, { routes: { 'example-router': { launcher: ['example-far-router', '--yes'], tierArgs: ['--tier', '{tier}'], tiers: ['example-fast'], defaultTier: 'example-fast' } } });
  const session = await childSession(t, space);
  const reply = await session.ask({ via: 'example-router', nudge: false });
  assert.match(reply, /Restart requested for first-mate \(child child-far\) via example-router\./, reply);
  assert.equal(child().restartRoute?.via, 'example-router', 'the parent record keeps the route the child asked for');
  assert.equal(child().restartNudge, false, 'and that it asked for no nudge');
  turnEnds(space);
  const back = await until('the record to say the child came back', () => {
    const now = child();
    return now.restartedAt ? now : undefined;
  });
  assert.deepEqual(back.route, { name: 'example-router', tier: 'example-fast' }, 'the route that ran there is on the record');
  const lines = typedLines(space.far);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0] ?? '', /env (-u \S+ )*example-far-router --yes --tier example-fast claude .*--resume /, 'the far machine started the child on the route it asked for');
  // The child is told nothing when it asked for no nudge.
  await new Promise((done) => setTimeout(done, 400));
  assert.deepEqual(session.messages, [], 'nudge false sent no message');
});

test('a request that cannot run when its turn ends tells the child in its session why, closes nothing, and keeps the reason', async (t) => {
  const space = await room(t);
  const session = await childSession(t, space);
  const reply = await session.ask({ via: 'example-missing' });
  assert.match(reply, /Restart requested for first-mate/, reply);
  turnEnds(space);
  const told = await until('the child to hear why', () => (session.messages.length ? session.messages : undefined), 15_000);
  assert.equal(told.length, 1);
  assert.match(told[0] ?? '', /The restart of first-mate you asked for at .* did not run: the restart did not run: first-mate runs on machine child-box, and it was not restarted: route example-missing is not defined on machine child-box/, told[0]);
  assert.equal(calls(space.far, 'tab.close').length + calls(space.far, 'pane.close').length, 0, 'nothing closed');
  assert.deepEqual(harnessStarts(space.far), [], 'nothing started');
  assert.ok(space.world.panes.get(PANE)?.agent, 'the child still runs in its pane');
  const record = child();
  assert.equal(record.restartRequestedAt, undefined, 'the request ended');
  assert.match(record.restartStalled?.reason ?? '', /route example-missing is not defined on machine child-box/);
  assert.equal(record.restartedAt, undefined);
});

test('a parent daemon that restarts while the request waits arms it again and restarts the child once', async (t) => {
  const space = await room(t);
  const session = await childSession(t, space);
  await session.ask({ nudge_text: 'Still here.' });
  const asked = child().restartRequestedAt;
  assert.ok(asked);
  await space.restartDaemon();
  // The new service of the parent's session arms the waiting request with a fresh bound.
  await until('the new parent service to arm the request', () => {
    const wait = child().restartWait;
    return wait?.paneId === PANE && wait.until !== undefined ? true : undefined;
  });
  assert.equal(child().restartRequestedAt, asked, 'the request is the same one');
  assert.equal(calls(space.far, 'tab.close').length + calls(space.far, 'pane.close').length, 0, 'the restart did not run before the turn ended');
  turnEnds(space);
  const back = await until('the record to say the child came back', () => {
    const now = child();
    return now.restartedAt ? now : undefined;
  });
  assert.equal(harnessStarts(space.far).length, 1, 'one restart ran on the child machine');
  assert.equal(back.paneId, PANE);
  await until('the nudge to reach the child', () => (session.messages.length ? session.messages : undefined));
  assert.deepEqual(session.messages, ['Still here.']);
});

test('a second delivery of the same receipt after the restart ran restarts nothing again', async (t) => {
  const space = await room(t);
  const session = await childSession(t, space);
  await session.ask({});
  turnEnds(space);
  const back = await until('the record to say the child came back', () => {
    const now = child();
    return now.restartedAt ? now : undefined;
  });
  const receipt = back.restartReceipt;
  assert.ok(receipt, 'the parent record keeps the receipt');
  assert.equal(harnessStarts(space.far).length, 1);
  // The child's machine still holds the entry, as when its acknowledgement was lost with the relay.
  inHome(space.childHome, () => saveForward({ receipt, childId: CHILD_ID, parentId: PARENT_ID, status: 'needs-input', text: 'asked to be restarted', at: new Date().toISOString(), restart: {} }));
  await space.ssh.drop();
  space.links.sync();
  await until('the relay to child-box', () => space.links.state('child-box')?.status === 'connected');
  await until('the child machine to drop the duplicate', () => (inHome(space.childHome, () => listForwards()).length === 0 ? true : undefined));
  assert.equal(harnessStarts(space.far).length, 1, 'the duplicate restarted nothing');
  assert.equal(child().restartedAt, back.restartedAt, 'and recorded nothing new');
  assert.equal(child().restartRequestedAt, undefined);
  assert.equal(calls(space.far, 'tab.close').length + calls(space.far, 'pane.close').length, 0, 'nothing closed');
});

test('a receipt the record already holds restarts nothing after a resume cleared the failure (issue #884 review)', async (t) => {
  await room(t);
  // A restart from another machine ran, failed after closing the pane, and a resume brought the child back, which cleared
  // restartFailed. The receipt it took stays on the record, and the relay outbox sends the same entry once more.
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    const writable = entry as { restartReceipt?: string };
    writable.restartReceipt = 'rp-again';
  });
  const before = child();
  const answer = await acceptRestartFromAfar(PARENT_ID, CHILD_ID, {}, 'rp-again', {});
  assert.match(answer, /already took the restart of first-mate/, answer);
  assert.deepEqual(child(), before, 'the record is unchanged, and no second request was recorded');
  assert.equal(child().restartRequestedAt, undefined);
});

test('a delivery of the same receipt while its act runs says the restart is under way, not that an earlier one ran (issue #884 review)', async (t) => {
  await room(t);
  updateChild(PARENT_ID, CHILD_ID, (entry) => {
    const writable = entry as { restartReceipt?: string; restartWait?: ChildRecord['restartWait']; restartedAt?: string };
    writable.restartReceipt = 'rp-act';
    writable.restartWait = { paneId: PANE, acting: new Date().toISOString(), until: new Date(Date.now() + 60_000).toISOString() };
    writable.restartedAt = '2026-01-01T00:00:00.000Z';
  });
  const before = child();
  const answer = await acceptRestartFromAfar(PARENT_ID, CHILD_ID, {}, 'rp-act', {});
  assert.match(answer, /is under way/, answer);
  assert.doesNotMatch(answer, /already ran/, answer);
  assert.deepEqual(child(), before, 'the record is unchanged');
});
