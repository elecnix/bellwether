// Tier 2: an unknown request type on the relay is refused, named, and
// survivable (issue #318). A fleet that runs one machine a build ahead sends a
// request the other machine does not serve. The older daemon answers
// `unknown_type` once for each request of that type it received, and keeps its
// socket. The parent's daemon then refused every request of that type waiting
// on its link for its first answer, which was right, and ended the whole link
// for each answer after the first, which made it deaf to every report from
// that machine: on 2026-11-28 a parent with nine children there lost the link
// at the second of nine refusals. Here a parent confirms three children on a
// machine from 0.1.10, which predates `relay-confirm`. Each confirmation is
// refused by name, the link stays up, the next request crosses it, and no
// request reaches that machine twice.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { emptyParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type ParentService } from '../../src/daemon/server.ts';
import { installFakeSsh } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';

const PARENT_ID = 'claude-code-the-parent';
const HOST = 'child-box';
const VERSION = '0.1.10';
const BUILD = '3ea9698';

const profiles: MachineProfile[] = [{ id: HOST, label: HOST, target: HOST, session: 'default', enabled: true }];
const resolve = async (label: string): Promise<MachineProfile> => pickMachine(profiles, label);

/** A daemon on the child's machine from before `relay-confirm`: it serves the relay, and answers any other request by name. */
interface FarDaemon {
  socketPath: string;
  /** Every request the far end received, in order. */
  received: Record<string, unknown>[];
  /** How many subscriptions the far end answered, so a reconnect shows. */
  subscribes(): number;
  stop(): Promise<void>;
}

