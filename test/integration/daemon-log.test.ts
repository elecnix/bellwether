// Tier 2: the record a daemon keeps for a person (issue #427), against real
// daemons. A client's start writes its log beside the home and names the entry
// an upgrade cannot take away; a hand-over appends why it replaced a daemon,
// and the new process's first lines follow. A drain leaves the entry the next
// client starts, and doctor reads both.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DaemonClient, ensureDaemon, startDaemonProcess } from '../../src/daemon/client.ts';
import { DAEMON_ENTRY, readLock } from '../../src/daemon/lock.ts';
import { canConnect } from '../../src/daemon/server.ts';
import { DAEMON_PROTOCOL } from '../../src/daemon/protocol.ts';
import { BELLWETHER_VERSION } from '../../src/core/version.ts';
import { daemonLogPath, drainPath, readDrain, writeDrain } from '../../src/core/daemon-record.ts';
import { daemonsUnder, stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { makeInstall } from '../fixtures/installs.ts';
import { tree } from '../fixtures/tree.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');
const OLD_VERSION = '0.0.9';

interface Space {
  root: string;
  home: string;
  socket: string;
  herdr: string;
  track<T extends { close(): Promise<void> }>(client: T): T;
}

/** A scratch machine under /tmp with its own home, socket and no herdr behind the tools. */
function space(t: { after: (fn: () => Promise<void>) => void }): Space {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-log-'));
  // The removal runs after every hook this case registers, so a client it closes last cannot reopen a daemon (issue #468).
  tree(t, root);
  const home = path.join(root, '.bellwether');
  fs.mkdirSync(home, { recursive: true });
  const clients: { close(): Promise<void> }[] = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await stopDaemonsUnder(root, home);
  });
  return {
    root,
    home,
    socket: path.join(home, 'daemon.sock'),
    // No herdr answers here: the tools these cases call read only the registry.
    herdr: path.join(root, 'no-herdr.sock'),
    track: <T extends { close(): Promise<void> }>(client: T): T => {
      clients.push(client);
      return client;
    },
  };
}

function parent(session: string, herdr: string) {
  return { harness: 'pi' as const, session, cwd: '/tmp', host: 'machine', depth: 0, herdrSocket: herdr };
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function logText(machine: Space): string {
  return fs.readFileSync(daemonLogPath(machine.home), 'utf8');
}

/**
 * Assert that a path a daemon recorded names the same file as the path a case
 * built. macOS spells a scratch directory twice, as /tmp and /private/tmp, and
 * the code resolves a path before it records it, so both sides resolve before
 * they compare and a failure prints both spellings (issue #456).
 */
function assertSameFile(actual: string | undefined, expected: string, what: string): void {
  assert.ok(actual, `${what}: the daemon recorded no path, where ${expected} is the entry`);
  assert.equal(fs.realpathSync(actual), fs.realpathSync(expected), `${what}: the daemon recorded ${actual}, and the install names ${expected}`);
}

async function until<T>(probe: () => T | undefined, what: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
}

/** Run the bellwether command in a process of its own, on this case's home. */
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

/** A PATH holding a herdr that lists no machine and an ssh that never answers, so doctor reads this case's home alone. */
function fakeBin(root: string): string {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'herdr'), "#!/bin/sh\nprintf '%s\\n' '[]'\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  return bin;
}

async function doctorEnv(t: { after: (fn: () => Promise<void>) => void }, machine: Space): Promise<NodeJS.ProcessEnv> {
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  return { ...process.env, BELLWETHER_HOME: machine.home, BELLWETHER_DAEMON_SOCKET: machine.socket, HERDR_SOCKET_PATH: herdr.socketPath, PATH: `${fakeBin(machine.root)}:${path.dirname(process.execPath)}:/usr/bin:/bin` };
}

