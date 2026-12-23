// The relay records: what a machine's daemon holds for a child whose parent
// runs on another machine. The parent's daemon stays the registry of record;
// this machine keeps only what it needs to hand a report over: the child id
// and the parent id. It holds no address for the parent's machine, because it
// never connects there: the parent's daemon connects to this one and collects
// each report. A report waits in its own file, named by its receipt, until the
// parent's daemon acknowledges it, so a daemon that stops loses nothing.
import crypto from 'node:crypto';
import { relayOutboxPath } from './paths.ts';
import { store } from './store/index.ts';
import type { RelayRestartAnswer, SelfRestartAsk } from './restart.ts';
import type { RelayRetireAnswer } from './retire.ts';
import type { SecretDelivery } from './secrets.ts';
import type { FarDepthRequest, RelayVerdict, ReportStatus, ReportVia } from './types.ts';

export const RELAY_SCHEMA = 1;

/** A child of a parent on another machine, as this machine's daemon knows it. */
export interface RelayRecord {
  schema: number;
  childId: string;
  name: string;
  kind: string;
  /** The parent's id in its own daemon's registry. */
  parentId: string;
  cwd?: string;
  /** Where the child's brief was written on this machine, so the cleanup removes it there. */
  brief?: string;
  registeredAt: string;
  /**
   * Set when the child is gone but some of its reports still wait for the
   * parent's daemon. The record goes with the last of them.
   */
  retiredAt?: string;
  /** How many of this child's reports wait in the relay outbox. Absent or 0 when none do. */
  unforwarded?: number;
  /** When the parent's daemon last acknowledged one of its reports. */
  lastForwardedAt?: string;
  /**
   * The machine that serves this child's parent now, as that parent's crossing
   * told this machine (issue #383). A child spawned here is told at its spawn;
   * a child whose parent moved is told by the destination.
   */
  servedFrom?: { host: string; machineId?: string; at: string };
  /** The pane the child runs in here, for a child a parent on another machine adopted, so this machine can say who watches it. */
  paneId?: string;
  /** Set for a child a parent on another machine adopted rather than spawned: it has no brief, MCP config or child id of its own here. */
  adopted?: boolean;
  /** The harness session herdr reported in the pane at the adoption, so a claim on a pane that now runs another session counts as stale. */
  session?: string;
  /**
   * Messages from the parent that the child's session took here and its
   * model has not read, with their text, so a session that reconnects to
   * this machine's daemon takes them again. Each goes once its read crosses
   * back to the parent's daemon.
   */
  messages?: { id: string; text: string; from: string; at: string }[];
  /**
   * The parent's messages this machine's daemon pushed to the child's
   * session, newest last, with the adapter that took each. A
   * `relay-message-again` for one of them is answered from here and never
   * pushed twice (issue #218).
   */
  pushed?: { id: string; via: string }[];
  /**
   * A retirement the child asked for here, which waits in the relay outbox
   * for the parent's daemon, the one that holds its record (issue #227). It
   * goes once that daemon takes the request. `bellwether doctor` on this
   * machine prints a line for it while it waits, and for a refusal.
   */
  readonly retireRequest?: { at: string; receipt: string; refused?: string };
  /**
   * A teleport the child asked for here, which waits in the relay outbox for
   * the parent's daemon that holds its record (issue #226). It goes once that
   * daemon takes the request, and `bellwether doctor` here shows it until then.
   */
  readonly teleportRequest?: { at: string; receipt: string; machine?: string; refused?: string };
  /**
   * A restart the child asked for here, which waits in the relay outbox for
   * the parent's daemon that holds its record (issue #880). It goes once that
   * daemon takes the request, and `bellwether doctor` here shows it until then.
   */
  readonly restartRequest?: { at: string; receipt: string; refused?: string };
  /**
   * A compaction the child asked for here, which waits in the relay outbox for
   * the parent's daemon that holds its record. It goes once that daemon takes
   * the request, and `bellwether doctor` here shows it until then.
   */
  readonly compactRequest?: { at: string; receipt: string; refused?: string };
  /**
   * Each depth grant the parent's daemon sent for this child (issue #610), by
   * its request id, so a grant that arrives twice is written once. The
   * child's ceiling here is the largest of them and of the one its spawn gave
   * it, and a hello never lowers it.
   */
  depthGrants?: { requestId: string; ceiling: number; at: string; by?: string }[];
  /**
   * Each refusal of a depth request this child forwarded for its own child
   * here (issue #843), by request id, written once. The forwarded request on
   * this machine settles from it.
   */
  depthRefusals?: { requestId: string; refusal: string; by: string; at: string }[];
  /**
   * Set once the child's parent freed it (issue #262). The record stays, for
   * the relay link that still carries the pair's messages, but its reports,
   * retirement and teleport requests go nowhere, and a message for it needs
   * the pair's token.
   */
  freed?: { at: string; by: string; askedBy?: 'child' };
  /**
   * The parents that gave this child away on this machine, oldest first
   * (issue #600). The record names the parent that holds it now, and this
   * keeps the ones it came from, so a report written before a move that still
   * names one of them can be told where the child went.
   */
  givenBy?: string[];
  /**
   * The sealed grants this daemon holds for the child's adapter, from the
   * parent's daemon on another machine, until the child's adapter reports what
   * it did with each (issue #209). The value is ciphertext, so it is safe on
   * disk, and a reconnect is handed it once more.
   */
  secretGrants?: SecretDelivery[];
  /**
   * The adapter process this machine last heard say hello for the child. A
   * different one ends what the earlier process held on the parent's record,
   * and this machine keeps only what it still has to hand over (issue #320).
   */
  secretInstance?: string;
  /**
   * The thresholds the parent set for the child, in milliseconds, so this
   * machine judges it by them (issue #693). Absent means the default.
   */
  stuckMs?: number;
  inactiveMs?: number;
  /**
   * The id of the call the last stuck verdict named, written before the
   * verdict goes in the outbox, so a daemon here that starts again never
   * tells one call twice (issue #693).
   */
  stuckCall?: string;
  /**
   * When this machine found the child's run unable to report and sent its
   * parent that verdict, so a run is told once (issue #552). A registration
   * for a new run drops it.
   */
  mute?: string;
  /**
   * The pane this machine told the parent it judges the child in, written
   * before that verdict goes in the outbox (issue #693).
   */
  judging?: string;
  /**
   * The session and the herdr socket the child's adapter named when this
   * machine began to judge it, so a daemon here that starts again follows the
   * pane with no hello (issue #693).
   */
  judgedIn?: { session?: string; herdr: string };
  /** The epoch this machine judges in, which each hand-back raises; 1 when absent. */
  judgeEpoch?: number;
  /**
   * The pane whose end this machine told the parent, written after the
   * `exited` entry went in the outbox, so a daemon here that starts again
   * follows no pane that ended (issue #762).
   */
  endTold?: string;
  /**
   * The pane whose dialog this machine told the parent, written after the
   * `blocked` entry, so a daemon here that starts again while the status
   * still reads blocked tells it no second time (issue #762).
   */
  blockedTold?: string;
  /**
   * The newest turn this machine sent an idle verdict for, with the pane that
   * ran it, written before the verdict goes in the outbox (issue #693).
   */
  turnTold?: { seq: number; paneId: string };
}

