// Tier 2: a session gives a child to another session in one call (issue #600).
// The daemon runs in process against the fake herdr, the giver is a daemon
// client, and each child is a bare daemon client that says hello the way its
// own Bellwether adapter would. The cases prove what the two-step hand-over
// lost: the child keeps a parent at every moment, its reports and its unread
// events reach the recipient, and the session behind it needs nothing new to
// report there. A return hands it back, once, with its reason.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { promptPath } from '../../src/core/paths.ts';
import { addObserver } from '../../src/core/observers.ts';
import { emptyParent, mutateParent, parentId, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { store } from '../../src/core/store/index.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient, postReport } from '../../src/daemon/client.ts';
import { formatRequest, type InboxMessage, type ParentHello } from '../../src/daemon/protocol.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

interface Kid {
  id: string;
  name: string;
  pane: string;
  session: string;
  /** A session Bellwether adopted rather than started: it says hello with its pane and no child id. */
  adopted?: boolean;
  /** No Bellwether adapter runs in its session, so nothing of it says hello at all. */
  offline?: boolean;
}

// No two of these share a word, so a leak of one name into another's text shows.
const WRITER: Kid = { id: 'a1b2c3d4e5f60718', name: 'writer', pane: 'w1:p1', session: '1d0c5e2a-0000-4000-8000-0000000000a1' };
const NANNY: Kid = { id: '9f8e7d6c5b4a3921', name: 'nanny', pane: 'w1:p2', session: '1d0c5e2a-0000-4000-8000-0000000000b2' };
const HANDMADE: Kid = { id: 'c0ffee00c0ffee00', name: 'handmade', pane: 'w1:p4', session: '1d0c5e2a-0000-4000-8000-0000000000c3', adopted: true, offline: true };
const STRANGER: Kid = { id: '0badc0de0badc0de', name: 'stranger', pane: 'w1:p5', session: '1d0c5e2a-0000-4000-8000-0000000000d4' };

function record(kid: Kid): ChildRecord {
  const at = new Date(Date.now() - 60_000).toISOString();
  const file = promptPath(kid.id);
  if (!kid.adopted) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `The brief for ${kid.name}.\n`, { mode: 0o600 });
  }
  const delivery = { path: 'session' as const, via: 'claude-channel', receivedAt: at, readAt: at, takenAt: at, takenBy: 'turn' as const, at };
  return {
    id: kid.id,
    name: kid.name,
    kind: 'claude',
    harness: 'claude-code',
    paneId: kid.pane,
    host: LOCAL_HOST,
    origin: kid.adopted ? 'adopt' : 'spawn',
    startedAt: at,
    lastStatus: 'idle',
    statusChangedAt: at,
    lastBusyAt: at,
    depth: 1,
    session: { kind: 'id' as const, value: kid.session },
    ...(kid.adopted ? {} : { briefs: [{ n: 1, file, at, paneId: kid.pane, delivery }], lastReport: { status: 'progress' as const, text: 'Read the brief.', at: new Date().toISOString(), seq: 1 } }),
  };
}

