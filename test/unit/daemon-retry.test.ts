// Tier 1: how a client that keeps reaching a daemon spaces its attempts, and
// what it says while none answers. A harness can start its Bellwether adapter
// before the daemon that serves it, and a client that gave up on its one
// attempt answered "connection refused" for the rest of the session's life.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CALL_WAIT_MS, REACH_BASE_MS, REACH_CAP_MS, REACH_FOR_MS, reachDelay } from '../../src/daemon/client.ts';

test('a retry waits a quarter of a second, then doubles to a ten-second cap', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(reachDelay), [250, 500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000]);
  assert.equal(reachDelay(0), REACH_BASE_MS, 'an attempt count of zero still waits the first delay');
  assert.equal(reachDelay(100), REACH_CAP_MS, 'the cap holds however far the count grows');
});

test('the bound and the call wait are long enough to outlast a slow start and short enough to answer', () => {
  assert.equal(REACH_FOR_MS, 5 * 60_000, 'the background retries stop after five minutes');
  assert.equal(CALL_WAIT_MS, 5_000, 'a call waits five seconds for a connection before it answers with the outage');
  assert.ok(CALL_WAIT_MS < REACH_FOR_MS, 'a call never waits out the whole retry budget');
});