test("a client's start writes daemon.log with the entry it runs and its build, and the lock records who started it", async (t) => {
  const machine = space(t);
  const session = machine.track(await DaemonClient.connect(parent('session', machine.herdr), { home: machine.home, socketPath: machine.socket }));
  const text = await until(() => (logText(machine).includes('listening on') ? logText(machine) : undefined), 'the daemon log to say it listens');
  assert.match(text, new RegExp(`^\\[bellwether-daemon\\] entry ${escape(DAEMON_ENTRY)}$`, 'm'), text);
  assert.match(text, new RegExp(`^\\[bellwether-daemon\\] build ${escape(BELLWETHER_VERSION)} \\(`, 'm'), text);
  assert.match(text, new RegExp(`^\\[bellwether-daemon\\] listening on ${escape(machine.socket)} with pid `, 'm'), text);
  assert.equal(fs.statSync(daemonLogPath(machine.home)).mode & 0o777, 0o600);
  const lock = readLock(machine.home);
  assert.equal(lock?.entry, DAEMON_ENTRY);
  // A start records the command that ran it, as a hand-over does (issue #131).
  assert.equal(lock?.starter?.pid, process.pid);
  assert.equal(lock?.starter?.harness, 'pi');
  assert.equal(lock?.starter?.session, 'session');
  assert.equal(lock?.pid, session.pid);
});

test('a hand-over appends the drain reason, and the new process writes its entry and build after it', async (t) => {
  const machine = space(t);
  const old = makeInstall(machine.root, 'old-install', OLD_VERSION, DAEMON_PROTOCOL - 1);
  const oldModule = await old.client();
  machine.track(await oldModule.DaemonClient.connect(parent('old-session', machine.herdr), { home: machine.home, socketPath: machine.socket }));
  const firstEntry = readLock(machine.home)?.entry;
  assertSameFile(firstEntry, old.entry, "the entry the old install's daemon recorded");

  // This install's client hands the older daemon over, which is the path `bellwether relay-bridge` takes.
  const session = machine.track(await DaemonClient.connect(parent('session', machine.herdr), { home: machine.home, socketPath: machine.socket }));
  const lines = await until(() => {
    const all = logText(machine).trim().split('\n');
    return all.filter((line) => line === `[bellwether-daemon] entry ${DAEMON_ENTRY}`).length >= 1 && all.some((line) => line.includes('listening on')) ? all : undefined;
  }, 'the new daemon to write its lines');

  const reason = lines.findIndex((line) => /^\[bellwether-daemon\] handing over: the running daemon is 0\.0\.9 on protocol \d+, and this install is /.test(line));
  const before = lines.indexOf(`[bellwether-daemon] entry ${firstEntry}`);
  const after = lines.findIndex((line, index) => index > reason && line === `[bellwether-daemon] entry ${DAEMON_ENTRY}`);
  assert.ok(reason > 0, lines.join('\n'));
  assert.ok(before >= 0 && before < reason, `the first process's entry line comes before the reason:\n${lines.join('\n')}`);
  assert.ok(after > reason, `the new process's first line follows the reason:\n${lines.join('\n')}`);
  const lock = readLock(machine.home);
  assert.equal(lock?.pid, session.pid);
  assert.equal(lock?.entry, DAEMON_ENTRY);
  assert.equal(lock?.starter?.session, 'session');
});

test('a start that finds no daemon records the starter the hand-over path records', async (t) => {
  const machine = space(t);
  await ensureDaemon(machine.home, machine.socket);
  const lock = readLock(machine.home);
  assert.ok(lock, 'the daemon wrote its lock');
  assert.equal(lock.starter?.pid, process.pid);
  assert.equal(lock.starter?.cwd, process.cwd());
  assert.ok((lock.starter?.command ?? '').length > 0, JSON.stringify(lock.starter));
  // A 0.1.15-or-later lock names its starter, so doctor reads that instead of the process table.
  const env = await doctorEnv(t, machine);
  const doctor = await run(['doctor'], env);
  const starter = doctor.stdout.split('\n').find((line) => line.includes('starter:')) ?? '';
  assert.match(starter, /^ {2}info {2}starter: pid \d+, /, doctor.stdout);
  assert.doesNotMatch(doctor.stdout, /came before that field/, doctor.stdout);
});

