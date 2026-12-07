// The inactivity notification, end to end inside the unit tier: a spawn stores
// the threshold on the child record, the record gives the limits, and the
// classifier fires on a fake clock. Nothing waits on a real timer, and no
// herdr is reached. The registry is the file-backed one pointed at a scratch
// home, the same convention the registry and outbox tests use.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import {
  DEFAULT_LIMITS,
  advance,
  initialState,
  limitsFor,
  markReported,
  seedFor,
  type ClassifierState,
  type Observation,
  type SettleLimits,
} from '../../src/core/classifier.ts';
import { DEFAULT_INACTIVE_MS, MAX_INACTIVE_MS, MIN_INACTIVE_MS, resolveInactiveMs } from '../../src/core/inactivity.ts';
import { isSuperseded } from '../../src/core/outbox.ts';
import type { HerdrClient } from '../../src/core/herdr-client.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { runBellwetherTool } from '../../src/integrations/tools.ts';
import type { Watcher } from '../../src/core/watcher.ts';
import type { ChildEventKind, ChildRecord } from '../../src/core/types.ts';
import { typedLaunchStub } from '../fixtures/typed-launch.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-inactivity-'));
process.env['BELLWETHER_HOME'] = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const MINUTE = 60_000;

/** A herdr stand-in that answers only the calls a spawn makes. */
function fakeHerdr(): HerdrClient {
  let tabs = 0;
  const client = {
    ...typedLaunchStub(),
    tabCreate: async () => {
      tabs += 1;
      return { tabId: `tab-${tabs}`, paneId: `w1:p${tabs}` };
    },
    agentList: async () => [],
    tabClose: async () => undefined,
  };
  return client as unknown as HerdrClient;
}

let session = 0;

/** Spawn a child through the real spawn path and read its record back from the registry. */
async function spawnedChild(inactiveMinutes?: number): Promise<ChildRecord> {
  session += 1;
  const parent = saveParent(emptyParent('pi', `inactivity-${session}`, '/work'));
  await spawnChild(fakeHerdr(), parent, { kind: 'pi', name: 'worker', inactiveMinutes });
  const child = readParent(parent.id)?.children[0];
  assert.ok(child, 'the child record is in the registry');
  return child;
}

type Event = { at: number; event: ChildEventKind };

/**
 * Step a fake clock one second at a time. `observed` maps a second to the
 * observation made then; every other second repeats the current status.
 */
function run(
  limits: SettleLimits,
  to: number,
  observed: Record<number, Observation> = {},
  // A child herdr has no status for: the stuck event, which stands in for a
  // notice due at the same moment, speaks only for such a child (2026-12-07).
  start: ClassifierState = initialState('unknown', 0),
  from = 0,
): { state: ClassifierState; events: Event[]; inactive: number[] } {
  let state = start;
  const events: Event[] = [];
  for (let now = from; now <= to; now += 1_000) {
    const observation = observed[now] ?? { status: state.status };
    const result = advance(state, observation, now, limits);
    state = result.state;
    if (result.event) events.push({ at: now, event: result.event });
  }
  return { state, events, inactive: events.filter((entry) => entry.event === 'inactive').map((entry) => entry.at) };
}

test('a child spawned with no value fires inactive at five minutes', async () => {
  const child = await spawnedChild();
  assert.equal(child.inactiveMs, 5 * MINUTE);
  assert.equal(DEFAULT_INACTIVE_MS, 5 * MINUTE);

  const limits = limitsFor(child, DEFAULT_LIMITS);
  const { inactive } = run(limits, 10 * MINUTE);
  assert.deepEqual(inactive, [5 * MINUTE], 'once, at exactly five minutes');
});

test('an explicit override from the spawn sets the threshold on the record', async () => {
  const child = await spawnedChild(2);
  assert.equal(child.inactiveMs, 2 * MINUTE);

  // At two minutes the notices come at 2, then 4, then 8.
  const { inactive } = run(limitsFor(child, DEFAULT_LIMITS), 10 * MINUTE);
  assert.deepEqual(inactive, [2 * MINUTE, 4 * MINUTE, 8 * MINUTE]);
});

test('the spawn tool passes inactive_minutes through to the stored record', async () => {
  session += 1;
  const parent = saveParent(emptyParent('pi', `inactivity-${session}`, '/work'));
  const ctx = { client: fakeHerdr(), parentId: parent.id, watcher: undefined as unknown as Watcher };
  await runBellwetherTool(ctx, 'agent_spawn', { kind: 'pi', name: 'tooled', inactive_minutes: 7 });
  assert.equal(readParent(parent.id)?.children[0]?.inactiveMs, 7 * MINUTE);
});

