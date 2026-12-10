// Tier 2: a parent's daemon and the daemon on a child's machine, one build
// apart (issue #318). Two Bellwether homes in one temporary root are joined by
// the fake ssh, and the far daemon is a stand-in that serves the relay and only
// the requests a named build knows. The link carries reports, retirements and
// teleports, so a request the far daemon does not know must cost that one
// request, refused by name, and never the connection.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { FarPredates } from '../../src/core/pane-claims.ts';
import { emptyParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { installFakeSsh } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';

const PARENT_ID = 'claude-code-the-parent';
const CHILD_ID = 'child-far';
const PANE = 'w1:p3';
const HOST = 'child-box';
const profiles: MachineProfile[] = [{ id: HOST, label: HOST, target: HOST, session: 'default', enabled: true }];
const resolve = async (label: string): Promise<MachineProfile> => pickMachine(profiles, label);

/** What the far daemon answers, and what it pretends to know. */
interface FarOptions {
  version: string;
  build: string;
  /** The feature names its relay-hello lists, for a daemon new enough to list them. */
  features?: string[];
  /** The request types it answers apart from the subscribe. Anything else gets unknown_type. */
  serves?: string[];
  /** Whether its unknown_type reply echoes the request's id, as this release does. */
  echoesId?: boolean;
  /** Error lines to write once the relay is up, to stand in for a reply with no request waiting. */
  stray?: string[];
}

interface Far {
  socketPath: string;
  /** Every request line it received, in order. */
  requests(): { type: string; id?: string }[];
  /** Write one line to every connected peer, as a daemon that speaks first does. */
  send(line: string): void;
  stop(): Promise<void>;
}

/** A daemon on the child's machine that serves the relay and knows only the requests its build does. */
async function farDaemon(socketPath: string, options: FarOptions): Promise<Far> {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  const sockets = new Set<net.Socket>();
  const lines: { type: string; id?: string }[] = [];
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
        const request = JSON.parse(line) as { type: string; id?: string };
        lines.push({ type: request.type, ...(request.id ? { id: request.id } : {}) });
        if (request.type === 'relay-subscribe') {
          socket.write(`${JSON.stringify({ type: 'relay-hello', protocol: 4, pid: process.pid, waiting: 0, version: options.version, build: options.build, ...(options.features ? { features: options.features } : {}) })}\n`);
          socket.write(`${JSON.stringify({ type: 'relay-drained', sent: 0 })}\n`);
          for (const extra of options.stray ?? []) socket.write(`${extra}\n`);
          continue;
        }
        if ((options.serves ?? []).includes(request.type)) {
          socket.write(`${JSON.stringify({ type: 'result', id: request.id, text: request.type === 'relay-free' ? 'freed' : '{}' })}\n`);
          continue;
        }
        // An older daemon that does not parse the request at all: it names the type, and nothing else.
        socket.write(`${JSON.stringify({ type: 'error', code: 'unknown_type', message: `unknown request type ${JSON.stringify(request.type)}`, ...(options.echoesId && request.id ? { id: request.id } : {}) })}\n`);
      }
    });
  });
  await new Promise<void>((done) => server.listen(socketPath, done));
  return {
    socketPath,
    requests: () => [...lines],
    send: (line) => {
      for (const socket of sockets) if (socket.writable) socket.write(`${line}\n`);
    },
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

interface Room {
  far: Far;
  links: RelayLinks;
  log: string[];
}

async function room(t: test.TestContext, options: FarOptions): Promise<Room> {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-skew-'));
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const ssh = installFakeSsh(t, root, { [HOST]: { home: childHome, userHome: path.dirname(childHome) } });
  const far = await farDaemon(path.join(childHome, 'daemon.sock'), options);
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');
  const record: ChildRecord = {
    id: CHILD_ID,
    name: 'first-mate',
    kind: 'claude',
    harness: 'claude-code',
    paneId: PANE,
    tabId: 'w1:t3',
    host: HOST,
    origin: 'spawn',
    cwd: path.join(root, 'child', 'work'),
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    lastStatus: 'idle',
    statusChangedAt: new Date(Date.now() - 60_000).toISOString(),
    lastBusyAt: new Date(Date.now() - 60_000).toISOString(),
    depth: 1,
  };
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, record);
  const log: string[] = [];
  const links = new RelayLinks({ resolve, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 5_000, heartbeatMs: 1_000, log: (line) => log.push(line) });
  t.after(async () => {
    links.stop();
    await ssh.drop();
    await far.stop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
    fs.rmSync(root, { recursive: true, force: true });
  });
  links.start(() => ({ refused: 'this daemon takes no reports in this case' }));
  links.sync();
  await until('the relay to child-box', () => links.state(HOST)?.status === 'connected');
  return { far, links, log };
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

const ask = { parentId: PARENT_ID, childId: CHILD_ID, paneId: PANE };

/** One more request over the link that is already open, whose answer only arrives if the connection is up. */
async function freeOver(w: Room): Promise<void> {
  await w.links.free(HOST, { parentId: PARENT_ID, childId: CHILD_ID, token: '0'.repeat(64), by: 'parent-box', byName: 'the-parent', at: new Date().toISOString() });
}

test('a far daemon that lists no relay-confirm is refused by name at the connect, with no request sent and the link still up (issue #318)', async (t) => {
  const w = await room(t, { version: '0.1.10', build: '3ea9698a4ed9', features: ['relay-message', 'relay-retire'], serves: [] });
  const error = await w.links.confirm(HOST, ask).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof FarPredates, `the answer names the skew: ${String(error)}`);
  assert.match(error.message, /machine child-box runs bellwether 0\.1\.10 build 3ea9698a4ed9, which does not serve relay-confirm/);
  assert.match(error.message, /which came with bellwether 0\.1\.11/);
  // The capability list answered this once, at the connect, so the request never went out.
  assert.deepEqual(w.far.requests().filter((request) => request.type === 'relay-confirm'), []);
  assert.equal(w.links.state(HOST)?.status, 'connected', 'the link is still up');
  assert.equal(w.links.state(HOST)?.lastError, undefined);
});

