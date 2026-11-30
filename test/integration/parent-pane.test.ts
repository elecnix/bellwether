// Tier 2: the daemon follows a session's own pane by the session id herdr
// reports (issue #479). herdr can move a session to another pane, and the
// record kept the pane the session's hello named, which is the pane that
// herdr's environment gave it when its harness started. A reader that starts
// from the record then looked for a pane that holds nothing, and the children
// of that session drew with no parent above them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { addObserver } from '../../src/core/observers.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import type { Topology } from '../../src/core/topology.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { formatRequest, type DaemonReply } from '../../src/daemon/protocol.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';

const SESSION = 'sess-479';
const OLD_PANE = 'w9F:p1';
const NEW_PANE = 'w32:p9M';
const AT = '2026-11-30T18:00:00.000Z';

interface Scratch {
  home: string;
  socket: string;
}

async function inHome(body: (space: Scratch) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-parent-pane-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  try {
    await body({ home, socket: path.join(home, 'daemon.sock') });
  } finally {
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function until<T>(what: string, check: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A pane herdr reports for the session, with the fields agent.list carries. */
function pane(world: FakeWorld, paneId: string, session = SESSION): void {
  const workspace = paneId.slice(0, paneId.indexOf(':'));
  world.add({ pane_id: paneId, workspace_id: workspace, tab_id: `${workspace}:t1`, terminal_id: `term-${paneId}`, agent: 'claude', name: 'the-session', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: session } });
}

/** The topology an observer reads, which is what a viewer of the fleet draws from. */
async function observed(socketPath: string): Promise<Topology> {
  const { token } = addObserver('parent-pane');
  const socket = net.createConnection(socketPath);
  const replies: DaemonReply[] = [];
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      replies.push(JSON.parse(buffer.slice(0, index)) as DaemonReply);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.write(formatRequest({ type: 'observe', observer: 'parent-pane', token } as never));
    const reply = await until('the observing reply', () => replies.find((entry) => entry.type === 'observing'));
    return (reply as unknown as { snapshot: Topology }).snapshot;
  } finally {
    socket.destroy();
  }
}

test('a parent record follows the pane herdr reports for its session, which is the pane an observer sees', async () => {
  await inHome(async (space) => {
    const world = fakeWorld();
    pane(world, NEW_PANE);
    const herdr = await startFakeHerdr({ respond: (request) => world.respond(request) });
    const parent = emptyParent('claude-code', SESSION, '/work', { host: 'local', paneId: OLD_PANE, herdrSocket: herdr.socketPath, paneEnd: { pane: OLD_PANE, how: 'missing', at: AT } });
    saveParent(parent);
    const daemon = await startDaemon({ socketPath: space.socket, home: space.home, herdr: () => new HerdrClient({ socketPath: herdr.socketPath }) });
    try {
      const followed = await until('the record to follow its session', () => (readParent(parent.id)?.paneId === NEW_PANE ? readParent(parent.id) : undefined));
      assert.deepEqual(followed.paneFollowed, { from: OLD_PANE, to: NEW_PANE, at: followed.paneFollowed?.at });
      assert.equal(followed.paneEnd, undefined, 'a session herdr shows running has not ended');
      assert.ok(followed.paneFollowed?.at, 'the record says when it followed the session');
      const snapshot = await observed(space.socket);
      assert.deepEqual(
        snapshot.sessions.map((session) => session.paneId),
        [NEW_PANE],
        'a viewer reads the pane herdr reports, not the one the record once named',
      );
    } finally {
      await daemon.close();
      await herdr.stop();
    }
  });
});

test('a session herdr reports in no pane, with no connection, is recorded as ended rather than kept at a pane that never existed', async () => {
  await inHome(async (space) => {
    const world = fakeWorld();
    world.add({ pane_id: 'w1:pX', agent: 'claude', name: 'someone-else', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'another-session' } });
    const herdr = await startFakeHerdr({ respond: (request) => world.respond(request) });
    const parent = emptyParent('claude-code', SESSION, '/work', { host: 'local', paneId: OLD_PANE, herdrSocket: herdr.socketPath });
    saveParent(parent);
    const daemon = await startDaemon({ socketPath: space.socket, home: space.home, herdr: () => new HerdrClient({ socketPath: herdr.socketPath }) });
    try {
      const ended = await until('the record to say the session ended', () => (readParent(parent.id)?.paneEnd ? readParent(parent.id) : undefined));
      assert.deepEqual(ended.paneEnd, { pane: OLD_PANE, how: 'missing', at: ended.paneEnd?.at });
      assert.equal(ended.paneId, OLD_PANE, 'the record keeps the pane the session last ran in, and says it closed');
      assert.equal(ended.paneFollowed, undefined);
    } finally {
      await daemon.close();
      await herdr.stop();
    }
  });
});

test('a hello from the pane the session has left keeps the pane herdr reports', async () => {
  await inHome(async (space) => {
    const world = fakeWorld();
    pane(world, NEW_PANE);
    const herdr = await startFakeHerdr({ respond: (request) => world.respond(request) });
    const parent = emptyParent('claude-code', SESSION, '/work', { host: 'local', paneId: OLD_PANE, herdrSocket: herdr.socketPath });
    saveParent(parent);
    const daemon = await startDaemon({ socketPath: space.socket, home: space.home, herdr: () => new HerdrClient({ socketPath: herdr.socketPath }) });
    let client: DaemonClient | undefined;
    try {
      await until('the record to follow its session', () => (readParent(parent.id)?.paneId === NEW_PANE ? readParent(parent.id) : undefined));
      // The adapter fills its pane from HERDR_PANE_ID, which herdr set when the
      // harness started, so a moved session still reports the old pane.
      client = await DaemonClient.connect({ harness: 'claude-code', session: SESSION, cwd: '/work', host: 'local', paneId: OLD_PANE, workspaceId: 'w9F', depth: 0, herdrSocket: herdr.socketPath }, { home: space.home, socketPath: space.socket, spawn: false });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const record = readParent(parent.id);
      assert.equal(record?.paneId, NEW_PANE, 'the hello names the pane herdr gave the session at its start, which it has left');
      assert.equal(record?.paneFollowed?.to, NEW_PANE);
    } finally {
      await client?.close();
      await daemon.close();
      await herdr.stop();
    }
  });
});
