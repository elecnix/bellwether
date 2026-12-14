// Tier 1: the job record and its transitions, written only by
// src/core/schedules.ts (docs/design/scheduled-spawns.md, "The job record").
// The store keeps each job, and the fields these cases move are the ones the
// owner module writes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { openStore } from '../../src/core/store/index.ts';
import { addJob, activeJobs, coalesceTick, dueWindow, endJob, findJob, jobsOf, JOB_ACTIVE_LIMIT, JOB_FIELD_NAMES, JOB_HISTORY_LIMIT, markPending, newJobId, recordSpawn, recordStop, jobsToFinish, JOB_STOP_DELAY_MS, pruneEndedJobs, ENDED_JOB_KEEP_MS, recordTick, rearmJob, replaceJob, resumeJob, ScheduleRefused } from '../../src/core/schedules.ts';
import { nextDue, parseSchedule } from '../../src/core/schedule-time.ts';
import type { JobDraft, JobRecord } from '../../src/core/schedule-types.ts';

const OWNER = 'pi-01a21a27-7c4f-7700-b9d6-5ed4a695d25a';
const AT = Date.parse('2026-12-04T15:00:00.000Z');

function home(): string {
  const dir = fs.mkdtempSync(path.join(process.env['TMPDIR'] ?? '/tmp', 'bellwether-schedules-'));
  for (const name of ['parents', 'outbox', 'spool', 'relay', 'watches', 'schedules']) fs.mkdirSync(path.join(dir, name), { recursive: true });
  return dir;
}

function draft(extra: Partial<JobDraft> = {}): JobDraft {
  return {
    name: 'nightly-triage',
    owner: OWNER,
    schedule: { cron: '0 7 * * 1-5', zone: 'America/Toronto' },
    until: '2026-12-31T23:59:00.000Z',
    spawn: { kind: 'pi', cwd: '/work/main' },
    brief: 'Triage the issues opened since your last tick.',
    retireWhen: 'the issue list holds no untriaged issue',
    tickText: 'Triage what arrived since the last tick.',
    ...extra,
  };
}

test('a new job gets its id, its next due time and a version of one file', () => {
  const store = openStore(home());
  const job = addJob(store, draft(), AT);
  assert.match(job.id, /^j-[0-9a-f]{8}$/);
  assert.equal(job.version, 1);
  assert.equal(job.state, 'active');
  assert.equal(job.createdAt, '2026-12-04T15:00:00.000Z');
  assert.equal(job.nextDueAt, '2026-12-07T12:00:00.000Z', 'the next weekday 07:00 in Toronto');
  assert.deepEqual(job.history, []);
  assert.equal(job.coalesced, 0);
  assert.equal(job.spawnsWithoutReport, 0);
  assert.equal(job.pending, null);
  assert.equal(job.unreadTick, null);
  assert.deepEqual(store.jobs().map((entry) => entry.id), [job.id]);
});

test('a job file is one record under its id, read back unchanged, and one owner reads only its own', () => {
  const store = openStore(home());
  const mine = addJob(store, draft(), AT);
  const other = addJob(store, draft({ owner: 'claude-2' }), AT);
  assert.deepEqual(store.job(mine.id), mine);
  assert.deepEqual(jobsOf(store, OWNER).map((job) => job.id), [mine.id]);
  assert.deepEqual(activeJobs(store).map((job) => job.id).sort(), [mine.id, other.id].sort());
  assert.equal(findJob(store, 'nightly-triage', OWNER)?.id, mine.id);
  assert.equal(findJob(store, 'nightly-triage', 'claude-2')?.id, other.id);
  assert.equal(findJob(store, 'missing', OWNER), undefined);
  assert.equal(store.removeJob(mine.id), true);
  assert.equal(store.job(mine.id), undefined);
  assert.equal(store.removeJob(mine.id), false);
});