test('an unknown request type is a refusal for that request and the link stays up, carrying the next one (issue #318)', async (t) => {
  // A daemon from before relay-hello listed features, so the request goes out and comes back unknown.
  const w = await room(t, { version: '0.1.10', build: '3ea9698a4ed9', serves: ['relay-free'] });
  const error = await w.links.confirm(HOST, ask).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof FarPredates, `the refusal names the request and the build: ${String(error)}`);
  assert.match(error.message, /relay-confirm/);
  assert.match(error.message, /bellwether 0\.1\.10 build 3ea9698a4ed9/);
  assert.deepEqual(w.far.requests().filter((request) => request.type === 'relay-confirm').length, 1, 'the request went out once');
  assert.equal(w.links.state(HOST)?.status, 'connected', 'the connection that answered unknown_type is still up');
  // The same connection carries the next request.
  await freeOver(w);
  assert.equal(w.links.state(HOST)?.status, 'connected');
});

test('an error with no request waiting is dropped for its own type, and the reports on that link keep flowing (issue #318)', async (t) => {
  // A far daemon a build ahead sends a reply this one has no request for, such as a request that timed out.
  const w = await room(t, { version: '0.1.12', build: '1a2c2a79b80f', serves: ['relay-free'], stray: [JSON.stringify({ type: 'error', code: 'unknown_type', message: 'unknown request type "relay-confirm"' })] });
  await until('the stray reply to be read', () => w.log.some((line) => line.includes('unknown_type') || line.includes('unknown request')));
  assert.equal(w.links.state(HOST)?.status, 'connected', 'an unmatched reply never ends the link');
  assert.equal(w.links.state(HOST)?.lastError, undefined);
  await freeOver(w);
  assert.equal(w.links.state(HOST)?.status, 'connected', 'the link still carries a request');
});
