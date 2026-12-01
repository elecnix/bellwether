// Tier 2: what a session holds open on herdr, measured against the real
// service on a scratch home (issue #407). Doctor counts the daemon's open herdr
// connections, per session and in total. A Mac with 74 sessions read 65 and
// warned, so these cases answer the question the total cannot: does a session
// hand back what it holds when it ends, and what does a session hold while it
// runs? Each count is read three ways: the session's own line in the daemon's
// `sessions` reply, the daemon's total, and the sockets the fake herdr holds.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parentId as registryId } from '../../src/core/paths.ts';
import { emptyParent, saveParent } from '../../src/core/registry.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { DaemonClient, daemonSessions } from '../../src/daemon/client.ts';
import { DAEMON_PROTOCOL, formatRequest, type ParentHello, type SessionsReply } from '../../src/daemon/protocol.ts';
import { startDaemon, type Daemon } from '../../src/daemon/server.ts';
import { herdrConnectionLines } from '../../src/daemon/upgrade-status.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';

const AT = '2026-12-01T00:00:00.000Z';
const CHILD_PANE = 'w1:p9';

interface Space {
  home: string;
  socket: string;
  herdr: FakeHerdr;
  daemon: Daemon;
  close(): Promise<void>;
}

async function space(): Promise<Space> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-conns-'));
  const socket = path.join(home, 'daemon.sock');
  // herdr knows the child's pane, so the watcher keeps it live.
  const herdr = await startFakeHerdr({
    respond: (request) => (request.method === 'pane.list' ? { result: { type: 'pane_list', panes: [{ pane_id: CHILD_PANE, workspace_id: 'w1', tab_id: 'w1:t9', terminal_id: 'term-9', agent_status: 'working' }] } } : undefined),
  });
  const daemon = await startDaemon({ socketPath: socket, home, idleMs: 60_000, pruneEveryMs: false });
  return {
    home,
    socket,
    herdr,
    daemon,
    async close() {
      await daemon.close();
      await herdr.stop();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

function hello(herdr: FakeHerdr, name: string, paneId: string): ParentHello {
  return { harness: 'claude-code', session: name, cwd: '/work', host: 'machine', paneId, depth: 0, herdrSocket: herdr.socketPath };
}

function child(id: string): ChildRecord {
  return { id, name: id, kind: 'claude', harness: 'claude-code', paneId: CHILD_PANE, host: 'local', origin: 'spawn', startedAt: AT, lastStatus: 'working', statusChangedAt: AT, lastBusyAt: AT, depth: 1 };
}

/** One session's count, the daemon's total and the sockets herdr holds, read together. */
interface Reading {
  session: number | undefined;
  total: number;
  herdr: number;
  reply: SessionsReply;
}

async function read(at: Space, parentId?: string): Promise<Reading> {
  const reply = await daemonSessions(at.socket);
  const mine = parentId ? reply.sessions.find((entry) => entry.parentId === parentId) : undefined;
  return { session: mine ? (mine.herdrConnections ?? 0) : undefined, total: reply.daemon.herdrConnections ?? -1, herdr: at.herdr.connectionCount, reply };
}

/**
 * The reading once it holds and keeps holding, or the last one, so a failure
 * prints the numbers it measured. A one-shot request such as `agent.list`
 * holds a herdr socket for a moment, so a single reading is not yet steady.
 */
async function settle(at: Space, parentId: string | undefined, wanted: (reading: Reading) => boolean, timeoutMs = 5_000, steadyMs = 400): Promise<Reading> {
  const deadline = Date.now() + timeoutMs;
  let same = 0;
  let last: Reading | undefined;
  let key = '';
  for (;;) {
    const reading = await read(at, parentId);
    const now = `${reading.session}/${reading.total}/${reading.herdr}`;
    same = now === key ? same + 1 : 0;
    key = now;
    last = reading;
    if (wanted(reading) && (same * 20 >= steadyMs || Date.now() > deadline)) return reading;
    if (Date.now() > deadline) return reading;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function numbers(reading: Reading): string {
  return `session ${reading.session ?? 'gone'}, daemon total ${reading.total}, herdr sockets ${reading.herdr}`;
}

/** A Claude Code adapter's own connection, as its channel server holds it: hello, then a watch on its own pane. */
async function rawSession(at: Space, parent: ParentHello): Promise<net.Socket> {
  const socket = net.createConnection(at.socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  socket.on('error', () => {});
  let buffer = '';
  const greeted = new Promise<void>((resolve) => {
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.includes('"type":"hello"')) resolve();
    });
  });
  socket.write(formatRequest({ type: 'hello', protocol: DAEMON_PROTOCOL, client: 'test', parent }));
  await greeted;
  socket.write(formatRequest({ type: 'watch', paneId: parent.paneId as string }));
  return socket;
}

test('a session that watches its own pane holds one herdr connection, and none once it says bye', async () => {
  const at = await space();
  try {
    const parent = hello(at.herdr, 'own-pane', 'w1:p1');
    const id = registryId(parent.harness, parent.session);
    const client = await DaemonClient.connect(parent, { home: at.home, socketPath: at.socket, spawn: false });
    client.watchPane('w1:p1', () => {});
    const running = await settle(at, id, (reading) => reading.session === 1);
    assert.deepEqual([running.session, running.total, running.herdr], [1, 1, 1], `while it runs: ${numbers(running)}`);
    await client.close();
    const ended = await settle(at, undefined, (reading) => reading.total === 0 && reading.herdr === 0);
    assert.deepEqual([ended.total, ended.herdr], [0, 0], `after its bye: ${numbers(ended)}`);
  } finally {
    await at.close();
  }
});

test('a session whose process ends without a bye hands back its herdr connection', async () => {
  const at = await space();
  try {
    const parent = hello(at.herdr, 'no-bye', 'w1:p2');
    const id = registryId(parent.harness, parent.session);
    const socket = await rawSession(at, parent);
    const running = await settle(at, id, (reading) => reading.session === 1);
    assert.deepEqual([running.session, running.total, running.herdr], [1, 1, 1], `while it runs: ${numbers(running)}`);
    socket.destroy();
    const ended = await settle(at, undefined, (reading) => reading.total === 0 && reading.herdr === 0);
    assert.deepEqual([ended.total, ended.herdr], [0, 0], `after its socket closed: ${numbers(ended)}`);
  } finally {
    await at.close();
  }
});

test('a parent with a live child holds one more, its watcher, and hands back both when it ends', async () => {
  const at = await space();
  try {
    const parent = hello(at.herdr, 'with-child', 'w1:p3');
    const id = registryId(parent.harness, parent.session);
    saveParent({ ...emptyParent(parent.harness, parent.session, parent.cwd, { host: parent.host, paneId: parent.paneId }), id, children: [child('kid-1')] });
    const socket = await rawSession(at, parent);
    const running = await settle(at, id, (reading) => reading.session === 2);
    assert.deepEqual([running.session, running.total, running.herdr], [2, 2, 2], `while it runs: ${numbers(running)}`);
    socket.destroy();
    const ended = await settle(at, undefined, (reading) => reading.total === 0 && reading.herdr === 0);
    assert.deepEqual([ended.total, ended.herdr], [0, 0], `after its socket closed: ${numbers(ended)}`);
  } finally {
    await at.close();
  }
});

test('a session that drops its connection twenty times leaves nothing behind, and hands back both when it ends', async () => {
  const at = await space();
  try {
    const parent = hello(at.herdr, 'bursty', 'w1:p4');
    const id = registryId(parent.harness, parent.session);
    saveParent({ ...emptyParent(parent.harness, parent.session, parent.cwd, { host: parent.host, paneId: parent.paneId }), id, children: [child('kid-2')] });
    // Each round the adapter says hello, watches its own pane and goes, as a
    // client that reconnects under load does (issue #407).
    for (let round = 0; round < 20; round += 1) (await rawSession(at, parent)).destroy();
    const settled = await settle(at, undefined, (reading) => reading.total === 0 && reading.herdr === 0, 10_000);
    assert.deepEqual([settled.total, settled.herdr], [0, 0], `after 20 reconnects and a last socket closed: ${numbers(settled)}`);
  } finally {
    await at.close();
  }
});

test('a fleet of 70 sessions holds one connection each, warns of no leak, and hands back every one', async () => {
  const at = await space();
  const FLEET = 70;
  try {
    const sockets: net.Socket[] = [];
    const ids: string[] = [];
    for (let index = 0; index < FLEET; index += 1) {
      const parent = hello(at.herdr, `fleet-${index}`, `w2:p${index}`);
      ids.push(registryId(parent.harness, parent.session));
      sockets.push(await rawSession(at, parent));
    }
    const running = await settle(at, undefined, (reading) => reading.total === FLEET, 15_000);
    assert.deepEqual([running.total, running.herdr], [FLEET, FLEET], `with ${FLEET} sessions: ${numbers(running)}`);
    const counts = ids.map((id) => running.reply.sessions.find((entry) => entry.parentId === id)?.herdrConnections ?? 0);
    assert.deepEqual([...new Set(counts)], [1], `each session holds one: ${counts.join(',')}`);
    // A fleet that holds what it should holds no leak, so doctor must not call it one.
    const lines = herdrConnectionLines(running.reply).map((entry) => entry.line);
    assert.deepEqual(lines.filter((line) => line.startsWith('warn')), [], `doctor on a fleet that holds one per session:\n${lines.slice(0, 3).join('\n')}`);
    for (const socket of sockets) socket.destroy();
    const ended = await settle(at, undefined, (reading) => reading.total === 0 && reading.herdr === 0, 15_000);
    assert.deepEqual([ended.total, ended.herdr], [0, 0], `after all ${FLEET} ended: ${numbers(ended)}`);
  } finally {
    await at.close();
  }
});
