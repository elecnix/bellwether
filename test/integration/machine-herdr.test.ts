// Tier 2: the herdr session a machine's daemon watches, against real daemon
// processes and two fake herdr sessions under one config root (issue #504).
// Before this, each daemon took the session its starter's environment named,
// so two starters gave two daemons that watched two different servers.
// The fake harness registers itself on import, ahead of the daemon modules that list the kinds they serve.
import { FAKE_KIND } from '../fixtures/fake-harness.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import { DaemonClient, daemonResume, drainAndStart } from '../../src/daemon/client.ts';
import { resolveSocketPath } from '../../src/core/herdr-client.ts';
import { machineHerdrReport, setMachineHerdr } from '../../src/core/machine-config.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { childRecord } from '../fixtures/two-machines.ts';
import { DAEMON_ENTRY, readLock } from '../../src/daemon/lock.ts';
import { canConnect, startDaemon as startInProcess } from '../../src/daemon/server.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';
import { openStore } from '../../src/core/store/index.ts';
import { addJob } from '../../src/core/schedules.ts';
import { tree } from '../fixtures/tree.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');

interface Machine {
  root: string;
  home: string;
  socket: string;
  file: string;
  /** The environment every process of this machine starts with, before any herdr variable. */
  env: NodeJS.ProcessEnv;
  herdr: Record<'default' | 'hosttest', FakeHerdr>;
}

/** A pane as herdr lists it. */
function pane(id: string): Record<string, unknown> {
  return { pane_id: id, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: `term-${id}`, agent_status: 'idle' };
}

/** A scratch machine whose herdr runs two sessions: an empty default, and hosttest with every pane. */
async function machine(t: { after: (fn: () => Promise<void>) => void }): Promise<Machine> {
  // Under the temporary directory the preload owns; a Unix socket path there stays within its length limit.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-mh-'));
  tree(t, root);
  const home = path.join(root, '.bellwether');
  const config = path.join(root, 'config');
  fs.mkdirSync(home, { recursive: true });
  const hosttest = await startFakeHerdr({ socketPath: path.join(config, 'herdr', 'sessions', 'hosttest', 'herdr.sock'), respond: (request) => (request.method === 'pane.list' ? { result: { type: 'pane_list', panes: [pane('w1:p1'), pane('w1:p2')] } } : undefined) });
  const empty = await startFakeHerdr({ socketPath: path.join(config, 'herdr', 'herdr.sock') });
  const env: NodeJS.ProcessEnv = { ...process.env, BELLWETHER_HOME: home, BELLWETHER_DAEMON_SOCKET: path.join(home, 'daemon.sock'), BELLWETHER_CONFIG: path.join(config, 'bellwether', 'config.json'), XDG_CONFIG_HOME: config };
  delete env['HERDR_SOCKET_PATH'];
  delete env['HERDR_SESSION'];
  t.after(async () => {
    await stopDaemonsUnder(root, home);
    await hosttest.stop();
    await empty.stop();
  });
  return { root, home, socket: path.join(home, 'daemon.sock'), file: path.join(config, 'bellwether', 'machine.json'), env, herdr: { default: empty, hosttest } };
}

/** Start a daemon process the way a client or a unit does, with the environment it gives. */
async function startDaemon(space: Machine, extra: NodeJS.ProcessEnv = {}): Promise<void> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON_ENTRY, '--socket', space.socket], { detached: true, stdio: 'ignore', cwd: space.home, env: { ...space.env, ...extra } });
  child.unref();
  const deadline = Date.now() + 20_000;
  while (!(await canConnect(space.socket))) {
    if (Date.now() > deadline) throw new Error(`no daemon listened on ${space.socket}`);
    await delay(50);
  }
}

async function stopDaemon(space: Machine): Promise<void> {
  await stopDaemonsUnder(space.root, space.home);
}

function machineFile(space: Machine): { herdr?: { session?: string; socket?: string; seeded?: { from: string } } } {
  return JSON.parse(fs.readFileSync(space.file, 'utf8')) as { herdr?: { session?: string; seeded?: { from: string } } };
}

