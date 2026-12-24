// State hygiene: the daemon removes the state that no live session needs, so
// the Bellwether home does not grow with every session that ever said hello.
//
// Two named rules decide what goes, and both are pure: `parentVerdict` for a
// parent record, `childFileVerdict` for a brief or an MCP configuration. Each
// keeps anything a live session could still read, and says why. `pruneState`
// gathers the facts from the home, applies the rules and removes what they
// condemn, along with the parent's outbox and spool. `rotateLogs` caps each
// append-only log. The daemon runs both from the idle tick it already has,
// once at start and then hourly, and records the outcome for `doctor`.
import fs from 'node:fs';
import path from 'node:path';
import { keepsBriefs } from './brief-history.ts';
import { childLockHeld } from './child-lock.ts';
import { archiveChild, archivedChildren, expireArchived, removeArchive } from './exited.ts';
import { freeHeldChild } from './free.ts';
import { Outbox } from './outbox.ts';
import { bellwetherHome, claudeSettingsDir, hygienePath, mcpDir, promptPath, promptsDir } from './paths.ts';
import { listParents, saveParent } from './registry.ts';
import { hasRelayRecord } from './relay-records.ts';
import { store } from './store/index.ts';
import { compactOrphaned, compactPhase, compactStalled, restartOrphaned, restartPhase, restartStalled, teleportOrphaned, teleportPhase, teleportStalled, type CompactGaveUp } from './requests.ts';
import { retirementGivenUp, retirementPending } from './retire.ts';
import { holderOf, sessionOf } from './holder.ts';
import type { ChildRecord, ParentRecord } from './types.ts';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * How long a parent record with children waits after its last change. The
 * record is how a resumed session finds its children, and how a child that
 * exited can be resumed by name, so it outlives a weekend. It matches the age
 * at which a brief was already pruned.
 */
export const PARENT_WITH_CHILDREN_IDLE_MS = 7 * DAY_MS;

/**
 * How long a parent record that never had a child waits. Such a record holds
 * only the session's identity, which the session's next hello writes again, so
 * removing it loses nothing. The hour covers a session between two hand-overs.
 */
export const CHILDLESS_PARENT_IDLE_MS = HOUR_MS;

/**
 * How long a brief or an MCP configuration that no record names waits. A spawn
 * can write the file a moment before its record, and a relay child's file has
 * a relay record instead, so only an unclaimed file this old is an orphan.
 */
export const ORPHAN_FILE_GRACE_MS = HOUR_MS;

/**
 * How long an exited child stays in its parent's record before the prune
 * archives it (issue #447). The hour covers the event that carries the exit
 * and the decisions left on the child, and the drain of the machine it ran on.
 */
export const EXITED_CHILD_GRACE_MS = HOUR_MS;

/**
 * The facts the child rule reads. A child with a request, a retirement, a
 * held pane, an unread event or a far machine not yet drained is still
 * something a session acts on, so the prune leaves it where it is.
 */
export interface ChildFacts {
  /** When nothing on the child still waits on a session: no retirement, no request, no crossing, no pane it waits on. */
  waits: boolean;
  /** When this machine last drained the far machine the child ran on. Zero when there was none, or when the child ran here. */
  drainedAt: number;
  /** Whether the parent's outbox holds an entry about the child that no delivery reached. */
  unread: boolean;
  /** Whether a child lock is held, by a resume, a restart, a move or a retirement. */
  locked: boolean;
  /** How many children the child's own registry holds that still run. Archiving it would lose their one link to a resume. */
  children?: number;
}

/**
 * The rule for a child in a parent record. A child that has not exited, that
 * something still waits on, or that exited less than the grace ago stays. An
 * exited child whose far machine has not been drained since it exited stays
 * too, so the report it wrote last is collected before the link may close.
 * Otherwise the prune archives it: its whole record moves under the parent's
 * own directory, where a resume by name still finds it (issue #447).
 */
