// Tier 2: the daemon over a real Unix socket. A fake service factory stands in
// for herdr, so the cases cover only what the daemon owns: one service per
// parent, events pushed to every attached client, receipts, replay after a
// reconnect, bye, drain and the idle exit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DaemonClient, drainDaemon, startDaemonProcess } from '../../src/daemon/client.ts';
import { acquire, readLock, release } from '../../src/daemon/lock.ts';
import { describeUpgrade, describeVersions, gatherUpgrade } from '../../src/daemon/upgrade-status.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { BELLWETHER_VERSION } from '../../src/core/version.ts';
import { DAEMON_PROTOCOL } from '../../src/daemon/protocol.ts';
import { canConnect, startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import type { CallerIdentity, ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import type { InboxMessage } from '../../src/daemon/protocol.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { parentId as registryId } from '../../src/core/paths.ts';

interface FakeService extends ParentService {
  emit(entries: OutboxEntry[]): void;
  calls: { tool: string; args: Record<string, unknown>; caller?: CallerIdentity }[];
  read: string[];
  stopped: boolean;
}

function entry(childId: string, event: OutboxEntry['event']): OutboxEntry {
  return { receipt: `bw-${childId}-${event}`, childId, name: childId, kind: 'pi', paneId: 'w1:p1', event, text: 'text', at: new Date(0).toISOString(), read: false };
}

/** A factory whose services share one pending list, so a reconnect replays it. */
function fakeFactory(): { factory: ServiceFactory; services: FakeService[]; emit: (entries: OutboxEntry[]) => void } {
  const pending = new Set<OutboxEntry>();
  const services: FakeService[] = [];
  const handlers = new Set<(entries: OutboxEntry[]) => void>();
  const build = (): FakeService => {
    const service: FakeService = {
      calls: [],
      read: [],
      stopped: false,
      pending: () => [...pending],
      async tool(name, args, caller) {
        service.calls.push({ tool: name, args, caller });
        if (name === 'agent_list') return 'two children';
        throw new Error(`no tool ${name}`);
      },
      markRead(receipts) {
        service.read.push(...receipts);
        for (const receipt of receipts) for (const item of pending) if (item.receipt === receipt) pending.delete(item);
      },
      onEvents(handler) {
        handlers.add(handler);
      },
      watchPane(_paneId, _handler) {
        return () => {};
      },
      stop() {
        service.stopped = true;
      },
      emit(entries) {
        handlers.add(() => {});
        for (const item of entries) pending.add(item);
        for (const handler of handlers) handler(entries);
      },
    };
    services.push(service);
    return service;
  };
  return {
    factory: () => build(),
    services,
    emit: (entries) => {
      for (const service of services) service.emit(entries);
    },
  };
}

function workspace(): { home: string; socket: string; cleanup: () => void } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-daemon-'));
  const socket = path.join(home, 'daemon.sock');
  return { home, socket, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

function parent(name = 'session-1'): { harness: 'pi'; session: string; cwd: string; host: string; depth: number; herdrSocket: string } {
  return { harness: 'pi', session: name, cwd: '/tmp', host: 'machine', depth: 0, herdrSocket: '/tmp/herdr.sock' };
}

async function until(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('the condition never became true');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Whether the condition holds within the bound, so a case asserts rather than times out. */
async function soon(predicate: () => boolean, timeoutMs = 2000): Promise<boolean> {
  try {
    await until(predicate, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

test('two clients of one parent share one service', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const first = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
  const second = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
  assert.equal(first.parentId, second.parentId);
  assert.equal(first.pid, daemon.pid);
  assert.equal(fake.services.length, 1);
  await first.close();
  await second.close();
  await daemon.close();
  space.cleanup();
});

test('a tool call returns its text, and a failure returns its message', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const client = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
  assert.equal(await client.tool('agent_list', {}), 'two children');
  await assert.rejects(() => client.tool('agent_stop', { child: 'one' }), /no tool agent_stop/);
  assert.deepEqual(fake.services[0]?.calls.map((call) => call.tool), ['agent_list', 'agent_stop']);
  await client.close();
  await daemon.close();
  space.cleanup();
});

test('every call carries the caller identity from the client hello', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const client = await DaemonClient.connect({ ...parent('child-session'), paneId: 'w1:p4', childId: 'kid-1' }, { home: space.home, spawn: false });
  await client.tool('agent_list', {});
  assert.deepEqual(fake.services[0]?.calls[0]?.caller, { childId: 'kid-1', paneId: 'w1:p4' });
  await client.close();
  await daemon.close();
  space.cleanup();
});

test('an event reaches every client of the parent, and a receipt marks it read', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const first = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
  const second = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
  const seen: OutboxEntry[][] = [];
  first.onEvents((entries) => seen.push(entries));
  second.onEvents((entries) => seen.push(entries));
  fake.emit([entry('c1', 'idle')]);
  await until(() => seen.length === 2);
  first.receipts(['bw-c1-idle']);
  await until(() => fake.services[0]?.read.includes('bw-c1-idle') === true);
  await first.close();
  await second.close();
  await daemon.close();
  space.cleanup();
});

test('a session restarted on another launch reads what changed once, in its session', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  // The record is what a restart leaves its notice on, and the hello reads it.
  const id = registryId('pi', 'restarted-session');
  saveParent({ ...emptyParent('pi', 'restarted-session', '/tmp', { host: 'machine' }), restartNotice: { at: new Date().toISOString(), text: 'Bellwether restarted this session on a different launch: it ran on route example-router at tier example-frontier, and it now runs on a bare start with --model example-small. Its conversation, its children and its record are unchanged.' } });
  const hello = { ...parent('restarted-session'), accepts: ['message', 'tools'] };

  const seen: InboxMessage[] = [];
  const first = await DaemonClient.connect(hello, { home: space.home, spawn: false });
  assert.equal(first.parentId, id);
  first.onMessage((message) => seen.push(message));
  await until(() => seen.length === 1);
  assert.match(seen[0]?.text ?? '', /it ran on route example-router at tier example-frontier, and it now runs on a bare start with --model example-small/);
  assert.equal(seen[0]?.from, 'Bellwether');
  assert.ok(readParent(id)?.restartNotice?.toldAt, 'the record says the session read it');
  await first.close();

  const second = await DaemonClient.connect(hello, { home: space.home, spawn: false });
  second.onMessage((message) => seen.push(message));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(seen.length, 1, 'a later connection is not told again');
  await second.close();
  await daemon.close();
  space.cleanup();
});

test('a session that is also a child reads its failed restart from its own server, and doctor stops reporting it', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  // A child that restarted itself and did not come back holds the failure and
  // its notice on its own record. Its tools come from its child server, which
  // says hello with the child id its parent gave it.
  const id = registryId('claude-code', 'restarted-child');
  const at = new Date().toISOString();
  saveParent({ ...emptyParent('claude-code', 'restarted-child', '/tmp', { host: 'machine' }), restartFailed: { at, oldPane: 'w1:p1', session: 'restarted-child', error: 'herdr detected no claude in the new pane', reopen: 'bellwether resume claude-code-restarted-child' }, restartNotice: { at, text: `Bellwether could not restart this session at ${at}: herdr detected no claude in the new pane.` } });
  const hello = { ...parent('restarted-child'), harness: 'claude-code' as const, childId: 'c-own', accepts: ['message', 'tools'] };

  const seen: InboxMessage[] = [];
  const client = await DaemonClient.connect(hello, { home: space.home, spawn: false });
  assert.equal(client.parentId, id);
  client.onMessage((message) => seen.push(message));
  await until(() => seen.length === 1);
  assert.match(seen[0]?.text ?? '', /could not restart this session/);
  assert.ok(readParent(id)?.restartNotice?.toldAt, 'the record says the session read it');
  assert.equal(readParent(id)?.restartFailed, undefined, 'the failure doctor reports goes with the notice');
  await client.close();
  await daemon.close();
  space.cleanup();
});

test('an entry the daemon settled arrives read, and the client drops it rather than resending it', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const client = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
  const seen: OutboxEntry[][] = [];
  client.onEvents((entries) => seen.push(entries));
  const blocked = entry('c1', 'blocked');
  fake.emit([blocked]);
  await until(() => client.unread().length === 1);
  // The child moved on before the parent read the dialog.
  fake.emit([{ ...blocked, read: true, supersededBy: 'state:working' }, entry('c2', 'idle')]);
  await until(() => seen.length === 2);
  assert.deepEqual(client.unread().map((item) => item.receipt), ['bw-c2-idle']);
  assert.deepEqual(seen[1]?.map((item) => item.receipt), ['bw-c2-idle']);
  await client.close();
  await daemon.close();
  space.cleanup();
});

