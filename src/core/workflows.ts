// The one writer of a workflow's records (docs/design/workflows.md, "The
// journal"): the workflow record, its journal, and the parent record that holds
// its steps. Each transition is a function here, and checks the order
// model/Workflow.tla proves: a step is marked before it spawns and recorded
// after, a settled place is never dispatched again, and the end is one write.
// The caller holds the workflow's lock, `workflow:<id>` in
// src/core/child-lock.ts, across a check and the write it guards.
// test/unit/workflow-owner.test.ts fails on a write of these fields anywhere else.
import crypto from 'node:crypto';
import { REGISTRY_SCHEMA, type ParentRecord } from './types.ts';
import type { Store } from './store/interface.ts';
import type { JournalEntry, RunnerCrash, StepPlace, StepResult, WorkflowBudget, WorkflowEnd, WorkflowRecord, WorkflowStopRequest } from './workflow-types.ts';
import { ownPaneFields } from './herdr-link.ts';

/** Every field this module alone writes, on a workflow record, a journal entry, or the parent record a workflow holds. */
export const WORKFLOW_FIELD_NAMES = ['holder', 'workflowId', 'scriptHash', 'holderId', 'budget', 'base', 'stopRequest', 'runnerCrashes', 'end', 'workflowState', 'workflowStateAt', 'place', 'result', 'noticeAt'] as const;

/** Same-cause runner crashes in a row that end the workflow as failed. */
export const SAME_CAUSE_CRASHES = 3;

/** A transition the journal or the record refuses, with the reason. */
export class WorkflowRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowRefused';
  }
}

/** The registry id of a workflow's own parent record. */
export function holderIdFor(workflowId: string): string {
  return `workflow-${workflowId}`;
}

/** A new workflow id. */
export function newWorkflowId(): string {
  return `wf_${crypto.randomBytes(6).toString('hex')}`;
}

/** The key of a place in the journal: a call, the hash of what it asks, and the attempt. */
export function placeKey(place: StepPlace): string {
  return `${place.call}:${place.hash}:${place.attempt}`;
}

export interface StartWorkflow {
  id?: string;
  name?: string;
  ownerId: string;
  script: string;
  args?: unknown;
  cwd: string;
  budget: WorkflowBudget;
  /** The repository and commit a step's worktree builds from, read at the start (issue #717). */
  base?: { repo: string; commit: string };
  host: string;
  /** The depth of the owner, so the steps sit one below the workflow's record. */
  ownerDepth: number;
  /**
   * The herdr where the owner's children here go when the workflow starts,
   * as src/core/herdr-link.ts chose it. The workflow's record keeps it as its
   * hello, and from then on that module's rule places the steps.
   */
  herdr?: string;
  now?: number;
}

/**
 * Write a workflow's record, then the parent record that holds its steps.
 * The record names its holder first, so a crash between the two leaves a
 * record whose holder `ensureHolder` writes on the next read, never a holder
 * that no workflow claims.
 */
export function startWorkflow(store: Store, start: StartWorkflow): WorkflowRecord {
  const id = start.id ?? newWorkflowId();
  if (store.workflow(id)) throw new WorkflowRefused(`A workflow ${id} already exists.`);
  const at = new Date(start.now ?? Date.now()).toISOString();
  const record: WorkflowRecord = {
    id,
    ...(start.name ? { name: start.name } : {}),
    ownerId: start.ownerId,
    holderId: holderIdFor(id),
    scriptHash: crypto.createHash('sha256').update(start.script).digest('hex'),
    script: start.script,
    ...(start.args !== undefined ? { args: start.args } : {}),
    cwd: start.cwd,
    budget: start.budget,
    ...(start.base ? { base: start.base } : {}),
    createdAt: at,
    workflowState: 'running',
    workflowStateAt: at,
    runnerCrashes: [],
  };
  store.putWorkflow(record);
  ensureHolder(store, record, start.host, start.ownerDepth, start.now, start.herdr);
  return record;
}

