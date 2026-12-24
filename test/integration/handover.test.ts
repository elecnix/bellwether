// Tier 2: an upgrade with no restart. Two installs share one home: an older
// release, copied from these sources with a lower version and protocol, and
// this one. Each runs its daemon as a real process from its own copy. The
// cases show the newer install handing the daemon over while a session of the
// older one stays connected and keeps working, one daemon owning the children
// throughout, a drain that answers its calls in flight, a hand-over that a
// crash on either side does not block, and doctor's verdict at each step.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { DaemonClient, daemonSessions, ensureDaemon, handOverDaemon } from '../../src/daemon/client.ts';
import { isAlive, readLock } from '../../src/daemon/lock.ts';
import { DAEMON_PROTOCOL } from '../../src/daemon/protocol.ts';
import { startDaemon, type ParentService } from '../../src/daemon/server.ts';
import { describeUpgrade, gatherUpgrade } from '../../src/daemon/upgrade-status.ts';
import { emptyParent, listParents, saveParent } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, saveRelayRecord } from '../../src/core/relay-records.ts';
import { PI_EXTENSION_ENV, piExtensionEntry, standDown } from '../../src/core/pi-extension.ts';
import { BELLWETHER_VERSION } from '../../src/core/version.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { daemonsUnder, stopDaemonsUnder } from '../fixtures/daemons.ts';
import { fakeGit } from '../fixtures/fake-git.ts';
import { makeInstall } from '../fixtures/installs.ts';
import { tree } from '../fixtures/tree.ts';

const OLD_VERSION = '0.0.9';
const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');

interface Space {
  root: string;
  home: string;
  socket: string;
  herdr: string;
  /** Close this client before the daemons stop, so it does not reconnect and start another. */
  track<T extends { close(): Promise<void> }>(client: T): T;
}

/**
 * A scratch machine under /tmp, whose home this process's registry also
 * uses, so the case can seed and read the records the daemons keep.
 */
function space(t: { after: (fn: () => Promise<void>) => void }): Space {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-ho-'));
  // The removal runs after every hook this case registers, so a client it closes last cannot reopen a daemon (issue #468).
  tree(t, root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  const clients: { close(): Promise<void> }[] = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await stopDaemonsUnder(root, home);
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
  });
  // No herdr answers here: the tools these cases call read only the registry.
  const track = <T extends { close(): Promise<void> }>(client: T): T => {
    clients.push(client);
    return client;
  };
  return { root, home, socket: path.join(home, 'daemon.sock'), herdr: path.join(root, 'no-herdr.sock'), track };
}

function parent(session: string, herdr: string) {
  return { harness: 'pi' as const, session, cwd: '/tmp', host: 'machine', depth: 0, herdrSocket: herdr };
}

function child(id: string, name: string): ChildRecord {
  const at = new Date().toISOString();
  return { id, name, kind: 'pi', harness: 'pi', paneId: 'w1:p9', host: 'local', startedAt: at, lastStatus: 'working', statusChangedAt: at, lastBusyAt: at, depth: 1 } as ChildRecord;
}

async function until<T>(probe: () => Promise<T | undefined> | T | undefined, what: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
}

