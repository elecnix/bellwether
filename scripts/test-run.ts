// Runs a tier's test files, a few at once, each in a process of its own, and
// bounds each file (issue #583).
//
// `node --test` applies --test-timeout to each test and never to a file. A file
// whose tests all settle but which leaves a handle open, such as a socket, an
// interval or a client that keeps reconnecting, keeps its process alive, and
// the run then waits on it without a word. This runner gives every file a
// bound. Past it, the runner asks the file for its open handles, prints them
// with the file's name, kills the file and fails the run.
//
// A file can also start processes that outlive it: a detached daemon, a fake
// harness, a fake ssh. Each file runs in a process group of its own, under a
// token in its environment that every process it starts inherits. When the
// file ends or meets its bound, the runner kills the group and every process
// on the machine whose environment carries that token, so nothing a file
// started keeps running after it.
//
// Usage: node scripts/test-run.ts --concurrency=4 --test-timeout=120000
//          --file-timeout=900000 --import ./test/fixtures/isolation.ts
//          "test/integration/**/*.test.ts"
// Every other flag that starts with --test goes to each file as it is.
//
// Four files at once is the default, because each integration file starts its
// own daemons, fake machines, ssh stand-ins and git, and a machine that also
// runs agents needs its cores. Measured on a 16-core machine: four files take
// 37 s at a 532 MiB peak, fifteen take 22 s at 1 GiB, and two take 67 s at
// 347 MiB.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runsAsScript } from './entry.ts';

/** The variable that marks every process one file started, with that file's own token. */
export const RUN_TOKEN_VARIABLE = 'BELLWETHER_TEST_RUN_TOKEN';
/** The variable that names the file a process runs, so the preload answers for that file and no process it starts. */
export const RUN_FILE_VARIABLE = 'BELLWETHER_TEST_RUN_FILE';
/** The variable that gives each file the per-test timeout it runs under. */
export const TEST_TIMEOUT_VARIABLE = 'BELLWETHER_TEST_TIMEOUT_MS';
/** The line the preload writes ahead of a file's open handles, when the runner asks for them. */
export const HANDLES_MARKER = '[test-run] open handles:';
/** The signal that asks a file for its open handles. */
export const HANDLES_SIGNAL = 'SIGUSR2';
/** The file a file's preload writes its temporary root's path to, so the runner can check the root once the file ends (issue #605). */
export const ROOT_RECORD_VARIABLE = 'BELLWETHER_TEST_ROOT_RECORD';

export interface RunOptions {
  files: string[];
  concurrency: number;
  /** How long one file may run, from its start to its exit. */
  fileTimeoutMs: number;
  /** Flags for each file's node process, such as --import and --test-timeout. */
  nodeFlags: string[];
  cwd: string;
  write: (text: string) => void;
}

export interface FileResult {
  file: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  ms: number;
  /** Whether the file met its bound and the runner ended it. */
  bounded: boolean;
  /** What each process the file left behind ran, which the runner then killed. */
  leftover: string[];
  /** The temporary root the file left behind, with what it held, which the runner then removed. */
  rootLeft?: { root: string; entries: string[] };
  /** Whether a write the file made ran out of quota. */
  quota: boolean;
}

/** Whether a file's run failed: a test failed, the file met its bound, or it left its temporary root. */
export function failedRun(result: FileResult): boolean {
  return result.code !== 0 || result.bounded || result.rootLeft !== undefined;
}

interface Parsed {
  concurrency: number;
  fileTimeoutMs: number;
  nodeFlags: string[];
  patterns: string[];
}

/** The runner's own flags, the flags each file's node gets, and the file patterns. */
export function parseArgs(argv: string[]): Parsed {
  let concurrency = 4;
  let fileTimeoutMs = 900_000;
  const nodeFlags: string[] = [];
  const patterns: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i] as string;
    const [flag, inline] = word.startsWith('--') && word.includes('=') ? [word.slice(0, word.indexOf('=')), word.slice(word.indexOf('=') + 1)] : [word, undefined];
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === '--concurrency') concurrency = positive(flag, value());
    else if (flag === '--file-timeout') fileTimeoutMs = positive(flag, value());
    else if (flag === '--import') nodeFlags.push('--import', value());
    else if (flag.startsWith('--test-') || flag === '--disable-warning') nodeFlags.push(inline === undefined ? flag : `${flag}=${inline}`);
    else if (flag.startsWith('--')) throw new Error(`test-run does not know ${flag}`);
    else patterns.push(word);
  }
  if (!patterns.length) throw new Error('test-run needs at least one file or pattern');
  return { concurrency, fileTimeoutMs, nodeFlags, patterns };
}

function positive(flag: string, value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new Error(`${flag} takes a positive whole number, and ${JSON.stringify(value)} is not one`);
  return number;
}