/** Write the workflow's parent record when it is missing, as after a crash between the two writes of a start. */
export function ensureHolder(store: Store, record: WorkflowRecord, host: string, ownerDepth: number, now = Date.now(), herdr?: string): ParentRecord {
  const existing = store.parent(record.holderId);
  if (existing) return existing;
  const holder: ParentRecord = {
    schema: REGISTRY_SCHEMA,
    id: record.holderId,
    holder: 'workflow',
    workflowId: record.id,
    host,
    cwd: record.cwd,
    depth: ownerDepth + 1,
    ...ownPaneFields(herdr),
    children: [],
    updatedAt: new Date(now).toISOString(),
  };
  return store.saveParent(holder);
}

/** What the journal says of each place: whether it was dispatched, the child it spawned, and what it settled with. */
export interface PlaceState {
  place: StepPlace;
  kind?: 'agent' | 'hint';
  dispatched: boolean;
  childId?: string;
  settled?: StepResult;
}

/** Fold a journal into the state of each place, in the order the places were first written. */
export function replayOf(journal: readonly JournalEntry[]): Map<string, PlaceState> {
  const places = new Map<string, PlaceState>();
  for (const entry of journal) {
    const key = placeKey(entry.place);
    const state = places.get(key) ?? { place: entry.place, dispatched: false };
    if (entry.type === 'dispatch') {
      state.dispatched = true;
      state.kind = entry.kind;
    } else if (entry.type === 'spawned') state.childId = entry.childId;
    else if (!state.settled) state.settled = entry.result;
    places.set(key, state);
  }
  return places;
}

function running(store: Store, id: string, act: string): WorkflowRecord {
  const record = store.workflow(id);
  if (!record) throw new WorkflowRefused(`There is no workflow ${id}.`);
  if (record.workflowState !== 'running') throw new WorkflowRefused(`The workflow ${id} is ${record.workflowState}, so it cannot ${act}.`);
  return record;
}

/**
 * Mark a place before its step spawns. A place already dispatched or settled
 * is refused, which keeps DispatchOnce and SettledNeverDispatched: a replay
 * reads the place's state instead of dispatching it again.
 */
export function markDispatch(store: Store, id: string, place: StepPlace, kind: 'agent' | 'hint', now = Date.now()): void {
  running(store, id, 'dispatch a step');
  const state = replayOf(store.journal(id)).get(placeKey(place));
  if (state?.settled) throw new WorkflowRefused(`The place ${placeKey(place)} of workflow ${id} has settled, so it is not dispatched again.`);
  if (state?.dispatched) throw new WorkflowRefused(`The place ${placeKey(place)} of workflow ${id} was dispatched already.`);
  store.appendJournal(id, { type: 'dispatch', at: new Date(now).toISOString(), place, kind });
}

/** Record the child a dispatched place spawned, once. */
export function recordSpawned(store: Store, id: string, place: StepPlace, childId: string, now = Date.now()): void {
  const state = replayOf(store.journal(id)).get(placeKey(place));
  if (!state?.dispatched) throw new WorkflowRefused(`The place ${placeKey(place)} of workflow ${id} was never dispatched, so no spawn is recorded for it.`);
  if (state.childId === childId) return;
  if (state.childId) throw new WorkflowRefused(`The place ${placeKey(place)} of workflow ${id} spawned ${state.childId} already.`);
  store.appendJournal(id, { type: 'spawned', at: new Date(now).toISOString(), place, childId });
}

/**
 * Settle a dispatched place with the result the script receives. A second
 * settle of the same place keeps the first result, so a late report after a
 * crash cannot change what a replay gives the script. Returns the result the
 * journal holds.
 */
export function settleStep(store: Store, id: string, place: StepPlace, result: StepResult, now = Date.now()): StepResult {
  const state = replayOf(store.journal(id)).get(placeKey(place));
  if (!state?.dispatched) throw new WorkflowRefused(`The place ${placeKey(place)} of workflow ${id} was never dispatched, so it cannot settle.`);
  if (state.settled) return state.settled;
  store.appendJournal(id, { type: 'settle', at: new Date(now).toISOString(), place, result });
  return result;
}

