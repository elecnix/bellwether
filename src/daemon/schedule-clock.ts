// The daemon's clock over the jobs (docs/design/scheduled-spawns.md, "Options
// for the clock" and "Each tick"). It wakes for the earliest due time across
// the jobs, never sleeping longer than a minute, so a suspended machine or a
// clock jump catches up on its next wake. A daemon start runs one pass, which
// is the catch-up tick for every job that came due while the daemon was down.
//
// Each tick holds the job's lock from src/core/child-lock.ts under
// `schedule:<job id>`, so a slow tick and a second daemon during a hand-over
// take one tick between them and the loser records `coalesced`. What the tick
// does inside the lock is src/core/schedule-tick.ts: it messages the agent the
// last tick started, starts one only with proof that it ended, or holds. The
// clock records what that decision left, with the next due time.
import { ChildBusyError, withChildLock } from '../core/child-lock.ts';
import { activeJobs, allJobs, coalesceTick, jobsAwaitingStop, dueWindow, parseForJob, recordTick, rearmJob, untilOf } from '../core/schedules.ts';
import type { TickOutcome } from '../core/schedule-tick.ts';
import { nextDue } from '../core/schedule-time.ts';
import type { JobAction, JobRecord, TickWindow } from '../core/schedule-types.ts';
import type { Store } from '../core/store/interface.ts';

export type { TickWindow } from '../core/schedule-types.ts';


/** A wait never runs past this, so a machine that was asleep catches up within a minute of its clock moving. */
export const TIMER_MAX_SLEEP_MS = 60_000;
/** A pass that found a tick it could not take waits at least this long before it tries again, and a job that fails its pass waits this long first. */
export const TIMER_MIN_SLEEP_MS = 1_000;

/** What a tick did once it held the lock: the action alone, or what it left on the record. */
export type TickAct = (job: JobRecord, window: TickWindow) => Promise<TickOutcome | JobAction | void>;

export interface ScheduleClockOptions {
  store: Store;
  log?: (line: string) => void;
  /** The tick itself. Without one the tick records a `noop`, which is what a caller that only drives the clock wants. */
  act?: TickAct;
  now?: () => number;
  /**
   * The end of a job (issue #631): end one its until has passed, or take the
   * stop an hour after that. Runs under the job's lock, before any tick.
   */
  finish?: (job: JobRecord, now: number) => Promise<unknown>;
  /** The wait between passes, which a test answers at once. Default: a timer that `wake()` cuts short. */
  sleep?: (ms: number) => Promise<void>;
}

export class ScheduleClock {
  private readonly store: Store;
  private readonly log: (line: string) => void;
  private readonly act: TickAct;
  private readonly finish: ((job: JobRecord, now: number) => Promise<unknown>) | undefined;
  private readonly now: () => number;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly cuts = new Set<() => void>();
  /** The due times a tick could not take in this process, so one loss counts once. */
  private readonly counted = new Set<string>();
  /**
   * How long a job that failed its pass waits before the next try, by job id.
   * It lives in memory: a daemon that starts again gives every job a fresh
   * try, which is what a person who fixed the cause wants.
   */
  private readonly backoff = new Map<string, { failures: number; until: number }>();
  private running = false;
  private finished = false;
  /** The run `start()` began, which `stop()` waits for so no tick is cut in half. */
  private run: Promise<void> | undefined;

  constructor(options: ScheduleClockOptions) {
    this.store = options.store;
    this.log = options.log ?? (() => {});
    this.act = options.act ?? (async () => 'noop');
    this.finish = options.finish;
    this.now = options.now ?? (() => Date.now());
    this.wait = options.sleep ?? ((ms) => this.timer(ms));
  }

  /** Whether a job still ticks here, which keeps the daemon from its idle exit. */
  holdsActiveJobs(): boolean {
    return activeJobs(this.store).length > 0 || jobsAwaitingStop(this.store).length > 0;
  }