test('a client that reconnects receives what it missed', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const first = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
  fake.emit([entry('c1', 'report')]);
  await first.close();
  const second = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
  const pending = await second.pending();
  assert.deepEqual(pending.map((item) => item.receipt), ['bw-c1-report']);
  await second.close();
  await daemon.close();
  space.cleanup();
});

test('the last bye stops the parent service, and a reconnect builds a new one', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const first = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
  await first.close();
  await until(() => fake.services[0]?.stopped === true);
  const second = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
  assert.equal(fake.services.length, 2);
  await second.close();
  await daemon.close();
  space.cleanup();
});

test('the last socket closing without a bye stops the parent service, and a reconnect builds a new one', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const socket = net.createConnection(space.socket);
  try {
    // An adapter whose process ends closes its socket without saying bye. Its
    // service and watcher must not outlive it, or they tick against herdr for a
    // session that is gone (issue #407).
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.setEncoding('utf8');
    socket.write(`${JSON.stringify({ type: 'hello', protocol: DAEMON_PROTOCOL, client: 'test', parent: parent() })}\n`);
    await until(() => fake.services.length === 1);
    socket.destroy();
    const stopped = await soon(() => fake.services[0]?.stopped === true);
    assert.equal(stopped, true, 'the service stops when its session\'s last socket closes without a bye');
    assert.equal(daemon.parents().length, 0, 'no service is left behind');
    const second = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
    assert.equal(fake.services.length, 2, 'a session that comes back gets a service of its own');
    await second.close();
  } finally {
    socket.destroy();
    await daemon.close();
    space.cleanup();
  }
});