test('two jobs of one owner cannot share a name, and a name is short and plain', () => {
  const store = openStore(home());
  addJob(store, draft(), AT);
  assert.throws(() => addJob(store, draft(), AT), (error: unknown) => error instanceof ScheduleRefused && /already has a job named nightly-triage/.test(error.message));
  assert.throws(() => addJob(store, draft({ name: 'Has Space' }), AT), /a job name is/);
  assert.throws(() => addJob(store, draft({ name: 'x'.repeat(33) }), AT), /a job name is/);
  assert.throws(() => addJob(store, draft({ name: 'past', until: '2026-12-01T00:00:00.000Z' }), AT), /already past/);
  assert.throws(() => addJob(store, draft({ name: 'minute', schedule: { every: '1m' } }), AT), /under five minutes/);
  assert.throws(() => addJob(store, draft({ name: 'almost', schedule: { every: '4m59s' } }), AT), /under five minutes/);
  assert.equal(addJob(store, draft({ name: 'five', schedule: { every: '5m' } }), AT).nextDueAt, '2026-12-04T15:05:00.000Z');
  assert.throws(() => addJob(store, draft({ name: 'never', schedule: { cron: '0 0 31 2 *', zone: 'UTC' }, until: '2026-12-20T00:00:00.000Z' }), AT), /never comes due before/);
  assert.throws(() => addJob(store, draft({ name: 'often', schedule: { cron: '* * * * *', zone: 'UTC' } }), AT), /under five minutes/);
  assert.equal(addJob(store, draft({ name: 'long', until: '2027-06-01T00:00:00.000Z' }), AT).until, '2027-06-01T00:00:00.000Z', 'a dated end may be any future date (issue #809)');
});

test('a tick appends its history, moves the next due time past the tick, and keeps the last fifty', () => {
  const store = openStore(home());
  const added = addJob(store, draft({ schedule: { cron: '0 * * * *', zone: 'UTC' } }), AT);
  let job = added;
  for (let n = 1; n <= 55; n += 1) {
    job = recordTick(store, job.id, { action: 'noop', now: AT + n * 3_600_000 });
  }
  assert.equal(job.history.length, JOB_HISTORY_LIMIT, 'the history keeps the last fifty ticks');
  assert.equal(job.history.at(-1)?.tick, 55);
  assert.equal(job.history[0]?.tick, 6);
  assert.equal(job.history.at(-1)?.dueAt, '2026-12-06T22:00:00.000Z');
  assert.equal(job.history.at(-1)?.at, '2026-12-06T22:00:00.000Z');
  assert.equal(job.nextDueAt, '2026-12-06T23:00:00.000Z', 'the next due time is the first after the tick');
  assert.equal(job.history.filter((entry) => entry.action === 'noop').length, JOB_HISTORY_LIMIT);
});

test('a tick that covers several due times says how many and since when, and counts the extra ones', () => {
  const store = openStore(home());
  const job = addJob(store, draft({ schedule: { cron: '0 * * * *', zone: 'UTC' } }), at('2026-12-04T15:00:00Z'));
  const window = dueWindow(store.job(job.id) as JobRecord, at('2026-12-04T18:20:00Z'));
  assert.deepEqual(window, { dueAt: at('2026-12-04T16:00:00Z'), covers: 3 });
  const ticked = recordTick(store, job.id, { action: 'noop', now: at('2026-12-04T18:20:00Z') });
  assert.deepEqual(ticked.history, [{ tick: 1, dueAt: '2026-12-04T16:00:00.000Z', covers: 3, at: '2026-12-04T18:20:00.000Z', action: 'noop' }]);
  assert.equal(ticked.coalesced, 2, 'the due times the tick stands for beyond its own');
  assert.equal(ticked.nextDueAt, '2026-12-04T19:00:00.000Z');
});

function at(iso: string): number {
  return Date.parse(iso);
}

