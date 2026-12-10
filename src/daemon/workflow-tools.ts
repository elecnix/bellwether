// The three workflow tools (docs/design/workflows.md, "The tools"):
// workflow_start, workflow_list and workflow_stop. A session's call reaches
// them through its service; the engine runs what they start.
import fs from 'node:fs';
import path from 'node:path';
import { configPath } from '../core/channel-config.ts';
import { readParent } from '../core/registry.ts';
import type { Store } from '../core/store/interface.ts';
import type { CallerIdentity } from '../core/types.ts';
import type { WorkflowBudget, WorkflowRecord } from '../core/workflow-types.ts';
import { replayOf } from '../core/workflows.ts';
import type { StartRequest } from './workflow-engine.ts';

/** The caps a machine gives a workflow, which a start request can lower and never raise. */
export interface WorkflowCaps {
  maxSteps: number;
  maxConcurrent: number;
  wallMinutes: number;
}

/** The caps of a machine whose operator wrote none. */
export const DEFAULT_CAPS: WorkflowCaps = { maxSteps: 20, maxConcurrent: 4, wallMinutes: 240 };

/**
 * The machine's caps file, `workflows.json` beside the machine's config
 * document, so the directory BELLWETHER_CONFIG names holds it too: the
 * machine's configuration has one location rule (`machine.json` follows it).
 */
export function capsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.dirname(configPath(env)), 'workflows.json');
}

/** The machine's caps, the defaults for each one its file leaves out. A file that does not parse, or a cap that is no positive whole number, is refused by name. */
export function machineCaps(file = capsPath()): WorkflowCaps {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_CAPS };
    throw new WorkflowToolRefused(`The workflow caps file ${file} could not be read: ${(error as Error).message}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new WorkflowToolRefused(`The workflow caps file ${file} is not JSON: ${(error as Error).message}. Fix it, or remove it for the defaults.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new WorkflowToolRefused(`The workflow caps file ${file} holds a JSON object with maxSteps, maxConcurrent and wallMinutes.`);
  const caps = { ...DEFAULT_CAPS };
  for (const key of ['maxSteps', 'maxConcurrent', 'wallMinutes'] as const) {
    const value = (parsed as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || (value as number) < 1) throw new WorkflowToolRefused(`The workflow caps file ${file} sets ${key} to ${JSON.stringify(value)}, and a cap is a whole number from 1.`);
    caps[key] = value as number;
  }
  return caps;
}

/** A refusal the caller reads as the tool's answer. */
export class WorkflowToolRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowToolRefused';
  }
}

/** What the tools need of the engine. */
export interface ToolEngine {
  start(request: StartRequest): WorkflowRecord;
  stop(id: string, by: 'owner' | 'owner-retired', reason?: string): Promise<WorkflowRecord | undefined>;
  phaseOf(id: string): string | undefined;
}

export interface WorkflowToolsOptions {
  store: Store;
  engine: ToolEngine;
  caps?: () => WorkflowCaps;
  now?: () => number;
}

/** The arguments a later issue adds, refused by name so a script never loses one quietly. */
const LATER: Record<string, string> = {
  name: 'A saved script, started by its name, comes with #718; pass the script itself.',
  schema: "A result's schema comes with #718.",
  machine: "A step names its machine in its agent call, as agent(prompt, { machine: 'name' }).",
  isolation: "A step's own worktree is set in its agent call, as agent(prompt, { isolation: 'worktree' }).",
};

const KNOWN = new Set(['script', 'args', 'cwd', 'label', 'max_steps', 'max_concurrent', 'wall_minutes']);

export class WorkflowTools {
  private readonly store: Store;
  private readonly engine: ToolEngine;
  private readonly caps: () => WorkflowCaps;
  private readonly now: () => number;
  /** Owners whose retirement or stop is under way, with the departures that hold each. A start for one is refused. */
  private readonly departing = new Map<string, number>();
  /** Owners held until a time, which a far parent's departure check gives: nothing here sees the end of that departure, so the hold lapses. */
  private readonly heldUntil = new Map<string, number>();

  constructor(options: WorkflowToolsOptions) {
    this.store = options.store;
    this.engine = options.engine;
    this.caps = options.caps ?? (() => machineCaps());
    this.now = options.now ?? Date.now;
  }