test('drain closes the daemon and its socket', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const client = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
  await client.drain();
  await until(() => !fs.existsSync(space.socket));
  assert.equal(daemon.closed, true);
  await daemon.close();
  space.cleanup();
});

test('bellwether drain stops a running daemon, and reports when none answers', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  assert.equal(await drainDaemon(space.socket), true);
  assert.equal(daemon.closed, true);
  assert.equal(await drainDaemon(space.socket), false);
  await daemon.close();
  space.cleanup();
});

test('the daemon lock records the package version and protocol', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const lock = readLock(space.home);
  const manifest = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(lock?.version, manifest.version);
  assert.equal(BELLWETHER_VERSION, manifest.version);
  assert.equal(lock?.protocol, DAEMON_PROTOCOL);
  await daemon.close();
  space.cleanup();
});

test('the daemon exits when idle past its threshold', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory, idleMs: 50, idleCheckMs: 10 });
  const client = await DaemonClient.connect(parent(), { home: space.home, spawn: false });
  await client.close();
  await until(() => daemon.closed, 2000);
  await daemon.close();
  space.cleanup();
});

test('a hello with another protocol is refused and names the daemon protocol', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const socket = net.createConnection(space.socket);
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  let reply = '';
  socket.on('data', (chunk) => { reply += chunk.toString('utf8'); });
  socket.write(`${JSON.stringify({ type: 'hello', protocol: DAEMON_PROTOCOL + 1, client: '9', parent: parent() })}\n`);
  await until(() => reply.includes('protocol_mismatch'));
  const parsed = JSON.parse(reply.trim()) as { type: string; code: string; protocol: number };
  assert.equal(parsed.code, 'protocol_mismatch');
  assert.equal(parsed.protocol, DAEMON_PROTOCOL);
  socket.destroy();
  await daemon.close();
  space.cleanup();
});

