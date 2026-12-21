// Tier 1: a plain report on a subscribe that only updates the child list, and
// an answer that only the daemon serving the parent may settle (issue #819).
//
// A subscription with `drain: false` used to send nothing, so a serving daemon
// that connected for a child-list update was never handed a report that waits.
// A plain report is harmless twice, because its receipt makes it apply once, so
// the quiet subscribe hands over plain reports and no one-shot request. And an
// answer, a refusal or an acceptance, settles only from a daemon that says it
// serves the parent: one from a daemon that says nothing, or says it serves
// another, leaves the entry waiting for the daemon that serves the parent.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { RELAY_SCHEMA, listForwards, readRelayRecord, saveForward, saveRelayRecord, type RelayRecord } from '../../src/core/relay-records.ts';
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

function inHomeRelay(childId: string): RelayRecord | undefined {
  return readRelayRecord(childId);
}

function record(childId: string): RelayRecord {
  return { schema: RELAY_SCHEMA, childId, name: `child-${childId}`, kind: 'claude', parentId: PARENT, registeredAt: new Date().toISOString() };
}

/** Collect the frames one subscription is sent, and answer as it likes. */
function collector(options: { owns?: string[]; drain?: boolean } = {}) {
  const sent: RelayReport[] = [];
  return {
    sent,
    subscriber: { parentIds: new Set([PARENT]), ...(options.owns ? { owns: new Set(options.owns) } : {}), protocol: 6, ...(options.drain === false ? { drain: false } : {}), send: (report: RelayReport) => sent.push(report) },
  };
}

/** A report is kept and handed over before the caller reads what it was sent. */
async function handed(outbox: RelayOutbox, childId: string, text = 'a report'): Promise<{ pending: Promise<string>; receipt: () => string }> {
  const pending = outbox.report(record(childId), 'done', text);
  let receipt = '';
  for (let turn = 0; turn < 100 && !receipt; turn += 1) {
    await delay(2);
    receipt = listForwards()[0]?.receipt ?? '';
  }
  assert.ok(receipt, 'the report was kept');
  return { pending, receipt: () => receipt };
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
    // A long wait, because every answer below is one this test gives.
    const outbox = new RelayOutbox({ ackWaitMs: 60_000 });
    const legacy = collector();
    outbox.subscribe(legacy.subscriber);
    const { pending, receipt } = await handed(outbox, 'c1', 'first');

    // A daemon from before the owner field: its subscribe and its refusal say nothing, so the entry waits.
    outbox.ack(receipt(), 'the old machine holds no such child', undefined, undefined, legacy.subscriber);
    assert.equal(listForwards().length, 1, 'an ownerless refusal leaves the entry waiting');

    // A newer daemon that says it serves no parent: its refusal waits too.
    const stale = collector({ owns: [] });
    outbox.subscribe(stale.subscriber);
    outbox.ack(receipt(), 'the old machine holds no such child', undefined, false, stale.subscriber);
    assert.equal(listForwards().length, 1, 'a refusal from a daemon that serves no parent leaves the entry waiting');

    // The daemon that serves the parent refuses for good.
    const owner = collector({ owns: [PARENT] });
    outbox.subscribe(owner.subscriber);
    outbox.ack(receipt(), 'the owner holds no such child', undefined, true, owner.subscriber);
    assert.equal(listForwards()[0]?.refused, 'the owner holds no such child');
    // The child's call answered the held answers with a wait, not a refusal.
    assert.match(await pending, /refused|has not acknowledged/, 'the call ends when the owner answers');
  });
});

test('a stale acceptance waits for the daemon that serves the parent', async () => {
  await withHome(async () => {
    const outbox = new RelayOutbox({ ackWaitMs: 60_000 });
    const stale = collector({ owns: [] });
    outbox.subscribe(stale.subscriber);
    const { pending, receipt } = await handed(outbox, 'c1', 'once');

    // The machine the parent left takes the report into a registry that no longer serves it: the child still waits.
    outbox.ack(receipt(), undefined, undefined, false, stale.subscriber);
    assert.equal(listForwards().length, 1, 'the stale acceptance does not settle the call');

    // The daemon that serves the parent takes it, and the child's call settles.
    const owner = collector({ owns: [PARENT] });
    outbox.subscribe(owner.subscriber);
    outbox.ack(receipt(), undefined, undefined, true, owner.subscriber);
    assert.match(await pending, /Reported done to the parent on another machine/);
    assert.deepEqual(listForwards(), []);
  });
});

// A depth request a child forwards for its own child needs a parent's daemon that answers it, a refusal included (issue #843).
const FORWARD = { request: 'dq-forward1', levels: 2, ceiling: 3, reason: 'child-c1 asks on behalf of g1: two reviewers', onBehalfOf: { name: 'g1', depth: 2, reason: 'two reviewers' } };

test('a forwarded depth request goes only to a daemon that takes it, and an older one is refused by name', () =>
  withHome(() => {
    const refusedHere: string[] = [];
    const outbox = new RelayOutbox({ forwardRefused: (entry, refusal) => refusedHere.push(`${entry.depthRequest?.request}: ${refusal}`) });
    const older = collector();
    outbox.subscribe(older.subscriber);
    assert.throws(() => outbox.depthRequest(record('c1'), FORWARD), /predates relay-report\.depthForward, which came with bellwether 0\.1\.39/);
    assert.equal(listForwards().length, 0, 'nothing waits for a daemon that cannot answer it');
    assert.equal(older.sent.length, 0);

    const newer = collector();
    outbox.subscribe({ ...newer.subscriber, takes: new Set(['relay-report.depthForward']) });
    assert.equal(outbox.depthRequest(record('c1'), FORWARD), true, 'a daemon that takes it took it now');
    assert.equal(newer.sent.length, 1);
    assert.equal(older.sent.length, 0, 'the older daemon is not handed the forward');
    assert.equal(newer.sent[0]?.depthRequest?.onBehalfOf?.name, 'g1');
    assert.deepEqual(refusedHere, []);
  }));

