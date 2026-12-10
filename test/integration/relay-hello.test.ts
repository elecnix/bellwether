// Tier 2: what a relay hello does to the record a parent's daemon keeps for a
// machine (issue #445). A hello is the newest thing a link knows, so it
// replaces the record's relay state rather than adding to it: an ending from
// before it goes from the live state, from `~/.bellwether/relay/hosts.json`
// under every spelling of that machine, and from an observer's snapshot. A
// reader of any of the three then never sees a machine that answered as one
// that is away.
//
// The far daemon here is a stand-in socket, as in relay-ending.test.ts, so the
// stop before the hello is set by the test rather than waited for.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { MachineProfile } from '../../src/core/machine.ts';
import { addObserver } from '../../src/core/observers.ts';
import { relayHostsPath } from '../../src/core/paths.ts';
import { emptyParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { Topology } from '../../src/core/topology.ts';
import type { ChildRecord, RelayHostState } from '../../src/core/types.ts';
import { formatRequest, type DaemonReply } from '../../src/daemon/protocol.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type ParentService } from '../../src/daemon/server.ts';
import { installFakeSsh } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';

const PARENT_ID = 'claude-code-the-parent';
const HOST = 'child-box';
/** The herdr id of that machine, which an older daemon may have kept its record under. */
const MACHINE_ID = 'example-machine-id-0001';
const resolve = async (label: string): Promise<MachineProfile> => {
  if (label !== HOST && label !== MACHINE_ID) throw new Error(`no machine ${label}`);
  return { id: MACHINE_ID, label: HOST, target: HOST, session: 'default', enabled: true };
};

/**
 * A daemon on the child's machine that answers the relay and closes its first
 * connection, as a daemon drained for a hand-over does, and keeps every later
 * one open.
 */
async function farDaemon(socketPath: string): Promise<{ answered(): number; stop(): Promise<void> }> {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  const sockets = new Set<net.Socket>();
  let answered = 0;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        if ((JSON.parse(line) as { type: string }).type !== 'relay-subscribe') continue;
        answered += 1;
        socket.write(`${JSON.stringify({ type: 'relay-hello', protocol: 6, pid: process.pid, waiting: 0, version: '0.1.17', build: 'abcdefabcdef12' })}\n`);
        socket.write(`${JSON.stringify({ type: 'relay-drained', sent: 0 })}\n`);
        if (answered === 1) socket.end();
      }
    });
  });
  await new Promise<void>((done) => server.listen(socketPath, done));
  return {
    answered: () => answered,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

function childRecord(): ChildRecord {
  const at = new Date().toISOString();
  return { id: 'child-far', name: 'first-mate', kind: 'claude', harness: 'claude-code', paneId: 'w1:p3', host: HOST, startedAt: at, lastStatus: 'working', statusChangedAt: at, lastBusyAt: at, depth: 1 };
}

function stubService(): ParentService {
  return { tool: async (name) => `the session service ran ${name}`, markRead: () => {}, onEvents: () => {}, pending: () => [], watchPane: () => () => {}, stop: () => {} };
}

async function until(check: () => boolean, what: string, state?: () => unknown): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${state ? `; last seen: ${JSON.stringify(state())}` : ''}`);
    await delay(25);
  }
}

/** One observer's snapshot of the daemon's topology, read on a connection of its own. */
async function snapshotOf(socketPath: string, name: string): Promise<Topology> {
  const { token } = addObserver(name);
  const socket = net.createConnection(socketPath);
  await new Promise<void>((done, fail) => {
    socket.once('connect', () => done());
    socket.once('error', fail);
  });
  socket.write(formatRequest({ type: 'observe', observer: name, token }));
  let buffer = '';
  const reply = await new Promise<DaemonReply>((done, fail) => {
    const timer = setTimeout(() => fail(new Error('timed out waiting for the observing reply')), 10_000);
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const index = buffer.indexOf('\n');
      if (index < 0) return;
      clearTimeout(timer);
      done(JSON.parse(buffer.slice(0, index)) as DaemonReply);
    });
  });
  socket.destroy();
  assert.equal(reply.type, 'observing', JSON.stringify(reply));
  return (reply as { snapshot: Topology }).snapshot;
}

test('a hello replaces the relay record: the stop before it leaves the state, every stored spelling and the topology (issue #445)', async (t) => {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-hello-'));
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const ssh = installFakeSsh(t, root, { [HOST]: { home: childHome, userHome: path.dirname(childHome) } });
  const far = await farDaemon(path.join(childHome, 'daemon.sock'));
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, childRecord());
  // What older daemons left for this machine: one entry under its herdr id and one
  // under a name it no longer has, both reached at the same ssh target, each naming a
  // failure from before the hello this case brings.
  fs.mkdirSync(path.dirname(relayHostsPath()), { recursive: true });
  fs.writeFileSync(relayHostsPath(), JSON.stringify({
    [MACHINE_ID]: { lastError: 'ssh child-box exited with 255: an old failure', lastConnectedAt: '2026-01-01T00:00:00.000Z' },
    'child-box-renamed': { target: HOST, lastError: 'ssh child-box exited with 255: an older failure' },
    'another-box': { target: 'another-box', lastError: 'ssh another-box exited with 255: a machine of its own' },
  }));
  const log: string[] = [];
  const links = new RelayLinks({ resolve, initialDelayMs: 100, maxDelayMs: 100, readTimeoutMs: 5_000, heartbeatMs: 1_000, log: (line) => log.push(line) });
  const socketPath = path.join(parentHome, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home: parentHome, factory: () => stubService(), links, log: (line) => log.push(line) });
  t.after(async () => {
    await daemon.close();
    await far.stop();
    await ssh.drop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = (): RelayHostState | undefined => links.state(HOST);

  // The first connection answers and stops; the second answers and stays.
  await until(() => far.answered() >= 2 && state()?.status === 'connected', 'the link to answer a second time', state);
  assert.ok(log.some((line) => /lost machine child-box/.test(line) && /exited with 0/.test(line)), `the first connection stopped before this hello: ${log.join('\n')}`);

  const now = state();
  assert.equal(now?.lastStoppedAt, undefined, 'the stop came before this hello, so the live state no longer names it');
  assert.equal(now?.lastStopReason, undefined);
  assert.equal(now?.lastError, undefined);
  assert.equal(now?.attempts, 0);
  assert.equal(now?.lastAttemptAt, undefined, 'the stop\'s attempt time went with the stop, so a connected machine reads no attempt (issue #514)');

  const kept = JSON.parse(fs.readFileSync(relayHostsPath(), 'utf8')) as Record<string, { lastError?: string; lastStoppedAt?: string; lastStopReason?: string; lastConnectedAt?: string; lastAttemptAt?: string; target?: string }>;
  assert.deepEqual(Object.keys(kept).sort(), ['another-box', HOST], 'one entry per machine: the spellings of this one went, and another machine kept its own');
  assert.equal(kept[HOST]?.lastStoppedAt, undefined, 'the stored record names no stop from before the hello');
  assert.equal(kept[HOST]?.lastStopReason, undefined);
  assert.equal(kept[HOST]?.lastError, undefined);
  assert.equal(kept[HOST]?.lastAttemptAt, undefined);
  assert.equal(kept[HOST]?.lastConnectedAt, now?.lastConnectedAt, 'and it holds the hello that replaced it');
  assert.match(kept['another-box']?.lastError ?? '', /a machine of its own/);

  const snapshot = await snapshotOf(socketPath, 'dash');
  const link = snapshot.links.find((entry) => entry.host === HOST);
  assert.deepEqual(link, { host: HOST, status: 'connected', since: now?.since }, 'the snapshot shows the link as its last hello left it');
});
