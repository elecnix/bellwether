// The daemon's side of a workflow (docs/design/workflows.md): it answers the
// runner's calls from the journal, starts each step as a child of the
// workflow's own parent record, settles a step from its report, and ends the
// workflow with one notice to its owner. The runner only asks; this module and
// src/core/workflows.ts decide and write.
//
// The order is the one model/Workflow.tla proves. A place is marked before its
// step spawns, and the spawn's `beforeRecord` hook checks the budget and the
// owner's standing with nothing awaited before the record lands. A settle goes
// to the journal before the runner hears it and before the step retires. The
// end is written before its notice, and the notice carries a receipt named for
// the workflow, so a daemon that stops between the two writes it again once.
//
// The model's lock is the daemon's single thread: every read of the journal
// and the mark it decides run with nothing awaited between them, and one daemon
// holds the home.
import { LOCAL_HOST } from '../core/machine.ts';
import type { Store } from '../core/store/interface.ts';
import type { ChildRecord, OutboxEntry, ParentRecord } from '../core/types.ts';
import type { RunnerCrash, StepPlace, StepResult, WorkflowBudget, WorkflowRecord } from '../core/workflow-types.ts';
import { endWorkflow, markDispatch, placeKey, recordNotice, recordRunnerCrash, recordSpawned, replayOf, requestStop, settleStep, startWorkflow, clearRunnerCrashes, ensureHolder, type PlaceState } from '../core/workflows.ts';
import type { AgentCall, FromRunner, ToRunner } from '../workflows/protocol.ts';
import { restartDelay, type RunnerHandlers, type RunnerStart } from './workflow-supervisor.ts';

/** Attempts at one place: the first, and one retry for a step that ended without a result. */
export const MAX_ATTEMPTS = 2;

/** How long the end waits for a settled step's retirement to record its outcome, so the end event can name a kept worktree. */
export const RETIREMENT_COMPOSE_MS = 30_000;

type CallFrame = Extract<FromRunner, { type: 'call' }>;
type Reply = (answer: Extract<ToRunner, { type: 'result' }>) => void;

/** What the engine needs from the daemon. Tests give fakes. */
export interface EngineDeps {
  store: Store;
  log: (line: string) => void;
  now: () => number;
  /** The runner's supervisor. */
  runner: { start(start: RunnerStart): void; stop(workflowId: string): Promise<void>; isRunning(workflowId: string): boolean };
  /** Start a step as a child of the workflow's record. `beforeRecord` must run right before the child record lands. */
  spawnStep(holder: ParentRecord, call: AgentCall & { name: string; cwd: string; place: StepPlace }, beforeRecord: (child: ChildRecord) => void): Promise<ChildRecord>;
  /** Stop a step and retire it, as agent_stop does. */
  stopStep(holder: ParentRecord, child: ChildRecord): Promise<void>;
  /** Why the owner may not have a step started for it now, or nothing when it may. */
  ownerRefusal(ownerId: string): string | undefined;
  /** Watch the steps of a workflow's record, and give the engine each event. Returns the way to stop watching. */
  watchSteps(holderId: string, onEntries: (entries: OutboxEntry[]) => void): () => void;
  /** Write the end's notice to the owner's spool, under the receipt given. */
  notifyOwner(record: WorkflowRecord, receipt: string, text: string): void;
  /** What the workflow's inbox received since the last read. */
  takeHints?(workflowId: string): unknown[];
  /** The host and depth the owner's record gives, for the workflow's record. */
  ownerPlace(ownerId: string): { host: string; depth: number; herdr?: string } | undefined;
  /** Wait before a restart; a test shortens it. */
  restartDelay?(crashes: number): number;
  /** How long the end waits for a step's retirement outcome; a test shortens it. */
  retireWaitMs?(workflowId: string): number;
  /** The repository and commit at a directory, which a step's worktree builds from (issue #717). */
  repoBase?(cwd: string): { repo: string; commit: string } | undefined;
}

