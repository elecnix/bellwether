// Tier 1: the shared wait (issue #481). A case that waits for an event takes
// its deadline from the per-test timeout the suite runs under, not from a
// number of its own. A loaded runner then stretches the wait with the test,
// and a wait that does run out still names what it waited for before the
// runner ends the test.
import assert from 'node:assert/strict';
import test from 'node:test';
import { until, waitBudgetMs } from '../fixtures/until.ts';

function withTimeout(t: test.TestContext, value: string | undefined): void {
  const previous = process.env['BELLWETHER_TEST_TIMEOUT_MS'];
  if (value === undefined) delete process.env['BELLWETHER_TEST_TIMEOUT_MS'];
  else process.env['BELLWETHER_TEST_TIMEOUT_MS'] = value;
  t.after(() => {
    if (previous === undefined) delete process.env['BELLWETHER_TEST_TIMEOUT_MS'];
    else process.env['BELLWETHER_TEST_TIMEOUT_MS'] = previous;
  });
}

test('a wait gets half the per-test timeout the runner names', (t) => {
  withTimeout(t, '120000');
  assert.equal(waitBudgetMs(), 60_000);
});

test('a file run without the runner waits half the suite default, 120 s', (t) => {
  withTimeout(t, undefined);
  assert.equal(waitBudgetMs(), 60_000);
});

test('a timeout that is not a positive number gets the default', (t) => {
  withTimeout(t, 'later');
  assert.equal(waitBudgetMs(), 60_000);
});

test('a wait that outlasts a loaded runner by far more than 3 s still sees its event', async (t) => {
  withTimeout(t, '20000');
  let seen = false;
  setTimeout(() => (seen = true), 3_500);
  await until('the event', () => seen);
  assert.equal(seen, true);
});

test('a wait that runs out names what it waited for and how long', async (t) => {
  withTimeout(t, '200');
  const started = Date.now();
  await assert.rejects(until('the event', () => false), /timed out after 100 ms waiting for the event/);
  assert.ok(Date.now() - started < 2_000);
});
