// Tier 2: an observer's connection to the daemon (issue #332). It is the first
// request on its socket, it receives the topology as it stands and each change
// after it, and it is refused every request that acts, including each tool a
// model or an adapter can call.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { addObserver, removeObserver } from '../../src/core/observers.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import type { Topology } from '../../src/core/topology.ts';
import type { ChildRecord, FreedChild, ParentRecord } from '../../src/core/types.ts';
import { DAEMON_PROTOCOL, formatRequest, parseRequest, type DaemonReply } from '../../src/daemon/protocol.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type Daemon, type ParentService } from '../../src/daemon/server.ts';
import { daemonsUnder, stopDaemonsUnder } from '../fixtures/daemons.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { actingCall, actingTools, requestSamples } from '../fixtures/observe-requests.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';

const PARENT_ID = 'claude-code-the-parent';
const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');
const AT = '2026-11-29T00:00:00.000Z';

function parentRecord(): ParentRecord {
  return { ...emptyParent('claude-code', 'the-parent', '/work', { host: 'here', paneId: 'w1:p1' }), id: PARENT_ID };
}

function childRecord(id: string, name: string, extra: Partial<ChildRecord> = {}): ChildRecord {
  return { id, name, kind: 'claude', harness: 'claude-code', paneId: 'w1:p5', host: 'local', origin: 'spawn', startedAt: AT, lastStatus: 'working', statusChangedAt: AT, lastBusyAt: AT, depth: 1, ...extra };
}

function stubService(): ParentService {
  return { tool: async (name) => `the session service ran ${name}`, markRead: () => {}, onEvents: () => {}, pending: () => [], watchPane: () => () => {}, stop: () => {} };
}

/** A raw observer connection, which reads the replies as they arrive. */
class Observer {
  private readonly socket: net.Socket;
  private buffer = '';
  readonly replies: DaemonReply[] = [];
  closed = false;
  private readonly waiters = new Set<() => void>();

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      let index = this.buffer.indexOf('\n');
      while (index >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        index = this.buffer.indexOf('\n');
        if (line.trim()) this.replies.push(JSON.parse(line) as DaemonReply);
      }
      for (const waiter of [...this.waiters]) waiter();
    });
    socket.on('close', () => {
      this.closed = true;
      for (const waiter of [...this.waiters]) waiter();
    });
    socket.on('error', () => {});
  }

  static async connect(socketPath: string): Promise<Observer> {
    const socket = net.createConnection(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    return new Observer(socket);
  }

  send(request: unknown): void {
    this.socket.write(formatRequest(request as never));
  }

  sendLine(line: string): void {
    this.socket.write(line);
  }

  async until<T>(what: string, check: (reply: DaemonReply) => boolean, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.replies.find(check);
      if (found) return found as T;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; saw ${JSON.stringify(this.replies.slice(-3))}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 25);
        this.waiters.add(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  snapshot(): Promise<{ snapshot: Topology; observer: string }> {
    return this.until('the observing reply', (reply) => reply.type === 'observing') as Promise<{ snapshot: Topology; observer: string }>;
  }

  async event(kind: string, what = kind, filter: (event: { kind: string; childId?: string }) => boolean = () => true): Promise<{ kind: string; text: string } & Record<string, unknown>> {
    const reply = await this.until('a topology event', (candidate) => candidate.type === 'topology' && candidate.events.some((event) => event.kind === kind && filter(event)));
    const push = reply as { events: { kind: string; childId?: string }[] };
    return push.events.find((event) => event.kind === kind && filter(event)) as { kind: string; text: string } & Record<string, unknown>;
  }

  close(): void {
    this.socket.destroy();
  }

  /** Wait for the socket to close, which lands a tick after the close or the end that caused it. */
  async ended(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.closed) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the observer socket to close');
      await delay(10);
    }
  }
}

interface World {
  root: string;
  home: string;
  socket: string;
  daemon: Daemon;
  links: RelayLinks;
  ssh?: FakeSsh;
  logs: string[];
}