export interface StartRequest {
  ownerId: string;
  script: string;
  args?: unknown;
  cwd: string;
  budget: WorkflowBudget;
  name?: string;
}

interface Waiter {
  reply: Reply;
  request: string;
}

/** What the engine keeps in memory for one workflow while its runner runs. */
interface Live {
  /** Calls whose step runs, by place key, each with the runner's request to answer. */
  waiting: Map<string, Waiter[]>;
  /** Agent calls that wait for a step to end, because the workflow runs as many as it may at once. */
  queued: { frame: CallFrame; reply: Reply }[];
  /** Set once a call's hash differs from the journal's at its position: every later call runs live. */
  diverged: boolean;
  /** Stop watching the workflow's steps. */
  unwatch?: () => void;
  restartTimer?: NodeJS.Timeout;
}

export class WorkflowEngine {
  private readonly deps: EngineDeps;
  private readonly live = new Map<string, Live>();
  /** The last phase each runner named, for workflow_list. */
  private readonly phases = new Map<string, string>();
  /** Stops still running, by workflow, so the end can wait for the retirement outcome a kept worktree is named from. */
  private readonly stopping = new Map<string, Promise<void>[]>();

  constructor(deps: EngineDeps) {
    this.deps = deps;
  }

  /** The handlers the runner's supervisor calls. */
  readonly handlers: RunnerHandlers = {
    onCall: (id, frame, reply) => this.onCall(id, frame, reply),
    onPhase: (id, name) => {
      this.phases.set(id, name);
      this.deps.log(`workflow ${id}: phase ${name}`);
    },
    onLog: (id, text) => this.deps.log(`workflow ${id}: ${text}`),
    onReturn: (id, value) => this.ending(id, { outcome: 'done', result: value }),
    onCrash: (id, cause, detail) => this.onCrash(id, cause, detail),
  };

  /** The phase a workflow's script named last, while this daemon runs it. */
  phaseOf(id: string): string | undefined {
    return this.phases.get(id);
  }

  /** Whether a workflow runs or stops on this machine, which keeps the daemon up. */
  active(): boolean {
    return this.deps.store.workflows().some((record) => record.workflowState !== 'ended');
  }

  /** Start a workflow: its record, its parent record, the watch on its steps and its runner. */
  start(request: StartRequest): WorkflowRecord {
    const place = this.deps.ownerPlace(request.ownerId);
    if (!place) throw new Error('This session has no record on this machine, so it cannot own a workflow here. `bellwether doctor` shows why.');
    const refusal = this.deps.ownerRefusal(request.ownerId);
    if (refusal) throw new Error(`The workflow cannot start: ${refusal}.`);
    const base = this.deps.repoBase?.(request.cwd);
    const record = startWorkflow(this.deps.store, { ownerId: request.ownerId, script: request.script, cwd: request.cwd, budget: request.budget, ...(base ? { base } : {}), host: place.host, ownerDepth: place.depth, now: this.deps.now(), ...(place.herdr ? { herdr: place.herdr } : {}), ...(request.args === undefined ? {} : { args: request.args }), ...(request.name ? { name: request.name } : {}) });
    this.run(record);
    return record;
  }

  /**
   * Pick up every workflow a daemon left: a running one replays in a new
   * runner, a stopping one finishes its stop, and an ended one whose notice
   * never reached the owner's spool gets it now.
   */
  resumeAll(): void {
    for (const record of this.deps.store.workflows()) {
      if (record.workflowState === 'running') {
        const place = this.deps.ownerPlace(record.ownerId);
        ensureHolder(this.deps.store, record, place?.host ?? LOCAL_HOST, place?.depth ?? 0, this.deps.now(), place?.herdr);
        this.run(record);
      } else if (record.workflowState === 'stopping') this.ending(record.id, { outcome: 'stopped', ...(record.stopRequest?.reason ? { reason: record.stopRequest.reason } : {}) });
      else if (!record.noticeAt) this.notify(record);
    }
  }

