// Tier 2: a depth grant crosses machines (issue #610). A parent grants depth
// to a child on another machine with agent_patch, over the relay, and that
// machine's daemon enforces the new ceiling at the child's next spawn. A depth
// request from the far child reaches its parent the way its report does. Two
// machines are two Bellwether homes in one temporary root, joined by the fake
// ssh, as in peer-link-remote.test.ts. The cases at the end stub the relay to
// show a lost answer that leaves the grant pending until the link is back, and
// a far daemon too old to take the grant, which is refused by name.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { grantDepth, resendFarDepth, settleFarForwards, type FarDepthAnswer, type FarDepthAsk } from '../../src/core/depth.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST, pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { FarPredates } from '../../src/core/pane-claims.ts';
import { RelayAnswerLost } from '../../src/core/relay-answer.ts';
import { RELAY_SCHEMA, saveRelayRecord } from '../../src/core/relay-records.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { emptyParent, parentId, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord, FarDepthRequest, OutboxEntry } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { installFakeSsh } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';

const PARENT_SESSION = 'the-depth-parent';
const PARENT_ID = parentId('claude-code', PARENT_SESSION);
const CHILD_ID = 'd0e1f2a3b4c5d6e7';
const CHILD_NAME = 'far-reviewer';
const FAR_PANE = 'w1:p5';
const FAR_SESSION = '5b4c3d2e-1f0a-4b9c-8d7e-6f5a4b3c2d1e';
const FAR_ID = parentId('claude-code', FAR_SESSION);

// The far child's own child, which runs beside it on child-box, in the far session's registry there.
const GRAND_ID = 'e1f2a3b4c5d6e7f8';
const GRAND_NAME = 'far-grandchild';
const GRAND_PANE = 'w1:p6';
const GRAND_SESSION = '6c5d4e3f-2a1b-4c0d-9e8f-7a6b5c4d3e2f';
// A second child of the far child there, for two forwards from one session.
const GRAND2_ID = 'f2a3b4c5d6e7f8a9';
const GRAND2_NAME = 'far-grandchild-two';
const GRAND2_PANE = 'w1:p7';
const GRAND2_SESSION = '7d6e5f4a-3b2c-4d1e-8f9a-8b7c6d5e4f3a';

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

function farHerdr(): (request: RecordedRequest) => { result: unknown } | undefined {
  const agents = [
    { workspace_id: 'w1', agent: 'claude', agent_status: 'idle', completion_seq: 0, state_change_seq: 0, pane_id: FAR_PANE, tab_id: 'w1:t5', terminal_id: 'term-5', name: CHILD_NAME, agent_session: { value: FAR_SESSION } },
    { workspace_id: 'w1', agent: 'claude', agent_status: 'idle', completion_seq: 0, state_change_seq: 0, pane_id: GRAND_PANE, tab_id: 'w1:t6', terminal_id: 'term-6', name: GRAND_NAME, agent_session: { value: GRAND_SESSION } },
    { workspace_id: 'w1', agent: 'claude', agent_status: 'idle', completion_seq: 0, state_change_seq: 0, pane_id: GRAND2_PANE, tab_id: 'w1:t7', terminal_id: 'term-7', name: GRAND2_NAME, agent_session: { value: GRAND2_SESSION } },
  ];
  return (request) => {
    if (request.method === 'agent.get') return { result: { type: 'agent_info', agent: agents[0] } };
    if (request.method === 'agent.list') return { result: { type: 'agent_list', agents } };
    if (request.method === 'session.snapshot') return { result: { type: 'session_snapshot', snapshot: { panes: [], agents } } };
    if (request.method === 'pane.list') return { result: { type: 'pane_list', panes: agents.map((each) => ({ pane_id: each.pane_id, workspace_id: each.workspace_id, tab_id: each.tab_id, terminal_id: each.terminal_id, agent_status: 'idle' })) } };
    return undefined;
  };
}

