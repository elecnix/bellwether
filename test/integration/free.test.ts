// Tier 2: a parent frees a child (issue #262). The daemon runs in process
// against the fake herdr, the parent is a daemon client, and each child is a
// bare daemon client that says hello with its child id, the way its own
// Bellwether adapter would. The cases prove the three things a freed child
// stops being: a source of its former parent's events, a holder of briefs in
// that parent's record, and a window onto its former siblings. Then the peer
// exchange itself, which carries the pair's token.
import assert from 'node:assert/strict';
import { acquired } from '../../src/core/authority.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { promptPath, spoolPath } from '../../src/core/paths.ts';
import { peerBookPath, peerDoctorLines, readPeerBook } from '../../src/core/peers.ts';
import { addRequest, recordGrant, revokeGrant } from '../../src/core/secrets.ts';
import { newSealKeys, sealValue } from '../../src/core/sealed.ts';
import { emptyParent, listParents, mutateParent, parentId, readParent, saveParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import { tooDeep } from '../../src/core/depth.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import type { InboxMessage, ParentHello } from '../../src/daemon/protocol.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';
import { runEnds } from '../../src/core/incarnation.ts';

interface Kid {
  id: string;
  name: string;
  pane: string;
  /** A brief the child's model has not read yet. */
  unreadBrief?: boolean;
  /** A session Bellwether adopted rather than started: it said hello with its pane and no child id. */
  adopted?: boolean;
  /** Its harness session, which an adopted record needs for its peer address to be found. */
  session?: string;
}

// The sibling's id and name share no word with the freed child's, so a leak of either shows in any text.
const WRITER: Kid = { id: 'a1b2c3d4e5f60718', name: 'writer', pane: 'w1:p1' };
const SIBLING: Kid = { id: '9f8e7d6c5b4a3921', name: 'lighthouse', pane: 'w1:p2' };
const READER: Kid = { id: '0badc0de0badc0de', name: 'reader', pane: 'w1:p3', unreadBrief: true };
const ADOPTED: Kid = { id: 'c0ffee00c0ffee00', name: 'hand-made', pane: 'w1:p4', adopted: true, session: '3f1c2a9e-0000-4000-8000-00000000c1a0' };

function record(kid: Kid): ChildRecord {
  const at = new Date(Date.now() - 60_000).toISOString();
  const file = promptPath(kid.id);
  // An adopted session never got a brief from Bellwether, so no file waits for it either.
  if (!kid.adopted) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `The brief for ${kid.name}.\n`, { mode: 0o600 });
  }
  const delivery = kid.unreadBrief ? { path: 'session' as const, via: 'claude-channel', receivedAt: at, at } : { path: 'session' as const, via: 'claude-channel', receivedAt: at, readAt: at, takenAt: at, takenBy: 'turn' as const, at };
  // An adopted session has no brief and no report of its own: it ran before Bellwether saw it.
  return { id: kid.id, name: kid.name, kind: 'claude', harness: 'claude-code', paneId: kid.pane, host: LOCAL_HOST, origin: kid.adopted ? 'adopt' : 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, ...(kid.session ? { session: { kind: 'id' as const, value: kid.session } } : {}), ...(kid.adopted ? {} : { briefs: [{ n: 1, file, at, paneId: kid.pane, delivery }], ...(kid.unreadBrief ? {} : { lastReport: { status: 'progress' as const, text: 'Read the brief.', at: new Date().toISOString(), seq: 1 } }) }) };
}

/** The parent's service, with the real tools and a watcher whose settle times suit a test. */
function factory(near: HerdrClient): ServiceFactory {
  // The watchers this daemon runs, one per session, so a freeing a child asks for reaches its parent's, as the daemon's own service factory arranges.
  const watchers = new Map<string, Watcher>();
  // The hellos this daemon holds, by the registry id each session answers to: the daemon reads a child's own records from its connections, and so does this one (issue #394).
  const hellos = new Map<string, ParentHello>();
  return (parent, id, deps): ParentService => {
    hellos.set(id, parent);
    // Each session has a registry of its own, as the daemon's own service gives it.
    if (!readParent(id)) saveParent(emptyParent(parent.harness, parent.session, parent.cwd, { host: LOCAL_HOST, depth: parent.depth, ...(parent.childId ? { childId: parent.childId } : {}) }));
    let handler: ((entries: OutboxEntry[]) => void) | undefined;
    const watcher = new Watcher({ client: near, parentId: id, onEntries: (entries) => handler?.(entries), tickMs: 50, limits: { idleMs: 150, blockedMs: 150, stuckMs: 600_000, inactiveMs: 600_000 } });
    watchers.set(id, watcher);
    watcher.start();
    const ctx: ToolContext = { client: near, parentId: id, watcher, freed: (owner, childId) => watchers.get(owner)?.forget(childId), ownRecords: (child) => [...hellos].filter(([, hello]) => hello.childId === child.id).map(([owner]) => owner), ...(deps.inbox ? { inbox: deps.inbox } : {}) };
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
  home: string;
  socketPath: string;
  world: FakeWorld;
  fake: FakeHerdr;
  parentId: string;
  parent: DaemonClient;
  events: OutboxEntry[];
  kids: Map<string, { client: DaemonClient; messages: InboxMessage[] }>;
  /** Whether the parent's adapter acknowledges what the daemon pushes, so an event can be left unread. */
  ack: { on: boolean };
}

/**
 * `prepare` runs once the parent's registry exists and before any child says
 * hello, so a case can give a child's own session a registry of its own, which
 * its watcher reads when that session connects.
 */
async function room(t: test.TestContext, kids: Kid[], prepare?: (setup: { root: string; parentId: string; session: string; world: FakeWorld }) => void): Promise<Room> {
  const { root, home } = isolate(t, 'bellwether-free-');
  const world = fakeWorld('w1');
  for (const kid of kids) world.add({ pane_id: kid.pane, agent: 'claude', agent_status: 'idle', name: kid.name });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const near = new HerdrClient({ socketPath: fake.socketPath });
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false, messageAckMs: 2_000, factory: factory(near) });
  const session = `parent-${path.basename(root)}`;
  const parentId = saveParent(emptyParent('claude-code', session, root, { paneId: 'w1:p0', workspaceId: 'w1', host: LOCAL_HOST })).id;
  for (const kid of kids) upsertChild(parentId, record(kid));
  prepare?.({ root, parentId, session, world });
  const parent = await DaemonClient.connect({ harness: 'claude-code', session, cwd: root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: fake.socketPath }, { socketPath, home, spawn: false });
  const events: OutboxEntry[] = [];
  const ack = { on: true };
  parent.onEvents((entries) => {
    events.push(...entries);
    if (ack.on) parent.receipts(entries.filter((entry) => !entry.read).map((entry) => entry.receipt));
  });
  const connected = new Map<string, { client: DaemonClient; messages: InboxMessage[] }>();
  for (const kid of kids) {
    const hello: ParentHello = { harness: 'claude-code', session: kid.session ?? `session-${kid.id}`, cwd: root, host: os.hostname(), paneId: kid.pane, depth: 1, herdrSocket: fake.socketPath, ...(kid.adopted ? {} : { childId: kid.id, reportsTo: parentId }), accepts: ['message', 'tools'] };
    const client = await DaemonClient.connect(hello, { socketPath, home, spawn: false });
    const messages: InboxMessage[] = [];
    client.onMessage((message) => {
      messages.push(message);
      client.messageAck(message.id, 'queued', { via: 'claude-channel' });
    });
    connected.set(kid.id, { client, messages });
  }
  t.after(async () => {
    for (const { client } of connected.values()) await client.close();
    await parent.close();
    await daemon.close();
    await fake.stop();
  });
  return { root, home, socketPath, world, fake, parentId, parent, events, kids: connected, ack };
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

