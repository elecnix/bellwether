// Tier 2: a parent's agent_stop of a child on another machine asks that
// machine's daemon for the departure check before anything closes (issue #717).
// A workflow stays on its owner's machine, so the far daemon alone knows the
// workflows the child owns there. It refuses a stop that names no disposition,
// naming each workflow; with `workflows: "stop"` it stops them and holds the
// owner, so no workflow starts before the tab closes. A far daemon too old to
// take the request is skipped, as the stop was before. Two machines are two
// Bellwether homes in one temporary root, joined by the fake ssh.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST, pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { FarPredates } from '../../src/core/pane-claims.ts';
import { RELAY_SCHEMA, saveRelayRecord } from '../../src/core/relay-records.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { emptyParent, parentId, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { store } from '../../src/core/store/index.ts';
import { startWorkflow } from '../../src/core/workflows.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { installFakeSsh } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';

const PARENT_SESSION = 'the-departure-parent';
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

function farHerdr(sessions: string[] = [FAR_SESSION]): (request: RecordedRequest) => { result: unknown } | undefined {
  // The pane's session changes when a case says so, as when another session took the pane.
  const agents = [{ workspace_id: 'w1', agent: 'claude', agent_status: 'idle', completion_seq: 0, state_change_seq: 0, pane_id: FAR_PANE, tab_id: 'w1:t5', terminal_id: 'term-5', name: CHILD_NAME, get agent_session() { return { value: sessions[0] }; } }];
  return (request) => {
    if (request.method === 'agent.get') return { result: { type: 'agent_info', agent: agents[0] } };
    if (request.method === 'agent.list') return { result: { type: 'agent_list', agents } };
    if (request.method === 'session.snapshot') return { result: { type: 'session_snapshot', snapshot: { panes: [], agents } } };
    if (request.method === 'pane.list') return { result: { type: 'pane_list', panes: agents.map((each) => ({ pane_id: each.pane_id, workspace_id: each.workspace_id, tab_id: each.tab_id, terminal_id: each.terminal_id, agent_status: 'idle' })) } };
    return undefined;
  };
}

function serviceFactory(clientFor: (host: string) => Promise<HerdrClient>, near: HerdrClient, links: RelayLinks, over: Partial<NonNullable<ToolContext['remote']>> = {}): ServiceFactory {
  return (_parent, id, deps): ParentService => {
    let handler: ((entries: OutboxEntry[]) => void) | undefined;
    const watcher = new Watcher({ client: near, clientFor, parentId: id, onEntries: (entries) => handler?.(entries), tickMs: 50, limits: { idleMs: 150, blockedMs: 150, stuckMs: 600_000, inactiveMs: 600_000 }, relayState: (host) => links.state(host) });
    watcher.start();
    const ctx: ToolContext = { client: near, clientFor, parentId: id, watcher, remote: { ...remoteOps(resolve, {}, links), ...over }, relayState: (host) => links.state(host), syncLinks: () => links.sync(), ...(deps.inbox ? { inbox: deps.inbox } : {}) };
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
  farHerdrRequests: RecordedRequest[];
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

async function room(t: test.TestContext, over: Partial<NonNullable<ToolContext['remote']>> = {}, sessions: string[] = [FAR_SESSION]): Promise<Room> {
  // The preload points os.tmpdir() inside its own short root, which also keeps a socket path under macOS's 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-departure-'));
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome: path.dirname(childHome) } });
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');

  const farHerdrServer = await startFakeHerdr({ respond: farHerdr(sessions) });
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
  const daemon = await startDaemon({ socketPath, home: parentHome, links, factory: serviceFactory(clientFor, nearClient, links, over), pruneEveryMs: false });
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
  return { childHome, farHerdrRequests: farHerdrServer.requests, farHerdrSocket: farHerdrServer.socketPath, parent, far, connectFar };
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

