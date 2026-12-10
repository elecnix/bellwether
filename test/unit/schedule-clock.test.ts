// Tier 1: the daemon's clock over the jobs (docs/design/scheduled-spawns.md,
// "Options for the clock" and "Each tick"). Each case drives an injected clock
// and a scripted action, so a due time, a restart, a jump and two ticks of one
// job meet the code at the moment the design names.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { openStore } from '../../src/core/store/index.ts';
import { addJob, endJob, jobsOf, recordStop } from '../../src/core/schedules.ts';
import type { JobDraft } from '../../src/core/schedule-types.ts';
import { ScheduleClock, TIMER_MAX_SLEEP_MS } from '../../src/daemon/schedule-clock.ts';

const OWNER = 'pi-01a21a27-7c4f-7700-b9d6-5ed4a695d25a';
const AT = Date.parse('2026-12-04T15:00:00.000Z');
const at = (iso: string): number => Date.parse(iso);

function freshStore(): ReturnType<typeof openStore> {
  const dir = fs.mkdtempSync(path.join(process.env['TMPDIR'] ?? '/tmp', 'bellwether-clock-'));
  for (const name of ['parents', 'outbox', 'spool', 'relay', 'watches', 'schedules']) fs.mkdirSync(path.join(dir, name), { recursive: true });
  return openStore(dir);
}

function draft(extra: Partial<JobDraft> = {}): JobDraft {
  return {
    name: 'nightly-triage',
    owner: OWNER,
    schedule: { every: '1h' },
    until: '2026-12-31T23:59:00.000Z',
    spawn: { kind: 'pi', cwd: '/work/main' },
    brief: 'Triage the issues opened since your last tick.',
    retireWhen: 'the issue list holds no untriaged issue',
    tickText: 'Triage what arrived since the last tick.',
    ...extra,
  };
}

/** A clock a case moves by hand. */
function scripted(start: number): { now: () => number; set: (ms: number) => void } {
  let current = start;
  return { now: () => current, set: (ms) => void (current = ms) };
}

test('a due time takes one tick, and the clock sleeps at most a minute', async () => {
  const store = freshStore();
  const job = addJob(store, draft(), AT);
  const clock = scripted(AT);
  const ticks: unknown[] = [];
  const runner = new ScheduleClock({
    store,
    now: clock.now,
    sleep: async () => {},
    act: async (_job, due) => {
      ticks.push(due);
      return 'noop';
    },
  });
  await runner.pass();
  assert.deepEqual(ticks, [], 'nothing is due yet');
  assert.equal(runner.sleepMs(), TIMER_MAX_SLEEP_MS, 'an idle clock waits a minute, so a job another process added is found');
  clock.set(AT + 3_600_000);
  await runner.pass();
  assert.deepEqual(ticks, [{ dueAt: AT + 3_600_000, covers: 1 }]);
  const after = store.job(job.id);
  assert.equal(after?.nextDueAt, '2026-12-04T17:00:00.000Z');
  assert.deepEqual(after?.history.map((entry) => [entry.tick, entry.dueAt, entry.action]), [[1, '2026-12-04T16:00:00.000Z', 'noop']]);
});

test('the clock waits for the earliest due time across jobs, and never longer than a minute', () => {
  const store = freshStore();
  addJob(store, draft({ name: 'hourly' }), AT);
  addJob(store, draft({ name: 'daily', schedule: { cron: '0 7 * * *', zone: 'UTC' } }), AT);
  const runner = new ScheduleClock({ store, now: () => AT, sleep: async () => {} });
  assert.equal(runner.earliestDueAt(), AT + 3_600_000, 'the hourly job comes first');
  assert.equal(runner.sleepMs(), TIMER_MAX_SLEEP_MS);
  const later = new ScheduleClock({ store, now: () => AT + 3_600_000 - 5_000, sleep: async () => {} });
  assert.equal(later.sleepMs(), 5_000, 'a due time five seconds away waits five seconds');
});

