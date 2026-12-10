// Which failures mean ssh never reached the machine, and what doctor says
// about one it cannot read (issue #511). A machine that is off is a warning;
// a machine that answers with a wrong answer stays a failure.
import assert from 'node:assert/strict';
import test from 'node:test';
import { attemptClause, machineReachDetail, sshNeverConnected } from '../../src/core/machine-reach.ts';

test('a connect failure is ssh never reaching the machine, whatever the far end would have said', () => {
  for (const text of [
    'ssh vandenberg bellwether help exited with 255: ssh: connect to host 192.168.2.45 port 22: No route to host',
    'ssh child-box bellwether relay-bridge exited with 255: ssh: connect to host child-box port 22: Connection refused',
    'ssh child-box bellwether help exited with 255: ssh: connect to host 192.168.2.50 port 22: Connection timed out',
    'ssh child-box bellwether help exited with 255: ssh: connect to host child-box port 22: Host is down',
    'ssh child-box bellwether help exited with 255: ssh: connect to host child-box port 22: Network is unreachable',
    'ssh child-box bellwether help exited with 255: ssh: Could not resolve hostname child-box: nodename nor servname provided, or not known',
    'ssh child-box bellwether help exited with 255: ssh: connect to host child-box port 22: Connection timed out during banner exchange',
  ]) {
    assert.equal(sshNeverConnected(text), true, text);
  }
});

test('a machine that answers and is wrong is not unreachable, so its answer stays a fault', () => {
  for (const text of [
    'ssh child-box bellwether help exited with 255: someone@child-box: Permission denied (publickey,password,keyboard-interactive).',
    'ssh child-box bellwether help exited with 1: bellwether help: unknown argument --nonsense',
    'ssh child-box bellwether relay-bridge exited with 255: bellwether relay-bridge: this daemon speaks protocol 6 only',
    // A link that was closed on purpose stops, and stopping is not a fault either (issue #432).
    'the far daemon closed the connection, and ssh child-box exited with 0',
    'no answer within 6 s, the bound doctor sets on each call of the move check (the operation was aborted)',
  ]) {
    assert.equal(sshNeverConnected(text), false, text);
  }
});

test('a far command that failed after it ran is its own fault, even when its own words mention a connection', () => {
  for (const text of [
    // The far process exited with 1 and said this about something it tried itself.
    'ssh child-box bellwether help exited with 1: bellwether help: cannot connect to host child-box port 22: Connection refused',
    // A link a person or a daemon close goes down after the handshake, not at the connect.
    'ssh child-box bellwether relay-bridge exited with 255: Connection to child-box closed by remote host.',
    'ssh child-box bellwether relay-bridge exited with 255: kex_exchange_identification: Connection closed by remote host',
  ]) {
    assert.equal(sshNeverConnected(text), false, text);
  }
});

test('the detail names when the machine was last seen and the error the line judged', () => {
  assert.equal(
    machineReachDetail('2026-11-30T21:11:51.000Z', 'ssh vandenberg bellwether relay-bridge exited with 255: ssh: connect to host 192.168.2.45 port 22: No route to host', 'last error'),
    'last seen 2026-11-30T21:11:51.000Z, last error ssh vandenberg bellwether relay-bridge exited with 255: ssh: connect to host 192.168.2.45 port 22: No route to host',
  );
});

test('a move line quotes the probe it ran, and says never seen when the relay recorded no time', () => {
  assert.equal(
    machineReachDetail(undefined, 'ssh far bellwether help exited with 255: ssh: connect to host far port 22: No route to host', 'error'),
    'never seen by the relay, error ssh far bellwether help exited with 255: ssh: connect to host far port 22: No route to host',
  );
});

test('a time with no error still gives the time, and says no error was recorded', () => {
  assert.equal(machineReachDetail('2026-11-30T21:11:51.000Z', undefined, 'last error'), 'last seen 2026-11-30T21:11:51.000Z, and no error recorded');
});

test('the detail names when the relay last tried the machine apart from when it last saw it (issue #514)', () => {
  assert.equal(
    machineReachDetail('2026-11-30T21:26:29.526Z', 'ssh: connect to host vandenberg port 22: No route to host', 'last error', { at: '2026-12-01T00:11:02.000Z' }),
    'last seen 2026-11-30T21:26:29.526Z, last tried 2026-12-01T00:11:02.000Z, last error ssh: connect to host vandenberg port 22: No route to host',
  );
});

test('a daemon that has made no attempt since it started says so, rather than quote an earlier daemon (issue #514)', () => {
  assert.equal(machineReachDetail('2026-11-30T21:11:51.000Z', undefined, 'last error', {}), 'last seen 2026-11-30T21:11:51.000Z, not tried since this daemon started, and no error recorded');
});

test('a move line, which judges its own probe, names no relay attempt (issue #514)', () => {
  assert.equal(machineReachDetail(undefined, 'ssh far bellwether help exited with 255: ssh: connect to host far port 22: No route to host', 'error'), 'never seen by the relay, error ssh far bellwether help exited with 255: ssh: connect to host far port 22: No route to host');
});

test('the attempt clause quotes the live link, or says this daemon has not tried (issue #514)', () => {
  assert.equal(attemptClause('2026-12-01T00:11:02.000Z'), 'last tried 2026-12-01T00:11:02.000Z');
  assert.equal(attemptClause(undefined), 'not tried since this daemon started');
});
