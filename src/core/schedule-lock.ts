// The job's lock, for a caller that should wait for it rather than give up at
// once (issue #631). The clock's tick, the end at the until and the stop an
// hour later each hold `schedule:<job id>` while they read and write the job,
// and a replace takes the same lock, so it never reactivates a job half way
// through its stop. The tick itself never waits: a busy lock there coalesces.
import { ChildBusyError, withChildLock } from './child-lock.ts';
import { ScheduleRefused } from './schedules.ts';

/** How long a caller waits for the job by default, which covers a tick's spawn. */
export const JOB_LOCK_WAIT_MS = 30_000;

const HOLDERS: Record<string, string> = { ticked: 'its tick', ended: 'its end', 're-armed': 'its clock' };

/** Run `work` under a group's lock, which covers a change to the agent its jobs share (issue #809). */
export async function underGroupLock<T>(group: string, work: () => Promise<T>, options: { waitMs?: number; stepMs?: number } = {}): Promise<T> {
  const deadline = Date.now() + (options.waitMs ?? JOB_LOCK_WAIT_MS);
  for (;;) {
    try {
      return await withChildLock(`schedule-group:${group}`, 'the job group', 'ticked', work);
    } catch (error) {
      if (!(error instanceof ChildBusyError) || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, options.stepMs ?? 25));
    }
  }
}

/** Run `work` under the job's lock, waiting up to `waitMs` for a holder to let go. */
export async function underJobLock<T>(job: { id: string; name: string }, purpose: string, work: () => Promise<T>, options: { waitMs?: number; stepMs?: number } = {}): Promise<T> {
  const deadline = Date.now() + (options.waitMs ?? JOB_LOCK_WAIT_MS);
  for (;;) {
    try {
      return await withChildLock(`schedule:${job.id}`, `job ${job.name}`, purpose, work);
    } catch (error) {
      if (!(error instanceof ChildBusyError)) throw error;
      if (Date.now() >= deadline) throw new ScheduleRefused(`Job ${job.name} is busy: ${HOLDERS[error.holder.purpose] ?? `a ${error.holder.purpose} call`} holds it. Call again in a minute.`);
      await new Promise((resolve) => setTimeout(resolve, options.stepMs ?? 250));
    }
  }
}
