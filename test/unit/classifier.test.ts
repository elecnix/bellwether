// The classifier turns herdr states into child events, each with a settle time.
// It is a pure function of state, clock and observation, so every case here is
// driven by a hand-picked clock and nothing waits on a timer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_LIMITS, advance, initialState, isReady, markReported, seedFor } from '../../src/core/classifier.ts';
import type { ChildRecord } from '../../src/core/types.ts';

const limits = { ...DEFAULT_LIMITS };

test('an idle child that goes busy inside the settle sends no event', () => {
  const ready = advance(initialState('working', 0), { status: 'idle', completionSeq: 1 }, 0, limits);
  assert.equal(ready.event, undefined);
  assert.equal(advance(ready.state, { status: 'idle', completionSeq: 1 }, limits.idleMs - 1, limits).event, undefined);

  const busy = advance(ready.state, { status: 'working', busy: true }, limits.idleMs - 1, limits);
  assert.equal(busy.event, undefined);

  const nextTurn = advance(busy.state, { status: 'idle', completionSeq: 2 }, limits.idleMs, limits);
  assert.equal(nextTurn.event, undefined);
});

test('an idle child that stays idle past the settle fires once', () => {
  const ready = advance(initialState('working', 0), { status: 'idle', completionSeq: 1 }, 0, limits).state;

  const fired = advance(ready, { status: 'idle', completionSeq: 1 }, limits.idleMs, limits);
  assert.equal(fired.event, 'idle');

  // The same finished turn does not fire a second time.
  assert.equal(advance(fired.state, { status: 'idle', completionSeq: 1 }, limits.idleMs * 3, limits).event, undefined);
});

test('a blocked child reports its dialog once, after its own settle', () => {
  const blocked = advance(initialState('working', 0), { status: 'blocked' }, 0, limits).state;
  assert.equal(advance(blocked, { status: 'blocked' }, limits.blockedMs - 1, limits).event, undefined);

  const fired = advance(blocked, { status: 'blocked' }, limits.blockedMs, limits);
  assert.equal(fired.event, 'blocked');

  // It stays blocked until someone answers, and the dialog is reported once.
  assert.equal(advance(fired.state, { status: 'blocked' }, limits.blockedMs * 4, limits).event, undefined);
});

test('a child herdr reports working is never stuck, however long it stays quiet', () => {
  // herdr says it is working, so the child is mid-turn. The inactivity notice
  // is what reaches its parent, and stuck no longer speaks for a live turn
  // (2026-12-07: a stuck event interrupted a child that was mid-turn).
  const quiet = advance(initialState('working', 0), { status: 'working' }, limits.stuckMs, limits);
  assert.notEqual(quiet.event, 'stuck');
  assert.notEqual(advance(quiet.state, { status: 'working' }, limits.stuckMs * 4, limits).event, 'stuck');
});

test('a child herdr has no status for fires stuck once per quiet period, and growth keeps it off', () => {
  const fired = advance(initialState('unknown', 0), { status: 'unknown' }, limits.stuckMs, limits);
  assert.equal(fired.event, 'stuck');
  // The inactive notice is a separate event and may fire in this quiet stretch;
  // this test is about stuck, which must not fire a second time.
  assert.notEqual(advance(fired.state, { status: 'unknown' }, limits.stuckMs * 2, limits).event, 'stuck');

  // A transcript that grew since the last look is activity, so the clock restarts.
  const grew = advance(fired.state, { status: 'unknown', busy: true }, limits.stuckMs * 2, limits);
  assert.equal(grew.event, undefined);
  assert.equal(advance(grew.state, { status: 'unknown' }, limits.stuckMs * 3, limits).event, 'stuck');
});

test('a state seeded from the record keeps the quiet the record already measured (#592)', () => {
  // The watcher seeds every child from its registry record, so a seeded clock
  // that starts at now would mean stuck never fires for a child first seen
  // through one. The inactivity clock already starts from the record's activity.
  const now = Date.parse('2026-12-02T15:30:00.000Z');
  const at = new Date(now - 11 * 60_000).toISOString();
  const child = { id: 'c1', name: 'kid', kind: 'codex', paneId: 'w1:p1', lastStatus: 'unknown' as const, statusChangedAt: at, lastBusyAt: at, startedAt: at, depth: 1 } as ChildRecord;
  const state = seedFor(child, now, {});
  assert.equal(state.lastBusyAt, Date.parse(at), 'the seeded quiet starts where the record left it');
  assert.equal(advance(state, { status: 'unknown' }, now + 10_000, limits).event, 'stuck');
});

