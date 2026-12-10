// Tier 1: the herdr session a machine's daemon watches (issue #504). Once
// machine.json names one, it is the only thing a daemon reads. Without it, a
// starting daemon seeds it once: from its starter's environment when that
// herdr answers, else from the one session that answers. With neither, the
// daemon has no herdr, and each call that needs one gets a sentence that says
// how to name it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LAST_PROTOCOL_WITHOUT_LOCK_HERDR, MachineHerdrUnset, machineConfigPath, machineHerdrResolver, readMachineConfig, seedMachineHerdr, setMachineHerdr, socketOfRunningDaemon, startMachineHerdr } from '../../src/core/machine-config.ts';
import { resolveSocketPath } from '../../src/core/herdr-client.ts';
import { MIN_DAEMON_PROTOCOL } from '../../src/daemon/protocol.ts';

interface Scratch {
  home: string;
  file: string;
  socket(session: string): string;
}

const OWNED = ['BELLWETHER_HOME', 'BELLWETHER_CONFIG', 'XDG_CONFIG_HOME', 'HERDR_SOCKET_PATH', 'HERDR_SESSION'];

/** A machine of its own: a home, a config directory and herdr's config root, with no herdr variable. */
function scratch(t: { after: (fn: () => void) => void }): Scratch {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-machine-'));
  const saved = Object.fromEntries(OWNED.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const name of OWNED) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = path.join(root, 'home');
  const config = path.join(root, 'config');
  fs.mkdirSync(home, { recursive: true });
  process.env['BELLWETHER_HOME'] = home;
  process.env['BELLWETHER_CONFIG'] = path.join(config, 'bellwether', 'config.json');
  process.env['XDG_CONFIG_HOME'] = config;
  delete process.env['HERDR_SOCKET_PATH'];
  delete process.env['HERDR_SESSION'];
  return {
    home,
    file: path.join(config, 'bellwether', 'machine.json'),
    socket: (session) => (session === 'default' ? path.join(config, 'herdr', 'herdr.sock') : path.join(config, 'herdr', 'sessions', session, 'herdr.sock')),
  };
}

/** Make the socket files exist, which is how herdr's sessions are found. */
function sockets(space: Scratch, ...sessions: string[]): void {
  for (const session of sessions) {
    fs.mkdirSync(path.dirname(space.socket(session)), { recursive: true });
    fs.writeFileSync(space.socket(session), '');
  }
}

function answering(...live: string[]): (socket: string) => Promise<boolean> {
  return async (socket) => live.includes(socket);
}

function written(space: Scratch): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(space.file, 'utf8')) as Record<string, unknown>;
}

test('the file sits beside the channel config, in the directory BELLWETHER_CONFIG names', (t) => {
  const space = scratch(t);
  assert.equal(machineConfigPath(), space.file);
});

test('a starter whose herdr answers seeds the file once, and every later starter reads the file, whatever its environment', async (t) => {
  const space = scratch(t);
  sockets(space, 'default', 'hosttest');
  const live = answering(space.socket('default'), space.socket('hosttest'));
  const first = await startMachineHerdr({ env: { ...process.env, HERDR_SESSION: 'hosttest' }, answers: live });
  assert.equal(first.socket, space.socket('hosttest'));
  assert.equal(first.seeded, 'starter');
  const herdr = written(space)['herdr'] as { session: string; seeded: { from: string } };
  assert.equal(herdr.session, 'hosttest');
  assert.equal(herdr.seeded.from, 'starter');
  for (const env of [{ HERDR_SOCKET_PATH: space.socket('default') }, { HERDR_SESSION: 'default' }, {}]) {
    const later = await startMachineHerdr({ env: { ...process.env, ...env }, answers: live });
    assert.equal(later.socket, space.socket('hosttest'), JSON.stringify(env));
    assert.equal(later.seeded, undefined, 'a file that names a session is never written again by a start');
  }
});

test('a starter whose herdr does not answer leaves the seed to the only session that does', async (t) => {
  const space = scratch(t);
  sockets(space, 'default', 'hosttest');
  const start = await startMachineHerdr({ env: { ...process.env, HERDR_SOCKET_PATH: space.socket('default') }, answers: answering(space.socket('hosttest')) });
  assert.equal(start.socket, space.socket('hosttest'));
  assert.equal(start.seeded, 'only-answering');
});

test('a socket outside herdr\'s config root is written as a path', async (t) => {
  const space = scratch(t);
  const lab = path.join(path.dirname(space.home), 'lab.sock');
  await startMachineHerdr({ env: { ...process.env, HERDR_SOCKET_PATH: lab }, answers: answering(lab) });
  assert.deepEqual((written(space)['herdr'] as { socket: string }).socket, lab);
});