function kid(space: Room, id: string): { client: DaemonClient; messages: InboxMessage[] } {
  const found = space.kids.get(id);
  assert.ok(found, `no session for ${id}`);
  return found;
}

function typed(fake: FakeHerdr): string[] {
  return fake.requests.filter((request) => request.method === 'agent.prompt' || request.method === 'pane.send_keys' || request.method === 'pane.send_text').map((request) => JSON.stringify(request.params));
}

/** The pane the party ran in, which a mirror record names while it stands (issue #394). Not the pane the room's parent session says hello from, so the mirror claims nothing on the parent's own connection. */
const PARTY_PANE = 'w1:p8';
/** A child the freed session really supervises, whose turns prove its watcher still runs after the freeing. */
const BYSTANDER = { id: 'b175a4d0b175a4d0', name: 'lookout', pane: 'w1:p7' };

/**
 * The freed session's own registry on this machine, in the shape issue #394
 * found: it holds the session that frees it as a child of its own, beside one
 * it really supervises.
 */
function ownRegistry(root: string, held: Kid, party: { id: string; name: string; pane: string; session?: string }): string {
  const id = saveParent(emptyParent('claude-code', held.session ?? `session-${held.id}`, root, { paneId: held.pane, host: LOCAL_HOST })).id;
  const at = new Date(Date.now() - 120_000).toISOString();
  const base = { kind: 'claude' as const, harness: 'claude-code', host: LOCAL_HOST, startedAt: at, lastStatus: 'idle' as const, statusChangedAt: at, lastBusyAt: at };
  upsertChild(id, { ...base, id: party.id, name: party.name, paneId: party.pane, origin: 'adopt', depth: 0, ...(party.session ? { session: { kind: 'id' as const, value: party.session } } : {}) });
  upsertChild(id, { ...base, id: BYSTANDER.id, name: BYSTANDER.name, paneId: BYSTANDER.pane, origin: 'spawn', depth: 1 });
  return id;
}

/** One turn of a pane: herdr reports it working, then idle when the turn ends. */
async function finishes(space: Room, pane: string, seq: number): Promise<void> {
  space.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: pane, agent_status: 'working', state_change_seq: seq } });
  await new Promise((resolve) => setTimeout(resolve, 120));
  space.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: pane, agent_status: 'idle', state_change_seq: seq + 1, completion_seq: seq } });
}