test('a working child inside a tool call is not stuck, and the inactivity notice still reaches its parent (#592)', () => {
  // An inactivity threshold longer than the stuck one: the notice still comes
  // at the stuck threshold, because stuck no longer speaks for this child.
  const quiet = { ...limits, stuckMs: 2 * 60_000, inactiveMs: 10 * 60_000 };
  const early = advance(initialState('working', 0), { status: 'working', inCall: true }, quiet.stuckMs - 1, quiet);
  assert.equal(early.event, undefined, 'the quiet is the command\'s');
  const due = advance(early.state, { status: 'working', inCall: true }, quiet.stuckMs, quiet);
  assert.equal(due.event, 'inactive', 'the notice comes at the stuck threshold');
  const held = advance(due.state, { status: 'working', inCall: true }, quiet.stuckMs * 1.5, quiet);
  assert.equal(held.event, undefined, 'the next notice keeps the gap, from the start of the call the child is in');
  assert.equal(advance(held.state, { status: 'working', inCall: true }, quiet.stuckMs * 2, quiet).event, 'inactive', 'the next notice, one stuck gap after the first, is at the fourth');
});

test('a child whose call returned is stuck once it goes quiet again (#592)', () => {
  const quiet = { ...limits, stuckMs: 2 * 60_000 };
  const inside = advance(initialState('unknown', 0), { status: 'unknown', inCall: true }, quiet.stuckMs, quiet).state;
  // The result lands: the transcript grows, which is movement.
  const landed = advance(inside, { status: 'unknown', busy: true }, quiet.stuckMs + 1_000, quiet).state;
  assert.equal(advance(landed, { status: 'unknown' }, quiet.stuckMs * 2, quiet).event, undefined, 'still inside the threshold');
  assert.equal(advance(landed, { status: 'unknown' }, quiet.stuckMs * 2 + 1_000, quiet).event, 'stuck');
});

test('a new completionSeq opens a fresh turn', () => {
  const ready = advance(initialState('working', 0), { status: 'idle', completionSeq: 1 }, 0, limits).state;
  const first = advance(ready, { status: 'idle', completionSeq: 1 }, limits.idleMs, limits);
  assert.equal(first.event, 'idle');

  const second = advance(first.state, { status: 'idle', completionSeq: 2 }, limits.idleMs + 1, limits);
  assert.equal(second.event, undefined);
  assert.equal(advance(second.state, { status: 'idle', completionSeq: 2 }, limits.idleMs * 2 + 1, limits).event, 'idle');
});

test('a report for the turn suppresses that turn idle event', () => {
  const ready = advance(initialState('working', 0), { status: 'idle', completionSeq: 1 }, 0, limits).state;
  const reported = markReported(ready, 10);
  assert.equal(advance(reported, { status: 'idle', completionSeq: 1 }, limits.idleMs * 2, limits).event, undefined);
});

test('a final report made while its turn runs covers that turn once it ends', () => {
  const working = advance(initialState('working', 0), { status: 'working', completionSeq: 4 }, 0, limits).state;
  const reported = markReported(working, 5);
  assert.equal(reported.reportPending, true);
  const ended = advance(reported, { status: 'idle', completionSeq: 5 }, 10, limits);
  assert.equal(ended.state.reportedFor, 5);
  assert.equal(ended.state.reportPending, undefined);
  assert.equal(advance(ended.state, { status: 'idle', completionSeq: 5 }, 10 + limits.idleMs * 2, limits).event, undefined);
  // The next turn is news again.
  const next = advance(advance(ended.state, { status: 'working', completionSeq: 5 }, 20 + limits.idleMs * 2, limits).state, { status: 'idle', completionSeq: 6 }, 30 + limits.idleMs * 2, limits).state;
  assert.equal(advance(next, { status: 'idle', completionSeq: 6 }, 30 + limits.idleMs * 4, limits).event, 'idle');
});