/** Ask a running workflow to stop. Its live steps stop, and the end follows once none runs. A second request keeps the first. */
export function requestStop(store: Store, id: string, by: WorkflowStopRequest['by'], reason?: string, now = Date.now()): WorkflowRecord | undefined {
  return store.updateWorkflow(id, (record) => {
    if (record.workflowState !== 'running') return record;
    const at = new Date(now).toISOString();
    return { ...record, workflowState: 'stopping', workflowStateAt: at, stopRequest: { at, by, ...(reason ? { reason } : {}) } };
  });
}

/** Count a crash of the runner. The third of one cause in a row ends the workflow as failed, in the same write. */
export function recordRunnerCrash(store: Store, id: string, crash: Omit<RunnerCrash, 'at'>, now = Date.now()): { record?: WorkflowRecord; ended: boolean } {
  let ended = false;
  const record = store.updateWorkflow(id, (current) => {
    if (current.workflowState === 'ended') return current;
    const at = new Date(now).toISOString();
    const crashes = [...current.runnerCrashes, { at, ...crash }].slice(-10);
    const lastSame = crashes.slice(-SAME_CAUSE_CRASHES);
    ended = lastSame.length === SAME_CAUSE_CRASHES && lastSame.every((entry) => entry.cause === crash.cause);
    if (!ended) return { ...current, runnerCrashes: crashes };
    const end: WorkflowEnd = { at, outcome: 'failed', reason: `the runner crashed ${SAME_CAUSE_CRASHES} times in a row from the same cause, ${crash.cause}${crash.detail ? `: ${crash.detail}` : ''}` };
    return { ...current, runnerCrashes: crashes, workflowState: 'ended', workflowStateAt: at, end };
  });
  return { ...(record ? { record } : {}), ended };
}

/** A runner that ran without crashing clears the count, so three crashes in a row means in a row. */
export function clearRunnerCrashes(store: Store, id: string): void {
  store.updateWorkflow(id, (record) => (record.runnerCrashes.length ? { ...record, runnerCrashes: [] } : record));
}

/** End a workflow, in one write. An ended workflow keeps its first end. */
export function endWorkflow(store: Store, id: string, end: Omit<WorkflowEnd, 'at'>, now = Date.now()): WorkflowRecord | undefined {
  return store.updateWorkflow(id, (record) => {
    if (record.workflowState === 'ended') return record;
    const at = new Date(now).toISOString();
    return { ...record, workflowState: 'ended', workflowStateAt: at, end: { at, ...end } };
  });
}

/** Record that the end's notice reached the owner's spool, once. */
export function recordNotice(store: Store, id: string, now = Date.now()): void {
  store.updateWorkflow(id, (record) => (record.workflowState !== 'ended' || record.noticeAt ? record : { ...record, noticeAt: new Date(now).toISOString() }));
}

/** Remove an ended workflow: its record, its journal, and the parent record that held its steps. */
export function removeWorkflow(store: Store, id: string): boolean {
  const record = store.workflow(id);
  if (!record) return false;
  if (record.workflowState !== 'ended') throw new WorkflowRefused(`The workflow ${id} is ${record.workflowState}; stop it before removing it.`);
  store.removeParent(record.holderId);
  return store.removeWorkflow(id);
}

/** Why a workflow may not start another step now, or nothing when it may. The caller holds the lock, and writes the child record in the same hold. */
export function budgetRefusal(record: WorkflowRecord, journal: readonly JournalEntry[], liveSteps: number): string | undefined {
  const started = [...replayOf(journal).values()].filter((state) => state.kind === 'agent' && state.dispatched).length;
  if (started >= record.budget.maxSteps) return `the workflow has started ${started} steps, its budget of ${record.budget.maxSteps}`;
  if (liveSteps >= record.budget.maxConcurrent) return `${liveSteps} steps run now, the most it runs at once`;
  return undefined;
}
