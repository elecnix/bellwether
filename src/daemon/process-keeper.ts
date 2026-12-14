// The process-keeping half of supervision, shared by every supervisor the
// daemon runs (docs/design/workflows.md, "The runner"): a watch plugin and a
// workflow's runner each run as a process group of their own. This module ends
// a group, records and ends one an earlier daemon left behind, computes the
// doubling wait before a restart, and watches the resident memory of each
// group that has a ceiling, with one timer for all of them.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** End a whole process group, ignoring one that is already gone. */
export function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/** The wait before the next start, doubling from `startMs` with each crash since the last healthy run. */
export function backoffWait(crashes: number, startMs: number, maxMs: number): number {
  return Math.min(startMs * 2 ** Math.max(0, crashes - 1), maxMs);
}

interface PidFile {
  pid: number;
  startTime: string;
  command: string[];
}

/** When a process started, as the OS reports it, so a reused pid never reads as the process it was. */
export function processStartTime(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command may hold spaces and parentheses, so the fields count from the last ')'.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[19];
  } catch {
    // Not Linux, or not there.
  }
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

/** The command line of a running process, as the OS reports it. */
function processCommand(pid: number): string[] | undefined {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
  } catch {
    // Not Linux, or not there.
  }
  try {
    const out = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out ? out.split(/\s+/) : undefined;
  } catch {
    return undefined;
  }
}

/** Record a started process, so the next daemon can end it if this one stops first. */
export function writePidFile(file: string, pid: number, command: string[]): void {
  const record: PidFile = { pid, startTime: processStartTime(pid) ?? '', command };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/**
 * End a process an earlier daemon left running, before a new one starts, so at
 * most one process does its work. Only a process whose pid, start time and
 * command all match the pid file is ended: a pid the OS gave to another
 * program is left alone. `label` says what the process was, for the log.
 */
export function endLeftover(file: string, label: string, log: (message: string) => void = () => {}): boolean {
  let recorded: PidFile;
  try {
    recorded = JSON.parse(fs.readFileSync(file, 'utf8')) as PidFile;
  } catch {
    return false;
  }
  fs.rmSync(file, { force: true });
  if (!recorded.pid || !recorded.startTime) return false;
  if (processStartTime(recorded.pid) !== recorded.startTime) return false;
  const command = processCommand(recorded.pid);
  const first = recorded.command[0] ? path.basename(recorded.command[0]) : '';
  if (!command || !command.some((part) => path.basename(part) === first) || !recorded.command.slice(1).every((part) => command.includes(part))) return false;
  log(`${label}: ending the process ${recorded.pid} an earlier daemon left running`);
  killGroup(recorded.pid, 'SIGKILL');
  return true;
}

/**
 * The resident size in KiB of every process group on the machine, from one
 * `ps`. A group's size is the sum over its processes, so a plugin that starts
 * helpers is measured whole.
 */
export function groupResidentKib(): Map<number, number> {
  const sizes = new Map<number, number>();
  let out: string;
  try {
    out = execFileSync('ps', ['-A', '-o', 'pgid=,rss='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return sizes;
  }
  for (const line of out.split('\n')) {
    const [pgid, rss] = line.trim().split(/\s+/).map(Number);
    if (!pgid || rss === undefined || !Number.isFinite(rss)) continue;
    sizes.set(pgid, (sizes.get(pgid) ?? 0) + rss);
  }
  return sizes;
}

/** How often the memory watch samples, unless a supervisor asks otherwise. */
export const MEMORY_CHECK_MS = 2_000;

export interface MemoryWatchOptions {
  intervalMs?: number;
  /** The size of each process group in KiB. A test gives its own. */
  sample?: () => Map<number, number>;
  setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (timer: NodeJS.Timeout) => void;
}

interface Kept {
  ceilingKib: number;
  onOver: (residentMb: number) => void;
}

/**
 * The memory ceiling of each kept process group, watched by one timer for all
 * of them. A group past its ceiling is reported once, with its size in MiB,
 * and dropped from the watch: ending it is the caller's act. The timer runs
 * only while a group is kept.
 */
export class MemoryWatch {
  private readonly kept = new Map<number, Kept>();
  private timer: NodeJS.Timeout | undefined;
  private readonly intervalMs: number;
  private readonly sample: () => Map<number, number>;
  private readonly setTimer: (fn: () => void, ms: number) => NodeJS.Timeout;
  private readonly clearTimer: (timer: NodeJS.Timeout) => void;

  constructor(options: MemoryWatchOptions = {}) {
    this.intervalMs = options.intervalMs ?? MEMORY_CHECK_MS;
    this.sample = options.sample ?? groupResidentKib;
    this.setTimer = options.setTimer ?? ((fn, ms) => setInterval(fn, ms));
    this.clearTimer = options.clearTimer ?? ((timer) => clearInterval(timer));
  }

  /** Watch the group led by `pgid` against a ceiling of `ceilingMb` MiB. */
  keep(pgid: number, ceilingMb: number, onOver: (residentMb: number) => void): void {
    this.kept.set(pgid, { ceilingKib: ceilingMb * 1024, onOver });
    if (!this.timer) {
      this.timer = this.setTimer(() => this.check(), this.intervalMs);
      this.timer.unref?.();
    }
  }

  /** Stop watching a group, as its supervisor does when it exits. */
  release(pgid: number): void {
    this.kept.delete(pgid);
    this.stopWhenEmpty();
  }

  /** Sample every kept group once, and report each one past its ceiling. */
  check(): void {
    if (!this.kept.size) return this.stopWhenEmpty();
    const sizes = this.sample();
    for (const [pgid, kept] of [...this.kept]) {
      const kib = sizes.get(pgid);
      if (kib === undefined || kib <= kept.ceilingKib) continue;
      this.kept.delete(pgid);
      kept.onOver(Math.round(kib / 1024));
    }
    this.stopWhenEmpty();
  }

  /** Drop every kept group and the timer, as the daemon that built this watch does at its close. */
  stop(): void {
    this.kept.clear();
    this.stopWhenEmpty();
  }

  private stopWhenEmpty(): void {
    if (this.kept.size || !this.timer) return;
    this.clearTimer(this.timer);
    this.timer = undefined;
  }
}