export function childVerdict(child: ChildRecord, facts: ChildFacts, now: number): Verdict {
  if (!child.exitedAt) return { prune: false, reason: 'it is running' };
  if (facts.locked) return { prune: false, reason: 'a call holds its lock' };
  if (facts.waits) return { prune: false, reason: 'a retirement, a request or a crossing on it has not settled' };
  if (facts.unread) return { prune: false, reason: 'the parent has an event about it that no delivery reached' };
  if (facts.children) return { prune: false, reason: `it holds ${facts.children} child${facts.children === 1 ? '' : 'ren'} that still run, and archiving it would leave them with no parent to resume` };
  const exited = Date.parse(child.exitedAt);
  if (!Number.isFinite(exited) || now - exited < EXITED_CHILD_GRACE_MS) return { prune: false, reason: `it exited ${duration(now - exited)}, under the ${duration(EXITED_CHILD_GRACE_MS)} its record stays` };
  const host = child.host ?? 'local';
  if (host !== 'local' && facts.drainedAt < exited) return { prune: false, reason: `machine ${host} has not been drained since it exited, and may hold its last report` };
  return { prune: true, reason: `it exited ${duration(now - exited)} ago, and nothing here waits on it` };
}

/** How often the daemon prunes while it runs. */
export const PRUNE_EVERY_MS = HOUR_MS;

/**
 * How long a daemon waits after it starts before its first prune. A session
 * counts as connected once it says hello, and after a hand-over every session
 * says hello again within seconds.
 */
export const PRUNE_DELAY_MS = 60_000;

/** The size at which an append-only log moves to `<name>.1`, replacing the older copy there. */
export const LOG_MAX_BYTES = 1024 * 1024;

/**
 * The append-only logs under the home that `rotateLogs` caps. `daemon.log`
 * takes every daemon's stderr, and the daemon appends its own lines by path,
 * so the lines after a rotation land in the file a person reads (issue #427).
 * `adapter.log` holds what the adapters would otherwise print, which in a pi
 * session is the terminal the interface draws on (issue #634).
 */
export const ROTATED_LOGS = ['daemon.log', 'adapter.log', 'retire.log', 'move.log', 'restart.log'] as const;

export interface Verdict {
  prune: boolean;
  reason: string;
}

/** What the home says about one parent, gathered by `parentFacts`. */
export interface ParentFacts {
  record: ParentRecord;
  /** Whether a session of this parent is connected to the daemon now. */
  connected: boolean;
  /** Outbox entries no delivery has reached. */
  unread: number;
  /** Whether a child appended a report to the spool that the parent has not read. */
  spoolUnread: boolean;
  /** Whether a scheduled job that has not ended reads this record, as its owner or the holder of its agent (issue #809). */
  jobHeld?: boolean;
  /** Whether the parent's archive still holds a child in the week it keeps one (issue #447). */
  archived?: boolean;
}

/** Each condition that makes a parent record live, with the reason it gives. */
function liveReason(facts: ParentFacts): string | undefined {
  const { record } = facts;
  // A workflow's record has no session to go quiet: src/core/workflows.ts ends it with its workflow, and the session-idle prune never removes it.
  if (holderOf(record).kind === 'workflow') return 'a workflow holds it, and the record goes when the workflow ends';
  if (facts.connected) return 'its session is connected';
  if (facts.jobHeld) return 'a scheduled job reads it';
  const live = record.children.filter((child) => !child.exitedAt).length;
  if (live) return `${live} child${live === 1 ? '' : 'ren'} still running`;
  if (facts.unread) return `${facts.unread} unread event${facts.unread === 1 ? '' : 's'}`;
  if (facts.spoolUnread) return 'an unread report in its spool';
  if (record.restartRequestedAt) return 'a restart it asked for';
  if (record.children.some((child) => child.retireIntent && !child.retiredAt)) return 'a retirement in progress';
  return undefined;
}

/** The newest moment the record shows activity: its last write, or a child's last change. */
function lastActivity(record: ParentRecord): number {
  const times = [record.updatedAt, ...record.children.flatMap((child) => [child.exitedAt, child.statusChangedAt, child.lastBusyAt, child.retiredAt])];
  return Math.max(...times.map((at) => (at ? Date.parse(at) : Number.NaN)).filter((at) => Number.isFinite(at)), 0);
}

/**
 * The rule for a parent record. Never prune a record whose session is
 * connected, whose child still runs, whose outbox or spool holds something
 * unread, or that waits on a restart or a retirement. Otherwise prune it once
 * it has been quiet for its period: an hour for a record that never had a
 * child, a week for one that did.
 */