test('the relay hello lists what the daemon serves, so a peer reads the skew at the connect (issue #318)', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const socket = net.createConnection(space.socket);
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  let reply = '';
  socket.on('data', (chunk) => { reply += chunk.toString('utf8'); });
  socket.write(`${JSON.stringify({ type: 'relay-subscribe', protocol: DAEMON_PROTOCOL, parentIds: ['a-parent'] })}\n`);
  await until(() => reply.includes('relay-drained'));
  const hello = reply.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { type: string; features?: string[] }).find((parsed) => parsed.type === 'relay-hello');
  assert.ok(hello, `the relay hello carries the list: ${reply}`);
  assert.equal(hello.features?.includes('relay-confirm'), true, 'a parent reads what this machine serves, without asking for one it lacks');
  assert.equal(hello.features?.includes('relay-retire'), true);
  socket.destroy();
  await daemon.close();
  space.cleanup();
});

test('a request type the daemon cannot parse is refused with its own id, and the connection keeps answering (issue #318)', async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const socket = net.createConnection(space.socket);
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  let reply = '';
  socket.on('data', (chunk) => { reply += chunk.toString('utf8'); });
  // A request a build ahead of this one sends, from the parent's daemon to this machine.
  socket.write(`${JSON.stringify({ type: 'relay-confirm-from-ahead', id: 'r7', childId: 'kid', parentId: 'a-parent', paneId: 'w1:p1' })}\n`);
  await until(() => reply.includes('unknown_type'));
  const refused = JSON.parse(reply.trim()) as { type: string; id?: string; code: string; message: string };
  assert.equal(refused.code, 'unknown_type');
  assert.equal(refused.id, 'r7', 'the answer settles that one request, not the connection');
  assert.match(refused.message, /relay-confirm-from-ahead/);
  // The same socket takes the next request, which is what a peer needs from a link that every report rides.
  socket.write(`${JSON.stringify({ type: 'relay-subscribe', protocol: DAEMON_PROTOCOL, parentIds: ['a-parent'] })}\n`);
  await until(() => reply.includes('relay-drained'));
  assert.equal(socket.destroyed, false);
  socket.destroy();
  await daemon.close();
  space.cleanup();
});

/**
 * A daemon from an older release: it takes the lock while it listens, refuses
 * a newer hello, and closes on drain. Its drain drops the lock and unlinks the
 * socket before it reports the drain done, which is what a daemon of that
 * release does, so a client that waits for both sees one moment (issue #438).
 */
async function olderDaemon(space: { home: string; socket: string }, protocol: number): Promise<{ drained: () => boolean; close: () => Promise<void> }> {
  assert.equal(acquire(space.home, space.socket).kind, 'acquired');
  let drained = false;
  const open = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const request = JSON.parse(buffer.slice(0, index)) as { type: string };
        buffer = buffer.slice(index + 1);
        if (request.type === 'hello') socket.write(`${JSON.stringify({ type: 'error', code: 'protocol_mismatch', message: 'the client spoke another protocol', protocol })}\n`);
        if (request.type === 'drain') {
          // Both go before the reply, so the wait this reply ends never sees a
          // lock that outlives the socket it belongs to.
          release(space.home);
          fs.rmSync(space.socket, { force: true });
          drained = true;
          server.close();
          socket.end(`${JSON.stringify({ type: 'closed' })}\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(space.socket, resolve));
  return {
    drained: () => drained,
    close: () =>
      new Promise((resolve) => {
        for (const socket of open) socket.destroy();
        if (!server.listening) return resolve();
        server.close(() => resolve());
      }),
  };
}

test('a client newer than the running daemon drains it and starts its own', async () => {
  const space = workspace();
  const old = await olderDaemon(space, DAEMON_PROTOCOL - 1);
  // The replacement comes up in-process once the old one is gone, and the entry
  // this client spawns writes this file before it exits. That file is the only
  // signal that the client has finished waiting: a daemon that starts earlier
  // is the one the wait then reports as the old daemon that never let go,
  // because this case's daemon runs in the test process, and its pid lives as
  // long as the run does (issue #438).
  const handedOver = path.join(space.home, 'handed-over');
  const entry = path.join(space.home, 'noop.mjs');
  fs.writeFileSync(entry, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(handedOver)}, '');\n`);
  const fake = fakeFactory();
  let replacement: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let starting = false;
  const watcher = setInterval(() => {
    if (starting || replacement || !old.drained() || !fs.existsSync(handedOver)) return;
    starting = true;
    void (async () => {
      try {
        // A socket file can outlive the daemon that wrote it, so ask the socket.
        if (await canConnect(space.socket)) return;
        replacement = await startDaemon({ socketPath: space.socket, factory: fake.factory });
      } catch {
        // The connect that waits on this socket reports the failure, with its own name.
      } finally {
        starting = false;
      }
    })();
  }, 10);
  try {
    // A few seconds of its own rather than the product's 90 s for a real
    // daemon, so a hang here fails fast and reads as this case's defect.
    const client = await DaemonClient.connect(parent(), { home: space.home, entry, handoverTimeoutMs: 5_000 });
    assert.equal(old.drained(), true, 'the older daemon was asked to drain');
    assert.equal(client.pid, replacement?.pid);
    await client.close();
  } finally {
    clearInterval(watcher);
    await old.close();
    await replacement?.close();
    space.cleanup();
  }
});