/** One report waiting for the parent's daemon to collect it. */
export interface ForwardEntry {
  receipt: string;
  childId: string;
  parentId: string;
  status: ReportStatus;
  text: string;
  at: string;
  /** The path that sent the report: the child's tool, or the shell command. Added without a protocol bump. */
  via?: ReportVia;
  /** For a shell report: whether a connected session of the child was offered parent_report. */
  toolOffered?: boolean;
  /** Set when the parent's daemon refused the report, which no resend can fix. */
  refused?: string;
  /** Set on an entry that carries no report but the read of a parent's message: its id. */
  messageRead?: string;
  /** Set on an entry that carries no report but the answer of a relay restart, kept until the parent's daemon takes it (issue #211). */
  restartAnswer?: { requestId: string; answer: RelayRestartAnswer };
  /**
   * Set on an entry that asks the parent's daemon to retire the child, with
   * the child's reason (issue #227). Its status and text read as a request
   * for input, for a parent's daemon that predates the field.
   */
  retire?: { reason?: string; worktree?: string; children?: { kind: 'freed' | 'adopted'; to?: string; toName?: string; ids: readonly string[] } };
  /** Set on an entry that asks the parent's daemon to teleport the child once its turn ends (issue #226). */
  teleport?: { machine?: string; cwd?: string; reason?: string };
  /** Set on an entry that asks the parent's daemon to restart the child once its turn ends, under the same child id (issue #880). */
  restart?: SelfRestartAsk;
  /** Set on an entry that asks the parent's daemon to compact the child once its turn ends, which the machine that runs it does. */
  compact?: { instructions?: string; nudge?: string | false };
  /**
   * Set on an entry that asks the parent's daemon to free the child, at the
   * child's own request. It carries no report. A daemon that serves protocol 4
   * or older takes the entry as the report its text describes and frees
   * nothing, so the child's machine leaves it refused when such a daemon
   * subscribes.
   */
  free?: { reason?: string };
  /** Set on an entry that carries no report but the answer of a relay-retire, kept until the parent's daemon takes it (issue #242). */
  retireAnswer?: { requestId: string; answer: RelayRetireAnswer };
  /** Set on an entry that carries no report but a freed child's message to its former parent (issue #262), or a target's answer to a link request (issue #836). */
  peer?: { to: string; token: string; id: string; name: string; kind: string; answer?: 'accepted' | 'declined'; at?: string; askedAt?: string };
  /**
   * Set on an entry that asks the parent's daemon to record a secret request
   * from a child on this machine, whose record it holds (issue #209). Its
   * status and text read as a request for input, for a parent's daemon that
   * predates the field.
   */
  secretRequest?: { request: string; name: string; purpose: string; ttlMinutes?: number; kid: string; publicKey: JsonWebKey; instance?: string };
  /**
   * Set on an entry that asks the parent's daemon to record a depth request
   * from a child on this machine, whose record it holds (issue #610). Its
   * status and text read as a request for input, for a parent's daemon that
   * predates the field.
   */
  depthRequest?: FarDepthRequest;
  /** Set on an entry that carries no report but what a child's adapter did with a grant: the path it wrote, or why it failed (issue #209). */
  secretTaken?: { request: string; kid?: string; path?: string; failed?: string };
  /** Set on an entry that carries no report but whether a child's adapter deleted a revoked value, and why not (issue #321). */
  secretDropped?: { request: string; outcome: 'dropped' | 'failed'; reason?: string };
  /**
   * Set on an entry that carries no report but that the child's adapter
   * process ended, and which one said hello in its place, so the parent's
   * record ends every request and grant of the earlier one (issue #320).
   */
  secretEnded?: { earlier?: string; now: string };
  /**
   * Set on an entry that carries no report but a verdict this machine reached
   * about the child (issue #693). Its status and text read as a progress
   * report, for a parent's daemon that predates the field.
   */
  verdict?: RelayVerdict;
}