  /** `workflow_start`: start a script for the calling session, under the lower of each cap. */
  start(ownerId: string, caller: CallerIdentity, args: Record<string, unknown>): string {
    for (const [key, why] of Object.entries(LATER)) if (args[key] !== undefined) throw new WorkflowToolRefused(`workflow_start does not take ${key} yet. ${why}`);
    for (const key of Object.keys(args)) if (!KNOWN.has(key) && args[key] !== undefined) throw new WorkflowToolRefused(`workflow_start does not take ${key}. It takes script, args, cwd, label, max_steps, max_concurrent and wall_minutes.`);
    const script = args['script'];
    if (typeof script !== 'string' || !script.trim()) throw new WorkflowToolRefused('workflow_start needs a script: the body of an async function that calls agent, parallel, pipeline and phase.');
    const stepOf = this.workflowOfStep(caller);
    if (stepOf) throw new WorkflowToolRefused(`This session is a step of the workflow ${stepOf.name ?? stepOf.id}, and a step cannot start a workflow: its caps would multiply the workflow's.`);
    if (this.departing.has(ownerId) || (this.heldUntil.get(ownerId) ?? 0) > this.now()) throw new WorkflowToolRefused('This session is retiring or stopping, and its running workflows are stopping with it, so no workflow starts until that ends.');
    const owner = readParent(ownerId);
    if (!owner) throw new WorkflowToolRefused('This session has no record on this machine, so it cannot own a workflow here. `bellwether doctor` shows why.');
    if (owner.holder === 'workflow') throw new WorkflowToolRefused('A workflow cannot start a workflow.');
    const machine = this.caps();
    const budget: WorkflowBudget = {
      maxSteps: lower(machine.maxSteps, args['max_steps'], 'max_steps'),
      maxConcurrent: lower(machine.maxConcurrent, args['max_concurrent'], 'max_concurrent'),
      wallMs: lower(machine.wallMinutes, args['wall_minutes'], 'wall_minutes') * 60_000,
    };
    const cwd = typeof args['cwd'] === 'string' && args['cwd'] ? args['cwd'] : owner.cwd;
    const label = typeof args['label'] === 'string' && args['label'] ? args['label'] : undefined;
    // A label names one running workflow of its owner, so workflow_stop by label never ends the wrong one.
    const taken = label ? this.store.workflows().find((record) => record.ownerId === ownerId && record.name === label && record.workflowState !== 'ended') : undefined;
    if (taken) throw new WorkflowToolRefused(`This session already runs a workflow labelled ${JSON.stringify(label)}: ${taken.id}. Pick another label, or stop that one first with workflow_stop.`);
    const record = this.engine.start({ ownerId, script, cwd, budget, ...(args['args'] === undefined ? {} : { args: args['args'] }), ...(label ? { name: label } : {}) });
    return `Started workflow ${record.id}${label ? ` (${label})` : ''} in ${cwd}, with a budget of ${budget.maxSteps} steps, ${budget.maxConcurrent} at once, ${Math.round((budget.wallMs ?? 0) / 60_000)} minutes. Its end arrives as one event with the script's result. workflow_list shows its steps, and workflow_stop ends it.`;
  }

  /** `workflow_list`: the caller's workflows, or one workflow's journal. */
  list(ownerId: string, args: Record<string, unknown>): string {
    const target = typeof args['workflow'] === 'string' ? args['workflow'] : undefined;
    if (target) return this.journalOf(this.own(ownerId, target));
    const mine = this.store.workflows().filter((record) => record.ownerId === ownerId);
    if (!mine.length) return 'This session has no workflow.';
    return mine.map((record) => this.line(record)).join('\n');
  }

  /** `workflow_stop`: stop one of the caller's workflows, its runner and then its steps. */
  async stop(ownerId: string, args: Record<string, unknown>): Promise<string> {
    const target = typeof args['workflow'] === 'string' ? args['workflow'] : '';
    const record = this.own(ownerId, target);
    if (record.workflowState === 'ended') return `Workflow ${label(record)} already ended: ${record.end?.outcome ?? 'ended'}.`;
    const reason = typeof args['reason'] === 'string' && args['reason'] ? args['reason'] : undefined;
    const ended = await this.engine.stop(record.id, 'owner', reason);
    return `Stopped workflow ${label(record)}: its runner and every step it started have stopped${ended?.workflowState === 'ended' ? ', and its end is written' : ''}. The end arrives as one event.`;
  }

  /**
   * Mark owners as departing, so no workflow starts for them until the
   * returned release runs. A departure holds the mark from the check that
   * found its workflows to the write that records it, or a workflow started
   * in between would outlive the retirement. The release is safe to call twice.
   */
  depart(ownerIds: readonly string[]): () => void {
    const marked = [...new Set(ownerIds)];
    for (const id of marked) this.departing.set(id, (this.departing.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of marked) {
        const left = (this.departing.get(id) ?? 1) - 1;
        if (left > 0) this.departing.set(id, left);
        else this.departing.delete(id);
      }
    };
  }