test('a newer install hands the daemon over while an older session stays connected, and one daemon owns the children throughout', async (t) => {
  const machine = space(t);
  const old = makeInstall(machine.root, 'old-install', OLD_VERSION, DAEMON_PROTOCOL - 1);
  saveParent(emptyParent('pi', 'old-session', '/tmp', { host: 'machine', depth: 0, children: [child('c0ffee0000000001', 'long-job')] }));

  // A session of the older release starts that release's daemon.
  const oldModule = await old.client();
  const oldSession = machine.track(await oldModule.DaemonClient.connect(parent('old-session', machine.herdr), { home: machine.home, socketPath: machine.socket }));
  const before = readLock(machine.home);
  assert.deepEqual([before?.version, before?.protocol, before?.entry], [OLD_VERSION, DAEMON_PROTOCOL - 1, fs.realpathSync(old.entry)]);
  assert.match(await oldSession.tool('agent_list', {}), /long-job/);
  const oldDaemonPid = before?.pid ?? 0;

  // Doctor on the newer install sees an older daemon, and says the next session hands it over.
  const midway = describeUpgrade(await gatherUpgrade(machine.home, machine.socket));
  assert.equal(midway.state, 'in-progress');
  assert.match(midway.lines.join('\n'), new RegExp(`the running daemon, pid \\d+, is ${OLD_VERSION.replaceAll('.', '\\.')} on protocol ${DAEMON_PROTOCOL - 1}, .*A session started from this install hands it over`));

  // A session of this release starts: it hands the daemon over, with no restart of the older session.
  const newSession = machine.track(await DaemonClient.connect(parent('new-session', machine.herdr), { home: machine.home, socketPath: machine.socket }));
  const after = readLock(machine.home);
  assert.deepEqual([after?.version, after?.protocol], [BELLWETHER_VERSION, DAEMON_PROTOCOL]);
  assert.notEqual(after?.pid, oldDaemonPid);
  await until(() => (isAlive(oldDaemonPid) ? undefined : true), 'the old daemon to exit');

  // The older session reconnects to the new daemon on its own, and its tools keep working.
  const listing = await until(async () => {
    const text = await oldSession.tool('agent_list', {}).catch(() => undefined);
    return text && oldSession.pid === after?.pid ? text : undefined;
  }, 'the older session to reach the new daemon');
  assert.match(listing, /long-job/);

  // One daemon runs, and the child sits in exactly one parent record, which that daemon owns. An
  // older client that raced to start its own daemon sees the lock held and its process exits.
  await until(() => (daemonsUnder(machine.root).length === 1 ? true : undefined), 'a single daemon process');
  assert.deepEqual(daemonsUnder(machine.root).map((daemon) => daemon.pid), [after?.pid]);
  const holders = listParents().filter((record) => record.children.some((entry) => entry.id === 'c0ffee0000000001'));
  assert.deepEqual(holders.map((record) => record.session), ['old-session']);

  // The daemon lists both sessions with the code each runs.
  const listed = await daemonSessions(machine.socket);
  const byClient = Object.fromEntries(listed.sessions.map((session) => [session.session, session]));
  assert.deepEqual([byClient['old-session']?.client, byClient['old-session']?.protocol, byClient['old-session']?.liveChildren], [OLD_VERSION, DAEMON_PROTOCOL - 1, 1]);
  assert.deepEqual([byClient['new-session']?.client, byClient['new-session']?.protocol], [BELLWETHER_VERSION, DAEMON_PROTOCOL]);

  // Doctor: the older session is served by the daemon, so the upgrade is finished, and one count line says what those sessions would lose by ending (issue #449).
  const coexisting = describeUpgrade(await gatherUpgrade(machine.home, machine.socket));
  assert.equal(coexisting.state, 'finished', coexisting.lines.join('\n'));
  assert.deepEqual(coexisting.leftovers, []);
  assert.equal(coexisting.olderSessions.length, 1);
  assert.match(coexisting.lines.join('\n'), /sessions: 1 session runs an adapter older than the daemon, which still serves them/);
  assert.match(coexisting.lines.join('\n'), /Ending them leaves 1 live child without their parent until their sessions resume/);

  // The older session ends on its own: the machine has converged, with nothing stale behind.
  await oldSession.close();
  await until(async () => ((await daemonSessions(machine.socket)).sessions.length === 1 ? true : undefined), 'the older session to leave');
  const converged = describeUpgrade(await gatherUpgrade(machine.home, machine.socket));
  assert.equal(converged.state, 'finished', converged.lines.join('\n'));
  assert.deepEqual(converged.leftovers, []);
  assert.deepEqual(fs.readdirSync(machine.home).filter((name) => name.endsWith('.sock') || name === 'daemon.starting'), ['daemon.sock']);
});

