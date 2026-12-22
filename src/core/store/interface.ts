// The storage interface (docs/storage.md). The daemon keeps every piece of
// state it owns behind these calls, and a backend keeps the same state: one
// directory per backend under this one, and a conformance suite that runs the
// same cases against each. A shortcoming found behind the interface becomes a
// change to this file, never a special case inside a backend.
//
// What the interface does not own is the files another program opens: a
// child's brief, its MCP configuration, its harness settings, a granted
// secret, the daemon lock and the child locks. Those stay files with the modes
// they have, because the harness reads them at its own start and the locks
// decide which process may open the store at all.
import type { ArchiveOptions, ArchivedChild } from '../archived-types.ts';
import type { ForwardEntry, RelayParentList, RelayRecord } from '../relay-records.ts';
import type { ChildRecord, OutboxEntry, ParentRecord, SpoolReport } from '../types.ts';
import type { KnowledgeDraft, KnowledgeEntry } from '../knowledge.ts';
import type { JobRecord } from '../schedule-types.ts';
import type { JournalEntry, WorkflowRecord } from '../workflow-types.ts';
import type { AttachedPlugin, WatchAppend, WatchCursor, WatchEvent, WatchInboxSize, WatchRecord } from '../watch-types.ts';
import type { ToolSpec } from '../plugin-tools.ts';

/** The version of the promises below. A backend that serves no promise this release knows is refused. */
export const STORE_INTERFACE = 1;

/** What `store.json` holds, or what `BELLWETHER_STORE` names. */
export interface StoreSelection {
  /** The interface version the home was written for. */
  interface: number;
  /** The backend's name, as `src/core/store/<backend>` names it. */
  backend: string;
  /** That backend's own layout version. */
  format: number;
}

/** The backend and format this release serves, and writes into a home that records neither. */
export const FILES_SELECTION: StoreSelection = { interface: STORE_INTERFACE, backend: 'files', format: 1 };

/** The backends this release serves, with the format of each. */
export const KNOWN_BACKENDS: ReadonlyMap<string, number> = new Map([['files', FILES_SELECTION.format]]);

/**
 * Where a reader stands in a parent's reports. A backend names the position:
 * backend 1 counts bytes and the UTF-16 units an older daemon read, and
 * backend 2 counts journal rows. The daemon only carries it back.
 */
export interface SpoolCursor {
  /** Bytes behind the position, the unit of a spool's size on disk. */
  bytes: number;
  /** UTF-16 code units behind the position, the unit of `ParentRecord.spoolOffset`. */
  units: number;
}

/** What a topology flush reads: the changes since a sequence number, and the fleet as one read. */
export interface StoreChange {
  seq: number;
  kind: 'parent' | 'child' | 'outbox';
  parentId: string;
  childId?: string;
}

export interface StoreSnapshot {
  /** The sequence number the snapshot stands for. */
  seq: number;
  parents: ParentRecord[];
}

/** What `check()` found, for `bellwether store check` and `doctor`. */
export interface StoreCheck {
  selection: StoreSelection;
  /** What the backend repaired to keep its promises, as lines a person reads. */
  repaired: string[];
}

/** One named small record: a peer book, an observer, the last prune, what this machine knows of its hosts. */
export type MetaKind = 'peer' | 'observer' | 'prune' | 'relay-hosts' | 'resume';

/** The metadata records the daemon keeps, each kind with the key its one record goes by when it has one. */
export const META_PRUNE_KEY = 'last';
export const META_RELAY_HOSTS_KEY = 'hosts';

export interface MetaRecord<T> {
  key: string;
  value: T;
}

/**
 * A line of a parent's reports that parsed as none, such as the half line an
 * append that stopped partway left (issue #485). It says where the line lies
 * and the fields its text still names, so a person can find the report it held.
 */
export interface UnreadableLine {
  /** Where the line starts, in bytes from the start of the reports. */
  offset: number;
  /** The line's length in bytes, without its newline. */
  length: number;
  childId?: string;
  childName?: string;
  status?: string;
  receipt?: string;
}

