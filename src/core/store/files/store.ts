// Backend 1: the JSON files this fleet runs today, behind the interface. Every
// path, mode, format and atomic write below is the one the modules it replaced
// used, so nothing a person or a client observes changes: the registry is one
// file per parent, the outbox one file per parent, the spool one line per
// report, and each of those writes a temp file and renames it.
//
// What this backend promises, and where it does not:
//
// - One call changes one file, or two for an archive entry and its index. A
//   crash between the two leaves an index short of an entry, which the next
//   read repairs (`archived`), so those calls promise repairability rather
//   than atomicity.
// - A report is one appended line. A reader takes whole lines from a cursor,
//   so it never reads half of a finished one, and a line a write left
//   unfinished parses as nothing and is reported as unreadable, with its place
//   and the fields it still names. A process that stops inside an append can
//   leave half a line. The next append starts after a newline when the file
//   does not end with one, so that half line never joins the report after it
//   (issue #485, the second defect of the survey in docs/storage.md).
// - `changesSince` reads a log this daemon keeps in memory, bounded to the
//   last 1024 changes. A sequence older than that answers undefined, which
//   means "take a snapshot": the files hold no sequence a restart can read.
import path from 'node:path';
import {
  archivedChildPath,
  exitedDir,
  exitedIndexPath,
  hygienePath,
  knowledgeDir,
  knowledgePath,
  schedulePath,
  schedulesDir,
  observerPath,
  observersDir,
  outboxDir,
  outboxPath,
  parentsDir,
  peerBookPath,
  peersDir,
  registryPath,
  relayChildPath,
  relayChildrenDir,
  relayHostsPath,
  relayOutboxDir,
  relayOutboxPath,
  relayParentPath,
  relayParentsDir,
  spoolDir,
  spoolPath,
  attachedPluginPath,
  attachedPluginsDir,
  resumeKeyPath,
  resumeKeysDir,
  watchDir,
  watchesDir,
  workflowDir,
  workflowJournalPath,
  workflowRecordPath,
  workflowsDir,
  watchInboxPath,
  watchRecordPath,
} from '../../paths.ts';
import { readPosition } from '../../spool-position.ts';
import { migrateParent } from '../../migrate-record.ts';
import type { ArchivedChild } from '../../exited.ts';
import type { ForwardEntry, RelayParentList, RelayRecord } from '../../relay-records.ts';
import type { ChildRecord, OutboxEntry, ParentRecord, SpoolReport } from '../../types.ts';
import type { JobRecord } from '../../schedule-types.ts';
import type { JournalEntry, WorkflowRecord } from '../../workflow-types.ts';
import type { CommittedCursor, MetaKind, MetaRecord, ReportsRead, SpoolCursor, Store, UnreadableLine, StoreChange, StoreCheck, StoreSelection, StoreSnapshot, ArchiveOptions, WatchEventDraft } from '../interface.ts';
import type { AttachedPlugin, WatchAppend, WatchCursor, WatchEvent, WatchInboxSize, WatchRecord } from '../../watch-types.ts';
import type { ToolSpec } from '../../plugin-tools.ts';
import type { KnowledgeDraft, KnowledgeEntry } from '../../knowledge.ts';
import { newReceipt } from '../ids.ts';
import { onStoreChanged, storeChanged } from '../listeners.ts';
import { applyWatchLine, archivedExpired, compactWatchFold, emptyWatchFold, entryFor, indexOrder, matchArchived, markInto, offerInto, pruneEntries, readdressInto, settleStale, turnTaken, watchMarkChanges, watchUnread, type WatchFold, type WatchLine } from '../rules.ts';
import { systemIo, type FileIo } from './io.ts';

/** The mode of a file only its owner reads, in a directory only its owner lists (issue #487). */
const PRIVATE = { mode: 0o600, dirMode: 0o700 } as const;

/** How many commits `changesSince` can name before a caller has to take a snapshot instead. */
const CHANGE_LOG_LIMIT = 1024;

/** How long a read entry stays in the outbox, as the daemon pruned it before the interface existed. */
const OUTBOX_READ_MAX_AGE_MS = 24 * 60 * 60_000;

export interface FilesStoreOptions {
  home: string;
  selection: StoreSelection;
  /** The file primitives, which a conformance case replaces to stop the process at a chosen write. */
  io?: FileIo;
}

export class FilesStore implements Store {
  private readonly home: string;
  private readonly io: FileIo;
  readonly selection: StoreSelection;
  /** The changes this process committed, oldest first, bounded to CHANGE_LOG_LIMIT. */
  private changes: StoreChange[] = [];
  private seq = 0;
  /** Each inbox as this process last folded it, keyed by the file's identity and size, so an append reads only what it added. */
  private readonly inboxes = new Map<string, { identity: string; size: number; fold: WatchFold }>();

  constructor(options: FilesStoreOptions) {
    this.home = options.home;
    this.io = options.io ?? systemIo();
    this.selection = options.selection;
  }

  // Registry

