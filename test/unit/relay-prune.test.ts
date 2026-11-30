// Tier 1: the relay record verdict, which decides whether a machine may remove
// a record for a child whose parent's daemon runs elsewhere (issue #428). Each
// case is one fact about the record, with the proof that keeps or removes it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RELAY_RECORD_IDLE_MS, pruneRelayRecords, relayForwardLines, relayRecordVerdict, type RelayRecordFacts } from '../../src/core/relay-prune.ts';
import { RELAY_SCHEMA, readRelayRecord, saveRelayRecord, type RelayRecord } from '../../src/core/relay-records.ts';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const RECENT = new Date(NOW - 60 * 60_000).toISOString();
const OLD = new Date(NOW - 31 * 24 * 60 * 60_000).toISOString();

function record(extra: Partial<RelayRecord> = {}): RelayRecord {
  return { schema: RELAY_SCHEMA, childId: 'aaaa1111', name: 'far-child', kind: 'claude', parentId: 'claude-code-parent', cwd: '/work/one', registeredAt: RECENT, lastForwardedAt: RECENT, ...extra };
}

function facts(extra: Partial<RelayRecordFacts> = {}): RelayRecordFacts {
  return { record: record(), connected: false, paneLive: false, runningHere: false, linked: false, forwardWaiting: false, now: NOW, ...extra };
}

test('a parent that listed its children without this one is proof, whatever a herdr agent matches', () => {
  const verdict = relayRecordVerdict(facts({ listed: ['bbbb2222'], listedAt: RECENT, runningHere: true }));
  assert.equal(verdict.prune, true);
  assert.match(verdict.reason, /no longer names it/);
});

test('a list older than the record says nothing about it, and a list newer than it decides', () => {
  const written = record({ registeredAt: new Date(NOW - 1_000).toISOString() });
  const older = relayRecordVerdict(facts({ record: written, listed: ['bbbb2222'], listedAt: new Date(NOW - 60_000).toISOString() }));
  assert.equal(older.prune, false);
  assert.match(older.reason, /list predates the record/);
  const newer = relayRecordVerdict(facts({ record: written, listed: ['bbbb2222'], listedAt: new Date(NOW).toISOString() }));
  assert.equal(newer.prune, true);
});

test('a parent that listed this child keeps its record', () => {
  const verdict = relayRecordVerdict(facts({ listed: ['aaaa1111'], listedAt: RECENT, runningHere: false }));
  assert.equal(verdict.prune, false);
  assert.match(verdict.reason, /still names it/);
});

test('a parent that never listed anything keeps a record an agent here matches, and removes one past the bound that nothing matches', () => {
  assert.equal(relayRecordVerdict(facts({ runningHere: true, record: record({ registeredAt: OLD, lastForwardedAt: OLD }) })).prune, false);
  const gone = relayRecordVerdict(facts({ runningHere: false, record: record({ registeredAt: OLD, lastForwardedAt: OLD }) }));
  assert.equal(gone.prune, true);
  assert.match(gone.reason, /quiet for 31 days/);
});

test('a record inside the bound stays when no parent ever spoke', () => {
  const verdict = relayRecordVerdict(facts({ record: record({ registeredAt: RECENT, lastForwardedAt: undefined }) }));
  assert.equal(verdict.prune, false);
  assert.match(verdict.reason, new RegExp(`of the ${Math.round(RELAY_RECORD_IDLE_MS / (24 * 60 * 60_000))} days`));
});

test("an adopted record stays while an agent runs in the pane and session it names, even when its parent's list leaves it out", () => {
  const facts: RelayRecordFacts = { record: record({ adopted: true, paneId: 'w2:p3', session: 'sess-1', cwd: undefined, registeredAt: OLD, lastForwardedAt: OLD }), connected: false, paneLive: true, runningHere: false, linked: false, forwardWaiting: false, now: NOW };
  assert.equal(relayRecordVerdict({ ...facts, listed: ['bbbb2222'], listedAt: RECENT }).prune, false);
});