test('a tick whose job has ended writes nothing, and a second one for the same due time writes nothing twice', () => {
  const store = openStore(home());
  const job = addJob(store, draft({ schedule: { every: '1h' } }), AT);
  const first = recordTick(store, job.id, { action: 'noop', now: AT + 3_600_000 });
  assert.equal(first.history.length, 1);
  const again = recordTick(store, job.id, { action: 'noop', now: AT + 3_700_000 });
  assert.equal(again.history.length, 1, 'the same due time is recorded once');
  assert.equal(store.updateJob(job.id, (record) => ({ ...record, state: 'ended' }))?.state, 'ended');
  const ended = recordTick(store, job.id, { action: 'noop', now: AT + 7_200_000 });
  assert.equal(ended.history.length, 1, 'an ended job takes no tick');
});

test('a coalesced tick counts its lost tick and moves no due time, and a re-arm follows a clock that went back', () => {
  const store = openStore(home());
  const job = addJob(store, draft({ schedule: { cron: '0 * * * *', zone: 'UTC' } }), AT);
  const due = Date.parse(store.job(job.id)?.nextDueAt as string);
  assert.equal(coalesceTick(store, job.id, due).coalesced, 1);
  assert.equal(coalesceTick(store, job.id, due).coalesced, 2, 'a second daemon counts the same lost tick');
  assert.equal(store.job(job.id)?.nextDueAt, '2026-12-04T16:00:00.000Z', 'a coalesced tick moves no due time');
  recordTick(store, job.id, { action: 'noop', now: AT + 3_600_000 });
  assert.equal(coalesceTick(store, job.id, due).coalesced, 2, 'a count for a due time the record has taken changes nothing');
  const back = rearmJob(store, job.id, AT - 6 * 3_600_000);
  assert.equal(back.nextDueAt, '2026-12-04T10:00:00.000Z', 'a clock six hours back re-arms the job from that instant');
  assert.equal(back.coalesced, 2, 'a re-arm drops nothing the record held');
});

test('a past end is refused with the end it names, not with the moment the job starts', () => {
  const store = openStore(home());
  assert.throws(
    () => addJob(store, draft({ name: 'past', until: '2026-12-01T00:00:00.000Z' }), AT),
    (error: unknown) => error instanceof ScheduleRefused && error.message.includes('the end 2026-12-01T00:00:00.000Z is already past') && error.message.includes('the job starts 2026-12-04T15:00:00.000Z'),
  );
});

test('a record whose due time cannot be read is refused, rather than standing for a thousand due times', () => {
  const store = openStore(home());
  const job = addJob(store, draft(), AT);
  const broken = store.updateJob(job.id, (record) => ({ ...record, nextDueAt: 'not a time' }));
  assert.throws(() => dueWindow(broken as JobRecord, AT), (error: unknown) => error instanceof ScheduleRefused && /nextDueAt/.test(error.message));
});

test('a job writes its fields through the owner alone', () => {
  assert.deepEqual([...JOB_FIELD_NAMES].sort(), ['coalesced', 'current', 'endedAt', 'endedBy', 'history', 'hold', 'nextDueAt', 'pending', 'spawnsWithoutReport', 'state', 'stop', 'stopChild', 'stopDueAt', 'unreadTick']);
});

test('a new job id is short, random and names its file', () => {
  assert.match(newJobId(), /^j-[0-9a-f]{8}$/);
  assert.notEqual(newJobId(), newJobId());
});

test('the schedule of a job is the one the record holds, not a second copy', () => {
  const store = openStore(home());
  const job = addJob(store, draft({ schedule: { every: '10m' } }), AT);
  assert.deepEqual(store.job(job.id)?.schedule, { every: '10m' });
  assert.equal(nextDue(parseSchedule({ every: '10m' }), AT, Date.parse(job.createdAt)), AT + 600_000);
});

