// Tier 2: two daemons at different daemon protocols still exchange the relay
// in both directions (issue #414). A bump is called additive, and a bump that
// makes an upgraded machine unable to talk to one a release behind is the
// opposite: a partition triggered by a partial rollout. On 0.1.15 one upgraded
// machine went deaf to every machine still on 0.1.14, until each was upgraded.
//
// The pair now speaks the lower of the two protocols, and the serving daemon
// records it in its log and on the doctor line. A subscribe below the relay's
// own floor is still refused by name. A message the lower protocol cannot
// carry is refused by name, and never the connection.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { spoolPath } from '../../src/core/paths.ts';
import { emptyParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { listForwards, saveForward, type ForwardEntry } from '../../src/core/relay-records.ts';
import type { ChildRecord, SpoolReport } from '../../src/core/types.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { DAEMON_PROTOCOL, MIN_RELAY_PROTOCOL } from '../../src/daemon/protocol.ts';
import { startDaemon, type Daemon, type ParentService } from '../../src/daemon/server.ts';
import { farPairing } from '../../src/daemon/upgrade-status.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { installFakeSsh } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { removeTree } from '../fixtures/tree.ts';

const PARENT_ID = 'claude-code-the-parent';
const HOST = 'child-box';
const AT = '2026-11-30T00:00:00.000Z';

const profiles: MachineProfile[] = [{ id: HOST, label: HOST, target: HOST, session: 'default', enabled: true }];
const resolve = async (label: string): Promise<MachineProfile> => pickMachine(profiles, label);

/** A service that must never be reached: these cases speak the relay, not the tools. */
function quietService(): ParentService {
  return { pending: () => [], tool: async () => { throw new Error('no tool'); }, markRead: () => {}, onEvents: () => {}, watchPane: () => () => {}, stop: () => {} };
}

/** Run `fn` with this process's Bellwether home pointed at `home`, as one machine's records see it. */
function home<T>(target: string, fn: () => T): T {
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = target;
  try {
    return fn();
  } finally {
    process.env['BELLWETHER_HOME'] = previous;
  }
}

function report(receipt: string, text: string, childId: string): ForwardEntry {
  return { receipt, childId, parentId: PARENT_ID, status: 'done', text, at: AT };
}

function waiting(dir: string): ForwardEntry[] {
  return entries(dir).filter((entry) => !entry.refused);
}

function entries(dir: string): ForwardEntry[] {
  return home(dir, () => listForwards());
}

function spoolOf(dir: string): SpoolReport[] {
  const file = home(dir, () => spoolPath(PARENT_ID));
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as SpoolReport);
}

function childRecord(id: string): ChildRecord {
  return { id, name: `child-${id}`, kind: 'claude', harness: 'claude-code', paneId: 'w1:p5', host: HOST, startedAt: AT, lastStatus: 'idle', statusChangedAt: AT, lastBusyAt: AT, depth: 1 };
}

async function until(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(20);
  }
}

/** One connection to a daemon, read as whole lines, as a parent's relay bridge carries them. */
class Wire {
  private readonly socket: net.Socket;
  private buffer = '';
  private readonly lines: Record<string, unknown>[] = [];
  readonly ready: Promise<void>;

  constructor(socketPath: string) {
    this.socket = net.createConnection(socketPath);
    this.socket.setEncoding('utf8');
    this.ready = new Promise<void>((open) => this.socket.once('connect', () => open()));
    this.socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (let index = this.buffer.indexOf('\n'); index >= 0; index = this.buffer.indexOf('\n')) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (line.trim()) this.lines.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    this.socket.on('error', () => {});
  }

  send(request: Record<string, unknown>): void {
    this.socket.write(`${JSON.stringify(request)}\n`);
  }

  close(): void {
    this.socket.destroy();
  }

  /** The next line this connection has not been handed over yet. */
  async next<T = Record<string, unknown>>(what: string, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (!this.lines.length) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await delay(10);
    }
    return this.lines.shift() as T;
  }
}

async function wireTo(socketPath: string): Promise<Wire> {
  const wire = new Wire(socketPath);
  await wire.ready;
  return wire;
}

interface Space {
  daemon: Daemon;
  dir: string;
  socketPath: string;
  log: string[];
}

