// Tier 1: `waitForTurnEnd` and a cancel that arrives while it reads the pane.
// The wait subscribes first, then reads the status, because herdr does not
// replay what it sent into that gap. A cancel during the read used to reject a
// promise the wait had not awaited yet: the daemon's default handler ends the
// process on an unhandled rejection, and that process hosts every session
// (issue #405).
import assert from 'node:assert/strict';
import test from 'node:test';
import type { HerdrClient, Subscription } from '../../src/core/herdr-client.ts';
import { waitForTurnEnd } from '../../src/core/restart.ts';

const PANE = 'w1:p3';

/** A subscription that stays open until the test ends, and reports nothing. */
function quietSubscription(): Subscription {
  return { close: () => {}, closed: new Promise<void>(() => {}) };
}

test('a cancel during the opening snapshot read leaves no unhandled rejection', async () => {
  const abort = new AbortController();
  let release: (value: unknown) => void = () => {};
  const snapshot = new Promise<unknown>((resolve) => {
    release = resolve;
  });
  const client = {
    subscribe: async (): Promise<Subscription> => quietSubscription(),
    request: (method: string): Promise<unknown> => {
      if (method !== 'agent.get') return Promise.reject(new Error(`the test did not expect ${method}`));
      return snapshot;
    },
  } as unknown as HerdrClient;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const wait = waitForTurnEnd(client, 'worker', { paneId: PANE }, { timeoutMs: 5_000, signal: abort.signal });
    // The subscription is open and the status read is in flight, which is the
    // window a parent's cancel arrives in.
    await new Promise((resolve) => setTimeout(resolve, 20));
    abort.abort();
    // The read answers idle after the cancel: the wait returns from its fast
    // path without ever awaiting the promise the cancel rejected.
    release({ agent: { agent_status: 'idle' } });
    assert.equal(await wait, undefined, 'a pane already idle is no wait at all');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, [], 'the cancelled wait never reached the process as an unhandled rejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('a cancel after the wait settled takes no second answer', async () => {
  const abort = new AbortController();
  const client = {
    subscribe: async (): Promise<Subscription> => quietSubscription(),
    request: async (): Promise<unknown> => ({ agent: { agent_status: 'idle' } }),
  } as unknown as HerdrClient;
  assert.equal(await waitForTurnEnd(client, 'worker', { paneId: PANE }, { timeoutMs: 5_000, signal: abort.signal }), undefined);
  // The listener stays registered until the wait's finally block ran, so this
  // reaches it when that block is late. It must not reject a settled wait.
  abort.abort();
  await new Promise((resolve) => setTimeout(resolve, 10));
});