  /** Stop a workflow: its runner, then its steps, then its end and the notice. */
  async stop(id: string, by: 'owner' | 'owner-retired' | 'daemon', reason?: string): Promise<WorkflowRecord | undefined> {
    const record = requestStop(this.deps.store, id, by, reason, this.deps.now());
    if (!record) return undefined;
    return this.finish(id, { outcome: 'stopped', ...(reason ? { reason } : {}) });
  }

  /** Stop every runner, for a daemon that drains. The workflows stay running, and the next daemon replays them. */
  async drain(): Promise<void> {
    for (const [id, live] of this.live) {
      if (live.restartTimer) clearTimeout(live.restartTimer);
      live.unwatch?.();
      await this.deps.runner.stop(id);
    }
    this.live.clear();
  }

  private run(record: WorkflowRecord): void {
    const existing = this.live.get(record.id);
    if (existing?.restartTimer) clearTimeout(existing.restartTimer);
    const live: Live = { waiting: new Map(), queued: [], diverged: false, ...(existing?.unwatch ? { unwatch: existing.unwatch } : {}) };
    live.unwatch ??= this.deps.watchSteps(record.holderId, (entries) => this.onStepEntries(record.id, entries));
    this.live.set(record.id, live);
    this.deps.runner.start({ workflowId: record.id, script: record.script, args: record.args ?? null, budget: record.budget });
  }

  private holder(record: WorkflowRecord): ParentRecord | undefined {
    return this.deps.store.parent(record.holderId);
  }

  private onCall(id: string, frame: CallFrame, reply: Reply): void {
    const record = this.deps.store.workflow(id);
    const live = this.live.get(id);
    if (!record || !live || record.workflowState !== 'running') {
      reply({ type: 'result', request: frame.request, ok: false, error: `the workflow ${id} is ${record?.workflowState ?? 'gone'}` });
      return;
    }
    const answer = (result: StepResult): void => reply(result.ok ? { type: 'result', request: frame.request, ok: true, value: result.value } : { type: 'result', request: frame.request, ok: false, error: result.error });
    const journal = this.deps.store.journal(id);
    const places = replayOf(journal);
    const atCall = [...places.values()].filter((state) => state.place.call === frame.call);
    const mine = atCall.filter((state) => state.place.hash === frame.hash).sort((a, b) => a.place.attempt - b.place.attempt);
    if (atCall.length && !mine.length) live.diverged = true;
    const latest = live.diverged ? undefined : mine.at(-1);

    if (frame.kind === 'hint') {
      if (latest?.settled) return answer(latest.settled);
      const place: StepPlace = { call: frame.call, hash: frame.hash, attempt: (mine.at(-1)?.place.attempt ?? 0) + 1 };
      markDispatch(this.deps.store, id, place, 'hint', this.deps.now());
      return answer(settleStep(this.deps.store, id, place, { ok: true, value: this.deps.takeHints?.(id) ?? [] }, this.deps.now()));
    }

    if (latest?.settled) return answer(latest.settled);
    if (latest) {
      const holder = this.holder(record);
      const child = this.stepOf(holder, record, latest);
      if (child && !child.exitedAt) {
        if (!latest.childId) recordSpawned(this.deps.store, id, latest.place, child.id, this.deps.now());
        this.wait(live, latest.place, frame.request, reply);
        // A report that reached the step's record while no engine heard its event settles the call now.
        this.settleFromRecord(id, latest.place, child.id);
        return;
      }
      if (!child && !latest.childId) {
        // The mark landed and the daemon stopped before the step's record: the same dispatch starts it now.
        this.frames.set(`${id} ${placeKey(latest.place)}`, frame);
        return void this.spawn(record, live, latest.place, frame, reply);
      }
      // The step ended without a result.
      const failed = settleStep(this.deps.store, id, latest.place, { ok: false, error: 'the step ended without a result' }, this.deps.now());
      if (latest.place.attempt >= MAX_ATTEMPTS) return answer(failed);
      return this.dispatch(record, live, { call: frame.call, hash: frame.hash, attempt: latest.place.attempt + 1 }, frame, reply);
    }
    const attempt = (mine.at(-1)?.place.attempt ?? 0) + 1;
    this.dispatch(record, live, { call: frame.call, hash: frame.hash, attempt }, frame, reply);
  }