/** Point this process at one machine's home for the case, so the test and an in-process daemon read the same records. */
function useHome(t: test.TestContext, dir: string): void {
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = dir;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(dir, 'daemon.sock');
  t.after(() => {
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
}

/** A daemon of this code on a home of its own, claiming `protocol` when one is given (a mixed-fleet drill). */
async function daemonAt(t: test.TestContext, protocol?: number): Promise<Space> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-relay-proto-'));
  assert.ok(!root.startsWith(LIVE_HOME));
  const dir = path.join(root, 'box', '.bellwether');
  fs.mkdirSync(dir, { recursive: true });
  useHome(t, dir);
  const socketPath = path.join(dir, 'daemon.sock');
  const log: string[] = [];
  const daemon = await startDaemon({ socketPath, home: dir, factory: quietService, pruneEveryMs: false, log: (line) => log.push(line), ...(protocol === undefined ? {} : { protocol }) });
  t.after(async () => {
    await daemon.close();
    await removeTree(root);
  });
  return { daemon, dir, socketPath, log };
}

test('a daemon serves a relay subscribe that offers a newer protocol, and refuses one below the relay floor by name (issue #414)', async (t) => {
  const space = await daemonAt(t);

  // A machine from a newer release states a higher protocol. An additive bump must not split the fleet, so the daemon serves it.
  const newer = await wireTo(space.socketPath);
  newer.send({ type: 'relay-subscribe', protocol: DAEMON_PROTOCOL + 1, parentIds: ['p'] });
  const hello = await newer.next<{ type: string; protocol: number }>('the relay hello for a newer subscribe');
  assert.equal(hello.type, 'relay-hello');
  assert.equal(hello.protocol, DAEMON_PROTOCOL, 'the daemon that answers states its own protocol, and the pair speaks the lower of the two');
  newer.close();
  assert.ok(space.log.some((line) => line.includes(`offered protocol ${DAEMON_PROTOCOL + 1}`) && line.includes(`the pair speaks ${DAEMON_PROTOCOL}`)), `the choice goes in the log an operator reads: ${space.log.join('\n')}`);

  // The relay began at protocol 4. Below that there is no relay to speak, and the refusal says so.
  const below = await wireTo(space.socketPath);
  below.send({ type: 'relay-subscribe', protocol: MIN_RELAY_PROTOCOL - 1, parentIds: ['p'] });
  const refused = await below.next<{ type: string; code: string; message: string }>('the refusal below the relay floor');
  assert.equal(refused.type, 'error');
  assert.equal(refused.code, 'protocol_mismatch');
  assert.match(refused.message, /the relay begins at protocol 4/);
  below.close();
});

test('a daemon one protocol behind serves a newer subscribe, and a report crosses each way on the pair\'s protocol (issue #414)', async (t) => {
  // This code, claiming the protocol of the release before it: the serving half of the fix.
  const space = await daemonAt(t, DAEMON_PROTOCOL - 1);
  home(space.dir, () => saveForward(report('rp-0000000000000a01', 'Back online.', 'c-lower')));

  const wire = await wireTo(space.socketPath);
  wire.send({ type: 'relay-subscribe', protocol: DAEMON_PROTOCOL, parentIds: [PARENT_ID], owner: [PARENT_ID] });
  const hello = await wire.next<{ type: string; protocol: number }>('the negotiated relay hello');
  assert.equal(hello.type, 'relay-hello');
  assert.equal(hello.protocol, DAEMON_PROTOCOL - 1, 'the pair speaks the lower protocol, which is this daemon\'s own');

  const pushed = await wire.next<{ type: string; report: { receipt: string; text: string } }>('the report that waited for its parent');
  assert.equal(pushed.type, 'relay-report');
  assert.equal(pushed.report.text, 'Back online.');

  // The acknowledgement crosses back the other way, and clears the report on the child's machine.
  wire.send({ type: 'relay-ack', receipt: pushed.report.receipt, owner: true });
  await until(() => waiting(space.dir).length === 0, 'the acknowledged report to leave the outbox');
  assert.ok(space.log.some((line) => line.includes(`offered protocol ${DAEMON_PROTOCOL}`) && line.includes(`the pair speaks ${DAEMON_PROTOCOL - 1}`)), space.log.join('\n'));
  wire.close();
});

test('a message only the newer protocol carries is refused by name on a pair that agreed lower, and sent on one at its protocol (issue #414)', async (t) => {
  const space = await daemonAt(t);
  home(space.dir, () => {
    saveForward(report('rp-0000000000000b01', 'Work merged.', 'c-one'));
    saveForward({ ...report('rp-0000000000000b02', 'Retirement requested.', 'c-one'), retire: { reason: 'work merged', worktree: '/work/trees/c-one' } });
  });

  // An older parent's daemon states protocol 5. The plain report crosses; the retirement that names a worktree is gated behind protocol 6.
  const older = await wireTo(space.socketPath);
  older.send({ type: 'relay-subscribe', protocol: DAEMON_PROTOCOL - 1, parentIds: [PARENT_ID], owner: [PARENT_ID] });
  const hello = await older.next<{ type: string; protocol: number }>('the relay hello');
  assert.equal(hello.protocol, DAEMON_PROTOCOL);
  const crossed: string[] = [];
  for (;;) {
    const line = await older.next<{ type: string; report?: { receipt: string } }>('the next line of the drain');
    if (line.type === 'relay-drained') break;
    assert.equal(line.type, 'relay-report');
    crossed.push(line.report?.receipt ?? '');
  }
  older.send({ type: 'relay-ack', receipt: 'rp-0000000000000b01', owner: true });
  assert.deepEqual(crossed, ['rp-0000000000000b01'], 'only the message protocol 5 can read crossed');
  const kept = entries(space.dir).find((entry) => entry.receipt === 'rp-0000000000000b02');
  assert.ok(kept?.refused, 'the retirement request stayed on disk, refused');
  assert.match(kept.refused, /predates a retirement request that names a worktree \(protocol 6\)/);
  assert.match(kept.refused, /Upgrade Bellwether on that machine/);
  older.close();

  // A daemon at this protocol, or a newer one, reads it: nothing about it is above protocol 6.
  home(space.dir, () => saveForward({ ...report('rp-0000000000000b03', 'Retirement requested.', 'c-one'), retire: { reason: 'work merged', worktree: '/work/trees/c-one' } }));
  const newer = await wireTo(space.socketPath);
  newer.send({ type: 'relay-subscribe', protocol: DAEMON_PROTOCOL + 1, parentIds: [PARENT_ID], owner: [PARENT_ID] });
  const again = await newer.next<{ type: string; protocol: number }>('the relay hello on the newer pair');
  assert.equal(again.type, 'relay-hello');
  assert.equal(again.protocol, DAEMON_PROTOCOL);
  const carried = await newer.next<{ type: string; report?: { receipt: string } }>('the retirement report on a pair at this protocol');
  assert.equal(carried.type, 'relay-report');
  assert.equal(carried.report?.receipt, 'rp-0000000000000b03');
  newer.send({ type: 'relay-ack', receipt: 'rp-0000000000000b03', owner: true });
  await until(() => waiting(space.dir).length === 0, 'the outbox to empty');
  newer.close();
});

interface FakeOlderDaemon {
  offers: number[];
  /** The connections that carried a line of the relay: a probe that only connects and leaves carries none. */
  speaking: () => number;
  acks: string[];
  stop(): Promise<void>;
}

/** A daemon from before this fix, as 0.1.14 answered: it refuses a subscribe newer than protocol 5 by name, and keeps the socket for the next one. */
async function unfixedDaemon(socketPath: string): Promise<FakeOlderDaemon> {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  const offers: number[] = [];
  const acks: string[] = [];
  const sockets = new Set<net.Socket>();
  const speakers = new Set<net.Socket>();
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
        const request = JSON.parse(line) as Record<string, unknown>;
        speakers.add(socket);
        if (request['type'] === 'relay-subscribe') {
          const offered = Number(request['protocol']);
          offers.push(offered);
          if (offered > 5) {
            socket.write(`${JSON.stringify({ type: 'error', code: 'protocol_mismatch', message: `the relay subscribe spoke protocol ${offered}`, protocol: 5, minProtocol: 2, version: '0.1.14' })}\n`);
            continue;
          }
          socket.write(`${JSON.stringify({ type: 'relay-hello', protocol: 5, pid: process.pid, waiting: 1, version: '0.1.14' })}\n`);
          socket.write(`${JSON.stringify({ type: 'relay-report', report: { receipt: 'rp-0000000000000c01', childId: 'c-split', parentId: PARENT_ID, status: 'done', text: 'Back online.', at: AT } })}\n`);
          socket.write(`${JSON.stringify({ type: 'relay-drained', sent: 1 })}\n`);
          continue;
        }
        if (request['type'] === 'relay-ack') {
          acks.push(String(request['receipt']));
          continue;
        }
        socket.write(`${JSON.stringify({ type: 'error', code: 'unknown_type', message: `unknown request type ${JSON.stringify(request['type'])}` })}\n`);
      }
    });
  });
  await new Promise<void>((listening) => server.listen(socketPath, listening));
  return {
    offers,
    speaking: () => speakers.size,
    acks,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

test('a relay that meets a daemon from before this fix steps its offer down, and keeps the connection (issue #414)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-relay-unfixed-'));
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const dir of [parentHome, childHome]) fs.mkdirSync(dir, { recursive: true });
  useHome(t, parentHome);
  const ssh = installFakeSsh(t, root, { [HOST]: { home: childHome, userHome: path.dirname(childHome), env: {} } });
  const far = await unfixedDaemon(path.join(childHome, 'daemon.sock'));

  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, childRecord('c-split'));

  const log: string[] = [];
  const links = new RelayLinks({ resolve, initialDelayMs: 20, maxDelayMs: 50, readTimeoutMs: 10_000, heartbeatMs: 1_000, log: (line) => log.push(line) });
  const taken: string[] = [];
  links.start((_host, pushed) => {
    taken.push(pushed.text);
    return {};
  });
  t.after(async () => {
    links.stop();
    await far.stop();
    await ssh.drop();
    await removeTree(root);
  });

  // The daemon there answers `protocol_mismatch` with the range it serves, as a real 0.1.14 does, and keeps its socket.
  await until(() => links.state(HOST)?.status === 'connected', 'the relay to come up');
  assert.deepEqual(far.offers, [DAEMON_PROTOCOL, 5], 'the newer offer was refused by name, and the same connection carried the lower one');
  assert.equal(far.speaking(), 1, 'both offers went down one connection, so the refusal never ended it');
  // The link comes up on the hello, and the report crosses after it, so wait for the report itself.
  await until(() => taken.length > 0, 'the report to cross');
  assert.deepEqual(taken, ['Back online.'], 'the report crossed the pair the two agreed');
  await until(() => far.acks.includes('rp-0000000000000c01'), 'the acknowledgement to cross back');
  assert.equal(links.state(HOST)?.farProtocol, 5);
  assert.equal(links.state(HOST)?.lastError, undefined, 'nothing is recorded as a lost link');
  assert.ok(log.some((line) => line.includes('stepping this daemon\'s subscribe down from 6 to 5')), log.join('\n'));
  // Doctor names the choice, beside the version that daemon runs.
  assert.match(farPairing(links.state(HOST) as Parameters<typeof farPairing>[0]), /, on protocol 5, below this daemon's 6, so the pair speaks 5/);
});