/**
 * What one read of a parent's reports found. `reports` are the entries the
 * region held, in arrival order, and `unreadable` the lines that parsed as
 * none, which the watcher logs once each. `cursor` is where the next read begins.
 */
export interface ReportsRead {
  reports: SpoolReport[];
  unreadable: UnreadableLine[];
  cursor: SpoolCursor;
}

export type { ArchiveOptions, ArchivedChild };

/** An event as the daemon hands it to the store: what the plugin said, cleaned, before the store stamps where it stands. */
export type WatchEventDraft = Omit<WatchEvent, 'watchId' | 'ownerId' | 'committedAt' | 'queuedAt' | 'readAt' | 'coalescedInto'> & { committedAt?: string };

/** The committed cursor of a watch, wrapped so a cursor that is itself `null` still reads as committed. */
export interface CommittedCursor {
  cursor: WatchCursor;
}

export interface Store {
  readonly selection: StoreSelection;

  // Registry. One parent record holds its children, so a change to one child
  // rewrites its parent, as the files do today.
  parent(id: string): ParentRecord | undefined;
  parents(): ParentRecord[];
  allParents(): ParentRecord[];
  saveParent(record: ParentRecord): ParentRecord;
  /** Read, change and write one record in a single step, against the record as it stands at the call. */
  mutateParent(id: string, change: (record: ParentRecord) => void): ParentRecord | undefined;
  updateChild(parentId: string, childId: string, change: (child: ChildRecord) => void): ChildRecord | undefined;
  upsertChild(parentId: string, child: ChildRecord): ParentRecord | undefined;
  removeChild(parentId: string, childId: string): ParentRecord | undefined;
  removeParent(parentId: string): boolean;

  // Archive of the children a parent's prune moved out of its record, with the
  // index that answers a resume by name. Backend 1 promises repairability
  // rather than atomicity here: the entry and the index are two files, and
  // `archived` repairs an index that a crash left short.
  archived(parentId: string): ArchivedChild[];
  archivedRecord(parentId: string, childId: string): ChildRecord | undefined;
  findArchived(parentId: string, target: string): ArchivedChild | undefined;
  archiveChild(parentId: string, child: ChildRecord, options: ArchiveOptions): void;
  forgetArchived(parentId: string, childId: string): void;
  expireArchived(parentId: string, now: number): string[];
  removeArchive(parentId: string): void;
  hasArchive(parentId: string): boolean;

  // Knowledge: what an agent leaves behind when the registry forgets it
  // (issue #501). One entry per harness session, written by the daemon and
  // never removed by a prune, so a search can find an agent months after its
  // parent record, its archive and its worktree have gone.
  knowledge(key: string): KnowledgeEntry | undefined;
  knowledgeEntries(): KnowledgeEntry[];
  /** Write one entry, stamping `updatedAt` itself: a caller never writes that field. */
  putKnowledge(entry: KnowledgeDraft): KnowledgeEntry;
  /** Read, change and write one entry in a single step, against the entry as it stands at the call. */
  updateKnowledge(key: string, change: (entry: KnowledgeEntry) => void): KnowledgeEntry | undefined;
  removeKnowledge(key: string): boolean;

  // Schedules (docs/design/scheduled-spawns.md). One record per job, which
  // src/core/schedules.ts is the one caller that writes.
  job(id: string): JobRecord | undefined;
  /** Every job on this machine, oldest first. */
  jobs(): JobRecord[];
  putJob(record: JobRecord): JobRecord;
  /** Read, change and write one job in a single step, against the record as it stands at the call. */
  updateJob(id: string, change: (record: JobRecord) => JobRecord): JobRecord | undefined;
  /** Change several jobs in one call, such as the current agent every job of a group holds. A missing id is skipped. */
  updateJobs(ids: readonly string[], change: (record: JobRecord) => JobRecord): JobRecord[];
  removeJob(id: string): boolean;

