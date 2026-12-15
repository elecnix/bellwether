// Tier 2: a session links with a session on another machine as peers (issue
// #686). Two machines are two Bellwether homes in one temporary root, joined
// by the fake ssh, as in free-remote.test.ts. The caller's daemon runs in this
// process, and the target's machine runs its own daemon, which the target's
// session starts there. The link is written on both machines, the relay link
// stays open for the pair alone, and peer_send crosses it both ways. A far
// session the caller does not hold gets a request first, and its answer
// waits in its machine's relay outbox until the caller's daemon collects it
// (issue #836).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST, pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { readPeerBook } from '../../src/core/peers.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { emptyParent, listParents, parentId, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import type { ParentHello } from '../../src/daemon/protocol.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { installFakeSsh } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';

const CALLER_SESSION = 'the-caller';
const CALLER_ID = parentId('claude-code', CALLER_SESSION);
// A session on child-box that nobody holds as a child.
const FAR_PANE = 'w1:p5';
const FAR_SESSION = '7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d';
const FAR_ID = parentId('claude-code', FAR_SESSION);
// A live agent there whose session never loaded a Bellwether adapter.
const BARE_PANE = 'w1:p6';
// On child-box, a session that is a child of another session there and a parent of its own child.
const HOLDER = { pane: 'w1:p7', session: 'sess-far-holder-07' };
const MIDDLE = { pane: 'w1:p1', session: 'sess-far-middle-01', childId: 'f1dd1ef1dd1ef1dd' };
const GRANDCHILD = { id: 'ca11ab1eca11ab1e', pane: 'w1:p2', session: 'sess-far-grand-02' };
// On child-box, a session the caller adopts, so it is the caller's own child on another machine.
const KID = { pane: 'w1:p8', session: 'sess-far-kid-0008' };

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
  const base = { workspace_id: 'w1', agent: 'claude', agent_status: 'idle', completion_seq: 0, state_change_seq: 0 };
  const agents = [
    { ...base, pane_id: FAR_PANE, tab_id: 'w1:t5', terminal_id: 'term-5', name: 'far-mate', agent_session: { value: FAR_SESSION } },
    { ...base, pane_id: BARE_PANE, tab_id: 'w1:t6', terminal_id: 'term-6', name: 'bare', agent_session: { value: 'sess-bare-0006' } },
    { ...base, pane_id: HOLDER.pane, tab_id: 'w1:t7', terminal_id: 'term-7', name: 'harbour', agent_session: { value: HOLDER.session } },
    { ...base, pane_id: MIDDLE.pane, tab_id: 'w1:t1', terminal_id: 'term-1', name: 'bosun', agent_session: { value: MIDDLE.session } },
    { ...base, pane_id: GRANDCHILD.pane, tab_id: 'w1:t2', terminal_id: 'term-2', name: 'cabin-boy', agent_session: { value: GRANDCHILD.session } },
    { ...base, pane_id: KID.pane, tab_id: 'w1:t8', terminal_id: 'term-8', name: 'deckhand', agent_session: { value: KID.session } },
  ];
  return (request) => {
    if (request.method === 'agent.get') return { result: { type: 'agent_info', agent: agents.find((each) => each.pane_id === request.params['target']) ?? agents[0] } };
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
}

interface Room {
  childHome: string;
  farHerdrSocket: string;
  links: RelayLinks;
  caller: Party;
  far: Party;
}

function listen(client: DaemonClient): Party {
  const events: OutboxEntry[] = [];
  client.onEvents((entries) => {
    events.push(...entries);
    client.receipts(entries.filter((entry) => !entry.read).map((entry) => entry.receipt));
  });
  client.onMessage((message) => client.messageAck(message.id, 'queued', { via: 'claude-channel' }));
  return { client, events };
}