test('a daemon a protocol behind exchanges a report and a request with one a protocol ahead over the relay (issue #414)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-relay-pair-'));
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const dir of [parentHome, childHome]) fs.mkdirSync(dir, { recursive: true });
  const ssh = installFakeSsh(t, root, { [HOST]: { home: childHome, userHome: path.dirname(childHome), env: {} } });
  useHome(t, parentHome);

  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, childRecord('c-pair'));

  const log: string[] = [];
  // This daemon speaks one protocol behind the machine it dials, which runs this code at the current one.
  const relay = new RelayLinks({ protocol: DAEMON_PROTOCOL - 1, resolve, initialDelayMs: 20, maxDelayMs: 100, readTimeoutMs: 10_000, heartbeatMs: 1_000, log: (line) => log.push(line) });
  const daemon = await startDaemon({ socketPath: path.join(parentHome, 'daemon.sock'), home: parentHome, protocol: DAEMON_PROTOCOL - 1, factory: quietService, links: relay, log: (line) => log.push(line) });
  t.after(async () => {
    await daemon.close();
    await stopDaemonsUnder(root, childHome);
    await ssh.drop();
    await removeTree(root);
  });

  // A report waits on the child's machine for its parent here.
  home(childHome, () => saveForward(report('rp-0000000000000d01', 'Parser ported.', 'c-pair')));

  await until(() => relay.state(HOST)?.status === 'connected', 'the relay to the newer daemon');
  assert.equal(relay.state(HOST)?.farProtocol, DAEMON_PROTOCOL, 'the newer daemon states its own protocol, and the pair speaks the lower');
  assert.equal(relay.state(HOST)?.lastError, undefined);
  await until(() => spoolOf(parentHome).some((entry) => entry.text === 'Parser ported.'), 'the report to cross to the parent');
  await until(() => waiting(childHome).length === 0, 'the acknowledgement to cross back');

  // A request of the parent's crosses the same connection, and the newer daemon answers it.
  const answer = await relay.adopt(HOST, { parentId: PARENT_ID, childId: 'c-pair', name: 'child-c-pair', kind: 'claude', paneId: 'w1:p5' });
  assert.equal(answer.childId, 'c-pair');
  assert.equal(answer.held, false);
  assert.deepEqual(ssh.remoteCalls().map((call) => [call.target, call.argv[0]]), [[HOST, 'relay-bridge']], 'one bridge carried it, and the child machine ran nothing else');
  assert.ok(log.some((line) => line.includes(`connected to machine ${HOST}`)), log.join('\n'));
});