/** A receipt that names one report, so a retried forward is accepted once. */
/** The receipt of the relay outbox entry that keeps a relay-retire answer, named after its request (issue #242). */
export function retireAnswerReceipt(requestId: string): string {
  return `rr-${requestId}`;
}

/**
 * The receipt of a verdict the far judge sends, from what it tells: the pane
 * it judges in, the call it names or the turn it ends (issue #693). A daemon
 * that stops between appending the entry and writing the relay record sends
 * it again after its start under the same receipt, and the parent's daemon
 * takes a receipt once (model/FarJudge.tla, FreshReceipts).
 */
export function verdictReceipt(childId: string, key: string): string {
  return `rv-${crypto.createHash('sha256').update(`${childId}\0${key}`).digest('hex').slice(0, 16)}`;
}

export function newReportReceipt(): string {
  return `rp-${crypto.randomBytes(8).toString('hex')}`;
}

/** The relay record of one far child, if this machine holds one. */
export function readRelayRecord(childId: string): RelayRecord | undefined {
  return store().relayRecord(childId);
}

/** Every relay record on this machine, retired ones included. */
export function listRelayRecords(): RelayRecord[] {
  return store().relayRecords();
}

export function saveRelayRecord(record: RelayRecord): RelayRecord {
  return store().saveRelayRecord(record);
}