function serviceFactory(clientFor: (host: string) => Promise<HerdrClient>, near: HerdrClient, links: RelayLinks): ServiceFactory {
  return (_parent, id, deps): ParentService => {
    let handler: ((entries: OutboxEntry[]) => void) | undefined;
    const watcher = new Watcher({ client: near, clientFor, parentId: id, onEntries: (entries) => handler?.(entries), tickMs: 50, limits: { idleMs: 150, blockedMs: 150, stuckMs: 600_000, inactiveMs: 600_000 }, relayState: (host) => links.state(host) });
    watcher.start();
    const ctx: ToolContext = { client: near, clientFor, parentId: id, watcher, remote: remoteOps(resolve, {}, links), relayState: (host) => links.state(host), syncLinks: () => links.sync(), ...(deps.inbox ? { inbox: deps.inbox } : {}) };
    return {
      tool: (name, args, caller) => runBellwetherTool(ctx, name, args, caller),
      markRead: (receipts) => receipts.forEach((receipt) => watcher.markRead(receipt)),
      onEvents: (next) => {
        handler = next;
      },
      pending: () => watcher.pendingEntries(),
      watchPane: () => () => {},
      forget: (childId) => watcher.forget(childId),
      stop: () => watcher.stop(),
    };
  };
}

interface Party {
  client: DaemonClient;
  events: OutboxEntry[];
  messages: string[];
}

function listen(client: DaemonClient): Party {
  const events: OutboxEntry[] = [];
  const messages: string[] = [];
  client.onEvents((entries) => {
    events.push(...entries);
    client.receipts(entries.filter((entry) => !entry.read).map((entry) => entry.receipt));
  });
  client.onMessage((message) => {
    messages.push(message.text);
    client.messageAck(message.id, 'queued', { via: 'claude-channel' });
  });
  return { client, events, messages };
}

interface Room {
  childHome: string;
  farHerdrSocket: string;
  parent: Party;
  far: Party;
  connectFar(): Promise<Party>;
}

function childRecord(): ChildRecord {
  const at = new Date(Date.now() - 60_000).toISOString();
  // At depth 1 with a ceiling of 1, the child may not spawn: its child would sit at depth 2.
  return { id: CHILD_ID, name: CHILD_NAME, kind: 'claude', harness: 'claude-code', paneId: FAR_PANE, host: 'child-box', origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, maxDepth: 1, cwd: '/far/work', session: { kind: 'id', value: FAR_SESSION } };
}

async function room(t: test.TestContext, before?: (childHome: string) => void): Promise<Room> {
  // The preload points os.tmpdir() inside its own short root, which also keeps a socket path under macOS's 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-depth-'));
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome: path.dirname(childHome) } });
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');

  const farHerdrServer = await startFakeHerdr({ respond: farHerdr() });
  const near = await startFakeHerdr();
  const farClient = new HerdrClient({
    label: 'machine:child-box',
    dial: (onReady) => {
      const socket = net.createConnection(farHerdrServer.socketPath);
      socket.on('connect', onReady);
      return socket;
    },
  });
  const nearClient = new HerdrClient({ socketPath: near.socketPath });
  const clientFor = async (host: string): Promise<HerdrClient> => (host === LOCAL_HOST ? nearClient : (await resolve(host), farClient));

  // The tree's depth-0 session allows depth 4, and its child on child-box was spawned with a ceiling of 1.
  saveParent(emptyParent('claude-code', PARENT_SESSION, '/work', { paneId: 'w1:p1', maxDepth: 4 }));
  upsertChild(PARENT_ID, childRecord());
  // What the spawn's relay-register wrote on the child's machine.
  inHome(childHome, () => saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: CHILD_NAME, kind: 'claude', parentId: PARENT_ID, cwd: '/far/work', registeredAt: new Date().toISOString() }));
  before?.(childHome);

  // The child's session loaded Bellwether at its start, with the child id and the ceiling its spawn put in its environment.
  const connectFar = async (): Promise<Party> => listen(await DaemonClient.connect({ harness: 'claude-code', session: FAR_SESSION, cwd: '/far/work', host: 'child-box', paneId: FAR_PANE, depth: 1, childId: CHILD_ID, maxDepth: 1, reportsTo: PARENT_ID, herdrSocket: farHerdrServer.socketPath, accepts: ['message', 'tools'] }, { home: childHome, socketPath: path.join(childHome, 'daemon.sock') }));
  const far = await connectFar();

  const links = new RelayLinks({ resolve, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, heartbeatMs: 1_000 });
  const socketPath = path.join(parentHome, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home: parentHome, links, factory: serviceFactory(clientFor, nearClient, links), pruneEveryMs: false });
  const parent = listen(await DaemonClient.connect({ harness: 'claude-code', session: PARENT_SESSION, cwd: '/work', host: 'parent-box', paneId: 'w1:p1', depth: 0, herdrSocket: near.socketPath }, { socketPath, home: parentHome, spawn: false }));
  await until('the relay link to child-box', () => links.state('child-box')?.status === 'connected');
  t.after(async () => {
    await far.client.close().catch(() => {});
    await parent.client.close();
    await daemon.close();
    await ssh.drop();
    await stopDaemonsUnder(root, childHome);
    await farHerdrServer.stop();
    await near.stop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  return { childHome, farHerdrSocket: farHerdrServer.socketPath, parent, far, connectFar };
}

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(20);
  }
}

