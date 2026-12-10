// Tier 2: a give that crosses the relay (issue #600). Two machines are two
// Bellwether homes in one temporary root, joined by the fake ssh, as in
// free-remote.test.ts. The giver and the recipient are two sessions of the
// parent's machine; the child runs on the other, where its relay record names
// the parent. The cases prove the record moves on the machine that routes the
// child's reports, that nothing it wrote before the give goes missing, and
// that a give racing an adoption leaves the child held exactly once.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST, pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { emptyParent, listParents, parentId, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, readRelayRecord, saveForward, saveRelayRecord } from '../../src/core/relay-records.ts';
import { claimantOf } from '../../src/core/pane-claims.ts';
import { sessionFrom } from '../../src/core/transcript.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { listForwards } from '../../src/core/relay-records.ts';
import type { ChildRecord, OutboxEntry, ParentRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import type { InboxMessage, ParentHello } from '../../src/daemon/protocol.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type Daemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr, type FakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';

const PARENT_ID = 'claude-code-the-parent';
const CHILD_ID = 'f00dfacecafe0262';
const NAME = 'first-mate';
const PANE = 'w1:p5';
const SESSION = '5e4d3c2b-1a09-4f8e-9d7c-6b5a49382716';
const NANNY_SESSION = 'the-nanny';
/** The recipient as the giver lists it: one of its children. */
const NANNY_CHILD_ID = 'a11ce0000000beef';
/** The recipient's registry, which the daemon makes when its session says hello. */
const NANNY_ID = parentId('claude-code', NANNY_SESSION);

const profiles: MachineProfile[] = [{ id: 'child-box', label: 'child-box', target: 'child-box', session: 'default', enabled: true }];
const resolve = async (label: string): Promise<MachineProfile> => pickMachine(profiles, label);

/** The far herdr: the child's pane, and a pane for the recipient on the near machine. */
function farHerdr(session: string = SESSION): (request: RecordedRequest) => { result: unknown } | undefined {
  const pane = { workspace_id: 'w1', agent: 'claude', agent_status: 'idle', completion_seq: 0, state_change_seq: 0 };
  const info = { ...pane, pane_id: PANE, tab_id: 'w1:t5', terminal_id: `term-${PANE}`, name: NAME, agent_session: { value: session }, completion_seq: 1, state_change_seq: 1 };
  const agents = [info];
  return (request) => {
    if (request.method === 'agent.get') return { result: { type: 'agent_info', agent: info } };
    if (request.method === 'agent.list') return { result: { type: 'agent_list', agents } };
    if (request.method === 'session.snapshot') return { result: { type: 'session_snapshot', snapshot: { panes: [], agents } } };
    if (request.method === 'pane.list') return { result: { type: 'pane_list', panes: agents.map((each) => ({ pane_id: each.pane_id, workspace_id: each.workspace_id, tab_id: each.tab_id, terminal_id: each.terminal_id, agent_status: 'idle' })) } };
    return undefined;
  };
}

/** The parent's service: the real tools, the relay links for the far machine, and a watcher whose events reach the session. */
function serviceFactory(clientFor: (host: string) => Promise<HerdrClient>, near: HerdrClient, links: RelayLinks): ServiceFactory {
  const watchers = new Map<string, Watcher>();
  return (parent, id, deps): ParentService => {
    // Every session that says hello keeps a registry of its own, as the daemon's own service gives it.
    if (!readParent(id)) saveParent(emptyParent(parent.harness, parent.session, parent.cwd, { host: LOCAL_HOST, depth: parent.depth, ...(parent.childId ? { childId: parent.childId } : {}) }));
    let handler: ((entries: OutboxEntry[]) => void) | undefined;
    const watcher = new Watcher({ client: near, clientFor, parentId: id, onEntries: (entries) => handler?.(entries), tickMs: 50, limits: { idleMs: 150, blockedMs: 150, stuckMs: 600_000, inactiveMs: 600_000 }, relayState: (host) => links.state(host) });
    watchers.set(id, watcher);
    watcher.start();
    const ctx: ToolContext = {
      client: near,
      clientFor,
      parentId: id,
      watcher,
      remote: remoteOps(resolve, {}, links),
      relayState: (host) => links.state(host),
      freed: (owner, childId) => watchers.get(owner)?.forget(childId),
      adopted: (owner, childId) => watchers.get(owner)?.adopted(childId),
      childrenLeft: (owner, childId) => watchers.get(owner)?.forget(childId),
      relayGive: (host: string, ask: Parameters<RelayLinks['give']>[1]) => links.give(host, ask),
      syncLinks: () => links.sync(),
      ...(deps.inbox ? { inbox: deps.inbox } : {}),
    };
    return {
      tool: (name, args, caller) => runBellwetherTool(ctx, name, args, caller),
      markRead: (receipts) => receipts.forEach((receipt) => watcher.markRead(receipt)),
      onEvents: (next) => {
        handler = next;
      },
      pending: () => watcher.pendingEntries(),
      watchPane: () => () => {},
      forget: (childId) => watcher.forget(childId),
      adopted: (childId) => watcher.adopted(childId),
      stop: () => watcher.stop(),
    };
  };
}

interface Session {
  client: DaemonClient;
  events: OutboxEntry[];
  messages: InboxMessage[];
}

interface Room {
  root: string;
  childHome: string;
  parentHome: string;
  socketPath: string;
  /** The herdr on the machine that runs the child. */
  farHerdr: FakeHerdr;
  links: RelayLinks;
  giver: DaemonClient;
  recipient: Session;
  events: OutboxEntry[];
  ssh: FakeSsh;
  /** The child's own session on its machine, as a bare client of that machine's daemon. */
  child: Session;
  /** The socket of this machine's herdr, which a session's hello names. */
  nearHerdrSocket: string;
}

/** The socket a session on this machine says hello with. */
function nearHerdrSocket(space: Room): string {
  return space.nearHerdrSocket;
}

async function room(t: test.TestContext): Promise<Room> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-give-far-'));
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const userHome = path.dirname(childHome);
  const cwd = path.join(userHome, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome } });
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');

  const far = await startFakeHerdr({ respond: farHerdr() });
  // The recipient's pane, on this machine: the giver's watcher reads it, so its record never looks exited.
  const nearWorld = fakeWorld('w1');
  nearWorld.add({ pane_id: 'w1:p2', agent: 'claude', agent_status: 'idle', name: 'nanny', agent_session: { agent: 'claude', kind: 'id', source: 'herdr', value: NANNY_SESSION } });
  const near = await startFakeHerdr({ respond: (request) => nearWorld.respond(request) });
  const farClient = new HerdrClient({
    label: 'machine:child-box',
    dial: (onReady) => {
      const socket = net.createConnection(far.socketPath);
      socket.on('connect', onReady);
      return socket;
    },
  });
  const nearClient = new HerdrClient({ socketPath: near.socketPath });
  const clientFor = async (host: string): Promise<HerdrClient> => {
    if (host === LOCAL_HOST) return nearClient;
    await resolve(host);
    return farClient;
  };

  const at = new Date(Date.now() - 60_000).toISOString();
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  const record: ChildRecord = { id: CHILD_ID, name: NAME, kind: 'claude', harness: 'claude-code', paneId: PANE, tabId: 'w1:t5', host: 'child-box', origin: 'spawn', cwd, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: sessionFrom({ value: SESSION }), lastReport: { status: 'progress', text: 'Read the brief.', at: new Date().toISOString(), seq: 1 } };
  upsertChild(PARENT_ID, record);
  // The recipient is one of the giver's children, on its own machine: a session with a pane and a registry of its own.
  upsertChild(PARENT_ID, { id: NANNY_CHILD_ID, name: 'nanny', kind: 'claude', harness: 'claude-code', paneId: 'w1:p2', host: LOCAL_HOST, origin: 'spawn', cwd: '/work', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: sessionFrom({ value: NANNY_SESSION }) });
  inHome(childHome, () => saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: NAME, kind: 'claude', parentId: PARENT_ID, cwd, registeredAt: at, brief: path.join(childHome, 'prompts', `${CHILD_ID}.md`) }));

  const links = new RelayLinks({ resolve, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, heartbeatMs: 1_000 });
  const socketPath = path.join(parentHome, 'daemon.sock');
  let daemon: Daemon = await startDaemon({ socketPath, home: parentHome, links, factory: serviceFactory(clientFor, nearClient, links), pruneEveryMs: false });
  const giver = await DaemonClient.connect({ harness: 'claude-code', session: 'the-parent', cwd: '/work', host: 'parent-box', paneId: 'w1:p1', depth: 0, herdrSocket: near.socketPath }, { socketPath, home: parentHome, spawn: false });
  const events: OutboxEntry[] = [];
  giver.onEvents((entries) => {
    events.push(...entries);
    giver.receipts(entries.filter((entry) => !entry.read).map((entry) => entry.receipt));
  });
  const recipient = await sessionOf(socketPath, near.socketPath, { harness: 'claude-code', session: NANNY_SESSION, paneId: 'w1:p2', depth: 1 });
  // The relay comes up once the registry names the child on that machine.
  links.sync();
  await until('the relay to the child-machine', () => links.state('child-box')?.status === 'connected');
  const child = await sessionOf(path.join(childHome, 'daemon.sock'), far.socketPath, { harness: 'claude-code', session: SESSION, paneId: PANE, depth: 1, childId: CHILD_ID, reportsTo: PARENT_ID });
  t.after(async () => {
    await child.client.close();
    await recipient.client.close();
    await giver.close();
    await daemon.close();
    await ssh.drop();
    await stopDaemonsUnder(root, childHome);
    await far.stop();
    await near.stop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  return { root, childHome, parentHome, socketPath, farHerdr: far, links, giver, recipient, events, ssh, child, nearHerdrSocket: near.socketPath };

  async function sessionOf(socketPath: string, herdrSocket: string, hello: { harness: 'claude-code'; session: string; paneId: string; depth: number; childId?: string; reportsTo?: string }): Promise<Session> {
    const full: ParentHello = { harness: hello.harness, session: hello.session, cwd: '/work', host: LOCAL_HOST, paneId: hello.paneId, depth: hello.depth, herdrSocket, ...(hello.childId ? { childId: hello.childId } : {}), ...(hello.reportsTo ? { reportsTo: hello.reportsTo } : {}), accepts: ['message', 'tools'] };
    const client = await DaemonClient.connect(full, { socketPath, home: path.dirname(socketPath), spawn: false });
    const seen: OutboxEntry[] = [];
    const messages: InboxMessage[] = [];
    client.onEvents((entries) => {
      seen.push(...entries);
      client.receipts(entries.filter((entry) => !entry.read).map((entry) => entry.receipt));
    });
    client.onMessage((message) => {
      messages.push(message);
      client.messageAck(message.id, 'queued', { via: 'claude-channel' });
    });
    return { client, events: seen, messages };
  }
}

function inHome<T>(home: string, fn: () => T): T {
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  try {
    return fn();
  } finally {
    process.env['BELLWETHER_HOME'] = previous;
  }
}

async function until<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(20);
  }
}

