// The inactivity notice repeats while a child stays quiet, each gap twice the
// last, and from fifteen minutes on a repeat waits to ride with the parent's
// next other event, or for fifteen minutes at most. The classifier runs on a
// fake clock, and the release rule is a pure function of the pending entries.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_LIMITS, advance, initialState, seedFor, type ClassifierState, type Observation, type SettleLimits } from '../../src/core/classifier.ts';
import { INACTIVE_BATCH_AFTER_MS, INACTIVE_BATCH_WAIT_MS, MAX_INACTIVE_MS, batchedNotice, inactiveDueAfter, releasable } from '../../src/core/inactivity.ts';
import type { ChildEventKind, ChildRecord, OutboxEntry } from '../../src/core/types.ts';

const MINUTE = 60_000;

type Event = { at: number; event: ChildEventKind; notices?: number };

/** Step a fake clock one second at a time, repeating the status unless `observed` names an observation for that second. */
function run(limits: SettleLimits, to: number, start: ClassifierState, observed: Record<number, Observation> = {}, from = 0): { state: ClassifierState; events: Event[]; inactive: number[] } {
  let state = start;
  const events: Event[] = [];
  for (let now = from; now <= to; now += 1_000) {
    const result = advance(state, observed[now] ?? { status: state.status }, now, limits);
    state = result.state;
    if (result.event) events.push({ at: now, event: result.event, notices: state.inactiveNotices });
  }
  return { state, events, inactive: events.filter((entry) => entry.event === 'inactive').map((entry) => entry.at / MINUTE) };
}

const FIVE = { ...DEFAULT_LIMITS, inactiveMs: 5 * MINUTE };

test('an idle child that finished its turn is not news, however quiet it stays', () => {
  const { inactive } = run(FIVE, 60 * MINUTE, initialState('idle', 0));
  assert.deepEqual(inactive, []);
});

test('a child on a machine that answers nothing reaches its parent, though it rests at its prompt', () => {
  const { inactive } = run(FIVE, 20 * MINUTE, initialState('idle', 0), { [5 * MINUTE]: { status: 'idle', unreachable: true } });
  assert.deepEqual(inactive, [5], 'the silence belongs to the link, so the parent hears it');
});

test('a blocked child keeps hearing, since nobody has answered it', () => {
  const { inactive } = run({ ...FIVE, blockedMs: 3_000 }, 45 * MINUTE, initialState('blocked', 0));
  assert.deepEqual(inactive, [5, 10, 20, 40]);
});

test('a child that stays quiet hears again at doubling gaps: 5, 10, 20, 40 and 80 minutes', () => {
  // A working child whose stuck threshold is far away: only the inactivity clock speaks.
  const { events, inactive } = run({ ...FIVE, stuckMs: 1_000 * MINUTE }, 90 * MINUTE, initialState('working', 0));
  assert.deepEqual(inactive, [5, 10, 20, 40, 80]);
  assert.deepEqual(events.map((entry) => entry.notices), [1, 2, 3, 4, 5], 'each notice counts its place in the quiet spell');
});

test('the gap between two notices stops growing at a day', () => {
  assert.equal(inactiveDueAfter(5 * MINUTE, 0), 5 * MINUTE);
  assert.equal(inactiveDueAfter(5 * MINUTE, 1), 10 * MINUTE);
  assert.equal(inactiveDueAfter(5 * MINUTE, 3), 40 * MINUTE);
  // The gap is the difference of two cumulative dues, and it reaches the day
  // once the doubling passes it: notice 24 is where 5 minutes doubled 23
  // times, about 97 days, first comes within a day of the one before.
  const gap = (notices: number): number => inactiveDueAfter(5 * MINUTE, notices) - inactiveDueAfter(5 * MINUTE, notices - 1);
  assert.ok(5 * 2 ** 22 * MINUTE > MAX_INACTIVE_MS, 'the doubling would outrun the cap');
  assert.equal(gap(23), MAX_INACTIVE_MS, 'and the cumulative time holds it to a day');
  assert.equal(gap(40), MAX_INACTIVE_MS);
  assert.equal(inactiveDueAfter(MAX_INACTIVE_MS, 2), 3 * MAX_INACTIVE_MS);
});

