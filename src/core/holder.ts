// Who holds a parent record (docs/design/workflows.md, "A workflow is a
// holder"). A parent record belonged to a session until workflows: the
// record of a workflow holds the workflow's steps as its children, and has no
// harness and no session. Every reader asks here which holder it has, so none
// reads a workflow's missing session as a session it can act on.
// test/unit/holder-reads.test.ts fails on a read of a parent's `harness` or
// `session` anywhere else.
import type { Harness, ParentRecord } from './types.ts';

/** A session holds the record: the harness it runs and its session id. */
export interface SessionHolder {
  kind: 'session';
  harness: Harness;
  session: string;
}

/** A workflow holds the record, and its steps are the record's children. */
export interface WorkflowHolder {
  kind: 'workflow';
  workflowId: string;
}

/** A scheduled job's own record holds the agents no session can (issue #809). */
export interface ScheduleHolder {
  kind: 'schedule';
  scheduleId: string;
}

export type Holder = SessionHolder | WorkflowHolder | ScheduleHolder;

/** A holder that is no session, in words. */
export function otherHolder(holder: WorkflowHolder | ScheduleHolder): string {
  return holder.kind === 'workflow' ? `workflow ${holder.workflowId}` : `scheduled job ${holder.scheduleId}`;
}

/** The part of a parent record that says who holds it. */
// The two fields are named here rather than picked from ParentRecord, so the
// gate's copy, which renames them there, still accepts a record at each call.
type HolderFields = Pick<ParentRecord, 'id' | 'holder' | 'workflowId' | 'scheduleId'> & { harness?: Harness; session?: string };

/**
 * Who holds a parent record. A record without `holder` predates workflows and
 * is a session's. A session's record that lacks its harness or its session id
 * was written wrong, and the error names it rather than inventing either.
 */
export function holderOf(parent: HolderFields): Holder {
  if (parent.holder === 'workflow') {
    if (!parent.workflowId) throw new Error(`The parent record ${parent.id} says a workflow holds it, and names no workflow.`);
    return { kind: 'workflow', workflowId: parent.workflowId };
  }
  if (parent.holder === 'schedule') {
    if (!parent.scheduleId) throw new Error(`The parent record ${parent.id} says a scheduled job holds it, and names no job.`);
    return { kind: 'schedule', scheduleId: parent.scheduleId };
  }
  if (!parent.harness || !parent.session) throw new Error(`The parent record ${parent.id} is a session's, and lacks its ${parent.harness ? 'session id' : 'harness'}.`);
  return { kind: 'session', harness: parent.harness, session: parent.session };
}

/**
 * Who holds a record, or nothing for a record written wrong. A loop over every
 * record reads through this, so one bad record never stops it.
 */
export function holderIfWhole(parent: HolderFields): Holder | undefined {
  try {
    return holderOf(parent);
  } catch {
    return undefined;
  }
}

/** The session that holds a record, or nothing for a workflow's or for one written wrong. */
export function sessionIfWhole(parent: HolderFields): SessionHolder | undefined {
  const holder = holderIfWhole(parent);
  return holder?.kind === 'session' ? holder : undefined;
}

/** The session that holds a record, or nothing for a workflow's. */
export function sessionOf(parent: HolderFields): SessionHolder | undefined {
  const holder = holderOf(parent);
  return holder.kind === 'session' ? holder : undefined;
}

/** An act that only a session's record can take, asked of a workflow's. */
export class NotASession extends Error {
  readonly workflowId: string;
  constructor(parent: Pick<ParentRecord, 'id'>, workflowId: string, act: string) {
    super(`${act} needs a session, and the parent record ${parent.id} belongs to the workflow ${workflowId}. workflow_list shows the workflow, and workflow_stop ends it.`);
    this.name = 'NotASession';
    this.workflowId = workflowId;
  }
}

/** The session that holds a record, for an act only a session takes. A workflow's record gets a refusal that names the act. */
export function requireSession(parent: HolderFields, act: string): SessionHolder {
  const holder = holderOf(parent);
  if (holder.kind === 'workflow') throw new NotASession(parent, holder.workflowId, act);
  if (holder.kind === 'schedule') throw new Error(`${act} needs a session, and the parent record ${parent.id} belongs to a scheduled job. cron_list shows the job.`);
  return holder;
}

/** Whether two records are held by the same session. A workflow's record matches none. */
export function sameSession(parent: HolderFields, harness: string | undefined, session: string | undefined): boolean {
  const holder = sessionOf(parent);
  return !!holder && holder.harness === harness && holder.session === session;
}

/** A label for the holder in a log line or a doctor line: `<harness> <session>` or `workflow <id>`. */
export function holderLabel(parent: HolderFields): string {
  const holder = holderOf(parent);
  return holder.kind === 'session' ? `${holder.harness} ${holder.session}` : holder.kind === 'workflow' ? `workflow ${holder.workflowId}` : `scheduled job ${holder.scheduleId}`;
}
