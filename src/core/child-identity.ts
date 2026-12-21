// Which session holds a child id (issues #849 and #877).
//
// A spawn hands a child its id in its environment, as BELLWETHER_CHILD, beside
// the pane it runs in, as HERDR_PANE_ID. Every process the child starts from
// its own shell inherits both: a headless `claude -p` probe, a `pi -p` run, a
// desktop app with its own Bellwether plugin. Each one loads an adapter, and
// the adapter says hello with the inherited child id and pane and with a
// harness session of its own. The daemon used to take that hello as the
// child's. The nested process then wrote a registry record that claimed the
// child id, took the child's unread messages at its hello, and could report
// and retire as the child. Once it exited, its record went on answering to
// the child id: a peer message to the child went to the dead record's spool,
// whose unread lines then kept the record from the prune.
//
// The adapter can't tell on its own, because it holds no state: only the
// daemon knows which session the child's record names and which connections
// hold the child now. So the daemon judges each hello that claims a child id,
// and a hello it refuses keeps its connection with neither the child id nor
// the pane: the session runs as one of its own, with no parent. The rule errs
// toward the claim. It refuses only when a second fact names another session
// as the child: herdr reports that session in the pane, or a connection that
// holds the child id is open now. A restart or a resume launches the session
// the record names, and a `/resume` inside the pane says hello again from the
// adapter process the daemon already accepted, so neither one is refused.
//
// Three more rules follow from one child id having one holder:
// - `chooseHolder` picks the record that speaks for a child id when several
//   claim it, as the records a nested process wrote before this release do.
// - `heldReason` says why a message spooled for a session waits instead of
//   reaching it, so a `peer_send` never answers "Sent" for a session that
//   is gone.
// - `reclaimStranded` moves the peer messages a stale claimant's spool kept
//   unread into the holder's spool, and takes the child id off the stale
//   record, so the prune can remove it.
import path from 'node:path';
import { sessionIfWhole } from './holder.ts';
import { describePaneEnd } from './pane-fate.ts';
import { readPosition } from './spool-position.ts';
import { listParents, mutateParent } from './registry.ts';
import { spoolPath } from './paths.ts';
import { store } from './store/index.ts';
import type { ParentRecord } from './types.ts';

/** What the daemon knows when a hello claims a child id. */
export interface ClaimFacts {
  childId: string;
  /** The harness session the hello names. */
  session: string;
  /** The pane the hello names, from its environment. */
  paneId?: string;
  /** The adapter process that sent the hello. */
  instance?: string;
  /** The harness session the child's record on this machine names. */
  recorded?: string;
  /** The adapter process whose claim on this child id the daemon last accepted. */
  lastInstance?: string;
  /** The other connections open now whose claim on this child id the daemon accepted. */
  holders: readonly { session: string; instance?: string }[];
  /**
   * The harness session herdr reports in the hello's pane: a session, null
   * when herdr reports none there, undefined when the daemon did not read it.
   */
  inPane?: string | null;
}

export type ClaimVerdict = { holds: true } | { holds: false; holder: string; reason: string };

/**
 * Whether two spellings name one harness session: equal, or one a path whose
 * file name is the other, as herdr reports a pi session by its file.
 */
export function sameHarnessSession(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const id = (value: string): string => path.basename(value, '.jsonl');
  return id(a) === id(b) || id(a).endsWith(`_${id(b)}`) || id(b).endsWith(`_${id(a)}`);
}

/** A session an adapter names before its harness reported one, such as `pid-4242`. */
function unknownSession(session: string): boolean {
  return session.startsWith('pid-');
}

/** Whether judging the claim needs herdr's report for the pane. */
export function needsPaneRead(facts: Omit<ClaimFacts, 'inPane'>): boolean {
  if (!facts.paneId || unknownSession(facts.session)) return false;
  if (facts.instance && facts.instance === facts.lastInstance) return false;
  if (facts.recorded && !sameHarnessSession(facts.session, facts.recorded)) return true;
  return facts.holders.some((holder) => !sameHarnessSession(holder.session, facts.session));
}

/**
 * The verdict on a hello that claims a child id. It holds unless a second
 * fact names another session as the child, as the header gives.
 */
export function judgeClaim(facts: ClaimFacts): ClaimVerdict {
  // A `/resume` in the pane says hello again from the adapter process the daemon accepted (issue #184).
  if (facts.instance && facts.instance === facts.lastInstance) return { holds: true };
  const other = facts.holders.find((holder) => !sameHarnessSession(holder.session, facts.session) && !(facts.instance && holder.instance === facts.instance));
  if (unknownSession(facts.session)) return other ? refused(facts, other.session, `a connection from session ${other.session} holds child ${facts.childId} now`) : { holds: true };
  if (facts.inPane && sameHarnessSession(facts.inPane, facts.session)) return { holds: true };
  if (other) return refused(facts, other.session, `a connection from session ${other.session} holds child ${facts.childId} now`);
  if (!facts.recorded || sameHarnessSession(facts.session, facts.recorded)) return { holds: true };
  if (facts.inPane && sameHarnessSession(facts.inPane, facts.recorded)) return refused(facts, facts.recorded, `herdr reports session ${facts.recorded} in pane ${facts.paneId ?? '(none)'}`);
  // The record names a session that neither herdr nor a connection shows: a launch into a new session, which keeps the claim.
  return { holds: true };
}

