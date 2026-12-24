// parent_report: a child appends one JSON line to its parent's spool file.
// A file keeps the child and the parent independent: either process can die
// and the report still waits for the other one.
import { cutText } from './cut-text.ts';
import { LOCAL_HOST } from './machine.ts';
import path from 'node:path';
import { mcpDir, registryPath, relayChildPath } from './paths.ts';
import { listParents, readParent, updateChild } from './registry.ts';
import { giftedHolder } from './give.ts';
import { store } from './store/index.ts';
import type { UnreadableLine } from './store/interface.ts';
import { MODAL_LINE_LIMIT } from './modal.ts';
import { readRelayRecord, type RelayRecord } from './relay-records.ts';
import type { CallerIdentity, ChildRecord, ParentRecord, ReportStatus, RelayVerdict, ReportVia, SpoolReport } from './types.ts';
import { harnessNamed } from './harnesses/index.ts';
import { freedRefusal } from './peers.ts';
import { freeNow } from './free.ts';
import { PROMPT_NOTICE } from './tool-names.ts';

export function harnessForEnv(): string {
  if (process.env['BELLWETHER_HARNESS']) return process.env['BELLWETHER_HARNESS'];
  if (process.env['CLAUDE_CODE_SESSION_ID']) return 'claude-code';
  return 'pi';
}

export function childFromEnv(): string | undefined {
  return process.env['BELLWETHER_CHILD'];
}

export { maxDepthFromEnv } from './depth-env.ts';

export function depthFromEnv(): number {
  const value = Number.parseInt(process.env['BELLWETHER_DEPTH'] ?? '0', 10);
  return Number.isFinite(value) ? value : 0;
}

/** Append one report to the parent's spool, creating it if needed. A report that carries a receipt applies once. */
export function writeReport(report: Omit<SpoolReport, 'at' | 'seq'> & { at?: string; seq?: number }): SpoolReport {
  return store().appendReport(report).report;
}

/**
 * Find the child a caller speaks for, from the records this machine holds: by
 * the child id its spawn handed it, or by the live pane it runs in. A child id
 * whose record holds another pane is refused, because one of the two is wrong.
 */
export function childOfCaller(caller: CallerIdentity): { parent: ParentRecord; child: ChildRecord } | undefined {
  const parents = listParents();
  if (caller.childId) {
    for (const parent of parents) {
      const child = parent.children.find((entry) => entry.id === caller.childId);
      if (!child) continue;
      if (caller.paneId && child.paneId && child.paneId !== caller.paneId) {
        throw new Error(`parent_report was called for child ${child.id}, whose record holds pane ${child.paneId}, from pane ${caller.paneId}. The two do not name one herdr pane, so nothing was reported. The child can still report from its shell with bellwether report --child ${child.id} --status done --text "<what it did>", and agent_spawn and resume gives it a new MCP config for its new pane.`);
      }
      return { parent, child };
    }
  }
  if (!caller.paneId) return undefined;
  for (const parent of parents) {
    const child = parent.children.find((entry) => !entry.exitedAt && entry.paneId === caller.paneId && (entry.host ?? LOCAL_HOST) === LOCAL_HOST);
    if (child) return { parent, child };
  }
  return undefined;
}

/**
 * Report for the child a daemon call came from. The daemon serves every
 * session on the machine, so the parent comes from the child record the
 * daemon holds, never from an environment variable.
 */
export function reportForCaller(caller: CallerIdentity, status: ReportStatus, text: string): SpoolReport {
  const found = childOfCaller(caller);
  if (!found) {
    const where = caller.paneId ? `pane ${caller.paneId}` : 'a session that is not in a herdr pane';
    const asked = caller.childId ? `child id ${caller.childId}, which no registry on this machine holds` : 'no child id';
    throw new Error(
      `parent_report has nobody to report to: it was called from ${where} with ${asked}, and no Bellwether child runs in that pane. ` +
        `A spawn starts each Claude Code child with --mcp-config=${path.join(mcpDir(), '<child id>.json')}, which names the child to its server. ` +
        `A server loaded from a user-level mcpServers entry in a pane Bellwether did not start has no record here, and neither does a child on another machine whose spawn could not register it at ${relayChildPath('<child id>')}.`,
    );
  }
  const { parent, child } = found;
  return writeReport({ parentId: parent.id, parentPaneId: parent.paneId, childId: child.id, childName: child.name, paneId: child.paneId || caller.paneId, status, text, via: 'tool' });
}

