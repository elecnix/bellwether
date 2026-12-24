// The supervisor: the daemon's one place that runs watch plugins
// (docs/design/watch-plugins.md, "Life cycle"). Each plugin runs as a child
// process in a group of its own, with a scrubbed environment, and speaks
// watch/1 or lines on its pipes. The supervisor commits each event with its
// cursor through src/core/watches.ts before it acknowledges it, pauses a
// plugin whose inbox reaches its cap, restarts one that exits or stalls with a
// doubling wait, and says so to the owner in a health event. It never runs a
// plugin inside the daemon, so a plugin that throws or spins cannot stop the
// registry, the outbox or the relay.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { watchPidPath, watchStateDir, watchStderrPath } from '../core/paths.ts';
import { store as openedStore } from '../core/store/index.ts';
import type { Store } from '../core/store/interface.ts';
import { findPlugin, missingBinaries, readPresets, redactSecrets, resolveSecret, validateParams, WatchRefused, type FoundPlugin, type PluginRoots, type SecretReaders } from '../core/watch-plugins.ts';
import { FrameError, FrameSplitter, InflightWindow, formatDaemonFrame, lineEvent, parsePluginFrame, type DaemonFrame, type PluginFrame, type ToolCaller } from '../core/watch-protocol.ts';
import { CALL_TIMEOUT_MS } from '../core/plugin-tools.ts';
import { backoffWait, endLeftover, killGroup, MemoryWatch, writePidFile } from './process-keeper.ts';
import { commitCursor, commitPluginEvent, inboxAtCap, inboxBelowHalf, recordExit, recordRestart, setWatchState, warnWatch } from '../core/watches.ts';
import { BELLWETHER_VERSION } from '../core/version.ts';
import type { WatchEvent, WatchRecord, WatchState } from '../core/watch-types.ts';

/** How long a plugin has to finish its frame in flight and exit after `stop`. */
export const STOP_GRACE_MS = 5_000;
/** The first wait after a crash, doubled at each further one. */
export const BACKOFF_START_MS = 1_000;
/** The longest wait between two starts, and the retry period of a failing watch. */
export const BACKOFF_MAX_MS = 5 * 60_000;
/** A run that lasted this long resets the doubling. */
const HEALTHY_RUN_MS = 60_000;
/** The size the plugin's log keeps, after which it keeps its newer half. */
const STDERR_CAP_BYTES = 256 * 1024;
/** How many lines of standard error `watch_list` shows. */
const STDERR_TAIL = 5;
/** The variables of the daemon's environment every plugin sees. */
const BASE_ENV = ['PATH', 'HOME', 'LANG', 'TMPDIR'];

export interface SupervisorOptions {
  /** The store the daemon serves. Defaults to the home's. */
  store?: () => Store;
  log?: (message: string) => void;
  now?: () => number;
  /** A committed event, from the plugin or a health event, for the daemon to push to the owner's adapters. */
  onEvent?: (event: WatchEvent) => void;
  /** Where plugins are looked for. A test names its own directories. */
  roots?: PluginRoots;
  /** The presets file. A test names its own. */
  presets?: string;
  secretReaders?: SecretReaders;
  /** The waits, which a test shortens. */
  backoffStartMs?: number;
  backoffMaxMs?: number;
  stopGraceMs?: number;
  /** The daemon's environment, which the plugin's is scrubbed from. */
  env?: NodeJS.ProcessEnv;
  /** A plugin asked to resume a retired agent. The daemon answers each frame it gives `reply`. */
  onResume?: (watchId: string, request: Extract<PluginFrame, { type: 'resume-request' }>, reply: (frame: Extract<DaemonFrame, { type: 'resume-result' }>) => void) => void;
  /** The other machines a watch hears of in `init` and in `machines`, or nothing for a watch that hears of none. */
  machinesFor?: (record: WatchRecord) => string[] | undefined;
  /** The memory watch over plugins whose manifest sets a ceiling: the daemon's, which it stops at its close. Without one, the supervisor builds and stops its own. */
  memoryWatch?: MemoryWatch;
  /** How often a memory watch of the supervisor's own samples, which a test shortens. */
  memoryCheckMs?: number;
}

