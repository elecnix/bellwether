// Tier 1: a plain report on a subscribe that only updates the child list, and
// a refusal that only the daemon serving the parent may give (issue #819).
//
// A subscription with `drain: false` used to send nothing, so a serving daemon
// that connected for a child-list update was never handed a report that waits.
// A plain report is harmless twice, because its receipt makes it apply once, so
// the quiet subscribe hands over plain reports and no one-shot request. And a
// refusal counts only from a daemon that says it serves the parent: one from a
// daemon that says nothing, or says it serves another, leaves the entry waiting.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RELAY_SCHEMA, listForwards, saveForward, type RelayRecord } from '../../src/core/relay-records.ts';
import type { RelayReport } from '../../src/daemon/protocol.ts';
import { RelayOutbox } from '../../src/daemon/relay.ts';

const PARENT = 'claude-code-moved-parent';

function withHome<T>(fn: () => T | Promise<T>): Promise<T> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-outbox-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (previous === undefined) delete process.env['BELLWETHER_HOME'];
      else process.env['BELLWETHER_HOME'] = previous;
      fs.rmSync(home, { recursive: true, force: true });
    });
}

function record(childId: string): RelayRecord {
  return { schema: RELAY_SCHEMA, childId, name: `child-${childId}`, kind: 'claude', parentId: PARENT, registeredAt: new Date().toISOString() };
}

/** Collect the frames one subscription is sent. */
function collector(options: { owns?: string[]; drain?: boolean } = {}) {
  const sent: RelayReport[] = [];
  return {
    sent,
    subscriber: { parentIds: new Set([PARENT]), ...(options.owns ? { owns: new Set(options.owns) } : {}), protocol: 6, ...(options.drain === false ? { drain: false } : {}), send: (report: RelayReport) => sent.push(report) },
  };
}

test('a child-list update hands over a plain report that waits, and no one-shot request', async () => {
  await withHome(() => {
    const outbox = new RelayOutbox({ ackWaitMs: 30 });
    saveForward({ receipt: 'rp-819outbox000001', childId: 'c1', parentId: PARENT, status: 'done', text: 'plain', at: new Date().toISOString() });
    saveForward({ receipt: 'rp-819outbox000002', childId: 'c1', parentId: PARENT, status: 'needs-input', text: 'a freeing', at: new Date().toISOString(), free: { reason: 'work is safe' } });
    const quiet = collector({ owns: [PARENT], drain: false });
    outbox.subscribe(quiet.subscriber);
    assert.deepEqual(quiet.sent.map((report) => report.text), ['plain'], 'the plain report goes and the freeing request waits for a drain');

    // The owner takes the entry the quiet subscribe handed it.
    outbox.ack('rp-819outbox000001', undefined, undefined, true, quiet.subscriber);
    assert.deepEqual(listForwards().map((entry) => entry.receipt), ['rp-819outbox000002'], 'the plain report is gone and the request stays');
  });
});

test('a refusal counts only from a daemon that says it serves the parent', async () => {
  await withHome(async () => {
    const outbox = new RelayOutbox({ ackWaitMs: 20 });
    const legacy = collector();
    outbox.subscribe(legacy.subscriber);

    // A daemon from before the owner field: its subscribe and its refusal say nothing.
    const first = outbox.report(record('c1'), 'done', 'first');
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(legacy.sent.length, 1);
    outbox.ack(legacy.sent[0]!.receipt, 'the old machine holds no such child', undefined, undefined, legacy.subscriber);
    assert.match(await first, /has not acknowledged it yet/, 'the refusal does not reach the child');
    assert.equal(listForwards().length, 1, 'the entry waits for the daemon that serves the parent');

    // A newer daemon that says it serves no parent: its refusal waits too.
    const stale = collector({ owns: [] });
    outbox.subscribe(stale.subscriber);
    outbox.ack(legacy.sent[0]!.receipt, 'the old machine holds no such child', undefined, false, stale.subscriber);
    assert.equal(listForwards().length, 1, 'the entry still waits');

    // The daemon that serves the parent refuses for good.
    const owner = collector({ owns: [PARENT] });
    outbox.subscribe(owner.subscriber);
    outbox.ack(legacy.sent[0]!.receipt, 'the owner holds no such child', undefined, true, owner.subscriber);
    assert.equal(listForwards()[0]?.refused, 'the owner holds no such child');
  });
});

test('an acceptance still settles from any daemon', async () => {
  await withHome(async () => {
    const outbox = new RelayOutbox({ ackWaitMs: 20 });
    const legacy = collector();
    outbox.subscribe(legacy.subscriber);
    const pending = outbox.report(record('c1'), 'done', 'once');
    await new Promise((resolve) => setTimeout(resolve, 5));
    outbox.ack(legacy.sent[0]!.receipt, undefined, undefined, undefined, legacy.subscriber);
    assert.match(await pending, /Reported done to the parent on another machine/);
    assert.deepEqual(listForwards(), []);
  });
});