test('a progress report covers no turn, so the turn still ends in one idle event', () => {
  const working = advance(initialState('working', 0), { status: 'working', completionSeq: 4 }, 0, limits).state;
  const reported = markReported(working, 5, false);
  assert.equal(reported.reportPending, undefined);
  const ended = advance(reported, { status: 'idle', completionSeq: 5 }, 10, limits).state;
  assert.equal(advance(ended, { status: 'idle', completionSeq: 5 }, 10 + limits.idleMs, limits).event, 'idle');
});

test('a child seeded from its record does not announce the turn the parent already heard about', () => {
  const at = new Date(0).toISOString();
  const child: ChildRecord = { id: 'c1', name: 'c1', kind: 'pi', harness: 'pi', paneId: 'w1:p1', host: 'local', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, completionSeq: 9, turnNotified: { paneId: 'w1:p1', seq: 9 } };
  const seeded = seedFor(child, 0);
  assert.equal(advance(seeded, { status: 'idle', completionSeq: 9 }, limits.idleMs * 2, limits).event, undefined);
  // A turn that ended while no watcher ran is still news.
  assert.equal(advance(seedFor({ ...child, completionSeq: 10 }, 0), { status: 'idle', completionSeq: 10 }, limits.idleMs * 2, limits).event, 'idle');
  // A notified turn from another pane means the parent heard every turn
  // before this pane, so a crossing announces nothing (issue #271).
  assert.equal(advance(seedFor({ ...child, turnNotified: { paneId: 'w1:p0', seq: 9 } }, 0), { status: 'idle', completionSeq: 9 }, limits.idleMs * 2, limits).event, undefined);
});

const crossed = (extra: Partial<ChildRecord> = {}): ChildRecord => {
  const at = new Date(0).toISOString();
  // The child ran turn 949 in w1:p6, the parent heard it, and a crossing gave it w1:p8.
  return { id: 'c1', name: 'c1', kind: 'claude', harness: 'claude-code', paneId: 'w1:p8', host: 'local', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, completionSeq: 949, turnNotified: { paneId: 'w1:p6', seq: 949 }, ...extra };
};

test('a child in a pane it crossed into announces neither the old turn nor a settled screen before it works there (issue #271)', () => {
  let state = seedFor(crossed(), 0);
  assert.equal(state.fresh, true);
  // The old pane's number is not this pane's: the record's 949 is ignored.
  assert.equal(state.completionSeq, undefined);
  for (const [at, observation] of [
    [limits.idleMs * 2, { status: 'idle' as const }],
    [limits.idleMs * 4, { status: 'unknown' as const }],
    [limits.idleMs * 6, { status: 'done' as const }],
    // herdr numbers the resumed screen as done, though no turn ran here.
    [limits.idleMs * 8, { status: 'done' as const, completionSeq: 960 }],
    [limits.idleMs * 20, { status: 'done' as const, completionSeq: 960 }],
  ] as const) {
    const step = advance(state, observation, at, limits);
    assert.equal(step.event, undefined, `${JSON.stringify(observation)} at ${at}`);
    state = step.state;
  }
  // The child works, and the turn that ends is the first news from this pane.
  state = advance(state, { status: 'working', completionSeq: 960 }, limits.idleMs * 21, limits).state;
  assert.equal(state.fresh, undefined);
  state = advance(state, { status: 'done', completionSeq: 961 }, limits.idleMs * 22, limits).state;
  const fired = advance(state, { status: 'done', completionSeq: 961 }, limits.idleMs * 23, limits);
  assert.equal(fired.event, 'idle');
  assert.equal(advance(fired.state, { status: 'done', completionSeq: 961 }, limits.idleMs * 40, limits).event, undefined);
});

test('a crossed pane on a harness herdr does not number counts the first turn there once (issue #271)', () => {
  let state = seedFor(crossed({ completionSeq: undefined }), 0);
  state = advance(state, { status: 'idle' }, limits.idleMs * 3, limits).state;
  state = advance(state, { status: 'working' }, limits.idleMs * 4, limits).state;
  state = advance(state, { status: 'idle' }, limits.idleMs * 5, limits).state;
  const fired = advance(state, { status: 'idle' }, limits.idleMs * 6, limits);
  assert.equal(fired.event, 'idle');
  assert.equal(advance(fired.state, { status: 'idle' }, limits.idleMs * 30, limits).event, undefined);
});

