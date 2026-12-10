// A parent session's own pane, followed by the session id herdr reports
// (issue #479). herdr can move a session to another pane, and a record used to
// keep the pane its hello named, which is the pane herdr put in the adapter's
// environment when its harness started. A reader that starts from the record
// then looked for a pane that holds nothing, and the session's children drew
// with no parent above them.
//
// A caller reads the agents of the herdr socket the record's session said hello
// from, and hands them here. Nothing follows a session whose record names no
// socket: an answer from another herdr server would name panes of its own.
import type { HerdrPane } from './herdr-client.ts';
import { sameSession } from './pane-fate.ts';
import { mutateParent, readParent } from './registry.ts';
import { sessionOf } from './holder.ts';
import type { ParentRecord } from './types.ts';

/** What the record should do about the pane herdr lists for its session. */
export type PaneVerdict =
  | { kind: 'keep'; why: string }
  | { kind: 'follow'; pane: HerdrPane; from?: string }
  | { kind: 'end'; pane: string; workspaceId?: string };

export interface PaneVerdictInput {
  /**
   * Whether a connection is open for the session now. A connected session runs
   * somewhere: herdr may not have reported the pane yet, and a record with no
   * pane in herdr's answer has not ended while its session still talks.
   */
  connected: boolean;
}

/** The agent entry herdr lists for a session, preferring the pane the record names. */
function holderOf(agents: readonly HerdrPane[], record: ParentRecord): HerdrPane | undefined {
  const session = sessionOf(record)?.session;
  // A workflow's record has no session, so no pane holds it.
  if (!session) return undefined;
  const matches = agents.filter((pane) => sameSession(pane.agentSessionId, session));
  return matches.find((pane) => pane.paneId === record.paneId) ?? matches[0];
}

/**
 * What to do with a record, given the agents one herdr lists. The daemon acts on
 * a `follow` and an `end`, and leaves anything else as it is. A failed restart, a
 * crossing under way and a tombstone are each another act's to write, and a
 * connected session is never read as ended.
 */
export function paneVerdict(record: ParentRecord, agents: readonly HerdrPane[], input: PaneVerdictInput): PaneVerdict {
  if (record.releasedAt) return { kind: 'keep', why: 'another machine serves this record' };
  if (record.restartFailed) return { kind: 'keep', why: 'a restart that failed says what became of the pane' };
  if (record.crossing) return { kind: 'keep', why: 'a crossing of this session is under way' };
  if (!sessionOf(record)) return { kind: 'keep', why: 'a workflow holds the record, and a workflow has no pane' };
  const holder = holderOf(agents, record);
  if (holder) {
    if (holder.paneId !== record.paneId) return { kind: 'follow', pane: holder, ...(record.paneId ? { from: record.paneId } : {}) };
    return { kind: 'keep', why: `the record names pane ${holder.paneId}` };
  }
  if (!record.paneId) return { kind: 'keep', why: 'the record names no pane' };
  if (input.connected) return { kind: 'keep', why: 'the session is connected, so herdr has not reported its pane yet' };
  if (record.paneEnd?.pane === record.paneId) return { kind: 'keep', why: 'the record already says that pane closed' };
  return { kind: 'end', pane: record.paneId, ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}) };
}

export interface FollowOptions extends PaneVerdictInput {
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * Write what herdr reports onto the record: the pane that holds the session, or
 * that no pane does and the session is not connected. Answers the record after
 * the write, or the record as it stood when nothing changed.
 */
export function followParentPane(parentId: string, agents: readonly HerdrPane[], options: FollowOptions): ParentRecord | undefined {
  const record = readParent(parentId);
  if (!record) return undefined;
  const verdict = paneVerdict(record, agents, options);
  if (verdict.kind === 'keep') return record;
  const at = new Date(options.now?.() ?? Date.now()).toISOString();
  if (verdict.kind === 'follow') {
    const to = verdict.pane.paneId;
    const from = verdict.from;
    options.log?.(`session ${parentId}: herdr reports it in pane ${to}${from ? `, not in pane ${from} that its record named` : ''}; the record follows it`);
    return mutateParent(parentId, (parentRecord) => {
      parentRecord.paneId = to;
      parentRecord.workspaceId = verdict.pane.workspaceId;
      parentRecord.paneFollowed = { ...(from ? { from } : {}), to, at };
      delete parentRecord.paneEnd;
    });
  }
  options.log?.(`session ${parentId}: herdr lists no pane for it and no connection is open, so its pane ${verdict.pane} closed`);
  return mutateParent(parentId, (parentRecord) => {
    parentRecord.paneEnd = { pane: verdict.pane, ...(verdict.workspaceId ? { workspaceId: verdict.workspaceId } : {}), how: 'missing', at };
  });
}

/**
 * Whether a hello reports the pane the record has already followed its session
 * away from. The adapter fills its pane from the environment herdr set when the
 * harness started, so a moved session's hello names the old pane, and writing it
 * back would undo the follow until the next pass.
 */
export function helloKeepsFollowed(record: ParentRecord, hello: { paneId?: string }): boolean {
  const followed = record.paneFollowed;
  if (!followed || hello.paneId === undefined) return false;
  return hello.paneId === followed.from && record.paneId === followed.to;
}