test('activity starts a new spell, whose first notice comes at the threshold again', () => {
  // Quiet at 5, 10 and 20; busy at 25 starts over, so the next comes at 30,
  // then 35, then 45 and 55 as the gaps double.
  const { inactive } = run({ ...FIVE, stuckMs: 100 * MINUTE }, 60 * MINUTE, initialState('working', 0), { [25 * MINUTE]: { status: 'working', busy: true } });
  assert.deepEqual(inactive, [5, 10, 20, 30, 35, 45]);
});

test('a stuck event stands in for the inactive notice due at the same moment', () => {
  // A child herdr has no status for: stuck at ten minutes, which is also when the second notice is due.
  const { events } = run({ ...FIVE, stuckMs: 10 * MINUTE }, 45 * MINUTE, initialState('unknown', 0));
  assert.deepEqual(
    events.map((entry) => `${entry.event}@${entry.at / MINUTE}`),
    ['inactive@5', 'stuck@10', 'inactive@20', 'inactive@40'],
  );
});

function quietRecord(fields: Partial<ChildRecord>): ChildRecord {
  return {
    id: 'c',
    name: 'c',
    kind: 'pi',
    harness: 'pi',
    host: 'local',
    paneId: 'w1:p1',
    startedAt: new Date(0).toISOString(),
    lastStatus: 'unknown',
    statusChangedAt: new Date(0).toISOString(),
    lastBusyAt: new Date(0).toISOString(),
    inactiveMs: 5 * MINUTE,
    inactiveNotifiedFor: new Date(0).toISOString(),
    depth: 1,
    ...fields,
  } as ChildRecord;
}

test('a daemon that starts again goes on from the count the record kept', () => {
  // Notices one and two went out at 5 and 10 before the restart, so the third is due at 20.
  const kept = run(FIVE, 45 * MINUTE, seedFor(quietRecord({ inactiveNotices: 2 }), 12 * MINUTE), {}, 12 * MINUTE);
  assert.deepEqual(kept.inactive, [20, 40], 'notices one and two went out before the restart, and the third is at 20');

  // A record from before the count existed had sent the one notice it knew.
  const legacy = run(FIVE, 45 * MINUTE, seedFor(quietRecord({}), 6 * MINUTE), {}, 6 * MINUTE);
  assert.deepEqual(legacy.inactive, [20, 40]);
});

test('a notice due once the child has been quiet fifteen minutes is batched, and an earlier one is not', () => {
  assert.equal(INACTIVE_BATCH_AFTER_MS, 15 * MINUTE);
  assert.equal(INACTIVE_BATCH_WAIT_MS, 15 * MINUTE);
  assert.equal(batchedNotice(5 * MINUTE), false, 'the parent hears at five minutes as it asked');
  assert.equal(batchedNotice(10 * MINUTE), false);
  assert.equal(batchedNotice(15 * MINUTE), true);
  assert.equal(batchedNotice(20 * MINUTE), true, 'the threshold itself may be a long one');
  assert.equal(batchedNotice(MAX_INACTIVE_MS), true);
});

function entry(receipt: string, fields: Partial<OutboxEntry> = {}): OutboxEntry {
  return { receipt, childId: receipt, name: receipt, kind: 'pi', paneId: 'w1:p1', event: 'inactive', text: 'quiet', at: new Date(0).toISOString(), read: false, ...fields };
}

test('a batched notice rides with a fresh event, or goes out when its wait ends', () => {
  const until = new Date(15 * MINUTE).toISOString();
  const held = entry('held', { batchedUntil: until });
  const fresh = entry('fresh', { event: 'report' });
  const now = 5 * MINUTE;

  assert.deepEqual(releasable([held], now, new Set()), [], 'alone, it waits');
  assert.deepEqual(releasable([held, fresh], now, new Set()).map((e) => e.receipt), ['held', 'fresh'], 'it rides with an event the parent has not had yet');
  assert.deepEqual(releasable([held, fresh], now, new Set(['fresh'])).map((e) => e.receipt), ['fresh'], 'an event already handed over starts no new alert, so nothing rides on it');
  assert.deepEqual(releasable([held], 15 * MINUTE, new Set()).map((e) => e.receipt), ['held'], 'the wait ends at its time');
  assert.deepEqual(releasable([held], now, new Set(['held'])).map((e) => e.receipt), ['held'], 'once released, it stays released');
  assert.deepEqual(releasable([fresh], now, new Set()).map((e) => e.receipt), ['fresh'], 'an unbatched entry is never held');
});