  /** The step a place started: by the child id the journal holds, or by the name a step at that place takes. */
  private stepOf(holder: ParentRecord | undefined, record: WorkflowRecord, state: PlaceState): ChildRecord | undefined {
    if (!holder) return undefined;
    if (state.childId) return holder.children.find((child) => child.id === state.childId);
    return holder.children.find((child) => child.name === stepName(record, state.place));
  }

  private liveSteps(record: WorkflowRecord): number {
    const holder = this.holder(record);
    if (!holder) return 0;
    const settled = new Set([...replayOf(this.deps.store.journal(record.id)).values()].filter((state) => state.settled && state.childId).map((state) => state.childId));
    return holder.children.filter((child) => !child.exitedAt && !settled.has(child.id)).length;
  }

  private dispatch(record: WorkflowRecord, live: Live, place: StepPlace, frame: CallFrame, reply: Reply): void {
    if (this.liveSteps(record) + this.starting(live) >= record.budget.maxConcurrent) {
      live.queued.push({ frame, reply });
      return;
    }
    markDispatch(this.deps.store, record.id, place, 'agent', this.deps.now());
    this.frames.set(`${record.id} ${placeKey(place)}`, frame);
    void this.spawn(record, live, place, frame, reply);
  }

  private startingCount = new Map<string, number>();
  private starting(live: Live): number {
    for (const [id, value] of this.live) if (value === live) return this.startingCount.get(id) ?? 0;
    return 0;
  }

  private async spawn(record: WorkflowRecord, live: Live, place: StepPlace, frame: CallFrame, reply: Reply): Promise<void> {
    const holder = this.holder(record);
    if (!holder || frame.kind !== 'agent') return;
    const id = record.id;
    this.startingCount.set(id, (this.startingCount.get(id) ?? 0) + 1);
    const beforeRecord = (): void => {
      // Nothing is awaited between this check and the child record, so the count is the one the record changes.
      const current = this.deps.store.workflow(id);
      if (!current || current.workflowState !== 'running') throw new StepRefused(`the workflow is ${current?.workflowState ?? 'gone'}`);
      const started = [...replayOf(this.deps.store.journal(id)).values()].filter((state) => state.kind === 'agent' && state.dispatched && placeKey(state.place) !== placeKey(place)).length;
      if (started >= current.budget.maxSteps) throw new StepRefused(`the workflow has started ${started} steps, its budget of ${current.budget.maxSteps}`);
      const wall = current.budget.wallMs;
      if (wall !== undefined && this.deps.now() - Date.parse(current.createdAt) >= wall) throw new StepRefused(`the workflow's wall time of ${Math.round(wall / 60_000)} minutes from its start has run out`);
      const refusal = this.deps.ownerRefusal(current.ownerId);
      if (refusal) throw new StepRefused(refusal);
    };
    this.wait(live, place, frame.request, reply);
    try {
      const child = await this.deps.spawnStep(holder, { ...frame.args, name: stepName(record, place), cwd: frame.args.cwd ?? record.cwd, place }, beforeRecord);
      recordSpawned(this.deps.store, id, place, child.id, this.deps.now());
      // The spawn returns once the brief is read and a turn began, so a fast
      // step may have reported already: its event found no place, and the
      // report waits on its record.
      this.settleFromRecord(id, place, child.id);
    } catch (error) {
      // A refused or failed start settles the place, so a replay gives the script the same answer.
      this.settle(id, place, { ok: false, error: error instanceof StepRefused ? error.message : `the step did not start: ${(error as Error).message}` });
    } finally {
      this.startingCount.set(id, Math.max(0, (this.startingCount.get(id) ?? 1) - 1));
    }
  }