test('a client the running daemon refuses leaves it alone and says what that daemon serves', async () => {
  const space = workspace();
  const newer = await olderDaemon(space, DAEMON_PROTOCOL + 1);
  try {
    await assert.rejects(DaemonClient.connect(parent(), { home: space.home, spawn: false }), new RegExp(`serves protocol ${DAEMON_PROTOCOL + 1}, and this session speaks protocols \\d+ to ${DAEMON_PROTOCOL}`));
    assert.equal(newer.drained(), false);
  } finally {
    await newer.close();
    space.cleanup();
  }
});

test('a daemon started from a checkout records the checkout entry point in its lock', async () => {
  const space = workspace();
  try {
    await startDaemonProcess(space.home, space.socket);
    const lock = readLock(space.home);
    // From the sources, the client starts src/daemon/main.ts beside itself, in this repository's working tree.
    assert.equal(lock?.entry, fs.realpathSync(new URL('../../src/daemon/main.ts', import.meta.url)));
    assert.equal(lock?.origin, 'checkout');
    assert.equal(lock?.version, BELLWETHER_VERSION);
    assert.equal(lock?.protocol, DAEMON_PROTOCOL);
  } finally {
    await drainDaemon(space.socket);
    await stopDaemonsUnder(space.home);
    space.cleanup();
  }
});

// Issue #131: nothing named the session that kept starting an old daemon.
test("a daemon's lock names the process that started it, and the daemon does not pass that on", async () => {
  const space = workspace();
  try {
    const client = await DaemonClient.connect(parent('starter-session'), { home: space.home, socketPath: space.socket });
    const lock = readLock(space.home);
    assert.equal(lock?.starter?.pid, process.pid);
    assert.equal(lock?.starter?.ppid, process.ppid);
    assert.equal(lock?.starter?.cwd, process.cwd());
    assert.equal(lock?.starter?.harness, 'pi');
    assert.equal(lock?.starter?.session, 'starter-session');
    // Doctor reads the daemon's parent from the process table, and finds this process.
    const upgrade = await gatherUpgrade(space.home, space.socket);
    assert.equal(upgrade.daemonParent?.pid, process.pid);
    assert.match(describeUpgrade(upgrade).lines.join('\n'), new RegExp(`starter: pid ${process.pid}, the pi session starter-session, in .*, started the daemon, and it still runs`));
    await client.close();
  } finally {
    await drainDaemon(space.socket);
    await stopDaemonsUnder(space.home);
    space.cleanup();
  }
});

