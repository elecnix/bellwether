// Tier 1: what a relay reconnect reuses and how long it waits (issue #528). A
// link to a machine spent nine minutes failing while a fresh `ssh` to the same
// machine answered in a second. A retry must not inherit a control socket,
// whether an earlier attempt's or the operator's, and its backoff stops at a
// minute, because probing a machine that is off costs nothing and a machine
// that came back pays the whole wait.
import assert from 'node:assert/strict';
import test from 'node:test';
import { relayBridgeArgv } from '../../src/core/ssh.ts';
import { RELAY_MAX_DELAY_MS, reconnectDelay } from '../../src/daemon/relay-links.ts';

/** The value each `-o` option takes on an ssh command line. */
function options(argv: string[]): Map<string, string> {
  const found = new Map<string, string>();
  for (let at = 0; at < argv.length - 1; at += 1) {
    if (argv[at] !== '-o') continue;
    const [key, value] = (argv[at + 1] ?? '').split('=');
    if (key) found.set(key, value ?? '');
  }
  return found;
}

test('the relay ssh opens a connection of its own, and never one through a control socket (issue #528)', () => {
  const set = options(relayBridgeArgv('far-box', 15_000));
  assert.equal(set.get('ControlMaster'), 'no', 'it never becomes a master that a later attempt could reuse');
  assert.equal(set.get('ControlPath'), 'none', 'it never joins a socket the operator or an earlier attempt left');
});

test('the reconnect delay doubles from the first, and stops at a minute (issue #528)', () => {
  assert.equal(RELAY_MAX_DELAY_MS, 60_000);
  assert.equal(reconnectDelay(1, 1_000), 1_000);
  assert.equal(reconnectDelay(2, 1_000), 2_000);
  assert.equal(reconnectDelay(6, 1_000), 32_000);
  for (const attempts of [7, 8, 9, 20, 400]) assert.equal(reconnectDelay(attempts, 1_000), 60_000, `attempt ${attempts}`);
  assert.equal(reconnectDelay(3, 1_000, 3_000), 3_000, 'a caller can set a lower cap');
});