// cron_add with replace, cron_remove and resume (issue #630).
test('a replace keeps the job id, its agent and its history, and starts the job over from the new draft', () => {
  const store = openStore(home());
  const job = addJob(store, draft(), AT);
  recordSpawn(store, job.id, { childId: 'c-1', spawnedAt: new Date(AT).toISOString(), tick: 1 }, { reported: true });
  store.updateJob(job.id, (record) => ({ ...record, state: 'paused' as const }));
  const replaced = replaceJob(store, job.id, draft({ schedule: { every: '30m' }, until: '2026-12-20T00:00:00.000Z', brief: 'A new brief.' }), AT + 60_000);
  assert.equal(replaced.id, job.id);
  assert.equal(replaced.createdAt, job.createdAt);
  assert.deepEqual(replaced.current, { childId: 'c-1', spawnedAt: new Date(AT).toISOString(), tick: 1 }, 'the agent the job runs stays its agent');
  assert.equal(replaced.state, 'active', 'a replace resumes a paused job');
  assert.equal(replaced.spawnsWithoutReport, 0);
  assert.equal(replaced.brief, 'A new brief.');
  assert.equal(replaced.until, '2026-12-20T00:00:00.000Z');
  assert.equal(replaced.nextDueAt, new Date(AT + 60_000 + 30 * 60_000).toISOString(), 'the next due time comes from the new schedule');
});

test('a replace refuses what a new job refuses, and writes nothing', () => {
  const store = openStore(home());
  const job = addJob(store, draft(), AT);
  assert.throws(() => replaceJob(store, job.id, draft({ until: '2026-11-01T00:00:00.000Z' }), AT), ScheduleRefused);
  assert.deepEqual(store.job(job.id), job);
});

test('ending a job keeps it readable, says who ended it, and keeps the last message id', () => {
  const store = openStore(home());
  const job = addJob(store, draft(), AT);
  const ended = endJob(store, job.id, 'remove', AT + 1_000, `${job.id}-end`);
  assert.equal(ended.state, 'ended');
  assert.equal(ended.endedAt, new Date(AT + 1_000).toISOString());
  assert.equal(ended.endedBy, 'remove');
  assert.equal(ended.unreadTick, `${job.id}-end`, 'the last message is the one the record names');
  assert.deepEqual(activeJobs(store), []);
  assert.throws(() => endJob(store, job.id, 'remove', AT + 2_000), /already ended/);
});

test('an end keeps the pending mark, so a replace that brings the job back adopts the child a crashed tick started (model/Schedule.tla, RemoveClearsMark)', () => {
  const store = openStore(home());
  const job = addJob(store, draft(), AT);
  markPending(store, job.id, { tick: 1, startedAt: new Date(AT).toISOString() });
  const ended = endJob(store, job.id, 'remove', AT + 1_000);
  assert.deepEqual(ended.pending, { tick: 1, startedAt: new Date(AT).toISOString() });
  assert.deepEqual(replaceJob(store, job.id, draft(), AT + 2_000).pending, { tick: 1, startedAt: new Date(AT).toISOString() });
});

test('resume takes a paused job back to active, with the count reset and its next due time after now', () => {
  const store = openStore(home());
  const job = addJob(store, draft({ schedule: { every: '1h' } }), AT);
  store.updateJob(job.id, (record) => ({ ...record, state: 'paused' as const, spawnsWithoutReport: 3 }));
  const resumed = resumeJob(store, job.id, AT + 5 * 3_600_000 + 60_000);
  assert.equal(resumed.state, 'active');
  assert.equal(resumed.spawnsWithoutReport, 0);
  assert.ok(Date.parse(resumed.nextDueAt) > AT + 5 * 3_600_000, 'no due time from the pause fires at once');
  assert.throws(() => resumeJob(store, job.id, AT), /is active, not paused/);
});