test('with several sessions and nothing to seed from, the daemon has no herdr, names the sessions, and picks up the file without a restart', async (t) => {
  const space = scratch(t);
  sockets(space, 'default', 'hosttest');
  const start = await startMachineHerdr({ env: { ...process.env }, answers: answering(space.socket('default'), space.socket('hosttest')) });
  assert.equal(start.socket, undefined);
  assert.equal(fs.existsSync(space.file), false, 'nothing was guessed into the file');
  const resolve = machineHerdrResolver(start);
  assert.throws(resolve, (error: Error) => {
    assert.ok(error instanceof MachineHerdrUnset);
    assert.match(error.message, /bellwether machine herdr --session NAME/);
    assert.match(error.message, /default \(/);
    assert.match(error.message, /hosttest \(/);
    return true;
  });
  setMachineHerdr({ session: 'hosttest' });
  assert.equal(resolve(), space.socket('hosttest'));
});

test('with no herdr answering and no starter variable, the daemon has no herdr rather than the default by guess', async (t) => {
  const space = scratch(t);
  const start = await startMachineHerdr({ env: { ...process.env }, answers: answering() });
  assert.equal(start.socket, undefined);
  assert.match(start.refusal ?? '', /no herdr session answers on this machine/);
  assert.equal(fs.existsSync(space.file), false);
});

test('a seed never writes over a person\'s choice, nor over a herdr line it cannot read', (t) => {
  const space = scratch(t);
  setMachineHerdr({ session: 'mine' });
  assert.equal(seedMachineHerdr(space.socket('other'), 'starter'), false);
  assert.deepEqual(written(space)['herdr'], { session: 'mine' });
  fs.writeFileSync(space.file, JSON.stringify({ herdr: { session: '' }, binaries: { gh: '/usr/bin/gh' } }));
  assert.equal(seedMachineHerdr(space.socket('other'), 'starter'), false);
  const read = readMachineConfig();
  assert.equal(read.herdr, undefined);
  assert.equal(read.problems.length, 1);
  fs.writeFileSync(space.file, '{ not json');
  assert.equal(seedMachineHerdr(space.socket('other'), 'starter'), false);
  assert.equal(fs.readFileSync(space.file, 'utf8'), '{ not json');
});

test('the command keeps every other key, drops the seed note, and refuses a document it cannot read', (t) => {
  const space = scratch(t);
  fs.mkdirSync(path.dirname(space.file), { recursive: true });
  fs.writeFileSync(space.file, JSON.stringify({ herdr: { session: 'a', seeded: { from: 'starter', at: '2026-12-01T00:00:00.000Z' } }, binaries: { gh: '/usr/bin/gh' } }));
  setMachineHerdr({ socket: '/run/herdr.sock' });
  assert.deepEqual(written(space), { herdr: { socket: '/run/herdr.sock' }, binaries: { gh: '/usr/bin/gh' } });
  fs.writeFileSync(space.file, '{ not json');
  assert.throws(() => setMachineHerdr({ session: 'a' }), /not JSON/);
});

test('a broken file is a problem the reader names, and a start that finds one seeds nothing', async (t) => {
  const space = scratch(t);
  sockets(space, 'hosttest');
  for (const text of ['{ not json', JSON.stringify({ herdr: { session: 'a', socket: '/b' } }), JSON.stringify({ herdr: 'hosttest' })]) {
    fs.mkdirSync(path.dirname(space.file), { recursive: true });
    fs.writeFileSync(space.file, text);
    const read = readMachineConfig();
    assert.equal(read.herdr, undefined, text);
    assert.equal(read.problems.length, 1, text);
    const start = await startMachineHerdr({ env: { ...process.env }, answers: answering(space.socket('hosttest')) });
    assert.equal(start.socket, undefined, text);
    assert.match(start.refusal ?? '', /machine\.json cannot be read/);
    assert.equal(fs.readFileSync(space.file, 'utf8'), text);
  }
});

test('a command with no herdr variable reads the session from the machine file, and a pane\'s own variable still wins', (t) => {
  const space = scratch(t);
  setMachineHerdr({ session: 'hosttest' });
  assert.equal(resolveSocketPath(), space.socket('hosttest'));
  process.env['HERDR_SOCKET_PATH'] = '/pane/herdr.sock';
  assert.equal(resolveSocketPath(), '/pane/herdr.sock');
});

test('the session a running daemon watches is read from its environment', async (t) => {
  const space = scratch(t);
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("up\\n"); setTimeout(() => {}, 30000)'], { env: { ...process.env, HERDR_SESSION: 'hosttest' }, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  // 'spawn' can fire before the exec, while /proc still shows this process's environment, so wait for the child's own line.
  await new Promise((resolve) => child.stdout.once('data', resolve));
  assert.equal(socketOfRunningDaemon(child.pid as number), space.socket('hosttest'));
});

test('the hand-over reads an older daemon\'s environment only while a daemon from before the machine file can still be handed over', () => {
  // A daemon from before 0.1.36 records no herdr in its lock and speaks protocol 6 at most. Once a breaking bump
  // raises MIN_DAEMON_PROTOCOL past that, no such daemon can be handed over: delete socketOfRunningDaemon's
  // environment read in seedFromRunningDaemon, LAST_PROTOCOL_WITHOUT_LOCK_HERDR, and this case, together (#751).
  assert.ok(MIN_DAEMON_PROTOCOL <= LAST_PROTOCOL_WITHOUT_LOCK_HERDR, `MIN_DAEMON_PROTOCOL is ${MIN_DAEMON_PROTOCOL}: remove the environment read of a pre-0.1.36 daemon from src/core/machine-config.ts, and this case`);
});
