// The one writer of job records (docs/design/scheduled-spawns.md, "The job
// record"): the schedule, the spawn spec, the brief, the agent the last spawn
// started, the next due time, the ticks in history and the state of the job.
// Every other module asks here, and `test/unit/schedule-owner.test.ts` fails on
// a write to one of the fields below anywhere else. The store keeps what this
// module decides, and the daemon's clock calls the transitions by name.
import crypto from 'node:crypto';
import type { Store } from './store/interface.ts';
import { comesDue, countDue, MIN_PERIOD_MS, nextDue, parseSchedule, ScheduleError, type ParsedSchedule } from './schedule-time.ts';
import type { JobCurrent, JobDraft, JobEndedBy, JobHistoryEntry, JobHold, JobPending, JobRecord, JobStop } from './schedule-types.ts';

/** The fields only this module writes, which the ownership gate scans for. */
export const JOB_FIELD_NAMES = ['state', 'current', 'pending', 'history', 'nextDueAt', 'unreadTick', 'coalesced', 'spawnsWithoutReport', 'hold', 'endedAt', 'endedBy', 'stopDueAt', 'stopChild', 'stop'] as const;

/** How many ticks a job keeps. */
export const JOB_HISTORY_LIMIT = 50;
/** A job name is short and plain, so a spawned child's name `<name>-<tick>` is plain too. */
export const JOB_NAME = /^[a-z0-9-]{1,32}$/;
/** The `until` of a job that has no end (issue #809). */
export const NEVER = 'never';

/** When a job ends, as a time: infinity for a job with no end. */
export function untilOf(job: Pick<JobRecord, 'until'>): number {
  return job.until === NEVER ? Number.POSITIVE_INFINITY : Date.parse(job.until);
}
/** How many ticks in a row a job may hold before its owner hears of it. */
export const HOLD_NOTICE_TICKS = 3;
/** How long a job may hold before its owner hears of it, counted from the first hold of the streak. */
export const HOLD_NOTICE_MS = 3_600_000;
/** How long a pending spawn may have started no child before the next tick clears the mark and carries on. */
export const PENDING_SETTLE_MS = 5 * 60_000;
/** How many spawns in a row may end without a report before the job pauses. */
export const SPAWN_PAUSE_LIMIT = 3;
/** How many jobs one owner may hold active or paused at once. */
export const JOB_ACTIVE_LIMIT = 10;
/** How long after its until the daemon stops a job's agent that still runs (issue #631). */
export const JOB_STOP_DELAY_MS = 3_600_000;
/** How long cron_list keeps showing an ended job before the prune removes it (issue #631). */
export const ENDED_JOB_KEEP_MS = 7 * 86_400_000;

/** Thrown to the caller whose call the design refuses. */
export class ScheduleRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleRefused';
  }
}

export function newJobId(): string {
  return `j-${crypto.randomBytes(4).toString('hex')}`;
}

/** A new job, with its first due time, written before anything acts on it. */
export function addJob(store: Store, draft: JobDraft, now = Date.now(), id = newJobId()): JobRecord {
  if (!JOB_NAME.test(draft.name)) throw new ScheduleRefused(`a job name is 1 to 32 characters, lowercase letters, digits and dashes, and ${JSON.stringify(draft.name)} is not one.`);
  const visible = draft.group ? [...groupJobs(store, draft.group), ...jobsOf(store, draft.owner)] : jobsOf(store, draft.owner);
  if (visible.some((job) => job.name === draft.name)) throw new ScheduleRefused(`the owner already has a job named ${draft.name}, so this job needs another name or a call that replaces that one.`);
  const held = runningJobs(visible);
  if (held.length >= JOB_ACTIVE_LIMIT) throw new ScheduleRefused(`the owner already holds ${JOB_ACTIVE_LIMIT} jobs that are active or paused (${held.map((job) => job.name).join(', ')}), so end one with cron_remove before adding another.`);
  const { until, due } = checkDraft(draft, now);
  const at = new Date(now);
  const record: JobRecord = {
    version: 1,
    id,
    name: draft.name,
    owner: draft.owner,
    createdAt: at.toISOString(),
    schedule: draft.schedule,
    until: untilText(until),
    spawn: draft.spawn,
    brief: draft.brief,
    retireWhen: draft.retireWhen,
    tickText: draft.tickText,
    ...(draft.target ? { target: draft.target } : {}),
    ...(draft.respawn ? { respawn: true } : {}),
    ...(draft.group ? { group: draft.group } : {}),
    ...(draft.self ? { self: draft.self } : {}),
    current: draft.current ?? null,
    pending: null,
    nextDueAt: new Date(due).toISOString(),
    unreadTick: null,
    hold: null,
    coalesced: 0,
    spawnsWithoutReport: 0,
    state: 'active',
    history: [],
  };
  return store.putJob(record);
}