  /**
   * Hold owners for a bounded time, for a departure whose end this daemon does
   * not see: a parent on another machine closes the child's tab after its
   * check. The hold lapses by the clock, read when a start asks, so no timer
   * runs and a stop that failed later leaves nothing held for long.
   */
  hold(ownerIds: readonly string[], ms: number): void {
    const until = this.now() + ms;
    for (const id of ownerIds) this.heldUntil.set(id, Math.max(this.heldUntil.get(id) ?? 0, until));
  }

  /** Whether an owner still holds a mark a departure check set. */
  held(ownerId: string): boolean {
    return (this.heldUntil.get(ownerId) ?? 0) > this.now();
  }

  /** Clear a mark a departure check set, once its stop is done or its parent's stop failed. */
  release(ownerIds: readonly string[]): void {
    for (const id of ownerIds) this.heldUntil.delete(id);
  }

  /**
   * Stop a departing owner's workflows, each with its steps, before the
   * departure is recorded. The owners stay marked while the stop runs, and the
   * stop then lists their workflows again, so one that started after the
   * caller's list stops too.
   */
  async stopOwned(ids: readonly string[], reason: string): Promise<void> {
    const owners = ids.map((id) => this.store.workflow(id)?.ownerId).filter((id): id is string => id !== undefined);
    const release = this.depart(owners);
    try {
      const stopped = new Set<string>();
      for (let pending = [...ids]; pending.length; pending = this.runningOf(owners).filter((id) => !stopped.has(id))) {
        for (const id of pending) {
          stopped.add(id);
          await this.engine.stop(id, 'owner-retired', reason);
        }
      }
    } finally {
      release();
    }
  }

  private runningOf(owners: readonly string[]): string[] {
    return this.store.workflows().filter((record) => owners.includes(record.ownerId) && record.workflowState !== 'ended').map((record) => record.id);
  }

  /** The workflow whose record lists the caller as a step, if any. */
  private workflowOfStep(caller: CallerIdentity): WorkflowRecord | undefined {
    if (!caller.childId) return undefined;
    for (const record of this.store.workflows()) {
      if (record.workflowState === 'ended') continue;
      if (this.store.parent(record.holderId)?.children.some((child) => child.id === caller.childId)) return record;
    }
    return undefined;
  }

  private own(ownerId: string, target: string): WorkflowRecord {
    const mine = this.store.workflows().filter((record) => record.ownerId === ownerId);
    // An id names one workflow. A label names the running workflow that has it, and else the newest that ended with it.
    const byLabel = mine.filter((record) => record.name === target);
    const found = mine.find((record) => record.id === target) ?? byLabel.find((record) => record.workflowState !== 'ended') ?? byLabel.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (!found) throw new WorkflowToolRefused(`This session has no workflow ${JSON.stringify(target)}. workflow_list names its workflows.`);
    return found;
  }

  private line(record: WorkflowRecord): string {
    const places = [...replayOf(this.store.journal(record.id)).values()];
    const started = places.filter((state) => state.kind === 'agent' && state.dispatched).length;
    const steps = this.store.parent(record.holderId)?.children ?? [];
    const live = steps.filter((child) => !child.exitedAt);
    const phase = this.engine.phaseOf(record.id);
    const head = `${label(record)}: ${record.workflowState}${phase ? `, phase ${phase}` : ''}, ${started} of ${record.budget.maxSteps} steps started, ${live.length} running`;
    const end = record.end ? `, ended ${record.end.outcome} at ${record.end.at}${record.end.reason ? `: ${record.end.reason}` : ''}` : '';
    const stepLines = live.map((child) => `  step ${child.name} (${child.id}), ${child.lastStatus ?? 'starting'}: agent_read reads it`);
    return [head + end, ...stepLines].join('\n');
  }

  private journalOf(record: WorkflowRecord): string {
    const lines = this.store.journal(record.id).map((entry) => {
      const where = `call ${entry.place.call} attempt ${entry.place.attempt}`;
      if (entry.type === 'dispatch') return `${entry.at} dispatch ${where} (${entry.kind})`;
      if (entry.type === 'spawned') return `${entry.at} spawned ${where}: step ${entry.childId}`;
      return `${entry.at} settle ${where}: ${entry.result.ok ? JSON.stringify(entry.result.value).slice(0, 200) : `failed, ${entry.result.error}`}`;
    });
    return [this.line(record), ...(lines.length ? lines : ['(the journal is empty)'])].join('\n');
  }
}

function label(record: WorkflowRecord): string {
  return record.name ? `${record.name} (${record.id})` : record.id;
}

/** The lower of the machine's cap and the one asked for, which must be a whole number from 1. */
function lower(cap: number, asked: unknown, name: string): number {
  if (asked === undefined) return cap;
  if (!Number.isInteger(asked) || (asked as number) < 1) throw new WorkflowToolRefused(`workflow_start's ${name} is a whole number from 1, not ${JSON.stringify(asked)}.`);
  return Math.min(cap, asked as number);
}
