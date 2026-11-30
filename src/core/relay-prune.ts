// The relay records: what a machine's daemon keeps for a child whose parent
// runs on another machine. A record outlives its parent's connection, because
// this machine never connects there, so a machine that a parent abandons keeps
// one record per child forever. `relayRecordVerdict` decides which of them a
// daemon may remove, and `pruneRelayRecords` removes exactly those, in the pass
// the daemon already runs for the children of a session that is not connected
// (issues #428, #429).
import type { HerdrPane } from './herdr-client.ts';
import { listForwards, listRelayParentLists, listRelayRecords, removeRelayRecord, type RelayRecord } from './relay-records.ts';

/**
 * How long a record waits for a parent's daemon that never said what its
 * registry holds. One hello replaces the wait with a comparison, so this bound
 * covers only a parent that never comes back.
 */
export const RELAY_RECORD_IDLE_MS = 30 * 24 * 60 * 60_000;

/** What this machine can say about one relay record now. */
export interface RelayRecordFacts {
  record: RelayRecord;
  /** The child ids the parent's newest subscribe listed, when its daemon ever sent one. */
  listed?: readonly string[];
  /** When that subscribe arrived. */
  listedAt?: string;
  /** This daemon holds a Bellwether adapter connection under that child id. */
  connected: boolean;
  /**
   * An agent here runs in the pane the record names, on the session it names
   * when it names one, or `undefined` when herdr could not be asked. This is
   * the exact identity a record a parent adopted keeps.
   */
  paneLive: boolean | undefined;
  /**
   * Some herdr agent here runs in the record's directory on its kind, or
   * `undefined` when herdr could not be asked, which is no proof either way.
   * The match is loose on purpose, so it never outranks the parent's own word.
   */
  runningHere: boolean | undefined;
  /** That parent's daemon is subscribed to this machine now. */
  linked: boolean;
  /** A report for this child waits in this machine's relay outbox. */
  forwardWaiting: boolean;
  now: number;
}

export interface RelayRecordVerdict {
  prune: boolean;
  reason: string;
}

/**
 * Whether a relay record may go, and the proof for the log and for doctor.
 * A record goes only when this machine can show that nothing here still needs
 * it: its parent spoke and left the child out, or no parent ever spoke and the
 * record has been idle past the bound with no herdr agent to match it.
 */
export function relayRecordVerdict(facts: RelayRecordFacts): RelayRecordVerdict {
  const record = facts.record;
  // A freed child is no child of its parent's registry: the pair keeps the
  // record for the messages it exchanges over the link, so the parent's list
  // is no proof about it and only the age is.
  if (record.freed) {
    if (facts.linked) return keep('the freed pair still holds the link to this machine');
    return idle(facts, RELAY_RECORD_IDLE_MS, 'the freed pair no longer holds the link to this machine');
  }
  const waiting = record.unforwarded ?? 0;
  if (waiting > 0) return keep(`${waiting} report${waiting === 1 ? '' : 's'} of its own have not reached its parent`);
  if (facts.forwardWaiting) return keep("a report of its own waits in this machine's relay outbox");
  if (record.retireRequest) return keep('a retirement request waits for its parent');
  if (record.teleportRequest) return keep('a teleport request waits for its parent');
  const messages = record.messages?.length ?? 0;
  if (messages > 0) return keep(`${messages} message${messages === 1 ? '' : 's'} from its parent reached its session, and its model read none of them`);
  if (facts.connected) return keep('its adapter is connected to this daemon');
  // A pane and a session named on the record are an exact identity, not a
  // stranger in the same directory: the machine that keeps it needs it to say
  // which child a session it holds now replaces (issue #191).
  if (facts.paneLive === true) return keep('an agent here runs in the pane it names, on the session it names');
  // A record this machine made by adoption names a child id of its own, which
  // its parent's registry may never have carried, so that registry says nothing
  // about it. Its pane decides instead.
  if (record.adopted) {
    if (facts.paneLive === undefined) return keep('herdr could not say whether the agent it claims still runs');
    return idle(facts, RELAY_RECORD_IDLE_MS, 'the agent it claims runs in no pane here');
  }
  if (facts.listed) {
    if (facts.listed.includes(record.childId)) return keep(`the registry of its parent still names it, as of ${facts.listedAt ?? 'its last connection'}`);
    // A parent writes the child's record and registers it here before its next
    // subscribe names it, so a list older than the record says nothing about
    // this one. The comparison only ever keeps a record longer.
    const registered = Date.parse(record.registeredAt);
    const sent = facts.listedAt === undefined ? Number.NaN : Date.parse(facts.listedAt);
    if (Number.isFinite(registered) && Number.isFinite(sent) && registered > sent) return keep(`its parent's list predates the record, which this machine registered at ${record.registeredAt}`);
    // The parent has spoken about its own registry, so a herdr agent that
    // matches this record is a stranger running in the same directory.
    return prune(`the registry of its parent no longer names it, as of ${facts.listedAt ?? 'its last connection'}`);
  }
  if (facts.runningHere === true) return keep('a herdr agent here runs in its directory on its kind');
  if (facts.runningHere === undefined || facts.paneLive === undefined) return keep('herdr could not say whether it still runs here');
  return idle(facts, RELAY_RECORD_IDLE_MS, 'no daemon of its parent ever said what its registry holds');
}