/** The jobs that still tick or wait to be resumed, which the limit counts, each once. */
export function runningJobs(jobs: readonly JobRecord[]): JobRecord[] {
  return [...new Map(jobs.filter((job) => job.state !== 'ended').map((job) => [job.id, job])).values()];
}

function untilText(until: number): string {
  return until === Number.POSITIVE_INFINITY ? NEVER : new Date(until).toISOString();
}

/**
 * The end and the first due time of a draft, or the sentence that refuses it:
 * an end that is missing or past, a period under five minutes, or a schedule
 * that never fires before the end. A job may end `never`.
 */
export function checkDraft(draft: Pick<JobDraft, 'until' | 'schedule'>, now: number): { until: number; due: number } {
  const at = new Date(now);
  const until = untilOf(draft);
  if (Number.isNaN(until)) throw new ScheduleRefused(`a job needs an end, as an ISO time such as 2026-12-31T23:59:00Z or the word never, and ${JSON.stringify(draft.until)} is not one.`);
  if (until <= now) throw new ScheduleRefused(`the end ${new Date(until).toISOString()} is already past (the job starts ${at.toISOString()}), so the job needs a later end.`);
  const schedule = parseForJob(draft.schedule);
  assertPeriod(schedule, draft.schedule, now);
  if (!comesDue(schedule, now, now, until)) throw new ScheduleRefused(Number.isFinite(until) ? `the schedule never comes due before ${new Date(until).toISOString()}, so the job needs a schedule that fires before its end.` : 'the schedule never comes due, so the job needs one that fires.');
  return { until, due: nextDue(schedule, now, now) as number };
}

/**
 * `cron_add` with replace on a job the owner already holds: the same id, the
 * agent it runs and its history, under the new draft. The job is active again
 * with its count of spawns without a report at zero, so a replace is also how
 * a session resumes a paused job, and how an owner extends an ended one. The
 * caller refuses a change of machine or kind while the agent runs.
 */
export function replaceJob(store: Store, id: string, draft: JobDraft, now = Date.now()): JobRecord {
  const { until, due } = checkDraft(draft, now);
  const written = store.updateJob(id, (job) => {
    // A replace brings the job back with its agent, so a stop the end scheduled no longer applies.
    const { endedAt: _endedAt, endedBy: _endedBy, stopDueAt: _stopDueAt, stopChild: _stopChild, ...kept } = job;
    return {
      ...kept,
      schedule: draft.schedule,
      until: untilText(until),
      spawn: draft.spawn,
      brief: draft.brief,
      retireWhen: draft.retireWhen,
      tickText: draft.tickText,
      nextDueAt: new Date(due).toISOString(),
      hold: null,
      spawnsWithoutReport: 0,
      state: 'active' as const,
      ...(draft.respawn === undefined ? {} : { respawn: draft.respawn }),
      ...(draft.self ? { self: draft.self } : {}),
    };
  });
  if (!written) throw new ScheduleRefused(`no job ${id} in this store, so the replace had nothing to replace.`);
  return written;
}

/**
 * End a job: no tick spawns or sends for it again. The pending mark stays, so
 * a replace that brings the job back adopts the child a crashed tick started
 * (model/Schedule.tla, RemoveClearsMark). The record keeps what ended
 * it, and the id of the last message to its agent, so the message names the
 * same id however often it goes.
 */