test('a threshold above twenty-four hours is clamped to twenty-four hours', async () => {
  const child = await spawnedChild(48 * 60);
  assert.equal(child.inactiveMs, MAX_INACTIVE_MS);

  // A day, then two days later: a gap stops growing at the day.
  // A day, then a day later, then a day later again.
  const { inactive } = run(limitsFor(child, DEFAULT_LIMITS), 3 * MAX_INACTIVE_MS);
  assert.deepEqual(inactive, [MAX_INACTIVE_MS, 2 * MAX_INACTIVE_MS, 3 * MAX_INACTIVE_MS]);
});

test('the clamp holds through the spawn tool too', async () => {
  session += 1;
  const parent = saveParent(emptyParent('pi', `inactivity-${session}`, '/work'));
  const ctx = { client: fakeHerdr(), parentId: parent.id, watcher: undefined as unknown as Watcher };
  await runBellwetherTool(ctx, 'agent_spawn', { kind: 'pi', name: 'huge', inactive_minutes: 1_000_000 });
  assert.equal(readParent(parent.id)?.children[0]?.inactiveMs, MAX_INACTIVE_MS);
});

test('no value disables the notification', () => {
  // Zero and negative values would otherwise switch it off or fire on every tick.
  assert.equal(resolveInactiveMs(0), MIN_INACTIVE_MS);
  assert.equal(resolveInactiveMs(-5), MIN_INACTIVE_MS);
  assert.equal(resolveInactiveMs(-Infinity), MIN_INACTIVE_MS);
  // Values that are not numbers fall back to the default rather than to nothing.
  assert.equal(resolveInactiveMs(Number.NaN), DEFAULT_INACTIVE_MS);
  assert.equal(resolveInactiveMs(undefined), DEFAULT_INACTIVE_MS);
  // Infinity is above the range and is clamped to it.
  assert.equal(resolveInactiveMs(Number.POSITIVE_INFINITY), MAX_INACTIVE_MS);
  assert.equal(resolveInactiveMs(1e12), MAX_INACTIVE_MS);
});

test('a zero override still leaves a live notification, at the one-minute floor', async () => {
  const child = await spawnedChild(0);
  assert.equal(child.inactiveMs, MIN_INACTIVE_MS);

  // At one minute, then two minutes after it.
  const { inactive } = run(limitsFor(child, DEFAULT_LIMITS), 3 * MINUTE);
  assert.deepEqual(inactive, [MIN_INACTIVE_MS, 2 * MINUTE]);
});

test('a quiet period repeats at doubling gaps, and a second run over the same spell sends nothing new', () => {
  const limits = { ...DEFAULT_LIMITS, inactiveMs: 2 * MINUTE };
  const { inactive, state } = run(limits, 30 * MINUTE);
  assert.deepEqual(inactive, [2 * MINUTE, 4 * MINUTE, 8 * MINUTE, 16 * MINUTE]);

  // Further ticks with no activity keep the spell's count, so nothing repeats.
  assert.deepEqual(run(limits, 31 * MINUTE, {}, state, 30 * MINUTE).inactive, [], 'a second run over the same quiet period sends nothing');
  assert.deepEqual(run(limits, 40 * MINUTE, {}, state, 30 * MINUTE).inactive, [32 * MINUTE], 'the next gap is twice the one before');
});

test('a blocked child counts as inactive, after its own blocked event', () => {
  const limits = { ...DEFAULT_LIMITS, inactiveMs: 5 * MINUTE };
  // The status change into blocked is itself activity, so the clock starts there.
  const { events, inactive } = run(limits, 20 * MINUTE, { 0: { status: 'blocked' } });
  assert.deepEqual(events.slice(0, 3), [
    { at: 3_000, event: 'blocked' },
    { at: 5 * MINUTE, event: 'inactive' },
    { at: 10 * MINUTE, event: 'inactive' },
  ]);
  assert.deepEqual(inactive, [5 * MINUTE, 10 * MINUTE, 20 * MINUTE], 'a dialog nobody answers reaches its parent again, at doubling gaps');
});

test('any observed activity restarts the clock', () => {
  const limits = { ...DEFAULT_LIMITS, inactiveMs: 5 * MINUTE };

  // Output or a moving transcript.
  const busy = run(limits, 15 * MINUTE, { [4 * MINUTE]: { status: 'working', busy: true } });
  // The first notice comes five minutes after the activity, and the second ten
  // minutes after it: a working child hears through inactivity, since stuck
  // speaks only for a child herdr has no status for (2026-12-07).
  assert.deepEqual(busy.inactive, [9 * MINUTE, 14 * MINUTE], 'the clock restarts at four minutes');

  // A new turn while the child keeps working.
  const turn = run(limits, 15 * MINUTE, { [4 * MINUTE]: { status: 'working', completionSeq: 1 } });
  assert.deepEqual(turn.inactive, [9 * MINUTE, 14 * MINUTE]);
});