/** What the supervisor holds for one running plugin. */
interface Run {
  watchId: string;
  plugin: FoundPlugin;
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  startedAt: number;
  lastFrameAt: number;
  window: InflightWindow;
  splitter: FrameSplitter;
  secrets: Record<string, string>;
  /** Frames that arrived while the inbox was at its cap: not committed, not acknowledged, in order. */
  held: PluginFrame[];
  paused: boolean;
  /** The state the plugin's own status frame asked for, which a pause sets aside until it ends. */
  pluginState: { state: WatchState; reason?: string };
  stopping: boolean;
  exited: Promise<void>;
  calls: Map<string, (result: { ok: boolean; text?: string; error?: string }) => void>;
  stallTimer?: NodeJS.Timeout;
  lineRun: string;
  lineCount: number;
  /** A frame refused this run, which ends it as a crash. */
  refused?: string;
  stderrTail: string[];
  /** The time the run produced its first frame, which decides whether it counts as healthy. */
  firstFrameAt?: number;
}

interface Slot {
  run?: Run;
  timer?: NodeJS.Timeout;
  /** Consecutive crashes since the last healthy run, which double the wait. */
  crashes: number;
  stderrTail: string[];
  /** The machines the run last heard of, so `tellMachines` sends only a change. */
  machines?: string;
  /** The unknown manifest keys this supervisor already warned of, so a restart does not warn again. */
  warnedKeys?: string;
}

export class WatchSupervisor {
  private readonly slots = new Map<string, Slot>();
  /** Callers waiting for a watch's first word after a start: a frame, a wait, or an exit. */
  private readonly words = new Map<string, Set<() => void>>();
  private readonly storeOf: () => Store;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly onEvent: (event: WatchEvent) => void;
  private readonly options: SupervisorOptions;
  private readonly memory: MemoryWatch;
  /** Whether this supervisor built its memory watch, and so stops it when it stops. */
  private readonly ownsMemory: boolean;
  private closed = false;

  constructor(options: SupervisorOptions = {}) {
    this.options = options;
    this.storeOf = options.store ?? (() => openedStore());
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent ?? (() => {});
    // The daemon passes the watch it built and stops at its close; a supervisor without one builds its own.
    this.ownsMemory = options.memoryWatch === undefined;
    this.memory = options.memoryWatch ?? new MemoryWatch(options.memoryCheckMs === undefined ? {} : { intervalMs: options.memoryCheckMs });
  }

  /** Start every watch on this machine that is not done, as a daemon does when it starts. */
  armAll(): void {
    for (const record of this.storeOf().watches()) if (record.watchState !== 'done' && !record.messagesFrom) this.start(record.id);
  }

  /** Tell each running watch that hears of other machines the list, when it changed since the last one it heard. */
  tellMachines(): void {
    const machinesFor = this.options.machinesFor;
    if (!machinesFor) return;
    for (const [watchId, slot] of this.slots) {
      const record = slot.run && this.storeOf().watch(watchId);
      const machines = record ? machinesFor(record) : undefined;
      if (!slot.run || !machines || machines.join(',') === slot.machines) continue;
      slot.machines = machines.join(',');
      this.send(slot.run, { type: 'machines', machines });
    }
  }

  /** Whether any watch is armed here, which keeps the daemon from its idle exit. */
  holdsWatches(): boolean {
    return this.storeOf()
      .watches()
      .some((record) => record.watchState !== 'done' && !record.messagesFrom);
  }