export function endJob(store: Store, id: string, by: JobEndedBy, now = Date.now(), lastMessage?: string, options: { stopChild?: string } = {}): JobRecord {
  const before = store.job(id);
  if (!before) throw new ScheduleRefused(`no job ${id} in this store, so there is nothing to end.`);
  if (before.state === 'ended') throw new ScheduleRefused(`job ${before.name} (${id}) already ended at ${before.endedAt ?? 'an earlier time'}.`);
  const written = store.updateJob(id, (job) => (job.state === 'ended' ? job : { ...job, state: 'ended' as const, endedAt: new Date(now).toISOString(), endedBy: by, ...(lastMessage ? { unreadTick: lastMessage } : {}), ...(options.stopChild ? { stopDueAt: new Date(now + JOB_STOP_DELAY_MS).toISOString(), stopChild: options.stopChild } : {}) }));
  if (!written || written.state !== 'ended') throw new ScheduleRefused(`job ${id} could not be ended.`);
  return written;
}

/**
 * Remove each job that ended a week ago or more, which cron_list has shown
 * since. A job whose stop still waits stays, whatever its age.
 */
export function pruneEndedJobs(store: Store, now: number): string[] {
  const removed: string[] = [];
  for (const job of allJobs(store)) {
    if (job.state !== 'ended' || job.stopDueAt) continue;
    if (now - Date.parse(job.endedAt ?? job.until) < ENDED_JOB_KEEP_MS) continue;
    if (store.removeJob(job.id)) removed.push(job.id);
  }
  return removed;
}

/** The ended jobs whose stop is due by now, for the clock's pass. */
export function jobsToFinish(store: Store, now: number): JobRecord[] {
  return allJobs(store).filter((job) => job.state === 'ended' && job.stopDueAt && Date.parse(job.stopDueAt) <= now);
}

/** The ended jobs still waiting on their stop, which keep the daemon up and time its clock. */
export function jobsAwaitingStop(store: Store): JobRecord[] {
  return allJobs(store).filter((job) => job.state === 'ended' && Boolean(job.stopDueAt));
}

/**
 * What the stop an hour after the until did. It writes once: a second
 * outcome for the same end finds no stop due and is refused, so the owner
 * hears of the stop once (model/Schedule.tla, StopOnce).
 */
export function recordStop(store: Store, id: string, stop: JobStop): JobRecord {
  const before = store.job(id);
  if (!before?.stopDueAt) throw new ScheduleRefused(`job ${before?.name ?? id} has no stop due, so there is no outcome to record.`);
  const written = store.updateJob(id, (job) => (job.stopDueAt ? { ...job, stopDueAt: null, stopChild: null, stop } : job));
  if (!written) throw new ScheduleRefused(`job ${id} could not record its stop.`);
  return written;
}

/**
 * `bellwether cron resume`: a paused job ticks again, with its count of spawns
 * without a report at zero and its next due time after now, so the due times
 * it missed while paused do not fire at once.
 */
export function resumeJob(store: Store, id: string, now = Date.now()): JobRecord {
  const before = store.job(id);
  if (!before) throw new ScheduleRefused(`no job ${id} in this store, so there is nothing to resume.`);
  if (before.state !== 'paused') throw new ScheduleRefused(`job ${before.name} (${id}) is ${before.state}, not paused, so it has nothing to resume.`);
  const next = nextDue(parseForJob(before.schedule), now, Date.parse(before.createdAt));
  if (next === undefined || next > untilOf(before)) throw new ScheduleRefused(`job ${before.name} (${id}) never comes due again before its end ${before.until}, so resuming it would start nothing. Replace it with cron_add and a later until.`);
  const written = store.updateJob(id, (job) => (job.state === 'paused' ? { ...job, state: 'active' as const, spawnsWithoutReport: 0, hold: null, nextDueAt: new Date(next).toISOString() } : job));
  if (!written) throw new ScheduleRefused(`job ${id} could not be resumed.`);
  return written;
}

