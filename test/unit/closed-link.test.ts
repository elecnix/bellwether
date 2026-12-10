// Tier 1: the line doctor prints for a relay link the daemon closed because no
// live work needed it (issue #699). The daemon says when and why from its own
// memory, and the last connection and drain stay beside the close.
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeClosedLink } from '../../src/core/link-ending.ts';
import { NO_LIVE_WORK } from '../../src/daemon/relay-links.ts';

test('a closed link says when and why it closed, then when it last connected and drained (issue #699)', () => {
  assert.equal(
    describeClosedLink({ since: '2026-12-10T05:20:00.000Z', closedAt: '2026-12-10T05:20:00.000Z', closedReason: NO_LIVE_WORK, lastConnectedAt: '2026-12-10T05:19:58.000Z', lastDrainAt: '2026-12-10T05:19:59.000Z' }),
    `closed at 2026-12-10T05:20:00.000Z, ${NO_LIVE_WORK}; last connected 2026-12-10T05:19:58.000Z, last drain 2026-12-10T05:19:59.000Z`,
  );
});

test('the reason names each kind of live work the link would stay open for', () => {
  assert.match(NO_LIVE_WORK, /^no live work: /);
  for (const kind of [/child/, /drained/, /peer/, /read/]) assert.match(NO_LIVE_WORK, kind);
});
