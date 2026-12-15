// Tier 2: a parent frees a child on another machine (issue #262). Two
// machines are two Bellwether homes in one temporary root, joined by the fake
// ssh, as in remote-message.test.ts. The parent's daemon runs in this process,
// and the child's machine runs its own daemon, which `bellwether relay-bridge`
// starts there. The child's session is a bare daemon client on that machine.
// The cases show the relay link outliving the ownership: the freeing is
// recorded on the child's machine, and the link then carries the pair's
// messages, each with its token, in both directions, and nothing else.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST, pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { spoolPath } from '../../src/core/paths.ts';
import { adoptionClaim } from '../../src/core/adopt.ts';
import { readPeerBook } from '../../src/core/peers.ts';
import { emptyParent, listParents, mutateParent, parentId, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, listRelayRecords, readRelayRecord, saveRelayRecord } from '../../src/core/relay-records.ts';
import { RELAY_RECORD_IDLE_MS, pruneRelayRecords } from '../../src/core/relay-prune.ts';
import { authorityLines } from '../../src/core/authority.ts';
import { claimantOf, decideClaim } from '../../src/core/pane-claims.ts';
import { claudeProjectDir, sessionFrom } from '../../src/core/transcript.ts';
import { remoteOps } from '../../src/core/remote.ts';
import type { ChildRecord, OutboxEntry, ParentRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient, daemonSessions } from '../../src/daemon/client.ts';
import type { InboxMessage, ParentHello } from '../../src/daemon/protocol.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type Daemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr, type FakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';

const PARENT_ID = 'claude-code-the-parent';
const CHILD_ID = 'f00dfacecafe0262';
const NAME = 'first-mate';
const PANE = 'w1:p5';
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

/**
 * The far herdr, reporting the child's session under the spelling `session`
 * names (issue #358), and any other pane the case puts on that machine.
 */
function farHerdr(session: string = SESSION, extra: readonly { paneId: string; name: string; session?: string }[] = []): (request: RecordedRequest) => { result: unknown } | undefined {
  const pane = { workspace_id: 'w1', agent: 'claude', agent_status: 'idle', completion_seq: 0, state_change_seq: 0 };
  const info = { ...pane, pane_id: PANE, tab_id: 'w1:t5', terminal_id: `term-${PANE}`, name: NAME, agent_session: { value: session }, completion_seq: 1, state_change_seq: 1 };
  const agents = [info, ...extra.map((each) => ({ ...pane, pane_id: each.paneId, tab_id: `w1:t-${each.paneId}`, terminal_id: `term-${each.paneId}`, name: each.name, ...(each.session ? { agent_session: { value: each.session } } : {}) }))];
  return (request) => {
    if (request.method === 'agent.get') {
      const wanted = typeof request.params['pane_id'] === 'string' ? request.params['pane_id'] : undefined;
      return { result: { type: 'agent_info', agent: agents.find((each) => each.pane_id === wanted) ?? info } };
    }
    if (request.method === 'agent.list') return { result: { type: 'agent_list', agents } };
    if (request.method === 'session.snapshot') return { result: { type: 'session_snapshot', snapshot: { panes: [], agents } } };
    if (request.method === 'pane.list') return { result: { type: 'pane_list', panes: agents.map((each) => ({ pane_id: each.pane_id, workspace_id: each.workspace_id, tab_id: each.tab_id, terminal_id: each.terminal_id, agent_status: 'idle' })) } };
    return undefined;
  };
}