/** Run the bellwether command in a process of its own, on this machine. */
function run(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

/** Point this process's own reads at the machine, for a call made from the test itself. */
function asMachine(t: { after: (fn: () => void) => void }, space: Machine): void {
  const names = ['BELLWETHER_HOME', 'BELLWETHER_DAEMON_SOCKET', 'BELLWETHER_CONFIG', 'XDG_CONFIG_HOME', 'HERDR_SOCKET_PATH', 'HERDR_SESSION'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });
  for (const name of names) {
    if (space.env[name] === undefined) delete process.env[name];
    else process.env[name] = space.env[name];
  }
}

test('two starters with different HERDR_SOCKET_PATH values give daemons that watch the same session', async (t) => {
  const space = await machine(t);
  // A session in hosttest starts the first daemon, and seeds the file.
  await startDaemon(space, { HERDR_SOCKET_PATH: space.herdr.hosttest.socketPath });
  assert.equal(readLock(space.home)?.herdr, space.herdr.hosttest.socketPath);
  assert.equal(machineFile(space).herdr?.session, 'hosttest');
  assert.equal(machineFile(space).herdr?.seeded?.from, 'starter');
  await stopDaemon(space);
  // A unit or a shell whose environment names the empty default starts the next one.
  await startDaemon(space, { HERDR_SOCKET_PATH: space.herdr.default.socketPath });
  assert.equal(readLock(space.home)?.herdr, space.herdr.hosttest.socketPath, 'the second daemon watches what the file names, not what its starter named');
  assert.equal(machineFile(space).herdr?.seeded?.from, 'starter', 'the second start left the file as it was');
});

test('a hand-over seeds the file with the session the running daemon watched', async (t) => {
  const space = await machine(t);
  await startDaemon(space, { HERDR_SESSION: 'hosttest' });
  // A machine whose file is gone: the daemon still watches hosttest, and nothing on disk says so.
  fs.rmSync(space.file);
  // The drain runs from a shell with no herdr variable, where both sessions answer and neither would seed.
  asMachine(t, space);
  await drainAndStart(space.home, space.socket);
  assert.equal(machineFile(space).herdr?.session, 'hosttest');
  assert.equal(machineFile(space).herdr?.seeded?.from, 'running-daemon');
  assert.equal(readLock(space.home)?.herdr, space.herdr.hosttest.socketPath);
});