test('freeing moves the child out of its parent\'s registry, and both sides keep one peer entry with the same token', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  const reply = await space.parent.tool('agent_free', { child: 'writer', reason: 'it owns the docs now' });
  assert.match(reply, new RegExp(`writer is free.*address ${WRITER.id}`, 's'));
  assert.match(reply, /peer_send/);

  const parent = readParent(space.parentId);
  assert.ok(parent);
  assert.deepEqual(parent.children.map((child) => child.id), [SIBLING.id], 'the freed child is no longer a child');
  const freed = parent.freed?.find((entry) => entry.id === WRITER.id);
  assert.ok(freed, 'the registry keeps the history');
  assert.equal(freed.freedBy, space.parentId);
  assert.equal(freed.reason, 'it owns the docs now');
  assert.ok(Date.parse(freed.freedAt) > 0);

  const own = readPeerBook(WRITER.id);
  const held = readPeerBook(space.parentId);
  assert.ok(own?.freed, 'the freed child has a record of its own');
  assert.equal(own.freed.by, space.parentId);
  const toParent = own.peers.find((entry) => entry.address === space.parentId);
  const toChild = held?.peers.find((entry) => entry.address === WRITER.id);
  assert.equal(toParent?.relation, 'former-parent');
  assert.equal(toChild?.relation, 'freed-child');
  assert.match(toParent?.token ?? '', /^[0-9a-f]{64}$/);
  assert.equal(toParent?.token, toChild?.token, 'one token for the pair');
  for (const address of [WRITER.id, space.parentId]) assert.equal(fs.statSync(peerBookPath(address)).mode & 0o777, 0o600);

  // The child hears it, in its session, with its former parent's address.
  const notice = await until('the freeing notice', () => kid(space, WRITER.id).messages.find((message) => /freed/.test(message.text)));
  assert.match(notice.text, new RegExp(`peer_send.*${space.parentId}`, 's'));
  // It learns at once that its ceiling is its own to raise, not at its first refused spawn (issue #796).
  assert.match(notice.text, /raise your own depth ceiling with agent_patch, depth \{\"levels\": n\} and no agent/);
  assert.deepEqual(typed(space.fake), [], 'nothing was typed into any pane');
  // The freed child's tools lose the parent's, now that it has none.
  await until('the tool list without parent_report', () => !kid(space, WRITER.id).client.tools().some((tool) => tool.name === 'parent_report'));
  assert.ok(kid(space, WRITER.id).client.tools().some((tool) => tool.name === 'peer_send'));

  const lines = peerDoctorLines();
  assert.ok(lines.some((line) => line.includes(`freed writer (${WRITER.id})`) && line.includes(space.parentId)), lines.join('\n'));
  assert.ok(lines.some((line) => line.includes(`writer (${WRITER.id}) is a freed agent`)), lines.join('\n'));

  await assert.rejects(space.parent.tool('agent_free', { child: 'writer' }), new RegExp(`writer is your peer, not your child, because this session freed it at .*Adopt it back with agent_adopt.*Its address is ${WRITER.id}, and peer_send reaches it without adopting`, 's'));
});

test('a freed child\'s events no longer wake its former parent, and its parent_report has nowhere to go', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  await space.parent.tool('agent_free', { child: 'writer' });
  space.events.length = 0;

  for (const pane of [WRITER.pane, SIBLING.pane]) space.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: pane, agent_status: 'working', state_change_seq: 2 } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  for (const pane of [WRITER.pane, SIBLING.pane]) space.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: pane, agent_status: 'idle', state_change_seq: 3 } });
  // The sibling's turn still wakes the parent, which proves the watcher ran.
  await until('the sibling\'s idle event', () => space.events.find((entry) => entry.childId === SIBLING.id && entry.event === 'idle'));
  space.world.emit({ event: 'pane_exited', data: { pane_id: WRITER.pane, exit_code: 0 } });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(space.events.filter((entry) => entry.childId === WRITER.id), [], 'no event about the freed child reached the parent');

  await assert.rejects(kid(space, WRITER.id).client.tool('parent_report', { status: 'done', text: 'finished' }), /freed .*peer_send/s);
  const spool = fs.existsSync(spoolPath(space.parentId)) ? fs.readFileSync(spoolPath(space.parentId), 'utf8') : '';
  assert.doesNotMatch(spool, new RegExp(WRITER.id), 'no report reached the former parent\'s spool');
  await assert.rejects(kid(space, WRITER.id).client.tool('request_retirement', {}), /freed/);
});

test('a freed child\'s briefs leave its former parent\'s record, and a brief still unread refuses the freeing', async (t) => {
  const space = await room(t, [WRITER, SIBLING, READER]);
  const before = JSON.stringify(readParent(space.parentId)?.children);
  await assert.rejects(space.parent.tool('agent_free', { child: 'reader' }), /reader has not read its brief/);
  assert.equal(JSON.stringify(readParent(space.parentId)?.children), before, 'a refused freeing changes nothing');
  assert.equal(readPeerBook(READER.id), undefined);

  await space.parent.tool('agent_free', { child: 'writer' });
  const parent = readParent(space.parentId);
  const history = JSON.stringify(parent?.freed);
  assert.doesNotMatch(history, /briefs|prompts/, 'the freed entry holds no brief');
  assert.ok(!parent?.children.some((child) => child.id === WRITER.id));
  assert.equal(readPeerBook(WRITER.id)?.freed?.briefs?.[0]?.file, promptPath(WRITER.id), 'the brief goes with the child');
  assert.match(await space.parent.tool('agent_list', {}), new RegExp(`${WRITER.name} \\(${WRITER.id}\\) freed by this session at`), 'the list names the freeing rather than a child');
  assert.doesNotMatch(await space.parent.tool('agent_list', {}), /^writer\t/m, 'the freed child is not a row');
  await assert.rejects(space.parent.tool('agent_spawn', { resume: 'writer', prompt: 'One more thing.' }), new RegExp(`writer is your peer, not your child, because this session freed it at .*Adopt it back with agent_adopt.*Its address is ${WRITER.id}, and peer_send reaches it without adopting`, 's'));
  // A message is not an act of a parent: it reaches the freed child as a peer message, and the reply says what it is now.
  assert.match(await space.parent.tool('agent_send', { child: 'writer', text: 'Hello?' }), new RegExp(`writer is a peer, not your child: it was freed at .*its address is ${WRITER.id}\. Sent as a peer message: .*writer's session took it`, 's'));
  await assert.rejects(space.parent.tool('agent_stop', { child: WRITER.id }), /freed/);
});