/** The parent's service: the real tools, the relay links for the far machine, and a watcher whose events reach the session. */
function serviceFactory(clientFor: (host: string) => Promise<HerdrClient>, near: HerdrClient, links: RelayLinks): ServiceFactory {
  return (_parent, id, deps): ParentService => {
    let handler: ((entries: OutboxEntry[]) => void) | undefined;
    const watcher = new Watcher({ client: near, clientFor, parentId: id, onEntries: (entries) => handler?.(entries), tickMs: 50, limits: { idleMs: 150, blockedMs: 150, stuckMs: 600_000, inactiveMs: 600_000 }, relayState: (host) => links.state(host) });
    watcher.start();
    const ctx: ToolContext = { client: near, clientFor, parentId: id, watcher, knownHosts: async () => [LOCAL_HOST, 'child-box'], remote: remoteOps(resolve, {}, links), relayState: (host) => links.state(host), freed: (owner, childId) => { if (owner === id) watcher.forget(childId); }, ...(deps.inbox ? { inbox: deps.inbox } : {}) };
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

interface Room {
  root: string;
  childHome: string;
  /** Where the child runs on its own machine, and its HOME there, where Claude Code keeps transcripts. */
  cwd: string;
  userHome: string;
  far: FakeHerdr;
  links: RelayLinks;
  parent: DaemonClient;
  events: OutboxEntry[];
  /** Whether the parent's adapter acknowledges what the daemon pushes, so an event can be left unread. */
  ack: { on: boolean };
  /** The parent session's hello, so a case can connect again and read what still waits for it. */
  parentHello: ParentHello;
  socketPath: string;
  parentHome: string;
  /** The spelling herdr reports the child's session under, which the parent's child record keeps. */
  session: string;
  /** The spelling the parent's records use for the machine the child runs on. */
  host: string;
  /** Stop the daemon and start another on the same home and socket, as an upgrade's hand-over does. */
  restart: () => Promise<void>;
  /** The stand-in for ssh, so a case can cut the link to the child's machine. */
  ssh: FakeSsh;
}

/** The peer address an adoption of the parent's own pane gives its adapter, which is not its registry address. */
const ADOPTED_AS = '0ddba11ad0ddba11';
const ADOPTER = 'claude-code-elsewhere';

/**
 * Another machine's parent adopted the parent's own pane, as one had in the
 * live run where peer_send refused. The adapter says hello with that pane and
 * no child id, so the daemon names it by the adoption's child id, and its peer
 * book stays under its registry address (issue #337).
 */
function adoptParentPane(space: Room): void {
  inHome(space.parentHome, () => saveRelayRecord({ schema: RELAY_SCHEMA, childId: ADOPTED_AS, name: 'watcher', kind: 'claude', parentId: ADOPTER, cwd: '/work', registeredAt: new Date().toISOString(), adopted: true, paneId: 'w1:p1', session: 'the-parent' }));
}

/**
 * The options a case adds to the room: what the parent's record calls the
 * child's machine, the profiles herdr saves it under, and another child the
 * parent holds on that same machine under the other spelling (issue #396).
 */
interface RoomOptions {
  /** The spelling the parent's records use for the machine. Defaults to `child-box`. */
  host?: string;
  /** The machines herdr knows, by id and label. Defaults to one named `child-box` both ways. */
  profiles?: MachineProfile[];
  /** A second child on the same machine, whose record names it by the other spelling. */
  beside?: { id: string; host: string; paneId: string; session: string };
}

async function room(t: test.TestContext, adopted = false, spelling: 'id' | 'path' = 'id', panes: readonly { paneId: string; name: string; session?: string }[] = [], options: RoomOptions = {}): Promise<Room> {
  const profilesHere = options.profiles ?? [{ id: 'child-box', label: 'child-box', target: 'child-box', session: 'default', enabled: true }];
  const resolveHere = async (selector: string): Promise<MachineProfile> => pickMachine(profilesHere, selector);
  const host = options.host ?? 'child-box';
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-free-'));
  // The removal runs after every hook this case registers, so a client it closes last cannot reopen a daemon (issue #468).
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const userHome = path.dirname(childHome);
  const cwd = path.join(userHome, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  // herdr reports a pi child's session as its transcript path, and any other child's as its id.
  const session = spelling === 'id' ? SESSION : path.join(userHome, '.claude', 'projects', claudeProjectDir(cwd), `2026-11-26T23-18-45-072Z_${SESSION}.jsonl`);
  const ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome } });
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');

  const far = await startFakeHerdr({ respond: farHerdr(session, panes) });
  const near = await startFakeHerdr();
  const farClient = new HerdrClient({
    label: 'machine:child-box',
    dial: (onReady) => {
      const socket = net.createConnection(far.socketPath);
      socket.on('connect', onReady);
      return socket;
    },
  });
  const nearClient = new HerdrClient({ socketPath: near.socketPath });
  const clientFor = async (host: string): Promise<HerdrClient> => (host === LOCAL_HOST ? nearClient : (await resolveHere(host), farClient));

  const at = new Date(Date.now() - 60_000).toISOString();
  const record: ChildRecord = { id: CHILD_ID, name: NAME, kind: 'claude', harness: 'claude-code', paneId: PANE, tabId: 'w1:t5', host, origin: adopted ? 'adopt' : 'spawn', cwd, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: sessionFrom({ value: session }), lastReport: { status: 'progress', text: 'Read the brief.', at: new Date().toISOString(), seq: 1 } };
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, record);
  if (options.beside) upsertChild(PARENT_ID, { id: options.beside.id, name: `child-${options.beside.id}`, kind: 'claude', harness: 'claude-code', paneId: options.beside.paneId, tabId: `w1:t-${options.beside.paneId}`, host: options.beside.host, origin: 'spawn', cwd, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: sessionFrom({ value: options.beside.session }) });
  inHome(childHome, () => {
    saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: NAME, kind: 'claude', parentId: PARENT_ID, cwd, registeredAt: at, ...(adopted ? { adopted: true, paneId: PANE, session: SESSION } : { brief: path.join(childHome, 'prompts', `${CHILD_ID}.md`) }) });
    if (options.beside) saveRelayRecord({ schema: RELAY_SCHEMA, childId: options.beside.id, name: `child-${options.beside.id}`, kind: 'claude', parentId: PARENT_ID, cwd, registeredAt: at, brief: path.join(childHome, 'prompts', `${options.beside.id}.md`) });
  });

  const links = new RelayLinks({ resolve: resolveHere, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, heartbeatMs: 1_000 });
  const socketPath = path.join(parentHome, 'daemon.sock');
  const parentHello: ParentHello = { harness: 'claude-code', session: 'the-parent', cwd: '/work', host: 'parent-box', paneId: 'w1:p1', depth: 0, herdrSocket: near.socketPath };
  let daemon: Daemon = await startDaemon({ socketPath, home: parentHome, links, factory: serviceFactory(clientFor, nearClient, links), pruneEveryMs: false });
  const restart = async (): Promise<void> => {
    await daemon.close();
    daemon = await startDaemon({ socketPath, home: parentHome, links, factory: serviceFactory(clientFor, nearClient, links), pruneEveryMs: false });
    // Let the client see the old connection close, so its reconnect is not mistaken for an answer to a later call.
    await until('the parent client to reconnect after the restart', async () => (await daemonSessions(socketPath)).sessions.some((entry) => entry.parentId === PARENT_ID));
  };
  const parent = await DaemonClient.connect(parentHello, { socketPath, home: parentHome, spawn: false });
  const events: OutboxEntry[] = [];
  const ack = { on: true };
  parent.onEvents((entries) => {
    events.push(...entries);
    if (ack.on) parent.receipts(entries.filter((entry) => !entry.read).map((entry) => entry.receipt));
  });
  t.after(async () => {
    await parent.close();
    await daemon.close();
    await ssh.drop();
    await stopDaemonsUnder(root, childHome);
    await far.stop();
    await near.stop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  return { root, childHome, cwd, userHome, far, links, parent, events, ack, parentHello, socketPath, parentHome, session, restart, host, ssh };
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

/** The child's session on its own machine: a bare client of that machine's daemon, which the relay started. */
/**
 * The child's session on its own machine: a bare client of that machine's daemon, which the relay started.
 * `namesItself` is false for the shape issue #347 found live: an adapter that connected without the child id
 * its start gave it, so only the freeing can say what address the session has.
 */
async function farSession(t: test.TestContext, space: Room, adopted = false, namesItself = true): Promise<{ client: DaemonClient; messages: InboxMessage[] }> {
  space.links.sync();
  await until('the relay to the child-machine', () => space.links.state(space.host)?.status === 'connected');
  const socketPath = path.join(space.childHome, 'daemon.sock');
  const client = await DaemonClient.connect({ harness: 'claude-code', session: SESSION, cwd: '/work', host: 'child-box', paneId: PANE, depth: 1, herdrSocket: space.far.socketPath, ...(adopted || !namesItself ? {} : { childId: CHILD_ID, reportsTo: PARENT_ID }), accepts: ['message', 'tools'] }, { socketPath, home: space.childHome, spawn: false });
  const messages: InboxMessage[] = [];
  client.onMessage((message) => {
    messages.push(message);
    client.messageAck(message.id, 'queued', { via: 'claude-channel' });
  });
  t.after(() => client.close());
  await until('the far session', async () => (await daemonSessions(socketPath)).sessions.some((entry) => (adopted || !namesItself ? entry.paneId === PANE : entry.childId === CHILD_ID)));
  return { client, messages };
}

/** A pane on the far machine that the freed session holds as a child of its own (issue #394). */
const MIRROR_PANE = 'w1:p6';
/** A child the freed session really supervises there, whose turns prove its watcher still runs after the freeing. */
const FAR_BYSTANDER = { id: 'b175a4d0b175a4d0', name: 'lookout', pane: 'w1:p7' };
/** The address the parent session goes by in its own freeing, which is not the registry id the request also carries. */
const FAR_ADOPTED_AS = 'a0d0b7e0a0d0b7e0';

/** One turn of a pane on the far machine: herdr reports it working, then idle when the turn ends. */
async function farTurn(space: Room, pane: string, seq: number): Promise<void> {
  space.far.send({ event: 'pane_agent_status_changed', data: { pane_id: pane, agent_status: 'working', state_change_seq: seq } });
  await delay(120);
  space.far.send({ event: 'pane_agent_status_changed', data: { pane_id: pane, agent_status: 'idle', state_change_seq: seq + 1, completion_seq: seq } });
}

test('a freeing takes the party\'s record out of the freed session\'s own registry on its machine, matched by the registry id that crosses with it (issue #394)', async (t) => {
  const space = await room(t, false, 'id', [
    { paneId: MIRROR_PANE, name: 'the-parent' },
    { paneId: FAR_BYSTANDER.pane, name: FAR_BYSTANDER.name },
  ]);
  // The freed session's own registry there holds the session that frees it as a child of its own, under the registry id, beside one it really supervises.
  const ownId = parentId('claude-code', SESSION);
  const at = new Date(Date.now() - 120_000).toISOString();
  inHome(space.childHome, () => {
    saveParent(emptyParent('claude-code', SESSION, '/work', { paneId: PANE, host: 'child-box' }));
    const base = { kind: 'claude' as const, harness: 'claude-code', host: LOCAL_HOST, startedAt: at, lastStatus: 'idle' as const, statusChangedAt: at, lastBusyAt: at };
    upsertChild(ownId, { ...base, id: PARENT_ID, name: 'the-parent', paneId: MIRROR_PANE, origin: 'adopt', depth: 0 });
    upsertChild(ownId, { ...base, id: FAR_BYSTANDER.id, name: FAR_BYSTANDER.name, paneId: FAR_BYSTANDER.pane, origin: 'spawn', depth: 1 });
  });
  // The parent session goes by an adoption's child id here, so `by` alone does not name the registry id the mirror keeps.
  mutateParent(PARENT_ID, (kept) => {
    kept.childId = FAR_ADOPTED_AS;
  });
  const child = await farSession(t, space);
  const notices: OutboxEntry[] = [];
  child.client.onEvents((entries) => notices.push(...entries));
  assert.deepEqual(inHome(space.childHome, () => readParent(ownId)?.children.map((entry) => entry.id).sort()), [FAR_BYSTANDER.id, PARENT_ID].sort(), 'the freed session holds the party as a child before the freeing');

  // While the mirror stands, the party's turns arrive on that machine as a child's.
  await farTurn(space, MIRROR_PANE, 1);
  await until('a turn of the party on the far machine', () => notices.find((entry) => entry.childId === PARENT_ID));

  assert.match(await space.parent.tool('agent_free', { child: NAME, reason: 'it runs the far build now' }), /first-mate is free/);
  assert.deepEqual(inHome(space.childHome, () => readParent(ownId)?.children.map((entry) => entry.id)), [FAR_BYSTANDER.id], 'the party\'s record went with the freeing, and the child it still holds stayed');

  // Then no turn of the party reaches the freed session as a child's. The bystander's does, which proves the watcher there ran.
  notices.length = 0;
  await farTurn(space, FAR_BYSTANDER.pane, 1);
  await until('a turn of the child the freed session still holds', () => notices.find((entry) => entry.childId === FAR_BYSTANDER.id));
  await farTurn(space, MIRROR_PANE, 2);
  await delay(400);
  assert.deepEqual(notices.filter((entry) => entry.childId === PARENT_ID), [], 'not one turn of the party reached the freed session as a child\'s');
});

test('a freeing takes the freed session\'s adoption claim on the party\'s pane out of the freeing machine\'s relay records (issue #397)', async (t) => {
  const space = await room(t);
  // The freed session, on the far machine, adopted the parent's own pane on this one, so its own registry there holds the parent as a child,
  // and this machine keeps the claim that adoption left: its registry id there as parentId, and the adoption's child id.
  const ownId = parentId('claude-code', SESSION);
  const at = new Date(Date.now() - 120_000).toISOString();
  inHome(space.childHome, () => {
    saveParent(emptyParent('claude-code', SESSION, '/work', { paneId: PANE, host: 'child-box' }));
    upsertChild(ownId, { id: FAR_ADOPTED_AS, name: 'the-parent', kind: 'claude', harness: 'claude-code', host: 'parent-box', paneId: 'w1:p1', origin: 'adopt', depth: 0, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at });
  });
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: FAR_ADOPTED_AS, name: 'the-parent', kind: 'claude', parentId: ownId, cwd: '/work', registeredAt: at, adopted: true, paneId: 'w1:p1', session: 'the-parent' });
  mutateParent(PARENT_ID, (kept) => {
    kept.childId = FAR_ADOPTED_AS;
  });
  await farSession(t, space);
  const before = claimantOf('w1:p1');
  assert.equal(before?.where === 'away' ? before.record.parentId : undefined, ownId, 'before the freeing, the freed session holds the parent\'s pane through its claim here');

  assert.match(await space.parent.tool('agent_free', { child: NAME, reason: 'it runs the far build now' }), /first-mate is free/);
  assert.deepEqual(inHome(space.childHome, () => readParent(ownId)?.children.map((entry) => entry.id)), [], 'the mirror went on the freed session\'s machine');
  assert.equal(readRelayRecord(FAR_ADOPTED_AS), undefined, 'the claim the freed session left on the parent\'s pane went with the freeing');
  assert.equal(claimantOf('w1:p1'), undefined, 'nobody holds the parent\'s pane on this machine now');
  assert.deepEqual(decideClaim({ parentId: 'claude-code-another', paneId: 'w1:p1', session: 'the-parent' }, claimantOf('w1:p1')), { kind: 'take' }, 'another parent may adopt the pane');
  assert.deepEqual(authorityLines(listParents(), listRelayRecords()).filter((line) => line.includes('w1:p1') || line.includes(FAR_ADOPTED_AS)), [], 'doctor says nothing of the claim');
});