test('a fresh machine with two sessions and nothing to seed from refuses herdr calls by name, then watches once the command names one, without a restart', async (t) => {
  const space = await machine(t);
  await startDaemon(space);
  const pid = readLock(space.home)?.pid;
  assert.equal(readLock(space.home)?.herdr, '', 'the daemon started, with no herdr');
  assert.equal(fs.existsSync(space.file), false, 'nothing was guessed into the file');
  asMachine(t, space);
  await assert.rejects(daemonResume({ target: 'some-session' }), (error: Error) => {
    assert.match(error.message, /watches no herdr session/);
    assert.match(error.message, /bellwether machine herdr --session NAME/);
    assert.match(error.message, /default \(0 panes\)/);
    assert.match(error.message, /hosttest \(2 panes\)/);
    return true;
  });
  const doctorBefore = await run(['doctor'], space.env);
  assert.match(doctorBefore.stdout, /fail {2}herdr session: this machine's daemon watches no herdr session/);
  const named = await run(['machine', 'herdr', '--session', 'hosttest'], space.env);
  assert.equal(named.status, 0, named.stderr);
  // The same daemon takes the session at its next call: the refusal is gone, and the resume reaches the registry.
  await assert.rejects(daemonResume({ target: 'some-session' }), /No Bellwether record names "some-session"/);
  assert.equal(readLock(space.home)?.pid, pid, 'the daemon did not restart');
  const doctorAfter = await run(['doctor'], space.env);
  assert.match(doctorAfter.stdout, /ok {4}herdr session: hosttest, from .*machine\.json \(named by a person\)/);
});

test('a scheduled spawn whose owner has no child, no hello and no machine file entry is refused by name, and never opens in herdr\'s default session', async (t) => {
  const space = await machine(t);
  asMachine(t, space);
  // The owner never said hello from a pane here, and has no child here.
  const owner = saveParent(emptyParent('claude-code', `owner-${path.basename(space.root)}`, space.root, { paneId: 'w1:p0', workspaceId: 'w1' }));
  const store = openStore(space.home);
  const created = Date.now() - 2 * 3_600_000;
  const job = addJob(store, { name: 'nightly', owner: owner.id, schedule: { every: '1h' }, until: new Date(Date.now() + 86_400_000).toISOString(), spawn: { kind: 'codex', cwd: space.root }, brief: 'Tick.', retireWhen: 'nothing is left', tickText: 'Tick.' }, created);
  store.updateJob(job.id, (record) => ({ ...record, nextDueAt: new Date(created + 3_600_000).toISOString() }));
  // Two sessions answer and nothing names one, so the file stays without a herdr key.
  await startDaemon(space);
  await waitFor(() => (openStore(space.home).job(job.id)?.history.length ?? 0) >= 1, 20_000);
  const tick = openStore(space.home).job(job.id)?.history[0];
  assert.notEqual(tick?.action, 'spawned', JSON.stringify(tick));
  assert.match(tick?.evidence ?? '', /watches no herdr session/, JSON.stringify(tick));
  assert.match(tick?.evidence ?? '', /bellwether machine herdr --session NAME/, JSON.stringify(tick));
  for (const [name, fake] of Object.entries(space.herdr)) assert.ok(!fake.requests.some((request) => request.method === 'tab.create'), `a tab opened in herdr session ${name}`);
});

test('doctor names the seeded session and where it came from, and says when it holds no pane while another session does', async (t) => {
  const space = await machine(t);
  await startDaemon(space, { HERDR_SESSION: 'default' });
  const report = await run(['doctor'], space.env);
  assert.match(report.stdout, /ok {4}herdr session: default, from .*machine\.json \(seeded on .*, because the environment of the process that started the daemon named it, and it answered\)/);
  assert.match(report.stdout, /warn {2}herdr session default holds no pane, while hosttest \(2 panes\) on this machine does/);
});

// bw-design's rule for point 4 of #751: a session's children live in that
// session's herdr, and the machine file is for work no local session's pane
// carries. Neither falls back to the other.
test('a session in herdr A whose machine file records B spawns its child in A, while the daemon\'s own reads go to B', async (t) => {
  const { root, home } = isolate(t, 'bellwether-machine-scope-');
  const worldA = fakeWorld('w1');
  const fakeA = await startFakeHerdr({ respond: (request) => worldA.respond(request) });
  worldA.emit = (frame) => fakeA.send(frame);
  const worldB = fakeWorld('w1');
  const fakeB = await startFakeHerdr({ respond: (request) => worldB.respond(request) });
  worldB.emit = (frame) => fakeB.send(frame);
  setMachineHerdr({ socket: fakeB.socketPath });
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startInProcess({ socketPath, home, pruneEveryMs: false, sessionWaitMs: 300, machineHerdr: true });
  const session = `parent-${path.basename(root)}`;
  saveParent(emptyParent('claude-code', session, root, { paneId: 'w1:p0', workspaceId: 'w1' }));
  const parent = await DaemonClient.connect({ harness: 'claude-code', session, cwd: root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: fakeA.socketPath }, { socketPath, home, spawn: false });
  t.after(async () => {
    await parent.close();
    await daemon.close();
    await fakeA.stop();
    await fakeB.stop();
  });
  await parent.tool('agent_spawn', { kind: FAKE_KIND, name: 'beside', prompt: 'Stay beside your parent.' });
  assert.ok(fakeA.requests.some((request) => request.method === 'tab.create'), 'the child\'s tab opened in the herdr its parent runs in');
  assert.ok(!fakeB.requests.some((request) => request.method === 'tab.create'), 'nothing opened in the session the machine file records');
  assert.equal(resolveSocketPath(), fakeB.socketPath, 'a read that names no socket goes to the machine file');
  // Doctor names both, as information: the session's own herdr and the machine's.
  const report = await machineHerdrReport({ daemonLive: true, daemonHerdr: fakeB.socketPath, sessions: [{ session, harness: 'claude-code', herdrSocket: fakeA.socketPath }], fallback: () => fakeB.socketPath });
  assert.ok(report.lines.some((line) => line.startsWith(`info  herdr session: session ${session} (claude-code) runs in herdr `) && line.includes(fakeA.socketPath) && line.includes(fakeB.socketPath)), report.lines.join('\n'));
  assert.equal(report.failures, 0);
});

async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('the condition never became true');
    await delay(20);
  }
}

