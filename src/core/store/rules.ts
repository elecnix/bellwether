// The decisions every backend makes the same way, kept out of the backends so
// a second one never re-derives them. A backend stores and reads what these
// return; it chooses no rule of its own, because a rule that lived in one
// backend would be inherited by the next as a workaround.
import type { ArchivedChild } from '../archived-types.ts';
import { byEventTime } from '../notice.ts';
import { sessionIdentity } from '../session-identity.ts';
import type { ChildRecord, OutboxEntry } from '../types.ts';
import type { KnowledgeEntry } from '../knowledge.ts';
import type { WatchCursor, WatchEvent } from '../watch-types.ts';

/**
 * How long a parent's archive keeps an exited child for a resume by name. It
 * is the week a parent record with children kept, now applied to each child
 * rather than to the record holding all of them.
 */
export const ARCHIVED_CHILD_HORIZON_MS = 7 * 24 * 60 * 60_000;

/**
 * Whether an archive entry has outlived the week a resume by name relies on.
 * The week counts from the moment the entry was archived, or from the exit for
 * an entry a release before this field wrote.
 */
export function archivedExpired(entry: Pick<ArchivedChild, 'exitedAt' | 'archivedAt'>, now: number): boolean {
  const since = Date.parse(entry.archivedAt ?? entry.exitedAt);
  return Number.isFinite(since) && now - since >= ARCHIVED_CHILD_HORIZON_MS;
}

/** What the index says about one archived child, in a few hundred bytes. */
export function entryFor(child: ChildRecord, unreadBrief: boolean, archivedAt = new Date().toISOString()): ArchivedChild {
  return {
    id: child.id,
    name: child.name,
    ...(child.agentName ? { agentName: child.agentName } : {}),
    ...(child.paneId ? { paneId: child.paneId } : {}),
    kind: child.kind,
    cwd: child.cwd ?? '',
    ...(child.session ? { session: child.session } : {}),
    exitedAt: child.exitedAt ?? archivedAt,
    archivedAt,
    ...(unreadBrief ? { unreadBrief: true } : {}),
    ...(child.ownsWorktree ? { ownsWorktree: true } : {}),
  };
}

/** The order an index keeps its entries in, oldest exit first, so two readers list one archive the same way. */
export function indexOrder(entries: readonly ArchivedChild[]): ArchivedChild[] {
  return [...entries].sort((a, b) => a.exitedAt.localeCompare(b.exitedAt) || a.id.localeCompare(b.id));
}

