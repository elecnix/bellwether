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
import { resendFarDepth, type FarDepthAnswer, type FarDepthAsk } from '../../src/core/depth.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST, pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { FarPredates } from '../../src/core/pane-claims.ts';
import { RelayAnswerLost } from '../../src/core/relay-answer.ts';
import { RELAY_SCHEMA, saveRelayRecord } from '../../src/core/relay-records.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { emptyParent, parentId, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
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
  const agents = [{ workspace_id: 'w1', agent: 'claude', agent_status: 'idle', completion_seq: 0, state_change_seq: 0, pane_id: FAR_PANE, tab_id: 'w1:t5', terminal_id: 'term-5', name: CHILD_NAME, agent_session: { value: FAR_SESSION } }];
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

async function room(t: test.TestContext): Promise<Room> {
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
