// Tier 2: one session links another as a peer with agent_peer (issue #686),
// and neither side's parent, children or registry changes. The daemon runs in
// process against the fake herdr, and every session is a bare daemon client
// that says hello the way its own Bellwether adapter would. A peer message
// reaches a session as an event at its next turn, in either direction. A
// session the caller neither holds nor is held by gets a request first, and
// the link forms only when it accepts (issue #836).
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { addPeer, newPeerToken, PEER_ASK_WINDOW_MS, PEER_ASKS_WAITING_MAX, putAsk, readPeerBook, unlinkPeer, type PeerAsk } from '../../src/core/peers.ts';
import { emptyParent, parentId, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import type { ParentHello } from '../../src/daemon/protocol.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

/** One session in the room: its pane, its harness session, and the child id its start gave it, when it is somebody's child. */
interface Party {
  name: string;
  pane: string;
  session: string;
  childId?: string;
}

// The caller, a root session with one child of its own.
const CALLER: Party = { name: 'first-mate', pane: 'w1:p0', session: 'sess-caller-0001' };
const OWN_CHILD: Party = { name: 'deckhand', pane: 'w1:p3', session: 'sess-deckhand-03', childId: 'd3c4a4d0d3c4a4d0' };
// A root session nobody holds, and no child of its own.
const LONE: Party = { name: 'lighthouse', pane: 'w1:p9', session: 'sess-lone-00009' };
// A session that is a child of another session and a parent of its own child.
const HOLDER: Party = { name: 'harbour', pane: 'w1:p7', session: 'sess-holder-007' };
const MIDDLE: Party = { name: 'bosun', pane: 'w1:p1', session: 'sess-middle-001', childId: 'b05b05b05b05b05b' };
const GRANDCHILD = { id: 'ca11ab1eca11ab1e', name: 'cabin-boy', pane: 'w1:p2' };
// A pane with a live agent whose session no Bellwether adapter ever connected from.
const STRANGER = { pane: 'w1:p6', session: 'sess-stranger-06' };
// A shell with no agent in it.
const SHELL = 'w1:p5';

function childRecord(id: string, name: string, pane: string, session?: string): ChildRecord {
  const at = new Date(Date.now() - 60_000).toISOString();
  return { id, name, kind: 'claude', harness: 'claude-code', paneId: pane, host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, ...(session ? { session: { kind: 'id' as const, value: session } } : {}) };
}

function factory(near: HerdrClient): ServiceFactory {
  return (parent, id, deps): ParentService => {
    if (!readParent(id)) saveParent(emptyParent(parent.harness, parent.session, parent.cwd, { host: LOCAL_HOST, depth: parent.depth, ...(parent.paneId ? { paneId: parent.paneId } : {}), ...(parent.childId ? { childId: parent.childId } : {}) }));
    let handler: ((entries: OutboxEntry[]) => void) | undefined;
    const watcher = new Watcher({ client: near, parentId: id, onEntries: (entries) => handler?.(entries), tickMs: 50, limits: { idleMs: 150, blockedMs: 150, stuckMs: 600_000, inactiveMs: 600_000 } });
    watcher.start();
    const ctx: ToolContext = { client: near, parentId: id, watcher, ...(deps.inbox ? { inbox: deps.inbox } : {}) };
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

interface Session {
  client: DaemonClient;
  events: OutboxEntry[];
  registryId: string;
}

interface Room {
  world: FakeWorld;
  sessions: Map<string, Session>;
}

const registryOf = (party: Party): string => parentId('claude-code', party.session);

async function room(t: test.TestContext, extra?: (world: FakeWorld) => void): Promise<Room> {
  const { root, home } = isolate(t, 'bellwether-peer-');
  const world = fakeWorld('w1');
  for (const party of [CALLER, OWN_CHILD, LONE, HOLDER, MIDDLE]) world.add({ pane_id: party.pane, agent: 'claude', agent_status: 'idle', name: party.name, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: party.session } });
  world.add({ pane_id: GRANDCHILD.pane, agent: 'claude', agent_status: 'idle', name: GRANDCHILD.name });
  world.add({ pane_id: STRANGER.pane, agent: 'claude', agent_status: 'idle', name: 'stranger', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: STRANGER.session } });
  world.add({ pane_id: SHELL, agent_status: 'unknown' });
  extra?.(world);
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const near = new HerdrClient({ socketPath: fake.socketPath });
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false, messageAckMs: 2_000, factory: factory(near) });

  // The registries as they stand before any link: the caller holds its child, the holder holds the middle session, and the middle session holds a child of its own.
  for (const party of [CALLER, LONE, HOLDER, MIDDLE, OWN_CHILD]) saveParent(emptyParent('claude-code', party.session, root, { paneId: party.pane, workspaceId: 'w1', host: LOCAL_HOST, ...(party.childId ? { childId: party.childId } : {}) }));
  upsertChild(registryOf(CALLER), childRecord(OWN_CHILD.childId as string, OWN_CHILD.name, OWN_CHILD.pane, OWN_CHILD.session));
  upsertChild(registryOf(HOLDER), childRecord(MIDDLE.childId as string, MIDDLE.name, MIDDLE.pane, MIDDLE.session));
  upsertChild(registryOf(MIDDLE), childRecord(GRANDCHILD.id, GRANDCHILD.name, GRANDCHILD.pane));

  const sessions = new Map<string, Session>();
  for (const party of [CALLER, LONE, HOLDER, MIDDLE, OWN_CHILD]) {
    const hello: ParentHello = { harness: 'claude-code', session: party.session, cwd: root, host: os.hostname(), paneId: party.pane, depth: party.childId ? 1 : 0, herdrSocket: fake.socketPath, accepts: ['message', 'tools'], ...(party.childId ? { childId: party.childId } : {}) };
    const client = await DaemonClient.connect(hello, { socketPath, home, spawn: false });
    const events: OutboxEntry[] = [];
    client.onEvents((entries) => {
      events.push(...entries);
      client.receipts(entries.filter((entry) => !entry.read).map((entry) => entry.receipt));
    });
    client.onMessage((message) => client.messageAck(message.id, 'queued', { via: 'claude-channel' }));
    sessions.set(party.name, { client, events, registryId: registryOf(party) });
  }
  t.after(async () => {
    for (const { client } of sessions.values()) await client.close();
    await daemon.close();
    await fake.stop();
  });
  return { world, sessions };
}