/** The files the patterns name, sorted, each once. A pattern that names nothing is an error, as it is for node --test. */
export function expand(patterns: string[], cwd: string): string[] {
  const files = new Set<string>();
  for (const pattern of patterns) {
    const found = fs.globSync(pattern, { cwd }).filter((file) => fs.statSync(path.resolve(cwd, file)).isFile());
    if (!found.length) throw new Error(`no test file matches ${pattern}`);
    for (const file of found) files.add(file);
  }
  return [...files].sort();
}

/**
 * The pid and command of each process whose environment carries `token`.
 * Linux answers from /proc and macOS from `ps -E`. A process of another user
 * hides its environment, and no file of this run starts one.
 */
export function carrying(token: string, proc = '/proc'): { pid: number; command: string }[] {
  return carryingVariable(RUN_TOKEN_VARIABLE, token, proc);
}

/** Room for `ps -E` to list every process with its environment, as `src/core/move-leftovers.ts` gives it. */
const PS_MAX_BUFFER = 64 * 1024 * 1024;

/** The pid and command of each process whose environment sets `name` to `value`, such as a lab's root (issue #506). */
export function carryingVariable(name: string, value: string, proc = '/proc'): { pid: number; command: string }[] {
  const marker = `${name}=${value}`;
  const found: { pid: number; command: string }[] = [];
  if (fs.existsSync(path.join(proc, 'self', 'environ'))) {
    for (const name of fs.readdirSync(proc)) {
      if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
      try {
        if (!fs.readFileSync(path.join(proc, name, 'environ'), 'utf8').split('\0').includes(marker)) continue;
        found.push({ pid: Number(name), command: fs.readFileSync(path.join(proc, name, 'cmdline'), 'utf8').split('\0').filter(Boolean).join(' ') });
      } catch {
        // A process that exited while the table was read, or one of another user.
      }
    }
    return found;
  }
  try {
    // The listing holds every process's whole environment, which on a machine
    // that runs agents passes execFileSync's default buffer of 1 MiB. Past it
    // the call throws ENOBUFS, and the runner would find no process at all.
    const listing = execFileSync('ps', ['-A', '-ww', '-E', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: PS_MAX_BUFFER });
    for (const line of listing.split('\n')) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!match || !` ${match[2]} `.includes(` ${marker} `) || Number(match[1]) === process.pid) continue;
      found.push({ pid: Number(match[1]), command: (match[2] ?? '').split(` ${name}=`)[0] ?? '' });
    }
  } catch {
    // No ps: the group kill is all the runner can do.
  }
  return found;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has no process left.
  }
}

/**
 * End every process a file started: its process group, then each process
 * anywhere on the machine that carries its token, such as a detached daemon.
 * Each gets SIGTERM, so a daemon can let go of its lock, and SIGKILL when it
 * is still there after the grace.
 */
export async function reap(group: number, token: string, graceMs = 2_000): Promise<string[]> {
  const left = carrying(token);
  signalGroup(group, 'SIGTERM');
  for (const { pid } of left) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Gone already.
    }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && left.some(({ pid }) => alive(pid))) await new Promise((resolve) => setTimeout(resolve, 50));
  signalGroup(group, 'SIGKILL');
  for (const { pid } of [...left, ...carrying(token)]) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
  return left.map(({ command }) => command);
}

/**
 * The per-test timeout a file runs under, as BELLWETHER_TEST_TIMEOUT_MS, so a
 * wait in a test takes its deadline from the suite's and not from a number of
 * its own (test/fixtures/until.ts, issue #481).
 */
function testTimeoutEnv(nodeFlags: string[]): Record<string, string> {
  const flag = nodeFlags.find((entry) => entry.startsWith('--test-timeout='));
  return flag ? { [TEST_TIMEOUT_VARIABLE]: flag.slice('--test-timeout='.length) } : {};
}

