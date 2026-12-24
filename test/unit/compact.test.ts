// Tier 1: the compaction request and the proof it settles on (agent_compact).
// A request moves through the requests family's phases: recorded, waiting on
// the turn, taken once by the act, then answered only by a new boundary in the
// transcript or stalled with the reason. A second take is refused, so one
// request compacts at most once. The helpers read the transcript past the byte
// offset taken when the act started, and refuse bad instructions and nudges
// before anything is recorded.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  COMPACT_ACT_BOUND_MS,
  RESTART_DEFER_MS,
  compactAnswered,
  compactArmed,
  compactDisarmed,
  compactEnding,
  compactInFlight,
  compactOrphaned,
  compactPhase,
  compactRequested,
  compactStalled,
  compactTold,
  compactTaken,
  relayRequestAnswered,
  relayRequestSaved,
  type CompactAsk,
} from '../../src/core/requests.ts';
import { boundariesSince, checkCompactNudge, checkInstructions, compactNamed, COMPACT_NUDGE, CompactRefused, transcriptBytes } from '../../src/core/compact.ts';
import type { ChildRecord, CompactRequestRecord } from '../../src/core/types.ts';
import type { RelayRecord } from '../../src/core/relay-records.ts';

const T0 = Date.parse('2026-12-23T10:00:00.000Z');
const at = (ms: number): string => new Date(T0 + ms).toISOString();
const bound = (ms = RESTART_DEFER_MS) => ({ paneId: 'w1:p1', until: at(ms) });

type Holder = Pick<ChildRecord, 'compactRequest' | 'compactStalled' | 'compactedAt' | 'compactTell'>;

function holder(): Holder {
  return {};
}

function asked(ask: Partial<CompactAsk> = {}): Holder {
  const entry = holder();
  assert.ok(compactRequested(entry, { at: at(0), by: 'self', ...ask }, bound()));
  return entry;
}

test('a record that never asked is in no phase', () => {
  assert.equal(compactPhase(holder()), 'none');
  assert.equal(compactInFlight(holder(), 'worker', 'session p'), undefined);
  assert.equal(compactOrphaned(holder(), T0), undefined);
});

test('compact: requested, armed, disarmed, taken, answered and stalled move along the machine', () => {
  const entry = asked();
  assert.equal(compactPhase(entry), 'waiting');
  assert.equal(compactPhase({ compactRequest: (entry.compactRequest as CompactRequestRecord) }), 'waiting');
  // A second request while one waits is refused and writes nothing.
  assert.equal(compactRequested(entry, { at: at(1000), by: 'self' }, bound()), false);
  assert.equal(entry.compactRequest?.at, at(0));
  // A daemon that stops mid-wait leaves the request with no wait for the next one.
  assert.ok(compactDisarmed(entry));
  assert.equal(compactPhase(entry), 'requested');
  assert.equal(compactOrphaned(entry, T0 + RESTART_DEFER_MS + 1), at(RESTART_DEFER_MS));
  assert.ok(compactArmed(entry, bound(120_000)));
  assert.equal(compactPhase(entry), 'waiting');
  assert.ok(compactTaken(entry, 'w1:p1', T0 + 5000));
  assert.equal(compactPhase(entry), 'acted');
  assert.equal(entry.compactRequest?.takenAt, at(5000));
  assert.equal(entry.compactRequest?.wait?.until, at(5000 + COMPACT_ACT_BOUND_MS));
  // One request compacts at most once: a second take is refused, and the act never re-arms.
  assert.equal(compactTaken(entry, 'w1:p1', T0 + 6000), false);
  assert.equal(compactArmed(entry, bound(300_000)), false);
  assert.ok(compactAnswered(entry, at(9000)));
  assert.equal(compactPhase(entry), 'answered');
  assert.equal(entry.compactedAt, at(9000));
  assert.equal(entry.compactRequest, undefined);
});

test('compact: a stall keeps the reason and the request it came from, and a parent is told once', () => {
  const entry = holder();
  assert.ok(compactRequested(entry, { at: at(0), by: 'parent' }, bound()));
  assert.ok(compactTaken(entry, 'w1:p1', T0 + 1000));
  assert.ok(compactStalled(entry, { outcome: 'not-run', reason: 'a draft sits in its input box' }, undefined, at(2000)));
  assert.equal(compactPhase(entry), 'stalled');
  assert.deepEqual(entry.compactStalled, { at: at(2000), requestedAt: at(0), paneId: 'w1:p1', reason: 'a draft sits in its input box', outcome: 'not-run' });
  assert.equal(entry.compactTell?.requestedAt, at(0));
  assert.match(entry.compactTell?.text ?? '', /did not run: a draft sits in its input box/);
  assert.ok(compactTold(entry));
  assert.equal(entry.compactTell, undefined);
  assert.equal(compactTold(entry), false);
  // A new request clears the stall.
  assert.ok(compactRequested(entry, { at: at(3000), instructions: 'keep the plan' }, bound()));
  assert.equal(compactPhase(entry), 'waiting');
  assert.equal(entry.compactRequest?.instructions, 'keep the plan');
  assert.equal(entry.compactStalled, undefined);
});

