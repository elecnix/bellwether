// The change listeners every backend calls where it commits a change. The
// daemon's topology stream is the one reader today, and it hears a change
// whichever home the writing store serves.
const listeners = new Set<() => void>();

/** Listeners for a record that became a tombstone, each told the parent id (issue #819). */
const released = new Set<(parentId: string) => void>();

export function storeChanged(): void {
  for (const listener of listeners) listener();
}

export function onStoreChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Tell the listeners that a registry became a tombstone, so a daemon stops
 * collecting for that session at once instead of at the end of a crossing
 * (issue #819).
 */
export function parentReleased(parentId: string): void {
  for (const listener of released) listener(parentId);
}

export function onParentReleased(listener: (parentId: string) => void): () => void {
  released.add(listener);
  return () => released.delete(listener);
}