/** A schedule the record and the clock both read the same way, or the sentence that refuses it. */
export function parseForJob(schedule: JobDraft['schedule']): ParsedSchedule {
  try {
    return parseSchedule(schedule);
  } catch (error) {
    if (error instanceof ScheduleError) throw new ScheduleRefused(error.message);
    throw error;
  }
}

/** A job that fires more often than every five minutes is refused, so a tick never outruns the one before it by design. */
function assertPeriod(schedule: ParsedSchedule, named: JobDraft['schedule'], now: number): void {
  if (schedule.kind === 'every') {
    if (schedule.periodMs < MIN_PERIOD_MS) throw new ScheduleRefused(`a job's period is under five minutes, and ${JSON.stringify((named as { every: string }).every)} is shorter: give the interval a longer period.`);
    return;
  }
  const first = nextDue(schedule, now, now);
  const second = first === undefined ? undefined : nextDue(schedule, first, now);
  if (first !== undefined && second !== undefined && second - first < MIN_PERIOD_MS) throw new ScheduleRefused(`a job's period is under five minutes, because the expression fires twice inside one, so it needs a longer period.`);
}

/** Every job the store holds, oldest first. */
export function allJobs(store: Store): JobRecord[] {
  return store.jobs();
}

/** One owner's jobs. */
export function jobsOf(store: Store, owner: string): JobRecord[] {
  return store.jobs().filter((job) => job.owner === owner);
}

/** The jobs that tick, which the daemon's clock reads and its idle exit checks. */
export function activeJobs(store: Store): JobRecord[] {
  return store.jobs().filter((job) => job.state === 'active');
}

/** The jobs of one group: every `self` job of the session that keys it. */
export function groupJobs(store: Store, group: string): JobRecord[] {
  return store.jobs().filter((job) => job.group === group);
}

/** Who asks for its jobs: the calling session, and the child it is when it is one. */
export interface JobViewer {
  registryId: string;
  childId?: string;
}

/** Whether a job's current agent is this session or child. */
export function isCurrentAgent(job: JobRecord, viewer: JobViewer): boolean {
  const childId = job.current?.childId;
  return childId !== undefined && (childId === viewer.childId || childId === viewer.registryId);
}

/**
 * The jobs a session lists and ends: the ones it owns, and every job of a
 * group whose current agent it is, so a replacement holds what its
 * predecessor held (issue #809).
 */
export function jobsVisibleTo(store: Store, viewer: JobViewer): JobRecord[] {
  const jobs = store.jobs();
  const mine = new Set(jobs.filter((job) => job.group && (job.group === viewer.registryId || isCurrentAgent(job, viewer))).map((job) => job.group));
  return jobs.filter((job) => job.owner === viewer.registryId || (job.group !== undefined && mine.has(job.group)));
}

/**
 * The agent a group holds now: the newest current among its jobs. One store
 * call writes them all, and a daemon that stopped half way through it leaves
 * the newest write to answer for the group.
 */
export function groupCurrent(jobs: readonly JobRecord[]): JobCurrent | null {
  return jobs.reduce<JobCurrent | null>((best, job) => (job.current && (!best || Date.parse(job.current.spawnedAt) > Date.parse(best.spawnedAt)) ? job.current : best), null);
}

/** Every job that names a child follows it to the record that stands for it now (src/core/duplicates.ts). */
export function jobsFollow(store: Store, from: string, to: string): void {
  const ids = store.jobs().filter((job) => job.current?.childId === from || job.pending?.childId === from || job.target === from || job.stopChild === from).map((job) => job.id);
  if (!ids.length) return;
  store.updateJobs(ids, (kept) => ({
    ...kept,
    ...(kept.current?.childId === from ? { current: { ...kept.current, childId: to } } : {}),
    ...(kept.pending?.childId === from ? { pending: { ...kept.pending, childId: to } } : {}),
    ...(kept.target === from ? { target: to } : {}),
    ...(kept.stopChild === from ? { stopChild: to } : {}),
  }));
}

