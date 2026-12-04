// The inactivity notification: a child that has done nothing observable for a
// set time gets a message to its parent, and another each time the quiet lasts
// twice as long as the gap before. "Nothing observable" covers every status,
// blocked included, so a child waiting on an unanswered dialog is reported
// too. The threshold is per child. Its default, its bounds and the batching
// rule live here, so the spawn tool, the registry, the classifier and the
// watcher all agree.
import type { ChildRecord, OutboxEntry } from './types.ts';

/** The threshold when a spawn does not set one. */
export const DEFAULT_INACTIVE_MS = 5 * 60_000;

/** The longest threshold a spawn may ask for. Anything above it is clamped. */
export const MAX_INACTIVE_MS = 24 * 60 * 60_000;

/**
 * The shortest threshold. A spawn cannot turn the notification off, and a
 * zero or negative value would fire on every tick, so the floor is one minute.
 */
export const MIN_INACTIVE_MS = 60_000;

/**
 * Turn a spawn's minutes into the stored threshold in milliseconds. Leaving
 * the value out gives the default. A value that is not a finite number, such
 * as NaN, also gives the default; a value beyond the range is clamped to it.
 * There is no input that yields no threshold.
 */
export function resolveInactiveMs(minutes: number | undefined): number {
  if (minutes === undefined || Number.isNaN(minutes)) return DEFAULT_INACTIVE_MS;
  const ms = minutes * 60_000;
  return Math.min(MAX_INACTIVE_MS, Math.max(MIN_INACTIVE_MS, Math.round(ms)));
}

/**
 * The threshold a child's record asks for, bounded again on read. A record
 * written by hand, or by an older version, cannot push it past the range.
 */
export function inactiveMsOf(child: Pick<ChildRecord, 'inactiveMs'>): number {
  const stored = child.inactiveMs;
  if (stored === undefined || !Number.isFinite(stored)) return DEFAULT_INACTIVE_MS;
  return Math.min(MAX_INACTIVE_MS, Math.max(MIN_INACTIVE_MS, stored));
}

/**
 * From this much quiet on, a notice waits rather than waking the parent by
 * itself. Past this point a child may be done, and a parent that hears from
 * every quiet child on its own clock is woken with nothing to act on.
 */
export const INACTIVE_BATCH_AFTER_MS = 15 * 60_000;

/**
 * The longest a batched notice waits for another event. A notice that finds
 * no other event to ride with goes out on its own after this long, so the
 * backoff still reaches a parent whose fleet stays quiet.
 */
export const INACTIVE_BATCH_WAIT_MS = 15 * 60_000;

/**
 * How long a quiet spell lasts when the Nth notice of it comes due. The first
 * comes at the child's threshold, and each gap after it is twice the one
 * before, so a spell's notices come at T, 3T, 7T and 15T. A gap stops growing
 * at the longest threshold, a day, so a child quiet for a week still reaches
 * its parent each day. A count beyond what the numbers hold is clamped to a
 * day as well, because past that point the spell is long and its notices are
 * the same.
 */
export function inactiveDueAfter(thresholdMs: number, notices: number): number {
  if (notices <= 0) return thresholdMs;
  return Math.min(thresholdMs * 2 ** Math.min(notices, 40), (notices + 1) * MAX_INACTIVE_MS);
}

/**
 * Whether a notice comes due once the child has been quiet this long is one
 * that waits for another event, or for its own wait, instead of waking the
 * parent alone. The parent set the threshold to hear about a quiet child; a
 * spell already this long is news the parent can read beside other news.
 */
export function batchedNotice(quietMs: number): boolean {
  return quietMs >= INACTIVE_BATCH_AFTER_MS;
}

/**
 * The unread entries a push carries now. An entry is handed over once: a
 * receipt the adapter already received is not news, so it neither starts a
 * burst nor releases a notice that waits. A batched entry waits until an
 * entry the adapter has not had yet rides with it, or until its own time.
 */
export function releasable(pending: readonly OutboxEntry[], now: number, handed: ReadonlySet<string>): OutboxEntry[] {
  // An entry the parent already received stays released: it is the same
  // notice, which the adapter drops by its receipt rather than sending twice.
  const stay = (entry: OutboxEntry): boolean => entry.batchedUntil === undefined || handed.has(entry.receipt);
  if (pending.some((entry) => entry.batchedUntil === undefined && !handed.has(entry.receipt))) return [...pending];
  if (pending.some((entry) => entry.batchedUntil !== undefined && !handed.has(entry.receipt) && Date.parse(entry.batchedUntil) <= now)) return [...pending];
  return pending.filter(stay);
}
