// The shapes of a scheduled job (docs/design/scheduled-spawns.md, "The job
// record"). src/core/schedules.ts is the only module that writes one, and the
// store keeps it behind the interface. The types live here so the store, the
// clock, the tool list and `bellwether doctor` share them without importing
// the owner module.

/** What a tick stands for, which the action it takes and its message both read. */
export interface TickWindow {
  readonly dueAt: number;
  /** How many due times this tick stands for, which is more than one after downtime or a slow tick. */
  readonly covers: number;
}

/** When a job comes due: a five-field cron expression in a time zone, or an interval. */
export type JobSchedule =
  | { readonly cron: string; readonly zone: string }
  | { readonly every: string };

/** What `agent_spawn` takes, with nothing outside it. A route keeps its key's path, never the key. */
export interface JobSpawn {
  readonly kind: string;
  readonly machine?: string;
  readonly via?: string;
  readonly model?: string | null;
  readonly provider?: string;
  readonly keyFile?: string;
  readonly cwd: string;
  readonly workspace?: 'new' | string;
  readonly workspaceLabel?: string;
}

/**
 * The agent the job ticks: the one its last spawn started, or the session or
 * child `cron_add` named as its target (issue #809).
 */
export interface JobCurrent {
  readonly childId: string;
  readonly session?: string;
  readonly spawnedAt: string;
  /** The tick that started it, and 0 for a target the job did not start. */
  readonly tick: number;
  /** The parent record that lists it, when that is not the job's owner. */
  readonly holder?: string;
  /** A session that is no Bellwether child, whose `childId` is its registry id. */
  readonly root?: boolean;
}

/** What a resume needs of the session that set a job for itself (issue #809). */
export interface JobSelf {
  readonly harness: string;
  readonly kind: string;
  readonly session: string;
  readonly cwd: string;
}

/** A spawn that started and never recorded its result, which the next tick looks for before it spawns. */
export interface JobPending {
  readonly tick: number;
  readonly startedAt: string;
  /** The parent record the child starts under, when that is not the job's owner. */
  readonly holder?: string;
  /** The child a resume brings back, which keeps its id and name. */
  readonly childId?: string;
}

/**
 * What one tick did, with how many due times it stood for. `adopted` names the
 * child a stopped tick started. `coalesced` sent nothing, because the last tick
 * message still waits unread. `failed` could not start the child, and leaves the
 * pending mark for the next tick. `paused` ended the run of spawns without a report.
 */
export type JobAction = 'spawned' | 'adopted' | 'delivered' | 'coalesced' | 'held' | 'noop' | 'failed' | 'paused';

/** One tick the job ran, kept in `history` for the last fifty. */
export interface JobHistoryEntry {
  readonly tick: number;
  readonly dueAt: string;
  /** How many due times this tick covers, which is more than one after downtime or a slow tick. */
  readonly covers?: number;
  readonly at: string;
  readonly action: JobAction;
  readonly childId?: string;
  /** What told the tick the agent had ended, or why it held. */
  readonly evidence?: string;
  readonly coalesced?: number;
  /** Whether this hold reached the threshold and told the owner, so the streak never tells it twice. */
  readonly notified?: boolean;
}

/**
 * A run of ticks that held, as the history ending in the newest hold reads it:
 * how many ticks it holds, when it began, and whether the owner already heard.
 */
export interface JobHold {
  readonly ticks: number;
  readonly since: string;
  readonly told: boolean;
}

/** Where a job stands. An ended job stays readable for seven days. */
export type JobState = 'active' | 'paused' | 'ended';

/** What ended a job: `cron_remove` or `bellwether cron remove`, its `until`, its owner's retirement, or the end of its target without `respawn`. */
export type JobEndedBy = 'remove' | 'until' | 'retire' | 'agent-ended';

/** The outcome of the stop an hour after a job's until (issue #631). */
export interface JobStop {
  at: string;
  childId: string;
  /** stopped: the retirement path closed it. left: a check refused, and it runs on. gone: it had already ended. */
  outcome: 'stopped' | 'left' | 'gone';
  /** The check that refused, or what the stop said. */
  reason?: string;
}

/**
 * One scheduled spawn. The daemon writes every field below through
 * src/core/schedules.ts, so each is readonly here.
 */
export interface JobRecord {
  readonly version: 1;
  readonly id: string;
  readonly name: string;
  /** The session that created the job, by its registry id `<harness>-<session>`. */
  readonly owner: string;
  readonly createdAt: string;
  readonly schedule: JobSchedule;
  /** When the job ends, as an ISO time, or `never` (issue #809). */
  readonly until: string;
  /** `self`, or the id of one of the owner's children. Absent on a job that starts its own agents. */
  readonly target?: string;
  /** Whether a replacement starts once the target has ended. A job with no target always starts one. */
  readonly respawn?: boolean;
  /** The registry id of the session whose `self` jobs share one current agent. */
  readonly group?: string;
  /** The session that set a `self` job, which a replacement resumes. */
  readonly self?: JobSelf;
  readonly spawn: JobSpawn;
  readonly brief: string;
  readonly retireWhen: string;
  readonly tickText: string;
  readonly current: JobCurrent | null;
  readonly pending: JobPending | null;
  /** The first due time after the last tick, which the daemon computes and a reader never parses cron for. */
  readonly nextDueAt: string;
  /** The id of the job's latest tick message, while that message is unread by the model. */
  readonly unreadTick: string | null;
  /** How long the job has held, and whether its owner heard of it, cleared by the first tick that decides. */
  readonly hold: JobHold | null;
  /** How many due times a tick stood for beyond its own, or a second tick took. */
  readonly coalesced: number;
  /** Spawns in a row whose child ended without a report, which pauses the job at three. */
  readonly spawnsWithoutReport: number;
  readonly state: JobState;
  /** When the job ended, absent while it has not. */
  readonly endedAt?: string;
  /** What ended it. */
  readonly endedBy?: JobEndedBy;
  /**
   * When the daemon stops the agent a job ended at its until still runs, an
   * hour after the end, and the agent it stops (issue #631). Null once the stop
   * settled, and absent on a job that ended any other way.
   */
  readonly stopDueAt?: string | null;
  readonly stopChild?: string | null;
  /** What the scheduled stop did: the agent stopped, or left running with the check that refused. */
  readonly stop?: JobStop;
  /** The last fifty ticks, oldest first. */
  readonly history: readonly JobHistoryEntry[];
}

/** What `cron_add` decides about a job, before the record exists. */
export interface JobDraft {
  name: string;
  owner: string;
  schedule: JobSchedule;
  until: string;
  spawn: JobSpawn;
  brief: string;
  retireWhen: string;
  tickText: string;
  target?: string;
  respawn?: boolean;
  group?: string;
  self?: JobSelf;
  /** The agent a target job ticks from the start. */
  current?: JobCurrent;
}
