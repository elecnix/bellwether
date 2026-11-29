// Tier 1: the doctor lines that count the daemon's open herdr connections.
// A watcher that leaked a subscription per reconcile held 6568 of them before
// anyone noticed (issue #407), so doctor names the count, per session and in
// total, and warns past a small threshold.
import assert from 'node:assert/strict';
import test from 'node:test';
import { herdrConnectionLines, SESSION_CONNECTION_WARN, TOTAL_CONNECTION_WARN } from '../../src/daemon/upgrade-status.ts';
import type { SessionsReply } from '../../src/daemon/protocol.ts';

function reply(sessions: { parentId: string; herdrConnections?: number }[], total: number | undefined): SessionsReply {
  return {
    type: 'sessions',
    id: 's1',
    daemon: {
      pid: 1,
      version: '0.1.14',
      protocol: 6,
      minClientProtocol: 2,
      startedAt: new Date(0).toISOString(),
      draining: false,
      ...(total === undefined ? {} : { herdrConnections: total }),
    },
    sessions: sessions.map((session) => ({
      parentId: session.parentId,
      harness: 'pi',
      session: session.parentId,
      client: '0.1.14',
      protocol: 6,
      connectedAt: new Date(0).toISOString(),
      liveChildren: 1,
      unread: 0,
      ...(session.herdrConnections === undefined ? {} : { herdrConnections: session.herdrConnections }),
    })),
    relaySubscribers: 0,
  };
}

test('a daemon that reports no counts leaves doctor silent', () => {
  assert.deepEqual(herdrConnectionLines(reply([{ parentId: 'p1' }], undefined)), []);
  assert.deepEqual(herdrConnectionLines(undefined), []);
  assert.deepEqual(herdrConnectionLines({ error: 'no daemon answers' }), []);
});

test('the total and each session that holds a connection are named', () => {
  const lines = herdrConnectionLines(reply([{ parentId: 'p1', herdrConnections: 2 }, { parentId: 'p2', herdrConnections: 1 }, { parentId: 'p3', herdrConnections: 0 }], 3));
  assert.deepEqual(lines.map((entry) => entry.line), ['ok    herdr connections: 3 open across 2 sessions', 'info  session p1 holds 2 open herdr connections', 'info  session p2 holds 1 open herdr connection']);
});

test('a count past the threshold warns, naming the number and the leak it may be', () => {
  const session = herdrConnectionLines(reply([{ parentId: 'p1', herdrConnections: SESSION_CONNECTION_WARN + 1 }], SESSION_CONNECTION_WARN + 1));
  assert.match(session.map((entry) => entry.line).join('\n'), /warn  session p1 holds 9 open herdr connections, past 8: its watcher may be leaking/);
  const total = herdrConnectionLines(reply([{ parentId: 'p1', herdrConnections: 2 }], TOTAL_CONNECTION_WARN + 1));
  assert.match(total[0]?.line ?? '', /warn  herdr connections: 65 open across 1 session, past 64: a watcher may be leaking/);
});

test('a daemon that holds nothing says so once', () => {
  assert.deepEqual(herdrConnectionLines(reply([], 0)).map((entry) => entry.line), ['ok    herdr connections: none open']);
});