test('the timer takes the cap rather than a long sleep, so a suspended machine catches up on its next wake', async () => {
  const store = freshStore();
  addJob(store, draft(), AT);
  const clock = scripted(AT);
  const slept: number[] = [];
  const sleeps = async (ms: number): Promise<void> => void slept.push(ms);
  const runner = new ScheduleClock({ store, now: clock.now, sleep: sleeps });
  let passes = 0;
  await runner.runTimer({ stop: () => (passes += 1) >= 3 });
  assert.deepEqual(slept, [TIMER_MAX_SLEEP_MS, TIMER_MAX_SLEEP_MS], 'each wait is the cap, and three passes give two waits');
});

test('a restart catches up one tick per overdue job, which says how many due times it covers', async () => {
  const store = freshStore();
  const job = addJob(store, draft(), AT);
  // The daemon stops after this job's record says 16:00, and starts again at 20:20.
  store.updateJob(job.id, (record) => ({ ...record, nextDueAt: '2026-12-04T16:00:00.000Z' }));
  const seen: unknown[] = [];
  const runner = new ScheduleClock({ store, now: () => at('2026-12-04T20:20:00Z'), sleep: async () => {}, act: async (_job, due) => (seen.push(due), 'noop') });
  await runner.pass();
  assert.deepEqual(seen, [{ dueAt: at('2026-12-04T16:00:00Z'), covers: 5 }], '16:00, 17:00, 18:00, 19:00 and 20:00 in one tick');
  const after = store.job(job.id);
  assert.deepEqual(after?.history, [{ tick: 1, dueAt: '2026-12-04T16:00:00.000Z', covers: 5, at: '2026-12-04T20:20:00.000Z', action: 'noop' }]);
  assert.equal(after?.coalesced, 4);
  assert.equal(after?.nextDueAt, '2026-12-04T21:00:00.000Z', 'the next due time comes from now, not from the missed one');
});

test('a clock that jumps forward takes one tick for all it passed, and one that jumps back re-arms the job', async () => {
  const store = freshStore();
  const job = addJob(store, draft(), AT);
  const clock = scripted(AT + 4 * 3_600_000);
  const runner = new ScheduleClock({ store, now: clock.now, sleep: async () => {} });
  await runner.pass();
  assert.equal(store.job(job.id)?.history.at(-1)?.covers, 4);
  assert.equal(store.job(job.id)?.nextDueAt, '2026-12-04T20:00:00.000Z');
  clock.set(AT + 3_600_000);
  await runner.pass();
  const after = store.job(job.id);
  assert.equal(after?.nextDueAt, '2026-12-04T17:00:00.000Z', 'a job whose due time is behind the clock again is re-armed from that instant');
  assert.equal(after?.history.length, 1, 'and a re-arm writes no tick');
});

test('two ticks of one job at once take one tick, and the loser counts its due time as coalesced', async () => {
  const store = freshStore();
  const job = addJob(store, draft(), AT);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const first = new ScheduleClock({ store, now: () => AT + 3_600_000, sleep: async () => {}, act: async () => (await gate, 'noop') });
  const second = new ScheduleClock({ store, now: () => AT + 3_600_000, sleep: async () => {} });
  const slow = first.pass();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await second.pass();
  const held = store.job(job.id);
  assert.equal(held?.history.length, 0, 'the second clock got no tick while the first held the lock');
  assert.equal(held?.coalesced, 1, 'it recorded its due time as coalesced');
  release();
  await slow;
  const after = store.job(job.id);
  assert.deepEqual(after?.history.map((entry) => entry.tick), [1], 'one tick for the due time, not two');
  assert.equal(after?.coalesced, 1);
  await second.pass();
  assert.equal(store.job(job.id)?.coalesced, 1, 'a pass over a due time the record already moved past counts nothing more');
});

test('a slow tick counts the due times it passes while it runs', async () => {
  const store = freshStore();
  const job = addJob(store, draft(), AT);
  const clock = scripted(AT + 3_600_000);
  const runner = new ScheduleClock({
    store,
    now: clock.now,
    sleep: async () => {},
    act: async () => {
      clock.set(AT + 3 * 3_600_000);
      return 'noop';
    },
  });
  await runner.pass();
  const after = store.job(job.id);
  assert.equal(after?.history.length, 1, 'one tick covers them all');
  assert.equal(after?.history[0]?.covers, 3, '16:00, 17:00 and 18:00');
  assert.equal(after?.coalesced, 2);
  assert.equal(after?.nextDueAt, '2026-12-04T19:00:00.000Z');
});

