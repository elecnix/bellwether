// The supervisor of each workflow's runner (docs/design/workflows.md, "The
// runner"). A runner is a node process in a group of its own, with a scrubbed
// environment, a heap limit and a memory ceiling, that speaks the frames of
// src/workflows/protocol.ts on its standard input and output. The supervisor
// reads its frames, hands each call to the engine, and reports how a runner
// ended. It never restarts one: the engine counts the crash and decides, with
// `restartDelay` for the wait.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { entryFile } from '../core/layout.ts';
import { workflowRunnerPidPath } from '../core/paths.ts';
import { formatToRunner, MAX_FRAME_BYTES, parseRunnerFrame, type FromRunner, type ToRunner } from '../workflows/protocol.ts';
import { backoffWait, endLeftover, killGroup, MemoryWatch, writePidFile } from './process-keeper.ts';

/** A runner's memory ceiling in MiB, unless the start names another. */
export const RUNNER_MEMORY_MB = 512;
/** No frame for this long, heartbeat included, means the script holds the event loop. */
export const RUNNER_STALL_MS = 10_000;
const STOP_GRACE_MS = 2_000;
const STDERR_TAIL = 5;

/** The variables a runner sees. A provider key, a token and the SSH agent socket never reach it. */
const BASE_ENV = ['PATH', 'HOME', 'LANG', 'TMPDIR'];

/** The wait before the engine starts a runner again, doubling from 1 s to 5 minutes. */
export function restartDelay(crashesSoFar: number): number {
  return backoffWait(crashesSoFar, 1_000, 300_000);
}

export interface RunnerHandlers {
  onCall(workflowId: string, frame: Extract<FromRunner, { type: 'call' }>, reply: (answer: Extract<ToRunner, { type: 'result' }>) => void): void;
  onPhase?(workflowId: string, name: string): void;
  onLog?(workflowId: string, text: string): void;
  onReturn(workflowId: string, value: unknown): void;
  /** The runner ended without a return: cause is 'throw' | 'loop' | 'memory' | 'exit' | 'signal' | 'frame'. */
  onCrash(workflowId: string, cause: string, detail: string): void;
}

export interface RunnerStart {
  workflowId: string;
  script: string;
  args: unknown;
  budget: { maxSteps: number; maxConcurrent: number; wallMs?: number };
  /** The ceiling on the runner's group, and its heap limit, in MiB. 512 when absent. */
  memoryMb?: number;
}

export interface WorkflowSupervisorOptions {
  handlers: RunnerHandlers;
  /** The program and arguments that run a runner. The packaged runner under this node by default. */
  command?: () => string[];
  log?: (message: string) => void;
  stallMs?: number;
  memoryWatch?: MemoryWatch;
  memoryCheckMs?: number;
  stopGraceMs?: number;
}

interface Running {
  workflowId: string;
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  buffered: string;
  stderrTail: string[];
  /** Why the supervisor ended the runner, when it did. */
  cause?: { cause: string; detail: string };
  thrown?: string;
  returned: boolean;
  stopping: boolean;
  stall?: NodeJS.Timeout;
  exited: Promise<void>;
}

function defaultCommand(): string[] {
  return [process.execPath, '--disable-warning=ExperimentalWarning', entryFile('workflows/runner')];
}

export class WorkflowSupervisor {
  private readonly runs = new Map<string, Running>();
  private readonly memory: MemoryWatch;
  /** Whether this supervisor built its memory watch, and so stops it in stopAll. */
  private readonly ownsMemory: boolean;
  private readonly log: (message: string) => void;
  private readonly options: WorkflowSupervisorOptions;

  constructor(options: WorkflowSupervisorOptions) {
    this.options = options;
    // The daemon passes the watch it built and stops at its close; a supervisor without one builds its own.
    this.ownsMemory = options.memoryWatch === undefined;
    this.memory = options.memoryWatch ?? new MemoryWatch(options.memoryCheckMs === undefined ? {} : { intervalMs: options.memoryCheckMs });
    this.log = options.log ?? (() => {});
  }

  isRunning(workflowId: string): boolean {
    return this.runs.has(workflowId);
  }

