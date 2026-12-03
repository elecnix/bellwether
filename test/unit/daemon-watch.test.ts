// The machines a watch the daemon owns hears of (issue #595): each other
// machine where this daemon holds a child record, once, as the record names it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyParent } from '../../src/core/registry.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { machinesWithChildren } from '../../src/daemon/watch-service.ts';

function child(id: string, host = 'local'): ChildRecord {
  const at = new Date().toISOString();
  return { id, name: id, kind: 'claude', harness: 'claude-code', paneId: 'w1:p1', host, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1 };
}

test('a watch the daemon owns hears of each other machine with child records, once, and never of this one', () => {
  const first = { ...emptyParent('claude-code', 'example-one', '/example/one'), children: [child('c1', 'local'), child('c2', 'example-far'), child('c3')] };
  const second = { ...emptyParent('pi', 'example-two', '/example/two'), children: [child('c4', 'example-far'), child('c5', 'example-beta')] };
  assert.deepEqual(machinesWithChildren([first, second]), ['example-beta', 'example-far']);
  assert.deepEqual(machinesWithChildren([]), []);
});