test('compact: an unknown result never reads as not run, and a stall an older daemon wrote reads as it told it', () => {
  const entry = asked({ by: 'parent' });
  assert.ok(compactTaken(entry, 'w1:p1', T0));
  assert.ok(compactStalled(entry, { outcome: 'unknown', reason: 'the answer was lost.' }, undefined, at(2000)));
  assert.equal(compactPhase(entry), 'stalled');
  assert.equal(entry.compactStalled?.outcome, 'unknown');
  assert.match(entry.compactTell?.text ?? '', /has an unknown result: the answer was lost\. The session may have compacted/);
  assert.doesNotMatch(entry.compactTell?.text ?? '', /did not run/);
  assert.equal(compactEnding('It', { reason: 'a draft' }, 'other'), 'It did not run: a draft');
});

test('compact: a request in flight carries its bound for doctor and the prune', () => {
  const entry = asked({ by: 'parent' });
  const item = compactInFlight(entry, 'worker (child c1 of p)', 'session p');
  assert.equal(item?.kind, 'compact');
  assert.equal(item?.phase, 'waiting');
  assert.equal(item?.until, at(RESTART_DEFER_MS));
  assert.match(item?.owner ?? '', /waiting for pane w1:p1 to end its turn/);
  assert.equal(compactOrphaned(entry, T0 + RESTART_DEFER_MS), at(RESTART_DEFER_MS));
  const taken = holder();
  assert.ok(compactRequested(taken, { at: at(0) }, bound()));
  assert.ok(compactTaken(taken, 'w1:p1', T0));
  assert.equal(compactInFlight(taken, 'w', 'session p')?.until, at(COMPACT_ACT_BOUND_MS));
  assert.equal(compactOrphaned(taken, T0 + 1000), undefined);
});

test('compact: the relay record keeps a far child\'s request until the parent\'s daemon answers it', () => {
  const record = { schema: 1, childId: 'c1', name: 'worker', kind: 'claude', parentId: 'p', registeredAt: at(0) } as unknown as RelayRecord;
  relayRequestSaved(record, 'compactRequest', { at: at(0), receipt: 'r1' });
  assert.deepEqual(record.compactRequest, { at: at(0), receipt: 'r1' });
  relayRequestAnswered(record, 'compactRequest', 'r2', 'wrong receipt');
  assert.equal(record.compactRequest?.receipt, 'r1', 'another receipt leaves it');
  relayRequestAnswered(record, 'compactRequest', 'r1', 'the parent predates it');
  assert.equal(record.compactRequest?.refused, 'the parent predates it');
  relayRequestAnswered(record, 'compactRequest', 'r1');
  assert.equal(record.compactRequest, undefined);
});

test('compact: the nudge and the instructions are checked before anything is recorded', () => {
  assert.equal(checkCompactNudge(undefined, undefined), COMPACT_NUDGE);
  assert.equal(checkCompactNudge(true, 'carry on'), 'carry on');
  assert.equal(checkCompactNudge(false, undefined), false);
  assert.throws(() => checkCompactNudge(false, 'carry on'), CompactRefused);
  assert.throws(() => checkCompactNudge(undefined, '  '), CompactRefused);
  assert.throws(() => checkCompactNudge('yes', undefined), CompactRefused);
  assert.equal(checkInstructions(undefined), undefined);
  assert.equal(checkInstructions('  '), undefined);
  assert.equal(checkInstructions(' keep the plan '), 'keep the plan');
  assert.throws(() => checkInstructions(42), CompactRefused);
  assert.throws(() => checkInstructions('two\nlines'), CompactRefused);
  // Anything a terminal reads as a key press would reach the pane with the line.
  for (const control of ['\u0003', '\u001b[2J', '\t', '\u007f', '\u2028']) assert.throws(() => checkInstructions(`keep ${control} it`), CompactRefused);
  assert.throws(() => checkInstructions('x'.repeat(4001)), CompactRefused);
  assert.deepEqual(compactNamed({}), {});
  assert.deepEqual(compactNamed({ target: 'worker' }), { target: 'worker' });
  assert.deepEqual(compactNamed({ child: 'worker', instructions: 'keep it' }), { target: 'worker' });
  assert.throws(() => compactNamed({ child: 'a', target: 'b' }), CompactRefused);
  assert.throws(() => compactNamed({ target: '' }), CompactRefused);
  assert.throws(() => compactNamed({ via: 'r' }), CompactRefused);
});

test('compact: the proof is a boundary line past the offset the act took', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-compact-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sess.jsonl');
  const boundary = /"subtype"\s*:\s*"compact_boundary"/;
  const old = `${JSON.stringify({ type: 'system', subtype: 'compact_boundary' })}\n${JSON.stringify({ type: 'user', text: 'hi' })}\n`;
  fs.writeFileSync(file, old);
  const offset = transcriptBytes(file) as number;
  assert.equal(boundariesSince(file, offset, boundary), 0, 'an old boundary before the offset does not count');
  fs.appendFileSync(file, `${JSON.stringify({ type: 'system', subtype: 'compact_boundary' })}\n`);
  assert.equal(boundariesSince(file, offset, boundary), 1);
  fs.appendFileSync(file, `${JSON.stringify({ type: 'assistant', text: 'escaped \\"subtype\\": \\"compact_boundary\\" in text' })}\n`);
  assert.equal(boundariesSince(file, offset, boundary), 1, 'text that merely names the subtype is not a boundary');
  // A transcript replaced by a shorter one is read from its start.
  fs.writeFileSync(file, `${JSON.stringify({ type: 'system', subtype: 'compact_boundary' })}\n`);
  assert.equal(boundariesSince(file, offset, boundary), 1);
  assert.equal(boundariesSince(path.join(dir, 'missing.jsonl'), 0, boundary), undefined);
  assert.equal(transcriptBytes(path.join(dir, 'missing.jsonl')), undefined);
});
