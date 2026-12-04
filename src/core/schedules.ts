// The one writer of job records (docs/design/scheduled-spawns.md, "The job
// record"): the schedule, the spawn spec, the brief, the agent the last spawn
// started, the next due time, the ticks in history and the state of the job.
// Every other module asks here, and `test/unit/schedule-owner.test.ts` fails on
// a write to one of the fields below anywhere else. The store keeps what this
// module decides, and the daemon's clock calls the transitions by name.
import crypto from 'node:crypto';
import type { Store } from './store/interface.ts';
import { comesDue, countDue, MIN_PERIOD_MS, nextDue, parseSchedule, ScheduleError, type ParsedSchedule } from './schedule-time.ts';
import type { JobDraft, JobHistoryEntry, JobRecord } from './schedule-types.ts';

/** The fields only this module writes, which the ownership gate scans for. */
export const JOB_FIELD_NAMES = ['state', 'current', 'pending', 'history', 'nextDueAt', 'unreadTick', 'coalesced', 'spawnsWithoutReport'] as const;

/** How many ticks a job keeps. */
export const JOB_HISTORY_LIMIT = 50;
/** A job name is short and plain, so a spawned child's name `<name>-<tick>` is plain too. */
export const JOB_NAME = /^[a-z0-9-]{1,32}$/;
/** The furthest ahead a job may end, which `cron_add` and the record both refuse past. */
export const JOB_MAX_END_MS = 30 * 86_400_000;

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
  if (findJob(store, draft.name, draft.owner)) throw new ScheduleRefused(`the owner already has a job named ${draft.name}, so this job needs another name or a call that replaces that one.`);
  const at = new Date(now);
  const until = Date.parse(draft.until);
  if (!Number.isFinite(until)) throw new ScheduleRefused(`a job needs an end, as an ISO time such as 2026-12-31T23:59:00Z, and ${JSON.stringify(draft.until)} is not one.`);
  if (until <= now) throw new ScheduleRefused(`the end ${at.toISOString()} names is already past (the job starts ${new Date(now).toISOString()}), so the job needs a later end.`);
  if (until - now > JOB_MAX_END_MS) throw new ScheduleRefused(`the end ${new Date(until).toISOString()} is more than 30 days after the job starts, so the job needs an end within 30 days.`);
  const schedule = parseForJob(draft.schedule);
  assertPeriod(schedule, draft.schedule, now);
  if (!comesDue(schedule, now, now, until)) throw new ScheduleRefused(`the schedule never comes due before ${new Date(until).toISOString()}, so the job needs a schedule that fires before its end.`);
  const due = nextDue(schedule, now, now);
  const record: JobRecord = {
    version: 1,
    id,
    name: draft.name,
    owner: draft.owner,
    createdAt: at.toISOString(),
    schedule: draft.schedule,
    until: new Date(until).toISOString(),
    spawn: draft.spawn,
    brief: draft.brief,
    retireWhen: draft.retireWhen,
    tickText: draft.tickText,
    current: null,
    pending: null,
    nextDueAt: new Date(due as number).toISOString(),
    unreadTick: null,
    coalesced: 0,
    spawnsWithoutReport: 0,
    state: 'active',
    history: [],
  };
  return store.putJob(record);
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

/**
 * Record one tick: the history entry, the next due time, and the due times a
 * late tick stood for. A tick for a due time the record already moved past
 * writes nothing, and neither does a job that has ended.
 */
export function recordTick(store: Store, id: string, tick: { action: JobHistoryEntry['action']; now: number; childId?: string; evidence?: string }): JobRecord {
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
    };
    return {
      ...job,
      history: [...job.history, entry].slice(-JOB_HISTORY_LIMIT),
      coalesced: job.coalesced + (window.covers - 1),
      ...(next === undefined ? { state: 'ended' as const } : { nextDueAt: new Date(next).toISOString() }),
    };
  });
  if (!written) throw new ScheduleRefused(`no job ${id} in this store, so its tick had nowhere to go.`);
  return written;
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