test('a freed child cannot learn its former siblings, and nobody can list another agent\'s peers', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  await space.parent.tool('agent_free', { child: 'writer' });
  const writer = kid(space, WRITER.id).client;

  const ownList = await writer.tool('agent_list', {});
  assert.match(ownList, /^No children yet\. Start one with agent_spawn\./);
  assert.match(ownList, /freed agent/);
  assert.match(ownList, /raise your own depth ceiling with agent_patch, depth \{\"levels\": n\} and no agent/);
  assert.doesNotMatch(ownList, new RegExp(`${SIBLING.id}|${SIBLING.name}`), 'it learns nothing of its former sibling');
  for (const to of [SIBLING.id, SIBLING.name]) {
    const refusal = await writer.tool('peer_send', { to, text: 'hi' }).then(
      () => assert.fail('a freed child reached an address it was never given'),
      (error: Error) => error.message,
    );
    assert.match(refusal, new RegExp(`You hold no address "${to}"`));
    assert.match(refusal, new RegExp(`your contacts: .*\\(${space.parentId}\\)`), 'it names the caller\'s own contacts');
    const leaked = refusal.replace(`"${to}"`, '');
    assert.doesNotMatch(leaked, new RegExp(`${SIBLING.id}|${SIBLING.name}`), 'it never names a sibling');
  }
  // The sibling holds no address either, and learns nothing of the parent's peers.
  const sibling = kid(space, SIBLING.id).client;
  const other = await sibling.tool('peer_send', { to: WRITER.id, text: 'hi' }).then(
    () => assert.fail('a sibling reached the freed child'),
    (error: Error) => error.message,
  );
  assert.match(other, /You hold no peer addresses/);
  assert.doesNotMatch(other.replace(`"${WRITER.id}"`, ''), new RegExp(`${space.parentId}|writer`));
  assert.equal(kid(space, WRITER.id).messages.filter((message) => message.text === 'hi').length, 0);
});

test('peers message each other through their sessions, and a token that does not match the target\'s record stops the message', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  await space.parent.tool('agent_free', { child: 'writer' });

  const sent = await space.parent.tool('peer_send', { to: WRITER.id, text: 'Ping from your former parent.' });
  assert.match(sent, /writer's session took it/);
  const got = await until('the peer message', () => kid(space, WRITER.id).messages.find((message) => message.text.includes('Ping from your former parent.')));
  assert.match(got.from, /your peer/);

  const back = await kid(space, WRITER.id).client.tool('peer_send', { to: space.parentId, text: 'Pong, from the docs.' });
  assert.match(back, /Sent to/);
  const event = await until('the peer event', () => space.events.find((entry) => entry.event === 'peer-message'));
  assert.equal(event.childId, WRITER.id);
  assert.match(event.text, /Pong, from the docs\./);
  assert.match(event.text, new RegExp(`peer_send to ${WRITER.id}`));
  assert.deepEqual(typed(space.fake), [], 'nothing was typed into any pane');

  // The daemon that holds the target's record checks the token, so a sender whose copy differs is refused.
  const book = JSON.parse(fs.readFileSync(peerBookPath(space.parentId), 'utf8')) as { peers: { address: string; token: string }[] };
  for (const entry of book.peers) if (entry.address === WRITER.id) entry.token = '0'.repeat(64);
  fs.writeFileSync(peerBookPath(space.parentId), JSON.stringify(book));
  const count = kid(space, WRITER.id).messages.length;
  await assert.rejects(space.parent.tool('peer_send', { to: WRITER.id, text: 'Forged.' }), /token/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(kid(space, WRITER.id).messages.length, count, 'the forged message never reached the session');
});

test('freeing refuses a child that has exited, and an adopted session herdr never reported', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  mutateParent(space.parentId, (parent) => {
    const writer = parent.children.find((child) => child.id === WRITER.id);
    const sibling = parent.children.find((child) => child.id === SIBLING.id);
    // Adopted, and herdr reported no session for it, so nothing would find its peer address.
    if (writer) Object.assign(writer, acquired('adopt'));
    if (sibling) runEnds(sibling, { at: new Date().toISOString() });
  });
  await assert.rejects(space.parent.tool('agent_free', { child: 'writer' }), /harness session herdr has not reported/);
  await assert.rejects(space.parent.tool('agent_free', { child: 'lighthouse' }), /exited/);
  assert.equal(readPeerBook(WRITER.id), undefined);
  assert.equal(readPeerBook(SIBLING.id), undefined);
});

test('an adopted session frees itself, and its daemon still finds its peer address after the registry lets it go', async (t) => {
  const space = await room(t, [ADOPTED, SIBLING]);
  const adopted = kid(space, ADOPTED.id).client;
  const reply = await adopted.tool('agent_free', { child: ADOPTED.id, reason: 'its own work now' });
  assert.match(reply, new RegExp(`You are free: you left .*address ${ADOPTED.id}`, 's'));
  const parent = readParent(space.parentId);
  assert.deepEqual(parent?.children.map((child) => child.id), [SIBLING.id], 'the adopted session left the registry');
  assert.equal(parent?.freed?.[0]?.id, ADOPTED.id);
  assert.equal(parent?.freed?.[0]?.freedBy, ADOPTED.id, 'the history names the session that asked');
  assert.equal(readPeerBook(ADOPTED.id)?.freed?.askedBy, 'child');
  // Its own record took the child id, which is how its daemon answers for it once the parent's registry has let it go.
  assert.equal(readParent(parentId('claude-code', ADOPTED.session as string))?.childId, ADOPTED.id);

  // A session that says hello again with no child id is still this freed agent, so it keeps peer_send and loses the child's tools.
  const again = await DaemonClient.connect({ harness: 'claude-code', session: ADOPTED.session as string, cwd: space.root, host: os.hostname(), paneId: ADOPTED.pane, depth: 1, herdrSocket: space.fake.socketPath, accepts: ['tools'] }, { socketPath: space.socketPath, home: space.home, spawn: false });
  t.after(() => again.close());
  const tools = (await again.tools()).map((tool) => tool.name);
  assert.ok(tools.includes('peer_send'), tools.join(', '));
  assert.ok(!tools.includes('parent_report'), tools.join(', '));

  // It heard of the freeing once, and its former parent hears the reply at its next turn.
  await until('the freeing event', () => space.events.find((entry) => entry.childId === ADOPTED.id && /freed itself/.test(entry.text)));
  space.events.length = 0;
  assert.match(await space.parent.tool('peer_send', { to: ADOPTED.id, text: 'Farewell.' }), /took it/);
  await until('the peer message', () => kid(space, ADOPTED.id).messages.find((message) => message.text === 'Farewell.'));
  assert.match(await adopted.tool('peer_send', { to: space.parentId, text: 'Goodbye.' }), /Sent to/);
  const back = await until('the reply on the former parent', () => space.events.find((entry) => entry.event === 'peer-message' && /Goodbye\./.test(entry.text)));
  assert.equal(back.childId, ADOPTED.id);
  await assert.rejects(adopted.tool('agent_free', { child: space.parentId }), /freed: no parent holds/);
  assert.deepEqual(typed(space.fake), [], 'nothing was typed into any pane');
});

test('a child frees itself from its parent, and its former parent hears of it once and never again', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  const writer = kid(space, WRITER.id).client;

  // An event about the child that the parent has not read yet must not outlive the freeing.
  space.ack.on = false;
  space.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: WRITER.pane, agent_status: 'working', state_change_seq: 1 } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  space.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: WRITER.pane, agent_status: 'idle', state_change_seq: 2, completion_seq: 1 } });
  const waiting = await until('an unread idle event for the child', () => space.events.find((entry) => entry.childId === WRITER.id && entry.event === 'idle' && !entry.read));

  // The child asks in the parent's own terms: its address, or its own child id, means "end this supervision".
  const reply = await writer.tool('agent_free', { child: space.parentId, reason: 'it has its own work now' });
  assert.match(reply, new RegExp(`You are free.*address ${WRITER.id}`, 's'));
  assert.match(reply, /raise your own depth ceiling with agent_patch, depth \{\"levels\": n\} and no agent/);
  assert.match(reply, new RegExp(`peer_send to ${space.parentId}`));
  assert.match(reply, /former parent heard/);

  const parent = readParent(space.parentId);
  assert.deepEqual(parent?.children.map((child) => child.id), [SIBLING.id], 'the child left the registry');
  const freed = parent?.freed?.find((entry) => entry.id === WRITER.id);
  assert.equal(freed?.freedBy, WRITER.id, 'the history names the session that asked: the child');
  assert.equal(freed?.reason, 'it has its own work now');
  assert.ok(freed?.freedAt);
  const own = readPeerBook(WRITER.id);
  const held = readPeerBook(space.parentId);
  assert.equal(own?.freed?.askedBy, 'child');
  assert.equal(own?.freed?.by, space.parentId, 'the child\'s record still names the parent it left');
  assert.equal(own?.peers.find((entry) => entry.address === space.parentId)?.relation, 'former-parent');
  const toChild = held?.peers.find((entry) => entry.address === WRITER.id);
  assert.equal(toChild?.relation, 'freed-child');
  assert.equal(toChild?.askedBy, 'child');
  assert.equal(toChild?.token, own?.peers.find((entry) => entry.address === space.parentId)?.token, 'one token for the pair');

  // The former parent hears of the freeing once.
  const heard = await until('the freeing event', () => space.events.find((entry) => entry.childId === WRITER.id && /freed itself/.test(entry.text)));
  assert.match(heard.text, new RegExp(`peer_send to ${WRITER.id}`));
  // The unread event that waited for it is gone from the daemon, not delivered later.
  const inspector = await DaemonClient.connect({ harness: 'claude-code', session: `parent-${path.basename(space.root)}`, cwd: space.root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: space.fake.socketPath }, { socketPath: space.socketPath, home: space.home, spawn: false });
  const stillWaiting = await inspector.pending();
  await inspector.close();
  assert.ok(stillWaiting.every((entry) => entry.receipt !== waiting.receipt), 'the unread event of the freed child did not survive the freeing');
  // The freeing event itself is the one entry the parent may still take.
  assert.ok(stillWaiting.some((entry) => /freed itself/.test(entry.text)), 'the freeing event waited for the parent');
  space.ack.on = true;
  space.events.length = 0;

  // Then it is woken by nothing the child does: work, a report, idle, an exit.
  for (const pane of [WRITER.pane, SIBLING.pane]) space.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: pane, agent_status: 'working', state_change_seq: 2 } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await assert.rejects(writer.tool('parent_report', { status: 'done', text: 'finished' }), /freed/);
  for (const pane of [WRITER.pane, SIBLING.pane]) space.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: pane, agent_status: 'idle', state_change_seq: 3, completion_seq: 2 } });
  // The sibling's turn still wakes the parent, which proves the watcher ran.
  await until('the sibling\'s idle event', () => space.events.find((entry) => entry.childId === SIBLING.id && entry.event === 'idle'));
  space.world.emit({ event: 'pane_exited', data: { pane_id: WRITER.pane, exit_code: 0 } });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(space.events.filter((entry) => entry.childId === WRITER.id).every((entry) => entry.event === 'peer-message'), 'not one turn of the freed child reached its former parent');
  const spool = fs.existsSync(spoolPath(space.parentId)) ? fs.readFileSync(spoolPath(space.parentId), 'utf8') : '';
  assert.doesNotMatch(spool, /finished/, 'the report it tried reached no spool of its former parent');

  // The two still reach each other as peers, in both directions.
  assert.match(await space.parent.tool('peer_send', { to: WRITER.id, text: 'Are you done?' }), /took it/);
  await until('the peer message on the freed child', () => kid(space, WRITER.id).messages.find((message) => message.text === 'Are you done?'));
  assert.match(await writer.tool('peer_send', { to: space.parentId, text: 'Done, and free.' }), /Sent to/);
  const back = await until('the reply on the former parent', () => space.events.find((entry) => entry.event === 'peer-message' && /Done, and free\./.test(entry.text)));
  assert.equal(back.childId, WRITER.id);
  assert.deepEqual(typed(space.fake), [], 'nothing was typed into any pane');

  // Nothing treats it as a child any more, and the freeing cannot be undone.
  for (const [tool, args] of [['agent_read', { child: 'writer' }], ['agent_stop', { child: 'writer' }], ['agent_spawn', { resume: 'writer', prompt: 'More.' }]] as const) {
    await assert.rejects(space.parent.tool(tool, args as Record<string, unknown>), new RegExp(`${WRITER.name} is your peer, not your child, because (?:this session freed it|it freed itself at its own request) at .*Adopt it back with agent_adopt`, 's'), tool);
  }
  // Keys go into a pane, and a peer's pane is not this session's.
  await assert.rejects(space.parent.tool('agent_send', { child: 'writer', keys: ['enter'] }), new RegExp(`${WRITER.name} is a peer, not your child: .*Keys go into a pane, and a peer's pane is not this session's, so nothing was sent`, 's'));
  await assert.rejects(writer.tool('agent_free', { child: space.parentId }), /freed: no parent holds/);
  await assert.rejects(space.parent.tool('agent_free', { child: 'writer' }), new RegExp(`${WRITER.name} is your peer, not your child`, 's'));

  // The record says who freed whom and when, in the parent's list and in doctor.
  const list = await space.parent.tool('agent_list', {});
  assert.match(list, new RegExp(`${WRITER.name} \\(${WRITER.id}\\) freed itself at`));
  assert.match(list, new RegExp(`peer_send to ${WRITER.id}`));
  const lines = peerDoctorLines();
  assert.ok(lines.some((line) => line.includes(`${WRITER.name} (${WRITER.id})`) && /freed itself/.test(line)), lines.join('\n'));
  // The freed child's own list says what it is, and never names its former sibling.
  const ownList = await writer.tool('agent_list', {});
  assert.match(ownList, /freed agent/);
  assert.doesNotMatch(ownList, new RegExp(`${SIBLING.id}|${SIBLING.name}`), 'it learns nothing of its former sibling');
});

