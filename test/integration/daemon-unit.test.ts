// Tier 2: a daemon that a service manager starts while another daemon holds
// the home (issue #556). A session's adapter starts the daemon on every machine
// here, so a systemd user unit that runs the daemon entry finds the lock held as
// a matter of course. It exited with status 1 and wrote its reason only to
// daemon.log, so a unit with `Restart=on-failure` started it again every two
// seconds and the journal never said who held the lock. Each case runs the
// entry the way the unit's ExecStart does, with its output in a pipe the
// journal would read, and a fake `systemctl` on PATH that names the process
// as the unit's main process.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { daemonLogPath } from '../../src/core/daemon-record.ts';
import { BELLWETHER_VERSION } from '../../src/core/version.ts';
import { DAEMON_ENTRY, isAlive, lockPath, readLock } from '../../src/daemon/lock.ts';
import { canConnect } from '../../src/daemon/server.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { tree } from '../fixtures/tree.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');
const UNIT = 'bellwether-daemon.service';

interface Machine {
  root: string;
  home: string;
  socket: string;
  /** A PATH whose `systemctl` names the process that runs it as the main process of a unit, or of none. */
  path(unit: boolean): string;
}

function machine(t: { after: (fn: () => Promise<void>) => void }): Machine {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-unit-'));
  tree(t, root);
  const home = path.join(root, '.bellwether');
  fs.mkdirSync(home, { recursive: true });
  t.after(() => stopDaemonsUnder(root, home));
  // systemctl runs as a child of the daemon, so the daemon's pid is its $PPID.
  const fake = (name: string, unit: boolean): string => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const script = unit
      ? `#!/bin/sh\ncase "$2" in\n  list-units) echo "${UNIT} loaded activating start Bellwether daemon" ;;\n  show) printf 'Id=${UNIT}\\nMainPID=%s\\n' "$PPID" ;;\nesac\n`
      : '#!/bin/sh\nexit 0\n';
    fs.writeFileSync(path.join(dir, 'systemctl'), script, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'launchctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return `${dir}${path.delimiter}${process.env['PATH'] ?? ''}`;
  };
  const withUnit = fake('unit-bin', true);
  const without = fake('bare-bin', false);
  return { root, home, socket: path.join(home, 'daemon.sock'), path: (unit) => (unit ? withUnit : without) };
}

function env(m: Machine, unit: boolean): NodeJS.ProcessEnv {
  return { ...process.env, BELLWETHER_HOME: m.home, BELLWETHER_DAEMON_SOCKET: m.socket, PATH: m.path(unit) };
}

/** A daemon a session's adapter started: detached, its output in daemon.log. */
async function sessionDaemon(m: Machine): Promise<number> {
  const log = fs.openSync(daemonLogPath(m.home), 'a', 0o600);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON_ENTRY, '--socket', m.socket], {
    detached: true,
    stdio: ['ignore', log, log],
    cwd: m.home,
    env: env(m, false),
  });
  fs.closeSync(log);
  child.unref();
  await until(async () => (await canConnect(m.socket)) && readLock(m.home)?.pid === child.pid, 'the session daemon to answer');
  return child.pid ?? 0;
}

/** The entry run the way the unit's ExecStart runs it, to its exit. */
function unitDaemon(m: Machine, unit = true): { status: number | null; stderr: string; stdout: string } {
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON_ENTRY, '--socket', m.socket], {
    cwd: m.home,
    env: env(m, unit),
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: run.status, stderr: run.stderr, stdout: run.stdout };
}

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('a unit daemon that finds a live lock exits with status 0 and names the holder and the unit, and leaves the holder running', async (t) => {
  const m = machine(t);
  const holder = await sessionDaemon(m);
  const before = fs.readFileSync(lockPath(m.home), 'utf8');
  const run = unitDaemon(m);
  assert.equal(run.status, 0, `the unit's daemon exits with status 0, which Restart=on-failure does not restart: ${run.stderr}`);
  const lines = run.stderr.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `one line reaches the journal: ${run.stderr}`);
  const line = lines[0] ?? '';
  assert.ok(line.includes(`pid ${holder}`), line);
  assert.ok(line.includes(`Bellwether ${BELLWETHER_VERSION}`), line);
  assert.ok(line.includes(readLock(m.home)?.entry ?? '(no entry)'), line);
  assert.ok(line.includes(UNIT), `the line says the unit started this daemon: ${line}`);
  assert.ok(isAlive(holder), 'the holder still runs');
  assert.equal(fs.readFileSync(lockPath(m.home), 'utf8'), before, 'the lock is the holder\'s, untouched');
  assert.ok(fs.readFileSync(daemonLogPath(m.home), 'utf8').includes(line.replace(/^\[bellwether-daemon\] /, '')), 'daemon.log keeps the line too');
});

test('a daemon a client started that finds a live lock exits with status 0 and writes its line to daemon.log once, naming no unit', async (t) => {
  const m = machine(t);
  const holder = await sessionDaemon(m);
  const log = fs.openSync(daemonLogPath(m.home), 'a', 0o600);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON_ENTRY, '--socket', m.socket], { stdio: ['ignore', log, log], cwd: m.home, env: env(m, false) });
  fs.closeSync(log);
  const status = await new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  assert.equal(status, 0);
  const lines = fs.readFileSync(daemonLogPath(m.home), 'utf8').split('\n').filter((entry) => entry.includes(`pid ${holder}`) && entry.includes('exits with status 0'));
  assert.equal(lines.length, 1, `the line lands in daemon.log once, though stderr is that file: ${lines.join('\n')}`);
  assert.ok(!(lines[0] ?? '').includes(UNIT), lines[0]);
});

test('bellwether daemon that finds a live lock exits with status 0 and names the holder', async (t) => {
  const m = machine(t);
  const holder = await sessionDaemon(m);
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'daemon', '--socket', m.socket], { cwd: m.home, env: env(m, true), encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stderr.includes(`pid ${holder}`), run.stderr);
  assert.ok(run.stderr.includes(UNIT), run.stderr);
  assert.ok(isAlive(holder));
});

test('a unit daemon that finds a stale lock takes it and starts', async (t) => {
  const m = machine(t);
  // A pid that has exited: the lock of a daemon that died without releasing it.
  const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const dead = Number(gone.stdout);
  assert.ok(!isAlive(dead));
  fs.writeFileSync(lockPath(m.home), `${JSON.stringify({ pid: dead, startedAt: Date.now() - 60_000, protocol: 1, version: '0.0.1', socket: m.socket })}\n`, { mode: 0o600 });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON_ENTRY, '--socket', m.socket], { stdio: 'ignore', cwd: m.home, env: env(m, true) });
  let exited: number | null | undefined;
  child.on('exit', (code) => {
    exited = code;
  });
  t.after(() => {
    if (exited === undefined) child.kill('SIGKILL');
  });
  await until(async () => exited !== undefined || ((await canConnect(m.socket)) && readLock(m.home)?.pid === child.pid), 'the unit daemon to take the stale lock');
  assert.equal(exited, undefined, 'the daemon runs');
  assert.equal(readLock(m.home)?.version, BELLWETHER_VERSION);
});