test('freeing a child on another machine writes its record there, and the relay link then carries only the pair\'s messages', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);

  const reply = await space.parent.tool('agent_free', { child: NAME, reason: 'it runs the far build now' });
  assert.match(reply, new RegExp(`first-mate is free.*address ${CHILD_ID}`, 's'));
  assert.ok(!readParent(PARENT_ID)?.children.some((entry) => entry.id === CHILD_ID), 'the child left the parent\'s registry');
  const own = inHome(space.childHome, () => readPeerBook(CHILD_ID));
  assert.equal(own?.freed?.by, PARENT_ID, 'the freed child\'s record is on its own machine');
  assert.equal(own?.freed?.briefs?.[0]?.file, path.join(space.childHome, 'prompts', `${CHILD_ID}.md`), 'its brief there goes with it');
  assert.equal(own?.peers[0]?.host, undefined, 'the child\'s machine keeps no address to dial the parent\'s');
  assert.equal(inHome(space.childHome, () => readRelayRecord(CHILD_ID))?.freed?.by, PARENT_ID);
  const held = readPeerBook(PARENT_ID)?.peers.find((entry) => entry.address === CHILD_ID);
  assert.equal(held?.host, 'child-box');
  assert.equal(held?.token, own?.peers[0]?.token, 'one token for the pair, on two machines');
  const notice = await until('the freeing notice on the far machine', () => child.messages.find((message) => /freed/.test(message.text)));
  assert.match(notice.text, new RegExp(`peer_send to ${PARENT_ID}`));
  assert.deepEqual(space.far.requests.filter((request) => request.method === 'agent.prompt'), [], 'nothing was typed into the far pane');

  // The link outlives the ownership: no child remains there, and it stays connected for the pair.
  space.links.sync();
  await delay(300);
  assert.equal(space.links.state('child-box')?.status, 'connected');
  // From here on, only the pair's messages cross: no turn of the freed child starts the parent's.
  space.events.length = 0;

  // Former parent to freed child, across the relay, with the token.
  assert.match(await space.parent.tool('peer_send', { to: CHILD_ID, text: 'Is the far build green?' }), /first-mate's session took it/);
  await until('the peer message on the far machine', () => child.messages.find((message) => message.text === 'Is the far build green?'));

  // Freed child to former parent: through its machine's relay outbox, which the parent's daemon collects.
  assert.match(await child.client.tool('peer_send', { to: PARENT_ID, text: 'Green, on the far box.' }), /Sent to/);
  const event = await until('the peer event on the parent', () => space.events.find((entry) => entry.event === 'peer-message'));
  assert.equal(event.childId, CHILD_ID);
  assert.match(event.text, /Green, on the far box\./);

  // Nothing else crosses: a report from the freed child is refused on its own machine.
  await assert.rejects(child.client.tool('parent_report', { status: 'done', text: 'done' }), /freed/);
  await until('the far session\'s tool list without parent_report', () => !child.client.tools().some((tool) => tool.name === 'parent_report'));
  assert.ok(space.events.filter((entry) => entry.childId === CHILD_ID).every((entry) => entry.event === 'peer-message'), 'no event but the peer\'s message reached the parent');
});