/** What a report names: who sent it, to whom, and the receipt that makes it unique. */
export interface ReportInput {
  /** The parent the sender says the report is for. Checked against the record, never trusted alone. */
  parentId?: string;
  childId?: string;
  paneId?: string;
  receipt?: string;
  status: ReportStatus;
  text: string;
  /** Which path sent it: the child's parent_report tool, or the command in its shell. */
  via?: ReportVia;
  /** For a shell report: whether a connected session of the child was offered parent_report. */
  toolOffered?: boolean;
  /** Set when the line carries no report but the verdict the child's own machine reached (issue #693). */
  verdict?: RelayVerdict;
}

/** Where a report goes: into a parent this daemon holds, or into the relay outbox for a parent on another machine. */
export type ReportRoute = { kind: 'local'; parent: ParentRecord; child: ChildRecord } | { kind: 'relay'; record: RelayRecord };

/**
 * The machine a report named holds only the tombstone of the session: the
 * session moved away, and another machine serves its registry now (issue
 * #819). The report is not this machine's to refuse, so the daemon that holds
 * the child keeps it for the machine that serves the session.
 */
export class ParentMovedAway extends Error {
  readonly parentId: string;
  readonly movedTo: string | undefined;

  constructor(parentId: string, movedTo: string | undefined) {
    super(`the session ${parentId} moved to machine ${movedTo ?? 'another machine'}, and this machine keeps only the record it left`);
    this.name = 'ParentMovedAway';
    this.parentId = parentId;
    this.movedTo = movedTo;
  }
}

/**
 * Decide where a report goes. A parent this daemon holds always wins, so a
 * report the local daemon can serve never waits for another machine. A child
 * with a relay record has its report kept for its parent's daemon, which
 * connects to this machine to collect it.
 */
export function routeReport(input: Pick<ReportInput, 'parentId' | 'childId' | 'paneId'>): ReportRoute {
  // A freed agent has no parent to take a report, from its tool or its shell (issue #262). A record
  // that holds the child again answers for it, because its freed book is the history of that freeing (issue #600).
  const freed = freeNow(input.childId);
  if (freed) throw new Error(freedRefusal('A report', freed));
  const named = input.parentId ? readParent(input.parentId) : undefined;
  if (input.parentId && !named?.releasedAt) {
    const parent = named;
    const child = parent?.children.find((entry) => entry.id === input.childId);
    if (parent && child) return { kind: 'local', parent, child };
    // The report names the session that gave the child away: it follows the give to the registry that took it (issue #600).
    const handed = parent && input.childId ? giftedHolder(parent, input.childId) : undefined;
    if (handed) return { kind: 'local', ...handed };
    if (parent) throw new Error(`The parent registry ${registryPath(input.parentId)} holds no child ${input.childId ?? '(none named)'} and no record of giving one away, so the report was refused.`);
  } else if (!input.parentId) {
    // A child id this machine has a relay record for is authoritative: a pane
    // id alone could match some other local child, so it is tried only after.
    const byId = input.childId ? localParentOf(input.childId) : undefined;
    if (byId) return { kind: 'local', ...byId };
    if (!input.childId || !readRelayRecord(input.childId)) {
      const found = childOfCaller({ childId: input.childId, paneId: input.paneId });
      if (found) return { kind: 'local', ...found };
    }
  }
  // A tombstone takes nothing: the report goes to the machine that serves the session now, or waits for it (issue #819).
  const record = input.childId ? readRelayRecord(input.childId) : undefined;
  if (record) {
    if (input.parentId && record.parentId !== input.parentId) {
      throw new Error(`The relay record ${relayChildPath(record.childId)} sends child ${record.childId} to parent ${record.parentId}, not ${input.parentId}, so the report was refused.`);
    }
    return { kind: 'relay', record };
  }
  if (input.parentId) {
    if (named?.releasedAt) throw new ParentMovedAway(input.parentId, named.releasedTo);
    throw new Error(`No parent registry ${registryPath(input.parentId)} on this machine, and no relay record ${relayChildPath(input.childId ?? '<child id>')}, so the report was refused.`);
  }
  const asked = input.childId ? `child ${input.childId}` : input.paneId ? `pane ${input.paneId}` : 'no child';
  throw new Error(`No parent on this machine holds ${asked}, and no relay record names it, so the report was refused.`);
}

/** The parent on this machine whose registry lists a child id, if any. */
/** The parent whose registry on this machine lists a child id, if any. A give moves the record, so the id finds the session that holds it now. */
export function localParentOf(childId: string): { parent: ParentRecord; child: ChildRecord } | undefined {
  for (const parent of listParents()) {
    const child = parent.children.find((entry) => entry.id === childId);
    if (child) return { parent, child };
  }
  return undefined;
}

/**
 * The daemon log's line for a spool line that does not parse: the file, the
 * bytes the line takes and what it still names, so a person can find the
 * report it held, which never reached the parent (issue #485).
 */