/** Every registry on the parent's machine that lists a child id. */
function holders(childId: string): string[] {
  return listParents()
    .filter((each) => each.children.some((child) => child.id === childId))
    .map((each) => each.id);
}

test('a give moves a child on another machine, and the new parent collects its reports', async (t) => {
  const space = await room(t);
  const reply = await space.giver.tool('agent_give', { child: 'first-mate', to: 'nanny', reason: 'the nanny runs the far build' });
  assert.match(reply, /first-mate is now/, reply);

  assert.deepEqual(holders(CHILD_ID), [NANNY_ID], 'the child is in the recipient\'s registry here');
  assert.equal(inHome(space.childHome, () => readRelayRecord(CHILD_ID)?.parentId), NANNY_ID, 'the machine that routes its reports names the recipient');
  assert.equal(readParent(PARENT_ID)?.given?.at(-1)?.to, NANNY_ID);
  assert.equal(readParent(NANNY_ID)?.children.find((child) => child.id === CHILD_ID)?.host, 'child-box', 'the recipient holds it on the machine it runs on');
  const told = await until('the recipient\'s notice', () => space.recipient.events.find((entry) => entry.event === 'given' && entry.childId === CHILD_ID));
  assert.match(told.text, /the nanny runs the far build/);
  const notice = await until('the child\'s notice on its machine', () => space.child.messages.find((message) => /new parent/.test(message.text)));
  assert.match(notice.text, /nanny/);

  // Its report reaches the recipient, through the link the child's machine holds open for it, and it waits nowhere else.
  space.events.length = 0;
  await space.child.client.tool('parent_report', { status: 'progress', text: 'Halfway through the far build.' });
  await until('the report at the recipient', () => space.recipient.events.find((entry) => entry.event === 'report' && entry.text.includes('Halfway through the far build.')));
  await delay(200);
  assert.deepEqual(space.events.filter((entry) => entry.childId === CHILD_ID), [], 'the giver hears nothing of the child');
});