test('a child freed on another machine raises its own ceiling there, where its spawns are checked (issue #796)', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);
  await assert.rejects(child.client.tool('agent_patch', { depth: { levels: 3 } }), /Field depth, from this session about itself: refused/, 'a child with a parent asks its parent');
  await space.parent.tool('agent_free', { child: NAME });
  await until('the freeing on the far machine', () => inHome(space.childHome, () => readRelayRecord(CHILD_ID))?.freed);
  assert.match(await child.client.tool('agent_patch', {}), /depth: ceiling 2, at depth 1/, 'the freed child keeps the ceiling it had');

  assert.match(await child.client.tool('agent_patch', { depth: { levels: 3, reason: 'the far build needs a child' } }), /depth ceiling raised to 4/);
  const own = inHome(space.childHome, () => listParents().find((record) => record.childId === CHILD_ID));
  assert.equal(own?.maxDepth, 4, 'the ceiling a spawn there checks');
  assert.equal(own?.depthGrants?.[0]?.reason, 'the far build needs a child');
});

test('a pair freed across machines, with an adoption claim on the parent\'s pane, still exchanges a peer message', async (t) => {
  const space = await room(t);
  // The live failure had this shape: the child ran on the other machine, and the parent's own pane carried an adoption claim from a parent elsewhere.
  adoptParentPane(space);
  const child = await farSession(t, space);

  const reply = await space.parent.tool('agent_free', { child: NAME });
  assert.match(reply, new RegExp(`address ${CHILD_ID}`), 'the freeing reports the child as a peer');
  assert.equal(readPeerBook(PARENT_ID)?.peers.find((entry) => entry.address === CHILD_ID)?.host, 'child-box');

  // The adapter's child id names the adoption, not the peer book. The book is still the session's own.
  assert.match(await space.parent.tool('peer_send', { to: CHILD_ID, text: 'Still reachable?' }), /first-mate's session took it/);
  await until('the message on the far machine', () => child.messages.find((message) => message.text === 'Still reachable?'));
  assert.deepEqual(space.far.requests.filter((request) => request.method === 'agent.prompt'), [], 'nothing was typed into the far pane');
});

test('agent_send reaches a freed child on another machine as a peer, both ways, and refuses with the link down rather than typing', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);
  await space.parent.tool('agent_free', { child: NAME });
  space.links.sync();
  await until('the link to the child-machine', () => space.links.state(space.host)?.status === 'connected');

  // Former parent to freed child: the freeing's address reaches it over the relay, and the reply says what it is.
  const reply = await space.parent.tool('agent_send', { child: CHILD_ID, text: 'Still the far build?' });
  assert.match(reply, new RegExp(`first-mate is a peer, not your child: it was freed at \\S+ \\(by this session\\), and its address is ${CHILD_ID}\\. Sent as a peer message: `), reply);
  await until('the message on the far machine', () => child.messages.find((message) => message.text === 'Still the far build?'));
  assert.deepEqual(space.far.requests.filter((request) => request.method === 'agent.prompt'), [], 'nothing was typed into the far pane');

  // Freed child to former parent: its own daemon writes the peer message to the relay outbox, and the reply says what it is.
  const back = await child.client.tool('agent_send', { child: PARENT_ID, text: 'Green, on the far box.' });
  assert.match(back, new RegExp(`is a peer, not your child: it was your parent until \\S+, and its address is ${PARENT_ID}\\. Sent as a peer message: `), back);
  const event = await until('the peer event on the parent', () => space.events.find((entry) => entry.event === 'peer-message' && /Green, on the far box\./.test(entry.text)));
  assert.equal(event.childId, CHILD_ID);

  // A link that is down refuses, and a pane the sender does not own never receives the text instead.
  space.ssh.plan(Array.from({ length: 50 }, () => 'refuse' as const));
  await space.ssh.drop();
  await until('the link to go down', () => space.links.state(space.host)?.status !== 'connected');
  const refused = await space.parent.tool('agent_send', { child: CHILD_ID, text: 'Are you there?' }).then(
    () => assert.fail('a message crossed a link that was down'),
    (error: Error) => error.message,
  );
  assert.match(refused, new RegExp(`first-mate is a peer, not your child: .*${CHILD_ID}`), refused);
  assert.doesNotMatch(refused, /typed it into/);
  assert.equal(child.messages.filter((message) => message.text === 'Are you there?').length, 0, 'the message never arrived');
  assert.deepEqual(space.far.requests.filter((request) => request.method === 'agent.prompt'), [], 'and nothing was typed into the far pane');
});

test('a freed child stays reachable after the daemon restarts', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);
  await space.parent.tool('agent_free', { child: NAME });
  await until('the freeing notice', () => child.messages.find((message) => /freed/.test(message.text)));

  // The new daemon learns the adoption of the parent's own pane from the adapter's next hello.
  adoptParentPane(space);
  await space.restart();

  assert.match(await space.parent.tool('peer_send', { to: CHILD_ID, text: 'After the restart.' }), /first-mate's session took it/);
  await until('the message after the restart', () => child.messages.find((message) => message.text === 'After the restart.'));
});

test('the far machine refuses a message for a freed child that carries no token, or the wrong one', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);
  await space.parent.tool('agent_free', { child: NAME });
  await until('the freeing notice', () => child.messages.find((message) => /freed/.test(message.text)));
  const count = child.messages.length;

  const bare = await space.links.message('child-box', PARENT_ID, CHILD_ID, { id: 'm-00000001', from: 'your parent', text: 'Untokened.', at: new Date().toISOString() });
  assert.equal(bare.delivered, false);
  assert.match(bare.delivered ? '' : bare.reason, /freed .*token/);
  const forged = await space.links.message('child-box', PARENT_ID, CHILD_ID, { id: 'm-00000002', from: 'your parent', text: 'Forged.', at: new Date().toISOString() }, { peer: { from: PARENT_ID, token: 'f'.repeat(64) } });
  assert.equal(forged.delivered, false);
  assert.match(forged.delivered ? '' : forged.reason, /token .*does not match/);
  await delay(200);
  assert.equal(child.messages.length, count, 'neither message reached the session');
});