/** Run one file under its bound, and end everything it started. */
export function runFile(file: string, options: Pick<RunOptions, 'fileTimeoutMs' | 'nodeFlags' | 'cwd'>, onStart?: (child: ChildProcess, token: string) => void): Promise<FileResult & { output: string }> {
  const token = randomUUID();
  const started = Date.now();
  const record = path.join(os.tmpdir(), `bw-test-root-${token}`);
  const child = spawn(process.execPath, [...options.nodeFlags, file], {
    cwd: options.cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...testTimeoutEnv(options.nodeFlags), [RUN_TOKEN_VARIABLE]: token, [RUN_FILE_VARIABLE]: path.resolve(options.cwd, file), [ROOT_RECORD_VARIABLE]: record },
  });
  onStart?.(child, token);
  let output = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
  let bounded = false;
  const bound = setTimeout(() => {
    bounded = true;
    // Ask for the handles, then give the file a moment to write them.
    try {
      child.kill(HANDLES_SIGNAL);
    } catch {
      // It exited between the timer and the signal.
    }
    setTimeout(() => signalGroup(child.pid as number, 'SIGKILL'), 2_000).unref();
  }, options.fileTimeoutMs);
  return new Promise((resolve) => {
    child.on('close', (code, signal) => {
      clearTimeout(bound);
      void reap(child.pid as number, token).then((leftover) => {
        const ms = Date.now() - started;
        if (bounded) output += `\n✖ ${file} did not exit within its bound of ${seconds(options.fileTimeoutMs)}, so the runner ended it. A test that settles cannot end the file while a handle stays open.\n`;
        if (leftover.length) output += `\n⚠ ${file} left ${leftover.length} process${leftover.length === 1 ? '' : 'es'} running, which the runner ended:\n${leftover.map((command) => `  ${command}`).join('\n')}\n`;
        // Every process the file started has ended, so its temporary root is
        // gone unless something wrote there after the preload removed it.
        const rootLeft = leftRoot(record);
        if (rootLeft && code === 0 && !bounded) output += `\n✖ ${file} left its temporary root ${rootLeft.root} behind, holding ${rootLeft.entries.join(', ') || 'nothing'}, which the runner removed. A process that writes there after the file's preload removed the root is still running when the file ends, or it was started by an exit handler.\n`;
        const quota = code !== 0 && /\bEDQUOT\b/.test(output);
        if (quota) output += `\n✖ ${file} failed on a full disk: a write returned EDQUOT, so the quota on ${os.tmpdir()} ran out. The failure says nothing about the code. Free space there, or point TMPDIR at a file system with room, and run the file again.\n`;
        resolve({ file, code, signal, ms, bounded, leftover, ...(rootLeft && code === 0 && !bounded ? { rootLeft } : {}), quota, output });
      });
    });
  });
}

/** The temporary root a file's preload recorded, when it still exists, with what it holds. The runner removes both. */
function leftRoot(record: string): { root: string; entries: string[] } | undefined {
  let root: string;
  try {
    root = fs.readFileSync(record, 'utf8').trim();
  } catch {
    return undefined;
  } finally {
    fs.rmSync(record, { force: true });
  }
  if (!root || !fs.existsSync(root)) return undefined;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(root).sort();
  } catch {
    // A root that is not a directory any more still counts.
  }
  fs.rmSync(root, { recursive: true, force: true });
  return { root, entries };
}

function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10} s`;
}

/** Each file running now, with its token. */
const RUNNING = new Map<ChildProcess, string>();

/** Run every file, `concurrency` at once, print each file's output when it ends, then a summary. */
export async function runAll(options: RunOptions): Promise<FileResult[]> {
  const queue = [...options.files];
  const results: FileResult[] = [];
  const worker = async (): Promise<void> => {
    for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
      let running: ChildProcess | undefined;
      const result = await runFile(file, options, (child, token) => {
        running = child;
        RUNNING.set(child, token);
      });
      if (running) RUNNING.delete(running);
      const ok = !failedRun(result);
      options.write(`${ok ? '✔' : '✖'} ${file} (${seconds(result.ms)})\n${result.output.replace(/\n*$/, '\n')}\n`);
      results.push(result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency, options.files.length) }, worker));
  const failed = results.filter(failedRun);
  const leaking = results.filter((result) => result.leftover.length);
  options.write(`test-run: ${results.length} file${results.length === 1 ? '' : 's'}, ${results.length - failed.length} passed, ${failed.length} failed.\n`);
  for (const result of failed) options.write(`  ✖ ${result.file}${result.bounded ? `: ended at its bound of ${seconds(options.fileTimeoutMs)}` : result.signal ? `: ended by ${result.signal}` : result.rootLeft ? `: left its temporary root ${result.rootLeft.root}` : result.quota ? ': a write ran out of quota' : ''}\n`);
  for (const result of leaking) options.write(`  ⚠ ${result.file}: left ${result.leftover.length} process${result.leftover.length === 1 ? '' : 'es'}, ended by the runner\n`);
  return results;
}

if (runsAsScript(import.meta.url)) {
  let parsed: Parsed;
  let files: string[];
  try {
    parsed = parseArgs(process.argv.slice(2));
    files = expand(parsed.patterns, process.cwd());
  } catch (error) {
    process.stderr.write(`test-run: ${(error as Error).message}\n`);
    process.exit(2);
  }
  // A runner stopped by a person or a slot script ends what it started first.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => {
      for (const [child, token] of RUNNING) {
        signalGroup(child.pid as number, 'SIGKILL');
        for (const { pid } of carrying(token)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Gone already.
          }
        }
      }
      process.exit(130);
    });
  }
  const results = await runAll({ files, concurrency: parsed.concurrency, fileTimeoutMs: parsed.fileTimeoutMs, nodeFlags: parsed.nodeFlags, cwd: process.cwd(), write: (text) => process.stdout.write(text) });
  process.exitCode = results.some(failedRun) ? 1 : 0;
}
