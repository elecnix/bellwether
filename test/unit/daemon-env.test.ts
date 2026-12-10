// Tier 1: a daemon a client starts takes its home and its socket from that
// client's one pair (issue #583). A test process that runs one case after
// another changes BELLWETHER_DAEMON_SOCKET between them, and a daemon that a
// client of an earlier case starts later must not read the next case's socket.
import assert from 'node:assert/strict';
import test from 'node:test';
import { daemonEnv } from '../../src/daemon/client.ts';

test("a daemon's home and socket both come from the client that starts it, whatever the environment names", () => {
  const env = { PATH: '/usr/bin', BELLWETHER_HOME: '/scratch/case-2/.bellwether', BELLWETHER_DAEMON_SOCKET: '/scratch/case-2/.bellwether/daemon.sock', BELLWETHER_CHILD: 'child-1' };
  const next = daemonEnv(env, '/scratch/case-1/.bellwether', '/scratch/case-1/.bellwether/daemon.sock');
  assert.equal(next['BELLWETHER_HOME'], '/scratch/case-1/.bellwether');
  assert.equal(next['BELLWETHER_DAEMON_SOCKET'], '/scratch/case-1/.bellwether/daemon.sock');
  assert.equal(next['PATH'], '/usr/bin');
  assert.equal('BELLWETHER_CHILD' in next, false, 'the daemon serves every session, so it carries no session identity');
});