export function parentVerdict(facts: ParentFacts, now: number): Verdict {
  const live = liveReason(facts);
  if (live) return { prune: false, reason: live };
  // A record whose children all moved to its archive had children, so it keeps the week a person's resume by name relies on (issue #447).
  const hadChildren = facts.record.children.length > 0 || Boolean(facts.archived);
  const period = hadChildren ? PARENT_WITH_CHILDREN_IDLE_MS : CHILDLESS_PARENT_IDLE_MS;
  const quiet = now - lastActivity(facts.record);
  const kind = hadChildren ? 'with exited children' : 'with no child';
  if (quiet < period) return { prune: false, reason: `quiet for ${duration(quiet)}, under the ${duration(period)} a record ${kind} keeps` };
  return { prune: true, reason: `quiet for ${duration(quiet)}, with nothing live or unread` };
}

/** What the home says about one child's brief or MCP configuration. */
export interface ChildFileFacts {
  childId: string;
  /** The file's last change. */
  mtimeMs: number;
  /** Some parent record lists the child, and it has not exited. */
  live: boolean;
  /** Some parent record lists the child. */
  known: boolean;
  /** This machine carries the child's reports for a parent on another machine. */
  relayed: boolean;
  /** For a brief: the child's record shows no proof that it read its newest one. */
  unread?: boolean;
}

/**
 * The rule for a child's brief or MCP configuration. Keep the file of a child
 * that runs, and of a child this machine relays for another machine, whose
 * cleanup belongs to `relay-cleanup`. Remove the file of a child that exited
 * or whose record is gone. A file no record names waits an hour first, because
 * a spawn writes it beside a record that may not be saved yet.
 */
export function childFileVerdict(facts: ChildFileFacts, now: number): Verdict {
  if (facts.live) return { prune: false, reason: 'its child is running' };
  if (facts.relayed) return { prune: false, reason: 'its child runs here for a parent on another machine' };
  if (facts.unread) return { prune: false, reason: 'its child exited before anything showed it read its newest brief, which a resume hands over' };
  if (facts.known) return { prune: true, reason: 'its child exited' };
  const age = now - facts.mtimeMs;
  if (age < ORPHAN_FILE_GRACE_MS) return { prune: false, reason: `no record names its child yet, and it is ${duration(age)} old` };
  return { prune: true, reason: 'no record names its child' };
}

function duration(ms: number): string {
  if (ms >= DAY_MS) return `${Math.round(ms / DAY_MS)} d`;
  if (ms >= HOUR_MS) return `${Math.round(ms / HOUR_MS)} h`;
  return `${Math.max(0, Math.round(ms / 60_000))} min`;
}

function removeOwnedFile(file: string): boolean {
  try {
    fs.rmSync(file);
    return true;
  } catch {
    return false;
  }
}

function names(dir: string, extension: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(extension))
      .map((name) => name.slice(0, -extension.length));
  } catch {
    return [];
  }
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function mtime(file: string): number | undefined {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

/** The facts for one parent record, read from its outbox and spool. */
export function parentFacts(record: ParentRecord, connected: ReadonlySet<string>): ParentFacts {
  return {
    record,
    connected: connected.has(record.id),
    unread: Outbox.load(record.id).pending().length,
    spoolUnread: store().unreadReports(record.id, record),
    archived: store().hasArchive(record.id),
    jobHeld: store().jobs().some((job) => job.state !== 'ended' && (job.owner === record.id || job.current?.holder === record.id || (job.current?.root === true && job.current.childId === record.id))),
  };
}

/**
 * Whether something on an exited child still waits on a session or a daemon:
 * a retirement it asked for, a restart or a teleport it or its parent
 * requested, a crossing under way, or a pane its session left for a resume
 * (issues #419, #420). Such a child keeps its record, because the act that
 * ends what waits finds the child there.
 */
export function waitsOnChild(child: ChildRecord, now: number): boolean {
  if (retirementPending(child)) return true;
  if (['requested', 'waiting', 'acted', 'in-doubt'].includes(restartPhase(child))) return true;
  if (['requested', 'waiting', 'acted', 'in-doubt'].includes(teleportPhase(child))) return true;
  if (child.moving && Date.parse(child.moving.until) > now) return true;
  if (child.crossingFailed) return true;
  return Boolean(child.awaitsResume);
}

/**
 * What earlier daemons recorded about each far machine: when they last drained
 * it, and why a connection stopped. The daemon's live connections answer from
 * their own state; this is the fallback for a doctor or a CLI with no daemon.
 */
export function readRelayMemory(): Record<string, { lastDrainAt?: string }> {
  const parsed = store().meta<unknown>('relay-hosts', 'hosts');
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, { lastDrainAt?: string }>) : {};
}