test('a baseline on the record keeps a crossed pane quiet across a new seed, and one that worked counts its next turn (issue #271)', () => {
  const quiet = seedFor(crossed({ turnBaseline: { paneId: 'w1:p8', seq: 960 }, completionSeq: 960, completionPane: 'w1:p8' }), 0);
  assert.equal(advance(quiet, { status: 'done', completionSeq: 960 }, limits.idleMs * 5, limits).event, undefined);
  const worked = seedFor(crossed({ lastStatus: 'working', turnBaseline: { paneId: 'w1:p8', seq: 960, worked: true }, completionSeq: 960, completionPane: 'w1:p8' }), 0);
  assert.ok(!worked.fresh, 'a child that worked here counts its next turn');
  const ended = advance(worked, { status: 'done', completionSeq: 961 }, limits.idleMs, limits).state;
  assert.equal(advance(ended, { status: 'done', completionSeq: 961 }, limits.idleMs * 3, limits).event, 'idle');
});

test('a turn the classifier counted keeps its one idle event when herdr numbers it later in the same ready spell (issue #271)', () => {
  let state = advance(initialState('working', 0), { status: 'done' }, 0, limits).state;
  const fired = advance(state, { status: 'done' }, limits.idleMs, limits);
  assert.equal(fired.event, 'idle');
  state = fired.state;
  const numbered = advance(state, { status: 'done', completionSeq: 941 }, limits.idleMs + 10_000, limits);
  assert.equal(numbered.event, undefined, 'the number belongs to the turn already told');
  assert.equal(advance(numbered.state, { status: 'done', completionSeq: 941 }, limits.idleMs * 10 + 10_000, limits).event, undefined);
  // The next turn, numbered by herdr, is news.
  state = advance(numbered.state, { status: 'working', completionSeq: 941 }, limits.idleMs * 11 + 10_000, limits).state;
  state = advance(state, { status: 'done', completionSeq: 942 }, limits.idleMs * 12 + 10_000, limits).state;
  assert.equal(advance(state, { status: 'done', completionSeq: 942 }, limits.idleMs * 13 + 10_000, limits).event, 'idle');
});

test('a number that arrives while a counted turn still settles gives the turn one idle event, not two (issue #271)', () => {
  let state = advance(initialState('working', 0), { status: 'done' }, 0, limits).state;
  state = advance(state, { status: 'done', completionSeq: 941 }, limits.idleMs / 2, limits).state;
  const fired = advance(state, { status: 'done', completionSeq: 941 }, limits.idleMs * 2, limits);
  assert.equal(fired.event, 'idle');
  assert.equal(advance(fired.state, { status: 'done', completionSeq: 941 }, limits.idleMs * 10, limits).event, undefined);
});

test('a status change into idle without a completionSeq still fires', () => {
  const ready = advance(initialState('working', 0), { status: 'idle' }, 0, limits).state;
  assert.equal(advance(ready, { status: 'idle' }, limits.idleMs, limits).event, 'idle');
});

test('isReady treats idle and done the same way', () => {
  assert.equal(isReady('idle'), true);
  assert.equal(isReady('done'), true);
  assert.equal(isReady('working'), false);
  assert.equal(isReady('blocked'), false);
});

test('a child idle on an open prompt reports blocked, not idle', () => {
  // pi's extension dialog leaves herdr reporting idle for the whole wait.
  const ready = advance(initialState('working', 0), { status: 'idle', completionSeq: 1, prompt: 'Share usage totals?' }, 0, limits).state;
  assert.equal(advance(ready, { status: 'idle', completionSeq: 1, prompt: 'Share usage totals?' }, limits.blockedMs - 1, limits).event, undefined);
  const fired = advance(ready, { status: 'idle', completionSeq: 1, prompt: 'Share usage totals?' }, limits.blockedMs, limits);
  assert.equal(fired.event, 'blocked');
  // Past every settle time, the open prompt still owes no idle event.
  assert.equal(advance(fired.state, { status: 'idle', completionSeq: 1, prompt: 'Share usage totals?' }, limits.idleMs * 10, limits).event, undefined);
});

test('a child at its prompt after a finished turn reads idle', () => {
  const ready = advance(initialState('working', 0), { status: 'idle', completionSeq: 1 }, 0, limits).state;
  assert.equal(advance(ready, { status: 'idle', completionSeq: 1 }, limits.idleMs, limits).event, 'idle');
});