  parent(id: string): ParentRecord | undefined {
    // A caller that names no parent, such as a tool dispatched with no identity,
    // reads no record rather than failing: that is what the files always did.
    try {
      return this.readParent(id);
    } catch {
      return undefined;
    }
  }

  parents(): ParentRecord[] {
    return this.readAll().filter((record) => !record.releasedAt);
  }

  allParents(): ParentRecord[] {
    return this.readAll();
  }

  saveParent(record: ParentRecord): ParentRecord {
    record.updatedAt = new Date().toISOString();
    // A parent record holds reports, messages and briefs in full, so only its owner reads it (issue #487).
    this.writePrivate(registryPath(record.id, this.home), record);
    this.record({ kind: 'parent', parentId: record.id });
    storeChanged();
    return record;
  }

  mutateParent(id: string, change: (record: ParentRecord) => void): ParentRecord | undefined {
    const record = this.parent(id);
    if (!record) return undefined;
    change(record);
    return this.saveParent(record);
  }

  updateChild(parentId: string, childId: string, change: (child: ChildRecord) => void): ChildRecord | undefined {
    let updated: ChildRecord | undefined;
    this.mutateParent(parentId, (record) => {
      const child = record.children.find((entry) => entry.id === childId);
      if (!child) return;
      change(child);
      updated = child;
    });
    return updated;
  }

  upsertChild(parentId: string, child: ChildRecord): ParentRecord | undefined {
    return this.mutateParent(parentId, (record) => {
      const index = record.children.findIndex((entry) => entry.id === child.id);
      if (index < 0) record.children.push(child);
      else record.children[index] = child;
    });
  }

  removeChild(parentId: string, childId: string): ParentRecord | undefined {
    return this.mutateParent(parentId, (record) => {
      record.children = record.children.filter((entry) => entry.id !== childId);
    });
  }

  removeParent(parentId: string): boolean {
    return this.io.remove(registryPath(parentId, this.home));
  }

  // Archive

  archived(parentId: string): ArchivedChild[] {
    const indexFile = exitedIndexPath(parentId, this.home);
    const index = this.readJson<{ entries?: ArchivedChild[] }>(indexFile);
    const listed = Array.isArray(index?.entries) ? index.entries.filter((entry) => typeof entry?.id === 'string' && typeof entry.exitedAt === 'string') : undefined;
    const files = this.entryFiles(parentId);
    const whole = listed !== undefined && listed.length === files.length && listed.every((entry) => this.io.exists(archivedChildPath(parentId, entry.id, this.home)));
    if (whole) return listed;
    const rebuilt = this.entriesFromFiles(parentId);
    if (rebuilt.length || listed) this.writeIndex(parentId, rebuilt);
    return rebuilt;
  }

  archivedRecord(parentId: string, childId: string): ChildRecord | undefined {
    return this.readJson<{ child?: ChildRecord }>(archivedChildPath(parentId, childId, this.home))?.child;
  }

  findArchived(parentId: string, target: string): ArchivedChild | undefined {
    return this.archived(parentId).find((entry) => matchArchived(entry, target));
  }

  archiveChild(parentId: string, child: ChildRecord, options: ArchiveOptions): void {
    const entry = entryFor(child, options.unreadBrief);
    // The entry first, then the index: a crash between the two leaves an index
    // short of an entry, and `archived` repairs it on the next read.
    this.io.writeAtomic(archivedChildPath(parentId, child.id, this.home), `${JSON.stringify({ entry, child })}\n`, { mode: 0o600, dirMode: 0o700 });
    this.writeIndex(parentId, [...this.archived(parentId).filter((each) => each.id !== child.id), entry]);
  }

  forgetArchived(parentId: string, childId: string): void {
    this.io.remove(archivedChildPath(parentId, childId, this.home));
    const remaining = this.archived(parentId).filter((entry) => entry.id !== childId);
    if (remaining.length || this.io.exists(exitedIndexPath(parentId, this.home))) this.writeIndex(parentId, remaining);
  }

  expireArchived(parentId: string, now: number): string[] {
    if (!this.io.isDir(exitedDir(parentId, this.home))) return [];
    const entries = this.archived(parentId);
    const expired = entries.filter((entry) => archivedExpired(entry, now)).map((entry) => entry.id);
    if (!expired.length) return [];
    for (const id of expired) this.io.remove(archivedChildPath(parentId, id, this.home));
    this.writeIndex(parentId, entries.filter((entry) => !expired.includes(entry.id)));
    // An entry still sits there, which is the archive's to keep.
    this.io.removeDir(exitedDir(parentId, this.home));
    return expired;
  }

  removeArchive(parentId: string): void {
    this.io.removeTree(exitedDir(parentId, this.home));
    // Something else still sits under the parent's directory, which is not the archive's to remove.
    this.io.removeDir(path.dirname(exitedDir(parentId, this.home)));
  }

  hasArchive(parentId: string): boolean {
    return this.io.isDir(exitedDir(parentId, this.home));
  }