async function world(t: test.TestContext, options: { far?: boolean } = {}): Promise<World> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-observer-'));
  assert.ok(!root.startsWith(LIVE_HOME));
  const home = path.join(root, 'here', '.bellwether');
  fs.mkdirSync(home, { recursive: true });
  const logs: string[] = [];
  let ssh: FakeSsh | undefined;
  if (options.far) {
    const childHome = path.join(root, 'child', '.bellwether');
    fs.mkdirSync(childHome, { recursive: true });
    ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome: path.dirname(childHome) } });
  }
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = home;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(home, 'daemon.sock');
  const links = new RelayLinks({
    resolve: async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true }),
    initialDelayMs: 50,
    maxDelayMs: 100,
    readTimeoutMs: 10_000,
    log: (line) => logs.push(line),
  });
  const socket = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath: socket, home, factory: () => stubService(), links, log: (line) => logs.push(line) });
  t.after(async () => {
    await daemon.close();
    if (ssh) await ssh.drop();
    // relay-bridge starts the far machine's daemon, which waits out its idle
    // time by design, so the world stops every daemon under its root before
    // it removes the root (issue #583).
    await stopDaemonsUnder(root, home);
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, home, socket, daemon, links, ...(ssh ? { ssh } : {}), logs };
}

function writeParent(change: (record: ParentRecord) => void): void {
  const record = readParent(PARENT_ID) ?? parentRecord();
  change(record);
  saveParent(record);
}

function freed(id: string, name: string, host = 'local'): FreedChild {
  return { id, name, kind: 'claude', harness: 'claude-code', host, paneId: 'w1:p5', startedAt: AT, freedAt: '2026-11-29T03:00:00.000Z', freedBy: PARENT_ID };
}

async function observerOf(w: World, name = 'dash', machines?: string[]): Promise<{ observer: Observer; token: string }> {
  const { token } = addObserver(name);
  const observer = await Observer.connect(w.socket);
  observer.send({ type: 'observe', observer: name, token, ...(machines ? { machines } : {}) });
  return { observer, token };
}

test('an observer sees the fleet as it stands, then each change once', async (t) => {
  const w = await world(t);
  writeParent((record) => {
    record.children = [childRecord('c1', 'worker')];
  });
  const { observer } = await observerOf(w);
  const snapshot = await observer.snapshot();
  assert.equal(snapshot.observer, 'dash');
  assert.deepEqual(snapshot.snapshot.sessions.map((session) => session.id), [PARENT_ID]);
  assert.deepEqual(snapshot.snapshot.children.map((child) => child.id), ['c1']);

  // A spawn writes a record, an adoption is the same write with its origin, and the topology says which.
  writeParent((record) => {
    record.children = [...record.children, childRecord('c2', 'second', { origin: 'adopt', paneId: 'w1:p6' })];
  });
  const adopted = await observer.event('child-adopted');
  assert.equal(adopted['childId'], 'c2');
  assert.match(adopted.text, /adopted second \(c2\)/);

  writeParent((record) => {
    record.children = [...record.children, childRecord('c3', 'third')];
  });
  const spawned = await observer.event('child-spawned', 'c3', (event) => event.childId === 'c3');
  assert.equal(spawned['childId'], 'c3');

  // A child that exits keeps its record and says when.
  writeParent((record) => {
    record.children = record.children.map((child) => (child.id === 'c3' ? childRecord('c3', 'third', { exitedAt: '2026-11-29T04:00:00.000Z' }) : child));
  });
  const exited = await observer.event('child-exited', 'c3', (event) => event.childId === 'c3');
  assert.equal(exited['at'], '2026-11-29T04:00:00.000Z');

  // A child that leaves the children and appears among the freed is a peer now, not an exit.
  writeParent((record) => {
    record.children = record.children.filter((child) => child.id !== 'c3');
    record.freed = [freed('c3', 'third')];
  });
  const peer = await observer.event('child-freed');
  assert.match(peer.text, /is a peer now/);
  observer.close();
  await observer.ended();
});