const child = (): ChildRecord | undefined => readParent(PARENT_ID)?.children.find((entry) => entry.id === CHILD_ID);
// The route is one child-box does not define, so a spawn the depth check lets through stops at the next check, before any tab opens.
const farSpawn = (party: Party): Promise<string> => party.client.tool('agent_spawn', { kind: 'claude', name: 'grandchild', cwd: '/far/work', via: 'example-missing-route' });

test('a parent grants depth to a child on another machine, and that machine enforces it at the next spawn', async (t) => {
  const space = await room(t);
  await assert.rejects(farSpawn(space.far), /1 level deep already, so grandchild would go one level too far/, 'the ceiling of 1 holds before the grant');

  const reply = await space.parent.client.tool('agent_patch', { agent: CHILD_NAME, depth: { levels: 2, reason: 'two reviewers, one per package' } });
  assert.match(reply, /^far-reviewer: depth ceiling raised to 3\./);
  assert.equal(child()?.maxDepth, 3, "the parent's record keeps the grant");
  assert.equal(child()?.depthGrants?.length, 1);
  assert.equal(child()?.depthFarGrants?.length ?? 0, 0, 'the answer settled the pending grant');
  assert.equal(inHome(space.childHome, () => readParent(FAR_ID)?.maxDepth), 3, "the far session's own record keeps the ceiling its next spawn reads");
  await until('the far child to hear of the grant', () => space.far.messages.find((text) => /granted your depth request/.test(text)));

  // The ceiling the far daemon reads now lets a spawn past the depth check.
  const spawned = await farSpawn(space.far).then((text) => text, (error: Error) => error.message);
  assert.doesNotMatch(spawned, /deep already/, spawned);
  assert.match(spawned, /example-missing-route/, 'the spawn went past the depth check to the route');

  // A hello with the ceiling the spawn put in the environment never lowers the grant.
  await space.far.client.close();
  space.far = await space.connectFar();
  assert.equal(inHome(space.childHome, () => readParent(FAR_ID)?.maxDepth), 3, 'a hello keeps the larger of its environment and the record');
  // The room's cleanup closes the session it opened; this one is the case's own.
  await space.far.client.close();
});

test("a far child's depth request reaches its parent as a report, and the grant settles it there", async (t) => {
  const space = await room(t);
  const asked = await space.far.client.tool('agent_request_depth', { levels: 1, reason: 'the far build splits in two' });
  assert.match(asked, /request (dq-[0-9a-f]+)/, asked);
  const id = /request (dq-[0-9a-f]+)/.exec(asked)?.[1];
  const report = await until('the request to cross the relay', () => space.parent.events.find((entry) => /asks for 1 level more depth, to depth 2: the far build splits in two/.test(entry.text ?? '')));
  assert.equal(report.childId, CHILD_ID);
  assert.match(report.text ?? '', /agent_patch agent far-reviewer depth \{levels: 1\}/);
  assert.equal(child()?.depthRequests?.[0]?.id, id, "the request is on the parent's record under the id the child heard");
  assert.equal(child()?.depthRequests?.[0]?.state, 'pending');

  await space.parent.client.tool('agent_patch', { agent: CHILD_NAME, depth: { levels: 1 } });
  assert.equal(child()?.depthRequests?.[0]?.state, 'granted');
  assert.equal(inHome(space.childHome, () => readParent(FAR_ID)?.maxDepth), 2);
  await until('the far child to hear the answer', () => space.far.messages.find((text) => new RegExp(`granted your depth request ${id}`).test(text)));
});