test('a job that has ended takes no tick, and one added after the clock started takes its own', async () => {
  const store = freshStore();
  const first = addJob(store, draft({ name: 'first' }), AT);
  store.updateJob(first.id, (record) => ({ ...record, state: 'ended' }));
  const clock = scripted(AT);
  const ticks: number[] = [];
  const runner = new ScheduleClock({ store, now: clock.now, sleep: async () => {}, act: async (_job, due) => (ticks.push(due.dueAt), 'noop') });
  await runner.pass();
  const added = addJob(store, draft({ name: 'second' }), AT);
  clock.set(AT + 3_600_000);
  await runner.pass();
  assert.deepEqual(ticks, [AT + 3_600_000]);
  assert.equal(store.job(first.id)?.history.length, 0);
  assert.equal(store.job(added.id)?.history.length, 1);
});

test('a daemon holds its idle exit while a job is active, and an ended job releases it', () => {
  const store = freshStore();
  const runner = new ScheduleClock({ store, now: () => AT, sleep: async () => {} });
  assert.equal(runner.holdsActiveJobs(), false);
  const job = addJob(store, draft(), AT);
  assert.equal(runner.holdsActiveJobs(), true);
  store.updateJob(job.id, (record) => ({ ...record, state: 'ended' }));
  assert.equal(runner.holdsActiveJobs(), false);
  assert.equal(jobsOf(store, OWNER).length, 1, 'an ended job stays readable');
});

test('a start arms the timer, a job added later wakes it, and a stop ends it', async () => {
  const store = freshStore();
  const clock = scripted(AT);
  const ticks: number[] = [];
  const runner = new ScheduleClock({ store, now: clock.now, sleep: async (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))), act: async (_job, due) => (ticks.push(due.dueAt), 'noop') });
  const started = runner.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(ticks, [], 'no job yet, and the clock keeps its minute');
  addJob(store, draft({ schedule: { every: '5m' } }), AT);
  clock.set(AT + 300_000);
  runner.wake();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(ticks, [AT + 300_000], 'a wake takes the tick at once');
  await runner.stop();
  await started;
  assert.equal(runner.stopped, true);
});

test('a job that fails its pass backs off, doubling from the minimum to the cap, and a healthy job keeps its own time', async () => {
  const store = freshStore();
  addJob(store, draft({ name: 'bad' }), AT);
  addJob(store, draft({ name: 'good' }), AT);
  const clock = scripted(AT + 3_600_000);
  const attempts: { at: number; job: string }[] = [];
  const lines: string[] = [];
  const runner = new ScheduleClock({
    store,
    now: clock.now,
    sleep: async () => {},
    log: (line) => lines.push(line),
    act: async (job) => {
      attempts.push({ at: clock.now(), job: job.name });
      if (job.name === 'bad') throw new Error('the act refused');
      return 'noop';
    },
  });
  const tries = (job: string): number => attempts.filter((entry) => entry.job === job).length;
  await runner.pass();
  assert.equal(tries('bad'), 1);
  assert.equal(tries('good'), 1, 'the healthy job ticked in the same pass');
  assert.equal(runner.sleepMs(), 1_000, 'the failed job is retried a second later, whatever its own due time');
  clock.set(Date.parse('2026-12-04T16:00:00.500Z'));
  await runner.pass();
  assert.equal(tries('bad'), 1, 'a pass inside the backoff leaves the job alone');
  clock.set(Date.parse('2026-12-04T16:00:01.000Z'));
  await runner.pass();
  assert.equal(tries('bad'), 2);
  assert.equal(runner.sleepMs(), 2_000, 'the wait doubles');
  clock.set(Date.parse('2026-12-04T16:00:03.000Z'));
  await runner.pass();
  assert.equal(tries('bad'), 3);
  clock.set(Date.parse('2026-12-04T16:00:07.000Z'));
  await runner.pass();
  assert.equal(tries('bad'), 4);
  assert.equal(runner.sleepMs(), 8_000);
  assert.equal(lines.filter((line) => line.includes('bad')).length, 4, 'each failure is logged once, at its own step');
  // The healthy job's second due time arrives while the other one is still backing off.
  clock.set(Date.parse('2026-12-04T18:00:00.000Z'));
  await runner.pass();
  assert.equal(tries('good'), 2, 'the healthy job ticks on time throughout');
});