/** A workflow the far child owns on its own machine, as workflow_start there wrote it. */
function farWorkflow(space: Room): string {
  return inHome(space.childHome, () => startWorkflow(store(), { ownerId: FAR_ID, script: 'return 1;', cwd: '/far/work', budget: { maxSteps: 2, maxConcurrent: 1 }, host: 'child-box', ownerDepth: 1, name: 'far-nightly' }).id);
}
const farState = (space: Room, id: string): string | undefined => inHome(space.childHome, () => store().workflow(id)?.workflowState);
const closes = (space: Room): number => space.farHerdrRequests.filter((request) => request.method === 'tab.close' || request.method === 'pane.close').length;

test('agent_stop of a far child that owns a running workflow is refused by the far daemon, naming it, and nothing closes', async (t) => {
  const space = await room(t);
  const id = farWorkflow(space);
  await assert.rejects(space.parent.client.tool('agent_stop', { child: CHILD_NAME, force: true }), new RegExp(`far-reviewer owns a workflow that is still running: far-nightly \\(${id}\\).*workflows: "stop".*Nothing was written`));
  assert.equal(farState(space, id), 'running', 'the workflow still runs');
  assert.equal(closes(space), 0, 'no tab was closed');
  assert.equal(child()?.exitedAt, undefined, "the parent's record is unchanged");
});

test('agent_stop with workflows: "stop" stops the far workflow, holds its owner, and then closes the tab', async (t) => {
  const space = await room(t);
  const id = farWorkflow(space);
  const text = await space.parent.client.tool('agent_stop', { child: CHILD_NAME, force: true, workflows: 'stop' });
  assert.equal(farState(space, id), 'ended', 'the far daemon stopped the workflow');
  assert.match(text, new RegExp(`Its workflow stopped, with every step it started: far-nightly \\(${id}\\)`));
  assert.equal(closes(space), 1, 'the tab closed after the check');
  // The stop cleared the far mark, so the session can start a workflow again: the mark covers the check's window, not the tab's end.
  assert.doesNotMatch(await space.far.client.tool('workflow_start', { script: 'return 2;' }), /retiring or stopping/);
});

test('a local refusal after the check leaves the far workflows running, and clears the mark', async (t) => {
  const space = await room(t, {}, ['another-session-entirely']);
  // A record for the far session here holds a child, so the stop must name what becomes of that child, and refuses without it.
  const mirrored = saveParent(emptyParent('claude-code', FAR_SESSION, '/far/work', { depth: 1, childId: CHILD_ID }));
  upsertChild(mirrored.id, { ...childRecord(), id: `grandchild-${process.pid}`, name: 'grandchild', host: 'child-box' });
  const id = farWorkflow(space);
  await assert.rejects(space.parent.client.tool('agent_stop', { child: CHILD_NAME, force: true, workflows: 'stop' }), /holds 1 child .*Nothing was written/);
  assert.equal(farState(space, id), 'running', 'the workflow still runs');
  assert.equal(closes(space), 0, 'no tab was closed');
  // The mark the check set is cleared, so the far session can start a workflow.
  assert.doesNotMatch(await space.far.client.tool('workflow_start', { script: 'return 3;' }), /retiring or stopping/);
});

test('a far child that owns no workflow is stopped as before, and its owner is held for the stop', async (t) => {
  const space = await room(t);
  const text = await space.parent.client.tool('agent_stop', { child: CHILD_NAME, force: true });
  assert.doesNotMatch(text, /workflow/);
  assert.equal(closes(space), 1);
});

test('a far daemon too old to take the departure check is skipped, and the stop goes on as it did', async (t) => {
  const space = await room(t, { departure: async () => { throw new FarPredates('machine child-box runs bellwether 0.1.35, which does not serve relay-departure: that takes the relay-departure request, which came with bellwether 0.1.36.'); } });
  farWorkflow(space);
  const text = await space.parent.client.tool('agent_stop', { child: CHILD_NAME, force: true });
  assert.match(text, /Closed far-reviewer/);
  assert.equal(closes(space), 1);
});