test('a session that frees itself drops its former parent\'s record from its own registry, matched by the adoption child id the peer book keeps (issue #394)', async (t) => {
  const adoptionId = 'a0d0b7e0a0d0b7e0';
  let own = '';
  const space = await room(t, [WRITER, SIBLING], ({ root, parentId: pid, world }) => {
    world.add({ pane_id: PARTY_PANE, agent: 'claude', agent_status: 'idle', name: 'the-parent' });
    world.add({ pane_id: BYSTANDER.pane, agent: 'claude', agent_status: 'idle', name: BYSTANDER.name });
    // The parent session answers to an adoption's child id here, so its registry id is not the only address that names it.
    mutateParent(pid, (kept) => {
      kept.childId = adoptionId;
    });
    own = ownRegistry(root, WRITER, { id: adoptionId, name: 'the-parent', pane: PARTY_PANE });
  });
  const writer = kid(space, WRITER.id);
  const notices: OutboxEntry[] = [];
  writer.client.onEvents((entries) => notices.push(...entries));
  assert.deepEqual(readParent(own)?.children.map((child) => child.id).sort(), [BYSTANDER.id, adoptionId].sort(), 'the freed session holds the party as a child before the freeing');

  // While the mirror stands, the party's turns arrive as a child's: the notice the operator reported.
  await finishes(space, PARTY_PANE, 1);
  await until('a turn of the party to arrive as a child\'s', () => notices.find((entry) => entry.childId === adoptionId));

  // The freed session asks for it, naming its former parent.
  assert.match(await writer.client.tool('agent_free', { child: space.parentId, reason: 'it owns its work now' }), /You are free/);
  assert.deepEqual(readParent(own)?.children.map((child) => child.id), [BYSTANDER.id], 'the mirror went with the freeing, and the child it still holds stayed');

  // Then nothing about the party arrives as a child's. The bystander's turn still does, which proves the watcher ran.
  notices.length = 0;
  await finishes(space, BYSTANDER.pane, 1);
  await until('a turn of the child the freed session still holds', () => notices.find((entry) => entry.childId === BYSTANDER.id));
  await finishes(space, PARTY_PANE, 2);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(notices.filter((entry) => entry.childId === adoptionId), [], 'not one turn of the party reached the freed session as a child\'s');
  assert.deepEqual(typed(space.fake), [], 'nothing was typed into any pane');
});