async function room(t: test.TestContext): Promise<Room> {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-peer-'));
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

  // The target's session on child-box loaded Bellwether at its start, so its adapter said hello there, which starts that machine's daemon.
  const far = listen(await DaemonClient.connect({ harness: 'claude-code', session: FAR_SESSION, cwd: '/far/work', host: 'child-box', paneId: FAR_PANE, depth: 0, herdrSocket: farHerdrServer.socketPath, accepts: ['message', 'tools'] }, { home: childHome, socketPath: path.join(childHome, 'daemon.sock') }));

  saveParent(emptyParent('claude-code', CALLER_SESSION, '/work', { paneId: 'w1:p1' }));
  const links = new RelayLinks({ resolve, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, heartbeatMs: 1_000 });
  const socketPath = path.join(parentHome, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home: parentHome, links, factory: serviceFactory(clientFor, nearClient, links), pruneEveryMs: false });
  const hello: ParentHello = { harness: 'claude-code', session: CALLER_SESSION, cwd: '/work', host: 'parent-box', paneId: 'w1:p1', depth: 0, herdrSocket: near.socketPath };
  const caller = listen(await DaemonClient.connect(hello, { socketPath, home: parentHome, spawn: false }));
  t.after(async () => {
    await far.client.close();
    await caller.client.close();
    await daemon.close();
    await ssh.drop();
    await stopDaemonsUnder(root, childHome);
    await farHerdrServer.stop();
    await near.stop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  return { childHome, farHerdrSocket: farHerdrServer.socketPath, links, caller, far };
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

const peerEvents = (party: Party): OutboxEntry[] => party.events.filter((entry) => entry.event === 'peer-message');

test('a session asks a session on another machine, which accepts there, the link stays open for the pair, and peer_send crosses it both ways', async (t) => {
  const space = await room(t);
  const registriesBefore = JSON.stringify(listParents().map((record) => [record.id, record.children, record.childId]));

  const asked = await space.caller.client.tool('agent_peer', { target: FAR_PANE, machine: 'child-box', reason: 'to share the far build log' });
  assert.match(asked, /Asked far-mate to link with you as a peer on machine child-box/);
  assert.equal(readPeerBook(CALLER_ID)?.asks?.[0]?.host, 'child-box');
  assert.equal(inHome(space.childHome, () => readPeerBook(FAR_ID)?.asks?.[0]?.registryId), CALLER_ID);
  assert.equal(inHome(space.childHome, () => readPeerBook(FAR_ID)?.peers.length ?? 0), 0, 'the far side keeps no link before it accepts');
  const request = await until('the far session to hear the request', () => peerEvents(space.far)[0]);
  assert.match(request.text ?? '', /to share the far build log/);
  assert.match(request.text ?? '', new RegExp(`agent_peer target=${CALLER_ID}`));
  // The request keeps the relay link open, because the answer waits on that machine.
  await until('the relay link to stay connected for the request', () => space.links.state('child-box')?.status === 'connected');

  // The far session accepts: it cannot dial this machine, so its answer waits in its relay outbox for this daemon.
  const accepted = await space.far.client.tool('agent_peer', { target: CALLER_ID });
  assert.match(accepted, /Accepted .* link request/);
  await until('the acceptance to cross the relay', () => readPeerBook(CALLER_ID)?.peers.find((entry) => entry.address === FAR_ID));
  const told = await until('the caller to hear of the acceptance', () => peerEvents(space.caller)[0]);
  assert.match(told.text ?? '', /^Answer m-\S+ from far-mate/);
  assert.match(told.text ?? '', new RegExp(`far-mate accepted your link request at .*peer_send to ${FAR_ID}`));
  assert.equal(readPeerBook(CALLER_ID)?.asks?.length ?? 0, 0, 'the answer settles the request here');

  const mine = readPeerBook(CALLER_ID)?.peers.find((entry) => entry.address === FAR_ID);
  const theirs = inHome(space.childHome, () => readPeerBook(FAR_ID)?.peers.find((entry) => entry.address === CALLER_ID));
  assert.equal(mine?.relation, 'peer');
  assert.equal(mine?.host, 'child-box');
  assert.equal(theirs?.relation, 'peer');
  assert.equal(theirs?.host, undefined, 'the far side never dials this machine, so its entry names no host');
  assert.equal(theirs?.registryId, CALLER_ID);
  assert.equal(mine?.token, theirs?.token);
  assert.equal(JSON.stringify(listParents().map((record) => [record.id, record.children, record.childId])), registriesBefore, 'no registry here changed');
  assert.equal(inHome(space.childHome, () => readParent(FAR_ID)?.children.length ?? 0), 0, 'the target holds no child it did not hold');
  assert.equal(inHome(space.childHome, () => readParent(FAR_ID)?.childId), undefined, 'the target gained no parent');

  // The link outlives the call: the pair alone keeps it open.
  await until('the relay link to stay connected', () => space.links.state('child-box')?.status === 'connected');
  space.links.sync();
  assert.equal(space.links.state('child-box')?.status, 'connected');

  const there = await space.caller.client.tool('peer_send', { to: FAR_ID, text: 'Is the far build green?' });
  assert.match(there, /on machine child-box/);
  await until('the far session to get the message', () => peerEvents(space.far).find((entry) => /Is the far build green\?/.test(entry.text ?? '')));

  const back = await space.far.client.tool('peer_send', { to: CALLER_ID, text: 'Green since noon.' });
  assert.match(back, /Sent to/);
  await until('the caller to get the answer across the relay', () => peerEvents(space.caller).find((entry) => /Green since noon\./.test(entry.text ?? '')));

  // A second link finds the pair and writes nothing new.
  const again = await space.caller.client.tool('agent_peer', { target: FAR_PANE, machine: 'child-box' });
  assert.match(again, /already/);
  assert.equal(readPeerBook(CALLER_ID)?.peers.find((entry) => entry.address === FAR_ID)?.token, mine?.token);
  await delay(300);
  assert.equal(peerEvents(space.far).filter((entry) => /asks to link with you|linked with you/.test(entry.text ?? '')).length, 1, 'the far session heard the request once, and nothing after it');
});

test('a far session declines there, the caller hears once, and a new request inside the window is refused without crossing', async (t) => {
  const space = await room(t);
  await space.caller.client.tool('agent_peer', { target: FAR_PANE, machine: 'child-box' });
  await until('the far session to hear the request', () => peerEvents(space.far)[0]);
  const declined = await space.far.client.tool('agent_peer', { target: CALLER_ID, decline: true });
  assert.match(declined, /Declined .* link request/);
  await until('the decline to cross the relay', () => readPeerBook(CALLER_ID)?.asks?.[0]?.state === 'declined');
  const told = await until('the caller to hear the decline', () => peerEvents(space.caller)[0]);
  assert.match(told.text ?? '', /far-mate declined your link request/);
  assert.equal(readPeerBook(CALLER_ID)?.peers.length ?? 0, 0, 'nothing was linked here');
  assert.equal(inHome(space.childHome, () => readPeerBook(FAR_ID)?.peers.length ?? 0), 0, 'nothing was linked there');
  await assert.rejects(space.caller.client.tool('agent_peer', { target: FAR_PANE, machine: 'child-box' }), /declined your link request .*was not told/);
  await delay(300);
  assert.equal(peerEvents(space.far).length, 1, 'the far session heard the first request alone');
});

test('a far agent whose session never loaded Bellwether is refused there, and neither machine writes a book', async (t) => {
  const space = await room(t);
  await assert.rejects(space.caller.client.tool('agent_peer', { target: BARE_PANE, machine: 'child-box' }), /no Bellwether session/);
  assert.equal(readPeerBook(CALLER_ID), undefined);
  assert.equal(inHome(space.childHome, () => readPeerBook(FAR_ID)), undefined);
});

function farChild(id: string, name: string, pane: string, session: string): ChildRecord {
  const at = new Date(Date.now() - 60_000).toISOString();
  return { id, name, kind: 'claude', harness: 'claude-code', paneId: pane, host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: session } };
}

/** Every registry record on one machine, by the fields a link must leave alone: who is whose child, and who was freed. */
function registries(home?: string): string {
  const read = (): string =>
    JSON.stringify(
      listParents()
        .map((record) => ({ id: record.id, childId: record.childId, children: record.children.map((child) => ({ id: child.id, name: child.name, paneId: child.paneId, host: child.host, origin: child.origin })), freed: record.freed }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
  return home ? inHome(home, read) : read();
}

async function farSession(t: test.TestContext, space: Room, session: string, paneId: string, childId?: string): Promise<Party> {
  const party = listen(await DaemonClient.connect({ harness: 'claude-code', session, cwd: '/far/work', host: 'child-box', paneId, depth: childId ? 1 : 0, ...(childId ? { childId } : {}), herdrSocket: space.farHerdrSocket, accepts: ['message', 'tools'] }, { home: space.childHome, socketPath: path.join(space.childHome, 'daemon.sock') }));
  t.after(() => party.client.close());
  return party;
}

test('a far session that is a child there and a parent of its own child stays both after the link, and no registry on either machine changes', async (t) => {
  const space = await room(t);
  // On child-box, harbour holds bosun as its child, and bosun holds cabin-boy.
  const holderId = parentId('claude-code', HOLDER.session);
  const middleId = parentId('claude-code', MIDDLE.session);
  inHome(space.childHome, () => {
    saveParent(emptyParent('claude-code', HOLDER.session, '/far/work', { paneId: HOLDER.pane }));
    upsertChild(holderId, farChild(MIDDLE.childId, 'bosun', MIDDLE.pane, MIDDLE.session));
    saveParent(emptyParent('claude-code', MIDDLE.session, '/far/work', { paneId: MIDDLE.pane, childId: MIDDLE.childId, depth: 1 }));
    upsertChild(middleId, farChild(GRANDCHILD.id, 'cabin-boy', GRANDCHILD.pane, GRANDCHILD.session));
  });
  const middle = await farSession(t, space, MIDDLE.session, MIDDLE.pane, MIDDLE.childId);
  const here = registries();
  const there = registries(space.childHome);
  assert.match(there, new RegExp(`"id":"${holderId}".*"id":"${MIDDLE.childId}"`), 'harbour holds bosun before the link');
  assert.match(there, new RegExp(`"id":"${middleId}","childId":"${MIDDLE.childId}","children":\\[\\{"id":"${GRANDCHILD.id}"`), 'bosun holds cabin-boy before the link');

  assert.match(await space.caller.client.tool('agent_peer', { target: MIDDLE.pane, machine: 'child-box' }), /Asked bosun to link/);
  await until('bosun to hear the request', () => peerEvents(middle)[0]);
  assert.match(await middle.client.tool('agent_peer', { target: CALLER_ID }), /Accepted/);
  await until('the acceptance to cross the relay', () => readPeerBook(CALLER_ID)?.peers.find((entry) => entry.address === MIDDLE.childId), 20_000);
  assert.equal(registries(), here, "no registry on the caller's machine changed");
  assert.equal(registries(space.childHome), there, 'no registry on child-box changed: harbour still holds bosun, and bosun still holds cabin-boy');
  assert.equal(inHome(space.childHome, () => readPeerBook(MIDDLE.childId)?.peers.find((entry) => entry.address === CALLER_ID)?.relation), 'peer');

  await space.caller.client.tool('peer_send', { to: MIDDLE.childId, text: 'Ping from the parent box.' });
  await until('bosun to get the message', () => peerEvents(middle).find((entry) => /Ping from the parent box\./.test(entry.text ?? '')));
  await middle.client.tool('peer_send', { to: CALLER_ID, text: 'Pong from child-box.' });
  await until('the caller to get the answer', () => peerEvents(space.caller).find((entry) => /Pong from child-box\./.test(entry.text ?? '')));
  assert.equal(registries(space.childHome), there, 'the messages changed no registry on child-box either');
});

test("a session links with its own child on another machine, which stays its child, and the child's reports still arrive as a child's", async (t) => {
  const space = await room(t);
  const kid = await farSession(t, space, KID.session, KID.pane);
  const adopted = await space.caller.client.tool('agent_adopt', { target: KID.pane, machine: 'child-box' });
  assert.match(adopted, /parent_report/, adopted);
  await until('the far child to gain parent_report', () => kid.client.tools().some((tool) => tool.name === 'parent_report'));
  const child = readParent(CALLER_ID)?.children[0];
  assert.ok(child, 'the adoption wrote the child here');
  await until('the relay to hold child-box open for the child', () => (space.links.state('child-box')?.children ?? []).includes(child.id));
  const here = registries();
  const there = registries(space.childHome);

  const reply = await space.caller.client.tool('agent_peer', { target: child.name });
  const address = /address (\S+) on machine child-box/.exec(reply)?.[1];
  assert.ok(address, reply);
  await until('the child to hear of the link', () => peerEvents(kid)[0]);
  assert.equal(registries(), here, "the child is still this session's child, under the same id");
  assert.equal(registries(space.childHome), there, 'no registry on child-box changed');
  assert.ok((space.links.state('child-box')?.children ?? []).includes(child.id), 'the relay still carries the child');

  // A report is still a child's report, and a peer message is a peer's.
  await kid.client.tool('parent_report', { status: 'progress', text: 'Halfway through the rebase.' });
  const report = await until('the report to cross the relay', () => space.caller.events.find((entry) => /Halfway through the rebase\./.test(entry.text ?? '')));
  assert.notEqual(report.event, 'peer-message', 'a report from a child stays a report');
  assert.equal(report.childId, child.id);
  await kid.client.tool('peer_send', { to: CALLER_ID, text: 'Aside, as a peer.' });
  await until('the peer message to arrive', () => peerEvents(space.caller).find((entry) => /Aside, as a peer\./.test(entry.text ?? '')));
  await space.caller.client.tool('peer_send', { to: address, text: 'Noted, peer.' });
  await until('the child to get the peer message', () => peerEvents(kid).find((entry) => /Noted, peer\./.test(entry.text ?? '')));
  assert.equal(registries(), here, 'the messages changed no registry here');
});

test('a far child named by its pane and machine links at once, without a request (issue #836)', async (t) => {
  const space = await room(t);
  const kid = await farSession(t, space, KID.session, KID.pane);
  await space.caller.client.tool('agent_adopt', { target: KID.pane, machine: 'child-box' });
  await until('the far child to gain parent_report', () => kid.client.tools().some((tool) => tool.name === 'parent_report'));
  const reply = await space.caller.client.tool('agent_peer', { target: KID.pane, machine: 'child-box' });
  assert.match(reply, /^Linked with .* on machine child-box/);
  assert.equal(readPeerBook(CALLER_ID)?.asks?.length ?? 0, 0, 'no request was written');
  const told = await until('the child to hear of the link', () => peerEvents(kid)[0]);
  assert.match(told.text ?? '', /linked with you as a peer/);
});