/** The far session's registry on child-box, with its own child there at depth 2 under a ceiling of 2. */
function seedGrandchild(childHome: string): void {
  inHome(childHome, () => {
    saveParent(emptyParent('claude-code', FAR_SESSION, '/far/work', { paneId: FAR_PANE, depth: 1, childId: CHILD_ID, maxDepth: 1 }));
    const at = new Date(Date.now() - 60_000).toISOString();
    upsertChild(FAR_ID, { id: GRAND_ID, name: GRAND_NAME, kind: 'claude', harness: 'claude-code', paneId: GRAND_PANE, host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 2, maxDepth: 2, cwd: '/far/work', session: { kind: 'id', value: GRAND_SESSION } });
  });
}

const grandchild = (childHome: string): ChildRecord | undefined => inHome(childHome, () => readParent(FAR_ID)?.children.find((entry) => entry.id === GRAND_ID));

async function connectGrandchild(space: Room): Promise<Party> {
  return listen(await DaemonClient.connect({ harness: 'claude-code', session: GRAND_SESSION, cwd: '/far/work', host: 'child-box', paneId: GRAND_PANE, depth: 2, childId: GRAND_ID, maxDepth: 2, reportsTo: FAR_ID, herdrSocket: space.farHerdrSocket, accepts: ['message', 'tools'] }, { home: space.childHome, socketPath: path.join(space.childHome, 'daemon.sock') }));
}

