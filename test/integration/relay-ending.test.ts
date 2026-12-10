// Tier 2: how a parent's relay link to another machine ends, and what the
// record keeps (issue #432). A link ends in one of two ways. It failed, with a
// non-zero exit, a refused connection or a failed handshake, and that is
// `lastError`. Or it stopped, because the far daemon closed the connection and
// its bridge went with it, which is what a drain does, and that is
// `lastStoppedAt` with its reason. A machine that drained on purpose must not
// read as one that fails, and `last error` must name a fault only.
//
// The far daemon here is a stand-in socket, as in relay-skew.test.ts, so each
// ending is set by the test rather than waited for.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { relayHostsPath } from '../../src/core/paths.ts';
import { emptyParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord, RelayHostState } from '../../src/core/types.ts';
import { attemptClause } from '../../src/core/machine-reach.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { installFakeSsh, type FakeSsh, type SshStep } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';

const PARENT_ID = 'claude-code-the-parent';
const CHILD_ID = 'child-far';
const HOST = 'child-box';
const profiles: MachineProfile[] = [{ id: HOST, label: HOST, target: HOST, session: 'default', enabled: true }];
const resolve = async (label: string): Promise<MachineProfile> => pickMachine(profiles, label);

/** How the daemon on the child's machine ends the connection it is given. */
type Ending = 'drain' | 'mismatch' | 'stay';

interface Far {
  /** How many relay subscriptions it answered. */
  answered(): number;
  stop(): Promise<void>;
}

/**
 * A daemon on the child's machine, standing in for `bellwether relay-bridge`'s
 * far end. `drain` answers the relay and closes the connection, which is what
 * a daemon drained for a hand-over does: the bridge leaves with status 0. Its
 * first connection closes and later ones stay open, so a case reads one stop.
 * `mismatch` refuses the subscription, which is a failed handshake. `stay`
 * answers the relay and keeps the connection open, as a daemon at work does.
 */
async function farDaemon(socketPath: string, ending: Ending): Promise<Far> {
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
        const request = JSON.parse(line) as { type: string };
        if (request.type !== 'relay-subscribe') continue;
        answered += 1;
        if (ending === 'mismatch') {
          socket.write(`${JSON.stringify({ type: 'error', code: 'protocol_mismatch', message: 'the relay subscribe spoke protocol 6, and this daemon speaks protocol 4' })}\n`);
          continue;
        }
        socket.write(`${JSON.stringify({ type: 'relay-hello', protocol: 6, pid: process.pid, waiting: 0, version: '0.1.17', build: 'abcdefabcdef12' })}\n`);
        socket.write(`${JSON.stringify({ type: 'relay-drained', sent: 0 })}\n`);
        // The daemon drained and went away, so the bridge on that machine leaves.
        if (answered === 1 && ending === 'drain') socket.end();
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

interface Room {
  root: string;
  parentHome: string;
  ssh: FakeSsh;
  links: RelayLinks;
  log: string[];
}

function childRecord(): ChildRecord {
  const at = new Date().toISOString();
  return { id: CHILD_ID, name: 'first-mate', kind: 'claude', harness: 'claude-code', paneId: 'w1:p3', host: HOST, startedAt: at, lastStatus: 'working', statusChangedAt: at, lastBusyAt: at, depth: 1 };
}

/**
 * A parent's daemon on this machine and a child's on another, with the link
 * between them retried a minute apart, so a case reads the ending it caused
 * rather than the attempt that followed it.
 */
async function room(t: test.TestContext, ending: Ending, plan: SshStep[] = [], tune: { now?: () => number; initialDelayMs?: number; defaultDelays?: boolean; log?: (line: string) => void } = {}): Promise<Room> {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-ending-'));
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const ssh = installFakeSsh(t, root, { [HOST]: { home: childHome, userHome: path.dirname(childHome) } });
  ssh.plan(plan);
  const far = await farDaemon(path.join(childHome, 'daemon.sock'), ending);
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, childRecord());
  const log: string[] = [];
  const links = new RelayLinks({
    resolve,
    // A case about the backoff itself takes the daemon's own delays.
    ...(tune.defaultDelays ? {} : { initialDelayMs: tune.initialDelayMs ?? 60_000, maxDelayMs: 60_000 }),
    readTimeoutMs: 5_000,
    heartbeatMs: 1_000,
    ...(tune.now ? { now: tune.now } : {}),
    log: (line) => {
      log.push(line);
      tune.log?.(line);
    },
  });
  t.after(async () => {
    links.stop();
    await far.stop();
    await ssh.drop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
    fs.rmSync(root, { recursive: true, force: true });
  });
  links.start(() => ({ refused: 'this case takes no reports' }));
  links.sync();
  return { root, parentHome, ssh, links, log };
}