test('an observer is refused every request that acts, and nothing changes', async (t) => {
  const w = await world(t);
  writeParent((record) => {
    record.children = [childRecord('c1', 'worker')];
  });
  const before = fs.readFileSync(path.join(w.home, 'parents', `${PARENT_ID}.json`), 'utf8');
  const { observer } = await observerOf(w);
  await observer.snapshot();

  // Every request type but the observer's own two, each a valid one the parser takes.
  for (const sample of requestSamples()) {
    if (sample.type === 'observe' || sample.type === 'bye') continue;
    // A parser failure still refuses the request, but this case is about the observer's own refusal.
    assert.doesNotThrow(() => parseRequest(JSON.stringify(sample.request)), `the ${sample.type} sample must parse`);
    observer.send(sample.request);
    const refusal = await observer.until<{ type: 'error'; code: string; message: string }>(`the refusal of ${sample.type}`, (reply) => reply.type === 'error' && reply.message.includes('cannot act'));
    assert.equal(refusal.code, 'observer_cannot_act', `${sample.type} must be refused as an act`);
    observer.replies.length = 0;
  }
  // Every tool and notice a model or an adapter can call, whether or not the daemon serves it here.
  assert.ok(actingTools().length > 5);
  for (const tool of actingTools()) {
    observer.send(actingCall(tool));
    const refusal = await observer.until<{ type: 'error'; code: string }>(`the refusal of ${tool}`, (reply) => reply.type === 'error' && reply.message.includes('cannot act'));
    assert.equal(refusal.code, 'observer_cannot_act', `${tool} must be refused as an act`);
    observer.replies.length = 0;
  }

  // The registry is byte for byte what it was, and no session service ever ran.
  assert.equal(fs.readFileSync(path.join(w.home, 'parents', `${PARENT_ID}.json`), 'utf8'), before);
  assert.ok(!w.logs.some((line) => line.includes('the session service ran')), `a tool ran: ${w.logs.join('\n')}`);
  observer.close();
});

test('a token the record does not hold is refused, and a removed record ends the stream', async (t) => {
  const w = await world(t);
  addObserver('dash');
  const wrong = await Observer.connect(w.socket);
  wrong.send({ type: 'observe', observer: 'dash', token: 'bwo_wrong' });
  const refusal = await wrong.until<{ code: string }>('the refusal', (reply) => reply.type === 'error');
  assert.equal(refusal.code, 'observer_refused');
  await wrong.ended();
  assert.equal(wrong.closed, true, 'a refused observer socket ends');
  const unknown = await Observer.connect(w.socket);
  unknown.send({ type: 'observe', observer: 'nobody', token: 'bwo_x' });
  assert.equal((await unknown.until<{ code: string }>('the refusal', (reply) => reply.type === 'error')).code, 'observer_refused');

  // A record removed while its stream runs ends that stream before the next change reaches it.
  const { observer } = await observerOf(w, 'live');
  await observer.snapshot();
  removeObserver('live');
  writeParent((record) => {
    record.children = [childRecord('c1', 'worker')];
  });
  const revoked = await observer.until<{ code: string }>('the revoked stream', (reply) => reply.type === 'error');
  assert.equal(revoked.code, 'observer_revoked');
  await observer.ended();
  assert.equal(observer.replies.some((reply) => reply.type === 'topology'), false, 'no event reached a removed observer');
});

test('observing is the first request on its connection, or not at all', async (t) => {
  const w = await world(t);
  addObserver('dash');
  const real = addObserver('later').token;
  const afterQuery = await Observer.connect(w.socket);
  afterQuery.send({ type: 'sessions', id: 's1' });
  await afterQuery.until('the sessions reply', (reply) => reply.type === 'sessions');
  afterQuery.send({ type: 'observe', observer: 'later', token: real });
  assert.equal((await afterQuery.until<{ code: string }>('the refusal', (reply) => reply.type === 'error')).code, 'observe_first');

  const afterHello = await Observer.connect(w.socket);
  afterHello.send({ type: 'hello', protocol: DAEMON_PROTOCOL, client: 'test', parent: { harness: 'pi', session: 's1', cwd: '/work', host: 'here', depth: 0, herdrSocket: path.join(w.root, 'herdr.sock') } });
  await afterHello.until('the hello reply', (reply) => reply.type === 'hello');
  afterHello.send({ type: 'observe', observer: 'later', token: real });
  assert.equal((await afterHello.until<{ code: string }>('the refusal', (reply) => reply.type === 'error')).code, 'observe_first');
});

