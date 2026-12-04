// What `bellwether doctor` says about scheduled jobs
// (docs/design/scheduled-spawns.md, "Options for the clock"): one `schedule:`
// line per job with the time it next comes due, and a `warn` line for a machine
// whose daemon no service manager starts, or where no daemon runs at all, so
// nothing ticks. Pure over what it is given, so a test states each line.
import type { JobRecord } from './schedule-types.ts';
import type { ParentRecord } from './types.ts';

export interface ScheduleReportInput {
  jobs: readonly JobRecord[];
  parents: readonly ParentRecord[];
  /** Whether a daemon runs on this machine now. */
  daemonRunning: boolean;
  /** Whether a service manager runs this machine's daemon, or undefined when doctor could not tell. */
  serviceUnit?: boolean;
  now: number;
}

function due(now: number, at: string): string {
  const minutes = Math.round((Date.parse(at) - now) / 60_000);
  if (minutes < 0) return `${-minutes} min late`;
  if (minutes < 120) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `in ${hours} h` : `in ${Math.round(hours / 24)} d`;
}

function levelOf(job: JobRecord): string {
  if (job.state === 'active') return 'ok  ';
  return job.state === 'paused' ? 'warn' : 'info';
}

/** One `schedule:` line for each job, then the warning the machine's daemon deserves. */
export function scheduleLines(input: ScheduleReportInput): string[] {
  const lines: string[] = [];
  for (const job of input.jobs) {
    const level = levelOf(job);
    const owner = job.owner;
    const parent = input.parents.find((record) => record.id === owner);
    const who = parent ? owner : `${owner} (no record on this machine)`;
    const agent = job.current ? `, agent ${job.current.childId} since ${job.current.spawnedAt}` : ', no agent yet';
    const next = job.state === 'active' ? `next ${job.nextDueAt} (${due(input.now, job.nextDueAt)})` : `ended ${job.until}`;
    lines.push(`${level}  schedule: ${job.name} (${job.id}) of ${who}, ${job.state}, ${next}${agent}, ${job.coalesced} coalesced`);
  }
  const active = input.jobs.filter((job) => job.state === 'active').length;
  if (active && !input.daemonRunning) lines.push(`warn  schedule: ${active} job${active === 1 ? '' : 's'} on this machine, and no daemon runs here, so nothing ticks until a session starts one`);
  else if (active && input.serviceUnit === false) lines.push(`warn  schedule: ${active} job${active === 1 ? '' : 's'} on this machine, and no service manager starts the daemon, so a job ticks only while a session keeps the daemon up. docs/watches.md shows a user unit that starts it`);
  return lines;
}
