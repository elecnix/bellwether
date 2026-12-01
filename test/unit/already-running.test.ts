// The line a daemon writes when it finds its home already served (issue #556).
// Its reader is a person at a journal, so it names the holder by pid, version
// and entry, names the unit that started this process when one did, and says
// the exit is success because the holder keeps running.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DaemonRunning, alreadyRunningLine } from '../../src/daemon/already-running.ts';
import { lockPath, type LockRecord } from '../../src/daemon/lock.ts';

const HOME = '/scratch/.bellwether';
const SOCKET = `${HOME}/daemon.sock`;
const HOLDER: LockRecord = { pid: 48211, startedAt: 1, protocol: 12, socket: SOCKET, version: '0.1.24', entry: '/opt/bellwether/dist/daemon/main.js' };

test('the line names the holder, the lock, the unit and the success exit', () => {
  const line = alreadyRunningLine(new DaemonRunning(SOCKET, HOME, HOLDER), { manager: 'systemd', name: 'bellwether-daemon.service' });
  assert.ok(line.includes('bellwether-daemon.service started this daemon'), line);
  assert.ok(line.includes('Bellwether 0.1.24 (pid 48211) from /opt/bellwether/dist/daemon/main.js'), line);
  assert.ok(line.includes(lockPath(HOME)), line);
  assert.ok(line.includes('exits with status 0, leaving the holder running'), line);
  assert.ok(!line.includes('\n'), 'one line');
});

test('a daemon a client started says the same fact without naming a unit', () => {
  const line = alreadyRunningLine(new DaemonRunning(SOCKET, HOME, HOLDER));
  assert.ok(line.startsWith('this daemon found Bellwether 0.1.24 (pid 48211)'), line);
  assert.ok(line.includes('exits with status 0, leaving the holder running'), line);
});

test('a lock from before the record named a version still names the pid and the lock', () => {
  const old: LockRecord = { pid: 991, startedAt: 1, protocol: 1, socket: SOCKET };
  const line = alreadyRunningLine(new DaemonRunning(SOCKET, HOME, old));
  assert.ok(line.includes('Bellwether from a release before 0.1.5 (pid 991)'), line);
  assert.ok(line.includes(lockPath(HOME)), line);
});

test('a daemon that answers with no lock naming it gives the socket and the lock path', () => {
  const line = alreadyRunningLine(new DaemonRunning(SOCKET, HOME, undefined), { manager: 'launchd', name: 'gui/501/com.example.bellwether' });
  assert.ok(line.includes('gui/501/com.example.bellwether started this daemon'), line);
  assert.ok(line.includes(`answering on ${SOCKET}`), line);
  assert.ok(line.includes(`no lock names at ${lockPath(HOME)}`), line);
  assert.ok(line.includes('exits with status 0'), line);
});