// A scheduled spawn whose owner is away still puts the child beside its owner: in the herdr the owner's record
// holds from its last hello, never in the session the machine file records (bw-design, on #751).
async function scheduledRoom(t: test.TestContext, ownerSocket: (a: string) => string | undefined): Promise<{ fakeA: FakeHerdr; fakeB: FakeHerdr; store: ReturnType<typeof openStore>; jobId: string; home: string; socketPath: string }> {
  const { root, home } = isolate(t, 'bellwether-machine-schedule-');
  const worldA = fakeWorld('w1');
  const fakeA = await startFakeHerdr({ socketPath: path.join(root, 'a.sock'), respond: (request) => worldA.respond(request) });
  worldA.emit = (frame) => fakeA.send(frame);
  const worldB = fakeWorld('w1');
  const fakeB = await startFakeHerdr({ socketPath: path.join(root, 'b.sock'), respond: (request) => worldB.respond(request) });
  worldB.emit = (frame) => fakeB.send(frame);
  t.after(async () => {
    await fakeA.stop();
    await fakeB.stop();
  });
  setMachineHerdr({ socket: fakeB.socketPath });
  const socket = ownerSocket(fakeA.socketPath);
  const owner = saveParent(emptyParent('claude-code', `owner-${path.basename(root)}`, root, { paneId: 'w1:p0', workspaceId: 'w1', ...(socket ? { herdrSocket: socket } : {}) }));
  const store = openStore(home);
  const created = Date.now() - 2 * 3_600_000;
  const job = addJob(store, { name: 'nightly', owner: owner.id, schedule: { every: '1h' }, until: new Date(Date.now() + 86_400_000).toISOString(), spawn: { kind: FAKE_KIND, cwd: root }, brief: 'Triage.', retireWhen: 'nothing is left', tickText: 'Triage.' }, created);
  store.updateJob(job.id, (record) => ({ ...record, nextDueAt: new Date(created + 3_600_000).toISOString() }));
  return { fakeA, fakeB, store, jobId: job.id, home, socketPath: path.join(home, 'daemon.sock') };
}

test('a scheduled spawn whose owner is away opens its child in the herdr of the owner\'s last hello, not the machine file\'s', async (t) => {
  const space = await scheduledRoom(t, (a) => a);
  const daemon = await startInProcess({ socketPath: space.socketPath, home: space.home, pruneEveryMs: false, sessionWaitMs: 300, idleMs: 60_000, machineHerdr: true });
  t.after(() => daemon.close());
  await waitFor(() => (space.store.job(space.jobId)?.history.length ?? 0) >= 1, 15_000);
  assert.ok(space.fakeA.requests.some((request) => request.method === 'tab.create'), `the owner's herdr opened no tab; the machine file's opened ${space.fakeB.requests.filter((request) => request.method === 'tab.create').length}: ${JSON.stringify(space.store.job(space.jobId)?.history)}`);
  assert.ok(!space.fakeB.requests.some((request) => request.method === 'tab.create'), 'the machine file\'s session opened a tab');
});

test('a scheduled spawn whose owner never said hello here, and has no child here, opens in the machine file\'s session', async (t) => {
  const space = await scheduledRoom(t, () => undefined);
  const daemon = await startInProcess({ socketPath: space.socketPath, home: space.home, pruneEveryMs: false, sessionWaitMs: 300, idleMs: 60_000, machineHerdr: true });
  t.after(() => daemon.close());
  await waitFor(() => (space.store.job(space.jobId)?.history.length ?? 0) >= 1, 15_000);
  assert.ok(space.fakeB.requests.some((request) => request.method === 'tab.create'), `the machine file's session opened no tab: ${JSON.stringify(space.store.job(space.jobId)?.history)}`);
  assert.ok(!space.fakeA.requests.some((request) => request.method === 'tab.create'), 'a tab opened in a herdr the owner never named');
});