test('a child that answers its prompt and works on fires one idle, at the end of the turn', () => {
  const prompt = 'Do you want to proceed?';
  let state = advance(initialState('working', 0), { status: 'working', prompt }, 0, limits).state;
  const blocked = advance(state, { status: 'working', prompt }, limits.blockedMs, limits);
  assert.equal(blocked.event, 'blocked');
  state = blocked.state;

  // The operator answers. The prompt closes, and the child goes on working.
  const events: string[] = [];
  let now = limits.blockedMs + 1;
  for (const observation of [{ status: 'working' as const }, { status: 'working' as const, busy: true }, { status: 'idle' as const, completionSeq: 1 }]) {
    const step = advance(state, observation, now, limits);
    if (step.event) events.push(step.event);
    state = step.state;
    now += 1_000;
  }
  for (let at = now; at < now + limits.idleMs * 3; at += 1_000) {
    const step = advance(state, { status: 'idle', completionSeq: 1 }, at, limits);
    if (step.event) events.push(step.event);
    state = step.state;
  }
  assert.deepEqual(events, ['idle']);
});

test('a dialog named while the child works, then reported idle by herdr, is one block', () => {
  // Claude Code's Notification hook can name a dialog before herdr moves the
  // child from working to idle. The status changes, but the dialog is the same.
  const prompt = 'Claude needs your permission to use Bash';
  let state = advance(initialState('working', 0), { status: 'working', prompt }, 0, limits).state;
  const blocked = advance(state, { status: 'working', prompt }, limits.blockedMs, limits);
  assert.equal(blocked.event, 'blocked');
  state = blocked.state;
  const events: string[] = [];
  for (let at = limits.blockedMs + 1; at < limits.blockedMs + limits.idleMs * 3; at += 1_000) {
    const step = advance(state, { status: 'idle', completionSeq: 1, prompt }, at, limits);
    if (step.event) events.push(step.event);
    state = step.state;
  }
  assert.deepEqual(events, []);
});

test('a prompt that closes on an idle child restarts the idle settle, so answering it is not a finished turn', () => {
  const prompt = 'Share usage totals?';
  // A child first seen idle on a dialog, as a pi child is at its first-run question.
  let state = advance(initialState('unknown', 0), { status: 'idle', prompt }, 0, limits).state;
  const blocked = advance(state, { status: 'idle', prompt }, limits.idleMs * 2, limits);
  assert.equal(blocked.event, 'blocked');
  state = blocked.state;

  // Answered at t; the child starts its task within the settle time.
  const t = limits.idleMs * 3;
  const closed = advance(state, { status: 'idle' }, t, limits);
  assert.equal(closed.event, undefined);
  assert.equal(advance(closed.state, { status: 'idle' }, t + limits.idleMs - 1, limits).event, undefined);
  const working = advance(closed.state, { status: 'working', busy: true }, t + limits.idleMs - 1, limits);
  assert.equal(working.event, undefined);
  // The task ends, and its end is the one idle event.
  const done = advance(working.state, { status: 'idle', completionSeq: 1 }, t + limits.idleMs * 3, limits);
  assert.equal(done.event, undefined);
  const fired = advance(done.state, { status: 'idle', completionSeq: 1 }, t + limits.idleMs * 4, limits);
  assert.equal(fired.event, 'idle');
  assert.equal(advance(fired.state, { status: 'idle', completionSeq: 1 }, t + limits.idleMs * 9, limits).event, undefined);
});

test('an open prompt is not stuck however long it waits', () => {
  const prompt = 'Allow this tool?';
  let state = initialState('working', 0);
  const seen: string[] = [];
  for (let at = 0; at <= limits.stuckMs * 2; at += 60_000) {
    const step = advance(state, { status: 'working', prompt }, at, limits);
    if (step.event) seen.push(step.event);
    state = step.state;
  }
  assert.ok(!seen.includes('stuck'));
  assert.equal(seen.filter((event) => event === 'blocked').length, 1);
});

// Issue #693: the classifier reads a turn's activity from the harness's own
// record. `movedAt` is the last moment the turn produced something, and `call`
// is the call the turn has been inside longest. Neither comes from the screen.
const call = (since: number) => ({ id: 'call-1', tool: 'bash', detail: 'jobs attach 4', since });