/** The parent's service, with the real tools, a watcher per session, and the hooks the daemon's own service gives a give. */
function factory(near: HerdrClient, watchers: Map<string, Watcher>): ServiceFactory {
  const hellos = new Map<string, ParentHello>();
  return (parent, id, deps): ParentService => {
    hellos.set(id, parent);
    if (!readParent(id)) saveParent(emptyParent(parent.harness, parent.session, parent.cwd, { host: LOCAL_HOST, depth: parent.depth, ...(parent.childId ? { childId: parent.childId } : {}) }));
    let handler: ((entries: OutboxEntry[]) => void) | undefined;
    const watcher = new Watcher({ client: near, parentId: id, onEntries: (entries) => handler?.(entries), tickMs: 50, limits: { idleMs: 150, blockedMs: 150, stuckMs: 600_000, inactiveMs: 600_000 } });
    watchers.set(id, watcher);
    watcher.start();
    const ctx: ToolContext = {
      client: near,
      parentId: id,
      watcher,
      freed: (owner, childId) => watchers.get(owner)?.forget(childId),
      adopted: (owner, childId) => watchers.get(owner)?.adopted(childId),
      childrenLeft: (owner, childId) => watchers.get(owner)?.forget(childId),
      ownRecords: (child) => [...hellos].filter(([, hello]) => hello.childId === child.id).map(([owner]) => owner),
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
  messages: InboxMessage[];
  events: OutboxEntry[];
  hello: ParentHello;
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
  kids: Map<string, Session>;
  ack: { on: boolean };
  /** Connect one more session of a kid, as an adapter that says hello again does. */
  connect: (kid: Kid) => Promise<Session>;
}

async function room(t: test.TestContext, kids: Kid[]): Promise<Room> {
  const { root, home } = isolate(t, 'bellwether-give-');
  const world = fakeWorld('w1');
  const session = `parent-${path.basename(root)}`;
  // The parent runs in a pane of its own, as every session does, so herdr lists it there (issue #622).
  world.add({ pane_id: 'w1:p0', agent: 'claude', agent_status: 'idle', name: 'parent', agent_session: { agent: 'claude', kind: 'id', source: 'herdr', value: session } });
  for (const kid of kids) world.add({ pane_id: kid.pane, agent: 'claude', agent_status: 'idle', name: kid.name, agent_session: { agent: 'claude', kind: 'id', source: 'herdr', value: kid.session } });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const near = new HerdrClient({ socketPath: fake.socketPath });
  const socketPath = path.join(home, 'daemon.sock');
  const watchers = new Map<string, Watcher>();
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false, messageAckMs: 2_000, factory: factory(near, watchers) });
  const parentIdHere = saveParent(emptyParent('claude-code', session, root, { paneId: 'w1:p0', workspaceId: 'w1', host: LOCAL_HOST })).id;
  for (const kid of kids) upsertChild(parentIdHere, record(kid));
  const parent = await DaemonClient.connect({ harness: 'claude-code', session, cwd: root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: fake.socketPath }, { socketPath, home, spawn: false });
  const events: OutboxEntry[] = [];
  const ack = { on: true };
  parent.onEvents((entries) => {
    events.push(...entries);
    if (ack.on) parent.receipts(entries.filter((entry) => !entry.read).map((entry) => entry.receipt));
  });
  const sessions: DaemonClient[] = [];
  const connect = async (kid: Kid): Promise<Session> => {
    const hello: ParentHello = { harness: 'claude-code', session: kid.session, cwd: root, host: os.hostname(), paneId: kid.pane, depth: 1, herdrSocket: fake.socketPath, ...(kid.adopted ? {} : { childId: kid.id, reportsTo: parentIdHere }), accepts: ['message', 'tools'] };
    const client = await DaemonClient.connect(hello, { socketPath, home, spawn: false });
    sessions.push(client);
    const messages: InboxMessage[] = [];
    const seen: OutboxEntry[] = [];
    client.onMessage((message) => {
      messages.push(message);
      client.messageAck(message.id, 'queued', { via: 'claude-channel' });
    });
    client.onEvents((entries) => {
      seen.push(...entries);
      client.receipts(entries.filter((entry) => !entry.read).map((entry) => entry.receipt));
    });
    return { client, messages, events: seen, hello };
  };
  const connected = new Map<string, Session>();
  for (const kid of kids) if (!kid.offline) connected.set(kid.id, await connect(kid));
  t.after(async () => {
    for (const client of sessions) await client.close();
    await parent.close();
    await daemon.close();
    await fake.stop();
  });
  return { root, home, socketPath, world, fake, parentId: parentIdHere, parent, events, kids: connected, ack, connect };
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

function kid(space: Room, id: string): Session {
  const found = space.kids.get(id);
  assert.ok(found, `no session for ${id}`);
  return found;
}

/** The registry the recipient's own session keeps, which a give writes the child into. */
function ownRegistry(kid: Kid): string {
  return parentId('claude-code', kid.session);
}

function typed(fake: FakeHerdr): string[] {
  return fake.requests.filter((request) => request.method === 'agent.prompt' || request.method === 'pane.send_keys' || request.method === 'pane.send_text').map((request) => JSON.stringify(request.params));
}

/** Every registry on this machine that lists a child id, so a case can say the child is held exactly once. */
function holders(childId: string): string[] {
  return store()
    .parents()
    .filter((each) => each.children.some((child) => child.id === childId))
    .map((each) => each.id);
}

test('a give moves the child to one of the caller\'s children in one step, with its id, briefs and thresholds', async (t) => {
  const space = await room(t, [WRITER, NANNY]);
  mutateParent(space.parentId, (kept) => {
    const writer = kept.children.find((child) => child.id === WRITER.id) as ChildRecord & { stuckMs?: number; inactiveMs?: number };
    writer.stuckMs = 90_000;
    writer.inactiveMs = 120_000;
  });
  const reply = await space.parent.tool('agent_give', { child: 'writer', to: 'nanny', reason: 'the nanny watches the writers now' });
  assert.match(reply, new RegExp(`writer is now nanny's child.*keeps child id ${WRITER.id}`, 's'));

  assert.deepEqual(holders(WRITER.id), [ownRegistry(NANNY)], 'the child is in one registry, the recipient\'s');
  const moved = readParent(ownRegistry(NANNY))?.children.find((child) => child.id === WRITER.id);
  assert.ok(moved);
  assert.equal(moved.briefs?.[0]?.file, promptPath(WRITER.id), 'its briefs moved with it');
  assert.equal(moved.stuckMs, 90_000, 'its stuck threshold moved with it');
  assert.equal(moved.inactiveMs, 120_000, 'its inactivity threshold moved with it');
  assert.equal(moved.depth, 2, 'it sits one level under the recipient');
  assert.equal(moved.gifts?.at(-1)?.from, space.parentId);
  assert.equal(moved.gifts?.at(-1)?.reason, 'the nanny watches the writers now');
  assert.equal(readParent(space.parentId)?.given?.at(-1)?.to, ownRegistry(NANNY), 'the giver keeps where the child went');

  // The recipient hears once that it has a new child, and the child hears once who its parent is.
  const told = await until('the recipient\'s notice', () => kid(space, NANNY.id).events.find((entry) => entry.event === 'given'));
  assert.equal(told.childId, WRITER.id);
  assert.match(told.text, /writer \(w1:p1\) is now your child/);
  assert.match(told.text, /the nanny watches the writers now/);
  const notice = await until('the child\'s notice', () => kid(space, WRITER.id).messages.find((message) => /new parent/.test(message.text)));
  assert.match(notice.text, /nanny/);
  assert.match(notice.text, new RegExp(`child id ${WRITER.id}`));
  assert.equal(kid(space, WRITER.id).messages.filter((message) => /new parent/.test(message.text)).length, 1, 'one notice');
  assert.deepEqual(typed(space.fake), [], 'a child whose session takes messages is never typed at');

  // Its report goes to the recipient, and the giver hears nothing of it.
  space.events.length = 0;
  await kid(space, WRITER.id).client.tool('parent_report', { status: 'progress', text: 'Halfway through the chapter.' });
  await until('the report at the recipient', () => kid(space, NANNY.id).events.find((entry) => entry.event === 'report' && entry.text.includes('Halfway through the chapter.')));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(space.events.filter((entry) => entry.childId === WRITER.id), [], 'the giver hears nothing of the child');
});

test('a report that still names the giver lands with the recipient, and a session that says hello again reports there too', async (t) => {
  const space = await room(t, [WRITER, NANNY]);
  await space.parent.tool('agent_give', { child: 'writer', to: 'nanny' });

  // A shell report from before the give names the giver as its parent.
  const posted = await postReport({ parentId: space.parentId, childId: WRITER.id, status: 'progress', text: 'Sent from the old address.', via: 'shell' }, { socketPath: space.socketPath, home: space.home, spawn: false });
  assert.match(posted.text, new RegExp(ownRegistry(NANNY)));
  await until('the old-address report at the recipient', () => kid(space, NANNY.id).events.find((entry) => entry.text.includes('Sent from the old address.')));

  // The adapter connects again, as after a restart of its process, and binds to the record it now has.
  await kid(space, WRITER.id).client.close();
  const again = await space.connect(WRITER);
  await until('parent_report in the new tool list', () => again.client.tools().some((tool) => tool.name === 'parent_report'));
  await again.client.tool('parent_report', { status: 'done', text: 'Finished after the hello.' });
  await until('the later report at the recipient', () => kid(space, NANNY.id).events.find((entry) => entry.text.includes('Finished after the hello.')));
  assert.deepEqual(holders(WRITER.id), [ownRegistry(NANNY)]);
});

test('the child\'s unread events go with it to the recipient', async (t) => {
  const space = await room(t, [WRITER, NANNY]);
  space.ack.on = false;
  await kid(space, WRITER.id).client.tool('parent_report', { status: 'needs-input', text: 'Which title do you want?' });
  await until('the unread report at the giver', () => space.events.find((entry) => entry.childId === WRITER.id && entry.text.includes('Which title do you want?')));
  await space.parent.tool('agent_give', { child: 'writer', to: 'nanny' });
  const moved = await until('the moved report at the recipient', () => kid(space, NANNY.id).events.find((entry) => entry.childId === WRITER.id && entry.text.includes('Which title do you want?')));
  assert.equal(moved.event, 'report');
  assert.ok(!store().outbox(space.parentId).some((entry) => entry.childId === WRITER.id && !entry.read), 'nothing about the child waits at the giver');
});

test('an adopted pane with no adapter takes its notice typed into its pane, the only route it has', async (t) => {
  const space = await room(t, [HANDMADE, NANNY]);
  await space.parent.tool('agent_give', { child: 'handmade', to: 'nanny', reason: 'the nanny holds the hand-made ones' });
  assert.deepEqual(holders(HANDMADE.id), [ownRegistry(NANNY)]);
  const moved = readParent(ownRegistry(NANNY))?.children.find((child) => child.id === HANDMADE.id);
  assert.equal(moved?.origin, 'adopt', 'the recipient holds it as adopted, as the giver did');
  const keys = await until('the typed notice', () => typed(space.fake).find((line) => /new parent/.test(line)));
  assert.match(keys, new RegExp(HANDMADE.pane));
  assert.match(keys, /nanny/);
});

/**
 * Run the daemon's pane pass once, to the end: an observer's first answer
 * comes only after the daemon has followed every session's pane.
 */
async function followPanesOnce(socketPath: string): Promise<void> {
  const name = `pass-${Math.random().toString(36).slice(2, 8)}`;
  const { token } = addObserver(name);
  const socket = net.createConnection(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  const answered = new Promise<void>((resolve) => socket.once('data', () => resolve()));
  socket.write(formatRequest({ type: 'observe', observer: name, token } as never));
  await answered;
  socket.destroy();
}

test('a giver whose connection dropped takes its child back, because herdr still lists its pane (issue #622)', async (t) => {
  const space = await room(t, [WRITER, NANNY]);
  await space.parent.tool('agent_give', { child: 'writer', to: 'nanny' });
  // An adapter that reconnects leaves the session running in its pane with no connection for a moment.
  await space.parent.close();
  await followPanesOnce(space.socketPath);
  assert.equal(readParent(space.parentId)?.paneEnd, undefined, 'herdr lists the giver in its pane, so the pass leaves it running');
  const back = await kid(space, NANNY.id).client.tool('agent_return', { child: 'writer', reason: 'it needs the orchestrator to pick a title' });
  assert.match(back, /writer/);
});

test('a return hands the child back to the session that gave it, once, and only with a reason', async (t) => {
  const space = await room(t, [WRITER, NANNY]);
  await space.parent.tool('agent_give', { child: 'writer', to: 'nanny' });
  const nanny = kid(space, NANNY.id).client;
  await assert.rejects(nanny.tool('agent_return', { child: 'writer' }), /reason/);
  assert.deepEqual(holders(WRITER.id), [ownRegistry(NANNY)], 'a refused return changes nothing');

  const back = await nanny.tool('agent_return', { child: 'writer', reason: 'it needs the orchestrator to pick a title' });
  assert.match(back, /back/);
  assert.deepEqual(holders(WRITER.id), [space.parentId]);
  const told = await until('the giver\'s notice', () => space.events.find((entry) => entry.event === 'given' && entry.childId === WRITER.id));
  assert.match(told.text, /it needs the orchestrator to pick a title/);
  // The giver did not receive it by a give, so it has nothing to return.
  await assert.rejects(space.parent.tool('agent_return', { child: 'writer', reason: 'again' }), /came back to this session by a return/);
});

test('a give to a session that is neither a child nor a peer is refused, with nothing changed', async (t) => {
  const space = await room(t, [WRITER, NANNY]);
  const held = () => JSON.stringify({ children: readParent(space.parentId)?.children.map((child) => child.id), given: readParent(space.parentId)?.given ?? null });
  const before = held();
  await assert.rejects(space.parent.tool('agent_give', { child: 'writer', to: STRANGER.id }), /neither one of this session's children nor a peer/);
  await assert.rejects(space.parent.tool('agent_give', { child: 'writer', to: 'writer' }), /cannot take itself/);
  assert.equal(held(), before, 'a refused give changes nothing');
  assert.deepEqual(holders(WRITER.id), [space.parentId]);
});

test('a concurrent free and give leave the child held by one registry or freed, never by none and never by two', async (t) => {
  const space = await room(t, [WRITER, NANNY]);
  const outcomes = await Promise.allSettled([space.parent.tool('agent_give', { child: 'writer', to: 'nanny' }), space.parent.tool('agent_free', { child: 'writer' })]);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1, outcomes.map((outcome) => (outcome.status === 'rejected' ? (outcome.reason as Error).message : outcome.value)).join('\n'));
  const held = holders(WRITER.id);
  const freed = readParent(space.parentId)?.freed?.some((entry) => entry.id === WRITER.id) === true;
  assert.ok((held.length === 1 && !freed) || (held.length === 0 && freed), `held by ${held.join(', ') || 'nobody'}, freed ${freed}`);
});

test('a freed child that another session adopts reports there under the id its adapter already holds', async (t) => {
  const space = await room(t, [WRITER, NANNY]);
  await space.parent.tool('agent_free', { child: 'writer' });
  await assert.rejects(kid(space, WRITER.id).client.tool('parent_report', { status: 'progress', text: 'Nobody hears this.' }), /freed/);
  // The nanny adopts the freed session's pane, which runs the same session.
  const adopted = await kid(space, NANNY.id).client.tool('agent_adopt', { target: WRITER.pane });
  assert.match(adopted, new RegExp(WRITER.id), 'the adoption keeps the address the adapter already names');
  assert.deepEqual(holders(WRITER.id), [ownRegistry(NANNY)]);
  await until('parent_report back in the tool list', () => kid(space, WRITER.id).client.tools().some((tool) => tool.name === 'parent_report'));
  await kid(space, WRITER.id).client.tool('parent_report', { status: 'progress', text: 'Heard again.' });
  await until('the report at the adopter', () => kid(space, NANNY.id).events.find((entry) => entry.text.includes('Heard again.')));
});

test('a resume a plugin asked for reaches the session that holds the child once, as a resumed event that names who asked (issue #596)', async (t) => {
  const space = await room(t, [WRITER]);
  const { writeReport } = await import('../../src/core/report.ts');
  writeReport({ parentId: space.parentId, childId: WRITER.id, childName: WRITER.name, status: 'progress', text: "writer came back as your child: the person's answer on card card-1 reached it through plugin example-inbox, and Bellwether resumed it in pane w1:p1. Its reports reach you as before.", resumed: { childId: WRITER.id, by: 'inbox', plugin: 'example-inbox', card: 'card-1', at: new Date().toISOString() } });
  const told = await until('the resumed event', () => space.events.find((entry) => entry.event === 'resumed' && entry.childId === WRITER.id));
  assert.match(told.text, /came back as your child: the person's answer on card card-1/);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const resumed = space.events.filter((entry) => entry.event === 'resumed');
  // A push before the receipt lands can carry the entry again; the adapter reads it once, by its receipt.
  assert.equal(new Set(resumed.map((entry) => entry.receipt)).size, 1, 'once');
  assert.equal(space.events.filter((entry) => entry.event === 'report' && entry.childId === WRITER.id).length, 0, 'and never as a report from the child');
});