async function olderDaemon(socketPath: string, serves: Record<string, (request: Record<string, unknown>) => unknown> = {}, options: { refusesSubscribe?: boolean } = {}): Promise<FarDaemon> {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  const received: Record<string, unknown>[] = [];
  const sockets = new Set<net.Socket>();
  let subscribes = 0;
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
        // The heartbeat is a blank line.
        if (!line.trim()) continue;
        const request = JSON.parse(line) as Record<string, unknown>;
        received.push(request);
        const type = String(request['type']);
        if (type === 'relay-subscribe') {
          subscribes += 1;
          // A daemon from before the relay serves no subscription at all, and the link cannot be used.
          if (options.refusesSubscribe) {
            socket.write(`${JSON.stringify({ type: 'error', code: 'unknown_type', message: `unknown request type ${JSON.stringify(type)}` })}\n`);
            continue;
          }
          socket.write(`${JSON.stringify({ type: 'relay-hello', protocol: 4, pid: process.pid, waiting: 0, version: VERSION, build: BUILD })}\n`);
          socket.write(`${JSON.stringify({ type: 'relay-drained', sent: 0 })}\n`);
          continue;
        }
        const serve = serves[type];
        // An older daemon keeps its socket open and names what it does not serve, which is what 0.1.10 does.
        if (serve) socket.write(`${JSON.stringify(serve(request))}\n`);
        else socket.write(`${JSON.stringify({ type: 'error', code: 'unknown_type', message: `unknown request type ${JSON.stringify(type)}` })}\n`);
      }
    });
  });
  await new Promise<void>((done) => server.listen(socketPath, done));
  return {
    socketPath,
    received,
    subscribes: () => subscribes,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

interface Room {
  links: RelayLinks;
  far: FarDaemon;
  /** The children this parent keeps on that machine. */
  children: ChildRecord[];
  /** What the daemon logged, so a case can check the one line a refusal earns. */
  log: string[];
}

/** A parent whose registry holds children on a machine that runs an older daemon. */
async function room(t: test.TestContext, options: { farDaemon?: (socketPath: string) => Promise<FarDaemon>; serves?: Record<string, (request: Record<string, unknown>) => unknown>; refusesSubscribe?: boolean } = {}): Promise<Room> {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-unknown-'));
  assert.ok(!root.startsWith(LIVE_HOME));
  const childHome = path.join(root, 'child', '.bellwether');
  const userHome = path.dirname(childHome);
  fs.mkdirSync(childHome, { recursive: true });
  const ssh = installFakeSsh(t, root, { [HOST]: { home: childHome, userHome, env: {} } });
  const socketPath = path.join(childHome, 'daemon.sock');
  const far = options.farDaemon ? await options.farDaemon(socketPath) : await olderDaemon(socketPath, options.serves, { ...(options.refusesSubscribe ? { refusesSubscribe: true } : {}) });

  const at = new Date(Date.now() - 60_000).toISOString();
  const children: ChildRecord[] = [1, 2, 3].map((n) => ({ id: `child-far-${n}`, name: `first-mate-${n}`, kind: 'claude', harness: 'claude-code', paneId: `w1:p${n}`, tabId: `w1:t${n}`, workspaceId: 'w1', host: HOST, origin: 'spawn', cwd: '/work', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, claimUnconfirmed: { host: HOST, at, reason: 'the relay went away' } }));
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  for (const child of children) upsertChild(PARENT_ID, child);

  const log: string[] = [];
  const links = new RelayLinks({ resolve, initialDelayMs: 20, maxDelayMs: 50, readTimeoutMs: 5_000, heartbeatMs: 1_000, log: (line) => log.push(line) });
  links.start(() => ({}));
  t.after(async () => {
    links.stop();
    await far.stop();
    await ssh.drop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { links, far, children, log };
}

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

function reason(outcome: PromiseSettledResult<unknown>): string {
  assert.equal(outcome.status, 'rejected', 'the request the machine does not serve is refused');
  return (outcome as PromiseRejectedResult).reason instanceof Error ? ((outcome as PromiseRejectedResult).reason as Error).message : String((outcome as PromiseRejectedResult).reason);
}

test('a far daemon that refuses a request type once names it, and the link carries the next request', async (t) => {
  const space = await room(t, { serves: { 'relay-read': (request) => ({ type: 'result', id: request['id'], text: 'Parser ported.' }) } });
  await until('the relay to the machine', () => space.links.state(HOST)?.status === 'connected');
  const [first] = space.children;
  assert.ok(first);

  const outcome = await space.links.confirm(HOST, { parentId: PARENT_ID, childId: first.id, paneId: first.paneId }).then(() => undefined, (error: Error) => error);
  assert.ok(outcome, 'the daemon there refused the confirmation');
  assert.match(outcome.message, /machine child-box runs bellwether 0\.1\.10 build 3ea9698, which does not serve relay-confirm/);
  assert.match(outcome.message, /which came with bellwether 0\.1\.11/);
  assert.equal(space.links.state(HOST)?.status, 'connected', 'one refusal does not end the link');
  assert.equal(space.links.state(HOST)?.lastError, undefined, 'and nothing is recorded as a lost link');

  // The link still carries a request, and the far end saw each request once.
  assert.equal(await space.links.lastMessage({ ...first, session: { kind: 'id', value: 'session-first' } }), 'Parser ported.');
  assert.deepEqual(space.far.received.map((request) => request['type']), ['relay-subscribe', 'relay-confirm', 'relay-read'], 'one line per request, and no second copy');
  assert.equal(space.far.subscribes(), 1, 'the link was never reconnected');
  assert.deepEqual(space.log.filter((line) => line.includes('does not serve a request this one sends')), ['relay: the daemon on machine child-box does not serve a request this one sends, and refused it by name: unknown request type "relay-confirm"'], 'the refusal goes in the log once');
});

test('a refusal for each request of a type leaves the link up, so the next request still crosses it (issue #318)', async (t) => {
  const space = await room(t, { serves: { 'relay-read': (request) => ({ type: 'result', id: request['id'], text: 'Parser ported.' }) } });
  await until('the relay to the machine', () => space.links.state(HOST)?.status === 'connected');

  // The parent confirms every child it started there, as its watcher does once the relay comes back. The older daemon answers each one.
  const outcomes = await Promise.allSettled(space.children.map((child) => space.links.confirm(HOST, { parentId: PARENT_ID, childId: child.id, paneId: child.paneId })));
  for (const outcome of outcomes) assert.match(reason(outcome), /machine child-box runs bellwether 0\.1\.10 build 3ea9698, which does not serve relay-confirm/);
  assert.equal(space.links.state(HOST)?.status, 'connected', 'the second and third refusals do not end the link');
  assert.equal(space.links.state(HOST)?.lastError, undefined, 'and nothing is recorded as a lost link');
  assert.equal(space.far.subscribes(), 1, 'the link was never reconnected');
  assert.equal(space.log.filter((line) => line.includes('does not serve a request this one sends')).length, 1, 'three refusals of one type earn one log line');

  // A request that machine does serve still crosses the link it kept, and no request went twice.
  assert.equal(await space.links.lastMessage({ ...space.children[0]!, session: { kind: 'id', value: 'session-first' } }), 'Parser ported.');
  const types = space.far.received.map((request) => request['type']);
  assert.deepEqual(types, ['relay-subscribe', 'relay-confirm', 'relay-confirm', 'relay-confirm', 'relay-read'], 'one line per request, and no second copy');
  const ids = space.far.received.filter((request) => request['type'] === 'relay-confirm').map((request) => request['id']);
  assert.equal(new Set(ids).size, 3, 'each confirmation was its own request');
});

/** A service that does nothing, so the daemon runs without herdr. */
function quietService(): ParentService {
  return { pending: () => [], tool: async () => { throw new Error('no tool'); }, markRead: () => {}, onEvents: () => {}, watchPane: () => () => {}, stop: () => {} };
}

test('a daemon answers a request type it does not know by name, keeps the socket, and takes the next request', async (t) => {
  const socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bw-unknown-daemon-')), 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home: path.dirname(socketPath), factory: quietService, pruneEveryMs: false });
  const replies: Record<string, unknown>[] = [];
  const socket = net.createConnection(socketPath);
  socket.setEncoding('utf8');
  let buffer = '';
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) replies.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  t.after(async () => {
    socket.destroy();
    await daemon.close();
  });
  await until('the socket', () => socket.readyState === 'open');

  // Two types no release serves, so this daemon meets them as an older one meets a newer request.
  for (const type of ['relay-warp', 'relay-teleport-something']) {
    socket.write(`${JSON.stringify({ type, id: 'r1', parentId: PARENT_ID, childId: 'child-far-1', paneId: 'w1:p1' })}\n`);
    const answer = await until(`the refusal of ${type}`, () => replies.shift());
    assert.equal(answer['type'], 'error');
    assert.equal(answer['code'], 'unknown_type');
    assert.match(String(answer['message']), new RegExp(`unknown request type "${type}"`), 'the refusal names the type');
  }

  // The socket the refusals came on still takes a request, twice over.
  for (const attempt of [1, 2]) {
    socket.write(`${JSON.stringify({ type: 'sessions', id: `s${attempt}` })}\n`);
    const answer = await until(`the sessions answer ${attempt}`, () => replies.shift());
    assert.equal(answer['type'], 'sessions');
    assert.equal(answer['id'], `s${attempt}`);
  }
  assert.equal(socket.destroyed, false, 'the daemon never closed the socket');
});

test('a daemon from before the relay, which refuses the subscription itself, ends the link with its reason', async (t) => {
  const space = await room(t, { refusesSubscribe: true });
  const state = await until('the refusal of the subscription', () => (space.links.state(HOST)?.status === 'reconnecting' ? space.links.state(HOST) : undefined));
  assert.match(String(state?.lastError), /the daemon on machine child-box answered unknown_type: unknown request type "relay-subscribe"\. Update @elecnix\/bellwether on that machine\./);
  assert.equal(space.far.subscribes(), 1, 'the subscription was sent once');
});