  /** Start a workflow's runner, after ending one an earlier daemon left running. */
  start(start: RunnerStart): void {
    if (this.runs.has(start.workflowId)) throw new Error(`the workflow ${start.workflowId} has a runner already`);
    const pidFile = workflowRunnerPidPath(start.workflowId);
    endLeftover(pidFile, `workflow ${start.workflowId}`, this.log);
    const memoryMb = start.memoryMb ?? RUNNER_MEMORY_MB;
    const [program, ...rest] = (this.options.command ?? defaultCommand)() as [string, ...string[]];
    // The heap limit stops V8 before the ceiling does, so most overruns end with V8's own message.
    const argv = [`--max-old-space-size=${memoryMb}`, ...rest];
    const child = spawn(program, argv, { env: this.env(start.workflowId), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let resolveExit: () => void = () => {};
    const run: Running = { workflowId: start.workflowId, child, buffered: '', stderrTail: [], returned: false, stopping: false, exited: new Promise<void>((resolve) => (resolveExit = resolve)) };
    this.runs.set(start.workflowId, run);
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      run.cause ??= { cause: 'exit', detail: `the runner did not start: ${error.message}` };
    });
    child.stdout.on('data', (chunk: Buffer) => this.read(run, chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      run.stderrTail = [...run.stderrTail, ...text.split('\n').filter(Boolean)].slice(-STDERR_TAIL);
    });
    child.on('close', (code, signal) => {
      this.exited(run, code, signal);
      resolveExit();
    });
    if (child.pid) {
      fs.mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 });
      writePidFile(pidFile, child.pid, [program, ...argv]);
      const pid = child.pid;
      this.memory.keep(pid, memoryMb, (usedMb) => {
        if (run.stopping) return;
        run.cause ??= { cause: 'memory', detail: `the runner used ${usedMb} MiB, over the ${memoryMb} MiB ceiling` };
        killGroup(pid, 'SIGKILL');
      });
    }
    this.armStall(run);
    this.send(run, { type: 'init', workflowId: start.workflowId, script: start.script, args: start.args, budget: start.budget });
  }

  /** Stop a runner the engine no longer needs. No crash is reported for it. */
  async stop(workflowId: string): Promise<void> {
    const run = this.runs.get(workflowId);
    if (!run) return;
    if (!run.stopping) {
      run.stopping = true;
      if (run.stall) clearTimeout(run.stall);
      this.send(run, { type: 'stop' });
      run.child.stdin.end();
      const grace = this.options.stopGraceMs ?? STOP_GRACE_MS;
      const soft = setTimeout(() => killGroup(run.child.pid, 'SIGTERM'), grace);
      const hard = setTimeout(() => killGroup(run.child.pid, 'SIGKILL'), grace + 1_000);
      soft.unref?.();
      hard.unref?.();
      await run.exited;
      clearTimeout(soft);
      clearTimeout(hard);
      return;
    }
    await run.exited;
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.runs.keys()].map((id) => this.stop(id)));
    if (this.ownsMemory) this.memory.stop();
  }

  private env(workflowId: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const name of BASE_ENV) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    env['BELLWETHER_WORKFLOW_ID'] = workflowId;
    return env;
  }

  private send(run: Running, frame: ToRunner): void {
    if (run.child.stdin.destroyed || run.child.stdin.writableEnded) return;
    run.child.stdin.write(formatToRunner(frame));
  }

  /** End the runner for a cause the supervisor found, once. */
  private end(run: Running, cause: string, detail: string): void {
    if (run.stopping || run.cause) return;
    run.cause = { cause, detail };
    if (run.stall) clearTimeout(run.stall);
    killGroup(run.child.pid, 'SIGKILL');
  }

  private armStall(run: Running): void {
    if (run.stall) clearTimeout(run.stall);
    const ms = this.options.stallMs ?? RUNNER_STALL_MS;
    run.stall = setTimeout(() => this.end(run, 'loop', `the runner sent no frame for ${ms} ms, so its script holds the event loop`), ms);
    run.stall.unref?.();
  }

  private read(run: Running, chunk: Buffer): void {
    if (run.cause || run.stopping) return;
    run.buffered += chunk.toString('utf8');
    let at = run.buffered.indexOf('\n');
    while (at >= 0) {
      const line = run.buffered.slice(0, at);
      run.buffered = run.buffered.slice(at + 1);
      at = run.buffered.indexOf('\n');
      if (!line.trim()) continue;
      if (Buffer.byteLength(line) > MAX_FRAME_BYTES) return this.end(run, 'frame', 'the runner sent a frame over the 1 MiB frame limit');
      let frame: FromRunner;
      try {
        frame = parseRunnerFrame(line);
      } catch (error) {
        return this.end(run, 'frame', (error as Error).message);
      }
      this.armStall(run);
      this.handle(run, frame);
      if (run.cause || run.stopping) return;
    }
    if (Buffer.byteLength(run.buffered) > MAX_FRAME_BYTES) this.end(run, 'frame', 'the runner sent a frame over the 1 MiB frame limit');
  }

  private handle(run: Running, frame: FromRunner): void {
    const id = run.workflowId;
    switch (frame.type) {
      case 'call':
        this.options.handlers.onCall(id, frame, (answer) => {
          // A reply for a runner that exited, or one the engine replaced, goes nowhere.
          if (this.runs.get(id) !== run || run.cause || run.stopping) return;
          this.send(run, answer);
        });
        return;
      case 'phase':
        this.options.handlers.onPhase?.(id, frame.name);
        return;
      case 'log':
        this.options.handlers.onLog?.(id, frame.text);
        return;
      case 'heartbeat':
        return;
      case 'return':
        run.returned = true;
        this.options.handlers.onReturn(id, frame.value);
        return;
      case 'throw':
        run.thrown = frame.error;
    }
  }

  private exited(run: Running, code: number | null, signal: NodeJS.Signals | null): void {
    if (run.stall) clearTimeout(run.stall);
    if (run.child.pid) this.memory.release(run.child.pid);
    if (this.runs.get(run.workflowId) === run) this.runs.delete(run.workflowId);
    fs.rmSync(workflowRunnerPidPath(run.workflowId), { force: true });
    if (run.stopping || run.returned) return;
    const tail = run.stderrTail.length ? `; it printed: ${run.stderrTail.join(' | ')}` : '';
    const crash = run.cause ?? this.classify(run, code, signal, tail);
    this.log(`workflow ${run.workflowId}: the runner ended: ${crash.cause}: ${crash.detail}`);
    this.options.handlers.onCrash(run.workflowId, crash.cause, crash.detail);
  }

  private classify(run: Running, code: number | null, signal: NodeJS.Signals | null, tail: string): { cause: string; detail: string } {
    if (run.thrown !== undefined) return { cause: 'throw', detail: run.thrown };
    if (run.stderrTail.some((line) => /heap out of memory/i.test(line)) || signal === 'SIGABRT' || code === 134) return { cause: 'memory', detail: `the runner's heap passed its limit${tail}` };
    if (signal) return { cause: 'signal', detail: `the runner ended on ${signal}${tail}` };
    return { cause: 'exit', detail: `the runner exited with code ${code} before its script returned${tail}` };
  }
}