test('a far child\'s waiting report is re-addressed to the recipient on the machine that holds it', async (t) => {
  const space = await room(t);
  // The state a report leaves while the link to the parent's machine is down: it waits in the child's machine's outbox.
  const at = new Date().toISOString();
  inHome(space.childHome, () => saveForward({ receipt: 'rp-6006006006006006', childId: CHILD_ID, parentId: PARENT_ID, status: 'needs-input', text: 'Which build should I trust?', at }));
  await space.giver.tool('agent_give', { child: 'first-mate', to: 'nanny' });
  assert.equal(inHome(space.childHome, () => listForwards().find((entry) => entry.receipt === 'rp-6006006006006006')?.parentId), NANNY_ID, 'the waiting report names the recipient');
  // That machine routes the child's next report to the recipient, on the connection this daemon already holds.
  await space.child.client.tool('parent_report', { status: 'progress', text: 'The far build is green.' });
  await until('the next report at the recipient', () => space.recipient.events.find((entry) => entry.text.includes('The far build is green.')));
  assert.ok(!space.events.some((entry) => entry.text.includes('The far build is green.')), 'the giver never received it');
});

test('a give that races an adoption leaves the child registered exactly once', async (t) => {
  const space = await room(t);
  // A third session on the parent's machine adopts the same far pane while the give runs.
  const outsider = await DaemonClient.connect({ harness: 'claude-code', session: 'the-outsider', cwd: '/work', host: 'parent-box', paneId: 'w1:p3', depth: 1, herdrSocket: space.parentHome, accepts: ['message'] }, { socketPath: space.socketPath, home: space.parentHome, spawn: false });
  t.after(() => outsider.close());
  const outcomes = await Promise.allSettled([space.giver.tool('agent_give', { child: 'first-mate', to: 'nanny' }), outsider.tool('agent_adopt', { target: `child-box:${PANE}` }), space.giver.tool('agent_free', { child: 'first-mate' })]);
  const held = holders(CHILD_ID);
  const freed = readParent(PARENT_ID)?.freed?.some((entry) => entry.id === CHILD_ID) === true;
  assert.ok(held.length <= 1, `held by ${held.join(', ')}: ${outcomes.map((outcome) => (outcome.status === 'rejected' ? (outcome.reason as Error).message : outcome.value)).join('\n')}`);
  if (held.length === 0) assert.ok(freed, 'a child in no registry is recorded as freed');
  // Whatever happened, the machine that runs the child agrees with the registry: one parent, or nobody.
  const there = inHome(space.childHome, () => readRelayRecord(CHILD_ID));
  assert.equal(Boolean(there?.freed), held.length === 0, 'the relay record and the registries agree on whether a parent holds it');
  if (held.length === 1) assert.equal(there?.parentId, held[0], 'the relay record names the one registry that holds it');
  // No second claim on the pane was left behind.
  assert.ok(!claimantOf(PANE) || held.length === 1);
});

