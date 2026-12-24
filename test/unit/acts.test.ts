// Tier 1: what a drain waits for (src/daemon/acts.ts). Every request type has
// a duty, each request that acts is counted, and the count comes back whether
// the act answers or throws.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ActCount, REQUEST_DUTY } from '../../src/daemon/acts.ts';
import { REQUEST_TYPES } from '../../src/daemon/protocol.ts';

test('every request type is classified as an act or not, and the ones a drain must not wait for are named here', () => {
  assert.deepEqual(Object.keys(REQUEST_DUTY).sort(), [...REQUEST_TYPES].sort());
  // A new type that is not an act is added here on purpose, with a look at what it does.
  assert.deepEqual(REQUEST_TYPES.filter((type) => REQUEST_DUTY[type] !== 'act' && REQUEST_DUTY[type] !== 'self').sort(), [
    'ancestry', 'bye', 'compact-ack', 'drain', 'gateway', 'heartbeat', 'hello', 'message-ack', 'observe', 'plugin-hello', 'plugin-tools', 'receipt',
    'relay-ack', 'relay-confirm', 'relay-gateways', 'relay-ping', 'relay-read', 'relay-search-handles', 'relay-status', 'relay-subscribe', 'sessions',
    'tool-result', 'watch', 'watch-ack',
  ]);
  // These two count themselves, once their wait for a session is over.
  assert.deepEqual(REQUEST_TYPES.filter((type) => REQUEST_DUTY[type] === 'self').sort(), ['relay-message', 'relay-message-again']);
});

test('an act is counted until it settles, and the count is released when it throws', async () => {
  const acts = new ActCount();
  let finish: (text: string) => void = () => {};
  const first = acts.acting(() => new Promise<string>((resolve) => (finish = resolve)));
  const second = acts.acting(async () => {
    throw new Error('the act failed');
  });
  assert.equal(acts.running, 2);
  await assert.rejects(second, /the act failed/);
  assert.equal(acts.running, 1, 'the act that threw is released, and the other still runs');
  finish('done');
  assert.equal(await first, 'done');
  assert.equal(acts.running, 0);
  await assert.rejects(acts.acting(() => {
    throw new Error('it threw before it waited');
  }), /before it waited/);
  assert.equal(acts.running, 0);
});