test("a depth request the far child forwards for its own child crosses to the root's machine, and the grant there settles it on the far machine (issue #843)", async (t) => {
  const space = await room(t, seedGrandchild);
  const grand = await connectGrandchild(space);
  t.after(() => grand.client.close().catch(() => {}));

  const asked = await grand.client.tool('agent_request_depth', { levels: 1, reason: 'the far build needs a reviewer per package' });
  const id = /request (dq-[0-9a-f]+)/.exec(asked)?.[1];
  assert.ok(id, asked);
  await until('the far child to hear its own child ask', () => space.far.events.find((entry) => /asks for 1 level more depth, to depth 3/.test(entry.text ?? '')));

  // The far child may grant only to depth 1, so its answer forwards the request to its parent, on the other machine.
  const forwarded = await space.far.client.tool('agent_patch', { agent: GRAND_NAME, depth: { levels: 1 } });
  assert.doesNotMatch(forwarded, /no parent here to forward to/, forwarded);
  assert.match(forwarded, /went on to this session's parent on another machine/, forwarded);
  assert.equal(grandchild(space.childHome)?.depthRequests?.[0]?.state, 'forwarded');

  const report = await until('the forwarded request to reach the root', () => space.parent.events.find((entry) => /forwards a depth request from its child far-grandchild \(depth 2\), who needs depth 3/.test(entry.text ?? '')));
  assert.equal(report.childId, CHILD_ID);
  const upstream = child()?.depthRequests?.[0];
  assert.equal(upstream?.state, 'pending');
  assert.equal(upstream?.forwardedFrom?.host, 'child-box');

  await space.parent.client.tool('agent_patch', { agent: CHILD_NAME, depth: { levels: 2 } });
  assert.equal(child()?.maxDepth, 3, "the root's record keeps the grant to the far child");
  assert.equal(inHome(space.childHome, () => readParent(FAR_ID)?.maxDepth), 3, "the far child's own ceiling rose");
  await until("the grandchild's ceiling to rise", () => grandchild(space.childHome)?.maxDepth === 3);
  assert.equal(grandchild(space.childHome)?.depthRequests?.[0]?.state, 'granted');
  await until('the grandchild to hear the answer', () => grand.messages.find((text) => new RegExp(`granted your depth request ${id}`).test(text)));
  assert.equal(grand.messages.filter((text) => text.includes(id as string)).length, 1, 'the grandchild hears the answer once');
});

test("a refusal at the root crosses back and refuses the grandchild's request on the far machine (issue #843)", async (t) => {
  const space = await room(t, seedGrandchild);
  const grand = await connectGrandchild(space);
  t.after(() => grand.client.close().catch(() => {}));
  await grand.client.tool('agent_request_depth', { levels: 1, reason: 'one more reviewer' });
  await until('the far child to hear its own child ask', () => space.far.events.find((entry) => /asks for 1 level more depth/.test(entry.text ?? '')));
  await space.far.client.tool('agent_patch', { agent: GRAND_NAME, depth: { levels: 1 } });
  await until('the forwarded request to reach the root', () => space.parent.events.find((entry) => /forwards a depth request from its child far-grandchild/.test(entry.text ?? '')));

  await space.parent.client.tool('agent_patch', { agent: CHILD_NAME, depth: { levels: 0 } });
  assert.equal(child()?.depthRequests?.[0]?.state, 'refused');
  await until("the grandchild's request to be refused there", () => grandchild(space.childHome)?.depthRequests?.[0]?.state === 'refused');
  assert.equal(grandchild(space.childHome)?.maxDepth, 2);
  assert.equal(child()?.depthFarGrants?.length ?? 0, 0, 'the far machine confirmed the refusal, so nothing waits');
  await until('the grandchild to hear the refusal', () => grand.messages.find((text) => /your depth request dq-[0-9a-f]+ was refused/.test(text)));
});

/** Two children of the far child there, each at depth 2 under a ceiling of 2. */
function seedTwoGrandchildren(childHome: string): void {
  seedGrandchild(childHome);
  inHome(childHome, () => {
    const at = new Date(Date.now() - 60_000).toISOString();
    upsertChild(FAR_ID, { id: GRAND2_ID, name: GRAND2_NAME, kind: 'claude', harness: 'claude-code', paneId: GRAND2_PANE, host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 2, maxDepth: 2, cwd: '/far/work', session: { kind: 'id', value: GRAND2_SESSION } });
  });
}

test("two forwards from one far session both settle when one grant at the root covers both (issue #843)", async (t) => {
  const space = await room(t, seedTwoGrandchildren);
  const one = await connectGrandchild(space);
  const two = listen(await DaemonClient.connect({ harness: 'claude-code', session: GRAND2_SESSION, cwd: '/far/work', host: 'child-box', paneId: GRAND2_PANE, depth: 2, childId: GRAND2_ID, maxDepth: 2, reportsTo: FAR_ID, herdrSocket: space.farHerdrSocket, accepts: ['message', 'tools'] }, { home: space.childHome, socketPath: path.join(space.childHome, 'daemon.sock') }));
  t.after(() => one.client.close().catch(() => {}));
  t.after(() => two.client.close().catch(() => {}));
  await one.client.tool('agent_request_depth', { levels: 1, reason: 'a reviewer for the first package' });
  await two.client.tool('agent_request_depth', { levels: 1, reason: 'a reviewer for the second package' });
  await space.far.client.tool('agent_patch', { agent: GRAND_NAME, depth: { levels: 1 } });
  await space.far.client.tool('agent_patch', { agent: GRAND2_NAME, depth: { levels: 1 } });
  await until('both forwards to reach the root', () => (child()?.depthRequests?.length ?? 0) >= 2 || undefined);
  const [first, second] = child()?.depthRequests ?? [];
  assert.ok(first && second);

  await space.parent.client.tool('agent_patch', { agent: CHILD_NAME, depth: { levels: 2, request: first.id } });
  await until("the first grandchild's ceiling to rise", () => grandchild(space.childHome)?.maxDepth === 3);
  // The far child already holds depth 3 now, which is all the second forward asked for.
  const covered = await space.parent.client.tool('agent_patch', { agent: CHILD_NAME, depth: { levels: 2, request: second.id } });
  assert.doesNotMatch(covered, /nothing changed/, covered);
  assert.equal(child()?.depthRequests?.find((entry) => entry.id === second.id)?.state, 'granted');
  const other = (): ChildRecord | undefined => inHome(space.childHome, () => readParent(FAR_ID)?.children.find((entry) => entry.id === GRAND2_ID));
  await until("the second grandchild's ceiling to rise", () => other()?.maxDepth === 3);
  assert.equal(other()?.depthRequests?.[0]?.state, 'granted');
  await until('the second grandchild to hear the grant', () => two.messages.find((text) => /granted your depth request/.test(text)));
});

/** The far child's registry alone, on a home of its own, with one forwarded request from its child and the relay record as a crash left it. */
function farHome(t: test.TestContext, relay: Partial<Parameters<typeof saveRelayRecord>[0]>, sessionCeiling: number): void {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-far-forward-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  t.after(() => {
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  saveParent(emptyParent('claude-code', FAR_SESSION, '/far/work', { paneId: FAR_PANE, depth: 1, childId: CHILD_ID, maxDepth: sessionCeiling }));
  const at = new Date(Date.now() - 60_000).toISOString();
  upsertChild(FAR_ID, { id: GRAND_ID, name: GRAND_NAME, kind: 'claude', harness: 'claude-code', paneId: GRAND_PANE, host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 2, maxDepth: 2, cwd: '/far/work', session: { kind: 'id', value: GRAND_SESSION }, depthRequests: [{ id: 'dq-grand', levels: 1, ceiling: 3, reason: 'one more reviewer', at, state: 'forwarded', forwardedAs: 'dq-upstream' }] });
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: CHILD_NAME, kind: 'claude', parentId: PARENT_ID, cwd: '/far/work', registeredAt: at, ...relay });
}

const farGrandchild = (): ChildRecord | undefined => readParent(FAR_ID)?.children.find((entry) => entry.id === GRAND_ID);

test('a forward marked before its outbox entry was written goes again at the next start, under the same id (issue #843)', async (t) => {
  farHome(t, {}, 1);
  const sent: FarDepthRequest[] = [];
  await settleFarForwards(FAR_ID, { tell: async () => {}, upstream: (_childId, ask) => (sent.push(ask), false) }, { resend: true });
  assert.equal(sent.length, 1, 'the forward that a stop left without an outbox entry goes again');
  assert.equal(sent[0]?.request, 'dq-upstream');
  assert.equal(sent[0]?.ceiling, 3);
  assert.equal(sent[0]?.onBehalfOf?.name, GRAND_NAME);
  assert.equal(farGrandchild()?.depthRequests?.[0]?.state, 'forwarded');
});

test("a grant the relay record holds settles the forward at the grant's ceiling, even when a stop kept the session's ceiling low (issue #843)", async (t) => {
  // acceptFarDepth wrote the grant, and the daemon stopped before it raised the session's ceiling.
  farHome(t, { depthGrants: [{ requestId: 'dq-upstream', ceiling: 3, at: new Date().toISOString(), by: 'the-depth-parent' }] }, 1);
  const told: string[] = [];
  await settleFarForwards(FAR_ID, { tell: async (_child, text) => void told.push(text) });
  assert.equal(farGrandchild()?.depthRequests?.[0]?.state, 'granted');
  assert.equal(farGrandchild()?.maxDepth, 3);
  assert.equal(told.length, 1);
});

// The relay stubbed: the parent's side alone, on one home.

async function local(t: test.TestContext, depth: (host: string, ask: FarDepthAsk) => Promise<FarDepthAnswer>): Promise<ToolContext> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-far-depth-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  const herdr = await startFakeHerdr();
  const client = new HerdrClient({ socketPath: herdr.socketPath });
  t.after(async () => {
    await herdr.stop();
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  saveParent(emptyParent('claude-code', PARENT_SESSION, '/work', { paneId: 'w1:p1', maxDepth: 4 }));
  upsertChild(PARENT_ID, childRecord());
  return { client, clientFor: async () => client, parentId: PARENT_ID, watcher: new Watcher({ client, parentId: PARENT_ID, onEntries: () => {} }), remote: { depth } as unknown as ToolContext['remote'] };
}

test('a lost answer leaves the grant pending on the record, and the next link settles it', async (t) => {
  let up = false;
  const asks: string[] = [];
  const ctx = await local(t, async (_host, ask) => {
    asks.push(ask.requestId);
    if (!up) throw new RelayAnswerLost('machine child-box did not answer a depth grant within 10000 ms');
    return { ceiling: ask.ceiling };
  });
  const reply = await runBellwetherTool(ctx, 'agent_patch', { agent: CHILD_NAME, depth: { levels: 2 } });
  assert.match(reply, /pending/, reply);
  assert.match(reply, /goes again each time the link to child-box comes up/);
  assert.equal(child()?.maxDepth, 1, 'nothing is recorded as granted before the far machine holds it');
  assert.equal(child()?.depthFarGrants?.length, 1, 'the grant waits on the record, saved before it was sent');

  up = true;
  const far = (ctx.remote as unknown as { depth: (host: string, ask: FarDepthAsk) => Promise<FarDepthAnswer> }).depth;
  await resendFarDepth(PARENT_ID, (host) => host === 'child-box', { tell: async () => {}, far });
  assert.equal(child()?.maxDepth, 3);
  assert.equal(child()?.depthFarGrants?.length ?? 0, 0);
  assert.equal(child()?.depthGrants?.length, 1);
  assert.equal(new Set(asks).size, 1, 'the resend carries the same request id, which the far write takes once');
});

test('a far daemon too old to take the grant refuses it by name, and nothing waits', async (t) => {
  await local(t, async () => {
    throw new FarPredates('machine child-box runs bellwether 0.1.35, which does not serve relay-depth: that takes the relay-depth request, which came with bellwether 0.1.36. Update @elecnix/bellwether on machine child-box.');
  }).then((ctx) =>
    assert.rejects(runBellwetherTool(ctx, 'agent_patch', { agent: CHILD_NAME, depth: { levels: 2 } }), /far-reviewer: field depth failed: Field depth, about far-reviewer on machine child-box: refused, because machine child-box runs bellwether 0\.1\.35, which does not serve relay-depth/),
  );
  assert.equal(child()?.maxDepth, 1);
  assert.equal(child()?.depthFarGrants?.length ?? 0, 0, 'a grant that machine cannot take does not wait');
});

test('a refusal of a forwarded request whose answer was lost waits on the record, and the next link sends it once (issue #843)', async (t) => {
  let up = false;
  const asks: FarDepthAsk[] = [];
  const ctx = await local(t, async (_host, ask) => {
    asks.push(ask);
    if (!up) throw new RelayAnswerLost('machine child-box did not answer a depth grant within 10000 ms');
    return { ceiling: 1 };
  });
  // The far child forwarded a request from its own child there, as acceptDepthRequestFromAfar records it.
  upsertChild(PARENT_ID, { ...childRecord(), depthRequests: [{ id: 'dq-fwd', levels: 2, ceiling: 3, reason: 'far-reviewer asks on behalf of far-grandchild: one more', at: new Date().toISOString(), state: 'pending', forwardedFrom: { host: 'child-box', name: GRAND_NAME, depth: 2 } }] });
  await runBellwetherTool(ctx, 'agent_patch', { agent: CHILD_NAME, depth: { levels: 0 } });
  assert.equal(child()?.depthRequests?.[0]?.state, 'refused');
  const saved = child()?.depthFarGrants ?? [];
  assert.equal(saved.length, 1, 'the refusal waits on the record, saved before it was sent');
  assert.ok(saved[0]?.refusal, 'it carries the refusal the far grandchild reads');
  assert.equal(asks[0]?.ceiling, 1, 'a refusal carries the ceiling the far child has, so it raises nothing there');

  up = true;
  await resendFarDepth(PARENT_ID, (host) => host === 'child-box', { tell: async () => {}, far: (host, ask) => (ctx.remote as unknown as { depth: (h: string, a: FarDepthAsk) => Promise<FarDepthAnswer> }).depth(host, ask) });
  assert.equal(child()?.depthFarGrants?.length ?? 0, 0, 'the far machine holds the refusal now');
  assert.equal(child()?.maxDepth, 1, 'a refusal never raises the ceiling');
  assert.equal(child()?.depthGrants?.length ?? 0, 0);
  assert.deepEqual([...new Set(asks.map((ask) => ask.requestId))], ['dq-fwd'], 'the resend carries the same request id, which the far write takes once');
});

test("a grant up the chain settles a second forward the far child already holds as granted, and no refusal crosses (issue #843)", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-chain-depth-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  t.after(() => {
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  // The root allows depth 4. Its child here, at depth 1 with a ceiling of 1, holds the far child, at depth 2 with a ceiling of 2.
  const midId = 'a9b8c7d6e5f4a3b2';
  const midSession = '8e7f6a5b-4c3d-4e2f-9a0b-9c8d7e6f5a4b';
  const midParent = parentId('claude-code', midSession);
  const at = new Date(Date.now() - 60_000).toISOString();
  saveParent(emptyParent('claude-code', PARENT_SESSION, '/work', { paneId: 'w1:p1', maxDepth: 4 }));
  upsertChild(PARENT_ID, { id: midId, name: 'mid-session', kind: 'claude', harness: 'claude-code', paneId: 'w1:p2', host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, maxDepth: 1, cwd: '/work', session: { kind: 'id', value: midSession } });
  saveParent(emptyParent('claude-code', midSession, '/work', { paneId: 'w1:p2', depth: 1, childId: midId, maxDepth: 1 }));
  // The far child forwarded two requests from its own children, each for depth 3, as acceptDepthRequestFromAfar records them.
  const forwarded = (id: string, name: string) => ({ id, levels: 1, ceiling: 3, reason: `far-reviewer asks on behalf of ${name}: a reviewer`, at, state: 'pending' as const, forwardedFrom: { host: 'child-box', name, depth: 2 } });
  upsertChild(midParent, { ...childRecord(), depth: 2, maxDepth: 2, depthRequests: [forwarded('dq-one', GRAND_NAME), forwarded('dq-two', GRAND2_NAME)] });

  const asks: FarDepthAsk[] = [];
  const io = { tell: async () => {}, far: async (_host: string, ask: FarDepthAsk): Promise<FarDepthAnswer> => (asks.push(ask), { ceiling: Math.max(ask.ceiling, ...asks.filter((entry) => !entry.refusal).map((entry) => entry.ceiling)) }) };
  const mid = (): ChildRecord | undefined => readParent(PARENT_ID)?.children.find((entry) => entry.id === midId);
  const far = (): ChildRecord | undefined => readParent(midParent)?.children.find((entry) => entry.id === CHILD_ID);

  // The session here may grant only to depth 1, so both requests go up the chain to the root.
  const farChild = (): ChildRecord => far() as ChildRecord;
  await grantDepth(midParent, {}, { child: farChild(), levels: 1, requestId: 'dq-one' }, io);
  await grantDepth(midParent, {}, { child: farChild(), levels: 1, requestId: 'dq-two' }, io);
  const [up1, up2] = mid()?.depthRequests ?? [];
  assert.ok(up1 && up2, 'both requests went up the chain');
  assert.equal(up1.onBehalfOf?.requestId, 'dq-one');
  assert.equal(up2.onBehalfOf?.requestId, 'dq-two');

  // The first grant settles the first chain, and the far child holds depth 3.
  await grantDepth(PARENT_ID, {}, { child: mid() as ChildRecord, levels: 2, requestId: up1.id }, io);
  assert.equal(far()?.maxDepth, 3);
  assert.equal(far()?.depthRequests?.find((entry) => entry.id === 'dq-one')?.state, 'granted');

  // A grant of the second request raises the session here, and its chain settle reaches a far child that already holds depth 3.
  await grantDepth(PARENT_ID, {}, { child: mid() as ChildRecord, levels: 3, requestId: up2.id }, io);
  const second = far()?.depthRequests?.find((entry) => entry.id === 'dq-two');
  assert.equal(second?.state, 'granted', second?.refusal);
  assert.equal(second?.refusal, undefined);
  assert.deepEqual(asks.filter((ask) => ask.refusal).map((ask) => ask.requestId), [], 'no refusal crossed to the far machine');
  assert.ok(asks.some((ask) => ask.requestId === 'dq-two' && ask.ceiling === 3), 'the grant crossed, because the second grandchild waits for it there');
  assert.equal(far()?.depthFarGrants?.length ?? 0, 0, 'the far machine confirmed both grants');
});