test('a freeing drops the party\'s record from the freed session\'s own registry, matched by its registry id (issue #394)', async (t) => {
  // Its harness reported a session, so its own registry is found by that spelling rather than by its connection.
  const writerKid: Kid = { ...WRITER, session: 'ea5e0000-0000-4000-8000-0000000c1a00' };
  let own = '';
  const space = await room(t, [writerKid, SIBLING], ({ root, parentId: pid, world }) => {
    world.add({ pane_id: PARTY_PANE, agent: 'claude', agent_status: 'idle', name: 'the-parent' });
    world.add({ pane_id: BYSTANDER.pane, agent: 'claude', agent_status: 'idle', name: BYSTANDER.name });
    own = ownRegistry(root, writerKid, { id: pid, name: 'the-parent', pane: PARTY_PANE });
  });
  const writer = kid(space, WRITER.id);
  const notices: OutboxEntry[] = [];
  writer.client.onEvents((entries) => notices.push(...entries));
  await finishes(space, PARTY_PANE, 1);
  await until('a turn of the party to arrive as a child\'s', () => notices.find((entry) => entry.childId === space.parentId));

  assert.match(await space.parent.tool('agent_free', { child: 'writer' }), /writer is free/);
  assert.deepEqual(readParent(own)?.children.map((child) => child.id), [BYSTANDER.id], 'the mirror went with the freeing');
  notices.length = 0;
  await finishes(space, BYSTANDER.pane, 1);
  await until('a turn of the child the freed session still holds', () => notices.find((entry) => entry.childId === BYSTANDER.id));
  await finishes(space, PARTY_PANE, 2);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(notices.filter((entry) => entry.childId === space.parentId), [], 'not one turn of the party reached the freed session as a child\'s');
});

test('a parent frees an adopted session, which hears once and keeps its peer address', async (t) => {
  const space = await room(t, [ADOPTED, SIBLING]);
  const reply = await space.parent.tool('agent_free', { child: ADOPTED.name, reason: 'the hand-started one is done' });
  assert.match(reply, new RegExp(`hand-made is free.*address ${ADOPTED.id}`, 's'));
  const parent = readParent(space.parentId);
  assert.deepEqual(parent?.children.map((child) => child.id), [SIBLING.id]);
  assert.equal(parent?.freed?.[0]?.freedBy, space.parentId, 'the parent asked');
  assert.equal(readPeerBook(ADOPTED.id)?.freed?.askedBy, undefined);
  assert.equal(readParent(parentId('claude-code', ADOPTED.session as string))?.childId, ADOPTED.id, 'its own record took the child id');
  const notice = await until('the freeing notice', () => kid(space, ADOPTED.id).messages.find((message) => /freed by/.test(message.text)));
  assert.match(notice.text, new RegExp(`peer_send to ${space.parentId}`));
  assert.deepEqual(typed(space.fake), [], 'nothing was typed into any pane');
  // It still reaches its former parent, with the token the pair shares.
  assert.match(await kid(space, ADOPTED.id).client.tool('peer_send', { to: space.parentId, text: 'Noted, and free.' }), /Sent to/);
  const back = await until('the reply on the former parent', () => space.events.find((entry) => entry.event === 'peer-message' && /Noted, and free\./.test(entry.text)));
  assert.equal(back.childId, ADOPTED.id);
});

