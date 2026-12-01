// Tier 1: the doctor lines that count the daemon's open herdr connections.
// A watcher that leaked a subscription per reconcile held 6568 of them before
// anyone noticed (issue #407), so doctor names the count, per session and in
// total, and warns past a small threshold. A session holds one connection for
// each pane it watches, so the total alone cannot say how many are a leak: a
// fleet of 70 sessions holding one each passed a flat 64 and warned with
// nothing wrong (issue #407), which is why the warning reads the remainder
// that no connected session accounts for.
import assert from 'node:assert/strict';
import test from 'node:test';
import { herdrConnectionLines, SESSION_CONNECTION_WARN, UNACCOUNTED_CONNECTION_WARN } from '../../src/daemon/upgrade-status.ts';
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

function warnings(lines: { line: string }[]): string[] {
  return lines.map((entry) => entry.line).filter((line) => line.startsWith('warn'));
}

test('a daemon that reports no counts leaves doctor silent', () => {
  assert.deepEqual(herdrConnectionLines(reply([{ parentId: 'p1' }], undefined)), []);
  assert.deepEqual(herdrConnectionLines(undefined), []);
  assert.deepEqual(herdrConnectionLines({ error: 'no daemon answers' }), []);
});

test('the total and each session that holds a connection are named', () => {
  const lines = herdrConnectionLines(reply([{ parentId: 'p1', herdrConnections: 2 }, { parentId: 'p2', herdrConnections: 1 }, { parentId: 'p3', herdrConnections: 0 }], 3));
  assert.deepEqual(lines.map((entry) => entry.line), [
    'ok    herdr connections: 3 open across 2 sessions, every one held by a session that is connected',
    'info  session p1 holds 2 open herdr connections',
    'info  session p2 holds 1 open herdr connection',
  ]);
});

test('a fleet holding one connection per session warns of nothing, however many sessions', () => {
  const sessions = Array.from({ length: 70 }, (_, index) => ({ parentId: `p${index}`, herdrConnections: 1 }));
  const lines = herdrConnectionLines(reply(sessions, 70));
  assert.deepEqual(warnings(lines), [], `70 sessions holding one each:\n${lines[0]?.line}`);
  assert.match(lines[0]?.line ?? '', /^ok {4}herdr connections: 70 open across 70 sessions, every one held by a session that is connected$/);
});

test('one session reported twice counts once, so a second adapter connection warns of nothing', () => {
  // A Claude Code session holds one watch of its own pane and its watcher holds one
  // for each child pane, and the daemon's `sessions` reply lists the session once
  // per adapter connection, each with the same count.
  const lines = herdrConnectionLines(reply([{ parentId: 'p1', herdrConnections: 2 }, { parentId: 'p1', herdrConnections: 2 }], 2));
  assert.deepEqual(warnings(lines), [], `one session, two adapter connections:\n${lines[0]?.line}`);
  assert.match(lines[0]?.line ?? '', /2 open across 1 session/);
});

test('connections that no connected session accounts for warn, at the threshold', () => {
  const under = herdrConnectionLines(reply([{ parentId: 'p1', herdrConnections: 2 }], 2 + UNACCOUNTED_CONNECTION_WARN));
  assert.deepEqual(warnings(under), [], `at the threshold:\n${under[0]?.line}`);
  assert.match(under[0]?.line ?? '', new RegExp(`^ok {4}herdr connections: ${2 + UNACCOUNTED_CONNECTION_WARN} open across 1 session, with ${UNACCOUNTED_CONNECTION_WARN} behind no connected session$`));
  const over = herdrConnectionLines(reply([{ parentId: 'p1', herdrConnections: 2 }], 2 + UNACCOUNTED_CONNECTION_WARN + 1));
  assert.match(over[0]?.line ?? '', new RegExp(`^warn {2}herdr connections: ${3 + UNACCOUNTED_CONNECTION_WARN} open, ${UNACCOUNTED_CONNECTION_WARN + 1} of them behind no connected session, past ${UNACCOUNTED_CONNECTION_WARN}: a watcher outlived its session \\(issue #407\\)$`));
});

test('connections a daemon holds while no session is connected warn by name', () => {
  const lines = herdrConnectionLines(reply([], 20));
  assert.match(lines[0]?.line ?? '', /^warn {2}herdr connections: 20 open, 20 of them behind no connected session, past 8: a watcher outlived its session/);
});

test('a session past the per-session threshold warns, naming the number and the leak it may be', () => {
  const count = SESSION_CONNECTION_WARN + 1;
  const lines = herdrConnectionLines(reply([{ parentId: 'p1', herdrConnections: count }], count));
  assert.match(lines.map((entry) => entry.line).join('\n'), /warn {2}session p1 holds 9 open herdr connections, past 8: its watcher may be leaking/);
  assert.deepEqual(warnings(lines).length, 1, 'the total stays ok when its one session accounts for it');
});

test('a daemon that holds nothing says so once', () => {
  assert.deepEqual(herdrConnectionLines(reply([], 0)).map((entry) => entry.line), ['ok    herdr connections: none open']);
});