test('a child on another machine frees itself, and the freeing crosses to the machine that holds its record', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);

  // Before the freeing, the parent hears the far child work, and that event waits unread for it. This proves the path the negative case measures.
  space.ack.on = false;
  space.far.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, agent_status: 'working', state_change_seq: 2 } });
  await delay(120);
  space.far.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, agent_status: 'idle', state_change_seq: 3, completion_seq: 1 } });
  const waiting = await until('the far child\'s first idle event', () => space.events.find((entry) => entry.childId === CHILD_ID && entry.event === 'idle' && !entry.read));

  const reply = await child.client.tool('agent_free', { child: PARENT_ID, reason: 'the far build is done' });
  // The daemon that holds the record was connected, so the request crossed and was answered in the same call.
  assert.match(reply, /Not this machine's child/);
  assert.match(reply, new RegExp(`You are free: you left .*address ${CHILD_ID}`, 's'));
  assert.match(reply, new RegExp(`peer_send to ${PARENT_ID}`));

  // The machine that holds the record frees the child, and the far machine keeps the child\'s own record.
  const heard = await until('the freeing event on the parent', () => space.events.find((entry) => entry.childId === CHILD_ID && /freed itself/.test(entry.text)));
  assert.match(heard.text, new RegExp(`peer_send to ${CHILD_ID}`));
  const parent = readParent(PARENT_ID);
  assert.deepEqual(parent?.children, [], 'the child left the parent\'s registry');
  assert.equal(parent?.freed?.[0]?.id, CHILD_ID);
  assert.equal(parent?.freed?.[0]?.freedBy, CHILD_ID, 'the history names the child that asked');
  assert.equal(parent?.freed?.[0]?.reason, 'the far build is done');
  assert.equal(readPeerBook(PARENT_ID)?.peers.find((entry) => entry.address === CHILD_ID)?.askedBy, 'child');
  const own = inHome(space.childHome, () => readPeerBook(CHILD_ID));
  assert.equal(own?.freed?.askedBy, 'child');
  assert.equal(own?.freed?.by, PARENT_ID);
  assert.equal(inHome(space.childHome, () => readRelayRecord(CHILD_ID))?.freed?.by, PARENT_ID);
  assert.ok(own?.peers.find((entry) => entry.address === PARENT_ID)?.token);
  assert.equal(own?.peers.find((entry) => entry.address === PARENT_ID)?.host, undefined, 'the child\'s machine keeps no address to dial');
  await until('the far tool list without parent_report', () => !child.client.tools().some((tool) => tool.name === 'parent_report'));
  const notice = await until('the freed child\'s own notice', () => child.messages.find((message) => /freed/.test(message.text) && message.text.includes(`peer_send to ${PARENT_ID}`)));
  assert.ok(notice);

  // The event that waited unread for the parent is gone from the daemon, and only the freeing itself waits.
  const inspector = await DaemonClient.connect(space.parentHello, { socketPath: space.socketPath, home: space.parentHome, spawn: false });
  const stillWaiting = await inspector.pending();
  await inspector.close();
  assert.ok(stillWaiting.every((entry) => entry.receipt !== waiting.receipt), 'the unread event of the freed child did not survive the freeing');
  assert.ok(stillWaiting.some((entry) => /freed itself/.test(entry.text)), 'the freeing event waited for the parent');
  space.ack.on = true;

  // Nothing the child does wakes its former parent again, and its report goes nowhere.
  space.events.length = 0;
  space.far.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, agent_status: 'working', state_change_seq: 5 } });
  await delay(150);
  space.far.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, agent_status: 'idle', state_change_seq: 6, completion_seq: 2 } });
  await delay(600);
  await assert.rejects(child.client.tool('parent_report', { status: 'done', text: 'finished' }), /freed/);
  assert.ok(space.events.filter((entry) => entry.childId === CHILD_ID).every((entry) => entry.event === 'peer-message'), 'not one turn of the freed child reached its former parent');
  const spool = fs.existsSync(spoolPath(PARENT_ID)) ? fs.readFileSync(spoolPath(PARENT_ID), 'utf8') : '';
  assert.doesNotMatch(spool, /finished/, 'the report it tried reached no spool of its former parent');

  // Both ways still cross the relay, each with the pair\'s token.
  assert.match(await space.parent.tool('peer_send', { to: CHILD_ID, text: 'Any last thing?' }), /took it/);
  await until('the message on the far machine', () => child.messages.find((message) => message.text === 'Any last thing?'));
  assert.match(await child.client.tool('peer_send', { to: PARENT_ID, text: 'All done.' }), /Sent to/);
  const back = await until('the reply on the former parent', () => space.events.find((entry) => entry.event === 'peer-message' && /All done\./.test(entry.text)));
  assert.equal(back.childId, CHILD_ID);
  assert.deepEqual(space.far.requests.filter((request) => request.method === 'agent.prompt'), [], 'nothing was typed into the far pane');
});

test('an adopted session on another machine frees itself, and that machine keeps its peer address', async (t) => {
  const space = await room(t, true);
  const child = await farSession(t, space, true);
  const reply = await child.client.tool('agent_free', { child: PARENT_ID, reason: 'its own work now' });
  assert.match(reply, new RegExp(`You are free: you left .*address ${CHILD_ID}`, 's'));
  assert.match(reply, new RegExp(`peer_send to ${PARENT_ID}`));

  const parent = readParent(PARENT_ID);
  assert.deepEqual(parent?.children, [], 'the adopted session left the parent\'s registry');
  assert.equal(parent?.freed?.[0]?.freedBy, CHILD_ID, 'the history names the session that asked');
  assert.equal(readPeerBook(PARENT_ID)?.peers.find((entry) => entry.address === CHILD_ID)?.askedBy, 'child');
  const own = inHome(space.childHome, () => readPeerBook(CHILD_ID));
  assert.equal(own?.freed?.askedBy, 'child');
  assert.equal(own?.freed?.by, PARENT_ID);
  const relay = inHome(space.childHome, () => readRelayRecord(CHILD_ID));
  assert.equal(relay?.freed?.by, PARENT_ID);
  assert.equal(relay?.adopted, undefined, 'the claim on the pane ends with the freeing');
  // That machine keeps the child id on the session\'s own record, so its daemon still answers for it.
  const recordId = inHome(space.childHome, () => listParents().find((entry) => entry.session === SESSION)?.childId);
  assert.equal(recordId, CHILD_ID);
  await until('the far tool list without parent_report', () => !child.client.tools().some((tool) => tool.name === 'parent_report'));
  const notice = await until('the freed child\'s own notice', () => child.messages.find((message) => /freed/.test(message.text) && message.text.includes(`peer_send to ${PARENT_ID}`)));
  assert.ok(notice);

  // Both ways still cross the relay, each with the pair\'s token.
  assert.match(await space.parent.tool('peer_send', { to: CHILD_ID, text: 'Farewell.' }), /took it|pushed to/);
  await until('the message on the far machine', () => child.messages.find((message) => message.text === 'Farewell.'));
  assert.match(await child.client.tool('peer_send', { to: PARENT_ID, text: 'Goodbye.' }), /Sent to/);
  const back = await until('the reply on the former parent', () => space.events.find((entry) => entry.event === 'peer-message' && /Goodbye\./.test(entry.text)));
  assert.equal(back.childId, CHILD_ID);
  assert.deepEqual(space.far.requests.filter((request) => request.method === 'agent.prompt'), [], 'nothing was typed into the far pane');
});

test('a freed child\'s former parent reads no transcript over the relay that outlived the freeing', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);
  // Claude Code wrote the session's transcript on the child's machine, where only that machine can read it.
  const transcript = path.join(space.userHome, '.claude', 'projects', claudeProjectDir(space.cwd), `${SESSION}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Parser ported.' }] } })}\n`);
  const read = { host: 'child-box', harness: 'claude-code', session: { kind: 'id' as const, value: SESSION }, cwd: space.cwd };
  // The control: before the freeing, the same link answers the same read.
  assert.equal(await space.links.lastMessage(read), 'Parser ported.');

  const reply = await space.parent.tool('agent_free', { child: NAME });
  assert.match(reply, new RegExp(`first-mate is free.*address ${CHILD_ID}`, 's'));
  await until('the freeing notice', () => child.messages.find((message) => /freed/.test(message.text)));

  // After it, the request that names only the session finds the freeing on the machine that stores the record.
  await assert.rejects(space.links.lastMessage(read), new RegExp(`first-mate was freed by ${PARENT_ID} at .*a transcript read is refused.*peer_send to ${CHILD_ID}`, 's'));
  assert.ok(fs.existsSync(transcript), 'the transcript was not removed, only left unread on the wire');

  // Freeing ends supervision, not the conversation: the pair still reach each other.
  assert.match(await space.parent.tool('peer_send', { to: CHILD_ID, text: 'Still there?' }), /first-mate's session took it/);
  await until('the peer message on the far machine', () => child.messages.find((message) => message.text === 'Still there?'));
});