test('a child cannot free its sibling by naming it, and nothing changes', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  const writer = kid(space, WRITER.id).client;
  const refused = await writer.tool('agent_free', { child: SIBLING.name }).then(
    () => assert.fail('a child freed its sibling'),
    (error: Error) => error.message,
  );
  assert.match(refused, /No child of this session matches/);
  assert.equal(readParent(space.parentId)?.children.length, 2, 'nothing changed');
  assert.equal(readPeerBook(SIBLING.id), undefined);
  assert.equal(readPeerBook(WRITER.id), undefined);
});

test('a freed child keeps the ceiling it had, and raises its own with the depth field of agent_patch (issue #796)', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  // Its parent had granted it one level past the default.
  updateChild(space.parentId, WRITER.id, (entry) => {
    entry.maxDepth = 3;
  });
  const writer = kid(space, WRITER.id).client;
  assert.match(await writer.tool('agent_patch', {}), /depth: ceiling 3, at depth 1/);
  await space.parent.tool('agent_free', { child: 'writer' });
  assert.match(await writer.tool('agent_patch', {}), /depth: ceiling 3, at depth 1/, 'the freeing keeps the ceiling the child had');

  const raised = await writer.tool('agent_patch', { depth: { levels: 4, reason: 'the chat bot delegates a fix to a child' } });
  assert.match(raised, /^writer: depth ceiling raised to 5\./);
  assert.match(await writer.tool('agent_patch', {}), /depth: ceiling 5, at depth 1, last raised by writer at .*: the chat bot delegates a fix to a child/);
  // A ceiling never comes down, and a raise it already covers changes nothing.
  assert.match(await writer.tool('agent_patch', { depth: { levels: 2 } }), /ceiling still 5/);
  await assert.rejects(writer.tool('agent_patch', { depth: { levels: 0 } }), /Levels 0 refuses an open request, and nobody asks a freed session for depth/);
  // Its own name, which its peer book keeps, patches the session itself.
  assert.match(await writer.tool('agent_patch', { agent: 'writer', depth: { levels: 5 } }), /^writer: depth ceiling raised to 6\./);
  // A spawn past the ceiling points the freed session at its own raise, not at a parent it no longer has.
  const own = listParents().find((entry) => entry.childId === WRITER.id);
  assert.ok(own);
  assert.match(tooDeep(own, 6, 'helper'), /This session was freed, so no parent grants it depth: raise your own ceiling with agent_patch/);
  assert.equal(readParent(space.parentId)?.children.some((entry) => entry.id === WRITER.id), false, 'the raise wrote nothing to the former parent');
});

test('a child that was not freed still cannot raise its own ceiling, beside a sibling that was (issue #796)', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  await space.parent.tool('agent_free', { child: 'writer' });
  await assert.rejects(kid(space, SIBLING.id).client.tool('agent_patch', { depth: { levels: 3 } }), /Field depth, from this session about itself: refused\. A ceiling is a parent's grant to a child/);
  assert.equal(readParent(space.parentId)?.children.find((entry) => entry.id === SIBLING.id)?.maxDepth, undefined);
});

test('a freed child is refused by name by each call that would act as its parent here', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  await space.parent.tool('agent_free', { child: 'writer' });
  const refusal = new RegExp(`writer is your peer, not your child, because this session freed it at .*Adopt it back with agent_adopt.*Its address is ${WRITER.id}, and peer_send reaches it without adopting`, 's');
  // The ways a parent acts on a child, against this machine's registry, which keeps the freeing.
  await assert.rejects(space.parent.tool('agent_read', { child: 'writer' }), refusal);
  await assert.rejects(space.parent.tool('agent_restart', { target: 'writer' }), refusal);
  await assert.rejects(space.parent.tool('agent_stop', { child: 'writer' }), refusal);

  // Freeing ends supervision, not the conversation: the pair still reach each other, and this daemon checks the token.
  assert.match(await space.parent.tool('peer_send', { to: WRITER.id, text: 'One question.' }), /Sent to writer: writer's session took it/);
  await until('the peer message in the freed child\'s session', () => kid(space, WRITER.id).messages.find((message) => message.text === 'One question.'));
});