/** When this machine last drained `host`, by what its daemon recorded. */
export function lastDrained(host: string, memory: Record<string, { lastDrainAt?: string }>): number {
  return Date.parse(memory[host]?.lastDrainAt ?? '') || 0;
}

/** Every child file under the home, as its directory, extension and child id. */
const CHILD_FILES = [
  { kind: 'brief', dir: promptsDir, extension: '.md' },
  { kind: 'mcp', dir: mcpDir, extension: '.json' },
  // A Claude Code child's settings, with its Notification hook, go with its MCP configuration.
  { kind: 'mcp', dir: claudeSettingsDir, extension: '.json' },
] as const;

/**
 * The facts for each brief and MCP configuration under the home. A child the
 * parent archived is still known: its brief that nothing showed it read stays
 * with its archive entry, for the resume that may still hand it over
 * (issue #447).
 */
export function childFileFacts(parents: readonly ParentRecord[], now = Date.now()): { kind: 'brief' | 'mcp'; file: string; facts: ChildFileFacts }[] {
  const children = parents.flatMap((parent) => parent.children);
  const live = new Set(children.filter((child) => !child.exitedAt).map((child) => child.id));
  const known = new Set(children.map((child) => child.id));
  const unread = new Set(children.filter((child) => keepsBriefs(child)).map((child) => child.id));
  for (const parent of parents) {
    for (const entry of archivedChildren(parent.id, now)) {
      known.add(entry.id);
      if (entry.unreadBrief) unread.add(entry.id);
    }
  }
  const out: { kind: 'brief' | 'mcp'; file: string; facts: ChildFileFacts }[] = [];
  for (const { kind, dir, extension } of CHILD_FILES) {
    for (const name of names(dir(), extension)) {
      // A resume's brief is `<child id>-<n>.md`, beside the spawn's `<child id>.md`.
      const numbered = kind === 'brief' && !known.has(name) ? /^(.+)-\d+$/.exec(name)?.[1] : undefined;
      const childId = numbered ?? name;
      const file = path.join(dir(), `${name}${extension}`);
      const mtimeMs = mtime(file);
      if (mtimeMs === undefined) continue;
      out.push({ kind, file, facts: { childId, mtimeMs, live: live.has(childId), known: known.has(childId), relayed: hasRelayRecord(childId), ...(kind === 'brief' ? { unread: unread.has(childId) } : {}) } });
    }
  }
  return out;
}

/** What one prune found and removed. */
export interface PruneSummary {
  at: string;
  parents: { total: number; removed: number };
  briefs: { total: number; removed: number };
  mcpConfigs: { total: number; removed: number };
  /** Outbox and spool files removed with their parent, or found with no parent and nothing unread. */
  outboxes: { total: number; removed: number };
  spools: { total: number; removed: number };
  /** Archived children removed once their week passed, and with the parent records that held them. A summary an older daemon wrote leaves this out. */
  archived?: { removed: number };
  /** Requests the pass gave up because no session that could end one was connected (issue #338). */
  givenUp: number;
  rotated: string[];
}

export { hygienePath };

export function readLastPrune(): PruneSummary | undefined {
  return store().meta<PruneSummary>('prune', 'last');
}

export interface PruneOptions {
  /** The parents with a session connected to the daemon now. */
  connected: ReadonlySet<string>;
  now: number;
  /** List what would go and remove nothing. */
  dryRun?: boolean;
  /**
   * When this machine last drained the far machine a child ran on. The daemon
   * answers from its live connections; a caller with none falls back to what
   * earlier daemons kept on disk.
   */
  drainedAt?: (host: string) => number;
  log?: (message: string) => void;
}

