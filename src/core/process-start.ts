// Which process a pid is: the operating system hands a pid out again, so a pid
// somebody wrote down names the same process only while its start time matches.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

/** One column `ps` prints for a process, or undefined when it lists none. */
function ps(pid: number, column: string): string | undefined {
  try {
    return execFileSync('ps', ['-o', `${column}=`, '-p', String(pid)], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** A process's state letter and start time from Linux's /proc, or undefined elsewhere and for a process that is gone. */
function procStat(pid: number): { state: string; start: string } | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command may hold spaces and parentheses, so the fields count from the last ')'.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { state: fields[0] as string, start: fields[19] as string };
  } catch {
    return undefined;
  }
}

/** When a process started, as the OS reports it, so a reused pid never reads as the process it was. */
export function processStartTime(pid: number): string | undefined {
  return procStat(pid)?.start ?? ps(pid, 'lstart');
}

/** Whether a process has ended and only waits for its parent to collect it. */
function defunct(pid: number): boolean {
  return (procStat(pid)?.state ?? ps(pid, 'stat'))?.startsWith('Z') === true;
}

/** When a process started, in epoch milliseconds, to the second. */
function beganAt(pid: number): number | undefined {
  const elapsed = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(ps(pid, 'etime') ?? '');
  if (!elapsed) return undefined;
  const [days, hours, minutes, seconds] = elapsed.slice(1).map((part) => Number(part ?? 0)) as [number, number, number, number];
  return Date.now() - (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1_000;
}

/** What somebody wrote down about a process: its start time, and when it was known to run. */
export interface ProcessMark {
  start?: string | undefined;
  /** A time, in epoch milliseconds, at which that process ran. */
  ranAt?: number | undefined;
}

/** The margin for `ps`, which gives a process's age in whole seconds. */
const AGE_MARGIN_MS = 2_000;

/**
 * Whether the process a mark describes still runs under this pid. The start
 * time decides where both are in the form Linux gives. Where the mark has
 * none, or one in another form, a process that started after `ranAt` is
 * another one. A mark with neither describes nothing, so the answer is no.
 */
export function stillRuns(pid: number, mark: ProcessMark): boolean {
  const start = processStartTime(pid);
  if (start === undefined || defunct(pid)) return false;
  if (mark.start === start) return true;
  if (mark.start !== undefined && /^\d+$/.test(mark.start) && /^\d+$/.test(start)) return false;
  const began = mark.ranAt === undefined ? undefined : beganAt(pid);
  return began !== undefined && began <= (mark.ranAt as number) + AGE_MARGIN_MS;
}

/** Each process's parent, from the process table. Throws when `ps` can't be read. */
export function processParents(): Map<number, number> {
  const parents = new Map<number, number>();
  const table = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 5_000, maxBuffer: 8 * 1024 * 1024 });
  for (const line of table.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) parents.set(Number(match[1]), Number(match[2]));
  }
  return parents;
}