  /**
   * Settle a place from the report its step's record holds, when the journal
   * has not settled it: a report whose event came before the journal named
   * the step, or while no engine ran. A progress note settles nothing.
   */
  private settleFromRecord(id: string, place: StepPlace, childId: string): void {
    const record = this.deps.store.workflow(id);
    const holder = record ? this.holder(record) : undefined;
    const child = holder?.children.find((candidate) => candidate.id === childId);
    const report = child?.lastReport;
    if (!holder || !child || !report || report.status === 'progress') return;
    if (replayOf(this.deps.store.journal(id)).get(placeKey(place))?.settled) return;
    this.settle(id, place, { ok: true, value: report.text }, { holder, child });
  }

  private wait(live: Live, place: StepPlace, request: string, reply: Reply): void {
    const key = placeKey(place);
    live.waiting.set(key, [...(live.waiting.get(key) ?? []), { request, reply }]);
  }

  /** Settle a place, answer whoever waits on it, then retire its step, in that order. */
  private settle(id: string, place: StepPlace, result: StepResult, step?: { holder: ParentRecord; child: ChildRecord }): void {
    const held = settleStep(this.deps.store, id, place, result, this.deps.now());
    const live = this.live.get(id);
    for (const waiter of live?.waiting.get(placeKey(place)) ?? []) waiter.reply(held.ok ? { type: 'result', request: waiter.request, ok: true, value: held.value } : { type: 'result', request: waiter.request, ok: false, error: held.error });
    live?.waiting.delete(placeKey(place));
    if (step && !step.child.exitedAt) {
      const stopped = this.deps.stopStep(step.holder, step.child).catch((error: Error) => this.deps.log(`workflow ${id}: could not retire step ${step.child.name}: ${error.message}`));
      this.stopping.set(id, [...(this.stopping.get(id) ?? []), stopped]);
    }
    this.release(id);
  }

  /** A step ended: start a queued call if the workflow may run one more. */
  private release(id: string): void {
    const live = this.live.get(id);
    const record = this.deps.store.workflow(id);
    if (!live || !record || record.workflowState !== 'running') return;
    while (live.queued.length && this.liveSteps(record) + this.starting(live) < record.budget.maxConcurrent) {
      const next = live.queued.shift();
      if (next) this.onCall(id, next.frame, next.reply);
    }
  }

  /** An event about a step: a report or a turn without one settles it, and an exit without either fails it. */
  private onStepEntries(id: string, entries: OutboxEntry[]): void {
    const record = this.deps.store.workflow(id);
    if (!record) return;
    const holder = this.holder(record);
    if (!holder) return;
    const places = replayOf(this.deps.store.journal(id));
    for (const entry of entries) {
      const state = [...places.values()].find((candidate) => candidate.childId === entry.childId);
      if (!state || state.settled) continue;
      const child = holder.children.find((candidate) => candidate.id === entry.childId);
      if (entry.event === 'report' || entry.event === 'idle') {
        this.settle(id, state.place, { ok: true, value: reportText(entry.text) }, child ? { holder, child } : undefined);
      } else if (entry.event === 'exited') {
        this.failExited(id, record, state);
      }
    }
  }

  /** A step that exited without a result: the call waiting on it gets the next attempt, or `null` once the attempts run out. */
  private failExited(id: string, record: WorkflowRecord, state: PlaceState): void {
    const live = this.live.get(id);
    const waiters = live?.waiting.get(placeKey(state.place)) ?? [];
    const failure: StepResult = { ok: false, error: 'the step ended without a result' };
    if (!live || !waiters.length || state.place.attempt >= MAX_ATTEMPTS) return this.settle(id, state.place, failure);
    const frame = this.frames.get(`${id} ${placeKey(state.place)}`);
    if (!frame) return this.settle(id, state.place, failure);
    settleStep(this.deps.store, id, state.place, failure, this.deps.now());
    live.waiting.delete(placeKey(state.place));
    // The retry is the runner's same call at the next attempt, answered as a new dispatch.
    const retry: StepPlace = { ...state.place, attempt: state.place.attempt + 1 };
    for (const waiter of waiters) this.dispatch(record, live, retry, { ...frame, request: waiter.request }, waiter.reply);
  }

