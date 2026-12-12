// The records of a workflow, one execution of a script (docs/design/workflows.md).
// src/core/workflows.ts is the one writer of every field here, and
// test/unit/workflow-owner.test.ts fails on a write anywhere else.

/** Where a workflow stands. `stopping` waits for its live steps to stop; `ended` is final. */
export type WorkflowState = 'running' | 'stopping' | 'ended';

/** How a workflow ended. */
export type WorkflowOutcome = 'done' | 'failed' | 'stopped';

/** The limits the daemon checks inside the workflow's lock, beside the step's child-record write. */
export interface WorkflowBudget {
  /** Steps the workflow may start in all, retries included. */
  readonly maxSteps: number;
  /** Steps that may run at once. */
  readonly maxConcurrent: number;
  /** How long after its start the workflow may start a step, in milliseconds. */
  readonly wallMs?: number;
}

/** A request to stop the workflow, from its owner, a stop of the owner, or the daemon. */
export interface WorkflowStopRequest {
  readonly at: string;
  readonly by: 'owner' | 'owner-retired' | 'daemon';
  readonly reason?: string;
}

/** One exit of the runner that the daemon did not ask for. */
export interface RunnerCrash {
  readonly at: string;
  /** `throw`, `loop`, `memory`, `exit` or `signal`, as the supervisor read it. */
  readonly cause: string;
  readonly detail?: string;
}

/** The end of a workflow, written in the same store call as the notice its owner reads. */
export interface WorkflowEnd {
  readonly at: string;
  readonly outcome: WorkflowOutcome;
  /** The script's return value, for `done`. */
  readonly result?: unknown;
  /** Why it failed or stopped. */
  readonly reason?: string;
}

export interface WorkflowRecord {
  readonly id: string;
  /** A name the owner gave, for workflow_list. */
  readonly name?: string;
  /** The registry id of the session that started the workflow and hears its end. */
  readonly ownerId: string;
  /** The registry id of the workflow's own parent record, whose children are its steps. */
  readonly holderId: string;
  /** The SHA-256 of the script text, which the replay compares. */
  readonly scriptHash: string;
  /** The script's text, so a runner the daemon starts again after a crash or a restart replays the same script. */
  readonly script: string;
  /** The arguments the script was started with. */
  readonly args?: unknown;
  /** The working directory each step starts in unless the script names another. */
  readonly cwd: string;
  readonly budget: WorkflowBudget;
  /** The repository and commit the workflow records at its start, which a step's worktree builds from (issue #717). */
  readonly base?: { repo: string; commit: string };
  readonly createdAt: string;
  readonly workflowState: WorkflowState;
  readonly workflowStateAt: string;
  readonly stopRequest?: WorkflowStopRequest;
  /** The runner's crashes, newest last. Three of the same cause in a row end the workflow. */
  readonly runnerCrashes: readonly RunnerCrash[];
  readonly end?: WorkflowEnd;
  /** When the end's notice reached the owner's spool. A daemon that starts and finds an end without it writes the notice again, under the same receipt. */
  readonly noticeAt?: string;
}

/**
 * A step's place in the script: the position of its call, the hash of what
 * it asks, and the attempt. Replay matches a call to a journal entry by place.
 */
export interface StepPlace {
  /** The call's position in the script's order of calls, from 0. */
  readonly call: number;
  /** The SHA-256 of the call's kind and arguments. */
  readonly hash: string;
  /** The attempt at this call, from 1. A retry is a new attempt. */
  readonly attempt: number;
}

/** What a settled call gave the script. */
export type StepResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string };

/**
 * One line of a workflow's journal. `dispatch` is the mark written before a
 * step spawns, `spawned` records the child the spawn made, and `settle` the
 * result the script receives. A hint read is a call too, and settles with
 * what it read, so a replay gives the script the same value.
 */
export type JournalEntry =
  | { readonly type: 'dispatch'; readonly at: string; readonly place: StepPlace; readonly kind: 'agent' | 'hint' }
  | { readonly type: 'spawned'; readonly at: string; readonly place: StepPlace; readonly childId: string }
  | { readonly type: 'settle'; readonly at: string; readonly place: StepPlace; readonly result: StepResult };