  /**
   * Wait until a watch's plugin says its first word after a start (a frame),
   * or the supervisor puts it to wait, or it exits, or the bound runs out, so
   * `watch_add` can answer with the state that followed.
   */
  firstWord(watchId: string, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const set = this.words.get(watchId) ?? new Set<() => void>();
      this.words.set(watchId, set);
      const done = (): void => {
        clearTimeout(timer);
        set.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      set.add(done);
    });
  }

  private spoke(watchId: string): void {
    for (const done of [...(this.words.get(watchId) ?? [])]) done();
    this.words.delete(watchId);
  }

  /** Whether a watch's plugin process runs now. */
  isRunning(watchId: string): boolean {
    return Boolean(this.slots.get(watchId)?.run);
  }

  /** The last lines of a watch's standard error, for watch_list. */
  stderrTail(watchId: string): string[] {
    const slot = this.slots.get(watchId);
    if (slot?.run) return [...slot.run.stderrTail];
    if (slot?.stderrTail.length) return [...slot.stderrTail];
    try {
      return fs.readFileSync(watchStderrPath(watchId), 'utf8').trimEnd().split('\n').slice(-STDERR_TAIL).filter(Boolean);
    } catch {
      return [];
    }
  }

  /**
   * Start a watch's plugin, from the cursor its last committed event left. A
   * watch that cannot start yet waits, with the reason on its record and in a
   * health event, and the supervisor tries again later.
   */
  start(watchId: string): void {
    if (this.closed) return;
    const slot = this.slotFor(watchId);
    if (slot.run || slot.timer) return;
    const record = this.storeOf().watch(watchId);
    if (!record || record.watchState === 'done' || record.messagesFrom) return;
    let plugin: FoundPlugin;
    let secrets: Record<string, string>;
    try {
      plugin = findPlugin(record.plugin, this.options.roots);
      validateParams(plugin.manifest, record.params);
      const missing = missingBinaries(plugin.manifest.requires, this.scrubbedEnv(plugin)['PATH']);
      if (missing.length) throw new WatchRefused(`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not on the daemon's PATH`);
      const holder = plugin.manifest.exclusive === 'machine' ? this.exclusiveHolder(record) : undefined;
      if (holder) throw new WatchRefused(`watch "${holder.name}" of plugin ${record.plugin} holds this machine, and the plugin allows one watch per machine`);
      secrets = this.secretsFor(record, plugin);
    } catch (error) {
      this.wait(watchId, (error as Error).message);
      return;
    }
    this.spawnRun(record, plugin, secrets, slot);
  }

  /** Stop a watch's plugin and let it finish its frame in flight. Nothing restarts it. */
  async stop(watchId: string): Promise<void> {
    const slot = this.slots.get(watchId);
    if (!slot) return;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = undefined;
    const run = slot.run;
    if (!run) return;
    await this.stopRun(run);
  }

  /** Stop every plugin, as a draining daemon does before it exits, and commit what arrives during the stop. */
  async stopAll(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.slots.keys()].map((watchId) => this.stop(watchId)));
    if (this.ownsMemory) this.memory.stop();
  }

  /** Stop a watch and forget its slot, for a removal. */
  async forget(watchId: string): Promise<void> {
    const plugin = this.slots.get(watchId)?.run?.plugin.manifest.name ?? this.storeOf().watch(watchId)?.plugin;
    await this.stop(watchId);
    this.slots.delete(watchId);
    if (plugin) this.startWaitingExclusive(plugin);
  }

  /** Tell a plugin with feedback that an event reached the session, or the model. */
  feedback(watchId: string, eventId: string, kind: 'delivered' | 'read'): void {
    const run = this.slots.get(watchId)?.run;
    if (!run || !run.plugin.manifest.feedback || run.plugin.manifest.protocol !== 'plugin/1') return;
    this.send(run, { type: kind, id: eventId });
  }

  /** After the owner read events: resume a paused plugin once its inbox is below half its cap. */
  readSome(watchId: string): void {
    const run = this.slots.get(watchId)?.run;
    if (!run?.paused || !inboxBelowHalf(this.storeOf(), watchId)) return;
    run.paused = false;
    this.log(`watch ${watchId}: the owner read below half the cap; resuming its plugin`);
    const held = run.held.splice(0);
    for (const frame of held) this.handleFrame(run, frame);
    if (run.paused) return;
    if (run.plugin.manifest.protocol === 'plugin/1') this.send(run, { type: 'resume' });
    run.child.stdout.resume();
    this.setState(run.watchId, run.pluginState.state, run.pluginState.reason);
  }

  /**
   * Send a tool call to a watch's plugin, already checked against the tool's
   * schema, and answer its result. Only a running plugin/1 plugin takes one,
   * and a call that outlives its bound is refused with the tool and the bound.
   */
  async call(watchId: string, tool: string, args: Record<string, unknown>, caller: ToolCaller, timeoutMs = CALL_TIMEOUT_MS): Promise<{ ok: boolean; text?: string; error?: string }> {
    const run = this.slots.get(watchId)?.run;
    if (!run) {
      const record = this.storeOf().watch(watchId);
      throw new WatchRefused(`the plugin of watch ${record ? `"${record.name}"` : watchId} is not running${record?.watchStateReason ? `: ${record.watchState}, ${record.watchStateReason}` : record ? `: ${record.watchState}` : ''}`);
    }
    const spec = run.plugin.manifest.tools[tool];
    if (!spec) throw new WatchRefused(`plugin ${run.plugin.manifest.name} has no tool ${JSON.stringify(tool)}; it has ${Object.keys(run.plugin.manifest.tools).join(', ') || 'none'}.`);
    validateParams({ params: spec.schema }, args, 'args');
    const request = `c_${crypto.randomBytes(6).toString('hex')}`;
    const bound = Math.min(timeoutMs, spec.timeoutSeconds !== undefined ? spec.timeoutSeconds * 1000 : CALL_TIMEOUT_MS);
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        run.calls.delete(request);
        reject(new WatchRefused(`plugin ${run.plugin.manifest.name} did not answer ${tool} within ${Math.round(bound / 1000)} s, the tool's bound.`));
      }, bound);
      timer.unref?.();
      run.calls.set(request, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      this.send(run, { type: 'call', request, tool, args, caller });
    });
  }

  /** The manifest of a watch's running plugin, or of the plugin it would run, for the tool list. */
  manifestOf(watchId: string): FoundPlugin | undefined {
    return this.slots.get(watchId)?.run?.plugin;
  }

  private slotFor(watchId: string): Slot {
    let slot = this.slots.get(watchId);
    if (!slot) {
      slot = { crashes: 0, stderrTail: [] };
      this.slots.set(watchId, slot);
    }
    return slot;
  }

  private exclusiveHolder(record: WatchRecord): WatchRecord | undefined {
    for (const [watchId, slot] of this.slots) {
      if (watchId === record.id || !slot.run || slot.run.plugin.manifest.name !== record.plugin) continue;
      return this.storeOf().watch(watchId);
    }
    return undefined;
  }

  /** A watch that waits on an exclusive plugin starts once the one that held the machine ends. */
  private startWaitingExclusive(plugin: string): void {
    for (const record of this.storeOf().watches()) {
      const slot = this.slots.get(record.id);
      if (record.plugin !== plugin || record.watchState !== 'waiting' || slot?.run) continue;
      if (slot?.timer) {
        clearTimeout(slot.timer);
        slot.timer = undefined;
      }
      this.start(record.id);
    }
  }

  /** The secrets a watch's preset names, read now, for a plugin that declares them. */
  private secretsFor(record: WatchRecord, plugin: FoundPlugin): Record<string, string> {
    const needed = plugin.manifest.secrets;
    if (!needed.length) return {};
    if (!record.preset) throw new WatchRefused(`plugin ${plugin.manifest.name} needs ${needed.join(', ')}, which only a preset supplies`);
    const preset = readPresets(this.options.presets)[record.preset];
    if (!preset) throw new WatchRefused(`the preset ${record.preset} is no longer in this machine's presets file`);
    const out: Record<string, string> = {};
    for (const name of needed) {
      const reference = preset.secrets?.[name];
      if (!reference) throw new WatchRefused(`the preset ${record.preset} gives no ${name}, which plugin ${plugin.manifest.name} needs`);
      out[name] = resolveSecret(reference, this.options.secretReaders);
    }
    return out;
  }

  private scrubbedEnv(plugin: FoundPlugin, record?: WatchRecord): Record<string, string> {
    const source = this.options.env ?? process.env;
    const env: Record<string, string> = {};
    for (const name of [...BASE_ENV, ...plugin.manifest.env]) {
      const value = source[name];
      if (value !== undefined) env[name] = value;
    }
    if (record) {
      env['BELLWETHER_WATCH_ID'] = record.id;
      env['BELLWETHER_WATCH_STATE_DIR'] = watchStateDir(record.id);
      env['BELLWETHER_WATCH_INSTANCE'] = instanceOf(record);
      env['BELLWETHER_WATCH_HEARTBEAT_SECONDS'] = String(plugin.manifest.heartbeatSeconds);
    }
    return env;
  }

  private wait(watchId: string, reason: string): void {
    this.setState(watchId, 'waiting', reason);
    this.spoke(watchId);
    this.log(`watch ${watchId}: waiting: ${reason}`);
    this.retryIn(watchId, this.options.backoffMaxMs ?? BACKOFF_MAX_MS);
  }

  private retryIn(watchId: string, ms: number): void {
    const slot = this.slotFor(watchId);
    if (slot.timer || this.closed) return;
    slot.timer = setTimeout(() => {
      slot.timer = undefined;
      const record = this.storeOf().watch(watchId);
      if (!record || record.watchState === 'done') return;
      recordRestart(this.storeOf(), watchId);
      this.start(watchId);
    }, ms);
    slot.timer.unref?.();
  }

  private setState(watchId: string, state: WatchState, reason?: string): void {
    const { health } = setWatchState(this.storeOf(), watchId, state, reason, this.now());
    if (health) this.onEvent(health);
  }

  private spawnRun(record: WatchRecord, plugin: FoundPlugin, secrets: Record<string, string>, slot: Slot): void {
    this.warnUnknownKeys(record, plugin, slot);
    endOrphan(record.id, this.log);
    const stateDir = watchStateDir(record.id);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const [program, ...rest] = plugin.manifest.command.map((part) => part.replaceAll('{instance}', instanceOf(record)).replaceAll('{stateDir}', stateDir)) as [string, ...string[]];
    const child = spawn(program, rest, { cwd: plugin.dir, env: this.scrubbedEnv(plugin, record), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let resolveExit: () => void = () => {};
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const run: Run = {
      watchId: record.id,
      plugin,
      child,
      startedAt: this.now(),
      lastFrameAt: this.now(),
      window: new InflightWindow(),
      splitter: new FrameSplitter(),
      secrets,
      held: [],
      paused: false,
      pluginState: { state: 'running' },
      stopping: false,
      exited,
      calls: new Map(),
      lineRun: crypto.randomBytes(3).toString('hex'),
      lineCount: 0,
      stderrTail: [],
    };
    slot.run = run;
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      this.log(`watch ${record.id}: plugin ${plugin.manifest.name} did not start: ${error.message}`);
      run.refused ??= `the command did not start: ${error.message}`;
    });
    if (child.pid) writePidFile(watchPidPath(record.id), child.pid, plugin.manifest.command);
    if (child.pid && plugin.manifest.memoryMb !== undefined) this.keepUnder(run, child.pid, plugin.manifest.memoryMb);
    child.stdout.on('data', (chunk: Buffer) => this.readOutput(run, chunk));
    child.stderr.on('data', (chunk: Buffer) => this.readStderr(run, chunk));
    child.on('close', (code, signal) => {
      resolveExit();
      this.exitedRun(run, code, signal);
    });
    this.log(`watch ${record.id}: started plugin ${plugin.manifest.name} (pid ${child.pid ?? 'none'}) from ${plugin.dir}`);
    const committed = this.storeOf().watchCursor(record.id);
    const machines = this.options.machinesFor?.(record);
    slot.machines = machines ? machines.join(',') : undefined;
    this.send(run, {
      type: 'init',
      watch: { id: record.id, name: record.name },
      owner: record.ownerId,
      params: record.params,
      secrets,
      ...(committed ? { cursor: committed.cursor } : {}),
      hasCursor: committed !== undefined,
      since: record.since,
      stateDir,
      instance: instanceOf(record),
      ...(machines ? { machines } : {}),
      // This daemon marks a resume it starts, so a plugin may ask the next one again (issue #971).
      resumeMarks: true,
    });
    this.armStall(run);
    // A lines plugin says nothing about its health, so a start counts as running.
    if (plugin.manifest.protocol === 'lines') {
      this.setState(record.id, 'running');
      this.spoke(record.id);
    }
  }

  /** Tell the owner once which manifest keys this daemon ignores, so a plugin written for a newer release says why it behaves as an older one. */
  private warnUnknownKeys(record: WatchRecord, plugin: FoundPlugin, slot: Slot): void {
    const keys = plugin.manifest.unknownKeys;
    if (!keys.length || slot.warnedKeys === keys.join(',')) return;
    slot.warnedKeys = keys.join(',');
    const named = keys.length === 1 ? keys[0] : `${keys.slice(0, -1).join(', ')} and ${keys.at(-1)}`;
    const text = `its manifest sets ${named}, which this daemon (Bellwether ${BELLWETHER_VERSION}) does not know and ignores; a newer release may use ${keys.length === 1 ? 'it' : 'them'}`;
    this.log(`watch ${record.id}: ${text}`);
    const event = warnWatch(this.storeOf(), record.id, 'manifest', text, this.now());
    if (event) this.onEvent(event);
  }

  /** Watch a run's process group against the ceiling its manifest sets, and end it as a crash past that. */
  private keepUnder(run: Run, pid: number, ceilingMb: number): void {
    this.memory.keep(pid, ceilingMb, (usedMb) => {
      if (run.stopping) return;
      const reason = `the plugin used ${usedMb} MiB, over the ${ceilingMb} MiB ceiling its manifest sets`;
      this.log(`watch ${run.watchId}: ${reason}`);
      run.refused ??= reason;
      killGroup(pid, 'SIGKILL');
    });
  }

  private send(run: Run, frame: DaemonFrame): void {
    if (!run.child.stdin.writable) return;
    run.child.stdin.write(formatDaemonFrame(frame));
  }

  /** A plugin silent for three heartbeat periods counts as a crash. */
  private armStall(run: Run): void {
    if (run.stallTimer) clearTimeout(run.stallTimer);
    const period = run.plugin.manifest.heartbeatSeconds * 1000;
    // A lines plugin has no heartbeat to keep, so only a watch/1 plugin can stall.
    if (run.plugin.manifest.protocol !== 'plugin/1') return;
    run.stallTimer = setTimeout(() => {
      if (run.stopping) return;
      // A paused plugin waits on the owner, not on its source, so its silence is expected.
      if (run.paused) return this.armStall(run);
      const reason = `no frame for ${Math.round((3 * period) / 1000)} s, three heartbeat periods`;
      this.log(`watch ${run.watchId}: stalled: ${reason}`);
      this.setState(run.watchId, 'stalled', reason);
      run.refused = `stalled: ${reason}`;
      killGroup(run.child.pid, 'SIGKILL');
    }, 3 * period);
    run.stallTimer.unref?.();
  }

  private readOutput(run: Run, chunk: Buffer): void {
    const { lines, oversize } = run.splitter.push(chunk);
    if (oversize) {
      const note = `${oversize} line${oversize === 1 ? '' : 's'} over the 64 KiB frame limit`;
      if (run.plugin.manifest.protocol === 'plugin/1') return this.refuse(run, new FrameError('oversize', note));
      this.appendStderr(run, `[bellwether] skipped ${note}\n`);
    }
    for (const line of lines) {
      if (run.refused) return;
      let frame: PluginFrame | undefined;
      try {
        frame = run.plugin.manifest.protocol === 'lines' ? lineEvent(line, { run: run.lineRun, n: run.lineCount++, at: new Date(this.now()).toISOString(), kind: run.plugin.manifest.linesKind }) : parsePluginFrame(line);
      } catch (error) {
        return this.refuse(run, error as Error);
      }
      if (!frame) continue;
      run.lastFrameAt = this.now();
      this.armStall(run);
      // The first frame of a run says the plugin is alive: a watch that was starting, or
      // degraded or stalled by the run before, runs again, unless this frame says otherwise.
      if (run.firstFrameAt === undefined) {
        run.firstFrameAt = run.lastFrameAt;
        if (frame.type !== 'status' && !run.paused) this.setState(run.watchId, 'running');
        if (frame.type !== 'status') this.spoke(run.watchId);
      }
      if (run.paused && (frame.type === 'event' || frame.type === 'cursor')) {
        run.held.push(frame);
        // A lines plugin is held by its pipe; a watch/1 plugin by its window.
        if (run.plugin.manifest.protocol === 'lines' || run.held.length >= 32) run.child.stdout.pause();
        continue;
      }
      this.handleFrame(run, frame);
    }
  }

  private handleFrame(run: Run, frame: PluginFrame): void {
    const store = this.storeOf();
    switch (frame.type) {
      case 'event': {
        if (run.paused) {
          run.held.push(frame);
          return;
        }
        if (run.plugin.manifest.protocol === 'plugin/1' && !run.window.add(frame.id)) return this.refuse(run, new FrameError('window', 'the plugin sent a 33rd event before an ack'));
        let appended;
        try {
          appended = commitPluginEvent(store, run.watchId, frame, this.now());
        } catch (error) {
          return this.refuse(run, new FrameError('bad_field', (error as Error).message));
        }
        // On disk now, the event and its cursor together, so the plugin may move on.
        run.window.ack(frame.id);
        if (run.plugin.manifest.protocol === 'plugin/1') this.send(run, { type: 'ack', id: frame.id });
        if (appended.event) this.onEvent(appended.event);
        if (inboxAtCap(store, run.watchId)) this.pause(run);
        return;
      }
      case 'cursor':
        if (run.paused) {
          run.held.push(frame);
          return;
        }
        commitCursor(store, run.watchId, frame.cursor);
        return;
      case 'status': {
        const state: WatchState = frame.status === 'ok' ? 'running' : frame.status;
        run.pluginState = { state, ...(frame.reason ? { reason: frame.reason } : {}) };
        if (!run.paused) this.setState(run.watchId, state, frame.reason);
        this.spoke(run.watchId);
        return;
      }
      case 'heartbeat':
        return;
      case 'result': {
        const settle = run.calls.get(frame.request);
        run.calls.delete(frame.request);
        settle?.({ ok: frame.ok, ...(frame.text !== undefined ? { text: frame.text } : {}), ...(frame.error !== undefined ? { error: frame.error } : {}) });
        return;
      }
      case 'resume-request': {
        const handler = this.options.onResume;
        if (!handler) this.send(run, { type: 'resume-result', key: frame.key, outcome: 'refused', reason: 'not allowed: this daemon takes no resume request' });
        else handler(run.watchId, frame, (answer) => this.send(run, answer));
        return;
      }
      case 'done':
        this.log(`watch ${run.watchId}: the source ended: ${frame.reason}`);
        this.setState(run.watchId, 'done', frame.reason);
        void this.stopRun(run);
        return;
    }
  }

  /** The inbox reached its cap: stop acknowledging, and ask the plugin to stop reading its source. */
  private pause(run: Run): void {
    if (run.paused) return;
    run.paused = true;
    const size = this.storeOf().watchInboxSize(run.watchId);
    const reason = `its inbox holds ${size.unread} unread events, ${Math.round(size.bytes / 1024)} KiB, at the cap of 1,000 events or 4 MiB`;
    this.log(`watch ${run.watchId}: paused: ${reason}`);
    if (run.plugin.manifest.protocol === 'plugin/1') this.send(run, { type: 'pause' });
    else run.child.stdout.pause();
    this.setState(run.watchId, 'paused', reason);
  }

  /** A frame the protocol refuses ends the run as a crash, and the log and the health event say why. */
  private refuse(run: Run, error: Error): void {
    if (run.refused) return;
    run.refused = `the plugin sent a frame Bellwether refused: ${error.message}`;
    this.appendStderr(run, `[bellwether] ${run.refused}\n`);
    this.log(`watch ${run.watchId}: ${run.refused}`);
    killGroup(run.child.pid, 'SIGKILL');
  }

  private readStderr(run: Run, chunk: Buffer): void {
    this.appendStderr(run, redactSecrets(chunk.toString('utf8'), run.secrets));
  }

  private appendStderr(run: Run, text: string): void {
    const file = watchStderrPath(run.watchId);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, text, { mode: 0o600 });
      if (fs.statSync(file).size > STDERR_CAP_BYTES) {
        const kept = fs.readFileSync(file).subarray(-STDERR_CAP_BYTES / 2);
        fs.writeFileSync(file, kept, { mode: 0o600 });
      }
    } catch (error) {
      this.log(`watch ${run.watchId}: could not write its log: ${(error as Error).message}`);
    }
    run.stderrTail = [...run.stderrTail, ...text.split('\n').filter(Boolean)].slice(-STDERR_TAIL);
  }

  private async stopRun(run: Run): Promise<void> {
    if (!run.stopping) {
      run.stopping = true;
      if (run.stallTimer) clearTimeout(run.stallTimer);
      // A paused plugin's held events go on disk before it stops, so its cursor is where they leave it.
      if (run.paused) {
        run.paused = false;
        for (const frame of run.held.splice(0)) this.handleFrame(run, frame);
        run.child.stdout.resume();
      }
      this.send(run, { type: 'stop' });
      run.child.stdin.end();
      const grace = setTimeout(() => killGroup(run.child.pid, 'SIGTERM'), this.options.stopGraceMs ?? STOP_GRACE_MS);
      grace.unref?.();
      const hard = setTimeout(() => killGroup(run.child.pid, 'SIGKILL'), (this.options.stopGraceMs ?? STOP_GRACE_MS) + 1_000);
      hard.unref?.();
      await run.exited;
      clearTimeout(grace);
      clearTimeout(hard);
      return;
    }
    await run.exited;
  }

  private exitedRun(run: Run, code: number | null, signal: NodeJS.Signals | null): void {
    if (run.stallTimer) clearTimeout(run.stallTimer);
    for (const settle of run.calls.values()) settle({ ok: false, error: 'the plugin exited before it answered' });
    run.calls.clear();
    const slot = this.slotFor(run.watchId);
    if (slot.run === run) slot.run = undefined;
    this.spoke(run.watchId);
    slot.stderrTail = run.stderrTail;
    fs.rmSync(watchPidPath(run.watchId), { force: true });
    if (run.child.pid) this.memory.release(run.child.pid);
    if (run.plugin.manifest.exclusive === 'machine') this.startWaitingExclusive(run.plugin.manifest.name);
    const record = this.storeOf().watch(run.watchId);
    if (!record || run.stopping || this.closed || record.watchState === 'done') return;
    const how = signal ? `signal ${signal}` : `code ${code}`;
    if (run.plugin.manifest.protocol === 'lines' && run.plugin.manifest.doneOnExit && code === 0) {
      this.setState(run.watchId, 'done', 'the plugin exited cleanly, which its manifest says means its source ended');
      return;
    }
    const healthy = run.firstFrameAt !== undefined && this.now() - run.startedAt >= HEALTHY_RUN_MS && !run.refused;
    slot.crashes = healthy ? 1 : slot.crashes + 1;
    const { failing } = recordExit(this.storeOf(), run.watchId, this.now());
    const why = run.refused ?? `the plugin exited with ${how} without saying done`;
    if (failing) {
      this.setState(run.watchId, 'failing', `${why}, and it exited five times within ten minutes; the supervisor starts it again every 5 minutes`);
      this.retryIn(run.watchId, this.options.backoffMaxMs ?? BACKOFF_MAX_MS);
      return;
    }
    const wait = backoffWait(slot.crashes, this.options.backoffStartMs ?? BACKOFF_START_MS, this.options.backoffMaxMs ?? BACKOFF_MAX_MS);
    if (record.watchState !== 'stalled') this.setState(run.watchId, 'degraded', `${why}; the supervisor starts it again in ${wait < 1000 ? `${wait} ms` : `${Math.round(wait / 1000)} s`}`);
    this.log(`watch ${run.watchId}: plugin exited with ${how}; starting it again in ${wait} ms`);
    this.retryIn(run.watchId, wait);
  }
}

/** The instance name a `lines` plugin keeps its own cursor under. */
export function instanceOf(record: Pick<WatchRecord, 'id' | 'instance'>): string {
  return record.instance ?? `bw-${record.id}`;
}

/**
 * End a plugin a crashed daemon left running, before a new one starts, so at
 * most one process runs a watch.
 */
export function endOrphan(watchId: string, log: (message: string) => void = () => {}): boolean {
  return endLeftover(watchPidPath(watchId), `watch ${watchId}`, log);
}