export function removeRelayRecord(childId: string): void {
  store().removeRelayRecord(childId);
}

/** Whether this machine holds a relay record, which the prune reads without opening one. */
export function hasRelayRecord(childId: string): boolean {
  return store().hasRelayRecord(childId);
}

export function updateRelayRecord(childId: string, change: (record: RelayRecord) => void): RelayRecord | undefined {
  return store().updateRelayRecord(childId, change);
}

/**
 * What one parent's daemon last said about its own registry: the child ids it
 * holds on this machine, and when it said so. Its daemon sends that list with
 * every relay subscribe, so a record for a child its parent no longer names is
 * provably stale, one hello later (issue #428).
 */
export interface RelayParentList {
  parentId: string;
  childIds: string[];
  at: string;
  /** Whether the parent's daemon said, at its last subscribe, that it takes verdicts (issue #693). */
  verdicts?: boolean;
  /** Whether it also takes the `blocked` and `exited` verdicts (issue #762). */
  ends?: boolean;
  /** Whether it takes a depth request a child here forwards for its own child, and answers it (issue #843). */
  depthForwards?: boolean;
}

export function readRelayParentList(parentId: string): RelayParentList | undefined {
  return store().relayParentList(parentId);
}

export function saveRelayParentList(list: RelayParentList): RelayParentList {
  return store().saveRelayParentList(list);
}

/** Drop a parent's list, when its hello speaks for this machine and names no children for it (issue #445). */
export function removeRelayParentList(parentId: string): void {
  store().removeRelayParentList(parentId);
}

/** Every parent's latest list, newest last. */
export function listRelayParentLists(): RelayParentList[] {
  return store().relayParentLists();
}

export function saveForward(entry: ForwardEntry): void {
  store().saveForward(entry);
}

export function removeForward(receipt: string): void {
  store().removeForward(receipt);
}

/** Every report waiting to leave, oldest first. */
export function listForwards(): ForwardEntry[] {
  return store()
    .forwards()
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.receipt.localeCompare(b.receipt));
}

/**
 * The `bellwether doctor` lines for each retirement a child on this machine
 * asked for that its parent's daemon has not taken, or refused (issue #227).
 * The child may close its pane meanwhile: the request waits on disk, and the
 * parent's daemon retires the child when it takes it.
 */
export function retireWaitLines(records: RelayRecord[] = listRelayRecords()): string[] {
  const lines: string[] = [];
  for (const record of records) {
    const wait = record.retireRequest;
    if (!wait) continue;
    const who = `${record.name} (child ${record.childId})`;
    if (wait.refused) lines.push(`fail  retirement: ${who} asked at ${wait.at} to be retired, and the daemon of parent ${record.parentId}, which holds its record, refused the request: ${wait.refused}. It stays in ${relayOutboxPath(wait.receipt)}; retire the child from the parent's machine with agent_stop.`);
    else lines.push(`warn  retirement: ${who} asked at ${wait.at} to be retired. This machine does not hold its record: the daemon of parent ${record.parentId} on another machine does, and has not taken the request yet. It waits in ${relayOutboxPath(wait.receipt)} until that daemon connects here, and the child is retired then.`);
  }
  return lines;
}

/**
 * The `bellwether doctor` lines for each freeing a child on this machine asked
 * its parent's daemon for, which has not taken the request or refused it. The
 * request is the relay outbox entry that carries it, so nothing extra is kept
 * on the relay record.
 */