/** A record nobody here needs any more, once it has been idle past `bound`. */
function idle(facts: RelayRecordFacts, bound: number, why: string): RelayRecordVerdict {
  const since = Date.parse(facts.record.lastForwardedAt ?? facts.record.registeredAt);
  if (!Number.isFinite(since)) return keep(`${why}, and its record names no time it was written`);
  const quiet = facts.now - since;
  if (quiet < bound) return keep(`${why}, and it has been quiet for ${span(quiet)} of the ${span(bound)} that keep it`);
  return prune(`${why}, and it has been quiet for ${span(quiet)}`);
}

function keep(reason: string): RelayRecordVerdict {
  return { prune: false, reason };
}

function prune(reason: string): RelayRecordVerdict {
  return { prune: true, reason };
}

/** A span of time in the words a person reads in the log and in doctor. */
function span(ms: number): string {
  const days = Math.floor(ms / (24 * 60 * 60_000));
  if (days >= 1) return `${days} day${days === 1 ? '' : 's'}`;
  const hours = Math.floor(ms / (60 * 60_000));
  if (hours >= 1) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

export interface RelayPruneDeps {
  /** The child ids whose adapter is connected to this daemon now. */
  connected: ReadonlySet<string>;
  /** Every agent this machine's herdr lists now, or undefined when it could not be asked. */
  agents?: readonly HerdrPane[];
  /** Whether a parent's daemon is subscribed to this machine now. */
  linked: (parentId: string) => boolean;
  log?: (message: string) => void;
  now?: () => number;
}

/** One record this pass removed, with the proof that allowed it. */
export interface RelayRemoval {
  childId: string;
  parentId: string;
  proof: string;
}

/**
 * Remove every relay record whose verdict says it is stale, with one log line
 * each naming the child, its parent and the proof. Called from the quiet pass,
 * so a burst of changes costs one read of the records, not one per change.
 */
export function pruneRelayRecords(deps: RelayPruneDeps): RelayRemoval[] {
  const now = (deps.now ?? (() => Date.now()))();
  const lists = new Map(listRelayParentLists().map((list) => [list.parentId, list]));
  const forwarded = new Set(listForwards().map((entry) => entry.childId));
  const removed: RelayRemoval[] = [];
  for (const record of listRelayRecords()) {
    const list = lists.get(record.parentId);
    const verdict = relayRecordVerdict({
      record,
      ...(list ? { listed: list.childIds, listedAt: list.at } : {}),
      connected: deps.connected.has(record.childId),
      paneLive: deps.agents === undefined ? undefined : runsInPane(deps.agents, record),
      runningHere: deps.agents === undefined ? undefined : runsHere(deps.agents, record),
      linked: deps.linked(record.parentId),
      forwardWaiting: forwarded.has(record.childId),
      now,
    });
    if (!verdict.prune) continue;
    removeRelayRecord(record.childId);
    deps.log?.(`relay record ${record.childId} of parent ${record.parentId} removed: ${verdict.reason}`);
    removed.push({ childId: record.childId, parentId: record.parentId, proof: verdict.reason });
  }
  return removed;
}

/**
 * Whether an agent here runs in the pane the record names, on the session it
 * names when it names one. A record with no pane names none, and answers false.
 */
function runsInPane(agents: readonly HerdrPane[], record: RelayRecord): boolean {
  if (!record.paneId) return false;
  return agents.some((pane) => pane.paneId === record.paneId && (record.session === undefined || pane.agentSessionId === record.session));
}

/**
 * Whether some agent here runs in the record's directory on its kind. The
 * match is loose on purpose: a false match keeps a record longer and costs a
 * little tidiness, where a false miss would drop the routing of a running child.
 */
function runsHere(agents: readonly HerdrPane[], record: RelayRecord): boolean {
  if (!record.cwd) return false;
  return agents.some((pane) => pane.agent === record.kind && pane.cwd !== undefined && sameDir(pane.cwd, record.cwd as string));
}

function sameDir(a: string, b: string): boolean {
  const trim = (dir: string): string => (dir.length > 1 ? dir.replace(/\/+$/, '') : dir);
  return trim(a) === trim(b);
}

/**
 * The `bellwether doctor` lines for each record that holds a report this
 * machine never handed over, with its age, so a person sees a parent that owes
 * this machine a read.
 */
export function relayForwardLines(records: RelayRecord[] = listRelayRecords(), now = Date.now()): string[] {
  const lines: string[] = [];
  for (const record of records) {
    const waiting = record.unforwarded ?? 0;
    if (waiting <= 0) continue;
    const since = Date.parse(record.registeredAt);
    const age = Number.isFinite(since) ? span(now - since) : 'an unrecorded time';
    lines.push(`warn  relay: ${record.name} (child ${record.childId}) of parent ${record.parentId} on another machine holds ${waiting} report${waiting === 1 ? '' : 's'} this daemon has not handed over, registered ${age} ago. The record stays until that parent's daemon collects them.`);
  }
  return lines;
}