  /** The call frame behind each place, so a retry can start the same step again. */
  private readonly frames = new Map<string, CallFrame>();

  private onCrash(id: string, cause: string, detail: string): void {
    const live = this.live.get(id);
    if (live) {
      live.waiting.clear();
      live.queued = [];
      live.diverged = false;
    }
    const { record, ended } = recordRunnerCrash(this.deps.store, id, { cause, ...(detail ? { detail } : {}) } as Omit<RunnerCrash, 'at'>, this.deps.now());
    this.deps.log(`workflow ${id}: the runner crashed (${cause}${detail ? `: ${detail}` : ''})`);
    if (!record) return;
    if (ended) return this.ending(id, { outcome: 'failed', ...(record.end?.reason ? { reason: record.end.reason } : {}) });
    if (record.workflowState !== 'running' || !live) return;
    const wait = (this.deps.restartDelay ?? restartDelay)(record.runnerCrashes.length);
    live.restartTimer = setTimeout(() => {
      const current = this.deps.store.workflow(id);
      if (current?.workflowState === 'running') this.run(current);
    }, wait);
    live.restartTimer.unref?.();
  }

  /**
   * End a workflow: stop its runner, stop each step still running, then
   * write the end, then the notice. A stop that finds steps still running
   * waits for each to retire before the end, so no step outlives its workflow.
   */
  private async finish(id: string, end: { outcome: 'done' | 'failed' | 'stopped'; result?: unknown; reason?: string }): Promise<WorkflowRecord | undefined> {
    const live = this.live.get(id);
    if (live?.restartTimer) clearTimeout(live.restartTimer);
    for (const waiters of live?.waiting.values() ?? []) for (const waiter of waiters) waiter.reply({ type: 'result', request: waiter.request, ok: false, error: 'the workflow is ending' });
    live?.waiting.clear();
    if (this.deps.runner.isRunning(id)) await this.deps.runner.stop(id);
    let record = this.deps.store.workflow(id);
    if (!record) return undefined;
    if (record.workflowState === 'running' && end.outcome !== 'done') record = requestStop(this.deps.store, id, 'daemon', end.reason, this.deps.now()) ?? record;
    const holder = this.holder(record);
    for (const child of holder?.children.filter((candidate) => !candidate.exitedAt) ?? []) {
      await this.deps.stopStep(holder as ParentRecord, child).catch((error: Error) => this.deps.log(`workflow ${id}: could not stop step ${child.name}: ${error.message}`));
    }
    // A step that settled just before the end may still be stopping: wait for it, and for its retirement's outcome, so the end names a kept worktree.
    await this.awaitRetirements(id, holder, (this.deps.retireWaitMs ?? (() => RETIREMENT_COMPOSE_MS))(id));
    if (record.workflowState !== 'ended') clearRunnerCrashes(this.deps.store, id);
    const ended = endWorkflow(this.deps.store, id, { outcome: end.outcome, ...(end.result === undefined ? {} : { result: end.result }), ...(end.reason ? { reason: end.reason } : {}) }, this.deps.now());
    live?.unwatch?.();
    this.live.delete(id);
    if (ended) this.notify(ended);
    return ended;
  }