test('an older session meeting a newer daemon uses it, and never replaces it', async (t) => {
  const machine = space(t);
  const old = makeInstall(machine.root, 'old-install', OLD_VERSION, DAEMON_PROTOCOL - 1);
  const newSession = machine.track(await DaemonClient.connect(parent('new-session', machine.herdr), { home: machine.home, socketPath: machine.socket }));
  const daemonPid = readLock(machine.home)?.pid;

  const oldModule = await old.client();
  const oldSession = machine.track(await oldModule.DaemonClient.connect(parent('old-session', machine.herdr), { home: machine.home, socketPath: machine.socket }));
  assert.equal(oldSession.pid, daemonPid);
  assert.match(await oldSession.tool('agent_list', {}), /No children yet/);
  assert.equal(readLock(machine.home)?.pid, daemonPid);
  assert.deepEqual(daemonsUnder(machine.root).map((daemon) => daemon.pid), [daemonPid]);
});

test('a draining daemon answers its calls in flight, takes no new connection, and then exits', async (t) => {
  const machine = space(t);
  let finish: (text: string) => void = () => {};
  const slow = new Promise<string>((resolve) => (finish = resolve));
  const service: ParentService = {
    tool: async (name) => (name === 'slow' ? slow : 'quick'),
    markRead: () => {},
    onEvents: () => {},
    pending: () => [],
    watchPane: () => () => {},
    stop: () => {},
  };
  const daemon = await startDaemon({ socketPath: machine.socket, home: machine.home, factory: () => service });
  t.after(() => daemon.close());
  const session = machine.track(await DaemonClient.connect(parent('session', machine.herdr), { home: machine.home, socketPath: machine.socket, spawn: false }));
  const inFlight = session.tool('slow', {});
  await delay(50);

  // A hand-over starts: the drain stops new connections at once, so the next daemon is not kept waiting on the socket.
  const net = await import('node:net');
  await new Promise<void>((resolve) => {
    const drain = net.createConnection(machine.socket);
    drain.resume();
    drain.once('connect', () => drain.end('{"type":"drain"}\n'));
    drain.once('close', () => resolve());
  });
  await until(() => (daemon.draining ? true : undefined), 'the drain to start');
  await assert.rejects(new Promise((resolve, reject) => net.createConnection(machine.socket).once('connect', resolve).once('error', reject)));
  assert.equal(daemon.closed, false, 'the daemon waits for the call in flight');

  finish('the spawn finished');
  assert.equal(await inFlight, 'the spawn finished');
  await daemon.whenClosed();
  assert.equal(readLock(machine.home), undefined, 'the lock is released for the next daemon');
});

test("a draining daemon finishes a retirement a parent's daemon on another machine asked for, answers it, and then exits", async (t) => {
  const machine = space(t);
  const git = fakeGit();
  git.add('/far/repo/feat-x', { repo: '/far/repo/main', branch: 'feat-x' });
  git.merged.add('/far/repo/main:feat-x');
  let inspecting = false;
  let release: () => void = () => {};
  const blocked = new Promise<void>((resolve) => (release = resolve));
  git.override.inspect = async (dir) => {
    inspecting = true;
    await blocked;
    delete git.override.inspect;
    return git.inspect(dir);
  };
  const daemon = await startDaemon({ socketPath: machine.socket, home: machine.home, retireOps: git });
  t.after(() => daemon.close());
  t.after(() => release());

  const net = await import('node:net');
  let answered = '';
  const relay = net.createConnection(machine.socket);
  relay.on('data', (chunk) => (answered += chunk.toString('utf8')));
  relay.on('error', () => {});
  t.after(() => void relay.destroy());
  relay.write(`${JSON.stringify({ type: 'relay-retire', id: 'far-1', parentId: 'p1', childId: 'c1', dir: '/far/repo/feat-x', requestId: 'rq-1' })}\n`);
  await until(() => (inspecting ? true : undefined), 'the retirement to start');

  await new Promise<void>((resolve) => {
    const drain = net.createConnection(machine.socket);
    drain.resume();
    drain.once('connect', () => drain.end('{"type":"drain"}\n'));
    drain.once('close', () => resolve());
  });
  await until(() => (daemon.draining ? true : undefined), 'the drain to start');
  // The drain reads its count every 20 ms, so several reads pass here.
  await delay(200);
  assert.equal(daemon.closed, false, 'the daemon waits for the retirement in flight');
  assert.deepEqual(git.calls, [], 'the retirement is still at its first check');

  release();
  await daemon.whenClosed();
  await until(() => (answered.includes('\n') ? true : undefined), 'the answer to the retirement');
  const reply = JSON.parse(answered.trim()) as { type: string; id: string; text: string };
  assert.deepEqual([reply.type, reply.id, (JSON.parse(reply.text) as { outcome: string }).outcome], ['result', 'far-1', 'removed']);
  assert.equal(readLock(machine.home), undefined, 'the lock is released for the next daemon');
});