  // Knowledge: one file per entry, mode 0600, named by a digest of its key.

  knowledge(key: string): KnowledgeEntry | undefined {
    const entry = this.readJson<KnowledgeEntry>(knowledgePath(key, this.home));
    return entry && entry.key === key ? entry : undefined;
  }

  knowledgeEntries(): KnowledgeEntry[] {
    return this.io
      .list(knowledgeDir(this.home))
      .filter((file) => file.endsWith('.json'))
      .flatMap((file) => {
        const entry = this.readJson<KnowledgeEntry>(path.join(knowledgeDir(this.home), file));
        return entry && typeof entry.key === 'string' ? [entry] : [];
      });
  }

  putKnowledge(entry: KnowledgeDraft): KnowledgeEntry {
    const written: KnowledgeEntry = { ...entry, updatedAt: new Date().toISOString() };
    this.writePrivate(knowledgePath(written.key, this.home), written);
    return written;
  }

  updateKnowledge(key: string, change: (entry: KnowledgeEntry) => void): KnowledgeEntry | undefined {
    const entry = this.knowledge(key);
    if (!entry) return undefined;
    change(entry);
    return this.putKnowledge(entry);
  }

  removeKnowledge(key: string): boolean {
    return this.io.remove(knowledgePath(key, this.home));
  }

  // Schedules: one file per job, mode 0600, under a directory mode 0700, so a
  // brief's repository names and a route's key path stay private whatever the
  // umask (docs/design/scheduled-spawns.md).

  job(id: string): JobRecord | undefined {
    const record = this.readJson<JobRecord>(schedulePath(id, this.home));
    return record && record.id === id ? record : undefined;
  }