test('a scope keeps the events of its machines, and the snapshot still shows the fleet', async (t) => {
  const w = await world(t);
  writeParent((record) => {
    record.children = [];
  });
  const { observer } = await observerOf(w, 'scoped', ['child-box']);
  const snapshot = await observer.snapshot();
  assert.deepEqual(snapshot.snapshot.children, []);
  // A child here is outside the scope, so it appears in no push.
  writeParent((record) => {
    record.children = [childRecord('c1', 'here-child')];
  });
  writeParent((record) => {
    record.children = [...record.children, childRecord('c2', 'far-child', { host: 'child-box' })];
  });
  const far = await observer.event('child-spawned');
  assert.equal(far['childId'], 'c2');
  assert.equal(far['host'], 'child-box');
  await delay(200);
  const pushes = observer.replies.filter((reply) => reply.type === 'topology') as { events: { childId?: string }[] }[];
  assert.equal(pushes.some((push) => push.events.some((event) => event.childId === 'c1')), false, 'a machine outside the scope sent nothing');
});

test('a child on another machine, its machine dropping and returning, and a session connecting', async (t) => {
  const w = await world(t, { far: true });
  writeParent((record) => {
    record.children = [];
  });
  const { observer } = await observerOf(w, 'fleet');
  await observer.snapshot();

  // A child that runs on another machine makes the daemon dial it, through the fake ssh, as a spawn's call does.
  writeParent((record) => {
    record.children = [childRecord('c1', 'far', { host: 'child-box' })];
  });
  const spawned = await observer.event('child-spawned');
  assert.equal(spawned['host'], 'child-box', 'a spawn on another machine names that machine');
  w.links.sync();
  const reachable = await observer.event('machine-reachable');
  assert.equal(reachable['host'], 'child-box');

  // A child spawned there after the link is up names its machine.
  writeParent((record) => {
    record.children = [...record.children, childRecord('c2', 'far-two', { host: 'child-box', origin: 'adopt' })];
  });
  const adopted = await observer.event('child-adopted');
  assert.equal(adopted['host'], 'child-box');

  // The link drops, and comes back.
  w.ssh?.plan(['refuse']);
  assert.equal(await w.ssh?.drop(), 1);
  const lost = await observer.event('machine-lost');
  assert.equal(lost['host'], 'child-box');
  assert.match(lost.text, /stopped answering/);
  await observer.event('machine-reachable', 'the machine to answer again');

  // A far child that its parent frees is a peer on that machine now.
  writeParent((record) => {
    record.children = record.children.filter((child) => child.id !== 'c1');
    record.freed = [freed('c1', 'far', 'child-box')];
  });
  const peer = await observer.event('child-freed');
  assert.equal(peer['host'], 'child-box', 'a freeing on another machine names that machine');
  assert.match(peer.text, /is a peer now/);

  // A session that says hello is a session in the topology, and one that goes is no longer connected.
  saveParent(emptyParent('pi', 'another', '/work', { host: 'here' }));
  const client = await Observer.connect(w.socket);
  client.send({ type: 'hello', protocol: DAEMON_PROTOCOL, client: 'test', parent: { harness: 'pi', session: 'another', cwd: '/work', host: 'here', depth: 0, herdrSocket: path.join(w.root, 'herdr.sock') } });
  await client.until('the hello reply', (reply) => reply.type === 'hello');
  const connected = await observer.event('session-connected');
  assert.match(connected.text, /session pi-another/);
  client.send({ type: 'bye' });
  const left = await observer.event('session-left');
  assert.match(left.text, /left the daemon/);
});