test('a daemon start judges an away parent\'s children against the herdr of its last hello, never the machine file\'s', async (t) => {
  const { root, home } = isolate(t, 'bellwether-machine-quiet-');
  const worldA = fakeWorld('w1');
  worldA.add({ pane_id: 'w1:p3', agent: 'claude', agent_status: 'idle' });
  const fakeA = await startFakeHerdr({ socketPath: path.join(root, 'a.sock'), respond: (request) => worldA.respond(request) });
  const worldB = fakeWorld('w1');
  const fakeB = await startFakeHerdr({ socketPath: path.join(root, 'b.sock'), respond: (request) => worldB.respond(request) });
  t.after(async () => {
    await fakeA.stop();
    await fakeB.stop();
  });
  setMachineHerdr({ socket: fakeB.socketPath });
  const parent = emptyParent('claude-code', `away-${path.basename(root)}`, root, { paneId: 'w1:p0', workspaceId: 'w1', herdrSocket: fakeA.socketPath });
  parent.children.push(childRecord({ id: 'child-beside', paneId: 'w1:p3' }));
  saveParent(parent);
  const daemon = await startInProcess({ socketPath: path.join(home, 'daemon.sock'), home, pruneEveryMs: false, idleMs: 60_000, machineHerdr: true });
  t.after(() => daemon.close());
  await waitFor(() => fakeA.requests.some((request) => request.method === 'pane.list') || fakeB.requests.some((request) => request.method === 'pane.list'), 10_000);
  await delay(300);
  const child = readParent(parent.id)?.children.find((entry) => entry.id === 'child-beside');
  assert.equal(child?.exitedAt, undefined, 'a child alive in its parent\'s herdr was recorded as exited');
  assert.ok(!fakeB.requests.some((request) => request.method === 'pane.list'), 'the quiet pass read the machine file\'s session');
});

// bw-design's rule: a holder's live children on one machine name one herdr session. A parent that comes back
// from a pane in another session keeps its children where they live, and new spawns join them.
test('a parent that says hello again from another herdr session keeps its live children where they are, and spawns beside them', async (t) => {
  const { root, home } = isolate(t, 'bellwether-machine-reconnect-');
  const worldA = fakeWorld('w1');
  const fakeA = await startFakeHerdr({ socketPath: path.join(root, 'a.sock'), respond: (request) => worldA.respond(request) });
  worldA.emit = (frame) => fakeA.send(frame);
  const worldC = fakeWorld('w1');
  const fakeC = await startFakeHerdr({ socketPath: path.join(root, 'c.sock'), respond: (request) => worldC.respond(request) });
  worldC.emit = (frame) => fakeC.send(frame);
  t.after(async () => {
    await fakeA.stop();
    await fakeC.stop();
  });
  setMachineHerdr({ socket: fakeA.socketPath });
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startInProcess({ socketPath, home, pruneEveryMs: false, sessionWaitMs: 300, machineHerdr: true });
  t.after(() => daemon.close());
  const session = `parent-${path.basename(root)}`;
  const parentId = saveParent(emptyParent('claude-code', session, root, { paneId: 'w1:p0', workspaceId: 'w1' })).id;
  const hello = (herdrSocket: string) => ({ harness: 'claude-code' as const, session, cwd: root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket });
  const first = await DaemonClient.connect(hello(fakeA.socketPath), { socketPath, home, spawn: false });
  await first.tool('agent_spawn', { kind: FAKE_KIND, name: 'first', prompt: 'Stay.' });
  await first.close();
  await delay(300);
  const again = await DaemonClient.connect(hello(fakeC.socketPath), { socketPath, home, spawn: false });
  t.after(() => again.close());
  await delay(500);
  const firstChild = readParent(parentId)?.children.find((child) => child.name === 'first');
  assert.equal(firstChild?.exitedAt, undefined, `the first child, alive in A, was recorded as exited: ${JSON.stringify(firstChild)}`);
  const reply = await again.tool('agent_spawn', { kind: FAKE_KIND, name: 'second', prompt: 'Join it.' });
  assert.equal(fakeA.requests.filter((request) => request.method === 'tab.create').length, 2, 'the second child opened beside the first');
  assert.ok(!fakeC.requests.some((request) => request.method === 'tab.create'), 'a child opened in the session of the new hello');
  assert.match(reply, /herdr session .*a\.sock.* where this session's other children here live/, reply);
});

test('a daemon records in its lock where it found gh, git and ssh, so doctor reports what the daemon sees (issue #551)', async (t) => {
  const space = await machine(t);
  await startDaemon(space, { HERDR_SOCKET_PATH: space.herdr.hosttest.socketPath });
  const binaries = readLock(space.home)?.binaries;
  assert.ok(binaries, 'the lock records no binaries');
  for (const name of ['gh', 'git', 'ssh']) assert.ok(binaries[name], `nothing recorded for ${name}`);
});