export function unreadableSpoolLine(file: string, line: UnreadableLine): string {
  const child = line.childId ? `child ${line.childId}${line.childName ? ` (${line.childName})` : ''}` : line.childName ? `child ${line.childName}` : undefined;
  const named = [child, line.status ? `status ${line.status}` : undefined, line.receipt ? `receipt ${line.receipt}` : undefined].filter(Boolean).join(', ');
  return `ignored an unreadable spool line at bytes ${line.offset} to ${line.offset + line.length} of ${file}, ${named ? `which names ${named}` : 'which names no child'}. The report it held did not reach the parent.`;
}

/** Whether the parent's spool already holds a report with this receipt. */
export function spoolHasReceipt(parentId: string, receipt: string): boolean {
  return store().hasReport(parentId, receipt);
}

/**
 * Write a report into a parent this daemon holds, once per receipt. The daemon
 * is the only writer, so the check and the append cannot interleave.
 */
export function acceptLocalReport(parent: ParentRecord, child: ChildRecord, input: ReportInput): { report?: SpoolReport; duplicate: boolean } {
  if (input.receipt && spoolHasReceipt(parent.id, input.receipt)) return { duplicate: true };
  const report = writeReport({
    parentId: parent.id,
    parentPaneId: parent.paneId,
    childId: child.id,
    childName: child.name,
    paneId: child.paneId || input.paneId,
    status: input.status,
    text: input.text,
    ...(input.via ? { via: input.via } : {}),
    ...(input.via === 'shell' && input.toolOffered !== undefined ? { toolOffered: input.toolOffered } : {}),
    ...(input.receipt ? { receipt: input.receipt } : {}),
    ...(input.verdict ? { verdict: input.verdict } : {}),
  });
  return { report, duplicate: false };
}

export const REPORT_STATUSES: readonly ReportStatus[] = ['done', 'needs-input', 'progress'];

/**
 * The clause that names the path a report took. A shell report says whether a
 * connected session of the child had the tool, because a parent that reads a
 * report as proof of the tool needs to know the shell sent it instead.
 */
export function reportViaLine(via: ReportVia | undefined, toolOffered?: boolean): string {
  if (via === 'shell' && toolOffered === true) return 'sent from the shell, although its session offers parent_report';
  if (via === 'shell' && toolOffered === false) return 'sent from the shell, because no session of this child that offers parent_report is connected';
  if (via === 'shell') return 'sent from the shell';
  if (via === 'tool') return 'sent through the parent_report tool';
  return 'sent before Bellwether recorded the path';
}

export function isReportStatus(value: unknown): value is ReportStatus {
  return typeof value === 'string' && (REPORT_STATUSES as readonly string[]).includes(value);
}

/**
 * The call a pi child's own extension makes when pi opens or closes a dialog,
 * on pi's ui_prompt_start and ui_prompt_end events, and a Claude Code child's
 * Notification hook makes when a dialog opens, with `source: claude-code`. It
 * is not a tool any model sees: the child sends it, routed by the caller's
 * identity like parent_report, and the parent's watcher reads the prompt from
 * the record.
 */
export { PROMPT_NOTICE };

/** Record or clear the dialog the calling child waits on. */
export function notePromptForCaller(caller: CallerIdentity, notice: { open: boolean; title?: string; kind?: string; source?: string }): string {
  const found = childOfCaller(caller);
  if (!found) throw new Error(`${PROMPT_NOTICE} came from ${caller.paneId ? `pane ${caller.paneId}` : 'no pane'}, where no Bellwether child on this machine runs.`);
  const { parent, child } = found;
  const source = notice.source ?? 'pi';
  updateChild(parent.id, child.id, (entry) => {
    if (!notice.open) {
      if (entry.prompt?.source === source) delete entry.prompt;
      return;
    }
    const kind = notice.kind?.trim() || undefined;
    const harness = harnessNamed(source)?.label ?? source;
    const line = clipLine(notice.title?.trim() || `a ${harness} ${kind ?? 'dialog'} prompt with no title`);
    entry.prompt = { line, source, ...(kind ? { kind } : {}), since: entry.prompt?.source === source ? entry.prompt.since : new Date().toISOString() };
  });
  return notice.open ? `Recorded that ${child.name} waits on a dialog.` : `Recorded that ${child.name} no longer waits on a dialog.`;
}

function clipLine(line: string): string {
  const flat = line.replace(/\s+/g, ' ');
  return flat.length > MODAL_LINE_LIMIT ? `${cutText(flat, MODAL_LINE_LIMIT - 1)}…` : flat;
}