/** One raw connection to the daemon, as a relay bridge opens it, with the lines it answered. */
async function rawPeer(t: { after: (fn: () => void) => void }, socketPath: string): Promise<{ send(request: Record<string, unknown>): void; answers(): Record<string, unknown>[] }> {
  const net = await import('node:net');
  let heard = '';
  const peer = net.createConnection(socketPath);
  peer.on('data', (chunk) => (heard += chunk.toString('utf8')));
  peer.on('error', () => {});
  t.after(() => void peer.destroy());
  return {
    send: (request) => void peer.write(`${JSON.stringify(request)}\n`),
    answers: () => heard.split('\n').slice(0, -1).map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

test('a relay message that waits for a session to connect does not hold a drain, because no session can reach a draining daemon', async (t) => {
  const machine = space(t);
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: 'c1', name: 'worker', kind: 'claude', parentId: 'p1', cwd: '/work', registeredAt: new Date().toISOString() });
  const daemon = await startDaemon({ socketPath: machine.socket, home: machine.home, sessionWaitMs: 15_000 });
  t.after(() => daemon.close());
  const peer = await rawPeer(t, machine.socket);
  peer.send({ type: 'relay-message', id: 'm1', parentId: 'p1', childId: 'c1', awaitSession: true, hold: true, message: { id: 'm1', from: 'parent', text: 'the brief', at: new Date().toISOString() } });
  // The same connection answers a ping after it took the message, so the wait has begun.
  peer.send({ type: 'relay-ping', id: 'ping' });
  await until(() => (peer.answers().some((answer) => answer['id'] === 'ping') ? true : undefined), 'the ping behind the message');
  const drainedAt = Date.now();
  peer.send({ type: 'drain' });
  await daemon.whenClosed();
  assert.ok(Date.now() - drainedAt < 10_000, `the drain closed after ${Date.now() - drainedAt} ms, so it waited for the session`);
});

test("a draining daemon waits for a connected session to answer a relay message, and hands the answer back", async (t) => {
  const machine = space(t);
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: 'c1', name: 'worker', kind: 'pi', parentId: 'p1', cwd: '/work', registeredAt: new Date().toISOString() });
  const daemon = await startDaemon({ socketPath: machine.socket, home: machine.home, messageAckMs: 30_000 });
  t.after(() => daemon.close());
  const session = await rawPeer(t, machine.socket);
  session.send({ type: 'hello', protocol: DAEMON_PROTOCOL, client: 'test', parent: { ...parent('child-session', machine.herdr), childId: 'c1', depth: 1, accepts: ['message'] } });
  await until(() => session.answers().find((answer) => answer['type'] === 'hello'), 'the child session to connect');
  const peer = await rawPeer(t, machine.socket);
  peer.send({ type: 'relay-message', id: 'm1', parentId: 'p1', childId: 'c1', message: { id: 'm1', from: 'parent', text: 'carry on', at: new Date().toISOString() } });
  await until(() => session.answers().find((answer) => answer['type'] === 'message'), 'the message to reach the session');

  // A drain ends the connection it came on, so it takes one of its own.
  (await rawPeer(t, machine.socket)).send({ type: 'drain' });
  await until(() => (daemon.draining ? true : undefined), 'the drain to start');
  await delay(200);
  assert.equal(daemon.closed, false, 'the daemon waits for the session to answer the message');

  session.send({ type: 'message-ack', id: 'm1', outcome: 'queued' });
  await daemon.whenClosed();
  const answer = await until(() => peer.answers().find((entry) => entry['id'] === 'm1'), 'the answer to the message');
  assert.equal((JSON.parse(answer['text'] as string) as { delivered: boolean }).delivered, true);
});