/** Give a job the agent its group holds, before its tick reads that agent. */
export function followGroup(store: Store, id: string): JobRecord | undefined {
  const job = store.job(id);
  if (!job?.group) return job;
  const current = groupCurrent(groupJobs(store, job.group));
  if (!current || current.childId === job.current?.childId) return job;
  return store.updateJob(id, (kept) => ({ ...kept, current, unreadTick: null }));
}

/**
 * The agent a group's tick started or adopted, written to every job of the
 * group in one store call, with the group's count of spawns without a report.
 * A job without `respawn` ends here: its target ended.
 */
export function recordGroupSpawn(store: Store, id: string, current: JobCurrent, spawnsWithoutReport: number, now: number): void {
  const job = store.job(id);
  if (!job) return;
  const ids = (job.group ? groupJobs(store, job.group) : [job]).filter((each) => each.state !== 'ended').map((each) => each.id);
  store.updateJobs(ids, (kept) => {
    if (kept.id !== id && !kept.respawn) return { ...kept, state: 'ended' as const, endedAt: new Date(now).toISOString(), endedBy: 'agent-ended' as const, pending: null };
    return { ...kept, current, pending: null, unreadTick: null, spawnsWithoutReport };
  });
}

/** A group whose replacements die silently pauses as one job does: every running job of it. */
export function pauseGroup(store: Store, id: string): void {
  const job = store.job(id);
  if (!job?.group) return;
  const ids = groupJobs(store, job.group).filter((each) => each.id !== id && each.state === 'active').map((each) => each.id);
  store.updateJobs(ids, (kept) => ({ ...kept, state: 'paused' as const, spawnsWithoutReport: SPAWN_PAUSE_LIMIT }));
}

/** An owner's job by name, which `cron_add` replaces and `cron_remove` ends. */
export function findJob(store: Store, name: string, owner: string): JobRecord | undefined {
  return jobsOf(store, owner).find((job) => job.name === name);
}

/** A job by id, which the clock and doctor read. */
export function jobById(store: Store, id: string): JobRecord | undefined {
  return store.job(id);
}

/**
 * The due times a tick at `now` stands for: the record's next due time through
 * the last one at or before `now`. `covers` is more than one after downtime or
 * a slow tick, and zero when the record already stands past `now`.
 */
export function dueWindow(job: JobRecord, now: number): { dueAt: number; covers: number } {
  const dueAt = Date.parse(job.nextDueAt);
  // A record whose due time cannot be read is a defect the tick names, never a tick standing for a thousand due times.
  if (!Number.isFinite(dueAt) || !Number.isFinite(now)) throw new ScheduleRefused(`job ${job.name} (${job.id}) holds nextDueAt ${JSON.stringify(job.nextDueAt)}, which no tick can stand for.`);
  const schedule = parseForJob(job.schedule);
  const anchor = Date.parse(job.createdAt);
  const counted = countDue(schedule, dueAt, now, anchor);
  return { dueAt, covers: counted.count };
}

/** What one tick leaves on the record beyond its history entry. */
export interface TickWrite {
  action: JobHistoryEntry['action'];
  now: number;
  childId?: string;
  evidence?: string;
  /** Whether this hold reached the threshold and told the owner. */
  notified?: boolean;
  /** How many due times this tick stands for, which a coalesced tick counts whole; defaults to the window less its own. */
  coalesced?: number;
  /** The id of the tick message the job now keeps, or null when nothing waits unread. Left as it is when absent. */
  unreadTick?: string | null;
}

/**
 * Record one tick: the history entry, the next due time, the due times a late
 * tick stood for, and what it left on the record. A spawn that failed keeps its
 * pending mark, so the next tick finds the child it may have started. Any other
 * tick clears it, and the tick that pauses a crash loop writes the state with
 * the entry. A tick for a due time the record already moved past writes
 * nothing, and neither does a job that has ended or paused.
 */
