// What an archive entry says about one exited child, and what an archive call
// records beside it. The store keeps both, so the type lives beside neither the
// store nor the resume that reads it.
import type { ChildRecord, ChildSession } from './types.ts';

/** The index entry a resume by name reads first, in a few hundred bytes. */
export interface ArchivedChild {
  id: string;
  name: string;
  /** The name the harness gave itself, when herdr reported one. */
  agentName?: string;
  paneId?: string;
  kind: string;
  cwd: string;
  /** The session herdr reported, in the shape a resume reads it. */
  session?: ChildSession;
  exitedAt: string;
  /** When the prune moved it here. The week it stays counts from here, so a child archived late still gets its week (issue #447). */
  archivedAt?: string;
  /** Whether the child left a brief that nothing shows it read, which the archive keeps for a resume. */
  unreadBrief?: boolean;
  /** Whether the child made and named the worktree it ran in, which a retirement removes and a resume keeps (issues #341, #328). */
  ownsWorktree?: boolean;
}

/** What an archive call records beside the entry. */
export interface ArchiveOptions {
  /** Whether the child's newest brief went unread, which a resume still hands over. */
  unreadBrief: boolean;
}

/** The child a record holds, which an archive entry points at. */
export type ArchivedRecord = ChildRecord;