test('a freed child that never learnt its child id still messages the parent that freed it', async (t) => {
  // The live shape of issue #347: the child's adapter connected on its own
  // machine without the child id its start gave it, so nothing but the freeing
  // tells that machine what address the session has. A spawned child's relay
  // record holds no harness session, while the parent knows the session herdr
  // reported, and its freeing says so.
  const space = await room(t);
  const child = await farSession(t, space, false, false);

  const reply = await space.parent.tool('agent_free', { child: NAME });
  assert.match(reply, new RegExp(`first-mate is free.*address ${CHILD_ID}`, 's'));
  await until('the freeing notice on the far machine', () => child.messages.find((message) => /freed/.test(message.text)));
  assert.equal(inHome(space.childHome, () => listParents().find((entry) => entry.session === SESSION)?.peerAddress ?? listParents().find((entry) => entry.session === SESSION)?.childId), CHILD_ID, 'the session\'s own record keeps the address the freeing gave it');
  space.events.length = 0;

  // The freed child answers the party that freed it, through its machine's relay outbox.
  assert.match(await child.client.tool('peer_send', { to: PARENT_ID, text: 'Still here on the far box.' }), /Sent to/);
  const event = await until('the peer event on the former parent', () => space.events.find((entry) => entry.event === 'peer-message'));
  assert.equal(event.childId, CHILD_ID);
  assert.match(event.text, /Still here on the far box\./);
  assert.deepEqual(space.far.requests.filter((request) => request.method === 'agent.prompt'), [], 'nothing was typed into the far pane');
});

test('a former parent reaches its freed child over the relay when the child runs only on its own machine', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space, false, false);
  await space.parent.tool('agent_free', { child: NAME });
  await until('the freeing notice on the far machine', () => child.messages.find((message) => /freed/.test(message.text)));

  // The child is connected only on its own machine, so the message crosses the
  // relay to the daemon there, which finds the session by the address the
  // freeing gave it.
  assert.match(await space.parent.tool('peer_send', { to: CHILD_ID, text: 'Still reachable from here?' }), /first-mate's session took it/);
  await until('the message on the far machine', () => child.messages.find((message) => message.text === 'Still reachable from here?'));
  assert.deepEqual(space.far.requests.filter((request) => request.method === 'agent.prompt'), [], 'nothing was typed into the far pane');
});

test('a session the freeing names by path, beside a record that keeps its id, learns its address on the next hello (issue #358)', async (t) => {
  // herdr reports a pi child's session as its transcript path, so the parent's
  // child record keeps the path while the child's own record keeps the id its
  // adapter says hello with: one session under two spellings.
  const space = await room(t, false, 'path');
  const transcript = space.session;
  // The child's adapter connected without the child id its start gave it, so only the freeing can name it (issue #347).
  const child = await farSession(t, space, false, false);
  const ownRecord = (): ParentRecord | undefined => inHome(space.childHome, () => listParents().find((entry) => entry.session === SESSION));

  const reply = await space.parent.tool('agent_free', { child: NAME });
  assert.match(reply, new RegExp(`address ${CHILD_ID}`), 'the freeing reports the child as a peer');

  // The book keeps the path the freeing carried, and the record keeps the id its hello carries, so
  // the freeing could not find the record on its own. Nothing but the healing names the session.
  assert.equal(inHome(space.childHome, () => readPeerBook(CHILD_ID))?.freed?.session, transcript, 'the book names the session by path');
  assert.equal(ownRecord()?.session, SESSION, 'the record names the session by id');
  assert.equal(ownRecord()?.peerAddress, undefined, 'the freeing found no record by the path it carried');

  // The next hello is where the address comes back, found by the identity the two spellings share.
  const again = await DaemonClient.connect({ harness: 'claude-code', session: SESSION, cwd: '/work', host: 'child-box', paneId: PANE, depth: 1, herdrSocket: space.far.socketPath, accepts: ['message', 'tools'] }, { socketPath: path.join(space.childHome, 'daemon.sock'), home: space.childHome, spawn: false });
  t.after(() => again.close());
  assert.equal(ownRecord()?.peerAddress, CHILD_ID, 'the next hello restores the address the freeing gave it');
  assert.equal(ownRecord()?.childId, CHILD_ID, 'the address is the child id the freeing gave it');

  // The former parent is among the child's contacts again, so peer_send reaches it.
  space.events.length = 0;
  assert.match(await again.tool('peer_send', { to: PARENT_ID, text: 'Still here on the far box.' }), /Sent to/);
  const event = await until('the peer event on the former parent', () => space.events.find((entry) => entry.event === 'peer-message'));
  assert.equal(event.childId, CHILD_ID);
  assert.match(event.text, /Still here on the far box\./);
  assert.deepEqual(space.far.requests.filter((request) => request.method === 'agent.prompt'), [], 'nothing was typed into the far pane');
});