/** The record a later daemon reads, as `~/.bellwether/relay/hosts.json` keeps it. */
function stored(room_: Room): { lastError?: string; lastStoppedAt?: string; lastStopReason?: string; lastDrainAt?: string; lastConnectedAt?: string; lastAttemptAt?: string } {
  const file = relayHostsPath();
  const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { lastError?: string; lastStoppedAt?: string; lastStopReason?: string; lastDrainAt?: string; lastConnectedAt?: string; lastAttemptAt?: string }>;
  const entry = kept[HOST] ?? {};
  return entry;
}

/** Wait for `check`. A timeout names what it waited for, and `state` says what it saw instead. */
async function until(check: () => boolean, what: string, state?: () => unknown): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${state ? `; last seen: ${JSON.stringify(state())}` : ''}`);
    await delay(25);
  }
}

function state(links: RelayLinks): RelayHostState | undefined {
  return links.state(HOST);
}

test('a far daemon that drains and closes its connection is a stop, not an error', async (t) => {
  const w = await room(t, 'drain');
  // The far daemon answers the relay and closes in the same pass, as a daemon drained
  // for a hand-over does, so `connected` lives only while ssh takes to exit: a few tens
  // of milliseconds, about as long as this file polls for it. That leaves it no fact a
  // poller is owed (issue #443). What the link keeps is what this case reads. Its
  // `lastConnectedAt` and `lastDrainAt` are written before the stop and never cleared,
  // and `lost` writes `lost machine` only for a link that was connected when it ended,
  // so the log line below still proves the connection was up before it stopped.
  await until(() => state(w.links)?.lastStoppedAt !== undefined, 'the link to record the stop', () => state(w.links));

  const ended = state(w.links);
  assert.equal(ended?.lastError, undefined, 'a clean close is not an error');
  assert.ok(ended?.lastConnectedAt, 'the link connected before the far daemon closed it');
  assert.equal(ended?.status, 'reconnecting', 'the link is still trying');
  assert.match(ended?.lastStopReason ?? '', /^the far daemon closed the connection, and ssh child-box exited with 0$/, 'the stop says what happened, not only that ssh exited 0');

  const kept = stored(w);
  assert.equal(kept.lastError, undefined, 'the stored record has no error to read');
  assert.equal(kept.lastStoppedAt, ended?.lastStoppedAt, 'the stop is written with its time');
  assert.match(kept.lastStopReason ?? '', /the far daemon closed the connection/);
  assert.ok(kept.lastDrainAt, 'the drain before the close is kept as it was');
  assert.ok(w.log.some((line) => /lost machine child-box/.test(line) && /exited with 0/.test(line)), w.log.join('\n'));
});

test('a link that ends with a non-zero exit keeps the error, and records no stop', async (t) => {
  // ssh runs the bridge, the far daemon drains, and the connection dies the way a network link does: ssh exits 255.
  const w = await room(t, 'drain', ['drop']);
  await until(() => state(w.links)?.lastError !== undefined, 'the link to record the error', () => state(w.links));

  const ended = state(w.links);
  assert.match(ended?.lastError ?? '', /^ssh child-box bellwether relay-bridge exited with 255: Connection to child-box closed by remote host\.$/, 'the failure is kept as the error, naming the invocation ssh ran');
  assert.equal(ended?.lastStoppedAt, undefined, 'a failure is never a stop');
  assert.equal(ended?.status, 'reconnecting');

  const kept = stored(w);
  assert.match(kept.lastError ?? '', /exited with 255/, 'the stored record keeps the error');
  assert.equal(kept.lastStoppedAt, undefined, 'and records no stop');
});

test('a refused connection keeps the error, and records no stop', async (t) => {
  const w = await room(t, 'drain', ['refuse']);
  await until(() => state(w.links)?.lastError !== undefined, 'the link to record the refusal', () => state(w.links));

  const ended = state(w.links);
  assert.match(ended?.lastError ?? '', /^ssh child-box bellwether relay-bridge exited with 255: ssh: connect to host child-box port 22: Connection refused/);
  assert.equal(ended?.lastStoppedAt, undefined, 'a refusal is never a stop');
  assert.deepEqual(stored(w).lastStopReason, undefined, 'the stored record names no stop');
  assert.match(stored(w).lastError ?? '', /Connection refused/);
});

test('a failed handshake keeps the error, and records no stop', async (t) => {
  const w = await room(t, 'mismatch');
  await until(() => state(w.links)?.lastError !== undefined, 'the link to record the refused handshake', () => state(w.links));

  const ended = state(w.links);
  assert.match(ended?.lastError ?? '', /the daemon on machine child-box answered protocol_mismatch: the relay subscribe spoke protocol 6, and this daemon speaks protocol 4\. Update @elecnix\/bellwether on that machine\./);
  assert.equal(ended?.lastStoppedAt, undefined, 'a refused handshake is never a stop');
  assert.deepEqual(stored(w).lastStopReason, undefined, 'the stored record names no stop');
  assert.match(stored(w).lastError ?? '', /protocol_mismatch/);
});

test('failed reconnects under an earlier clock keep the last connection time, and record the newest attempt (issue #514)', async (t) => {
  // The clock reads the connection's time until the link drops. Each failure after that moves it to a time before the
  // connection, a minute later each, so a field written from the clock at a failure would move backwards. The fourth
  // failure and every later one read the third's time, so the case reads one answer however many retries run first.
  const connectedAt = Date.parse('2026-11-30T21:26:29.526Z');
  const earlier = Date.parse('2026-11-30T21:07:29.846Z');
  let clock = connectedAt;
  let failures = 0;
  const w = await room(t, 'stay', [], {
    now: () => clock,
    initialDelayMs: 20,
    log: (line) => {
      if (!/relay: (lost|could not reach) machine/.test(line)) return;
      failures += 1;
      if (failures <= 3) clock = earlier + (failures - 1) * 60_000;
    },
  });
  await until(() => state(w.links)?.status === 'connected', 'the link to connect', () => state(w.links));
  assert.equal(state(w.links)?.lastConnectedAt, new Date(connectedAt).toISOString());

  w.ssh.plan(Array.from({ length: 50 }, () => 'refuse' as const));
  await w.ssh.drop();
  // The drop, then three refused reconnects.
  await until(() => (state(w.links)?.attempts ?? 0) >= 4, 'three failed reconnects after the drop', () => state(w.links));

  const newestFailure = new Date(earlier + 2 * 60_000).toISOString();
  const live = state(w.links);
  assert.equal(live?.lastConnectedAt, new Date(connectedAt).toISOString(), 'the link keeps the time it last connected');
  assert.equal(live?.lastAttemptAt, newestFailure, 'the attempt field holds the newest failure');
  const kept = stored(w);
  assert.equal(kept.lastConnectedAt, new Date(connectedAt).toISOString(), 'hosts.json keeps the time the machine was last up');
  // An attempt is what this daemon is doing now, so it lives in the link and reaches doctor through relay-status: a stored one would only go stale.
  assert.equal(kept.lastAttemptAt, undefined, 'hosts.json keeps no attempt time');
  assert.equal(attemptClause(live?.lastAttemptAt), `last tried ${newestFailure}`, 'doctor reads the attempt from the live link');
});

test('a daemon that restarts reads the last connection from hosts.json, and has not tried the machine until its first attempt ends (issue #514)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-restart-'));
  assert.ok(!root.startsWith(LIVE_HOME));
  const home = path.join(root, '.bellwether');
  fs.mkdirSync(home, { recursive: true });
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = home;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(home, 'daemon.sock');
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, childRecord());
  // What an earlier daemon left, an attempt time included, as a build of this branch before review wrote it.
  fs.mkdirSync(path.dirname(relayHostsPath()), { recursive: true });
  fs.writeFileSync(relayHostsPath(), JSON.stringify({ [HOST]: { lastConnectedAt: '2026-11-30T21:26:29.526Z', lastAttemptAt: '2026-12-01T00:11:02.000Z', lastError: 'ssh child-box bellwether relay-bridge exited with 255: ssh: connect to host child-box port 22: No route to host' } }));
  // herdr names the machine, and the attempt that follows never ends, so the case reads the state before any attempt has.
  let calls = 0;
  const links = new RelayLinks({ resolve: (label) => (++calls === 1 ? resolve(label) : new Promise<MachineProfile>(() => {})), initialDelayMs: 60_000, maxDelayMs: 60_000 });
  t.after(() => {
    links.stop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
    fs.rmSync(root, { recursive: true, force: true });
  });
  links.start(() => ({ refused: 'this case takes no reports' }));
  await until(() => state(links) !== undefined && calls >= 2, 'the link to open and start its first attempt', () => state(links));

  const now = state(links);
  assert.equal(now?.lastConnectedAt, '2026-11-30T21:26:29.526Z', 'the last connection outlives the daemon');
  assert.equal(now?.lastAttemptAt, undefined, 'an attempt an earlier daemon made is not one this daemon made');
  assert.equal(attemptClause(now?.lastAttemptAt), 'not tried since this daemon started');
});

test('a dead first attempt and a working second one bring the link up inside the cap, through a connection of its own (issue #528)', async (t) => {
  // The daemon's own delays: the case fails if the retry after one dead attempt waits longer than the cap.
  const w = await room(t, 'stay', ['refuse'], { defaultDelays: true });
  await until(() => state(w.links)?.status === 'connected', 'the link to come up on its second attempt', () => state(w.links));

  const up = state(w.links);
  assert.ok(up?.lastConnectedAt, 'the second attempt connected');
  assert.ok(w.log.some((line) => /could not reach machine child-box/.test(line)), `the first attempt failed: ${w.log.join('\n')}`);
  const calls = w.ssh.calls();
  assert.equal(calls.length, 2, 'one dead attempt, one that held');
  for (const argv of calls) {
    assert.ok(argv.includes('ControlPath=none'), `every attempt opens its own connection: ${argv.join(' ')}`);
    assert.ok(argv.includes('ControlMaster=no'), `and none leaves a master behind: ${argv.join(' ')}`);
  }
});

test('a link whose children have all exited, with nothing waiting, closes within one pass and says why (issue #699)', async (t) => {
  const w = await room(t, 'stay', [], { defaultDelays: true });
  await until(() => state(w.links)?.status === 'connected', 'the link to connect', () => state(w.links));
  const connectedAt = state(w.links)?.lastConnectedAt;

  // The child exits. The pass that follows drains the machine once, for a report the child may have left, and then nothing needs the link.
  // That close already held before issue #699: what this case adds is the reason the daemon gives for it.
  upsertChild(PARENT_ID, { ...childRecord(), exitedAt: new Date().toISOString() });
  w.links.sync();
  await until(() => state(w.links) === undefined, 'the link to close', () => w.links.states());
  await until(() => w.ssh.open() === 0, 'every ssh process for the machine to end', () => w.ssh.open());

  // The open links a watcher and an observer read leave it out, and a reader that asks for closed links gets the reason.
  assert.equal(w.links.states().some((entry) => entry.host === HOST), false, 'a closed link is not an open one');
  const closed = w.links.states({ closed: true }).find((entry) => entry.host === HOST);
  assert.equal(closed?.status, 'closed');
  assert.ok(closed?.closedAt, 'it says when it closed');
  assert.match(closed?.closedReason ?? '', /^no live work: /, 'and why, from the daemon\'s own memory');
  assert.deepEqual(closed?.children, []);
  // The drain's own hello is the newest connection, so the close keeps that one or a later one.
  assert.ok(Date.parse(closed?.lastConnectedAt ?? '') >= Date.parse(connectedAt ?? ''), 'the last connection stays beside the close');

  // A spawn on that machine opens the link again, and the close is no longer news.
  upsertChild(PARENT_ID, { ...childRecord(), id: 'child-far-2', name: 'second-mate' });
  w.links.sync();
  await until(() => state(w.links)?.status === 'connected', 'the link to open again for the new child', () => w.links.states({ closed: true }));
  assert.equal(w.links.states({ closed: true }).filter((entry) => entry.host === HOST).length, 1, 'one entry for the machine');
  assert.equal(state(w.links)?.closedReason, undefined, 'the open link carries no close');
});
