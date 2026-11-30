// Tier 2: the record a daemon keeps for a person (issue #427), against real
// daemons. A client's start writes its log beside the home and names the entry
// an upgrade cannot take away; a hand-over appends why it replaced a daemon,
// and the new process's first lines follow. A drain leaves the entry the next
// client starts, and doctor reads both.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DaemonClient, ensureDaemon } from '../../src/daemon/client.ts';
import { DAEMON_ENTRY, readLock } from '../../src/daemon/lock.ts';
import { DAEMON_PROTOCOL } from '../../src/daemon/protocol.ts';
import { BELLWETHER_VERSION } from '../../src/core/version.ts';
import { daemonLogPath, drainPath, readDrain, writeDrain } from '../../src/core/daemon-record.ts';
import { daemonsUnder, stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { makeInstall } from '../fixtures/installs.ts';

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
  const root = fs.mkdtempSync('/tmp/bw-log-');
  const home = path.join(root, '.bellwether');
  fs.mkdirSync(home, { recursive: true });
  const clients: { close(): Promise<void> }[] = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await stopDaemonsUnder(root, home);
    fs.rmSync(root, { recursive: true, force: true });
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
  assert.equal(firstEntry, old.entry);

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

test('a drain leaves the entry the next client starts, and the record goes when a daemon answers', async (t) => {
  const machine = space(t);
  await ensureDaemon(machine.home, machine.socket);
  const drained = await run(['drain', '--socket', machine.socket], { ...process.env, BELLWETHER_HOME: machine.home, BELLWETHER_DAEMON_SOCKET: machine.socket });
  assert.equal(drained.status, 0, drained.stderr);
  assert.match(drained.stdout, new RegExp(`the next client starts ${escape(DAEMON_ENTRY)}`), drained.stdout);
  const record = readDrain(machine.home);
  assert.ok(record, `a drain writes ${drainPath(machine.home)}`);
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
  assert.equal(readLock(machine.home)?.entry, other.entry);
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

test('doctor lists daemon.log among the logs it caps, once a daemon has written it', async (t) => {
  const machine = space(t);
  await ensureDaemon(machine.home, machine.socket);
  const env = await doctorEnv(t, machine);
  const report = await run(['doctor'], env);
  assert.match(report.stdout, /info {2}logs: daemon\.log \d+ KiB/, report.stdout);
  assert.match(report.stdout, /each moved to <name>\.1 past 1 MiB/, report.stdout);
});