/**
 * A child record written before briefs were numbered names none, and its
 * spawn's brief, when it is still on disk, counts as number 1 (see
 * `briefsOf`). The archive records whether that brief went unread, because
 * nothing else on the child outlives the record that would answer later.
 */
function withLegacyBrief(child: ChildRecord): ChildRecord {
  if (child.briefs?.length) return child;
  const legacy = promptPath(child.id);
  return fs.existsSync(legacy) ? { ...child, briefs: [{ n: 1, file: legacy, at: child.startedAt }] } : child;
}

export interface ArchiveStep {
  now: number;
  dryRun: boolean;
  /** When this machine last drained a far machine. */
  drainedAt: (host: string) => number;
}

/**
 * Move every exited child of one kept parent, whose grace has passed and that
 * nothing waits on, out of the record and into the parent's archive in one
 * step (issue #447). The child lock goes before the archive write, so a resume
 * that starts a moment later either finds the child in the record or takes the
 * lock on an archive entry it has not read yet, never both. Returns the lines
 * for the prune log; the record is saved once, whatever it held.
 */
function archiveSettledChildren(record: ParentRecord, step: ArchiveStep): string[] {
  const { now, dryRun } = step;
  const unread = new Set(Outbox.load(record.id).pending().map((entry) => entry.childId));
  const drains = new Map<string, number>();
  const drainOf = (host: string): number => {
    if (host === 'local') return 0;
    let drained = drains.get(host);
    if (drained === undefined) {
      drained = step.drainedAt(host);
      drains.set(host, drained);
    }
    return drained;
  };
  const running = runningChildrenByOwner();
  const leaving = record.children.flatMap((child) => {
    const verdict = childVerdict(child, { waits: waitsOnChild(child, now), drainedAt: drainOf(child.host ?? 'local'), unread: unread.has(child.id), locked: childLockHeld(child.id, now), children: runningChildrenOf(child, running) }, now);
    return verdict.prune ? [{ child, reason: verdict.reason }] : [];
  });
  if (!leaving.length) return [];
  const lines = leaving.map(({ child, reason }) => `prune: child ${child.name} (child ${child.id} of ${record.id}): archived, because ${reason}; a resume by name finds it for a week`);
  if (dryRun) return lines;
  const ids = new Set(leaving.map(({ child }) => child.id));
  for (const { child } of leaving) archiveChild(record.id, child, { unreadBrief: keepsBriefs(withLegacyBrief(child)) });
  record.children = record.children.filter((child) => !ids.has(child.id));
  saveParent(record);
  return lines;
}

/** Why the prune gives up a restart or a teleport whose service has gone (issue #338). */
function orphanReason(what: 'restart' | 'teleport' | 'compact', until: string): string {
  const act = what === 'restart' ? 'act on it' : what === 'compact' ? 'compact the session' : 'carry it out';
  return `no session that could run it was connected once it outlived its bound ${until}, so nothing would ever ${act}.`;
}

/** Why the pass gives a compaction up. One the act already took may have compacted the session, so its result is unknown. */
function orphanedCompact(holder: Parameters<typeof compactPhase>[0], until: string): CompactGaveUp {
  if (compactPhase(holder) !== 'acted') return { outcome: 'not-run', reason: orphanReason('compact', until) };
  return { outcome: 'unknown', reason: `the act that asked the session to compact outlived its bound ${until}, and no session was connected to hear how it ended.` };
}

/**
 * End every request on a record whose parent has no session connected and whose
 * bound passed (issue #338). The parent's service is what arms, acts on and ends
 * each of them, so with no service nothing would ever end one: it would keep the
 * record from ever being pruned, and doctor would fail it forever. A request
 * whose owner is a daemon or the relay link stays, because a session ending
 * does not stop it. The transitions change the record in memory, and the caller
 * saves it. A dry run reads the outcome from that copy and writes nothing.
 */