test('a backoff stops at a minute, and a pass that succeeds clears it', async () => {
  const store = freshStore();
  const job = addJob(store, draft(), AT);
  const clock = scripted(AT + 3_600_000);
  let failures = 0;
  const runner = new ScheduleClock({
    store,
    now: clock.now,
    sleep: async () => {},
    act: async () => {
      if (failures < 8) {
        failures += 1;
        throw new Error('the act refused');
      }
      return 'noop';
    },
  });
  for (let step = 0; step < 8; step += 1) {
    await runner.pass();
    const wait = Math.min(1_000 * 2 ** step, 60_000);
    assert.equal(runner.sleepMs(), Math.max(wait, 1_000), `failure ${step + 1} waits ${wait} ms`);
    clock.set(clock.now() + wait);
  }
  await runner.pass();
  assert.equal(store.job(job.id)?.history.length, 1, 'the pass that succeeded recorded its tick');
  assert.equal(runner.sleepMs(), 3_600_000 > 60_000 ? 60_000 : 3_600_000, 'and the clock waits on the due time again');
});

test('a stop waits for the tick in flight, so a spawn inside it is never cut in half', async () => {
  const store = freshStore();
  const job = addJob(store, draft(), AT);
  const clock = scripted(AT + 3_600_000);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const runner = new ScheduleClock({
    store,
    now: clock.now,
    sleep: async (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
    act: async () => {
      await gate;
      return 'noop';
    },
  });
  const run = runner.start();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(store.job(job.id)?.history.length, 0, 'the tick is inside its act');
  let stopped = false;
  const stopping = runner.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(stopped, false, 'a stop that returned here would cut the act in half');
  release();
  await stopping;
  assert.equal(store.job(job.id)?.history.length, 1, 'the tick recorded before the stop resolved');
  await run;
});

test('a pass ends a job past its until before any tick, wakes for the until and the stop, and stays up while a stop waits', async () => {
  const store = freshStore();
  const until = AT + 90 * 60_000;
  const job = addJob(store, draft({ until: new Date(until).toISOString(), schedule: { every: '1h' } }), AT);
  const clock = scripted(AT + 30 * 60_000);
  const finished: string[] = [];
  const ticks: string[] = [];
  const runner = new ScheduleClock({
    store,
    now: clock.now,
    sleep: async () => {},
    act: async (current) => {
      ticks.push(current.id);
      return 'noop';
    },
    finish: async (current, now) => {
      finished.push(`${current.state}@${new Date(now).toISOString()}`);
      if (current.state !== 'ended') endJob(store, current.id, 'until', now, undefined, { stopChild: 'c-1' });
      else recordStop(store, current.id, { at: new Date(now).toISOString(), childId: 'c-1', outcome: 'stopped' });
    },
  });
  assert.equal(runner.sleepMs(), 30 * 60_000 > TIMER_MAX_SLEEP_MS ? TIMER_MAX_SLEEP_MS : 30 * 60_000);
  clock.set(until);
  await runner.pass();
  assert.deepEqual(finished, [`active@${new Date(until).toISOString()}`]);
  assert.deepEqual(ticks, [], 'a job past its until takes no tick, though its due time passed');
  assert.equal(runner.holdsActiveJobs(), true, 'a stop that waits keeps the daemon up');
  assert.equal(runner.earliestDueAt(), until + 3_600_000);
  clock.set(until + 3_600_000);
  await runner.pass();
  assert.deepEqual(finished.slice(1), [`ended@${new Date(until + 3_600_000).toISOString()}`]);
  assert.equal(runner.holdsActiveJobs(), false);
  assert.equal(store.job(job.id)?.stop?.outcome, 'stopped');
});