  /** The jobs whose end this pass must take: past their until, or with a stop due (issue #631). */
  private endsDue(now: number): JobRecord[] {
    return allJobs(this.store).filter((job) => (job.state !== 'ended' && untilOf(job) <= now) || (job.state === 'ended' && Boolean(job.stopDueAt)));
  }

  /**
   * The earliest moment the clock has something to do: a healthy job's due
   * time, or the end of a failed job's backoff. A job that failed is not
   * retried before its wait ends, so one bad job never drives the timer.
   */
  earliestDueAt(): number | undefined {
    let earliest: number | undefined;
    const now = this.now();
    for (const job of activeJobs(this.store)) {
      const backoff = this.backoff.get(job.id);
      const due = backoff && backoff.until > now ? backoff.until : Math.min(Date.parse(job.nextDueAt), untilOf(job));
      if (earliest === undefined || due < earliest) earliest = due;
    }
    // A paused job still ends at its until, and an ended one still owes its stop.
    for (const job of allJobs(this.store)) {
      const due = job.state === 'paused' ? (Number.isFinite(untilOf(job)) ? untilOf(job) : undefined) : job.state === 'ended' && job.stopDueAt ? Date.parse(job.stopDueAt) : undefined;
      if (due !== undefined && (earliest === undefined || due < earliest)) earliest = due;
    }
    return earliest;
  }

  /** How long the timer waits: the time to the earliest due time, a minute at most. */
  sleepMs(): number {
    const earliest = this.earliestDueAt();
    if (earliest === undefined) return TIMER_MAX_SLEEP_MS;
    return Math.min(Math.max(earliest - this.now(), TIMER_MIN_SLEEP_MS), TIMER_MAX_SLEEP_MS);
  }

  /**
   * One pass over the jobs: a job whose due time has come takes its tick, and a
   * job whose due time stands ahead of the clock, because the clock went back,
   * is re-armed from that instant.
   */
  async pass(): Promise<void> {
    if (this.finish) {
      for (const job of this.endsDue(this.now())) {
        try {
          await this.end(job);
        } catch (error) {
          this.log(`schedule: job ${job.name} (${job.id}) could not take its end: ${(error as Error).message}`);
        }
      }
    }
    for (const job of activeJobs(this.store)) {
      const now = this.now();
      const waiting = this.backoff.get(job.id);
      // A job that failed its pass waits out its own backoff, so one bad job costs one try per step rather than one a second.
      if (waiting && now < waiting.until) continue;
      const current = this.store.job(job.id);
      if (!current || current.state !== 'active') {
        this.backoff.delete(job.id);
        continue;
      }
      try {
        const dueAt = Date.parse(current.nextDueAt);
        if (dueAt <= now) await this.tick(current, now);
        else {
          const first = nextDue(parseForJob(current.schedule), now, Date.parse(current.createdAt));
          if (first !== undefined && first < dueAt) await this.rearm(current, now);
        }
        this.backoff.delete(job.id);
      } catch (error) {
        // A job that cannot be read or written is its own defect, and it never stops the clock over the others.
        this.fail(current, now, error as Error);
      }
    }
  }

  /** A job whose pass threw waits again after a doubling step, and its log line is one per step. */
  private fail(job: JobRecord, now: number, error: Error): void {
    const failures = (this.backoff.get(job.id)?.failures ?? 0) + 1;
    const wait = Math.min(TIMER_MIN_SLEEP_MS * 2 ** (failures - 1), TIMER_MAX_SLEEP_MS);
    this.backoff.set(job.id, { failures, until: now + wait });
    this.log(`schedule: job ${job.name} (${job.id}) failed its pass, ${failures} in a row, so it is tried again in ${Math.round(wait / 1000)} s: ${error.message}`);
  }