export function freeWaitLines(entries: ForwardEntry[] = listForwards()): string[] {
  const lines: string[] = [];
  for (const entry of entries) {
    if (!entry.free) continue;
    const who = `child ${entry.childId}`;
    if (entry.refused) lines.push(`fail  freeing: ${who} asked at ${entry.at} to be freed, and the daemon of parent ${entry.parentId}, which holds its record, refused the request: ${entry.refused}. It stays in ${relayOutboxPath(entry.receipt)} and does not go again.`);
    else lines.push(`warn  freeing: ${who} asked at ${entry.at} to be freed. This machine does not hold its record: the daemon of parent ${entry.parentId} on another machine does, and has not taken the request yet. It waits in ${relayOutboxPath(entry.receipt)} until that daemon connects here.`);
  }
  return lines;
}

/**
 * The `bellwether doctor` lines for each teleport a child on this machine
 * asked for that its parent's daemon has not taken, or refused (issue #226).
 */
export function teleportWaitLines(records: RelayRecord[] = listRelayRecords()): string[] {
  const lines: string[] = [];
  for (const record of records) {
    const wait = record.teleportRequest;
    if (!wait) continue;
    const who = `${record.name} (child ${record.childId})`;
    const whereTo = wait.machine ? ` to machine ${wait.machine}` : '';
    if (wait.refused) lines.push(`fail  teleport: ${who} asked at ${wait.at} to be teleported${whereTo}, and the daemon of parent ${record.parentId}, which holds its record, refused the request: ${wait.refused}. It stays in ${relayOutboxPath(wait.receipt)} and does not go again.`);
    else lines.push(`warn  teleport: ${who} asked at ${wait.at} to be teleported${whereTo}. This machine does not hold its record: the daemon of parent ${record.parentId} on another machine does, and has not taken the request yet. It waits in ${relayOutboxPath(wait.receipt)} until that daemon connects here.`);
  }
  return lines;
}

/**
 * The `bellwether doctor` lines for each restart a child on this machine asked
 * its parent's daemon for, which it has not taken or has refused (issue #880).
 */
export function restartSelfWaitLines(records: RelayRecord[] = listRelayRecords()): string[] {
  const lines: string[] = [];
  for (const record of records) {
    const wait = record.restartRequest;
    if (!wait) continue;
    const who = `${record.name} (child ${record.childId})`;
    if (wait.refused) lines.push(`fail  restart: ${who} asked at ${wait.at} to be restarted, and the daemon of parent ${record.parentId}, which holds its record, refused the request: ${wait.refused}. It stays in ${relayOutboxPath(wait.receipt)} and does not go again.`);
    else lines.push(`warn  restart: ${who} asked at ${wait.at} to be restarted. This machine does not hold its record: the daemon of parent ${record.parentId} on another machine does, and has not taken the request yet. It waits in ${relayOutboxPath(wait.receipt)} until that daemon connects here.`);
  }
  return lines;
}

/** The `bellwether doctor` lines for each compaction a child on this machine asked its parent's daemon for, not yet taken or refused. */
export function compactSelfWaitLines(records: RelayRecord[] = listRelayRecords()): string[] {
  return records.flatMap((record) => {
    const wait = record.compactRequest;
    if (!wait) return [];
    const who = `${record.name} (child ${record.childId})`;
    if (wait.refused) return [`fail  compact: ${who} asked at ${wait.at} to be compacted, and the daemon of parent ${record.parentId}, which holds its record, refused the request: ${wait.refused}. It stays in ${relayOutboxPath(wait.receipt)} and does not go again.`];
    return [`warn  compact: ${who} asked at ${wait.at} to be compacted. The daemon of parent ${record.parentId} on another machine holds its record and has not taken the request yet. It waits in ${relayOutboxPath(wait.receipt)} until that daemon connects here.`];
  });
}

/**
 * The words a daemon answers with when the machine it speaks for holds no
 * record of a child: it exited, it was freed, or its record never reached
 * there. A freeing that hears this finishes on the machine that holds the
 * record, because there is nothing left on the child's machine to write
 * (issue #564).
 */
export const UNHELD_ANSWER = 'holds no running child';

/** Whether an answer says the machine holds no running record of the child. */
export function unheldAnswer(answer: string): boolean {
  return answer.includes(UNHELD_ANSWER);
}
