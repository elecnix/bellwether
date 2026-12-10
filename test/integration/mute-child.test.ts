// Tier 2: a child that cannot report is told to its parent (issue #552). A
// daemon restart can leave a live child whose adapter predates the new
// daemon, so its hello is refused, or whose Bellwether server never says
// hello again, so nothing it holds offers parent_report. Before, the parent saw
// silence that looked like a child with nothing to say. Now the parent gets
// one event that names the child and what it lost, agent_list marks the child,
// the refusal the child reads names the remedy, and doctor names the child.
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon, type Daemon } from '../../src/daemon/server.ts';
import { DAEMON_PROTOCOL } from '../../src/daemon/protocol.ts';
import { describeUpgrade, gatherUpgrade } from '../../src/daemon/upgrade-status.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const GRACE_MS = 300;
/**
 * The grace for a case whose child connects before the daemon's first check:
 * long enough that a loaded machine connects the parent and the child before
 * the check, which a 300 ms grace does not promise.
 */
const CONNECTED_GRACE_MS = 3_000;
const CHILD_PANE = 'w1:p5';
const CHILD_SESSION = '7c1d2e3f-0000-4000-8000-0000000c0552';

interface Room {
  root: string;
  home: string;
  socketPath: string;
  fake: FakeHerdr;
  daemon: Daemon;
  parentId: string;
  child: ChildRecord;
  parent: DaemonClient;
  events: OutboxEntry[];
  /** The hello an adapter of this child sends: from its pane, with its child id. */
  childHello: () => Parameters<typeof DaemonClient.connect>[0];
}

/** A parent with one live Claude Code child in the registry, then a daemon that starts and finds it. */
async function room(t: test.TestContext, graceMs = GRACE_MS): Promise<Room> {
  const { root, home } = isolate(t, 'bellwether-mute-');
  const world = fakeWorld('w1');
  world.add({ pane_id: CHILD_PANE, agent: 'claude', agent_status: 'idle', name: 'quiet-reviewer', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: CHILD_SESSION } });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const stamp = new Date().toISOString();
  const child: ChildRecord = { id: 'fake-mute-552', name: 'quiet-reviewer', kind: 'claude', harness: 'claude-code', paneId: CHILD_PANE, host: 'local', cwd: root, startedAt: stamp, lastStatus: 'idle', statusChangedAt: stamp, depth: 1, lastBusyAt: stamp, session: { kind: 'id', value: CHILD_SESSION } };
  const session = `parent-${path.basename(root)}`;
  const parentId = saveParent(emptyParent('claude-code', session, root, { paneId: 'w1:p0', workspaceId: 'w1', children: [child] })).id;
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false, muteGraceMs: graceMs });
  const parent = await DaemonClient.connect({ harness: 'claude-code', session, cwd: root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: fake.socketPath }, { socketPath, home, spawn: false });
  const events: OutboxEntry[] = [];
  parent.onEvents((entries) => events.push(...entries));
  t.after(async () => {
    await parent.close();
    await daemon.close();
    await fake.stop();
  });
  const childHello = () => ({ harness: 'claude-code' as const, session: CHILD_SESSION, cwd: root, host: os.hostname(), paneId: CHILD_PANE, depth: 1, herdrSocket: fake.socketPath, childId: child.id, reportsTo: parentId, accepts: ['message', 'tools'] });
  return { root, home, socketPath, fake, daemon, parentId, child, parent, events, childHello };
}

async function until<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A hello from an adapter older than the daemon: its parent block lacks the herdr socket, cwd and host a newer hello carries. */
async function olderHello(socketPath: string, childId: string): Promise<{ code: string; message: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let buffer = '';
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      const line = buffer.split('\n')[0];
      if (!buffer.includes('\n') || !line) return;
      socket.end();
      resolve(JSON.parse(line) as { code: string; message: string });
    });
    socket.write(`${JSON.stringify({ type: 'hello', protocol: DAEMON_PROTOCOL, client: '0.1.21', parent: { harness: 'claude-code', session: CHILD_SESSION, paneId: CHILD_PANE, childId } })}\n`);
  });
}

/** The distinct mute events the parent got: a test parent never marks an event read, so the daemon offers it again, under the same receipt. */
const muteEvents = (space: Room): OutboxEntry[] => [...new Map(space.events.filter((entry) => entry.event === 'mute' && entry.childId === space.child.id).map((entry) => [entry.receipt, entry])).values()];