test('the sessions reply lists the observers connected now, and doctor reads it', async (t) => {
  const w = await world(t);
  const { observer } = await observerOf(w, 'dash', ['child-box']);
  await observer.snapshot();
  const query = await Observer.connect(w.socket);
  query.send({ type: 'sessions', id: 's1' });
  const reply = await query.until<{ observers?: { name: string; connectedAt: string; machines?: string[] }[] }>('the sessions reply', (candidate) => candidate.type === 'sessions');
  assert.deepEqual(reply.observers?.map(({ name, machines }) => ({ name, machines })), [{ name: 'dash', machines: ['child-box'] }]);
  assert.match(reply.observers?.[0]?.connectedAt ?? '', /^\d{4}-/);
});

test('a bye ends the observer connection without a second snapshot', async (t) => {
  const w = await world(t);
  const { observer } = await observerOf(w);
  await observer.snapshot();
  observer.send({ type: 'bye' });
  await observer.ended();
  assert.equal(observer.replies.filter((reply) => reply.type === 'observing').length, 1);
});

/** Run the CLI on a machine whose Bellwether home is this test's, and answer its output. */
function cli(w: World, argv: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...argv], { env: { ...process.env, BELLWETHER_HOME: w.home, BELLWETHER_DAEMON_SOCKET: w.socket, ...env }, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ code: error ? 1 : 0, stdout, stderr });
    });
  });
}

test('the CLI makes a credential, lists it, watches with it, and removes it', async (t) => {
  const w = await world(t);
  writeParent((record) => {
    record.children = [];
  });
  const out = path.join(w.root, 'token');
  const added = await cli(w, ['observer', 'add', 'dash', '--out', out]);
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /observer dash added/);
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  const token = fs.readFileSync(out, 'utf8').trim();
  assert.match(token, /^bwo_/);
  const listed = await cli(w, ['observer', 'list']);
  assert.match(listed.stdout, /dash\tadded/);

  // The watcher prints the snapshot, then each change, and the connection cannot act.
  const watcher = execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'observe', '--observer', 'dash', '--token-file', out], { env: { ...process.env, BELLWETHER_HOME: w.home, BELLWETHER_DAEMON_SOCKET: w.socket }, encoding: 'utf8' });
  let seen = '';
  watcher.stdout?.on('data', (chunk: string) => {
    seen += chunk;
  });
  t.after(() => {
    watcher.kill('SIGINT');
  });
  const deadline = Date.now() + 10_000;
  while (!seen.includes('TOPOLOGY 1 session(s)') && Date.now() < deadline) await delay(25);
  assert.match(seen, /TOPOLOGY 1 session\(s\)/);
  writeParent((record) => {
    record.children = [childRecord('c1', 'worker')];
  });
  const eventDeadline = Date.now() + 10_000;
  while (!seen.includes('child-spawned') && Date.now() < eventDeadline) await delay(25);
  assert.match(seen, /child-spawned\s+child worker \(c1\) of session claude-code-the-parent appeared on local in pane w1:p5/);

  const denied = await cli(w, ['observe', '--observer', 'dash', '--token-file', path.join(w.root, 'missing-token')]);
  assert.notEqual(denied.code, 0);
  const removed = await cli(w, ['observer', 'remove', 'dash']);
  assert.equal(removed.code, 0, removed.stderr);
  assert.match(removed.stdout, /stream ends/);
  // The watcher ends before the world's daemon closes. A watcher still running
  // then would start a daemon of its own, as `bellwether observe` does after a
  // daemon stops, and that one would outlast the case (issue #583).
  await new Promise<void>((resolve) => {
    if (watcher.exitCode !== null || watcher.signalCode !== null) resolve();
    else {
      watcher.once('exit', () => resolve());
      watcher.kill('SIGINT');
    }
  });
});