test('a forward kept while no daemon was connected is refused at the subscribe of one that cannot answer it', () =>
  withHome(() => {
    const refusedHere: string[] = [];
    const outbox = new RelayOutbox({ forwardRefused: (entry, refusal) => refusedHere.push(`${entry.depthRequest?.request}: ${refusal}`) });
    assert.equal(outbox.depthRequest(record('c1'), FORWARD), false, 'kept for a daemon not connected now');
    const older = collector();
    outbox.subscribe(older.subscriber);
    assert.equal(older.sent.length, 0);
    assert.equal(refusedHere.length, 1);
    assert.match(refusedHere[0] ?? '', /^dq-forward1: the daemon of parent claude-code-moved-parent predates relay-report\.depthForward/);
    assert.ok(listForwards()[0]?.refused, 'the entry stays, refused, and is not sent again');
  }));

test('a daemon that does not own the parent refuses no forward, which waits for the owner (issues #819, #843)', () =>
  withHome(() => {
    const refusedHere: string[] = [];
    const outbox = new RelayOutbox({ forwardRefused: (entry, refusal) => refusedHere.push(`${entry.depthRequest?.request}: ${refusal}`) });
    assert.equal(outbox.depthRequest(record('c1'), FORWARD), false, 'kept for a daemon not connected now');
    const stranger = collector({ owns: [] });
    outbox.subscribe(stranger.subscriber);
    assert.deepEqual(refusedHere, [], 'a daemon that serves another parent says nothing about this one');
    assert.equal(stranger.sent.length, 0, 'and is not handed a forward it cannot answer');
    assert.equal(outbox.depthRequest(record('c1'), FORWARD), false, 'a second ask with the same id while a non-owner listens neither throws nor sends');
    assert.equal(listForwards().length, 1, 'the same request id waits once');
    assert.ok(!listForwards()[0]?.refused);

    const owner = collector({ owns: [PARENT] });
    outbox.subscribe({ ...owner.subscriber, takes: new Set(['relay-report.depthForward']) });
    assert.equal(owner.sent.length, 1, 'the daemon that owns the parent takes the forward');
    assert.equal(owner.sent[0]?.depthRequest?.request, 'dq-forward1');
  }));

/** What a far child's restart request carries (issue #880). */
const RESTART = { via: 'example-router', nudge: 'Carry on.' as string | false };

test('a restart request from another machine goes only to a daemon that takes it, and an older one is refused by name', () =>
  withHome(async () => {
    saveRelayRecord(record('c1'));
    const outbox = new RelayOutbox({ ackWaitMs: 30 });
    const older = collector({ owns: [PARENT] });
    outbox.subscribe(older.subscriber);
    await assert.rejects(outbox.restart(record('c1'), RESTART), /predates relay-report\.restart, which came with bellwether 0\.1\.44/);
    assert.equal(listForwards().length, 0, 'nothing waits for a daemon that cannot take it');
    assert.equal(older.sent.length, 0, 'and it is never handed the request');
    assert.equal(inHomeRelay('c1')?.restartRequest, undefined, 'nothing waits on the child machine');

    const newer = collector({ owns: [PARENT] });
    outbox.subscribe({ ...newer.subscriber, takes: new Set(['relay-report.restart']) });
    const pending = outbox.restart(record('c1'), RESTART);
    await delay(20);
    const sent = newer.sent[0];
    assert.ok(sent?.restart, 'the daemon that takes it is handed the request');
    assert.deepEqual(sent?.restart, RESTART);
    const receipt = sent.receipt;
    assert.equal(inHomeRelay('c1')?.restartRequest?.receipt, receipt, 'the child machine keeps the request on its relay record');
    outbox.ack(receipt, undefined, 'Restart requested for child-c1 (child c1).', true, newer.subscriber);
    assert.match(await pending, /Restart requested for child-c1/);
    assert.deepEqual(listForwards(), [], 'the request is gone once acknowledged');
    assert.equal(inHomeRelay('c1')?.restartRequest, undefined, 'and its relay record says nothing waits');
  }));

test('a restart request kept while no daemon was connected is refused at the subscribe of a parent daemon that cannot take it', () =>
  withHome(async () => {
    saveRelayRecord(record('c1'));
    saveRelayRecord(record('c2'));
    // A short wait, because the call answers at once with the request kept.
    const outbox = new RelayOutbox({ ackWaitMs: 30 });
    const answer = await outbox.restart(record('c1'), RESTART);
    assert.match(answer, /That daemon is not connected to this machine now/);
    assert.equal(listForwards().length, 1, 'kept on disk');
    const older = collector({ owns: [PARENT] });
    outbox.subscribe(older.subscriber);
    assert.equal(older.sent.length, 0, 'an older daemon never receives it');
    assert.match(listForwards()[0]?.refused ?? '', /^the daemon of parent claude-code-moved-parent predates relay-report\.restart, which came with bellwether 0\.1\.44/);
    assert.match(inHomeRelay('c1')?.restartRequest?.refused ?? '', /predates relay-report\.restart/);

    // A daemon that serves another parent says nothing about this one, and the request waits for the owner.
    const outbox2 = new RelayOutbox({ ackWaitMs: 30 });
    await outbox2.restart(record('c2'), RESTART);
    const stranger = collector({ owns: [] });
    outbox2.subscribe(stranger.subscriber);
    assert.equal(stranger.sent.length, 0);
    assert.equal(listForwards().find((entry) => entry.childId === 'c2')?.refused, undefined, 'a non-owner does not refuse it');
  }));