  /** Run the clock: a pass at once, then a wait, until `stop` or `stop()`. */
  async runTimer(options: { stop?: () => boolean } = {}): Promise<void> {
    this.running = true;
    try {
      while (!this.finished) {
        await this.pass();
        if (options.stop?.() || this.finished) break;
        await this.sleep(this.sleepMs());
      }
    } finally {
      this.running = false;
    }
  }

  /** Start the clock in the background, and answer the run so a caller can wait for it after `stop()`. */
  start(): Promise<void> {
    this.finished = false;
    this.run = this.runTimer();
    return this.run;
  }

  /** Whether the clock has been told to stop. */
  get stopped(): boolean {
    return this.finished;
  }

  /**
   * Stop the clock, cutting its wait short, and wait for the tick in flight to
   * finish. A daemon that closed without this could release its home while a
   * tick still held the job's lock mid-act, and the spawn inside that act
   * would be cut in half.
   */
  async stop(): Promise<void> {
    this.finished = true;
    this.wake();
    if (this.run) await this.run.catch(() => {});
  }

  /** Cut the wait short, so a job added by a call takes its tick now rather than at the next minute. */
  wake(): void {
    for (const cut of [...this.cuts]) cut();
  }

  /** Whether the clock's run is going, which a test reads. */
  get alive(): boolean {
    return this.running;
  }

  private async tick(job: JobRecord, now: number): Promise<void> {
    const key = `schedule:${job.id}`;
    try {
      await withChildLock(
        key,
        `job ${job.name}`,
        'ticked',
        async () => {
          const current = this.store.job(job.id);
          if (!current || current.state !== 'active') return;
          const window = dueWindow(current, this.now());
          if (window.covers === 0) return;
          const acted = await this.act(current, window);
          recordTick(this.store, job.id, { ...(typeof acted === 'string' ? { action: acted } : (acted ?? { action: 'noop' })), now: this.now() });
        },
        this.now,
        undefined,
        { action: 'ticked' },
      );
    } catch (error) {
      if (!(error instanceof ChildBusyError)) throw error;
      const due = `${job.id}:${job.nextDueAt}`;
      if (this.counted.has(due)) return;
      this.counted.add(due);
      coalesceTick(this.store, job.id, Date.parse(job.nextDueAt));
      this.log(`schedule: job ${job.name} holds its lock at ${new Date(now).toISOString()}, so its tick at ${job.nextDueAt} is coalesced`);
    }
  }

  /** The end under the job's lock, so it never meets a tick or a replace half way (model/Schedule.tla, Stop). */
  private async end(job: JobRecord): Promise<void> {
    try {
      await withChildLock(`schedule:${job.id}`, `job ${job.name}`, 'ended', async () => {
        const current = this.store.job(job.id);
        if (current) await (this.finish as NonNullable<typeof this.finish>)(current, this.now());
      }, this.now, undefined, { action: 'ended' });
    } catch (error) {
      // A tick or a replace holds the job: the next pass takes the end.
      if (!(error instanceof ChildBusyError)) throw error;
    }
  }

  private async rearm(job: JobRecord, now: number): Promise<void> {
    try {
      await withChildLock(`schedule:${job.id}`, `job ${job.name}`, 're-armed', async () => rearmJob(this.store, job.id, now), this.now, undefined, { action: 're-armed' });
      this.log(`schedule: job ${job.name} was re-armed from ${job.nextDueAt} to the next due time after ${new Date(now).toISOString()}`);
    } catch (error) {
      if (!(error instanceof ChildBusyError)) throw error;
    }
  }

  /** A wait that `wake()` cuts short, whichever wait the caller brought. */
  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        this.cuts.delete(done);
        resolve();
      };
      this.cuts.add(done);
      void this.wait(ms).then(done, done);
    });
  }

  /** The default wait: a timer that ends after its time and leaves the process free to exit. */
  private timer(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const handle = setTimeout(resolve, ms);
      handle.unref?.();
    });
  }
}