test('#512: one call open past the stuck threshold under working raises one stuck, for that call', () => {
  let state = initialState('working', 0);
  for (let now = 0; now < limits.stuckMs; now += 60_000) {
    const step = advance(state, { status: 'working', call: call(0), movedAt: 0 }, now, { ...limits, inactiveMs: limits.stuckMs * 10 });
    assert.equal(step.event, undefined, `nothing before the threshold, at ${now}`);
    state = step.state;
  }
  const fired = advance(state, { status: 'working', call: call(0), movedAt: 0 }, limits.stuckMs, { ...limits, inactiveMs: limits.stuckMs * 10 });
  assert.equal(fired.event, 'stuck');
  assert.equal(fired.state.firedStuckCall, 'call-1');
  // The same call is told once, however long it stays open.
  assert.notEqual(advance(fired.state, { status: 'working', call: call(0), movedAt: 0 }, limits.stuckMs * 5, { ...limits, inactiveMs: limits.stuckMs * 10 }).event, 'stuck');
  // A call told before a restart is not told again.
  const seeded = { ...initialState('working', limits.stuckMs * 2), firedStuckCall: 'call-1' };
  assert.notEqual(advance(seeded, { status: 'working', call: call(0), movedAt: 0 }, limits.stuckMs * 3, limits).event, 'stuck');
});

test('#512: the same call ending before the threshold raises nothing', () => {
  const quiet = { ...limits, inactiveMs: limits.stuckMs * 10 };
  const inside = advance(initialState('working', 0), { status: 'working', call: call(0), movedAt: 0 }, limits.stuckMs - 1, quiet);
  assert.equal(inside.event, undefined);
  const ended = advance(inside.state, { status: 'working', movedAt: limits.stuckMs - 1 }, limits.stuckMs, quiet);
  assert.equal(ended.event, undefined);
  assert.equal(advance(ended.state, { status: 'working', movedAt: limits.stuckMs - 1 }, limits.stuckMs + 60_000, quiet).event, undefined);
});

test('#623: a turn that starts after ten idle minutes is not stuck inside its first threshold', () => {
  const idle = advance(initialState('idle', 0, { completionSeq: 1, reportedFor: 1 }), { status: 'idle', completionSeq: 1 }, 0, limits).state;
  const tenMinutes = 10 * 60_000;
  const started = advance(idle, { status: 'working', completionSeq: 1 }, tenMinutes, limits);
  assert.equal(started.event, undefined);
  assert.equal(started.state.lastBusyAt, tenMinutes, 'the start of a turn resets the activity clock');
  // herdr loses the status inside the turn: the quiet counts from the turn's start, not from before it.
  assert.equal(advance(started.state, { status: 'unknown', completionSeq: 1 }, tenMinutes + limits.stuckMs - 1, limits).event === 'stuck', false);
});

test('#526: a watch that wakes a child after longer than the stuck threshold raises no stuck', () => {
  // The child ended its turn to sleep on its watch: it is idle, and the wake is a new turn.
  const asleep = advance(initialState('done', 0, { completionSeq: 3, reportedFor: 3 }), { status: 'done', completionSeq: 3 }, 0, limits).state;
  const woken = advance(asleep, { status: 'working', completionSeq: 3 }, limits.stuckMs * 3, limits);
  assert.equal(woken.event, undefined);
  assert.notEqual(advance(woken.state, { status: 'working', completionSeq: 3 }, limits.stuckMs * 3 + 1_000, limits).event, 'stuck');
});

test('#584: only what the turn produced moves the clock, so a working child with nothing new reaches inactive', () => {
  const quiet = { ...limits, inactiveMs: 5 * 60_000 };
  let state = initialState('working', 0);
  let event;
  for (let now = 1_000; now <= quiet.inactiveMs; now += 1_000) {
    ({ state, event } = advance(state, { status: 'working', movedAt: 0 }, now, quiet));
    if (event) break;
  }
  assert.equal(event, 'inactive');
  assert.equal(state.lastActivityAt, 0);
});

test('#693: a turn that produced something moves the clock to that moment, not to the look', () => {
  const state = advance(initialState('working', 0), { status: 'working', movedAt: 30_000 }, 90_000, limits).state;
  assert.equal(state.lastBusyAt, 30_000);
  assert.equal(state.lastActivityAt, 30_000);
});