/** A `bellwether observe` process for one observer, with what it printed so far and how it ended. */
interface Watcher {
  out(): string;
  err(): string;
  until(what: string, ok: () => boolean, ms?: number): Promise<void>;
  ended: Promise<number | null>;
}

async function watchAs(t: test.TestContext, w: World, name: string): Promise<Watcher> {
  const tokenFile = path.join(w.root, `${name}-token`);
  const added = await cli(w, ['observer', 'add', name, '--out', tokenFile]);
  assert.equal(added.code, 0, added.stderr);
  const child = execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'observe', '--observer', name, '--token-file', tokenFile], { env: { ...process.env, BELLWETHER_HOME: w.home, BELLWETHER_DAEMON_SOCKET: w.socket }, encoding: 'utf8' });
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk: string) => (out += chunk));
  child.stderr?.on('data', (chunk: string) => (err += chunk));
  const ended = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  // The watcher ends before the world's daemon closes, for the reason the CLI case gives.
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGINT');
    await ended;
  });
  return {
    out: () => out,
    err: () => err,
    ended,
    async until(what, ok, ms = 10_000) {
      const deadline = Date.now() + ms;
      while (!ok() && Date.now() < deadline) await delay(25);
      assert.ok(ok(), `the observer never showed ${what}; it printed:\n${out}\n${err}`);
    },
  };
}

/** A daemon on the world's home and socket, like the one `world` starts, closed when the case ends. */
async function restartDaemon(t: test.TestContext, w: World): Promise<Daemon> {
  const links = new RelayLinks({ resolve: async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true }), initialDelayMs: 50, maxDelayMs: 100, readTimeoutMs: 10_000, log: (line) => w.logs.push(line) });
  const daemon = await startDaemon({ socketPath: w.socket, home: w.home, factory: () => stubService(), links, log: (line) => w.logs.push(line) });
  t.after(() => daemon.close());
  return daemon;
}

const WAITING = /no daemon answers on .*daemon\.sock, so this observer waits for one, and attaches when one starts/;

test('an observer whose daemon stops starts none, says so once, and ends with one sentence when the home goes (issue #728)', async (t) => {
  const w = await world(t);
  writeParent((record) => {
    record.children = [];
  });
  const watcher = await watchAs(t, w, 'stays');
  await watcher.until('its snapshot', () => watcher.out().includes('TOPOLOGY 1 session(s)'));
  await w.daemon.close();
  await watcher.until('that it waits', () => WAITING.test(watcher.err()));
  // Long enough for several of its tries at the first waits.
  await delay(2_000);
  assert.deepEqual(daemonsUnder(w.root), [], 'an observer is a view, and starting a daemon is an act');
  assert.equal(watcher.err().match(new RegExp(WAITING.source, 'g'))?.length, 1, 'it says it waits once, not at every try');
  fs.rmSync(w.home, { recursive: true, force: true });
  const code = await Promise.race([watcher.ended, delay(60_000).then(() => 'still running')]);
  assert.equal(code, 1);
  assert.match(watcher.err(), /Bellwether's home .* was removed, so this observer has no daemon to wait for and stops\./);
  assert.equal(fs.existsSync(w.home), false, 'the observer leaves the home gone');
});

test('an observer that starts before its daemon waits, and attaches by itself once one starts (issue #728)', async (t) => {
  const w = await world(t);
  writeParent((record) => {
    record.children = [];
  });
  await w.daemon.close();
  const watcher = await watchAs(t, w, 'early');
  await watcher.until('that it waits', () => WAITING.test(watcher.err()));
  await delay(1_000);
  assert.deepEqual(daemonsUnder(w.root), [], 'its first connection starts no daemon either');
  await restartDaemon(t, w);
  await watcher.until('its snapshot from the new daemon', () => watcher.out().includes('TOPOLOGY 1 session(s)'), 45_000);
  writeParent((record) => {
    record.children = [childRecord('c1', 'worker')];
  });
  await watcher.until('a change on the new daemon', () => watcher.out().includes('child-spawned'));
});