test('a drain starts this install\'s daemon and leaves no record, and --stop leaves the entry the next client starts', async (t) => {
  const machine = space(t);
  await ensureDaemon(machine.home, machine.socket);
  const first = readLock(machine.home)?.pid;
  const drained = await run(['drain', '--socket', machine.socket], { ...process.env, BELLWETHER_HOME: machine.home, BELLWETHER_DAEMON_SOCKET: machine.socket });
  assert.equal(drained.status, 0, drained.stderr);
  // The drain starts the daemon itself, so the entry it recorded is the one that answers, and the record goes with its start.
  assert.match(drained.stdout, new RegExp(`started Bellwether ${escape(BELLWETHER_VERSION)} \\(pid \\d+\\) from`), drained.stdout);
  assert.equal(readDrain(machine.home), undefined, 'the daemon the drain started took the record');
  const running = readLock(machine.home);
  assert.notEqual(running?.pid, first, 'the drain replaced the daemon');
  assert.equal(running?.version, BELLWETHER_VERSION);
  assert.equal(running?.entry, DAEMON_ENTRY);
  assert.equal(fs.statSync(daemonLogPath(machine.home)).mode & 0o777, 0o600);

  // With --stop the daemon stays stopped, the record names this install's entry, and doctor says what the next start runs.
  const stopped = await run(['drain', '--socket', machine.socket, '--stop'], { ...process.env, BELLWETHER_HOME: machine.home, BELLWETHER_DAEMON_SOCKET: machine.socket });
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, new RegExp(`the next client starts ${escape(DAEMON_ENTRY)}`), stopped.stdout);
  const record = readDrain(machine.home);
  assert.ok(record, `a drain --stop writes ${drainPath(machine.home)}`);
  assert.equal(record.entry, DAEMON_ENTRY);
  assert.equal(record.version, BELLWETHER_VERSION);
  assert.equal(record.socket, path.resolve(machine.socket));
  assert.equal(fs.statSync(drainPath(machine.home)).mode & 0o777, 0o600);
  // No daemon answers now, and doctor says what the next start runs.
  const env = await doctorEnv(t, machine);
  const report = await run(['doctor'], env);
  const versions = report.stdout.split('\n').find((line) => line.includes('versions:')) ?? '';
  assert.match(versions, new RegExp(`no daemon runs\\. The next start runs ${escape(DAEMON_ENTRY)}`), report.stdout);
  assert.match(report.stdout, /upgrade: nothing to finish; no daemon runs, and the next start runs /);
  // The next client starts the recorded entry and takes the record with it.
  await ensureDaemon(machine.home, machine.socket);
  assert.equal(readDrain(machine.home), undefined);
  assert.equal(readLock(machine.home)?.entry, DAEMON_ENTRY);
});

test('a client at the recorded version starts the recorded entry rather than its own', async (t) => {
  const machine = space(t);
  // Another copy of this release, as an install left behind by a hand-over.
  const other = makeInstall(machine.root, 'other-install', BELLWETHER_VERSION, DAEMON_PROTOCOL);
  writeDrain({ at: new Date().toISOString(), version: BELLWETHER_VERSION, entry: other.entry, socket: path.resolve(machine.socket) }, machine.home);
  await ensureDaemon(machine.home, machine.socket);
  assertSameFile(readLock(machine.home)?.entry, other.entry, 'the entry the lock records for a start from the drain record');
  assert.equal(readDrain(machine.home), undefined);
});

test('a record whose entry is gone starts nothing, and doctor names the path and the command that starts the install', async (t) => {
  const machine = space(t);
  const gone = path.join(machine.root, 'Cellar', 'bellwether', '0.1.16', 'dist', 'daemon', 'main.js');
  writeDrain({ at: new Date().toISOString(), version: BELLWETHER_VERSION, entry: gone, socket: path.resolve(machine.socket) }, machine.home);
  await assert.rejects(ensureDaemon(machine.home, machine.socket), (error: Error) => {
    assert.match(error.message, /no daemon was started/);
    assert.ok(error.message.includes(gone), error.message);
    assert.match(error.message, /bellwether relay-bridge < \/dev\/null/);
    return true;
  });
  assert.deepEqual(daemonsUnder(machine.root), [], 'no daemon starts from an entry that is gone');
  assert.equal(readDrain(machine.home)?.entry, gone, 'the record stays for the install that should run');
  const env = await doctorEnv(t, machine);
  const report = await run(['doctor'], env);
  const versions = report.stdout.split('\n').find((line) => line.includes('versions:')) ?? '';
  assert.match(versions, /^ {2}fail {2}versions: /, report.stdout);
  assert.ok(versions.includes(gone), report.stdout);
  assert.match(versions, /no client can start a daemon/);
  assert.match(report.stdout, /upgrade: in progress, because the entry the last drain recorded is gone/);
  // The checkout has no built extension, so packaging fails too: what this case reads is that the missing entry fails the run.
  assert.notEqual(report.status, 0, report.stdout);
});