  /**
   * Wait for each stop still running and for each step's retirement outcome,
   * up to the bound. Past the bound the end is written as it stands, so a
   * retirement that never answers cannot hold the end: its worktree then goes
   * unnamed, and doctor still shows the retirement in flight.
   */
  private async awaitRetirements(id: string, holder: ParentRecord | undefined, boundMs: number): Promise<void> {
    const running = this.stopping.get(id) ?? [];
    this.stopping.delete(id);
    const deadline = Date.now() + boundMs;
    await Promise.allSettled(running);
    for (const child of holder?.children.filter((candidate) => candidate.ownsWorktree) ?? []) {
      while (!this.retired(child.id) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      if (!this.retired(child.id)) this.deps.log(`workflow ${id}: step ${child.name}'s retirement had not recorded an outcome within ${Math.round(boundMs / 1000)} s`);
    }
  }

  private retired(childId: string): boolean {
    for (const parent of this.deps.store.parents()) {
      const child = parent.children.find((candidate) => candidate.id === childId);
      if (child && (child.retiredAt !== undefined || child.retireOutcome !== undefined)) return true;
    }
    return false;
  }

  /** End a workflow from an event, where no caller waits: a failure goes to the log. */
  private ending(id: string, end: Parameters<WorkflowEngine['finish']>[1]): void {
    void this.finish(id, end).catch((error: Error) => this.deps.log(`workflow ${id}: could not end: ${error.message}`));
  }

  private notify(record: WorkflowRecord): void {
    if (record.workflowState !== 'ended' || !record.end || record.noticeAt) return;
    try {
      this.deps.notifyOwner(record, `workflow-end-${record.id}`, endText(record, keptWorktrees(this.deps.store, record)));
    } catch (error) {
      // The end stays without its notice, and the next daemon writes the notice under the same receipt.
      this.deps.log(`workflow ${record.id}: could not tell its owner: ${(error as Error).message}`);
      return;
    }
    recordNotice(this.deps.store, record.id, this.deps.now());
  }
}

/** A start the budget or the owner's standing refused. */
export class StepRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StepRefused';
  }
}

/** The name a step at a place takes, so a daemon that lost the child id finds the step by its place. */
export function stepName(record: Pick<WorkflowRecord, 'id' | 'name'>, place: StepPlace): string {
  const base = (record.name ?? record.id).replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 32);
  return `${base}-c${place.call}-${place.hash.slice(0, 6)}-a${place.attempt}`;
}

/** A report's own words, without the line the watcher puts above them ("<step> reported done:"). */
export function reportText(text: string): string {
  const newline = text.indexOf('\n');
  return newline >= 0 && /^\S.* reported [^\n]*:$/.test(text.slice(0, newline)) ? text.slice(newline + 1) : text;
}

/**
 * The worktrees a workflow's steps kept, each once, as its end event names
 * them (issue #717). Retirement decides per child under the usual proofs, so a
 * worktree whose work is not pushed or whose files are dirty stays, and the
 * owner reads why in the same event that ends the workflow.
 */
export function keptWorktrees(store: Store, record: WorkflowRecord): string[] {
  const holder = store.parent(record.holderId);
  return (holder?.children ?? [])
    .filter((child) => child.ownsWorktree && (child.retireOutcome === 'refused' || child.retireOutcome === 'partial'))
    .map((child) => `${child.name}'s worktree ${child.cwd ?? 'its directory'} stays: ${child.retireReason ?? 'retirement kept it'}`);
}

/** What the owner reads when its workflow ends. */
export function endText(record: WorkflowRecord, kept: readonly string[] = []): string {
  const end = record.end;
  if (!end) return `Workflow ${record.name ?? record.id} ended.`;
  const label = `Workflow ${record.name ?? record.id} (${record.id})`;
  const body = end.outcome === 'done'
    ? `${label} is done. Its result:\n${JSON.stringify(end.result ?? null, null, 2)}`
    : end.outcome === 'stopped'
      ? `${label} stopped${end.reason ? `: ${end.reason}` : ''}.`
      : `${label} failed${end.reason ? `: ${end.reason}` : ''}.`;
  return kept.length ? `${body}\n${kept.join('\n')}` : body;
}