  jobs(): JobRecord[] {
    return this.io
      .list(schedulesDir(this.home))
      .filter((file) => file.endsWith('.json'))
      .flatMap((file) => {
        const record = this.readJson<JobRecord>(path.join(schedulesDir(this.home), file));
        return record && record.id === file.slice(0, -'.json'.length) ? [record] : [];
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  putJob(record: JobRecord): JobRecord {
    this.writePrivate(schedulePath(record.id, this.home), record);
    return record;
  }

  updateJob(id: string, change: (record: JobRecord) => JobRecord): JobRecord | undefined {
    const record = this.job(id);
    if (!record) return undefined;
    return this.putJob(change(record));
  }

  updateJobs(ids: readonly string[], change: (record: JobRecord) => JobRecord): JobRecord[] {
    return ids.flatMap((id) => this.updateJob(id, change) ?? []);
  }

  removeJob(id: string): boolean {
    return this.io.remove(schedulePath(id, this.home));
  }

  // Workflows: one directory per workflow, mode 0700, with the record, mode
  // 0600, and the journal, one appended line per entry. A line a crash left
  // half written parses as nothing, and the next append starts a line of its
  // own, as the watch inbox does.

  workflow(id: string): WorkflowRecord | undefined {
    const record = this.readJson<WorkflowRecord>(workflowRecordPath(id, this.home));
    return record && record.id === id ? record : undefined;
  }

  workflows(): WorkflowRecord[] {
    return this.io
      .list(workflowsDir(this.home))
      .flatMap((dir) => {
        const record = this.readJson<WorkflowRecord>(path.join(workflowsDir(this.home), dir, 'workflow.json'));
        return record && typeof record.id === 'string' && path.basename(workflowDir(record.id, this.home)) === dir ? [record] : [];
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  putWorkflow(record: WorkflowRecord): WorkflowRecord {
    this.writePrivate(workflowRecordPath(record.id, this.home), record);
    return record;
  }

  updateWorkflow(id: string, change: (record: WorkflowRecord) => WorkflowRecord): WorkflowRecord | undefined {
    const record = this.workflow(id);
    if (!record) return undefined;
    return this.putWorkflow(change(record));
  }

  appendJournal(id: string, entry: JournalEntry): void {
    if (!this.workflow(id)) throw new Error(`no workflow ${id} in this store`);
    const file = workflowJournalPath(id, this.home);
    const size = this.io.size(file);
    const last = size > 0 ? this.io.readFrom(file, size - 1) : undefined;
    const lead = last && last.length && last[last.length - 1] !== 0x0a ? '\n' : '';
    this.io.append(file, `${lead}${JSON.stringify(entry)}\n`);
  }

  journal(id: string): JournalEntry[] {
    const text = this.io.readFrom(workflowJournalPath(id, this.home), 0);
    if (!text) return [];
    return text
      .toString('utf8')
      .split('\n')
      .flatMap((line) => {
        if (!line.trim()) return [];
        try {
          const entry = JSON.parse(line) as JournalEntry;
          return entry && typeof entry === 'object' && typeof entry.type === 'string' ? [entry] : [];
        } catch {
          return [];
        }
      });
  }

  removeWorkflow(id: string): boolean {
    if (!this.workflow(id)) return false;
    this.io.removeTree(workflowDir(id, this.home));
    return true;
  }

  // Watches: one directory per watch, mode 0700, with the record, mode 0600,
  // and the inbox, one appended line per commit. A line holds an event with
  // the cursor it carries, so one append commits both. A line a crash left
  // half written parses as nothing, and the next append starts a line of its
  // own, so the half never joins a whole line.

  watch(id: string): WatchRecord | undefined {
    const record = this.readJson<WatchRecord>(watchRecordPath(id, this.home));
    return record && record.id === id ? record : undefined;
  }

  watches(ownerId?: string): WatchRecord[] {
    return this.io
      .list(watchesDir(this.home))
      .flatMap((name) => {
        const record = this.watch(name);
        return record ? [record] : [];
      })
      .filter((record) => ownerId === undefined || record.ownerId === ownerId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  putWatch(record: WatchRecord): WatchRecord {
    this.io.mkdirp(watchDir(record.id, this.home), 0o700);
    this.writePrivate(watchRecordPath(record.id, this.home), record);
    return record;
  }

  updateWatch(id: string, change: (record: WatchRecord) => WatchRecord): WatchRecord | undefined {
    const record = this.watch(id);
    if (!record) return undefined;
    return this.putWatch(change(record));
  }

  removeWatch(id: string): number | undefined {
    if (!this.watch(id) && !this.io.isDir(watchDir(id, this.home))) return undefined;
    const unread = this.watchInboxSize(id).unread;
    this.io.removeTree(watchDir(id, this.home));
    this.inboxes.delete(id);
    return unread;
  }

  appendWatchEvent(watchId: string, event: WatchEventDraft | null, cursor?: WatchCursor): WatchAppend {
    const record = this.watch(watchId);
    if (!record) throw new Error(`no watch ${watchId} in this store`);
    const fold = this.foldWatch(watchId);
    let line: WatchLine;
    if (event === null) {
      if (cursor === undefined) return { duplicate: false, superseded: [] };
      line = { t: 'cursor', cursor };
    } else {
      if (fold.events.has(event.id) || fold.seen.has(event.id)) return { duplicate: true, superseded: [] };
      const stored: WatchEvent = { ...event, watchId, ownerId: record.ownerId, committedAt: event.committedAt ?? new Date().toISOString() };
      line = { t: 'event', event: stored, ...(cursor === undefined ? {} : { cursor, hasCursor: true as const }) };
    }
    // What the line supersedes is decided against the inbox before the append, which is the inbox the line applies to.
    const superseded = line.t === 'event' ? applyWatchLine(copyWatchFold(fold), line).superseded : [];
    this.appendLine(watchId, line);
    return { ...(line.t === 'event' ? { event: line.event } : {}), duplicate: false, superseded };
  }

  watchCursor(watchId: string): CommittedCursor | undefined {
    const cursor = this.foldWatch(watchId).cursor;
    return cursor ? { cursor: cursor.cursor } : undefined;
  }

  watchEvents(ownerId: string, options: { watchId?: string; unread?: boolean } = {}): WatchEvent[] {
    return this.watches(ownerId)
      .filter((record) => options.watchId === undefined || record.id === options.watchId)
      .flatMap((record) => [...this.foldWatch(record.id).events.values()])
      .filter((event) => !options.unread || watchUnread(event));
  }

  markWatchEventQueued(watchId: string, eventId: string, at = new Date().toISOString()): boolean {
    return this.markWatch(watchId, 'queued', eventId, at);
  }

  markWatchEventRead(watchId: string, eventId: string, at = new Date().toISOString()): boolean {
    return this.markWatch(watchId, 'read', eventId, at);
  }

  watchInboxSize(watchId: string): WatchInboxSize {
    let unread = 0;
    let bytes = 0;
    for (const event of this.foldWatch(watchId).events.values()) {
      if (!watchUnread(event)) continue;
      unread += 1;
      bytes += event.bytes;
    }
    return { unread, bytes };
  }

  pruneWatchEvents(watchId: string, now = Date.now()): void {
    if (!this.watch(watchId)) return;
    const lines = compactWatchFold(this.foldWatch(watchId), now);
    this.io.writeAtomic(watchInboxPath(watchId, this.home), lines.map((line) => `${JSON.stringify(line)}\n`).join(''), { mode: 0o600, dirMode: 0o700 });
    this.inboxes.delete(watchId);
  }

  private markWatch(watchId: string, kind: 'queued' | 'read', eventId: string, at: string): boolean {
    const fold = this.foldWatch(watchId);
    if (!watchMarkChanges(fold, kind, eventId)) return false;
    const line: WatchLine = { t: kind, id: eventId, at };
    this.appendLine(watchId, line);
    return true;
  }

  /** Append one line. The io starts it on a line of its own when a crash left the file without a final newline. */
  private appendLine(watchId: string, line: WatchLine): void {
    this.io.append(watchInboxPath(watchId, this.home), `${JSON.stringify(line)}\n`, PRIVATE);
  }

  /** The inbox as its lines leave it, read forward from where this process last stood. */
  private foldWatch(watchId: string): WatchFold {
    const file = watchInboxPath(watchId, this.home);
    const identity = this.io.identity(file);
    if (identity === undefined) {
      this.inboxes.delete(watchId);
      return emptyWatchFold();
    }
    let cached = this.inboxes.get(watchId);
    if (!cached || cached.identity !== identity || this.io.size(file) < cached.size) {
      cached = { identity, size: 0, fold: emptyWatchFold() };
      this.inboxes.set(watchId, cached);
    }
    const added = this.io.readFrom(file, cached.size);
    if (!added || !added.length) return cached.fold;
    const end = added.lastIndexOf(0x0a);
    if (end < 0) return cached.fold;
    for (const text of added.subarray(0, end).toString('utf8').split('\n')) {
      const line = parseWatchLine(text);
      if (line) applyWatchLine(cached.fold, line);
    }
    cached.size += end + 1;
    return cached.fold;
  }

  // Attached plugins: one file per grant, mode 0600, in a directory of mode 0700.

  plugin(name: string): AttachedPlugin | undefined {
    const record = this.readJson<AttachedPlugin>(attachedPluginPath(name, this.home));
    return record && record.name === name ? record : undefined;
  }

  plugins(): AttachedPlugin[] {
    return this.io
      .list(attachedPluginsDir(this.home))
      .filter((file) => file.endsWith('.json'))
      .flatMap((file) => {
        const record = this.readJson<AttachedPlugin>(path.join(attachedPluginsDir(this.home), file));
        return record && typeof record.name === 'string' ? [record] : [];
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  putPlugin(record: AttachedPlugin): AttachedPlugin {
    this.writePrivate(attachedPluginPath(record.name, this.home), record);
    return record;
  }

  updatePlugin(name: string, change: (record: AttachedPlugin) => AttachedPlugin): AttachedPlugin | undefined {
    const record = this.plugin(name);
    if (!record) return undefined;
    return this.putPlugin(change(record));
  }

  removePlugin(name: string): boolean {
    return this.io.remove(attachedPluginPath(name, this.home));
  }

  pluginTools(name: string): Record<string, ToolSpec> {
    return { ...(this.plugin(name)?.declaredTools ?? {}) };
  }

  // Outbox

  outbox(parentId: string): OutboxEntry[] {
    try {
      const parsed = this.readJson<unknown>(outboxPath(parentId, this.home));
      return Array.isArray(parsed) ? (parsed as OutboxEntry[]) : [];
    } catch {
      return [];
    }
  }

  offerOutbox(parentId: string, entry: Omit<OutboxEntry, 'receipt' | 'read'>): { entry: OutboxEntry; superseded: OutboxEntry[]; duplicate?: true } {
    const entries = this.outbox(parentId);
    const taken = turnTaken(entries, entry);
    if (taken) return { entry: taken, superseded: [], duplicate: true };
    const next: OutboxEntry = { ...entry, receipt: newReceipt(), read: false };
    const superseded: OutboxEntry[] = [];
    offerInto(entries, next, (existing, by) => {
      existing.read = true;
      existing.supersededBy = by;
      superseded.push(existing);
    });
    this.saveEntries(parentId, entries);
    return { entry: next, superseded };
  }

  addOutbox(parentId: string, entry: OutboxEntry): void {
    const entries = this.outbox(parentId);
    if (entries.some((candidate) => candidate.receipt === entry.receipt)) return;
    entries.push(entry);
    this.saveEntries(parentId, entries);
  }

  saveOutbox(parentId: string): void {
    this.saveEntries(parentId, this.outbox(parentId));
  }

  settleOutbox(parentId: string, children: readonly ChildRecord[]): OutboxEntry[] {
    const entries = this.outbox(parentId);
    const settled = settleStale(entries, children, (existing, by) => {
      existing.read = true;
      existing.supersededBy = by;
    });
    if (settled.length) this.saveEntries(parentId, entries);
    return settled;
  }

  markOutboxRead(parentId: string, receipt: string, at = new Date().toISOString()): boolean {
    const entries = this.outbox(parentId);
    if (!markInto(entries, receipt, at)) return false;
    this.saveEntries(parentId, entries);
    return true;
  }

  dropOutbox(parentId: string, childId: string): boolean {
    const entries = this.outbox(parentId);
    const kept = entries.filter((entry) => entry.childId !== childId);
    if (kept.length === entries.length) return false;
    this.saveEntries(parentId, kept);
    return true;
  }

  readdressOutbox(parentId: string, childId: string, to: { id: string; name: string }): void {
    const entries = this.outbox(parentId);
    if (readdressInto(entries, childId, to)) this.saveEntries(parentId, entries);
  }

  pruneOutbox(parentId: string, now = Date.now()): void {
    const entries = this.outbox(parentId);
    const kept = pruneEntries(entries, now, OUTBOX_READ_MAX_AGE_MS);
    // A prune that drops nothing still rewrites the file, as the daemon did
    // before the interface existed: its mtime is what says an orphan is fresh.
    this.saveEntries(parentId, kept);
  }

  outboxIds(): string[] {
    return this.io
      .list(outboxDir(this.home))
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.slice(0, -'.json'.length));
  }

  hasOutbox(parentId: string): boolean {
    return this.io.exists(outboxPath(parentId, this.home));
  }

  removeOutbox(parentId: string): boolean {
    return this.io.remove(outboxPath(parentId, this.home));
  }

  outboxChangedAt(parentId: string): number | undefined {
    return this.io.changedAt(outboxPath(parentId, this.home));
  }

  // Reports

  appendReport(report: Omit<SpoolReport, 'at' | 'seq'> & { at?: string; seq?: number }): { report: SpoolReport; duplicate: boolean } {
    const seq = report.seq ?? Date.now();
    const entry: SpoolReport = { ...report, at: report.at ?? new Date().toISOString(), seq };
    if (entry.receipt && this.hasReport(entry.parentId, entry.receipt)) return { report: entry, duplicate: true };
    this.io.append(spoolPath(entry.parentId, this.home), `${JSON.stringify(entry)}\n`, PRIVATE);
    return { report: entry, duplicate: false };
  }

  reportsSince(parentId: string, cursor: SpoolCursor): ReportsRead | undefined {
    const buffer = this.io.readBuffer(spoolPath(parentId, this.home));
    if (!buffer || buffer.length <= cursor.bytes) return undefined;
    const region = buffer.subarray(cursor.bytes);
    const reports: SpoolReport[] = [];
    const unreadable: UnreadableLine[] = [];
    for (let start = 0; start < region.length; ) {
      const newline = region.indexOf(0x0a, start);
      const end = newline === -1 ? region.length : newline;
      const line = region.subarray(start, end).toString('utf8');
      if (line.trim()) {
        try {
          reports.push(JSON.parse(line) as SpoolReport);
        } catch {
          // A line a write has not finished, or one nothing can read. The
          // cursor moves past it, which is what the watcher has always done,
          // and the read says where it lies and what it still names.
          unreadable.push({ offset: cursor.bytes + start, length: end - start, ...namedFields(line) });
        }
      }
      start = end + 1;
    }
    return { reports, unreadable, cursor: { bytes: buffer.length, units: cursor.units + region.toString('utf8').length } };
  }

  reportCursor(parentId: string): SpoolCursor {
    const record = this.parent(parentId);
    if (!record) return { bytes: 0, units: 0 };
    return readPosition(spoolPath(parentId, this.home), record);
  }

  markReportsRead(parentId: string, cursor: SpoolCursor): void {
    this.mutateParent(parentId, (record) => {
      record.spoolOffset = cursor.units;
      record.spoolRead = { bytes: cursor.bytes, units: cursor.units };
    });
  }

  hasReport(parentId: string, receipt: string): boolean {
    let content: string | undefined;
    try {
      content = this.io.readText(spoolPath(parentId, this.home));
    } catch {
      return false;
    }
    if (content === undefined) return false;
    const needle = JSON.stringify(receipt);
    for (const line of content.split('\n')) {
      if (!line.includes(needle)) continue;
      try {
        if ((JSON.parse(line) as SpoolReport).receipt === receipt) return true;
      } catch {
        // An unreadable line holds no receipt.
      }
    }
    return false;
  }

  hasReports(parentId: string): boolean {
    return this.io.exists(spoolPath(parentId, this.home));
  }

  removeReports(parentId: string): boolean {
    return this.io.remove(spoolPath(parentId, this.home));
  }

  reportIds(): string[] {
    return this.io
      .list(spoolDir(this.home))
      .filter((file) => file.endsWith('.jsonl'))
      .map((file) => file.slice(0, -'.jsonl'.length));
  }

  reportsChangedAt(parentId: string): number | undefined {
    return this.io.changedAt(spoolPath(parentId, this.home));
  }

  unreadReports(parentId: string, record: ParentRecord): boolean {
    const file = spoolPath(parentId, this.home);
    return this.io.size(file) > readPosition(file, record).bytes;
  }

  // Relay

  relayRecord(childId: string): RelayRecord | undefined {
    return this.readJson<RelayRecord>(relayChildPath(childId, this.home));
  }

  relayRecords(): RelayRecord[] {
    return this.io
      .list(relayChildrenDir(this.home))
      .filter((file) => file.endsWith('.json'))
      .map((file) => this.readJson<RelayRecord>(path.join(relayChildrenDir(this.home), file)))
      .filter((record): record is RelayRecord => record !== undefined && typeof record.childId === 'string');
  }

  saveRelayRecord(record: RelayRecord): RelayRecord {
    this.writePrivate(relayChildPath(record.childId, this.home), record);
    return record;
  }

  updateRelayRecord(childId: string, change: (record: RelayRecord) => void): RelayRecord | undefined {
    const record = this.relayRecord(childId);
    if (!record) return undefined;
    change(record);
    return this.saveRelayRecord(record);
  }

  removeRelayRecord(childId: string): void {
    this.io.remove(relayChildPath(childId, this.home));
  }

  hasRelayRecord(childId: string): boolean {
    return this.io.exists(relayChildPath(childId, this.home));
  }

  relayParentList(parentId: string): RelayParentList | undefined {
    const list = this.readJson<RelayParentList>(relayParentPath(parentId, this.home));
    return list && typeof list.parentId === 'string' && Array.isArray(list.childIds) ? list : undefined;
  }

  relayParentLists(): RelayParentList[] {
    return this.io
      .list(relayParentsDir(this.home))
      .filter((file) => file.endsWith('.json'))
      .map((file) => this.readJson<RelayParentList>(path.join(relayParentsDir(this.home), file)))
      .filter((list): list is RelayParentList => list !== undefined && typeof list.parentId === 'string' && Array.isArray(list.childIds));
  }

  saveRelayParentList(list: RelayParentList): RelayParentList {
    this.writePrivate(relayParentPath(list.parentId, this.home), list);
    return list;
  }

  removeRelayParentList(parentId: string): void {
    // A list that cannot go stays, and the next hello writes over it.
    this.io.remove(relayParentPath(parentId, this.home));
  }

  forwards(): ForwardEntry[] {
    return this.io
      .list(relayOutboxDir(this.home))
      .filter((file) => file.endsWith('.json'))
      .map((file) => this.readJson<ForwardEntry>(path.join(relayOutboxDir(this.home), file)))
      .filter((entry): entry is ForwardEntry => entry !== undefined && typeof entry.receipt === 'string');
  }

  saveForward(entry: ForwardEntry): void {
    this.writePrivate(relayOutboxPath(entry.receipt, this.home), entry);
  }

  removeForward(receipt: string): void {
    this.io.remove(relayOutboxPath(receipt, this.home));
  }

  // Topology

  changesSince(seq: number): StoreChange[] | undefined {
    const first = this.changes[0]?.seq;
    if (first !== undefined && seq < first - 1) return undefined;
    return this.changes.filter((change) => change.seq > seq);
  }

  snapshot(): StoreSnapshot {
    return { seq: this.seq, parents: this.parents() };
  }

  onChange(listener: () => void): () => void {
    return onStoreChanged(listener);
  }

  // Metadata

  meta<T>(kind: MetaKind, key: string): T | undefined {
    const file = this.metaPath(kind, key);
    if (file === undefined) return undefined;
    // A resume key's file is named by the key's digest, so the file carries the key beside its value.
    if (kind === 'resume') {
      const kept = this.readJson<{ key: string; value: T }>(file);
      return kept && kept.key === key ? kept.value : undefined;
    }
    return this.readJson<T>(file);
  }

  putMeta(kind: MetaKind, key: string, value: unknown): void {
    const file = this.metaPath(kind, key);
    if (file === undefined) throw new Error(`backend 1 keeps no ${kind} record named ${JSON.stringify(key)}`);
    // A peer book and an observer record hold a token's hash under a directory
    // only its owner may list; the prune summary and the host memory do not.
    if (kind === 'peer' || kind === 'observer') this.io.writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
    else if (kind === 'resume') this.io.writeAtomic(file, `${JSON.stringify({ key, value })}\n`, { mode: 0o600, dirMode: 0o700 });
    else this.io.writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
  }

  listMeta<T>(kind: MetaKind): MetaRecord<T>[] {
    if (kind === 'peer' || kind === 'observer') {
      const dir = kind === 'peer' ? peersDir(this.home) : observersDir(this.home);
      return this.io
        .list(dir)
        .filter((file) => file.endsWith('.json'))
        .flatMap((file) => {
          const value = this.readJson<T>(path.join(dir, file));
          return value === undefined ? [] : [{ key: file.slice(0, -'.json'.length), value }];
        });
    }
    if (kind === 'resume') {
      const dir = resumeKeysDir(this.home);
      return this.io
        .list(dir)
        .filter((file) => file.endsWith('.json'))
        .flatMap((file) => {
          const kept = this.readJson<{ key: string; value: T }>(path.join(dir, file));
          return kept && typeof kept.key === 'string' ? [{ key: kept.key, value: kept.value }] : [];
        });
    }
    const key = kind === 'prune' ? 'last' : 'hosts';
    const value = this.meta<T>(kind, key);
    return value === undefined ? [] : [{ key, value }];
  }

  removeMeta(kind: MetaKind, key: string): boolean {
    const file = this.metaPath(kind, key);
    return file === undefined ? false : this.io.remove(file);
  }

  // Lifecycle

  close(): void {
    // Every call opens and closes its own file, so a close has nothing to do.
  }

  check(): StoreCheck {
    const repaired: string[] = [];
    // An archive sits under its parent's id, and a parent record with an archive
    // is kept a week, so the parent's directory names every archive to check.
    for (const name of this.io.list(parentsDir(this.home))) {
      if (!this.io.isDir(exitedDir(name, this.home))) continue;
      const indexFile = exitedIndexPath(name, this.home);
      const before = this.io.readText(indexFile);
      // Reading the archive repairs an index that is missing or short of an
      // entry, and it writes nothing when the index already names every entry.
      this.archived(name);
      if (this.io.readText(indexFile) !== before) repaired.push(`archive index of ${name}`);
    }
    return { selection: this.selection, repaired };
  }

  // Internals

  private record(change: Omit<StoreChange, 'seq'>): void {
    this.seq += 1;
    this.changes.push({ seq: this.seq, ...change });
    if (this.changes.length > CHANGE_LOG_LIMIT) this.changes = this.changes.slice(-CHANGE_LOG_LIMIT);
  }

  private readParent(id: string): ParentRecord | undefined {
    const raw = this.io.readText(registryPath(id, this.home));
    if (raw === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) return undefined;
      return migrateParent(parsed as ParentRecord);
    } catch {
      return undefined;
    }
  }

  private readAll(): ParentRecord[] {
    return this.io
      .list(parentsDir(this.home))
      .filter((file) => file.endsWith('.json'))
      .map((file) => this.readParent(file.slice(0, -'.json'.length)))
      .filter((record): record is ParentRecord => record !== undefined);
  }

  private readJson<T>(file: string): T | undefined {
    const raw = this.io.readText(file);
    if (raw === undefined) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  private saveEntries(parentId: string, entries: readonly OutboxEntry[]): void {
    this.writePrivate(outboxPath(parentId, this.home), entries);
  }

  /** Write atomically with mode 0600 under a directory only its owner lists. */
  private writePrivate(file: string, value: unknown): void {
    this.io.writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`, PRIVATE);
  }

  private entryFiles(parentId: string): string[] {
    return this.io
      .list(exitedDir(parentId, this.home))
      .filter((file) => file.endsWith('.json') && file !== 'index.json');
  }

  private entriesFromFiles(parentId: string): ArchivedChild[] {
    return this.entryFiles(parentId).flatMap((file) => {
      const kept = this.readJson<{ entry?: ArchivedChild; child?: ChildRecord }>(path.join(exitedDir(parentId, this.home), file));
      if (kept?.entry && typeof kept.entry.id === 'string' && typeof kept.entry.exitedAt === 'string') return [kept.entry];
      if (kept?.child && typeof kept.child.id === 'string' && typeof kept.child.exitedAt === 'string') return [entryFor(kept.child, false)];
      return [];
    });
  }

  private writeIndex(parentId: string, entries: readonly ArchivedChild[]): void {
    const file = exitedIndexPath(parentId, this.home);
    // An archive with no entry left writes no index either, so a directory that
    // still says "this parent archived a child" always holds one.
    if (!entries.length) {
      this.io.remove(file);
      return;
    }
    this.io.writeAtomic(file, `${JSON.stringify({ entries: indexOrder(entries) })}\n`, { mode: 0o600, dirMode: 0o700 });
  }

  private metaPath(kind: MetaKind, key: string): string | undefined {
    if (kind === 'peer') return peerBookPath(key, this.home);
    if (kind === 'observer') return observerPath(key, this.home);
    if (kind === 'prune') return hygienePath(this.home);
    if (kind === 'resume') return resumeKeyPath(key, this.home);
    return relayHostsPath(this.home);
  }
}

/** A copy a dry run can change without touching the fold it came from. */
function copyWatchFold(fold: WatchFold): WatchFold {
  return { ...(fold.cursor ? { cursor: fold.cursor } : {}), events: new Map(fold.events), seen: new Map(fold.seen) };
}

/** One journal line, or undefined for a line a crash left half written or that no release wrote. */
function parseWatchLine(text: string): WatchLine | undefined {
  if (!text.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const line = parsed as { t?: unknown; event?: { id?: unknown }; id?: unknown; at?: unknown; ids?: unknown };
  if (line.t === 'event') return line.event && typeof line.event.id === 'string' ? (parsed as WatchLine) : undefined;
  if (line.t === 'cursor') return parsed as WatchLine;
  if (line.t === 'queued' || line.t === 'read') return typeof line.id === 'string' && typeof line.at === 'string' ? (parsed as WatchLine) : undefined;
  if (line.t === 'seen') return Array.isArray(line.ids) ? (parsed as WatchLine) : undefined;
  return undefined;
}

/**
 * The fields a line that does not parse still names, read by pattern rather
 * than by parsing. A report is written with its child first and its receipt
 * last, so half a line usually keeps the child and loses the receipt.
 */
function namedFields(line: string): Omit<UnreadableLine, 'offset' | 'length'> {
  const fields: Omit<UnreadableLine, 'offset' | 'length'> = {};
  for (const key of ['childId', 'childName', 'status', 'receipt'] as const) {
    const match = new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`).exec(line);
    if (match?.[1] !== undefined) fields[key] = match[1];
  }
  return fields;
}