/** Wait until something answers on a socket, as a client's start does. */
async function listening(socketPath: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await canConnect(socketPath))) {
    if (Date.now() > deadline) throw new Error(`no daemon listened on ${socketPath}`);
    await delay(50);
  }
}

/** Start a daemon from an entry, the way a client's start does, without any client path of its own. */
function spawnDaemon(machine: Space): void {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON_ENTRY, '--socket', machine.socket], {
    detached: true,
    stdio: 'ignore',
    cwd: machine.home,
    env: { ...process.env, BELLWETHER_HOME: machine.home },
  });
  child.unref();
}

// Issue #431: a client whose start lost the socket race to another client's
// daemon never reached its own clearDrain, so the record a drain left named an
// entry after the machine already ran one. The daemon is the one process that
// sees a record honoured, so it removes the record for its own socket.
test('a daemon removes the drain record for its own socket when it starts, so a start that loses the race leaves none behind', async (t) => {
  const machine = space(t);
  // A drain left the entry the next client starts, and that entry is this install's.
  writeDrain({ at: new Date().toISOString(), version: BELLWETHER_VERSION, entry: DAEMON_ENTRY, socket: path.resolve(machine.socket) }, machine.home);
  // Another client's daemon answers first, which is the race daemon.log showed where one daemon wrote that another already listens.
  spawnDaemon(machine);
  await listening(machine.socket);
  assert.equal(readDrain(machine.home), undefined, 'the daemon that answered removed the record, before any client cleared anything');
  // A start that arrives once a daemon answers takes the marker and finds the socket live, so it reaches no clearDrain of its own.
  await startDaemonProcess(machine.home, machine.socket);
  assert.equal(readDrain(machine.home), undefined, 'the start that lost the race leaves no record behind');
  assert.equal(readLock(machine.home)?.entry, DAEMON_ENTRY);
  assert.equal(daemonsUnder(machine.root).length, 1, 'the losing start found the daemon answering rather than spawning a second one');
});

// Issue #431: doctor reported a drain record only while no daemon ran, so a
// record naming an entry the running daemon does not run read as nothing at all.
test('doctor names a drain record the running daemon does not run', async (t) => {
  const machine = space(t);
  await ensureDaemon(machine.home, machine.socket);
  assert.equal(readLock(machine.home)?.entry, DAEMON_ENTRY);
  // A start returns as soon as the socket answers, and the daemon clears the drain
  // record for its own socket only after that, so a record written here first is
  // the one its start removes (issue #502). The listening line this waits for is
  // written after that clear, so the write below lands after it whichever order
  // the two processes were scheduled in.
  await until(() => (fs.existsSync(daemonLogPath(machine.home)) && logText(machine).includes('listening on') ? true : undefined), 'the daemon log to say it listens');
  // A start that lost the socket race left a record naming another install while this daemon answers.
  const other = path.join(machine.root, 'other-install', 'dist', 'daemon', 'main.js');
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, '');
  const at = '2026-11-30T06:31:44.413Z';
  writeDrain({ at, version: BELLWETHER_VERSION, entry: other, socket: path.resolve(machine.socket) }, machine.home);
  const env = await doctorEnv(t, machine);
  const report = await run(['doctor'], env);
  const line = report.stdout.split('\n').find((entry) => entry.includes('drain:')) ?? '';
  assert.match(line, /^ {2}warn {2}drain: /, report.stdout);
  assert.ok(line.includes(at), line);
  assert.ok(line.includes(other), line);
  assert.ok(line.includes(DAEMON_ENTRY), line);
  assert.match(report.stdout, /upgrade: in progress, because the drain record names an entry the running daemon does not run/, report.stdout);
});

test('doctor lists daemon.log among the logs it caps, once a daemon has written it', async (t) => {
  const machine = space(t);
  await ensureDaemon(machine.home, machine.socket);
  const env = await doctorEnv(t, machine);
  const report = await run(['doctor'], env);
  assert.match(report.stdout, /info {2}logs: daemon\.log \d+ KiB/, report.stdout);
  assert.match(report.stdout, /each moved to <name>\.1 past 1 MiB/, report.stdout);
});