test('a draining daemon finishes a retirement that a forwarded request started and nobody waits for', async (t) => {
  const machine = space(t);
  let release: () => void = () => {};
  const retired = new Promise<void>((resolve) => (release = resolve));
  let started = '';
  const service: ParentService = {
    tool: async () => 'quick',
    markRead: () => {},
    onEvents: () => {},
    pending: () => [],
    watchPane: () => () => {},
    retire: (childId) => {
      started = childId;
      return retired;
    },
    stop: () => {},
  };
  const gone = { ...child('c0ffee0000000002', 'far-job'), host: 'child-box', cwd: '/far/wt', ownsWorktree: true, exitedAt: new Date().toISOString() } as ChildRecord;
  const record = emptyParent('pi', 'session', '/tmp', { host: 'machine', depth: 0, children: [gone] });
  saveParent(record);
  const daemon = await startDaemon({ socketPath: machine.socket, home: machine.home, factory: () => service, retireOps: fakeGit() });
  t.after(() => daemon.close());
  t.after(() => release());
  machine.track(await DaemonClient.connect(parent('session', machine.herdr), { home: machine.home, socketPath: machine.socket, spawn: false }));
  const peer = await rawPeer(t, machine.socket);
  peer.send({ type: 'relay-forward', id: 'f1', origin: 'child-box', report: { receipt: 'r1', childId: gone.id, parentId: record.id, status: 'progress', text: '', at: new Date().toISOString(), retire: { reason: 'merged' } } });
  await until(() => peer.answers().find((answer) => answer['id'] === 'f1'), 'the answer to the forward');
  assert.equal(started, gone.id, JSON.stringify(peer.answers()));

  peer.send({ type: 'drain' });
  await until(() => (daemon.draining ? true : undefined), 'the drain to start');
  await delay(200);
  assert.equal(daemon.closed, false, 'the daemon waits for the retirement the forward started');
  release();
  await daemon.whenClosed();
});

test('a hand-over goes ahead after a crash on either side', async (t) => {
  const machine = space(t);
  // A client died holding the marker, and a daemon died holding the lock and its socket file.
  const dead = 2 ** 22 + 12_345;
  assert.equal(isAlive(dead), false);
  fs.writeFileSync(path.join(machine.home, 'daemon.starting'), `${JSON.stringify({ pid: dead, at: Date.now() })}\n`);
  fs.writeFileSync(path.join(machine.home, 'daemon.lock'), `${JSON.stringify({ pid: dead, startedAt: 0, protocol: DAEMON_PROTOCOL - 1, socket: machine.socket })}\n`);
  fs.writeFileSync(machine.socket, '');
  const leftover = describeUpgrade(await gatherUpgrade(machine.home, machine.socket));
  assert.equal(leftover.leftovers.length, 3, leftover.lines.join('\n'));

  const session = machine.track(await DaemonClient.connect(parent('session', machine.herdr), { home: machine.home, socketPath: machine.socket }));
  assert.equal(readLock(machine.home)?.version, BELLWETHER_VERSION);

  // A second hand-over, asked for by hand, finds nothing to do but wait for its own daemon to restart.
  await handOverDaemon(machine.home, machine.socket);
  const replaced = readLock(machine.home);
  assert.equal(replaced?.version, BELLWETHER_VERSION);
  await until(async () => (session.pid === replaced?.pid && (await session.tool('agent_list', {}).catch(() => undefined)) ? true : undefined), 'the session to reach the replacement');
  const healed = describeUpgrade(await gatherUpgrade(machine.home, machine.socket));
  assert.deepEqual(healed.leftovers, []);
  assert.equal(healed.state, 'finished', healed.lines.join('\n'));
});

