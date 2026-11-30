// Exited children, kept for a resume by name after they leave the parent
// record (issue #447). A record that held every child it ever spawned grew
// with each one: one record reached 1.4 MB and made every update of one of
// its children cost 20 ms (issue #448). So the prune moves an exited child
// out of the record instead, and the promise in docs/recovery.md still holds:
// a person can resume it by name for a week.
//
// An archive entry is the child's whole record, not a summary of it, because a
// resume needs more than a name: the briefs and their read proof, the route
// and model it launched with, its reads, its depth, and the worktree its
// record claims. A small index beside the entries answers a lookup without
// reading every file, and is rebuilt from the entries when it is missing or
// behind. The store keeps the entry and the index, and repairs the one a crash
// left short (see src/core/store/files).
import { store } from './store/index.ts';
import { ARCHIVED_CHILD_HORIZON_MS, archivedExpired } from './store/rules.ts';
import type { ArchiveOptions, ArchivedChild } from './archived-types.ts';
import type { ChildRecord } from './types.ts';

export type { ArchiveOptions, ArchivedChild };
export { ARCHIVED_CHILD_HORIZON_MS, archivedExpired };

/**
 * The children a parent has archived. The index answers when it names every
 * entry beside it, so a lookup reads one small file; the store rebuilds it
 * when an entry is missing, so it never hides a child.
 */
export function exitedIndex(parentId: string): ArchivedChild[] {
  return store().archived(parentId);
}

/**
 * A parent's archive entries that are still inside the horizon. Nothing on
 * disk answers for a parent that never archived a child, and the directory a
 * prune could not remove yet is not read as an archive of its own.
 */
export function archivedChildren(parentId: string, now = Date.now()): ArchivedChild[] {
  return store()
    .archived(parentId)
    .filter((entry) => !archivedExpired(entry, now));
}

/** The archived child a resume target names: by id, name, pane, or the session id or transcript path. */
export function findArchived(parentId: string, target: string): ArchivedChild | undefined {
  return store().findArchived(parentId, target);
}

/** The archived child whose harness gave itself this name, when exactly one did. */
export function archivedByAgentName(parentId: string, name: string): ArchivedChild[] {
  return store()
    .archived(parentId)
    .filter((entry) => entry.agentName === name);
}

/** Move one exited child's record into its parent's archive, and its entry into the index. */
export function archiveChild(parentId: string, child: ChildRecord, options: ArchiveOptions): void {
  store().archiveChild(parentId, child, options);
}

/** The whole record behind one index entry, for a resume to put back under the same child id. */
export function archivedRecord(parentId: string, childId: string): ChildRecord | undefined {
  return store().archivedRecord(parentId, childId);
}

/** Take an archived child out of the archive, once its record holds it again. */
export function forgetArchived(parentId: string, childId: string): void {
  store().forgetArchived(parentId, childId);
}

/** Remove every entry whose child exited more than the horizon ago. Returns the ids that left. */
export function expireArchived(parentId: string, now: number): string[] {
  return store().expireArchived(parentId, now);
}

/** Remove a parent's whole archive, with the record it belonged to. */
export function removeArchive(parentId: string): void {
  store().removeArchive(parentId);
}

/** Whether a parent has an archive, which the prune reads without opening it. */
export function hasArchive(parentId: string): boolean {
  return store().hasArchive(parentId);
}