function giveUpOrphaned(record: ParentRecord, now: number, dryRun: boolean): string[] {
  const lines: string[] = [];
  const at = new Date(now).toISOString();
  const own = restartOrphaned(record, now);
  if (own) {
    const reason = orphanReason('restart', own);
    restartStalled(record, reason, at);
    lines.push(`prune: restart of session ${record.id}: gave it up, because ${reason}`);
  }
  const ownCompact = compactOrphaned(record, now);
  if (ownCompact) {
    const gaveUp = orphanedCompact(record, ownCompact);
    compactStalled(record, gaveUp, undefined, at);
    lines.push(`prune: compaction of session ${record.id}: gave it up, because ${gaveUp.reason}`);
  }
  for (const child of record.children) {
    const who = `${child.name} (child ${child.id} of ${record.id})`;
    const restart = restartOrphaned(child, now);
    if (restart) {
      const reason = orphanReason('restart', restart);
      restartStalled(child, reason, at);
      lines.push(`prune: restart of ${who}: gave it up, because ${reason}`);
    }
    const compact = compactOrphaned(child, now);
    if (compact) {
      const gaveUp = orphanedCompact(child, compact);
      compactStalled(child, gaveUp, undefined, at);
      lines.push(`prune: compaction of ${who}: gave it up, because ${gaveUp.reason}`);
    }
    const teleport = teleportOrphaned(child, now);
    if (teleport) {
      const reason = orphanReason('teleport', teleport);
      teleportStalled(child, reason, child.teleportRequest?.wait?.paneId, at);
      lines.push(`prune: teleport of ${who}: gave it up, because ${reason}`);
    }
    const retirement = retirementGivenUp(record.id, child, now, { recordOutcome: !dryRun });
    if (retirement) lines.push(`prune: retirement of ${who}: gave it up, because ${retirement}`);
  }
  return lines;
}

/**
 * How many children each session's own registry holds that still run, keyed by
 * every address that session answers to. One read of the registry answers it
 * for every child the prune judges, rather than one read per child.
 */
function runningChildrenByOwner(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const record of listParents()) {
    const live = record.children.filter((each) => !each.exitedAt).length;
    for (const key of [record.id, record.childId, record.peerAddress, sessionOf(record)?.session]) if (key) counts.set(key, live);
  }
  return counts;
}

/** How many children the child's own registry holds that still run (issue #447's child rule, extended). */
function runningChildrenOf(child: ChildRecord, running: Map<string, number>): number {
  for (const key of [child.id, child.session?.value]) {
    const count = key ? running.get(key) : undefined;
    if (count !== undefined) return count;
  }
  return 0;
}

/**
 * Free the children a parent record still holds, before the prune removes it.
 * The record's session is not connected, so no one can say what becomes of
 * them: leaving them would drop records that point at a parent that is gone,
 * and a child that still reported would have nobody left. Each freeing goes
 * through the path agent_free takes, so both peer books and the history are
 * written the same way. A child that cannot be freed here keeps its parent
 * record, and the line says why.
 */
async function freeChildrenForRemoval(record: ParentRecord, options: PruneOptions): Promise<{ ok: true } | { ok: false; reason: string }> {
  for (const child of [...record.children]) {
    try {
      await freeHeldChild(
        { notice: false, ...(options.log ? { log: options.log } : {}) },
        record.id,
        child.id,
        'its parent record went with no session left to say what became of it',
        record.childId,
        child.exitedAt ? { exited: true } : {},
      );
    } catch (error) {
      return { ok: false, reason: `its child ${child.name} (${child.id}) could not be freed: ${(error as Error).message.replace(/\.$/, '')}` };
    }
  }
  return { ok: true };
}

/**
 * Remove every parent record the rule condemns, with its outbox and spool,
 * then every brief and MCP configuration whose child is gone, then each
 * outbox and spool file that no record owns and that holds nothing unread.
 * Each child record still in a removed parent goes through the freeing the
 * child lock protects, so one awaiting lock lets a client call run between
 * two records, never inside one.
 */