test('a child an older daemon starts runs that daemon\'s adapter and keeps it, until relay-bridge from the newer install hands it over', async (t) => {
  const machine = space(t);
  const old = makeInstall(machine.root, 'old-install', OLD_VERSION, DAEMON_PROTOCOL - 1);
  const oldModule = await old.client();
  machine.track(await oldModule.DaemonClient.connect(parent('old-parent', machine.herdr), { home: machine.home, socketPath: machine.socket }));
  const oldDaemonPid = readLock(machine.home)?.pid;
  assert.equal(readLock(machine.home)?.version, OLD_VERSION);

  // That daemon starts a pi child with -e naming the extension of the install the daemon runs from,
  // whatever newer copy pi's settings hold. The newer copy sees the variable and the -e, and stands down.
  const oldPi = (await import(pathToFileURL(path.join(old.root, 'src', 'core', 'pi-extension.ts')).href)) as typeof import('../../src/core/pi-extension.ts');
  const childExtension = oldPi.piExtensionEntry();
  // The copy sits under a temporary directory, which macOS names two ways: /var for /private/var,
  // and /tmp for /private/tmp. The entry resolves its own path, so compare the roots resolved too.
  assert.ok(childExtension.startsWith(fs.realpathSync(old.root)), childExtension);
  assert.equal(standDown(piExtensionEntry(), { [PI_EXTENSION_ENV]: childExtension }, ['pi', '-e', childExtension]), true);

  // So the child's client is the older install's, and it keeps the daemon: no child of that daemon hands it over.
  const childSession = machine.track(await oldModule.DaemonClient.connect(parent('child-session', machine.herdr), { home: machine.home, socketPath: machine.socket }));
  assert.equal(childSession.pid, oldDaemonPid);
  assert.equal(readLock(machine.home)?.pid, oldDaemonPid);

  // Doctor on the newer install says what the upgrade waits for, and what hands it over now.
  const waiting = describeUpgrade(await gatherUpgrade(machine.home, machine.socket));
  assert.equal(waiting.state, 'in-progress');
  assert.match(waiting.lines.join('\n'), /upgrade: in progress, because the daemon runs an older release\. A child that daemon starts runs the daemon's own adapter and never hands it over\. Run bellwether relay-bridge < \/dev\/null from this install to hand it over now; it ends no session\./);

  // What `bellwether relay-bridge` runs first, from the newer install: the hand-over, with the child still connected.
  await ensureDaemon(machine.home, machine.socket);
  const after = readLock(machine.home);
  assert.equal(after?.version, BELLWETHER_VERSION);
  assert.notEqual(after?.pid, oldDaemonPid);
  await until(async () => (childSession.pid === after?.pid && (await childSession.tool('agent_list', {}).catch(() => undefined)) ? true : undefined), 'the child to reach the new daemon');
});

test('relay-bridge that hands over to a daemon without SSH_AUTH_SOCK says which relay will fail, and the new lock records no agent (issue #245)', async (t) => {
  const machine = space(t);
  const old = makeInstall(machine.root, 'old-install', OLD_VERSION, DAEMON_PROTOCOL - 1);
  const oldModule = await old.client();
  // The outgoing daemon starts from a shell that has an agent.
  const agent = path.join(machine.root, 'agent.sock');
  fs.writeFileSync(agent, '');
  const savedAgent = process.env['SSH_AUTH_SOCK'];
  process.env['SSH_AUTH_SOCK'] = agent;
  try {
    machine.track(await oldModule.DaemonClient.connect(parent('old-parent', machine.herdr), { home: machine.home, socketPath: machine.socket }));
  } finally {
    if (savedAgent === undefined) delete process.env['SSH_AUTH_SOCK'];
    else process.env['SSH_AUTH_SOCK'] = savedAgent;
  }
  assert.equal(readLock(machine.home)?.sshAgent, true);
  // That daemon dials two machines: mac takes its key from the agent, box names a key file of its own.
  const relayDir = path.join(machine.home, 'relay');
  fs.mkdirSync(relayDir, { recursive: true });
  fs.writeFileSync(path.join(relayDir, 'hosts.json'), JSON.stringify({ mac: { target: 'mac' }, box: { target: 'box' } }));
  const key = path.join(machine.root, 'box_key');
  fs.writeFileSync(key, '');
  const bin = path.join(machine.root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\n[ "$1" = -G ] || exit 255\necho "host $2"\nif [ "$2" = box ]; then echo "identityfile ${key}"; else echo "identityfile ~/.ssh/id_absent_for_this_case"; fi\n`, { mode: 0o755 });

  // The operator runs the new install's relay-bridge over an SSH session that has no agent.
  const env: NodeJS.ProcessEnv = { ...process.env, BELLWETHER_HOME: machine.home, BELLWETHER_DAEMON_SOCKET: machine.socket, PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}` };
  delete env['SSH_AUTH_SOCK'];
  const bridge = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'relay-bridge'], { env, input: '', encoding: 'utf8', timeout: 60_000 });
  assert.equal(bridge.status, 0, bridge.stderr);
  const after = readLock(machine.home);
  assert.equal(after?.version, BELLWETHER_VERSION);
  assert.equal(after?.sshAgent, false);
  assert.match(bridge.stderr, /starts without SSH_AUTH_SOCK, though the daemon it replaces had one/);
  assert.match(bridge.stderr, /relay to mac will fail with Permission denied/);
  assert.match(bridge.stderr, /Add an IdentityAgent or IdentityFile line under Host mac in ~\/\.ssh\/config/);
  assert.doesNotMatch(bridge.stderr, /relay to box/);
});

