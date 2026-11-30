// The change listeners every backend calls where it commits a change. The
// daemon's topology stream is the one reader today, and it hears a change
// whichever home the writing store serves.
const listeners = new Set<() => void>();

export function storeChanged(): void {
  for (const listener of listeners) listener();
}

export function onStoreChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