export async function pruneState(options: PruneOptions): Promise<PruneSummary> {
  const { now, log = () => {} } = options;
  const parents = listParents();
  // The daemon's live connections answer for each machine it holds open; a doctor or a CLI reads what earlier daemons kept.
  const memory = options.drainedAt ? undefined : readRelayMemory();
  const drainedAt = options.drainedAt ?? ((host: string): number => lastDrained(host, memory ?? {}));
  const kept: ParentRecord[] = [];
  let parentsRemoved = 0;
  let archivedRemoved = 0;
  // The archive's week ends before a record's verdict reads it, so a record whose last archived child went is judged as the childless record it now is.
  if (!options.dryRun) {
    for (const record of parents) {
      for (const id of expireArchived(record.id, now)) {
        archivedRemoved += 1;
        log(`prune: archived child ${id} of parent ${record.id}: it has been archived for a week`);
      }
    }
  }
  let outboxesRemoved = 0;
  let spoolsRemoved = 0;
  let givenUp = 0;
  for (const record of parents) {
    // A request no session can end goes first: it neither holds the record nor fails doctor forever.
    if (!options.connected.has(record.id)) {
      const lines = giveUpOrphaned(record, now, Boolean(options.dryRun));
      if (lines.length) {
        for (const line of lines) log(line);
        givenUp += lines.length;
        if (!options.dryRun) saveParent(record);
      }
    }
    const verdict = parentVerdict(parentFacts(record, options.connected), now);
    if (!verdict.prune) {
      kept.push(record);
      for (const line of archiveSettledChildren(record, { now, dryRun: Boolean(options.dryRun), drainedAt })) log(line);
      continue;
    }
    // A child record never leaves with its parent: every one still here is
    // freed first, so nothing points at a record that is gone. A dry run
    // names what it would free.
    if (record.children.length) {
      if (options.dryRun) {
        for (const child of record.children) log(`prune: child ${child.name} of parent ${record.id}: would be freed, because the record it points at goes and no session of it is left`);
      } else {
        const freed = await freeChildrenForRemoval(record, options);
        if (!freed.ok) {
          log(`prune: parent ${record.id}: kept, because ${freed.reason}`);
          kept.push(record);
          continue;
        }
      }
    }
    if (options.dryRun || store().removeParent(record.id)) parentsRemoved += 1;
    if (options.dryRun ? store().hasOutbox(record.id) : store().removeOutbox(record.id)) outboxesRemoved += 1;
    if (options.dryRun ? store().hasReports(record.id) : store().removeReports(record.id)) spoolsRemoved += 1;
    if (!options.dryRun) removeArchive(record.id);
    log(`prune: parent ${record.id}: ${verdict.reason}`);
  }

  const files = childFileFacts(kept, now);
  let briefsRemoved = 0;
  let mcpRemoved = 0;
  for (const { kind, file, facts } of files) {
    const verdict = childFileVerdict(facts, now);
    // A brief and an MCP configuration are files the store does not own: the
    // harness opens them at its own start, so the prune removes them itself.
    if (!verdict.prune || !(options.dryRun ? fs.existsSync(file) : removeOwnedFile(file))) continue;
    if (kind === 'brief') briefsRemoved += 1;
    else mcpRemoved += 1;
    log(`prune: ${kind === 'brief' ? 'brief' : 'MCP configuration'} of child ${facts.childId}: ${verdict.reason}`);
  }

  // An outbox or spool whose parent record is gone, from a removal by hand or an older daemon.
  const owners = new Set(kept.map((record) => record.id));
  const removedIds = new Set(parents.filter((record) => !owners.has(record.id)).map((record) => record.id));
  for (const id of store().outboxIds()) {
    if (owners.has(id) || removedIds.has(id)) continue;
    if (Outbox.load(id).pending().length || now - (store().outboxChangedAt(id) ?? now) < DAY_MS) continue;
    if (options.dryRun ? store().hasOutbox(id) : store().removeOutbox(id)) {
      outboxesRemoved += 1;
      log(`prune: outbox ${id}: no parent record, nothing unread`);
    }
  }
  for (const id of store().reportIds()) {
    if (owners.has(id) || removedIds.has(id)) continue;
    if (now - (store().reportsChangedAt(id) ?? now) < DAY_MS) continue;
    if (options.dryRun ? store().hasReports(id) : store().removeReports(id)) {
      spoolsRemoved += 1;
      log(`prune: spool ${id}: no parent record, untouched for a day`);
    }
  }

  const rotated = options.dryRun ? [] : rotateLogs(now);
  for (const name of rotated) log(`prune: ${name} passed ${LOG_MAX_BYTES} bytes, so its older lines moved to ${name}.1`);
  const summary: PruneSummary = {
    at: new Date(now).toISOString(),
    parents: { total: parents.length, removed: parentsRemoved },
    archived: { removed: archivedRemoved },
    briefs: { total: files.filter((entry) => entry.kind === 'brief').length, removed: briefsRemoved },
    mcpConfigs: { total: files.filter((entry) => entry.kind === 'mcp').length, removed: mcpRemoved },
    outboxes: { total: store().outboxIds().length + (options.dryRun ? 0 : outboxesRemoved), removed: outboxesRemoved },
    spools: { total: store().reportIds().length + (options.dryRun ? 0 : spoolsRemoved), removed: spoolsRemoved },
    givenUp,
    rotated,
  };
  if (!options.dryRun) store().putMeta('prune', 'last', summary);
  return summary;
}