test('a daemon that closes a connection before answering its hello fails the connect instead of throwing into the process (issue #283)', async (t) => {
  const machine = space(t);
  const net = await import('node:net');
  // A draining daemon stops taking connections, then destroys the sockets it still holds once
  // its calls in flight answer. A session that reconnects in that window is accepted and reset
  // before its hello is answered. The client must hear that as a failed connect, not as an
  // error event that no listener holds, which would end the session's process.
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(machine.socket, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await assert.rejects(
    DaemonClient.connect(parent('session', machine.herdr), { home: machine.home, socketPath: machine.socket, spawn: false }),
    (error: Error) => /ECONNRESET|EPIPE|closed the connection|socket hang up/.test(error.message),
  );
});

test('a drain starts the newest install\'s daemon itself, so a session from before 0.1.21 that reconnects first cannot bring an old build back (issue #555)', async (t) => {
  const machine = space(t);
  // A release whose client never reads the record a drain leaves, as every release before 0.1.21 was.
  const old = makeInstall(machine.root, 'old-install', OLD_VERSION, DAEMON_PROTOCOL - 1, { readsDrainRecord: false });
  const oldModule = await old.client();
  // The newer install's daemon runs, and the session that started it ends before the drain, so the older one is the first to reconnect.
  const newer = await DaemonClient.connect(parent('newer-session', machine.herdr), { home: machine.home, socketPath: machine.socket });
  assert.equal(readLock(machine.home)?.version, BELLWETHER_VERSION);
  await newer.close();
  const oldSession = machine.track(await oldModule.DaemonClient.connect(parent('old-session', machine.herdr), { home: machine.home, socketPath: machine.socket }));
  assert.equal(oldSession.pid, readLock(machine.home)?.pid);

  // The operator runs `bellwether drain` from the newer install. The older session reconnects while the socket is still empty.
  const env = { ...process.env, BELLWETHER_HOME: machine.home, BELLWETHER_DAEMON_SOCKET: machine.socket };
  const drained = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'drain'], { env, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr }));
  });
  assert.equal(drained.code, 0, drained.stderr);
  assert.match(drained.stdout, /drained the daemon/);

  // What runs next is the newer install's daemon, and the older session reaches it instead of starting its own.
  const after = await until(() => readLock(machine.home), 'the daemon that starts after the drain to write its lock');
  assert.equal(after?.version, BELLWETHER_VERSION, `the drain started ${after?.version} from ${after?.entry}`);
  assert.ok(!fs.realpathSync(after?.entry ?? '').startsWith(fs.realpathSync(old.root)), `the drain started ${after?.entry}`);
  assert.match(drained.stdout, new RegExp(`started Bellwether ${BELLWETHER_VERSION.replaceAll('.', '\\.')}`));
  await until(() => (oldSession.pid === after?.pid ? true : undefined), 'the older session to reach the daemon the drain started');
  assert.deepEqual(daemonsUnder(machine.root).map((daemon) => daemon.pid), [after?.pid]);
});
