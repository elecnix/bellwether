// Which failures mean ssh never reached the machine, and what doctor says
// about one it cannot read (issue #511). A machine that is off is a warning;
// a machine that answers with a wrong answer stays a failure.
import assert from 'node:assert/strict';
import test from 'node:test';
import { machineReachDetail, sshNeverConnected } from '../../src/core/machine-reach.ts';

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

test('the detail names when the machine was last seen and the last error, from the relay record', () => {
  const known = {
    lastConnectedAt: '2026-11-30T21:11:51.000Z',
    lastError: 'ssh vandenberg bellwether relay-bridge exited with 255: ssh: connect to host 192.168.2.45 port 22: No route to host',
  };
  assert.equal(
    machineReachDetail(known, 'ssh vandenberg bellwether help exited with 255: ssh: connect to host 192.168.2.45 port 22: No route to host'),
    'last seen 2026-11-30T21:11:51.000Z, last error ssh vandenberg bellwether relay-bridge exited with 255: ssh: connect to host 192.168.2.45 port 22: No route to host',
  );
});

test('a machine the relay never saw reports the error doctor just met, and says it was never seen', () => {
  assert.equal(
    machineReachDetail(undefined, 'ssh far bellwether help exited with 255: ssh: connect to host far port 22: No route to host'),
    'never seen by the relay, error ssh far bellwether help exited with 255: ssh: connect to host far port 22: No route to host',
  );
});

test('a relay record with a time but no error still gives the time, and says no error was recorded', () => {
  assert.equal(machineReachDetail({ lastConnectedAt: '2026-11-30T21:11:51.000Z' }, undefined), 'last seen 2026-11-30T21:11:51.000Z, and no error recorded');
});