export function recordTick(store: Store, id: string, tick: TickWrite): JobRecord {
  const written = store.updateJob(id, (job) => {
    const window = dueWindow(job, tick.now);
    if (job.state !== 'active' || window.covers === 0) return job;
    const schedule = parseForJob(job.schedule);
    const next = nextDue(schedule, tick.now, Date.parse(job.createdAt));
    const entry: JobHistoryEntry = {
      tick: (job.history.at(-1)?.tick ?? 0) + 1,
      dueAt: new Date(window.dueAt).toISOString(),
      ...(window.covers > 1 ? { covers: window.covers } : {}),
      at: new Date(tick.now).toISOString(),
      action: tick.action,
      ...(tick.childId ? { childId: tick.childId } : {}),
      ...(tick.evidence ? { evidence: tick.evidence } : {}),
      ...(tick.notified ? { notified: true } : {}),
      ...(tick.action === 'coalesced' ? { coalesced: tick.coalesced ?? window.covers } : {}),
    };
    const history = [...job.history, entry].slice(-JOB_HISTORY_LIMIT);
    return {
      ...job,
      history,
      coalesced: job.coalesced + (tick.coalesced ?? (tick.action === 'coalesced' ? window.covers : window.covers - 1)),
      hold: holdAfter(history, tick),
      ...(tick.unreadTick === undefined ? {} : { unreadTick: tick.unreadTick }),
      ...(tick.action === 'failed' ? {} : { pending: null }),
      ...(tick.action === 'paused' ? { state: 'paused' as const, spawnsWithoutReport: SPAWN_PAUSE_LIMIT } : {}),
      ...(next === undefined ? { state: 'ended' as const } : { nextDueAt: new Date(next).toISOString() }),
    };
  });
  if (!written) throw new ScheduleRefused(`no job ${id} in this store, so its tick had nowhere to go.`);
  return written;
}

/** The hold the tick leaves on the record: one more tick of the streak, or none once a tick decides. */
function holdAfter(history: readonly JobHistoryEntry[], tick: TickWrite): JobHold | null {
  if (tick.action !== 'held') return null;
  const streak = holdStreakOf(history);
  if (!streak) return null;
  return { ...streak, told: streak.told || tick.notified === true };
}

/** The run of holds the history ends in, as a person reads it. */
export function holdStreakOf(history: readonly JobHistoryEntry[]): JobHold | undefined {
  const streak: JobHistoryEntry[] = [];
  for (const entry of [...history].reverse()) {
    if (entry.action !== 'held') break;
    streak.push(entry);
  }
  const oldest = streak.at(-1);
  if (!oldest) return undefined;
  return { ticks: streak.length, since: oldest.at ?? oldest.dueAt, told: streak.some((entry) => entry.notified === true) };
}

/** The hold the job stands in now, or undefined when its last tick decided. */
export function holdStreak(job: JobRecord): JobHold | undefined {
  return holdStreakOf(job.history);
}

/**
 * The tick number a job's next tick takes, which names the child it starts.
 * The record's history and the tick its current agent was started on agree,
 * and the higher of them answers for a record a crash left between the two.
 */
export function nextTickNumber(job: JobRecord): number {
  return Math.max(job.history.at(-1)?.tick ?? 0, job.current?.tick ?? 0) + 1;
}

/**
 * The ticks a message says it stands for: its own due times, and every tick
 * that coalesced behind it since the last tick the job sent or spawned.
 */
export function coalescedBehind(job: JobRecord): number {
  let count = 0;
  for (const entry of [...job.history].reverse()) {
    if (entry.action === 'delivered' || entry.action === 'spawned' || entry.action === 'adopted') break;
    if (entry.action === 'coalesced') count += entry.coalesced ?? 1;
  }
  return count;
}

/**
 * Write the pending mark before a spawn, so a tick that stops between the
 * child and the record is answered by the next one rather than by a second
 * child. A job that is no longer active takes no mark.
 */
export function markPending(store: Store, id: string, pending: JobPending): JobRecord | undefined {
  return store.updateJob(id, (job) => (job.state === 'active' ? { ...job, pending } : job));
}

