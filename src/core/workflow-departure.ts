// What an owner's departure does with its workflows (docs/design/workflows.md,
// "Changes to the owner"). A retirement or a stop names `workflows: "stop"`
// and the daemon stops each running workflow before the retirement is
// recorded, or it is refused with each workflow's id and nothing written. A
// move or a teleport is refused while a workflow of the owner runs, because a
// workflow stays on its owner's machine.
import { ownRecordsOf } from './free.ts';
import type { Store } from './store/interface.ts';
import type { WorkflowRecord } from './workflow-types.ts';

/** The one disposition a departure can give its workflows. */
export const WORKFLOWS_STOP = 'stop';

/** A running workflow as a refusal or a reply names it. */
export interface OwnedWorkflow {
  id: string;
  name?: string;
}

/** The workflows that have not ended among those the given registries own. */
export function runningWorkflowsOf(store: Store, ownerIds: readonly string[]): WorkflowRecord[] {
  if (!ownerIds.length) return [];
  const owners = new Set(ownerIds);
  return store.workflows().filter((record) => owners.has(record.ownerId) && record.workflowState !== 'ended');
}

/** The registry ids of a session's own records on this machine, which are the owners its workflows name. */
export function ownerIdsOfSession(session: string | undefined, addresses: readonly string[], connected: readonly string[] = []): string[] {
  return ownRecordsOf(session, addresses, connected).map((record) => record.id);
}

/** The running workflows of a session's own registries on this machine, found as the children gate finds them. */
export function runningWorkflowsOfSession(store: Store, session: string | undefined, addresses: readonly string[], connected: readonly string[] = []): OwnedWorkflow[] {
  const ids = ownRecordsOf(session, addresses, connected).map((record) => record.id);
  return runningWorkflowsOf(store, ids).map(owned);
}

/** A workflow as the departure names it. */
export function owned(record: WorkflowRecord): OwnedWorkflow {
  return { id: record.id, ...(record.name ? { name: record.name } : {}) };
}

/** The workflows, each by its label and id. */
export function namedWorkflows(workflows: readonly OwnedWorkflow[]): string {
  return workflows.map((workflow) => (workflow.name ? `${workflow.name} (${workflow.id})` : workflow.id)).join(', ');
}

/**
 * The refusal for a retirement or a stop of a session that owns running
 * workflows, or undefined when it may go on. `requested` is the caller's
 * `workflows` argument; only "stop" lets the departure go on.
 */
export function workflowDepartureRefusal(who: string, running: readonly OwnedWorkflow[], requested: string | undefined, tool: string): string | undefined {
  if (!running.length) return undefined;
  const count = running.length === 1 ? 'a workflow that is still running' : `${running.length} workflows that are still running`;
  if (requested === undefined) return `${who} owns ${count}: ${namedWorkflows(running)}. A departing owner names what becomes of its workflows: pass workflows: "${WORKFLOWS_STOP}" to ${tool} to stop ${running.length === 1 ? 'it' : 'them'} first, or stop ${running.length === 1 ? 'it' : 'each'} with workflow_stop. Nothing was written.`;
  if (requested !== WORKFLOWS_STOP) return `${tool} takes workflows: "${WORKFLOWS_STOP}", not ${JSON.stringify(requested)}, for the workflows ${who} owns: ${namedWorkflows(running)}. Nothing was written.`;
  return undefined;
}

/** The line a departure's reply carries about the workflows it stopped. */
export function stoppedLine(stopped: readonly OwnedWorkflow[]): string {
  if (!stopped.length) return '';
  return `${stopped.length === 1 ? 'Its workflow' : `Its ${stopped.length} workflows`} stopped, with every step ${stopped.length === 1 ? 'it' : 'they'} started: ${namedWorkflows(stopped)}. The end of each arrives as one event.`;
}

/** What a parent's daemon asks the machine a far child runs on, before its agent_stop closes anything there (issue #717). */
export interface DepartureAsk {
  parentId: string;
  childId: string;
  /** The caller's `workflows` argument to agent_stop. */
  workflows?: string;
}

/** What that machine answers: clear, with the workflows it stopped, or a refusal in the words a local agent_stop gives. */
export type DepartureAnswer = { clear: true; stopped: OwnedWorkflow[] } | { refused: string };

/** How a departure stops workflows: the daemon's engine, by id. */
export type WorkflowStopper = (ids: readonly string[], reason: string) => Promise<void>;

/** How a departure holds its owners' marks, so no workflow starts for them until the departure is recorded or refused. The release ends the hold. */
export type WorkflowDepart = (ownerIds: readonly string[]) => () => void;