test('an adopted record whose agent is gone goes by the age, not by a list that never named it', () => {
  const gone = { adopted: true, paneId: 'w2:p3', session: 'sess-1', registeredAt: OLD, lastForwardedAt: OLD };
  assert.equal(relayRecordVerdict(facts({ record: record(gone), paneLive: false, listed: ['bbbb2222'] })).prune, true);
  const waiting = { adopted: true, paneId: 'w2:p3', session: 'sess-1', registeredAt: RECENT, lastForwardedAt: RECENT };
  assert.equal(relayRecordVerdict(facts({ record: record(waiting), paneLive: false, listed: ['bbbb2222'] })).prune, false);
  assert.equal(relayRecordVerdict(facts({ record: record(gone), paneLive: undefined, listed: ['bbbb2222'] })).prune, false);
});

test("a record that names no pane still goes by its parent's list", () => {
  const facts: RelayRecordFacts = { record: record({ registeredAt: OLD, lastForwardedAt: OLD }), connected: false, paneLive: false, runningHere: true, linked: false, forwardWaiting: false, listed: ['bbbb2222'], listedAt: RECENT, now: NOW };
  assert.equal(relayRecordVerdict(facts).prune, true);
});

test('a herdr that could not be asked is no proof that a child stopped', () => {
  assert.equal(relayRecordVerdict(facts({ runningHere: undefined, record: record({ registeredAt: OLD, lastForwardedAt: OLD }) })).prune, false);
});

test('reports that have not reached the parent keep the record, and so do the requests', () => {
  for (const extra of [
    { unforwarded: 2 },
    { retireRequest: { at: RECENT, receipt: 'r1' } },
    { teleportRequest: { at: RECENT, receipt: 'r1' } },
    { messages: [{ id: 'm1', text: 'hello', from: 'Bellwether', at: RECENT }] },
  ] satisfies Partial<RelayRecord>[]) {
    const verdict = relayRecordVerdict(facts({ record: record({ registeredAt: OLD, lastForwardedAt: OLD, ...extra }), listed: ['bbbb2222'] }));
    assert.equal(verdict.prune, false, JSON.stringify(extra));
  }
  assert.equal(relayRecordVerdict(facts({ forwardWaiting: true, listed: ['bbbb2222'] })).prune, false);
});

test('a connected adapter keeps the record, and so does a freed pair whose link still runs', () => {
  assert.equal(relayRecordVerdict(facts({ connected: true, listed: ['bbbb2222'] })).prune, false);
  const freed = record({ freed: { at: RECENT, by: 'claude-code-parent' }, registeredAt: OLD, lastForwardedAt: OLD });
  const linked = relayRecordVerdict(facts({ record: freed, linked: true, listed: ['bbbb2222'] }));
  assert.equal(linked.prune, false);
  assert.match(linked.reason, /freed pair/);
  // Without the link, the parent's list says nothing about a freed child, so the age decides.
  assert.equal(relayRecordVerdict(facts({ record: freed, linked: false, listed: ['bbbb2222'] })).prune, true);
  assert.equal(relayRecordVerdict(facts({ record: { ...freed, lastForwardedAt: RECENT, registeredAt: RECENT }, linked: false })).prune, false);
});

test('doctor names each record that holds a report this machine never handed over, with its age', () => {
  const lines = relayForwardLines([record({ registeredAt: OLD, unforwarded: 2 }), record({ childId: 'bbbb2222' })], NOW);
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? '', /^warn {2}relay: far-child \(child aaaa1111\) of parent claude-code-parent on another machine holds 2 reports this daemon has not handed over, registered 31 days ago\./);
});

test('the pass removes only the records its verdict clears, and writes one line each naming the child, its parent and the proof', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-relay-prune-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  try {
    saveRelayRecord(record({ childId: 'aaaa1111', registeredAt: OLD, lastForwardedAt: OLD }));
    saveRelayRecord(record({ childId: 'bbbb2222', registeredAt: OLD, lastForwardedAt: OLD, unforwarded: 1 }));
    const lines: string[] = [];
    const removed = pruneRelayRecords({ connected: new Set(), agents: [], linked: () => false, log: (line) => lines.push(line), now: () => NOW });
    assert.deepEqual(removed.map((entry) => entry.childId), ['aaaa1111']);
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? '', /^relay record aaaa1111 of parent claude-code-parent removed: no daemon of its parent ever said what its registry holds, and it has been quiet for 31 days$/);
    assert.ok(readRelayRecord('bbbb2222'), 'a record holding a report that never reached its parent stays');
  } finally {
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