/**
 * The next tick adopts a child a stopped tick started. Adoption names it and
 * clears the mark in one write, so the child is never in neither place.
 */
export function adoptPending(store: Store, id: string, current: NonNullable<JobRecord['current']>, now = Date.now()): JobRecord | undefined {
  const job = store.job(id);
  if (!job || job.state !== 'active') return job;
  recordGroupSpawn(store, id, current, job.spawnsWithoutReport, now);
  return store.job(id);
}

/** Clear a pending mark whose tick started no child, after the window that gives a slow spawn time to write its record. */
export function clearPending(store: Store, id: string): JobRecord | undefined {
  return store.updateJob(id, (job) => (job.state === 'active' && job.pending ? { ...job, pending: null } : job));
}

/**
 * Keep the id of the tick message a tick is about to send, before it sends it.
 * A tick that stops between the two leaves an id naming no message, which is
 * the state the next tick reads as "nothing waits", so it sends rather than
 * coalescing behind a message that never went.
 */
export function markUnread(store: Store, id: string, messageId: string): JobRecord | undefined {
  return store.updateJob(id, (job) => (job.state === 'active' ? { ...job, unreadTick: messageId } : job));
}

/**
 * A tick message that never left: herdr refused it, or never received it, so
 * the record says undelivered. The job stops naming it, and the next tick sends
 * rather than coalescing behind a message no model will read (issue #735).
 */
export function clearUnread(store: Store, id: string, messageId: string): JobRecord | undefined {
  return store.updateJob(id, (job) => (job.unreadTick === messageId ? { ...job, unreadTick: null } : job));
}

/** The count of spawns in a row without a report that a spawn now would leave. */
export function spawnCountAfter(job: JobRecord, ended: { reported: boolean }): number {
  return ended.reported ? 0 : job.spawnsWithoutReport + 1;
}

/**
 * Whether the next spawn would reach the crash-loop limit, which pauses the
 * job instead of starting a fourth agent that ends without a word. A job with
 * no current agent counts nothing: nothing ended.
 */
export function pausesAfter(job: JobRecord, ended: { reported: boolean } | undefined): boolean {
  if (!ended) return false;
  return spawnCountAfter(job, ended) >= SPAWN_PAUSE_LIMIT;
}

/**
 * A spawn that ended without a report counts toward the pause, and the record
 * that names the new child carries the count, so a tick that stops between the
 * two is counted once.
 */
export function recordSpawn(store: Store, id: string, current: NonNullable<JobRecord['current']>, ended: { reported: boolean }, now = Date.now()): JobRecord | undefined {
  const job = store.job(id);
  if (!job || job.state !== 'active') return job;
  recordGroupSpawn(store, id, current, spawnCountAfter(job, ended), now);
  return store.job(id);
}

/**
 * Count a tick that a lock turned away, so the next tick that acts says how
 * many it stands for. The caller names the due time it lost, and the count
 * goes on only while the record still stands there: a record whose due time
 * moved has already taken its tick, and a write from the older copy would put
 * that due time back (the one window two daemons share in a hand-over).
 */
export function coalesceTick(store: Store, id: string, dueAt: number): JobRecord {
  const seen = new Date(dueAt).toISOString();
  const written = store.updateJob(id, (job) => (job.nextDueAt === seen ? { ...job, coalesced: job.coalesced + 1 } : job));
  if (!written) throw new ScheduleRefused(`no job ${id} in this store, so its coalesced tick had nowhere to go.`);
  return written;
}

/**
 * Move a job's next due time to the first one after `now`, which a clock that
 * went back under a due time calls so the job fires at the wall time it names.
 */
export function rearmJob(store: Store, id: string, now: number): JobRecord {
  const written = store.updateJob(id, (job) => {
    const next = nextDue(parseForJob(job.schedule), now, Date.parse(job.createdAt));
    return next === undefined ? { ...job, state: 'ended' as const } : { ...job, nextDueAt: new Date(next).toISOString() };
  });
  if (!written) throw new ScheduleRefused(`no job ${id} in this store, so its re-arm had nowhere to go.`);
  return written;
}
