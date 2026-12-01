// Tier 1: the doctor lines about watches (docs/design/watch-plugins.md, "Life cycle").
import assert from 'node:assert/strict';
import test from 'node:test';
import { watchRecord } from '../../src/core/store/conformance.ts';
import { watchLines } from '../../src/core/watch-report.ts';
import type { ParentRecord } from '../../src/core/types.ts';

const NOW = Date.parse('2026-01-03T00:00:00.000Z');

test('one line per watch, and a fail line for one that fails or stalled', () => {
  const lines = watchLines({
    watches: [
      { record: watchRecord('w_ok', { watchState: 'running', lastEventAt: '2026-01-02T23:50:00.000Z' }), unread: 2 },
      { record: watchRecord('w_bad', { watchState: 'failing', watchStateReason: 'it exited five times', pluginRestarts: 5 }), unread: 0 },
    ],
    parents: [],
    connected: new Set(['pi-session-owner']),
    now: NOW,
  });
  assert.deepEqual(lines, [
    'ok    watch: watch-w_ok (w_ok) of pi-session-owner, plugin example-plugin, running, last event 10 min ago, 2 unread, 0 restarts',
    'fail  watch: watch-w_bad (w_bad) of pi-session-owner, plugin example-plugin, failing (it exited five times), last event none, 0 unread, 5 restarts',
  ]);
});

test('an owner away for a day gets a warn line, and a machine with no service unit gets one', () => {
  const parent = { id: 'pi-session-owner', disconnectedAt: '2026-01-01T12:00:00.000Z', children: [] } as unknown as ParentRecord;
  const lines = watchLines({ watches: [{ record: watchRecord('w_1', { watchState: 'running' }), unread: 7 }], parents: [parent], connected: new Set(), serviceUnit: false, now: NOW });
  assert.match(lines[1] ?? '', /^warn  watch: the owner of watch-w_1 \(w_1\) has been away since 2026-01-01T12:00:00.000Z, with 7 unread\./);
  assert.match(lines[2] ?? '', /^warn  watch: 1 watch on this machine, and no service manager starts the daemon/);
  assert.equal(watchLines({ watches: [{ record: watchRecord('w_1', { watchState: 'running' }), unread: 0 }], parents: [parent], connected: new Set(['pi-session-owner']), serviceUnit: true, now: NOW }).length, 1, 'a connected owner and a unit say nothing more');
});