test('a freed child whose machine its record names by label reaches its former parent and hears it back, beside a record naming it by id (issue #396)', async (t) => {
  const box = { id: '2061967c7752928d6701aebeaa537eb3', label: 'Macbook Pro', target: 'child-box', session: 'default', enabled: true };
  const space = await room(t, false, 'id', [{ paneId: 'w1:p7', name: 'lookout', session: '4f1c2b3a-0000-4000-8000-00000000b396' }], {
    host: box.label,
    profiles: [box],
    beside: { id: 'b175a4d0b175a4d0', host: box.id, paneId: 'w1:p7', session: '4f1c2b3a-0000-4000-8000-00000000b396' },
  });
  const child = await farSession(t, space);
  // One machine, named two ways by the records here: one connection carries both, as on a live run where two spellings opened two.
  assert.equal(space.links.states().length, 1, 'one machine, one connection, however its records spell it');
  assert.equal(space.links.state(box.id)?.status, 'connected', 'the link answers for the id too');

  const reply = await space.parent.tool('agent_free', { child: NAME, reason: 'it runs the far build now' });
  assert.match(reply, new RegExp(`address ${CHILD_ID}`), 'the freeing reports the child as a peer');
  assert.equal(readPeerBook(PARENT_ID)?.peers.find((entry) => entry.address === CHILD_ID)?.host, box.label, 'the parent book keeps the label its record used');

  // Former parent to freed child.
  assert.match(await space.parent.tool('peer_send', { to: CHILD_ID, text: 'Is the far build green?' }), /first-mate's session took it/);
  await until('the peer message on the far machine', () => child.messages.find((message) => message.text === 'Is the far build green?'));

  // Freed child to former parent, whose link names the machine by the id its other record keeps.
  assert.match(await child.client.tool('peer_send', { to: PARENT_ID, text: 'Green, on the far box.' }), /Sent to/);
  const event = await until('the peer event on the former parent', () => space.events.find((entry) => entry.event === 'peer-message'));
  assert.equal(event.childId, CHILD_ID);
  assert.match(event.text, /Green, on the far box\./);
  assert.ok(!space.links.states().some((state) => state.lastError?.includes('not on machine')), 'no spelling of the machine was refused as another');
});

test('a child freed on another machine holds its pane for nobody there, so a third session adopts it with no cleanup by hand (issue #564)', async (t) => {
  const space = await room(t);
  // The child's adapter stays connected from its pane after the freeing, as on the live run: its session goes on as a peer.
  const child = await farSession(t, space);
  assert.match(await space.parent.tool('agent_free', { child: NAME }), new RegExp(`address ${CHILD_ID}`));
  await until('the freeing notice', () => child.messages.find((message) => /freed/.test(message.text)));

  // A third session on the parent's machine adopts the freed pane on the child's machine.
  saveParent(emptyParent('claude-code', 'the-third', '/work', { paneId: 'w1:p9', host: 'parent-box' }));
  const thirdHello: ParentHello = { ...space.parentHello, session: 'the-third', paneId: 'w1:p9' };
  const third = await DaemonClient.connect(thirdHello, { socketPath: space.socketPath, home: space.parentHome, spawn: false });
  t.after(() => third.close());
  const thirdId = parentId('claude-code', 'the-third');
  const reply = await third.tool('agent_adopt', { target: `child-box:${PANE}` });
  assert.match(reply, /^Adopted first-mate/, reply);
  assert.equal(readParent(thirdId)?.children.find((entry) => entry.paneId === PANE)?.host, 'child-box', 'the third session holds the pane as a child on that machine');

  // On the child's machine, the claim on the pane names the third session, and the record the freeing kept no longer holds the pane for the former parent.
  const records = inHome(space.childHome, () => listRelayRecords());
  assert.deepEqual(records.filter((record) => record.adopted && record.paneId === PANE).map((record) => record.parentId), [thirdId], 'the claim on the pane names the third session');
  assert.ok(records.filter((record) => record.parentId === PARENT_ID).every((record) => record.freed && !record.adopted), 'what names the former parent there is the freed pair\'s record, which holds no pane');
});

test('a freeing whose child machine cannot be reached refuses, names that machine, and changes nothing (issue #564)', async (t) => {
  const space = await room(t);
  await farSession(t, space);
  // The link to the child's machine goes down, and every reconnect is refused.
  space.ssh.plan(Array.from({ length: 50 }, () => 'refuse' as const));
  await space.ssh.drop();
  await until('the link to go down', () => space.links.state(space.host)?.status !== 'connected');

  const refused = await space.parent.tool('agent_free', { child: NAME }).then(
    (text) => assert.fail(`the freeing reported success with the child's machine unreachable: ${text}`),
    (error: Error) => error.message,
  );
  assert.match(refused, /machine child-box is unreachable/, refused);
  assert.match(refused, /first-mate/, refused);
  assert.ok(readParent(PARENT_ID)?.children.some((entry) => entry.id === CHILD_ID), 'the parent still holds the child');
  assert.equal(readParent(PARENT_ID)?.freed, undefined, 'the parent records no freeing');
  assert.equal(readPeerBook(PARENT_ID), undefined, 'the parent wrote no peer book');
  assert.equal(inHome(space.childHome, () => readPeerBook(CHILD_ID)), undefined, 'the child\'s machine wrote no peer book');
  const kept = inHome(space.childHome, () => readRelayRecord(CHILD_ID));
  assert.equal(kept?.parentId, PARENT_ID, 'the child\'s machine still names its parent');
  assert.equal(kept?.freed, undefined, 'and records no freeing');
});

/** The local child the case for issue #823 frees beside the far one, so the local path is checked in the same room. */
const NEAR = { id: 'beadfeedbeadfeed', name: 'deckhand', pane: 'w1:p8', session: '7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d' };

test('a former parent reaches its freed peer on another machine after that machine pruned the pair\'s relay record, and a freed peer here still takes its message (issue #823)', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);
  await space.parent.tool('agent_free', { child: NAME });
  await until('the freeing notice on the far machine', () => child.messages.find((message) => /freed/.test(message.text)));

  // The far machine's prune removes a freed pair's relay record once the pair
  // has been quiet past its bound while no link held it. The pair's peer book
  // stays, and so does the peer's session there.
  const removed = inHome(space.childHome, () => pruneRelayRecords({ connected: new Set(), agents: [], linked: () => false, now: () => Date.now() + RELAY_RECORD_IDLE_MS + 60_000 }));
  assert.deepEqual(removed.map((each) => each.childId), [CHILD_ID], 'the prune took the freed pair\'s relay record');
  assert.ok(inHome(space.childHome, () => readPeerBook(CHILD_ID))?.peers.some((peer) => peer.address === PARENT_ID), 'the pair\'s peer book stays on the far machine');

  // search_agent finds the peer on the far machine and offers peer_send.
  const found = await space.parent.tool('search_agent', { query: CHILD_ID });
  assert.match(found, new RegExp(`reach: your peer ${NAME} at address ${CHILD_ID}; peer_send takes it`), found);

  // The former parent's message reaches the peer on the machine search_agent named.
  const sent = await space.parent.tool('peer_send', { to: CHILD_ID, text: 'Your answer, from the parent.' });
  assert.match(sent, /first-mate's session took it .*on machine child-box/, sent);
  await until('the parent\'s message on the far machine', () => child.messages.find((message) => message.text === 'Your answer, from the parent.'));
  assert.deepEqual(space.far.requests.filter((request) => request.method === 'agent.prompt'), [], 'nothing was typed into the far pane');

  // A freed peer on the parent's own machine still takes a message through its session here.
  const at = new Date(Date.now() - 60_000).toISOString();
  upsertChild(PARENT_ID, { id: NEAR.id, name: NEAR.name, kind: 'claude', harness: 'claude-code', paneId: NEAR.pane, tabId: 'w1:t8', host: LOCAL_HOST, origin: 'spawn', cwd: '/work', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: sessionFrom({ value: NEAR.session }), lastReport: { status: 'progress', text: 'Read the brief.', at, seq: 1 } });
  const near = await DaemonClient.connect({ harness: 'claude-code', session: NEAR.session, cwd: '/work', host: 'parent-box', paneId: NEAR.pane, depth: 1, herdrSocket: space.parentHello.herdrSocket, childId: NEAR.id, reportsTo: PARENT_ID, accepts: ['message', 'tools'] }, { socketPath: space.socketPath, home: space.parentHome, spawn: false });
  t.after(() => near.close());
  const nearMessages: InboxMessage[] = [];
  near.onMessage((message) => {
    nearMessages.push(message);
    near.messageAck(message.id, 'queued', { via: 'claude-channel' });
  });
  assert.match(await space.parent.tool('agent_free', { child: NEAR.name }), new RegExp(`address ${NEAR.id}`));
  const local = await space.parent.tool('peer_send', { to: NEAR.id, text: 'And one for the deckhand.' });
  assert.match(local, /deckhand's session took it as message m-[0-9a-f]+/, local);
  await until('the message on this machine', () => nearMessages.find((message) => message.text === 'And one for the deckhand.'));
});

test('a former parent\'s message to a freed peer that the far machine no longer holds names that machine in its refusal (issue #823)', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);
  await space.parent.tool('agent_free', { child: NAME });
  await until('the freeing notice on the far machine', () => child.messages.find((message) => /freed/.test(message.text)));
  // The far machine lost both the relay record and the pair's book, so nothing there can check the token.
  inHome(space.childHome, () => {
    pruneRelayRecords({ connected: new Set(), agents: [], linked: () => false, now: () => Date.now() + RELAY_RECORD_IDLE_MS + 60_000 });
    fs.rmSync(path.join(space.childHome, 'peers', `${CHILD_ID}.json`), { force: true });
  });
  const refused = await space.parent.tool('peer_send', { to: CHILD_ID, text: 'Anyone there?' }).then(
    (text) => assert.fail(`the message reported success with nothing on the far machine to take it: ${text}`),
    (error: Error) => error.message,
  );
  assert.match(refused, /machine child-box holds no running child/, refused);
  assert.doesNotMatch(refused, /this machine holds/, refused);
  assert.equal(child.messages.filter((message) => message.text === 'Anyone there?').length, 0, 'the message never arrived');
});

test('a freed peer takes its pair\'s message when its record survives under another parent and still carries the freeing (issue #829)', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);
  await space.parent.tool('agent_free', { child: NAME });
  await until('the freeing notice on the far machine', () => child.messages.find((message) => /freed/.test(message.text)));

  // The record survives the freeing, and a later adoption on that machine
  // writes its parent there, as a claim on the pane does. The pair's book is
  // then the only part that still names the pair, and its token is what the
  // message carries. This record still carries the freeing, so this case
  // exercises that clause; the third-party case below exercises the other.
  const other = parentId('claude-code', 'another-session-there');
  inHome(space.childHome, () => {
    const record = readRelayRecord(CHILD_ID);
    assert.ok(record?.freed, 'the freeing is on the record');
    saveRelayRecord({ ...record, parentId: other });
  });

  const sent = await space.parent.tool('peer_send', { to: CHILD_ID, text: 'Still the far build?' });
  assert.match(sent, /first-mate's session took it/, sent);
  await until('the message on the far machine', () => child.messages.find((message) => message.text === 'Still the far build?'));
  assert.deepEqual(space.far.requests.filter((request) => request.method === 'agent.prompt'), [], 'nothing was typed into the far pane');
});