/** Whether an index entry is the child a resume target names: by id, name, pane, or the session id or transcript path. */
export function matchArchived(entry: ArchivedChild, target: string): boolean {
  if (entry.id === target || entry.name === target || entry.paneId === target) return true;
  const session = entry.session?.value;
  if (session === undefined) return false;
  return session === target || session.replace(/^.*\//, '').replace(/\.jsonl$/, '') === target || session.endsWith(`_${target}.jsonl`);
}

/**
 * Whether a newer state has made an unread entry stale. A blocked entry is
 * stale once the child has left the blocked state, which is how a dialog that
 * someone already answered stopped being reported minutes later. A stuck entry
 * is stale once the child moves. An inactive entry is stale once the child
 * shows activity after it was written. When herdr reported a state_change_seq for
 * both, the child's must also be the newer one. A report, an idle event and an
 * exit carry what the child said or did, so they are never dropped.
 */
export function isSuperseded(entry: OutboxEntry, child: ChildRecord | undefined): boolean {
  if (!child || entry.read) return false;
  const newer = entry.stateChangeSeq === undefined || child.stateChangeSeq === undefined || child.stateChangeSeq > entry.stateChangeSeq;
  // A child herdr calls idle can still be waiting on the dialog this entry
  // names, so an open prompt keeps the entry as much as herdr's blocked does.
  if (entry.event === 'blocked') return Boolean(child.exitedAt) || (child.lastStatus !== 'blocked' && !child.prompt && newer);
  if (entry.event === 'stuck') {
    if (child.exitedAt) return true;
    const moved = Date.parse(child.lastBusyAt) > Date.parse(entry.at);
    return moved || (child.lastStatus !== 'working' && child.lastStatus !== 'unknown' && newer);
  }
  // An inactive notice says the child was quiet. Activity after that quiet
  // spell began makes it false, so the notice is dropped rather than delivered
  // late. The spell's start, not the notice's time, is what counts: a spell
  // sends several notices, and a later one is about the same quiet (issue #636).
  if (entry.event === 'inactive') {
    const at = Date.parse(entry.inactiveSince ?? entry.at);
    return Date.parse(child.lastBusyAt) > at || Date.parse(child.statusChangedAt) > at;
  }
  return false;
}

/**
 * Offer an event for a child. A newer event replaces an older unread one, so
 * a child that goes quiet then blocked produces one message, not two. The
 * older entry keeps its receipt and is settled as superseded, so a client
 * that already holds it learns to drop it rather than send it again. An
 * unread report stays: it carries text no later event repeats.
 *
 * `settle` is called for each entry this offer supersedes, on the record the
 * backend is about to write, so the read flag and the new entry commit once.
 */
export function offerInto(entries: OutboxEntry[], next: OutboxEntry, settle: (entry: OutboxEntry, by: string) => void): OutboxEntry {
  // One idle event per turn's end (issue #772). This refusal, and nothing on
  // the child record, is what tells a parent of a turn once: a daemon that
  // stopped between its offer and the status write offers the same turn again.
  const told = turnTaken(entries, next);
  if (told) return told;
  // A peer's message carries text, as a report does, and it is no state a newer one replaces.
  // A peer's message and a give's notice carry text no later state repeats, so no newer entry replaces them.
  // A resume's notice says who brought the child back, which no later state repeats either, and so does a job's notice to its owner (issue #629).
  // A child that cannot report says what it lost, which no later state repeats (issue #552).
  const keeps = next.event === 'peer-message' || next.event === 'given' || next.event === 'resumed' || next.event === 'schedule' || next.event === 'mute' || next.event === 'workflow' || next.event === 'unreachable' || next.event === 'reachable';
  for (const existing of keeps ? [] : entries) {
    if (existing.childId !== next.childId || existing.read || existing.event === 'report' || existing.event === 'peer-message' || existing.event === 'schedule' || existing.event === 'mute' || existing.event === 'workflow') continue;
    settle(existing, next.receipt);
  }
  entries.push(next);
  return next;
}

/** Settle every unread entry a newer child state has made stale, and answer them in the order the outbox holds them. */
export function settleStale(entries: OutboxEntry[], children: readonly ChildRecord[], settle: (entry: OutboxEntry, by: string) => void): OutboxEntry[] {
  const settled: OutboxEntry[] = [];
  for (const entry of entries) {
    const child = children.find((candidate) => candidate.id === entry.childId);
    if (!isSuperseded(entry, child)) continue;
    settle(entry, `state:${child?.exitedAt ? 'exited' : child?.lastStatus ?? 'unknown'}`);
    settled.push(entry);
  }
  return settled;
}

/** Mark one entry read, for a delivery that reached the parent's model, and record when. */
export function markInto(entries: OutboxEntry[], receipt: string, at: string): boolean {
  const entry = entries.find((candidate) => candidate.receipt === receipt);
  if (!entry || entry.read) return false;
  entry.read = true;
  entry.deliveredAt = at;
  return true;
}

/** Drop read entries older than a day, so the file does not grow forever. */
export function pruneEntries(entries: OutboxEntry[], now: number, maxAgeMs: number): OutboxEntry[] {
  // The newest entry that names a turn stays for each child, read or old, so
  // the refusal in offerInto still finds the turn it took (issue #772).
  const newestTurn = new Map<string, OutboxEntry>();
  for (const entry of entries) if (entry.turn) newestTurn.set(entry.childId, entry);
  const keep = new Set(newestTurn.values());
  return entries.filter((entry) => keep.has(entry) || !entry.read || now - Date.parse(entry.at) < maxAgeMs);
}

/** The newest turn the outbox took for a child in a pane, or nothing when it took none there. */
export function lastTurnOf(entries: readonly OutboxEntry[], childId: string, paneId: string): number | undefined {
  let last: number | undefined;
  for (const entry of entries) {
    if (entry.childId !== childId || entry.turn?.paneId !== paneId) continue;
    if (last === undefined || entry.turn.seq > last) last = entry.turn.seq;
  }
  return last;
}

/** The entry that already told the turn an idle offer names, if the outbox took it. */
export function turnTaken(entries: readonly OutboxEntry[], next: Pick<OutboxEntry, 'childId' | 'event' | 'turn'>): OutboxEntry | undefined {
  const turn = next.turn;
  if (next.event !== 'idle' || !turn) return undefined;
  return entries.find((entry) => entry.childId === next.childId && entry.turn?.paneId === turn.paneId && entry.turn.seq === turn.seq);
}

/** Move one child's entries to another child, settling an unread idle one whose turn the other's entries already tell. Answers whether any moved. */
export function readdressInto(entries: OutboxEntry[], childId: string, to: { id: string; name: string }): boolean {
  const moving = entries.filter((entry) => entry.childId === childId);
  for (const entry of moving) {
    const told = turnTaken(entries, { childId: to.id, event: entry.event, ...(entry.turn ? { turn: entry.turn } : {}) });
    if (told && told.read !== entry.read) {
      // The parent hears of a turn once: the copy it read settles the other.
      const [unread, by] = entry.read ? [told, entry] : [entry, told];
      unread.read = true;
      unread.supersededBy = by.receipt;
    } else if (told && !entry.read) {
      entry.read = true;
      entry.supersededBy = told.receipt;
    }
    entry.childId = to.id;
    entry.name = to.name;
  }
  return moving.length > 0;
}

/** The unread entries, oldest event first, whatever order they reached the file in. */
export function pendingOf(entries: readonly OutboxEntry[]): OutboxEntry[] {
  return byEventTime(entries.filter((entry) => !entry.read));
}

/**
 * Which group a knowledge entry sorts into (issue #501). A described entry a
 * reader can act on comes first. A described entry whose transcript is gone
 * follows, because its paragraph still says what the agent knew. An entry
 * nothing describes comes last, whatever its date: a reader with no other
 * information gains more from a paragraph that says when to skip an agent than
 * from a recent session that states nothing.
 */
export function knowledgeGroup(entry: KnowledgeEntry): 1 | 2 | 3 {
  if (!entry.description) return 3;
  return knowledgeResumable(entry) ? 1 : 2;
}

/**
 * Whether a resume could still open the session. Only a check that found the
 * transcript counts: an entry written before the first check says nothing
 * about the file, and a search never promises a resume it has not verified.
 */
export function knowledgeResumable(entry: KnowledgeEntry): boolean {
  return entry.transcript?.present === true;
}

/**
 * Why a search marks an entry no longer resumable, in words a reader acts on,
 * or undefined for one whose last check found the file.
 */
export function knowledgeUnresumable(entry: KnowledgeEntry): string | undefined {
  if (knowledgeResumable(entry)) return undefined;
  const check = entry.transcript;
  if (!check?.checkedAt) return 'no check has read its transcript';
  return `the check at ${check.checkedAt} found no transcript${check.path ? ` at ${check.path}` : ''}`;
}

/**
 * The order a search answers in: the group, then the last working turn, then
 * the description's own date, then the key. Milliseconds, so two entries
 * written the same day still sort. An agent spawned months ago that worked
 * yesterday sorts above one that worked in June, because the work is what the
 * reader is buying, and the description is the second thing they weigh.
 */
export function compareKnowledge(a: KnowledgeEntry, b: KnowledgeEntry): number {
  const group = knowledgeGroup(a) - knowledgeGroup(b);
  if (group !== 0) return group;
  const worked = (b.knownAsOf ?? '').localeCompare(a.knownAsOf ?? '');
  if (worked !== 0) return worked;
  const written = (b.description?.writtenAt ?? '').localeCompare(a.description?.writtenAt ?? '');
  if (written !== 0) return written;
  return a.key.localeCompare(b.key);
}

/**
 * Whether every term a caller asked for appears in what the entry says about
 * the agent. It reads the description's four parts, every name the agent went
 * by, its child ids, the harness and session, the machine and its id, the
 * repository, the branch, the folder, and each stage of its lineage, because
 * an entry with no description is still found by where and for whom it ran.
 */
export function matchesKnowledge(entry: KnowledgeEntry, terms: readonly string[]): boolean {
  const haystack = [
    entry.description?.text ?? '',
    entry.description?.workedOn ?? '',
    entry.description?.canAnswer ?? '',
    entry.description?.wouldReread ?? '',
    entry.description?.doNotResume ?? '',
    ...entry.names,
    ...entry.childIds,
    entry.handle ?? '',
    entry.card.kind,
    entry.card.session,
    entry.card.host,
    entry.card.machineId ?? '',
    entry.card.repo ?? '',
    entry.card.branch ?? '',
    entry.card.cwd,
    ...entry.lineage.flatMap((relation) => [relation.name ?? '', relation.address, relation.host ?? '', relation.by ?? '']),
  ]
    .join('\n')
    .toLowerCase();
  return terms.every((term) => haystack.includes(term.toLowerCase()));
}

/**
 * The entries a search answers with: every entry that matches every term, in
 * the order `compareKnowledge` fixes. An entry nothing describes is ranked
 * below one that does rather than hidden, because its card still says where
 * the session ran and who held it.
 */
export function searchKnowledge(entries: readonly KnowledgeEntry[], terms: readonly string[]): KnowledgeEntry[] {
  return entries.filter((entry) => matchesKnowledge(entry, terms)).sort(compareKnowledge);
}

/**
 * The one entry a target names: its key, its session, a name the agent went
 * by, or a child id it answered to. A name two agents went by answers with the
 * one a search leads with, so a command line and a search agree.
 */
export function findKnowledge(entries: readonly KnowledgeEntry[], target: string): KnowledgeEntry | undefined {
  const exact = entries.find((entry) => entry.key === target);
  if (exact) return exact;
  const session = sessionIdentity(target);
  const named = entries.filter((entry) => entry.card.session === target || entry.card.session === session);
  const matches = named.length ? named : entries.filter((entry) => entry.names.includes(target) || entry.childIds.includes(target) || entry.handle === target);
  return [...matches].sort(compareKnowledge)[0];
}

/** How long an inbox remembers an event id after the event itself is gone, so a replay never counts twice. */
export const WATCH_SEEN_MS = 7 * 24 * 60 * 60_000;
/** How many ids an inbox remembers at least, whatever their age. */
export const WATCH_SEEN_IDS = 5_000;
/** How long a read or superseded event stays in its inbox. */
export const WATCH_READ_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * One line of a watch's inbox journal. A backend may keep the inbox another
 * way, but each of these is one commit: an event with the cursor it carries,
 * a cursor alone, a mark, or the ids a prune remembered.
 */
export type WatchLine =
  | { t: 'event'; event: WatchEvent; cursor?: WatchCursor; hasCursor?: true }
  | { t: 'cursor'; cursor: WatchCursor }
  | { t: 'queued'; id: string; at: string }
  | { t: 'read'; id: string; at: string }
  | { t: 'seen'; ids: [string, string][] };

/** What a watch's inbox holds once its lines are applied in order. */
export interface WatchFold {
  cursor?: { cursor: WatchCursor };
  /** Events by id, in commit order. */
  events: Map<string, WatchEvent>;
  /** Ids a prune dropped, with their commit time, which still count as seen. */
  seen: Map<string, string>;
}

export function emptyWatchFold(): WatchFold {
  return { events: new Map(), seen: new Map() };
}

/** Whether an event is unread: neither read nor replaced by a newer one with its coalesce key. */
export function watchUnread(event: WatchEvent): boolean {
  return !event.readAt && !event.coalescedInto;
}

/**
 * Apply one line. An event whose id the fold already holds or remembers adds
 * nothing and moves no cursor, which is how a replay of an emitted event is
 * acknowledged without being counted twice. An event with a coalesce key
 * supersedes each unread event of the same key, and the ids it replaced are
 * answered.
 */
export function applyWatchLine(fold: WatchFold, line: WatchLine): { duplicate: boolean; superseded: string[] } {
  if (line.t === 'cursor') {
    fold.cursor = { cursor: line.cursor };
    return { duplicate: false, superseded: [] };
  }
  if (line.t === 'seen') {
    for (const [id, at] of line.ids) fold.seen.set(id, at);
    return { duplicate: false, superseded: [] };
  }
  if (line.t === 'queued' || line.t === 'read') {
    const event = fold.events.get(line.id);
    if (!event) return { duplicate: false, superseded: [] };
    if (line.t === 'queued' && !event.queuedAt) fold.events.set(line.id, { ...event, queuedAt: line.at });
    if (line.t === 'read' && !event.readAt) fold.events.set(line.id, { ...event, readAt: line.at, ...(event.queuedAt ? {} : { queuedAt: line.at }) });
    return { duplicate: false, superseded: [] };
  }
  const incoming = line.event;
  if (fold.events.has(incoming.id) || fold.seen.has(incoming.id)) return { duplicate: true, superseded: [] };
  const superseded: string[] = [];
  if (incoming.coalesce !== undefined) {
    for (const [id, event] of fold.events) {
      if (event.coalesce !== incoming.coalesce || !watchUnread(event)) continue;
      fold.events.set(id, { ...event, coalescedInto: incoming.id });
      superseded.push(id);
    }
  }
  fold.events.set(incoming.id, incoming);
  if (line.hasCursor) fold.cursor = { cursor: line.cursor };
  return { duplicate: false, superseded };
}

/** Whether a mark names an event the fold holds and would change. */
export function watchMarkChanges(fold: WatchFold, kind: 'queued' | 'read', id: string): boolean {
  const event = fold.events.get(id);
  if (!event) return false;
  return kind === 'queued' ? !event.queuedAt && !event.readAt : !event.readAt;
}

/**
 * The lines a prune writes in place of a journal: the cursor, the ids worth
 * remembering, and every event still worth keeping, each with its marks.
 * Unread events stay however old they are. An id is remembered for a week,
 * or among the newest 5,000, whichever keeps more.
 */
export function compactWatchFold(fold: WatchFold, now: number): WatchLine[] {
  const kept: WatchEvent[] = [];
  const dropped: [string, string][] = [...fold.seen];
  for (const event of fold.events.values()) {
    const settledAt = Date.parse(event.readAt ?? event.committedAt);
    if (watchUnread(event) || !Number.isFinite(settledAt) || now - settledAt < WATCH_READ_MAX_AGE_MS) kept.push(event);
    else dropped.push([event.id, event.committedAt]);
  }
  const newestFirst = dropped.sort((a, b) => b[1].localeCompare(a[1]));
  const remembered = newestFirst.filter(([, at], index) => index < WATCH_SEEN_IDS || now - Date.parse(at) < WATCH_SEEN_MS);
  return [
    ...(fold.cursor ? [{ t: 'cursor' as const, cursor: fold.cursor.cursor }] : []),
    ...(remembered.length ? [{ t: 'seen' as const, ids: remembered.reverse() }] : []),
    ...kept.map((event) => ({ t: 'event' as const, event })),
  ];
}