test('the lock tells a package entry point from a checkout one', async () => {
  const space = workspace();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-origin-'));
  try {
    const checkout = path.join(scratch, 'repo');
    fs.mkdirSync(path.join(checkout, 'dist', 'daemon'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'dist', 'daemon', 'main.js'), '');
    fs.writeFileSync(path.join(checkout, 'package.json'), '{}');
    // A worktree has .git as a file.
    fs.writeFileSync(path.join(checkout, '.git'), 'gitdir: elsewhere\n');
    const installed = path.join(scratch, 'lib', 'node_modules', '@elecnix', 'bellwether');
    fs.mkdirSync(path.join(installed, 'dist', 'daemon'), { recursive: true });
    fs.writeFileSync(path.join(installed, 'package.json'), '{}');
    // A symbolic link, like the bin link a package manager writes, resolves to the real file.
    const linked = path.join(scratch, 'linked-main.js');
    fs.writeFileSync(path.join(installed, 'dist', 'daemon', 'main.js'), '');
    fs.symlinkSync(path.join(installed, 'dist', 'daemon', 'main.js'), linked);

    const fake = fakeFactory();
    const fromCheckout = await startDaemon({ socketPath: space.socket, factory: fake.factory, entry: path.join(checkout, 'dist', 'daemon', 'main.js') });
    assert.deepEqual([readLock(space.home)?.entry, readLock(space.home)?.origin], [path.join(fs.realpathSync(checkout), 'dist', 'daemon', 'main.js'), 'checkout']);
    await fromCheckout.close();

    const fromPackage = await startDaemon({ socketPath: space.socket, factory: fake.factory, entry: linked });
    assert.deepEqual([readLock(space.home)?.entry, readLock(space.home)?.origin], [fs.realpathSync(path.join(installed, 'dist', 'daemon', 'main.js')), 'package']);
    await fromPackage.close();
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    space.cleanup();
  }
});

test('a lock an older daemon wrote still reads, with no entry point', () => {
  const space = workspace();
  try {
    fs.mkdirSync(space.home, { recursive: true });
    fs.writeFileSync(path.join(space.home, 'daemon.lock'), `${JSON.stringify({ pid: 4242, startedAt: 1, protocol: 3, socket: space.socket })}\n`);
    assert.deepEqual(readLock(space.home), { pid: 4242, startedAt: 1, protocol: 3, socket: space.socket });
    const line = describeVersions({ installed: { version: BELLWETHER_VERSION, protocol: DAEMON_PROTOCOL, minClientProtocol: 2 }, lock: readLock(space.home), lockAlive: true, sockets: [], daemonSocket: 'daemon.sock' }, true).line;
    assert.match(line, /from an entry point its lock does not name, because the daemon that wrote it predates that field/);
    // The same line says what a session would do about it, from the rule the client follows: this daemon is older, so it hands over.
    assert.match(line, /A session started from this install hands it over/);
  } finally {
    space.cleanup();
  }
});