test('a former parent reaches a freed child through the pair book when a third party adopts the pane (issue #829)', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);
  await space.parent.tool('agent_free', { child: NAME });
  await until('the freeing notice on the far machine', () => child.messages.find((message) => /freed/.test(message.text)));
  // Another parent there adopts the freed pane. Its claim writes a live record
  // under that parent and leaves the pair's book alone, which is what a third
  // party's adoption does.
  const other = parentId('claude-code', 'a-third-party-there');
  const adopted = await space.links.adopt(space.host, adoptionClaim(other, { id: CHILD_ID, name: NAME, kind: 'claude', paneId: PANE, session: { kind: 'id', value: SESSION } }));
  assert.equal(adopted.held, false, 'the third party took the freed pane');
  assert.equal(inHome(space.childHome, () => readRelayRecord(CHILD_ID))?.parentId, other, 'the record names the third party now');
  assert.ok(inHome(space.childHome, () => readPeerBook(CHILD_ID))?.peers.some((peer) => peer.address === PARENT_ID), 'the third-party adoption keeps the pair');

  // The record names another parent and holds no freeing, so the book is the
  // only part that still admits the pair.
  const sent = await space.parent.tool('peer_send', { to: CHILD_ID, text: 'Still yours?' });
  assert.match(sent, /first-mate's session took it/, sent);
  await until('the message on the far machine', () => child.messages.find((message) => message.text === 'Still yours?'));
});

test('a former parent that adopts its freed child back ends the pair, and its old token no longer reaches it (issue #829)', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);
  await space.parent.tool('agent_free', { child: NAME });
  await until('the freeing notice on the far machine', () => child.messages.find((message) => /freed/.test(message.text)));
  assert.ok(inHome(space.childHome, () => readPeerBook(CHILD_ID))?.peers.some((peer) => peer.address === PARENT_ID && peer.relation === 'former-parent'), 'the freeing leaves the pair in the child\'s book');
  const token = readPeerBook(PARENT_ID)?.peers.find((peer) => peer.address === CHILD_ID)?.token;
  assert.ok(token, 'the freeing gives the parent the pair token');

  // The freeing ended the ownership, not the session, and its former parent
  // takes the pane back.
  const back = await space.parent.tool('agent_adopt', { target: `child-box:${PANE}` });
  assert.match(back, /Adopted/, back);
  const book = inHome(space.childHome, () => readPeerBook(CHILD_ID));
  assert.ok(book?.freed, 'the freeing itself stays in the book');
  assert.equal(book?.peers.some((peer) => peer.address === PARENT_ID), false, 'the former parent left the book when it adopted its child back');

  // The pair's old token no longer reaches the child, on its own book or on the caller's.
  const refused = await space.links.message(space.host, PARENT_ID, CHILD_ID, { id: 'm-829-old-pair', from: 'the-parent', text: 'From the old pair.', at: new Date().toISOString() }, { peer: { from: PARENT_ID, token } });
  assert.equal(refused.delivered, false, 'the ended pair still reached the child');
  assert.match(!refused.delivered ? refused.reason : '', /holds no address|does not match|no peer record/, JSON.stringify(refused));
});

test('a nested former parent that adopts its freed child back ends the pair, matched by its registry id (issue #829)', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);
  // This parent is itself a child of another session, so its address in the
  // child's book is that child id, while the relay record and relay-adopt name
  // its registry id.
  const nested = 'c0f1ee00c0f1ee00';
  mutateParent(PARENT_ID, (record) => {
    record.childId = nested;
  });
  await space.parent.tool('agent_free', { child: NAME });
  await until('the freeing notice on the far machine', () => child.messages.find((message) => /freed/.test(message.text)));
  const entry = inHome(space.childHome, () => readPeerBook(CHILD_ID)?.peers.find((peer) => peer.relation === 'former-parent'));
  assert.equal(entry?.address, nested, 'the child book keeps the parent by its child id');
  assert.equal(entry?.registryId, PARENT_ID, 'and keeps its registry id beside it');
  const token = readPeerBook(nested)?.peers.find((peer) => peer.address === CHILD_ID)?.token;
  assert.ok(token, 'the freeing gives the nested parent the pair token');

  const back = await space.parent.tool('agent_adopt', { target: `child-box:${PANE}` });
  assert.match(back, /Adopted/, back);
  const book = inHome(space.childHome, () => readPeerBook(CHILD_ID));
  assert.ok(book?.freed, 'the freeing itself stays in the book');
  assert.equal(book?.peers.some((peer) => peer.relation === 'former-parent' && (peer.address === nested || peer.registryId === PARENT_ID)), false, 'the nested former parent left the book by its registry id');

  const refused = await space.links.message(space.host, PARENT_ID, CHILD_ID, { id: 'm-829-nested-old-pair', from: nested, text: 'From the old pair.', at: new Date().toISOString() }, { peer: { from: nested, token } });
  assert.equal(refused.delivered, false, 'the ended pair still reached the child');
  assert.match(!refused.delivered ? refused.reason : '', /holds no address|does not match|no peer record/, JSON.stringify(refused));
});

test('a message without a token to a child a third party adopted answers unheld, and never names a freeing that did not happen (issue #829)', async (t) => {
  const space = await room(t);
  const child = await farSession(t, space);
  await space.parent.tool('agent_free', { child: NAME });
  await until('the freeing notice on the far machine', () => child.messages.find((message) => /freed/.test(message.text)));
  const other = parentId('claude-code', 'a-third-party-there');
  await space.links.adopt(space.host, adoptionClaim(other, { id: CHILD_ID, name: NAME, kind: 'claude', paneId: PANE, session: { kind: 'id', value: SESSION } }));

  // No pair's token, and the freed book still sits beside a live record that
  // names another parent. That record holds no freeing, so the answer is the
  // unheld one.
  const answer = await space.links.message(space.host, PARENT_ID, CHILD_ID, { id: 'm-829-no-token', from: 'the-parent', text: 'No token.', at: new Date().toISOString() });
  assert.ok(!answer.delivered && answer.unheld === true, `a foreign record with no token is unheld: ${JSON.stringify(answer)}`);
  const reason = !answer.delivered ? answer.reason : '';
  assert.match(reason, /this machine holds no running child/, reason);
  assert.doesNotMatch(reason, /was freed at undefined/, reason);
});

test('search_agent finds a session on the far machine that no record names, by the handle its transcript there starts with (issue #838)', async (t) => {
  // The transcript sits on the far machine only; herdr there reports its path as the session, as it does for a session started by hand.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-far-handle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'd0c5e55e-0000-4000-8000-00000000f00d.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'SessionStart hook additional context: Your agent handle is cc-example-crane-73.' } })}\n`);
  const space = await room(t, false, 'id', [{ paneId: 'w1:p9', name: 'stray', session: transcript }, { paneId: 'w1:p10', name: 'cc-example-heron-11' }]);
  const found = await space.parent.tool('search_agent', { query: 'cc-example-crane-73' });
  assert.match(found, /^1 of \d+ live agents match "cc-example-crane-73":/, found);
  assert.match(found, /1\. stray .*on machine child-box {2}pane w1:p9/, found);
  assert.match(found, /handle cc-example-crane-73/, found);
  assert.doesNotMatch(found, /cc-example-heron-11/, 'an agent that shares only the handle\'s prefix does not match');
});
