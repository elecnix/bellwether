// Which session holds a child id (issues #849, #877 and #893).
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
// daemon can read the process table and knows which connections hold the
// child now. So the daemon judges each hello that claims a child id, and a
// hello it refuses keeps its connection with neither the child id nor the
// pane: the session runs as one of its own, with no parent.
//
// It refuses only on proof that the hello comes from a nested run: the
// hello's harness process has another harness process among its ancestors,
// either a process whose harness files name its session, as Claude Code's
// `sessions/<pid>.json` does, or the harness of another connection. A session
// that differs from the one on the child record, or from the one herdr
// reports in the pane, proves nothing: a `/clear` changes the session inside
// the same process, and both the record and herdr can go on naming the old
// one (issue #893). Such a hello keeps the claim, and the daemon logs the
// difference.
//
// Three more rules follow from one child id having one holder:
// - `chooseHolder` picks the record that speaks for a child id when several
//   claim it, as the records a nested process wrote before 0.1.44 do: a
//   connected one, the recorded session first, because after a `/clear` the
//   child record names a session that left.
// - `heldReason` says why a message spooled for a session waits instead of
//   reaching it, so a `peer_send` never answers "Sent" for a session that
//   is gone.
// - `reclaimStranded` moves the peer messages a stale claimant's spool kept
//   unread into the holder's spool, and takes the child id off the stale
//   record, so the prune can remove it. Only the session the child record
//   names takes them at its hello, so a claim the daemon could not disprove
//   never does.
import path from 'node:path';
import { sessionIfWhole } from './holder.ts';
import { describePaneEnd } from './pane-fate.ts';
import { readPosition } from './spool-position.ts';
import { listParents, mutateParent } from './registry.ts';
import { spoolPath } from './paths.ts';
import { store } from './store/index.ts';
import type { ParentRecord } from './types.ts';

/** A harness process found among another process's ancestors, with the session it runs when its files say. */
export interface HarnessAncestor {
  pid: number;
  session?: string;
}

/** What the daemon knows when a hello claims a child id. */
export interface ClaimFacts {
  childId: string;
  /** The harness session the hello names. */
  session: string;
  /** The pane the hello names, from its environment. */
  paneId?: string;
  /** The adapter process that sent the hello. */
  instance?: string;
  /** The adapter process whose claim on this child id the daemon last accepted. */
  lastInstance?: string;
  /** The process of the harness the hello's adapter serves, when the daemon knows it. */
  harnessPid?: number;
  /** The nearest harness process among that process's ancestors, when one is. */
  nestedUnder?: HarnessAncestor;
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

/**
 * The nearest ancestor of a process that is a harness process itself, from
 * the process table as a map of each pid to its parent's. The walk stops at
 * the init process and at a pid the table doesn't list.
 */
export function nearestHarnessAncestor(pid: number, parents: ReadonlyMap<number, number>, harnessAt: (pid: number) => HarnessAncestor | undefined): HarnessAncestor | undefined {
  const seen = new Set<number>([pid]);
  for (let at = parents.get(pid); at !== undefined && at > 1 && !seen.has(at); at = parents.get(at)) {
    seen.add(at);
    const found = harnessAt(at);
    if (found) return found;
  }
  return undefined;
}

/**
 * The verdict on a hello that claims a child id. It holds unless the hello's
 * harness runs under another harness process, as the header gives.
 */
export function judgeClaim(facts: ClaimFacts): ClaimVerdict {
  // A `/resume` in the pane says hello again from the adapter process the daemon accepted (issue #184).
  if (facts.instance && facts.instance === facts.lastInstance) return { holds: true };
  const under = facts.nestedUnder;
  if (!under || facts.harnessPid === undefined) return { holds: true };
  // A harness that runs the hello's own session is the same session's process, not a parent of it.
  if (under.session && sameHarnessSession(under.session, facts.session)) return { holds: true };
  const holder = under.session ?? `the one in process ${under.pid}`;
  return refused(facts, holder, `its harness, process ${facts.harnessPid}, runs under the harness process ${under.pid}${under.session ? `, which runs session ${under.session}` : ''}`);
}

/**
 * The log line for a claim the daemon accepted from a session that differs
 * from the one the child record names, or from the one herdr reports in the
 * pane, or undefined when they agree. The difference proves no nesting, as
 * after a `/clear`, so the line is all it gets (issue #893).
 */
export function mismatchNote(facts: { childId: string; session: string; paneId?: string; recorded?: string; inPane?: string | null }): string | undefined {
  const fromRecord = facts.recorded && !sameHarnessSession(facts.session, facts.recorded);
  const fromHerdr = facts.inPane && !sameHarnessSession(facts.session, facts.inPane);
  if (!fromRecord && !fromHerdr) return undefined;
  const parts = [fromRecord ? `the child record names session ${facts.recorded}` : '', fromHerdr ? `herdr reports session ${facts.inPane} in pane ${facts.paneId ?? '(none)'}` : ''].filter(Boolean);
  return `session ${facts.session} said hello as child ${facts.childId}, and ${parts.join(', and ')}. Nothing in the process table puts it under another harness, so the claim holds, as after a /clear in the pane`;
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
 * The record that speaks for a child id among those that claim it: a
 * connected one, the record of the session the child's record names first,
 * then the record of that session even while it is away, then the newest.
 * A connected claimant comes first because the record can name a session
 * that left, as after a `/clear` in the pane (issue #893). One candidate is
 * the answer as it stands.
 */
export function chooseHolder(candidates: readonly ParentRecord[], recorded?: string): ParentRecord | undefined {
  if (candidates.length <= 1) return candidates[0];
  const named = (records: readonly ParentRecord[]): ParentRecord[] => (recorded ? records.filter((record) => sameHarnessSession(sessionIfWhole(record)?.session, recorded)) : []);
  const connected = candidates.filter((record) => !heldReason(record));
  const pick = named(connected)[0] ? named(connected) : connected.length ? connected : named(candidates).length ? named(candidates) : candidates;
  return newest(pick);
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