test('agent_send reaches a freed child as a peer, in its session, and its reply says it is a peer, not a child', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  await space.parent.tool('agent_free', { child: 'writer' });
  // The watcher may write pane facts while this runs, so compare the children and the freed history, which are what a message would change.
  const before = JSON.stringify(readParent(space.parentId)?.children);
  const freedBefore = JSON.stringify(readParent(space.parentId)?.freed);
  const peerBook = fs.readFileSync(peerBookPath(space.parentId), 'utf8');

  // By name, by address and by pane: each names the same peer, which the freeing gave this session.
  for (const [named, text] of [['writer', 'By name.'], [WRITER.id, 'By address.'], [WRITER.pane, 'By pane.']] as const) {
    const reply = await space.parent.tool('agent_send', { child: named, text });
    assert.match(reply, new RegExp(`^writer is a peer, not your child: it was freed at \\S+ \\(by this session\\), and its address is ${WRITER.id}\\. Sent as a peer message: Sent to writer: writer's session took it as message m-`), named);
    const got = await until(`the message sent ${text}`, () => kid(space, WRITER.id).messages.find((message) => message.text === text));
    assert.match(got.from, /your peer/, 'it arrives as a peer\'s message, not a parent\'s');
  }
  assert.deepEqual(typed(space.fake), [], 'nothing was typed into any pane');
  assert.equal(JSON.stringify(readParent(space.parentId)?.children), before, 'the parent\'s record keeps no message for a peer, so nothing reads it as a child\'s');
  assert.equal(JSON.stringify(readParent(space.parentId)?.freed), freedBefore, 'the freed history stays as it was');
  assert.equal(fs.readFileSync(peerBookPath(space.parentId), 'utf8'), peerBook, 'the peer book gains nothing');

  // The other way: the freed child names its former parent by address, and it hears the message at its next turn.
  const back = await kid(space, WRITER.id).client.tool('agent_send', { child: space.parentId, text: 'Back to you.' });
  assert.match(back, new RegExp(`is a peer, not your child: it was your parent until \\S+, and its address is ${space.parentId}\\. Sent as a peer message: Sent to `));
  const event = await until('the peer event', () => space.events.find((entry) => entry.event === 'peer-message' && /Back to you\./.test(entry.text)));
  assert.equal(event.childId, WRITER.id);

  // A freed child holds no address for its former sibling, so agent_send reaches no one there.
  await assert.rejects(kid(space, WRITER.id).client.tool('agent_send', { child: SIBLING.id, text: 'hi' }), /No child of this session matches/);
  assert.equal(kid(space, SIBLING.id).messages.filter((message) => message.text === 'hi').length, 0);
  assert.deepEqual(typed(space.fake), [], 'still nothing typed');
});

test('a live child that shares a name with a freed peer takes agent_send, and the peer gets nothing', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  await space.parent.tool('agent_free', { child: 'writer' });
  // A later child takes the freed one's name: the caller who names it means its child.
  mutateParent(space.parentId, (kept) => {
    const live = kept.children.find((child) => child.id === SIBLING.id);
    if (live) live.name = 'writer';
  });
  const reply = await space.parent.tool('agent_send', { child: 'writer', text: 'Which writer?' });
  assert.doesNotMatch(reply, /peer/, 'the reply speaks of a child, not a peer');
  await until('the message in the live child\'s session', () => kid(space, SIBLING.id).messages.find((message) => message.text === 'Which writer?'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(kid(space, WRITER.id).messages.filter((message) => message.text === 'Which writer?').length, 0, 'the freed peer got nothing');
  assert.equal(readParent(space.parentId)?.children.find((child) => child.id === SIBLING.id)?.messages?.length, 1, 'the live child\'s record keeps the message');

  // The freed peer is still reached by its address, which no child answers to.
  assert.match(await space.parent.tool('agent_send', { child: WRITER.id, text: 'The freed one.' }), /writer is a peer, not your child/);
  await until('the message in the freed peer\'s session', () => kid(space, WRITER.id).messages.find((message) => message.text === 'The freed one.'));
});

test('agent_send refuses a freed name it cannot pick one peer for, and a freed child whose address the book lost', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  await space.parent.tool('agent_free', { child: 'writer' });
  await space.parent.tool('agent_free', { child: 'lighthouse' });
  // Two freed agents under one name: a guess could reach the wrong one.
  mutateParent(space.parentId, (kept) => {
    for (const entry of kept.freed ?? []) entry.name = 'twin';
  });
  const refused = await space.parent.tool('agent_send', { child: 'twin', text: 'Which one?' }).then(
    () => assert.fail('a message went to one of two peers by a shared name'),
    (error: Error) => error.message,
  );
  assert.match(refused, /"twin" names 2 agents this session freed/);
  assert.match(refused, new RegExp(`${WRITER.id}.*${SIBLING.id}|${SIBLING.id}.*${WRITER.id}`, 's'));
  assert.match(refused, /Nothing was sent/);

  // A freed entry whose pair the peer book no longer holds has no token to send with.
  const book = JSON.parse(fs.readFileSync(peerBookPath(space.parentId), 'utf8')) as { peers: { address: string }[] };
  book.peers = book.peers.filter((entry) => entry.address !== WRITER.id);
  fs.writeFileSync(peerBookPath(space.parentId), JSON.stringify(book));
  await assert.rejects(space.parent.tool('agent_send', { child: WRITER.id, text: 'Lost?' }), new RegExp(`is a peer, not your child: .*You hold no address "${WRITER.id}".*Nothing was sent`, 's'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  for (const id of [WRITER.id, SIBLING.id]) assert.equal(kid(space, id).messages.filter((message) => /Which one\?|Lost\?/.test(message.text)).length, 0);
  assert.deepEqual(typed(space.fake), [], 'nothing was typed into any pane');
});

test('freeing waits for a live secret grant to be closed, because the record that closes it leaves with the child', async (t) => {
  const space = await room(t, [WRITER, SIBLING]);
  const keys = await newSealKeys();
  const now = Date.now();
  const request = addRequest(space.parentId, WRITER.id, { name: 'BENCH_TOKEN', purpose: 'the shared bench', requestedBy: 'child', kid: keys.kid, publicKey: keys.publicKey, now });
  recordGrant(space.parentId, WRITER.id, { request, kid: keys.kid, sealed: await sealValue(keys.publicKey, 'test-grant-value-4d2b'), source: 'sealed', until: now + 900_000, by: 'the parent', at: now });

  await assert.rejects(space.parent.tool('agent_free', { child: 'writer' }), /holds a live secret grant .*BENCH_TOKEN.*secret_revoke/s);
  assert.ok(readParent(space.parentId)?.children.some((entry) => entry.id === WRITER.id), 'the child is still a child');
  assert.equal(readPeerBook(WRITER.id), undefined, 'no freeing was recorded');

  // Closing the grant allows the freeing, so the grant is what held it.
  revokeGrant(space.parentId, WRITER.id, request.id, 'the bench is done', Date.now());
  assert.match(await space.parent.tool('agent_free', { child: 'writer' }), /writer is free/);
});
