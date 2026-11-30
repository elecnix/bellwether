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
// behind.
import fs from 'node:fs';
import path from 'node:path';
import { archivedChildPath, exitedDir, exitedIndexPath } from './paths.ts';
import type { ChildRecord, ChildSession } from './types.ts';

/**
 * How long a parent's archive keeps an exited child for a resume by name. It
 * is the week a parent record with children kept, now applied to each child
 * rather than to the record holding all of them.
 */
export const ARCHIVED_CHILD_HORIZON_MS = 7 * 24 * 60 * 60_000;

/** The index entry a resume by name reads first, in a few hundred bytes. */
export interface ArchivedChild {
  id: string;
  name: string;
  /** The name the harness gave itself, when herdr reported one. */
  agentName?: string;
  paneId?: string;
  kind: string;
  host: string;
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

function entryFor(child: ChildRecord, unreadBrief: boolean, archivedAt = new Date().toISOString()): ArchivedChild {
  return {
    id: child.id,
    name: child.name,
    ...(child.agentName ? { agentName: child.agentName } : {}),
    ...(child.paneId ? { paneId: child.paneId } : {}),
    kind: child.kind,
    host: child.host ?? 'local',
    cwd: child.cwd ?? '',
    ...(child.session ? { session: child.session } : {}),
    exitedAt: child.exitedAt ?? archivedAt,
    archivedAt,
    ...(unreadBrief ? { unreadBrief: true } : {}),
    ...(child.ownsWorktree ? { ownsWorktree: true } : {}),
  };
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}

/**
 * Whether an archive entry has outlived the week a resume by name relies on.
 * The week counts from the moment the entry was archived, or from the exit for
 * an entry a release before this field wrote.
 */
export function archivedExpired(entry: Pick<ArchivedChild, 'exitedAt' | 'archivedAt'>, now: number): boolean {
  const since = Date.parse(entry.archivedAt ?? entry.exitedAt);
  return Number.isFinite(since) && now - since >= ARCHIVED_CHILD_HORIZON_MS;
}

function entriesFromFiles(parentId: string): ArchivedChild[] {
  let files: string[];
  try {
    files = fs.readdirSync(exitedDir(parentId));
  } catch {
    return [];
  }
  return files
    .filter((file) => file.endsWith('.json') && file !== 'index.json')
    .flatMap((file) => {
      const kept = readJson<{ entry?: ArchivedChild; child?: ChildRecord }>(path.join(exitedDir(parentId), file));
      if (kept?.entry && typeof kept.entry.id === 'string' && typeof kept.entry.exitedAt === 'string') return [kept.entry];
      if (kept?.child && typeof kept.child.id === 'string' && typeof kept.child.exitedAt === 'string') return [entryFor(kept.child, false)];
      return [];
    });
}

function writeIndex(parentId: string, entries: readonly ArchivedChild[]): void {
  // An archive with no entry left writes no index either, so a directory that
  // still says "this parent archived a child" always holds one.
  if (!entries.length) {
    fs.rmSync(exitedIndexPath(parentId), { force: true });
    return;
  }
  const sorted = [...entries].sort((a, b) => a.exitedAt.localeCompare(b.exitedAt) || a.id.localeCompare(b.id));
  writeAtomic(exitedIndexPath(parentId), `${JSON.stringify({ entries: sorted })}\n`);
}

function entryFiles(parentId: string): string[] {
  try {
    return fs.readdirSync(exitedDir(parentId)).filter((file) => file.endsWith('.json') && file !== 'index.json');
  } catch {
    return [];
  }
}

/**
 * The children a parent has archived. The index answers when it names every
 * entry file beside it, so a lookup reads one small file; when an entry is
 * missing or the index cannot be read, the entries are read and the index is
 * written again, so it never hides a child.
 */
export function exitedIndex(parentId: string): ArchivedChild[] {
  const index = readJson<{ entries?: ArchivedChild[] }>(exitedIndexPath(parentId));
  const listed = Array.isArray(index?.entries) ? index.entries.filter((entry) => typeof entry?.id === 'string' && typeof entry.exitedAt === 'string') : undefined;
  const files = entryFiles(parentId);
  const whole = listed && listed.length === files.length && listed.every((entry) => fs.existsSync(archivedChildPath(parentId, entry.id)));
  if (whole) return listed;
  const rebuilt = entriesFromFiles(parentId);
  if (rebuilt.length || listed) writeIndex(parentId, rebuilt);
  return rebuilt;
}

/**
 * A parent's archive entries that are still inside the horizon. Nothing on
 * disk answers for a parent that never archived a child, and the directory a
 * prune could not remove yet is not read as an archive of its own.
 */
export function archivedChildren(parentId: string, now = Date.now()): ArchivedChild[] {
  if (!fs.existsSync(exitedDir(parentId))) return [];
  return exitedIndex(parentId).filter((entry) => !archivedExpired(entry, now));
}

/** The archived child a resume target names: by id, name, pane, or the session id or transcript path. */
export function findArchived(parentId: string, target: string): ArchivedChild | undefined {
  const entries = exitedIndex(parentId);
  const direct = entries.find((entry) => entry.id === target || entry.name === target || entry.paneId === target);
  if (direct) return direct;
  return entries.find((entry) => {
    const session = entry.session?.value;
    return session !== undefined && (session === target || path.basename(session, '.jsonl') === target || session.endsWith(`_${target}.jsonl`));
  });
}

/** The archived child whose harness gave itself this name, when exactly one did. */
export function archivedByAgentName(parentId: string, name: string): ArchivedChild[] {
  return exitedIndex(parentId).filter((entry) => entry.agentName === name);
}

export interface ArchiveOptions {
  /** Whether the child's newest brief went unread, which a resume still hands over. */
  unreadBrief: boolean;
}

/** Move one exited child's record into its parent's archive, and its entry into the index. */
export function archiveChild(parentId: string, child: ChildRecord, options: ArchiveOptions): void {
  const entry = entryFor(child, options.unreadBrief);
  writeAtomic(archivedChildPath(parentId, child.id), `${JSON.stringify({ entry, child })}\n`);
  writeIndex(parentId, [...exitedIndex(parentId).filter((each) => each.id !== child.id), entry]);
}

/** The whole record behind one index entry, for a resume to put back under the same child id. */
export function archivedRecord(parentId: string, childId: string): ChildRecord | undefined {
  return readJson<{ child?: ChildRecord }>(archivedChildPath(parentId, childId))?.child;
}

/** Take an archived child out of the archive, once its record holds it again. */
export function forgetArchived(parentId: string, childId: string): void {
  fs.rmSync(archivedChildPath(parentId, childId), { force: true });
  const remaining = exitedIndex(parentId).filter((entry) => entry.id !== childId);
  if (remaining.length || fs.existsSync(exitedIndexPath(parentId))) writeIndex(parentId, remaining);
}

/** Remove every entry whose child exited more than the horizon ago. Returns the ids that left. */
export function expireArchived(parentId: string, now: number): string[] {
  if (!fs.existsSync(exitedDir(parentId))) return [];
  const entries = exitedIndex(parentId);
  const expired = entries.filter((entry) => archivedExpired(entry, now)).map((entry) => entry.id);
  if (!expired.length) return [];
  for (const id of expired) fs.rmSync(archivedChildPath(parentId, id), { force: true });
  writeIndex(parentId, entries.filter((entry) => !expired.includes(entry.id)));
  try {
    fs.rmdirSync(exitedDir(parentId));
  } catch {
    // An entry still sits there, which is the archive's to keep.
  }
  return expired;
}

/** Remove a parent's whole archive, with the record it belonged to. */
export function removeArchive(parentId: string): void {
  fs.rmSync(exitedDir(parentId), { recursive: true, force: true });
  try {
    fs.rmdirSync(path.dirname(exitedDir(parentId)));
  } catch {
    // Something else still sits under the parent's directory, which is not the archive's to remove.
  }
}