/**
 * Move each append-only log that passed `LOG_MAX_BYTES` to `<name>.1`,
 * replacing the older copy there, and start the log again with one line that
 * says where its older lines went. A log keeps at most twice the cap.
 */
export function rotateLogs(now: number, maxBytes = LOG_MAX_BYTES): string[] {
  const rotated: string[] = [];
  for (const name of ROTATED_LOGS) {
    const file = path.join(bellwetherHome(), name);
    if (fileSize(file) < maxBytes) continue;
    try {
      fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, `${JSON.stringify({ at: new Date(now).toISOString(), rotated: `the lines before this one are in ${name}.1` })}\n`);
      rotated.push(name);
    } catch {
      // Another writer moved it first; the next prune looks again.
    }
  }
  return rotated;
}

/** What `doctor` says about the home's size, from the files alone. */
export function describeState(options: { connected: ReadonlySet<string>; now: number; connectedUnknown?: boolean }): string[] {
  const parents = listParents();
  const verdicts = parents.map((record) => parentVerdict(parentFacts(record, options.connected), options.now));
  const archived = parents.reduce((count, record) => count + archivedChildren(record.id, options.now).length, 0);
  const stale = verdicts.filter((verdict) => verdict.prune).length;
  const files = childFileFacts(parents);
  const orphan = (kind: 'brief' | 'mcp'): string => {
    const own = files.filter((entry) => entry.kind === kind);
    const gone = own.filter((entry) => childFileVerdict(entry.facts, options.now).prune).length;
    return `${own.length}${gone ? ` (${gone} for children that are gone)` : ''}`;
  };
  const logs = ROTATED_LOGS.map((name) => ({ name, size: fileSize(path.join(bellwetherHome(), name)) })).filter((log) => log.size > 0);
  const lines = [
    `info  state: ${parents.length} parent record${parents.length === 1 ? '' : 's'}, ${stale} stale${options.connectedUnknown && stale ? ' (no daemon listed its sessions, so a connected session counts as stale here, and the daemon keeps it)' : ''}; ${orphan('brief')} briefs, ${orphan('mcp')} MCP configurations; ${store().reportIds().length} spool files${archived ? `; ${archived} archived child${archived === 1 ? '' : 'ren'}` : ''}`,
  ];
  if (logs.length) lines.push(`info  logs: ${logs.map((log) => `${log.name} ${Math.ceil(log.size / 1024)} KiB`).join(', ')}, each moved to <name>.1 past ${LOG_MAX_BYTES / 1024 / 1024} MiB`);
  const last = readLastPrune();
  if (!last) lines.push('info  prune: none yet. The daemon prunes a minute after it starts, then every hour while it runs.');
  else {
    const removed = [
      [last.parents.removed, 'parent records'],
      [last.briefs.removed, 'briefs'],
      [last.mcpConfigs.removed, 'MCP configurations'],
      [last.outboxes.removed, 'outbox files'],
      [last.spools.removed, 'spool files'],
    ].filter(([count]) => count) as [number, string][];
    lines.push(`info  prune: last ran ${last.at}, removed ${removed.length || last.archived?.removed ? [...removed.map(([count, what]) => `${count} ${what}`), ...(last.archived?.removed ? [`${last.archived.removed} archived children`] : [])].join(', ') : 'nothing'}${last.givenUp ? `, gave up ${last.givenUp} request${last.givenUp === 1 ? '' : 's'}` : ''}${last.rotated.length ? `, rotated ${last.rotated.join(', ')}` : ''}`);
  }
  return lines;
}
