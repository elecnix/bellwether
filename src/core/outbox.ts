// The outbox: one pending entry per child, where a newer state replaces an
// older one. An entry counts as read once a delivery happened: the adapter saw
// its own notice, carrying the receipt, reach the parent's model. The store
// keeps the read flag beside each entry, so a restarted daemon replays only the
// entries no delivery reached, because a parent session that resumes still
// owes its children an answer.
//
// The class below is the daemon's handle on one parent's outbox, and every
// method is one store call. It keeps only the entries settled since the last
// take, which a client is told to drop; those are already read on disk.
import { store } from './store/index.ts';
import { newChildId, newReceipt } from './store/ids.ts';
import { pendingOf } from './store/rules.ts';
import type { ChildRecord, OutboxEntry } from './types.ts';

export { newChildId, newReceipt };
export { isSuperseded } from './store/rules.ts';
import { lastTurnOf } from './store/rules.ts';

export class Outbox {
  /** Entries settled without a receipt since the last takeSettled. */
  private settled: OutboxEntry[] = [];
  private readonly id: string;

  private constructor(id: string) {
    this.id = id;
  }

  static load(id: string): Outbox {
    return new Outbox(id);
  }

  /** Write the outbox back as the store holds it, which creates the file when nothing wrote one yet. */
  save(id = this.id): void {
    store().saveOutbox(id);
  }

  /**
   * Offer an event for a child. A newer event replaces an older unread one, so
   * a child that goes quiet then blocked produces one message, not two. The
   * older entry keeps its receipt and is settled as superseded, so a client
   * that already holds it learns to drop it rather than send it again. An
   * unread report stays: it carries text no later event repeats.
   */
  offer(entry: Omit<OutboxEntry, 'receipt' | 'read'>): OutboxEntry {
    const offered = store().offerOutbox(this.id, entry);
    this.settled.push(...offered.superseded);
    return offered.entry;
  }

  /**
   * Settle every unread entry a newer child state has made stale. Called at
   * delivery, so a queued entry is checked against the child as it is now.
   */
  settleSuperseded(children: readonly ChildRecord[]): OutboxEntry[] {
    const settled = store().settleOutbox(this.id, children);
    this.settled.push(...settled);
    return settled;
  }

  /** The entries settled without a receipt since the last call, once each. */
  takeSettled(): OutboxEntry[] {
    return this.settled.splice(0);
  }

  add(entry: OutboxEntry): void {
    store().addOutbox(this.id, entry);
  }

  /**
   * Mark an entry read, for a delivery that reached the parent's model, and
   * record when. A repeated receipt is not an error; it returns false.
   */
  markRead(receipt: string, at = new Date().toISOString()): boolean {
    return store().markOutboxRead(this.id, receipt, at);
  }

  /** The newest turn this outbox took for a child in a pane (issue #772). */
  lastTurn(childId: string, paneId: string): number | undefined {
    return lastTurnOf(store().outbox(this.id), childId, paneId);
  }

  /** Drop every entry for a child, for one whose spawn failed. */
  drop(childId: string): boolean {
    return store().dropOutbox(this.id, childId);
  }

  /** Unread entries, oldest event first, whatever order they reached the file in. */
  pending(): OutboxEntry[] {
    return pendingOf(store().outbox(this.id));
  }

  unreadFor(childId: string): OutboxEntry[] {
    return store()
      .outbox(this.id)
      .filter((entry) => !entry.read && entry.childId === childId);
  }

  all(): OutboxEntry[] {
    return store().outbox(this.id);
  }

  /** Drop read entries older than a day, so the file does not grow forever. */
  prune(now = Date.now()): void {
    store().pruneOutbox(this.id, now);
  }
}