test('a report restarts the clock', () => {
  const limits = { ...DEFAULT_LIMITS, inactiveMs: 5 * MINUTE };
  const first = run(limits, 4 * MINUTE);
  assert.deepEqual(first.inactive, []);

  // The child reports at four minutes; markReported starts a new period there,
  // so the first notice is at nine minutes, not at the five minutes the
  // child's first quiet period would have reached.
  const reported = markReported(first.state, 4 * MINUTE);
  const after = run(limits, 15 * MINUTE, {}, reported, 4 * MINUTE);
  assert.deepEqual(after.inactive, [9 * MINUTE]);
});

test('a restart resumes the quiet spell instead of starting a new one', async () => {
  // A record whose last activity was at t=0, whose inactive event already went
  // out for that period, and which was then left alone.
  const child = await spawnedChild(5);
  const restored: ChildRecord = {
    ...child,
    lastBusyAt: new Date(0).toISOString(),
    statusChangedAt: new Date(0).toISOString(),
    inactiveNotifiedFor: new Date(0).toISOString(),
  };
  const limits = limitsFor(restored, DEFAULT_LIMITS);

  const quiet = run(limits, 20 * MINUTE, {}, seedFor(restored, 0));
  assert.deepEqual(quiet.inactive, [20 * MINUTE], 'the notice that already went out is not sent again, and the next comes a threshold later');

  // Activity after the restart opens a new spell, which then fires again.
  const moved = run(limits, 20 * MINUTE, { [6 * MINUTE]: { status: 'working', busy: true } }, seedFor(restored, 0));
  assert.deepEqual(moved.inactive, [11 * MINUTE, 16 * MINUTE]);
});

test('a record that never fired still fires after a restart', async () => {
  const child = await spawnedChild(5);
  const restored: ChildRecord = { ...child, lastBusyAt: new Date(0).toISOString(), statusChangedAt: new Date(0).toISOString() };
  const { inactive } = run(limitsFor(restored, DEFAULT_LIMITS), 10 * MINUTE, {}, seedFor(restored, 0));
  assert.deepEqual(inactive, [5 * MINUTE]);
});

test('the threshold is read from the record, so an older record without one gets the default', () => {
  session += 1;
  const parent = saveParent(emptyParent('pi', `inactivity-${session}`, '/work'));
  const legacy: ChildRecord = {
    id: 'legacy',
    name: 'legacy',
    kind: 'pi',
    harness: 'pi',
    host: 'local',
    paneId: 'w9:p1',
    startedAt: new Date(0).toISOString(),
    lastStatus: 'working',
    statusChangedAt: new Date(0).toISOString(),
    lastBusyAt: new Date(0).toISOString(),
    depth: 1,
  };
  upsertChild(parent.id, legacy);
  const read = readParent(parent.id)?.children[0];
  assert.ok(read);
  assert.deepEqual(run(limitsFor(read, DEFAULT_LIMITS), 6 * MINUTE).inactive, [5 * MINUTE]);
});

test('an unread inactive notice is dropped once the child shows activity after it', () => {
  const writtenAt = new Date(5 * MINUTE).toISOString();
  const entry = { receipt: 'bw-1', childId: 'c', name: 'c', kind: 'pi', paneId: 'w1:p1', event: 'inactive' as const, text: 'quiet', at: writtenAt, read: false };
  const quiet: ChildRecord = { ...restoredChild(), lastBusyAt: new Date(0).toISOString(), statusChangedAt: new Date(0).toISOString() };
  assert.equal(isSuperseded(entry, quiet), false, 'still quiet, so the notice stands');

  const moved: ChildRecord = { ...quiet, lastBusyAt: new Date(6 * MINUTE).toISOString() };
  assert.equal(isSuperseded(entry, moved), true, 'output after the notice drops it');
});

test('a later notice of the same quiet spell stands, though the child has been quiet since before it was made', () => {
  // The spell began at zero and the child has not moved since, so the third
  // notice, made at twenty minutes, is about the same quiet.
  const quiet: ChildRecord = { ...restoredChild(), lastBusyAt: new Date(0).toISOString(), statusChangedAt: new Date(0).toISOString() };
  const third = { receipt: 'bw-3', childId: 'c', name: 'c', kind: 'pi', paneId: 'w1:p1', event: 'inactive' as const, text: 'quiet', at: new Date(20 * MINUTE).toISOString(), inactiveSince: new Date(0).toISOString(), notice: 3, read: false };
  assert.equal(isSuperseded(third, quiet), false, 'the spell it names is still the one the child is in');

  const moved: ChildRecord = { ...quiet, lastBusyAt: new Date(6 * MINUTE).toISOString() };
  assert.equal(isSuperseded(third, moved), true, 'activity after the spell began makes the notice false');
});

function restoredChild(): ChildRecord {
  return {
    id: 'c',
    name: 'c',
    kind: 'pi',
    harness: 'pi',
    host: 'local',
    paneId: 'w1:p1',
    startedAt: new Date(0).toISOString(),
    lastStatus: 'working',
    statusChangedAt: new Date(0).toISOString(),
    lastBusyAt: new Date(0).toISOString(),
    depth: 1,
  };
}
