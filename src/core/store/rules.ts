// The decisions every backend makes the same way, kept out of the backends so
// a second one never re-derives them. A backend stores and reads what these
// return; it chooses no rule of its own, because a rule that lived in one
// backend would be inherited by the next as a workaround.
import type { ArchivedChild } from '../archived-types.ts';
import { byEventTime } from '../notice.ts';
import type { ChildRecord, OutboxEntry } from '../types.ts';
import type { KnowledgeEntry } from '../knowledge.ts';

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
  // An inactive notice says the child was quiet. Activity after it was written
  // makes it false, so the notice is dropped rather than delivered late.
  if (entry.event === 'inactive') {
    const at = Date.parse(entry.at);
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
  // A peer's message carries text, as a report does, and it is no state a newer one replaces.
  for (const existing of next.event === 'peer-message' ? [] : entries) {
    if (existing.childId !== next.childId || existing.read || existing.event === 'report' || existing.event === 'peer-message') continue;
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
  return entries.filter((entry) => !entry.read || now - Date.parse(entry.at) < maxAgeMs);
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

/** Whether every term a caller asked for appears in what the entry says about the agent. */
export function matchesKnowledge(entry: KnowledgeEntry, terms: readonly string[]): boolean {
  const haystack = [
    entry.description?.text ?? '',
    entry.description?.workedOn ?? '',
    entry.description?.canAnswer ?? '',
    ...entry.names,
    ...entry.childIds,
    entry.card.kind,
    entry.card.repo ?? '',
    entry.card.branch ?? '',
    entry.card.cwd,
    ...entry.lineage.map((relation) => relation.name ?? ''),
  ]
    .join('\n')
    .toLowerCase();
  return terms.every((term) => haystack.includes(term.toLowerCase()));
}