function refused(facts: ClaimFacts, holder: string, because: string): ClaimVerdict {
  return {
    holds: false,
    holder,
    reason: `session ${facts.session} said hello as Bellwether child ${facts.childId}${facts.paneId ? ` in pane ${facts.paneId}` : ''}, and that child is session ${holder}: ${because}. The id and the pane came from the environment of a process the child started from its own shell, such as a headless run, so this session runs as a session of its own, with no parent`,
  };
}

/** The sentence the refused session reads once, in its own session. */
export function refusalNotice(verdict: Extract<ClaimVerdict, { holds: false }>): string {
  return `Bellwether: ${verdict.reason}. You are not that child: parent_report, request_retirement and the child's messages belong to session ${verdict.holder}. Start a nested harness with BELLWETHER_CHILD, BELLWETHER_PARENT and HERDR_PANE_ID unset to keep this from happening.`;
}

/** Whether a record's session is gone or away, and why, or undefined while it is connected. */
export function heldReason(record: Pick<ParentRecord, 'disconnectedAt' | 'paneEnd'>): string | undefined {
  if (record.paneEnd) return `its ${describePaneEnd(record.paneEnd)}, and its session has not said hello since, so it reads the message only if that session is resumed`;
  if (record.disconnectedAt) return `its session left Bellwether at ${record.disconnectedAt} and has not said hello since, so it reads the message when it connects again`;
  return undefined;
}

/**
 * The record that speaks for a child id among those that claim it: the
 * record of the session the child's record names, then a connected one,
 * then the newest. One candidate is the answer as it stands.
 */
export function chooseHolder(candidates: readonly ParentRecord[], recorded?: string): ParentRecord | undefined {
  if (candidates.length <= 1) return candidates[0];
  const named = recorded ? candidates.filter((record) => sameHarnessSession(sessionIfWhole(record)?.session, recorded)) : [];
  if (named.length) return newest(named);
  const connected = candidates.filter((record) => !heldReason(record));
  return newest(connected.length ? connected : candidates);
}

function newest(records: readonly ParentRecord[]): ParentRecord | undefined {
  return [...records].sort((a, b) => Date.parse(b.updatedAt ?? '') - Date.parse(a.updatedAt ?? '') || 0)[0];
}

/** The session the child's record on this machine names, from a list of records. */
export function recordedSessionOf(childId: string, records: readonly ParentRecord[] = listParents()): string | undefined {
  for (const record of records) {
    const child = record.children.find((entry) => entry.id === childId);
    if (child?.session?.value) return child.session.value;
  }
  return undefined;
}

/** The registry record on this machine that speaks for a child id, of all that claim it. */
export function recordOfChild(childId: string, records: readonly ParentRecord[] = listParents()): ParentRecord | undefined {
  return chooseHolder(records.filter((record) => record.childId === childId), recordedSessionOf(childId, records));
}

/**
 * Move the peer messages a stale claimant's spool kept unread to the
 * holder's spool, and take the child id off each stale claimant. Each moved
 * message says where it waited. Returns how many messages moved, with the
 * records they came from.
 */
export function reclaimStranded(childId: string, holderId: string, now: () => Date = () => new Date()): { moved: number; from: string[] } {
  const stale = listParents().filter((record) => record.childId === childId && record.id !== holderId);
  let moved = 0;
  const from: string[] = [];
  for (const record of stale) {
    const position = readPosition(spoolPath(record.id), record);
    const read = store().reportsSince(record.id, position);
    for (const report of read?.reports ?? []) {
      if (!report.peer) continue;
      const { at, seq: _seq, parentId: _parentId, ...rest } = report;
      store().appendReport({ ...rest, parentId: holderId, text: `${report.text}\n\n(Bellwether held this message from ${at} in the spool of session ${sessionIfWhole(record)?.session ?? record.id}, a process started inside your pane that took your child id, and moved it to you at ${now().toISOString()}.)` });
      moved += 1;
    }
    mutateParent(record.id, (kept) => {
      delete kept.childId;
      if (read) {
        kept.spoolOffset = read.cursor.units;
        kept.spoolRead = { bytes: read.cursor.bytes, units: read.cursor.units };
      }
    });
    from.push(record.id);
  }
  return { moved, from };
}