test('another session adopts a freed child on its machine under the address its adapter already names', async (t) => {
  const space = await room(t);
  await space.giver.tool('agent_free', { child: 'first-mate' });
  await assert.rejects(space.child.client.tool('parent_report', { status: 'progress', text: 'Nobody hears this.' }), /freed/);
  const outsider = await DaemonClient.connect({ harness: 'claude-code', session: 'the-outsider', cwd: '/work', host: 'parent-box', paneId: 'w1:p3', depth: 1, herdrSocket: nearHerdrSocket(space), accepts: ['message', 'tools'] }, { socketPath: space.socketPath, home: space.parentHome, spawn: false });
  const seen: OutboxEntry[] = [];
  outsider.onEvents((entries) => {
    seen.push(...entries);
    outsider.receipts(entries.filter((entry) => !entry.read).map((entry) => entry.receipt));
  });
  t.after(() => outsider.close());
  const adopted = await outsider.tool('agent_adopt', { target: `child-box:${PANE}` });
  assert.match(adopted, new RegExp(CHILD_ID), 'the adoption keeps the address the adapter already names');
  assert.deepEqual(holders(CHILD_ID), [parentId('claude-code', 'the-outsider')]);
  await until('parent_report back in the far session\'s tool list', () => space.child.client.tools().some((tool) => tool.name === 'parent_report'));
  await space.child.client.tool('parent_report', { status: 'progress', text: 'Heard again, far away.' });
  await until('the report at the adopter', () => seen.find((entry) => entry.event === 'report' && entry.text.includes('Heard again, far away.')));
});