test('an owner holds at most ten jobs that are active or paused', () => {
  const store = openStore(home());
  for (let n = 0; n < JOB_ACTIVE_LIMIT; n += 1) addJob(store, draft({ name: `job-${n}` }), AT);
  assert.throws(() => addJob(store, draft({ name: 'one-more' }), AT), /already holds 10 jobs/);
  endJob(store, findJob(store, 'job-0', OWNER)!.id, 'remove', AT);
  assert.equal(addJob(store, draft({ name: 'one-more' }), AT).name, 'one-more', 'an ended job no longer counts');
  assert.equal(jobsOf(store, OWNER).length, JOB_ACTIVE_LIMIT + 1);
});

test('an end at the until keeps the stop due an hour later, and the stop\'s outcome ends the wait once', () => {
  const store = openStore(home());
  const job = addJob(store, draft(), AT);
  const ended = endJob(store, job.id, 'until', AT + 1_000, `${job.id}-end`, { stopChild: 'c-7' });
  assert.equal(ended.stopDueAt, new Date(AT + 1_000 + JOB_STOP_DELAY_MS).toISOString());
  assert.equal(ended.stopChild, 'c-7');
  assert.deepEqual(jobsToFinish(store, AT + 1_000).map((entry) => entry.id), [], 'nothing is due before the hour');
  assert.deepEqual(jobsToFinish(store, AT + 1_000 + JOB_STOP_DELAY_MS).map((entry) => entry.id), [job.id]);
  const left = recordStop(store, job.id, { at: new Date(AT + 2 * JOB_STOP_DELAY_MS).toISOString(), childId: 'c-7', outcome: 'left', reason: 'the worktree has 2 uncommitted path(s)' });
  assert.equal(left.stopDueAt, null);
  assert.deepEqual(left.stop, { at: new Date(AT + 2 * JOB_STOP_DELAY_MS).toISOString(), childId: 'c-7', outcome: 'left', reason: 'the worktree has 2 uncommitted path(s)' });
  assert.throws(() => recordStop(store, job.id, { at: new Date(AT).toISOString(), childId: 'c-7', outcome: 'stopped' }), /has no stop due/);
});

test('a removal leaves no stop due, and a replace before the stop cancels it and keeps the agent', () => {
  const store = openStore(home());
  const removed = endJob(store, addJob(store, draft(), AT).id, 'remove', AT + 1_000);
  assert.equal(removed.stopDueAt ?? null, null);
  const job = addJob(store, draft({ name: 'other-job' }), AT);
  store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-7', spawnedAt: new Date(AT).toISOString(), tick: 1 } }));
  endJob(store, job.id, 'until', AT + 1_000, undefined, { stopChild: 'c-7' });
  const back = replaceJob(store, job.id, draft({ name: 'other-job', until: new Date(AT + 10 * 86_400_000).toISOString() }), AT + 2_000);
  assert.equal(back.state, 'active');
  assert.equal(back.stopDueAt ?? null, null);
  assert.equal(back.stopChild ?? null, null);
  assert.equal(back.current?.childId, 'c-7');
});

test('the prune removes a job a week after it ended, and keeps one whose stop still waits', () => {
  const store = openStore(home());
  const old = endJob(store, addJob(store, draft({ name: 'old-job' }), AT).id, 'remove', AT);
  const waiting = endJob(store, addJob(store, draft({ name: 'waiting-job' }), AT).id, 'until', AT, undefined, { stopChild: 'c-1' });
  const recent = endJob(store, addJob(store, draft({ name: 'recent-job' }), AT).id, 'remove', AT + 6 * 86_400_000);
  const live = addJob(store, draft({ name: 'live-job' }), AT);
  assert.deepEqual(pruneEndedJobs(store, AT + ENDED_JOB_KEEP_MS - 1), []);
  assert.deepEqual(pruneEndedJobs(store, AT + ENDED_JOB_KEEP_MS), [old.id]);
  assert.deepEqual(store.jobs().map((job) => job.id).sort(), [waiting.id, recent.id, live.id].sort());
});