  // Workflows (docs/design/workflows.md). One record per workflow and its
  // journal, which only grows. src/core/workflows.ts is the one caller that
  // writes them, and the workflow's own parent record goes through the
  // registry calls.
  workflow(id: string): WorkflowRecord | undefined;
  /** Every workflow on this machine, oldest first. */
  workflows(): WorkflowRecord[];
  putWorkflow(record: WorkflowRecord): WorkflowRecord;
  /** Read, change and write one workflow in a single step, against the record as it stands at the call. */
  updateWorkflow(id: string, change: (record: WorkflowRecord) => WorkflowRecord): WorkflowRecord | undefined;
  /** Append one entry to a workflow's journal. An entry a crash left half written reads as nothing, and never joins the next one. */
  appendJournal(id: string, entry: JournalEntry): void;
  /** A workflow's journal, oldest entry first. */
  journal(id: string): JournalEntry[];
  /** Remove a workflow's record and its journal. */
  removeWorkflow(id: string): boolean;

  // Watches (docs/design/watch-plugins.md). One record per watch, and its
  // inbox with the cursor committed beside each event, so a crash leaves both
  // or neither. src/core/watches.ts is the one caller that writes them.
  watch(id: string): WatchRecord | undefined;
  /** Every watch on this machine, or the ones one owner holds. */
  watches(ownerId?: string): WatchRecord[];
  putWatch(record: WatchRecord): WatchRecord;
  /** Read, change and write one watch in a single step, against the record as it stands at the call. */
  updateWatch(id: string, change: (record: WatchRecord) => WatchRecord): WatchRecord | undefined;
  /** Remove a watch with its cursor and its inbox, and answer how many unread events went with it, or undefined when there was none. */
  removeWatch(id: string): number | undefined;
  /**
   * Commit an event and the cursor it carries in one call. A null event
   * commits the cursor alone, and an undefined cursor leaves the committed
   * one as it is. An id the inbox already holds or remembers adds nothing and
   * answers `duplicate`, and an event with a coalesce key supersedes the
   * unread ones that share it.
   */
  appendWatchEvent(watchId: string, event: WatchEventDraft | null, cursor?: WatchCursor): WatchAppend;
  /** The cursor the last commit left, or undefined when nothing has committed one. */
  watchCursor(watchId: string): CommittedCursor | undefined;
  /** An owner's events, oldest commit first within a watch, from every watch it holds or from one. */
  watchEvents(ownerId: string, options?: { watchId?: string; unread?: boolean }): WatchEvent[];
  /** Mark an event held by the harness. */
  markWatchEventQueued(watchId: string, eventId: string, at?: string): boolean;
  /** Mark an event read by the model, which takes it out of the unread count. */
  markWatchEventRead(watchId: string, eventId: string, at?: string): boolean;
  /** The unread count and bytes of one inbox, which back-pressure reads. */
  watchInboxSize(watchId: string): WatchInboxSize;
  /** Drop read and superseded events older than a day, keeping the ids the dedupe needs. */
  pruneWatchEvents(watchId: string, now?: number): void;

  // Attached plugins: one record per grant, which src/core/plugins.ts writes.
  // The token stays with the service and the person; the record keeps its hash.
  plugin(name: string): AttachedPlugin | undefined;
  plugins(): AttachedPlugin[];
  putPlugin(record: AttachedPlugin): AttachedPlugin;
  /** Read, change and write one record in a single step, against the record as it stands at the call. */
  updatePlugin(name: string, change: (record: AttachedPlugin) => AttachedPlugin): AttachedPlugin | undefined;
  removePlugin(name: string): boolean;
  /** The tools an attached plugin declared last, by their part after its namespace. */
  pluginTools(name: string): Record<string, ToolSpec>;