test('a child whose hello is refused reads the remedy, and its parent hears once that it cannot report', async (t) => {
  const space = await room(t);
  const refusal = await olderHello(space.socketPath, space.child.id);
  assert.equal(refusal.code, 'invalid_hello');
  assert.match(refusal.message, /^the parent needs a session, cwd, host and herdr socket/, 'the refusal keeps the text an older caller matches');
  assert.match(refusal.message, /predates this daemon/, 'the refusal says the adapter is older than the daemon');
  assert.match(refusal.message, /restart/i, 'the refusal says what restores the channel');
  assert.match(refusal.message, new RegExp(`bellwether report --child ${space.child.id}`), 'the refusal gives the shell report meanwhile');

  const [event] = await until('the mute event', () => muteEvents(space).length > 0 && muteEvents(space));
  assert.match(event?.text ?? '', /quiet-reviewer/, 'the event names the child');
  assert.match(event?.text ?? '', /parent_report/, 'the event names what it lost');
  assert.match(event?.text ?? '', /refused/, 'the event says its hello was refused');
  assert.match(event?.text ?? '', /agent_restart/, 'the event gives the parent the remedy');

  // A second refused hello in the same run tells the parent nothing new.
  await olderHello(space.socketPath, space.child.id);
  await sleep(GRACE_MS * 3);
  assert.equal(muteEvents(space).length, 1, 'one event per run');

  assert.ok(readParent(space.parentId)?.children[0]?.mute, 'the record keeps the mark');
  assert.match(await space.parent.tool('agent_list', {}), /quiet-reviewer\t[^\n]*\bcannot report\b/, 'agent_list marks the child in its row');

  const doctor = describeUpgrade(await gatherUpgrade(space.home, space.socketPath)).lines.join('\n');
  assert.match(doctor, new RegExp(`quiet-reviewer \\(child ${space.child.id}\\)[^\\n]*cannot report`), 'doctor names the child');
});

test("a daemon that starts and finds a live child whose Bellwether server never says hello again tells its parent (#552's third comment)", async (t) => {
  const space = await room(t);
  // The plugin's own server in the child's session comes back, with the pane and no child id, so it offers no parent_report. The child's own server does not.
  const plugin = await DaemonClient.connect({ harness: 'claude-code', session: CHILD_SESSION, cwd: space.root, host: os.hostname(), paneId: CHILD_PANE, depth: 0, herdrSocket: space.fake.socketPath, accepts: ['tools'] }, { socketPath: space.socketPath, home: space.home, spawn: false });
  t.after(() => plugin.close());

  const [event] = await until('the mute event', () => muteEvents(space).length > 0 && muteEvents(space));
  assert.match(event?.text ?? '', /quiet-reviewer/);
  assert.match(event?.text ?? '', /parent_report/);
  assert.match(event?.text ?? '', /without its child id/, 'the event says a server is connected but not as this child');
  const doctor = describeUpgrade(await gatherUpgrade(space.home, space.socketPath)).lines.join('\n');
  assert.match(doctor, new RegExp(`quiet-reviewer \\(child ${space.child.id}\\)[^\\n]*cannot report`));
});

test('a child whose own server says hello again within the grace is never called mute', async (t) => {
  const space = await room(t, CONNECTED_GRACE_MS);
  const own = await DaemonClient.connect(space.childHello(), { socketPath: space.socketPath, home: space.home, spawn: false });
  t.after(() => own.close());
  await sleep(CONNECTED_GRACE_MS * 2);
  assert.equal(muteEvents(space).length, 0);
  assert.equal(readParent(space.parentId)?.children[0]?.mute, undefined);
  assert.doesNotMatch(await space.parent.tool('agent_list', {}), /cannot report/);
});

test('a mute child whose own server comes back loses the mark, and the parent is not told twice', async (t) => {
  const space = await room(t);
  await until('the mute event', () => muteEvents(space).length > 0);
  const own = await DaemonClient.connect(space.childHello(), { socketPath: space.socketPath, home: space.home, spawn: false });
  t.after(() => own.close());
  await until('the mark to go', () => readParent(space.parentId)?.children[0]?.mute === undefined);
  assert.doesNotMatch(await space.parent.tool('agent_list', {}), /cannot report/);
  await sleep(GRACE_MS * 3);
  assert.equal(muteEvents(space).length, 1);
});

test("a child whose own server leaves and never comes back is told to its parent, with the time it left", async (t) => {
  const space = await room(t, CONNECTED_GRACE_MS);
  const own = await DaemonClient.connect(space.childHello(), { socketPath: space.socketPath, home: space.home, spawn: false });
  await sleep(CONNECTED_GRACE_MS * 2);
  assert.equal(muteEvents(space).length, 0, 'a connected child is not mute');
  await own.close();
  const [event] = await until('the mute event', () => muteEvents(space).length > 0 && muteEvents(space));
  assert.match(event?.text ?? '', /its last connection to this machine's daemon that offered parent_report closed at/);
});