function session(space: Room, party: Party): Session {
  const found = space.sessions.get(party.name);
  assert.ok(found, `no session for ${party.name}`);
  return found;
}

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const peerEvents = (who: Session): OutboxEntry[] => who.events.filter((entry) => entry.event === 'peer-message');

/** What each registry holds, so a case can show that a link changed none of it. */
function registries(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const party of [CALLER, LONE, HOLDER, MIDDLE, OWN_CHILD]) {
    const record = readParent(registryOf(party));
    out[party.name] = { childId: record?.childId, peerAddress: record?.peerAddress, children: record?.children.map((child) => ({ id: child.id, name: child.name, paneId: child.paneId, origin: child.origin })), freed: record?.freed };
  }
  return out;
}

test('agent_peer asks a session it does not hold, which links once it accepts, each hears the other with peer_send, and no registry changes', async (t) => {
  const space = await room(t);
  const before = registries();
  const caller = session(space, CALLER);
  const lone = session(space, LONE);

  // The first call writes a request and no link: no token exists, and nothing but the request reaches the target.
  const asked = await caller.client.tool('agent_peer', { target: LONE.pane, reason: 'to compare the release notes' });
  assert.match(asked, /Asked lighthouse to link/);
  assert.match(asked, /only once it accepts/);
  assert.equal(readPeerBook(caller.registryId)?.peers.length ?? 0, 0, 'the caller keeps no link yet');
  assert.equal(readPeerBook(lone.registryId)?.peers.length ?? 0, 0, 'the target keeps no link yet');
  assert.equal(readPeerBook(caller.registryId)?.asks?.[0]?.direction, 'out');
  assert.equal(readPeerBook(lone.registryId)?.asks?.[0]?.direction, 'in');
  assert.equal(JSON.stringify(readPeerBook(lone.registryId)?.asks).includes('token'), false, 'a request carries no token');
  const request = await until('the target to hear the request', () => peerEvents(lone)[0]);
  assert.match(request.text ?? '', /^Link request m-/);
  assert.match(request.text ?? '', /first-mate asks to link with you as a peer, because: to compare the release notes/);
  assert.match(request.text ?? '', new RegExp(`agent_peer target=${caller.registryId} decline=true`));
  assert.doesNotMatch(request.text ?? '', /Reply with peer_send/, 'a request gives no address to message');
  await assert.rejects(caller.client.tool('peer_send', { to: lone.registryId, text: 'Before the answer.' }), /has not answered, so nothing from you reaches it/);
  await assert.rejects(lone.client.tool('peer_send', { to: caller.registryId, text: 'Before accepting.' }), /Accept with agent_peer/);

  // The target accepts by calling back with the asker's address.
  const reply = await lone.client.tool('agent_peer', { target: caller.registryId });
  assert.match(reply, /Accepted first-mate's link request/);
  assert.match(reply, new RegExp(`its address is ${caller.registryId}`));
  assert.equal(readPeerBook(caller.registryId)?.asks?.length ?? 0, 0, 'the link settles the request on the asker side');
  assert.equal(readPeerBook(lone.registryId)?.asks?.length ?? 0, 0, 'the link settles the request on the target side');

  const mine = readPeerBook(caller.registryId)?.peers.find((entry) => entry.address === lone.registryId);
  const theirs = readPeerBook(lone.registryId)?.peers.find((entry) => entry.address === caller.registryId);
  assert.equal(mine?.relation, 'peer');
  assert.equal(theirs?.relation, 'peer');
  assert.ok(mine?.token && mine.token.length === 64, 'the pair has a 256-bit token');
  assert.equal(mine?.token, theirs?.token, 'both books hold the same token');
  assert.deepEqual(registries(), before, 'no registry gained or lost a child, and no session gained an address');

  // The asker hears once that the target accepted, and how to reach it.
  const told = await until('the asker to hear of the acceptance', () => peerEvents(caller)[0]);
  assert.match(told.text ?? '', /lighthouse accepted your link request/);
  assert.match(told.text ?? '', new RegExp(`peer_send to ${lone.registryId}`));
  assert.equal(peerEvents(lone).length, 1, 'the target heard only the request');

  const there = await caller.client.tool('peer_send', { to: lone.registryId, text: 'Are the notes ready?' });
  assert.match(there, /Sent to/);
  await until('the target to get the message', () => peerEvents(lone).find((entry) => /Are the notes ready\?/.test(entry.text ?? '')));
  const back = await lone.client.tool('peer_send', { to: caller.registryId, text: 'Ready in five minutes.' });
  assert.match(back, /Sent to/);
  await until('the caller to get the answer', () => peerEvents(caller).find((entry) => /Ready in five minutes\./.test(entry.text ?? '')));
  assert.deepEqual(registries(), before, 'messages change no registry either');
});

test('a target that is a child of one session and a parent of another stays both after the link', async (t) => {
  const space = await room(t);
  const before = registries();
  const caller = session(space, CALLER);
  const middle = session(space, MIDDLE);

  // Another session holds the middle session, so the caller asks it, and it accepts.
  assert.match(await caller.client.tool('agent_peer', { target: MIDDLE.pane }), /Asked bosun to link/);
  await until('the middle session to hear the request', () => peerEvents(middle)[0]);
  const reply = await middle.client.tool('agent_peer', { target: caller.registryId });
  assert.match(reply, /Accepted/);
  const theirs = readPeerBook(MIDDLE.childId as string)?.peers.find((entry) => entry.address === caller.registryId);
  assert.equal(theirs?.relation, 'peer');
  assert.equal(readPeerBook(caller.registryId)?.peers.find((entry) => entry.address === MIDDLE.childId)?.relation, 'peer', 'the asker knows it by its child id, the address its own adapter names');
  assert.deepEqual(registries(), before, 'its parent still holds it, and it still holds its own child');
  assert.equal(readPeerBook(MIDDLE.childId as string)?.freed, undefined, 'nothing records a freeing');

  await caller.client.tool('peer_send', { to: MIDDLE.childId as string, text: 'Which build is yours?' });
  await until('the middle session to get the message', () => peerEvents(middle).find((entry) => /Which build is yours\?/.test(entry.text ?? '')));
  const reply2 = await middle.client.tool('peer_send', { to: caller.registryId, text: 'The nightly.' });
  assert.match(reply2, /Sent to/);
  await until('the caller to get the answer', () => peerEvents(caller).find((entry) => /The nightly\./.test(entry.text ?? '')));
  // A message from the middle session is no report: its parent hears nothing of it.
  assert.equal(session(space, HOLDER).events.filter((entry) => /The nightly/.test(entry.text ?? '')).length, 0);
  // The middle session links with its own parent at once, which stays its parent: the two already share a holds link.
  const up = await middle.client.tool('agent_peer', { target: HOLDER.pane });
  assert.match(up, new RegExp(`Linked with harbour as a peer at address ${session(space, HOLDER).registryId}`));
  assert.deepEqual(registries(), before, 'a link to its own parent changes no registry');
  await until('the parent to hear of the link', () => peerEvents(session(space, HOLDER))[0]);
  // agent_send names a linked peer as one, not as a former parent.
  const sent = await caller.client.tool('agent_send', { child: MIDDLE.childId as string, text: 'One more thing.' });
  assert.match(sent, /is a peer, not your child: agent_peer linked the two of you/);
});

test('linking a pair again returns the address it has, keeps the token, and tells the target nothing new', async (t) => {
  const space = await room(t);
  const caller = session(space, CALLER);
  const lone = session(space, LONE);
  await caller.client.tool('agent_peer', { target: LONE.pane });
  await until('the request', () => peerEvents(lone)[0]);
  await lone.client.tool('agent_peer', { target: caller.registryId });
  const token = readPeerBook(caller.registryId)?.peers.find((entry) => entry.address === lone.registryId)?.token;
  assert.ok(token);

  const again = await caller.client.tool('agent_peer', { target: lone.registryId });
  assert.match(again, /already/);
  assert.match(again, new RegExp(`address ${lone.registryId}`));
  // From the other side too: the target linking back finds the pair it has.
  const back = await lone.client.tool('agent_peer', { target: CALLER.pane });
  assert.match(back, /already/);
  assert.equal(readPeerBook(caller.registryId)?.peers.filter((entry) => entry.address === lone.registryId).length, 1);
  assert.equal(readPeerBook(caller.registryId)?.peers.find((entry) => entry.address === lone.registryId)?.token, token);
  assert.equal(readPeerBook(lone.registryId)?.peers.find((entry) => entry.address === caller.registryId)?.token, token);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(peerEvents(lone).length, 1, 'the target heard the request once, and nothing after it');
});

test('a session links to its own child, which stays its child', async (t) => {
  const space = await room(t);
  const before = registries();
  const caller = session(space, CALLER);
  const reply = await caller.client.tool('agent_peer', { target: OWN_CHILD.name });
  assert.match(reply, new RegExp(`address ${OWN_CHILD.childId}`));
  assert.deepEqual(registries(), before);
  assert.match(await caller.client.tool('agent_list', {}), /deckhand/, 'agent_list still shows it as a child');
  const child = session(space, OWN_CHILD);
  await until('the child to hear of the link', () => peerEvents(child)[0]);
  // The child links back to its parent and finds the pair already there.
  assert.match(await child.client.tool('agent_peer', { target: CALLER.pane }), /already/);
});

test('agent_peer refuses its own pane, a shell, an agent with no Bellwether session, and a session that has exited, and writes nothing', async (t) => {
  const gone = 'sess-gone-000042';
  const space = await room(t);
  const goneId = saveParent(emptyParent('claude-code', gone, '/work', { paneId: 'w1:p8', host: LOCAL_HOST })).id;
  const caller = session(space, CALLER);
  await assert.rejects(caller.client.tool('agent_peer', { target: CALLER.pane }), /itself|own/);
  await assert.rejects(caller.client.tool('agent_peer', { target: SHELL }), /no agent/);
  await assert.rejects(caller.client.tool('agent_peer', { target: STRANGER.pane }), /no Bellwether/);
  await assert.rejects(caller.client.tool('agent_peer', { target: goneId }), /exited|no pane/);
  await assert.rejects(caller.client.tool('agent_peer', { target: 'nobody-here' }), /No pane|matches/);
  assert.equal(readPeerBook(caller.registryId), undefined, 'the caller wrote no book');
  assert.equal(readPeerBook(goneId), undefined);
});

test('a child its parent freed is already that parent\'s peer, and agent_peer says so and writes nothing', async (t) => {
  const space = await room(t);
  const caller = session(space, CALLER);
  // The child's brief and report are on record, so the freeing takes it.
  await caller.client.tool('agent_free', { child: OWN_CHILD.name });
  const token = readPeerBook(caller.registryId)?.peers.find((entry) => entry.address === OWN_CHILD.childId)?.token;
  assert.ok(token, 'the freeing armed the pair');
  const reply = await caller.client.tool('agent_peer', { target: OWN_CHILD.pane });
  assert.match(reply, /already your peer/);
  assert.match(reply, /freeing/);
  assert.equal(readPeerBook(caller.registryId)?.peers.find((entry) => entry.address === OWN_CHILD.childId)?.relation, 'freed-child');
  assert.equal(readPeerBook(caller.registryId)?.peers.find((entry) => entry.address === OWN_CHILD.childId)?.token, token);
});

test('a declined request tells the asker once, and a new request inside the window is refused without reaching the target', async (t) => {
  const space = await room(t);
  const caller = session(space, CALLER);
  const lone = session(space, LONE);
  await caller.client.tool('agent_peer', { target: LONE.pane, reason: 'to borrow the deploy notes' });
  await until('the request', () => peerEvents(lone)[0]);

  const declined = await lone.client.tool('agent_peer', { target: caller.registryId, decline: true });
  assert.match(declined, /Declined first-mate's link request\. It was told once/);
  const answer = await until('the asker to hear the decline', () => peerEvents(caller)[0]);
  assert.match(answer.text ?? '', /^Answer m-\S+ from lighthouse/);
  assert.match(answer.text ?? '', /lighthouse declined your link request at .*Nothing was linked\. Bellwether refuses a new request to lighthouse before/);
  assert.doesNotMatch(answer.text ?? '', /Reply with peer_send/);
  assert.equal(readPeerBook(caller.registryId)?.asks?.[0]?.state, 'declined');
  assert.equal(readPeerBook(lone.registryId)?.asks?.[0]?.state, 'declined');
  assert.equal(readPeerBook(caller.registryId)?.peers.length ?? 0, 0, 'nothing was linked');

  await assert.rejects(caller.client.tool('agent_peer', { target: LONE.pane }), /declined your link request at .*refuses a new request before .*was not told/);
  await assert.rejects(caller.client.tool('peer_send', { to: lone.registryId, text: 'Please?' }), /declined your link request/);
  // The asker's book can lose the decline, and the target's side still refuses without telling it.
  putAsk({ address: caller.registryId, name: 'first-mate' }, { ...(readPeerBook(caller.registryId)?.asks?.[0] as PeerAsk), at: new Date(Date.now() - PEER_ASK_WINDOW_MS - 1_000).toISOString(), answeredAt: new Date(Date.now() - PEER_ASK_WINDOW_MS - 1_000).toISOString() });
  await assert.rejects(caller.client.tool('agent_peer', { target: LONE.pane }), /lighthouse declined a link request from you .* was not told of this one/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(peerEvents(lone).length, 1, 'the target heard the first request alone');
  await assert.rejects(lone.client.tool('agent_peer', { target: caller.registryId, decline: true }), /You already declined first-mate's link request/);
  await assert.rejects(lone.client.tool('agent_peer', { target: 'example-nobody', decline: true }), /No link request from example-nobody waits for your answer/);
});

test('a second request while one waits tells the target nothing new, and a session keeps at most five requests waiting', async (t) => {
  const space = await room(t);
  const caller = session(space, CALLER);
  const lone = session(space, LONE);
  await caller.client.tool('agent_peer', { target: LONE.pane });
  await until('the request', () => peerEvents(lone)[0]);
  assert.match(await caller.client.tool('agent_peer', { target: LONE.pane }), /You already asked lighthouse to link at .*It was not told again/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(peerEvents(lone).length, 1);

  // Fill the caller's book to the cap with requests to other sessions, then ask one more.
  const at = new Date().toISOString();
  for (let index = 1; index < PEER_ASKS_WAITING_MAX; index += 1) putAsk({ address: caller.registryId, name: 'first-mate' }, { direction: 'out', address: `example-target-${index}`, name: `target-${index}`, host: LOCAL_HOST, at, state: 'waiting' });
  await assert.rejects(caller.client.tool('agent_peer', { target: HOLDER.pane }), new RegExp(`${PEER_ASKS_WAITING_MAX} link requests that wait for an answer, and a session may keep at most ${PEER_ASKS_WAITING_MAX}`));
  assert.equal(peerEvents(session(space, HOLDER)).length, 0, 'a refused request reaches nobody');
  // A request that lapsed no longer counts, and the caller may ask that target again.
  putAsk({ address: caller.registryId, name: 'first-mate' }, { direction: 'out', address: lone.registryId, name: 'lighthouse', host: LOCAL_HOST, at: new Date(Date.now() - PEER_ASK_WINDOW_MS - 1_000).toISOString(), state: 'waiting' });
  assert.match(await caller.client.tool('agent_peer', { target: HOLDER.pane }), /Asked harbour to link/);
});

test('a link made before the consent step stays a link: peer_send crosses it, and agent_peer says it is there', async (t) => {
  const space = await room(t);
  const caller = session(space, CALLER);
  const lone = session(space, LONE);
  // Both books as an agent_peer from before the consent step left them: two peer entries and one token, and no request.
  const token = newPeerToken();
  const since = '2026-12-01T00:00:00.000Z';
  addPeer({ address: caller.registryId, name: 'first-mate' }, { address: lone.registryId, name: 'lighthouse', token, since, relation: 'peer', host: LOCAL_HOST, kind: 'claude-code', registryId: lone.registryId });
  addPeer({ address: lone.registryId, name: 'lighthouse' }, { address: caller.registryId, name: 'first-mate', token, since, relation: 'peer', host: LOCAL_HOST, kind: 'claude-code', registryId: caller.registryId });

  assert.match(await caller.client.tool('peer_send', { to: lone.registryId, text: 'Still linked?' }), /Sent to/);
  await until('the old link to carry the message', () => peerEvents(lone).find((entry) => /Still linked\?/.test(entry.text ?? '')));
  assert.match(await lone.client.tool('peer_send', { to: caller.registryId, text: 'Still linked.' }), /Sent to/);
  await until('the answer to cross back', () => peerEvents(caller).find((entry) => /Still linked\./.test(entry.text ?? '')));
  assert.match(await caller.client.tool('agent_peer', { target: LONE.pane }), /already your peer .*linked since 2026-12-01/);
  // A pair whose target lost its side heals on the next link, without a request, because the caller's book keeps the link.
  unlinkPeer(lone.registryId, caller.registryId);
  const healed = await caller.client.tool('agent_peer', { target: LONE.pane });
  assert.doesNotMatch(healed, /Asked/);
  assert.equal(readPeerBook(lone.registryId)?.peers.find((entry) => entry.address === caller.registryId)?.token, token, 'the pair gets its token back');
  assert.equal(readPeerBook(lone.registryId)?.asks?.length ?? 0, 0, 'no request was written');
});

test('a target answers a request by the pane the search printed: a call back by pane accepts, and a decline by pane declines (issue #836)', async (t) => {
  const space = await room(t);
  const caller = session(space, CALLER);
  const lone = session(space, LONE);
  const holder = session(space, HOLDER);
  await caller.client.tool('agent_peer', { target: LONE.pane });
  await until('the request', () => peerEvents(lone)[0]);
  assert.match(await lone.client.tool('agent_peer', { target: CALLER.pane }), /Accepted first-mate's link request/);
  assert.equal(readPeerBook(caller.registryId)?.peers.find((entry) => entry.address === lone.registryId)?.relation, 'peer');
  await caller.client.tool('agent_peer', { target: HOLDER.pane });
  await until('the second request', () => peerEvents(holder)[0]);
  assert.match(await holder.client.tool('agent_peer', { target: CALLER.pane, decline: true }), /Declined first-mate's link request/);
  assert.equal(readPeerBook(caller.registryId)?.asks?.find((ask) => ask.address === holder.registryId)?.state, 'declined');
});

test('a request whose first answer was lost still links when the target accepts, because the repeat writes the asker side (issue #836)', async (t) => {
  const space = await room(t);
  const caller = session(space, CALLER);
  const lone = session(space, LONE);
  // The target's side kept the request, and the answer never reached the caller, whose book keeps nothing.
  putAsk({ address: lone.registryId, name: 'lighthouse' }, { direction: 'in', address: caller.registryId, name: 'first-mate', kind: 'claude-code', registryId: caller.registryId, host: LOCAL_HOST, at: new Date().toISOString(), state: 'waiting' });
  assert.match(await caller.client.tool('agent_peer', { target: LONE.pane }), /You already asked lighthouse/);
  assert.equal(readPeerBook(caller.registryId)?.asks?.[0]?.direction, 'out', 'the repeat wrote the asker side');
  assert.match(await lone.client.tool('agent_peer', { target: caller.registryId }), /Accepted/);
  assert.equal(readPeerBook(caller.registryId)?.peers.find((entry) => entry.address === lone.registryId)?.relation, 'peer', 'both sides are linked, and no reverse request was written');
  assert.equal(readPeerBook(caller.registryId)?.asks?.length ?? 0, 0);
});

test('parallel requests in one turn respect the cap (issue #836)', async (t) => {
  const space = await room(t);
  const caller = session(space, CALLER);
  const at = new Date().toISOString();
  for (let index = 1; index < PEER_ASKS_WAITING_MAX; index += 1) putAsk({ address: caller.registryId, name: 'first-mate' }, { direction: 'out', address: `example-target-${index}`, name: `target-${index}`, host: LOCAL_HOST, at, state: 'waiting' });
  // One slot is left, and three targets are asked at once: one gets the request, the others get the cap.
  const results = await Promise.allSettled([LONE.pane, HOLDER.pane, MIDDLE.pane].map((target) => caller.client.tool('agent_peer', { target })));
  assert.equal(results.filter((result) => result.status === 'fulfilled' && /^Asked /.test(result.value)).length, 1, JSON.stringify(results));
  assert.equal(results.filter((result) => result.status === 'rejected' && /may keep at most/.test(String(result.reason))).length, 2);
  assert.equal(readPeerBook(caller.registryId)?.asks?.length, PEER_ASKS_WAITING_MAX);
});

test('two requests of one target at once write one request and tell it once (issue #836)', async (t) => {
  const space2 = await room(t);
  const caller2 = session(space2, CALLER);
  const lone2 = session(space2, LONE);
  const twice = await Promise.all([caller2.client.tool('agent_peer', { target: LONE.pane }), caller2.client.tool('agent_peer', { target: LONE.pane })]);
  assert.equal(twice.filter((reply) => /^Asked /.test(reply)).length, 1, twice.join(' | '));
  await until('the request', () => peerEvents(lone2)[0]);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(peerEvents(lone2).length, 1, 'the target read one request');
});

test('a link to your own child tells it that you linked, and a name two requests share is refused (issue #836)', async (t) => {
  const space = await room(t);
  const caller = session(space, CALLER);
  const child = session(space, OWN_CHILD);
  await caller.client.tool('agent_peer', { target: OWN_CHILD.pane });
  const told = await until('the child to hear of the link', () => peerEvents(child)[0]);
  assert.match(told.text ?? '', /first-mate linked with you as a peer/);
  assert.doesNotMatch(told.text ?? '', /accepted/);
  const at = new Date().toISOString();
  for (const address of ['example-twin-a', 'example-twin-b']) putAsk({ address: caller.registryId, name: 'first-mate' }, { direction: 'in', address, name: 'twin', host: LOCAL_HOST, at, state: 'waiting' });
  await assert.rejects(caller.client.tool('agent_peer', { target: 'twin' }), /2 link requests come from sessions named twin: example-twin-a, example-twin-b/);
  await assert.rejects(caller.client.tool('agent_peer', { target: 'twin', decline: true }), /2 link requests come from sessions named twin/);
});