  // Outbox: one pending entry per child, where a newer state replaces an older
  // unread one, and a read receipt kept beside it.
  outbox(parentId: string): OutboxEntry[];
  /**
   * Offer an entry, and answer it with the older unread entries it superseded, which a client holding one drops.
   * An idle offer for a turn the outbox already took answers with that entry and `duplicate`, and changes nothing.
   */
  offerOutbox(parentId: string, entry: Omit<OutboxEntry, 'receipt' | 'read'>): { entry: OutboxEntry; superseded: OutboxEntry[]; duplicate?: true };
  /** Put an entry back with the receipt it already carries, once, for a caller that holds no working copy. */
  addOutbox(parentId: string, entry: OutboxEntry): void;
  /** Write the outbox back as the store holds it, which creates an empty one when nothing wrote it yet. */
  saveOutbox(parentId: string): void;
  /** Settle every unread entry a newer child state has made stale, and answer them. */
  settleOutbox(parentId: string, children: readonly ChildRecord[]): OutboxEntry[];
  markOutboxRead(parentId: string, receipt: string, at?: string): boolean;
  dropOutbox(parentId: string, childId: string): boolean;
  /**
   * Give every entry of one child to another in one write, for two records of
   * one child that became one. An unread idle entry for a turn the other child's
   * entries already tell is settled as superseded.
   */
  readdressOutbox(parentId: string, childId: string, to: { id: string; name: string }): void;
  pruneOutbox(parentId: string, now?: number): void;
  outboxIds(): string[];
  hasOutbox(parentId: string): boolean;
  removeOutbox(parentId: string): boolean;
  /** When the outbox last changed, which the prune reads to keep a fresh one. */
  outboxChangedAt(parentId: string): number | undefined;

  // Reports: a child's report kept once, in arrival order, and read forward
  // from a cursor. A report that carries a receipt applies once.
  appendReport(report: Omit<SpoolReport, 'at' | 'seq'> & { at?: string; seq?: number }): { report: SpoolReport; duplicate: boolean };
  reportsSince(parentId: string, cursor: SpoolCursor): ReportsRead | undefined;
  /** The position the parent record holds, which a watcher resumes from. */
  reportCursor(parentId: string): SpoolCursor;
  markReportsRead(parentId: string, cursor: SpoolCursor): void;
  hasReport(parentId: string, receipt: string): boolean;
  reportIds(): string[];
  /** Whether a parent has a spool at all, which the prune reads without opening one. */
  hasReports(parentId: string): boolean;
  removeReports(parentId: string): boolean;
  reportsChangedAt(parentId: string): number | undefined;
  /** Whether the spool holds more than the record has read, as the prune reads it. */
  unreadReports(parentId: string, record: ParentRecord): boolean;

  // Relay: this machine's records for children of parents elsewhere, the
  // child list each parent's daemon last sent, and the reports waiting for
  // those parents.
  relayRecord(childId: string): RelayRecord | undefined;
  relayRecords(): RelayRecord[];
  saveRelayRecord(record: RelayRecord): RelayRecord;
  /** Read, change and write one relay record in a single step, against the record as it stands at the call. */
  updateRelayRecord(childId: string, change: (record: RelayRecord) => void): RelayRecord | undefined;
  removeRelayRecord(childId: string): void;
  /** Whether a relay record exists, as the prune reads it without opening one. */
  hasRelayRecord(childId: string): boolean;
  relayParentList(parentId: string): RelayParentList | undefined;
  relayParentLists(): RelayParentList[];
  saveRelayParentList(list: RelayParentList): RelayParentList;
  removeRelayParentList(parentId: string): void;
  forwards(): ForwardEntry[];
  saveForward(entry: ForwardEntry): void;
  removeForward(receipt: string): void;

  // Topology. A backend records each change it commits, so a flush reads what
  // changed rather than the whole fleet.
  changesSince(seq: number): StoreChange[] | undefined;
  snapshot(): StoreSnapshot;
  /** Hear each change where it commits, which the daemon's topology stream reads. */
  onChange(listener: () => void): () => void;

  // Metadata: a small named record, such as a peer book, an observer, the last prune or the relay memory.
  meta<T>(kind: MetaKind, key: string): T | undefined;
  putMeta(kind: MetaKind, key: string, value: unknown): void;
  listMeta<T>(kind: MetaKind): MetaRecord<T>[];
  removeMeta(kind: MetaKind, key: string): boolean;

  // Lifecycle.
  close(): void;
  check(): StoreCheck;
}