test('doctor says whether the running daemon is the copy this command runs', () => {
  const own = fs.realpathSync(new URL('../../src/daemon/main.ts', import.meta.url));
  const base = { pid: 1, startedAt: 1, protocol: DAEMON_PROTOCOL, socket: '/s' };
  const installed = { version: BELLWETHER_VERSION, protocol: DAEMON_PROTOCOL, minClientProtocol: 2, build: '111111111111', entry: own };
  const daemon = { pid: 1, version: BELLWETHER_VERSION, build: '111111111111', protocol: DAEMON_PROTOCOL, minClientProtocol: 2, startedAt: '', draining: false };
  const input = { installed, lockAlive: true, sockets: [], daemonSocket: 'daemon.sock' };
  assert.match(describeVersions({ ...input, lock: { ...base, version: BELLWETHER_VERSION, entry: own, origin: 'checkout' } }, true, daemon).line, /^ok {4}versions: .*from this install's entry point, .*main\.ts\. They are the same build\. A session started from this install keeps it\.$/);
  const other = '/home/linuxbrew/.linuxbrew/lib/node_modules/@elecnix/bellwether/dist/daemon/main.js';
  const line = describeVersions({ ...input, lock: { ...base, version: BELLWETHER_VERSION, entry: other, origin: 'package' } }, true, { ...daemon, build: '222222222222' }).line;
  assert.match(line, /^info {2}versions: .*from \/home\/linuxbrew\/.*main\.js \(an installed package\)\. They are not the same build\. A session started from this install keeps it, because only a newer version or protocol hands over; run bellwether drain/);
});

// Issue #881: doctor's session line said nothing about when a session
// connected, so a hello from a restarted process read the same as the one it
// replaced. Doctor reads the time from the daemon's sessions answer, and the
// restart from the record on this machine that holds it.
test('doctor prints when a session connected and when its record says it restarted', async () => {
  const space = workspace();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fakeFactory().factory });
  const restartedAt = new Date(Date.now() - 60_000).toISOString();
  const child: ChildRecord = { id: 'c-restarted-1', name: 'kid', kind: 'pi', harness: 'pi', paneId: 'w1:p5', host: 'local', startedAt: restartedAt, lastStatus: 'idle', statusChangedAt: restartedAt, depth: 1, lastBusyAt: restartedAt, restartedAt };
  saveParent(emptyParent('pi', 'restarted-one', '/tmp', { host: 'machine', restartedAt, children: [child] }));
  const parentClient = await DaemonClient.connect(parent('restarted-one'), { home: space.home, spawn: false });
  const childClient = await DaemonClient.connect({ ...parent('child-session'), childId: child.id }, { home: space.home, spawn: false });

  const upgrade = await gatherUpgrade(space.home, space.socket);
  const sessions = upgrade.sessions && 'sessions' in upgrade.sessions ? upgrade.sessions.sessions : [];
  const parentConnected = sessions.find((entry) => entry.parentId === parentClient.parentId)?.connectedAt;
  const childConnected = sessions.find((entry) => entry.childId === child.id)?.connectedAt;
  assert.ok(parentConnected && childConnected, JSON.stringify(upgrade.sessions));
  const lines = describeUpgrade(upgrade).lines;
  const parentLine = lines.find((line) => line.includes(`session ${parentClient.parentId}:`)) ?? '';
  const childLine = lines.find((line) => line.includes(`session ${childClient.parentId} (child ${child.id}):`)) ?? '';
  assert.match(parentLine, new RegExp(`Connected since ${parentConnected}, restarted at ${restartedAt}\\.$`), parentLine);
  assert.match(childLine, new RegExp(`Connected since ${childConnected}, restarted at ${restartedAt}\\.$`), childLine);

  await parentClient.close();
  await childClient.close();
  await drainDaemon(space.socket);
  await stopDaemonsUnder(space.home);
  space.cleanup();
});

test("a child's hello keeps its command line on its own record, which limits what it spawns", async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const argv = ['pi', '--dangerously-skip-permissions'];
  saveParent(emptyParent('pi', 'child-with-a-line', '/tmp', { host: 'machine' }));
  const client = await DaemonClient.connect({ ...parent('child-with-a-line'), childId: 'kid-line', argv }, { home: space.home, spawn: false });
  assert.deepEqual(readParent(registryId('pi', 'child-with-a-line'))?.argv, argv);
  await client.close();
  await daemon.close();
  space.cleanup();
});

test("a child's hello keeps its channels on the record that holds it, so a restart loses none (issue #910)", async () => {
  const space = workspace();
  const fake = fakeFactory();
  const daemon = await startDaemon({ socketPath: space.socket, factory: fake.factory });
  const holder = saveParent(emptyParent('pi', 'holder-of-channels', '/tmp', { host: 'machine' }));
  const at = new Date().toISOString();
  upsertChild(holder.id, { id: 'kid-channels', name: 'kid', kind: 'claude', harness: 'claude-code', paneId: 'w1:p5', host: 'local', origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1 });
  saveParent(emptyParent('pi', 'child-with-channels', '/tmp', { host: 'machine' }));
  const channels = ['server:bellwether', 'plugin:example@example-market'];
  const client = await DaemonClient.connect({ ...parent('child-with-channels'), childId: 'kid-channels', channels }, { home: space.home, spawn: false });
  assert.deepEqual(readParent(holder.id)?.children[0]?.channels, channels);
  await client.close();
  await daemon.close();
  space.cleanup();
});
