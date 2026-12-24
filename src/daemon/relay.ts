// The child's side of the relay: the reports a child on this machine made for
// a parent on another machine. This daemon never connects to that machine. It
// writes each report to the relay outbox, and the parent's daemon, which
// connects here over SSH through `bellwether relay-bridge`, subscribes to the
// outbox and acknowledges each report it takes. A report stays on disk until
// that acknowledgement, so a dropped connection or a stopped daemon loses
// nothing, and the receipt in each report makes a second delivery harmless.
import { relayOutboxPath } from '../core/paths.ts';
import { reportsWaiting } from '../core/relay-register.ts';
import { listForwards, newReportReceipt, verdictReceipt, retireAnswerReceipt, readRelayParentList, readRelayRecord, removeForward, removeRelayRecord, saveForward, updateRelayRecord, type ForwardEntry, type RelayRecord } from '../core/relay-records.ts';
import type { RelayRestartAnswer, SelfRestartAsk } from '../core/restart.ts';
import { relayRequestAnswered, relayRequestSaved } from '../core/requests.ts';
import type { RelayRetireAnswer } from '../core/retire.ts';
import type { FarDepthRequest, RelayVerdict, ReportStatus, ReportVia } from '../core/types.ts';
import { MAX_DAEMON_FRAME_BYTES, formatReply, type RelayForwardAnswer, type RelayReport, type SelfCompactAsk } from './protocol.ts';
import { RELAY_DEPTH_FORWARD, RELAY_SELF_COMPACT, RELAY_SELF_RESTART } from '../core/tool-names.ts';

export interface RelayOutboxOptions {
  log?: (message: string) => void;
  now?: () => number;
  /** How long a child's report call waits for a connected parent's acknowledgement. */
  ackWaitMs?: number;
  /** Runs after a new entry lands on disk, so a daemon can hand it over a link it already holds (issue #310). */
  saved?: (entry: ForwardEntry) => void;
  /**
   * Runs when a depth request a child here forwarded for its own child meets a
   * parent's daemon that does not take one (issue #843), with the refusal, so
   * the request it forwarded settles here rather than wait for an answer that
   * cannot come.
   */
  forwardRefused?: (entry: ForwardEntry, refusal: string) => void;
}

/** One parent daemon's connection, through a bridge, and the parents it collects for. */
export interface RelaySubscriber {
  parentIds: Set<string>;
  /**
   * The parents whose registry on that daemon's machine is live, which is the
   * statement its subscribe gives (issue #819). Only those daemons may refuse a
   * report for good. Undefined means a subscription from before the field: its
   * answers count as they always did.
   */
  owns?: Set<string>;
  /**
   * The protocol the pair speaks, which is the lower of what its relay-subscribe stated and what this
   * daemon serves (issue #414), so a request it cannot read is refused rather than misread.
   */
  protocol: number;
  /**
   * Whether the subscribe asks for the waiting reports again. A subscribe that
   * only says which children the parent's registry holds sends nothing, so a
   * one-shot request such as a freeing is never handed over twice (issue #428).
   */
  drain?: boolean;
  /** What that daemon's subscribe said it takes beyond reports, by feature name. Undefined from a daemon before the field. */
  takes?: Set<string>;
  send(report: RelayReport): void;
}

/**
 * Whether a subscriber's word about a parent counts: it owns that parent, or it
 * subscribed before the owner field, whose answers count as they always did
 * (issue #819).
 */
function speaksFor(subscriber: RelaySubscriber, parentId: string): boolean {
  return subscriber.owns ? subscriber.owns.has(parentId) : true;
}

/** The refusal a forwarded depth request gets from a parent's daemon that cannot answer one (issue #843). */
function forwardPredates(parentId: string): string {
  return `the daemon of parent ${parentId} predates ${RELAY_DEPTH_FORWARD}, which came with bellwether 0.1.39: it would take the forwarded request as its child's own and never send a refusal back. Update @elecnix/bellwether on that machine, then ask again`;
}

/**
 * The refusal a restart request from another machine gets from a parent's
 * daemon that cannot answer one (issue #880): it would take the entry as a
 * report for its parent session and restart nothing.
 */
function restartPredates(parentId: string): string {
  return `the daemon of parent ${parentId} predates ${RELAY_SELF_RESTART}, which came with bellwether 0.1.44: it would take the restart request as a report for your parent's session and restart nothing. Update @elecnix/bellwether on that machine, then ask again`;
}

/** The refusal a compaction request from another machine gets from a parent's daemon that cannot answer one. */
function compactPredates(parentId: string): string {
  return `the daemon of parent ${parentId} predates ${RELAY_SELF_COMPACT}, which came with this release of bellwether: it would take the compaction request as a report for your parent's session and compact nothing. Update @elecnix/bellwether on that machine, then ask again`;
}

/** The first protocol whose daemons free a child that asks from another machine (protocol.ts). */
const FREE_REQUEST_PROTOCOL = 5;

/** The first protocol whose daemons read the worktree a far child names in its retirement request (protocol.ts). */
const RETIRE_WORKTREE_PROTOCOL = 6;

type Outcome = { refused?: string; answer?: string };

export class RelayOutbox {
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly ackWaitMs: number;
  private readonly subscribers = new Set<RelaySubscriber>();
  private readonly acks = new Map<string, (outcome: Outcome) => void>();

  private readonly saved: (entry: ForwardEntry) => void;
  private readonly forwardRefused: (entry: ForwardEntry, refusal: string) => void;

  constructor(options: RelayOutboxOptions = {}) {
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
    this.ackWaitMs = options.ackWaitMs ?? 5_000;
    this.saved = options.saved ?? (() => {});
    this.forwardRefused = options.forwardRefused ?? (() => {});
  }

  /** Set a forwarded depth request aside as refused, and let the daemon settle what it forwarded (issue #843). */
  private refuseForward(entry: ForwardEntry, refused: string): void {
    saveForward({ ...entry, refused });
    this.log(`relay: kept the forwarded depth request ${entry.depthRequest?.request ?? entry.receipt} of child ${entry.childId} as refused: ${refused}`);
    this.settleRecord(entry.childId, false);
    this.forwardRefused(entry, refused);
  }

  /** Keep a new entry, then let a daemon hand it over the link it holds to the parent's machine (issue #310). */
  private keep(entry: ForwardEntry): void {
    saveForward(entry);
    this.saved(entry);
  }

  /** Reports still to collect. A refused report waits for a person and is not sent again. */
  waiting(parentIds?: Set<string>): ForwardEntry[] {
    return listForwards().filter((entry) => !entry.refused && (!parentIds || parentIds.has(entry.parentId)));
  }

  /**
   * A parent's daemon subscribed: send it every report that waits for its
   * parents, oldest first, and each new one from now on. Returns how many it
   * sent, the subscription behind it, and a function that ends it.
   */
  subscribe(subscriber: RelaySubscriber): { sent: number; stop: () => void; subscriber: RelaySubscriber } {
    this.subscribers.add(subscriber);
    const stop = (): void => {
      this.subscribers.delete(subscriber);
    };
    const waiting = this.waiting(subscriber.parentIds).filter((entry) => {
      // One already on disk, from an older Bellwether or a hand, would cut this connection and every one after it.
      const tooLong = overLong(entry);
      if (tooLong) {
        saveForward({ ...entry, refused: `the report ${tooLong}` });
        this.log(`relay: set aside report ${entry.receipt} from child ${entry.childId}, kept in ${relayOutboxPath(entry.receipt)} as refused: it ${tooLong}`);
        this.settleRecord(entry.childId, false);
        return false;
      }
      // A worktree a far child names is a field of its retirement request, and a daemon
      // that predates it retires the directory the record holds instead (issues #341, #328).
      if (entry.retire?.worktree && subscriber.protocol < RETIRE_WORKTREE_PROTOCOL) {
        const refused = `the daemon of parent ${entry.parentId} serves protocol ${subscriber.protocol}, which predates a retirement request that names a worktree (protocol ${RETIRE_WORKTREE_PROTOCOL}): it would retire the directory the record holds instead of the one the child named. Upgrade Bellwether on that machine, then ask again, or remove that worktree by hand once its work is safe`;
        saveForward({ ...entry, refused });
        this.log(`relay: kept the retirement request ${entry.receipt} of child ${entry.childId} as refused: ${refused}`);
        this.settleRecord(entry.childId, false);
        return false;
      }
      // A freeing a child asks for is a field of this entry, and a daemon that serves protocol 4 takes the entry as the report its text describes.
      if (entry.free && subscriber.protocol < FREE_REQUEST_PROTOCOL) {
        const refused = `the daemon of parent ${entry.parentId} serves protocol ${subscriber.protocol}, which predates a freeing a child asks for (protocol ${FREE_REQUEST_PROTOCOL}, Bellwether 0.1.11): it takes the request as a report and frees nothing. Upgrade Bellwether on that machine, then ask again, or free the child there with agent_free`;
        saveForward({ ...entry, refused });
        this.log(`relay: kept the freeing request ${entry.receipt} of child ${entry.childId} as refused: ${refused}`);
        this.settleRecord(entry.childId, false);
        return false;
      }
      // A depth request forwarded for a child's own child needs a parent's daemon that answers it, a refusal included (issue #843).
      // Only the daemon that owns the parent refuses it for good; any other one is not handed it, and it waits (issue #819).
      if (entry.depthRequest?.onBehalfOf && !subscriber.takes?.has(RELAY_DEPTH_FORWARD)) {
        if (speaksFor(subscriber, entry.parentId)) this.refuseForward(entry, forwardPredates(entry.parentId));
        return false;
      }
      // A restart request from another machine needs a parent's daemon that takes it (issue #880). One that does not
      // would read the entry as a report, so only the daemon that owns the parent refuses it, by name.
      if (entry.restart && !subscriber.takes?.has(RELAY_SELF_RESTART)) {
        if (speaksFor(subscriber, entry.parentId)) {
          const refused = restartPredates(entry.parentId);
          saveForward({ ...entry, refused });
          updateRelayRecord(entry.childId, (record) => relayRequestAnswered(record, 'restartRequest', entry.receipt, refused));
          this.log(`relay: kept the restart request ${entry.receipt} of child ${entry.childId} as refused: ${refused}`);
          this.settleRecord(entry.childId, false);
        }
        return false;
      }
      // A compaction request from another machine needs a parent's daemon that takes it. One that does not
      // would read the entry as a report, so only the daemon that owns the parent refuses it, by name.
      if (entry.compact && !subscriber.takes?.has(RELAY_SELF_COMPACT)) {
        if (speaksFor(subscriber, entry.parentId)) {
          const refused = compactPredates(entry.parentId);
          saveForward({ ...entry, refused });
          updateRelayRecord(entry.childId, (record) => relayRequestAnswered(record, 'compactRequest', entry.receipt, refused));
          this.log(`relay: kept the compaction request ${entry.receipt} of child ${entry.childId} as refused: ${refused}`);
          this.settleRecord(entry.childId, false);
        }
        return false;
      }
      return true;
    });
    // A subscribe that only updates the child list still hands over a plain
    // report, which its receipt makes harmless, and no one-shot request, which
    // a second delivery would repeat (issues #428, #819).
    const handed = subscriber.drain === false ? waiting.filter(isPlainReport) : waiting;
    for (const entry of handed) subscriber.send(toReport(entry));
    if (handed.length) this.log(`relay: sent ${handed.length} waiting report(s) to a parent's daemon for ${[...subscriber.parentIds].join(', ')}${subscriber.drain === false ? ' on a child-list update' : ''}`);
    return { sent: handed.length, stop, subscriber };
  }

  /** Whether a parent's daemon collects for this parent right now. */
  connected(parentId: string): boolean {
    for (const subscriber of this.subscribers) if (subscriber.parentIds.has(parentId)) return true;
    return false;
  }

  /**
   * The parent's daemon took a report, or refused it. Only a daemon that says
   * it serves the parent settles either answer: one from any other daemon, or
   * from a daemon too old to say, leaves the entry waiting for the daemon that
   * serves the parent, connected or not, so the child hears that its report
   * waits rather than an answer no owner gave (issue #819). A daemon from
   * before the owner field therefore cannot settle a call in either direction:
   * its answer leaves the child waiting, which is the cost of the rule on
   * those machines.
   */
  ack(receipt: string, refused?: string, answer?: string, owner?: boolean, from?: RelaySubscriber): void {
    const entry = listForwards().find((candidate) => candidate.receipt === receipt);
    const serves = owner ?? (from?.owns && entry ? from.owns.has(entry.parentId) : false);
    if (serves !== true) {
      this.log(`relay: a daemon that serves no parent ${refused ? 'refused' : 'took'} report ${receipt}: the entry waits for the daemon that serves it`);
      return;
    }
    this.settle(receipt, refused, answer);
  }

  private settle(receipt: string, refused?: string, answer?: string): void {
    const entry = listForwards().find((candidate) => candidate.receipt === receipt);
    if (entry) {
      if (entry.retire) {
        // The relay record says whether a retirement still waits, for doctor.
        updateRelayRecord(entry.childId, (record) => relayRequestAnswered(record, 'retireRequest', receipt, refused));
      }
      if (entry.teleport) {
        // And whether a teleport request still waits.
        updateRelayRecord(entry.childId, (record) => relayRequestAnswered(record, 'teleportRequest', receipt, refused));
      }
      if (entry.restart) {
        // And whether a restart request still waits.
        updateRelayRecord(entry.childId, (record) => relayRequestAnswered(record, 'restartRequest', receipt, refused));
      }
      if (entry.compact) {
        // And whether a compaction request still waits.
        updateRelayRecord(entry.childId, (record) => relayRequestAnswered(record, 'compactRequest', receipt, refused));
      }
      if (refused) {
        saveForward({ ...entry, refused });
        this.log(`relay: the parent's daemon refused report ${receipt}, kept in ${relayOutboxPath(receipt)}: ${refused}`);
      } else {
        removeForward(receipt);
        this.log(`relay: the parent's daemon took report ${receipt} from child ${entry.childId}`);
      }
      this.settleRecord(entry.childId, !refused);
    }
    this.acks.get(receipt)?.({ ...(refused ? { refused } : {}), ...(answer ? { answer } : {}) });
    this.acks.delete(receipt);
  }

  /**
   * Take a report for a relay child: write it to disk, then hand it to every
   * connected daemon of its parent and wait a little for the acknowledgement.
   * The answer says whether it arrived or waits; either way it is on disk.
   */
  async report(record: RelayRecord, status: ReportStatus, text: string, path: { via?: ReportVia; toolOffered?: boolean } = {}): Promise<string> {
    const entry: ForwardEntry = { receipt: newReportReceipt(), childId: record.childId, parentId: record.parentId, status, text, at: new Date(this.now()).toISOString(), ...(path.via ? { via: path.via } : {}), ...(path.via === 'shell' && path.toolOffered !== undefined ? { toolOffered: path.toolOffered } : {}) };
    // A report kept here past one relay line would cut every connection it was sent on, so it is refused before it is kept.
    const tooLong = overLong(entry);
    if (tooLong) throw new Error(`parent_report ${tooLong} Nothing was saved. Report a shorter summary, and leave the rest in a file the parent can read with agent_read or over SSH.`);
    this.keep(entry);
    this.settleRecord(entry.childId, false);
    const listeners = [...this.subscribers].filter((subscriber) => subscriber.parentIds.has(entry.parentId));
    const saved = `saved as ${entry.receipt} in ${relayOutboxPath(entry.receipt)}`;
    if (!listeners.length) {
      this.log(`relay: kept report ${entry.receipt} from child ${entry.childId} for parent ${entry.parentId}, whose daemon is not connected`);
      return `The parent runs on another machine, and its daemon is not connected to this one now. The report is ${saved}, and the parent's daemon collects it when it connects here, or over a link this machine holds to that machine. Do not report it again.`;
    }
    const outcome = new Promise<Outcome | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.acks.delete(entry.receipt);
        resolve(undefined);
      }, this.ackWaitMs);
      timer.unref?.();
      this.acks.set(entry.receipt, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
    for (const listener of listeners) listener.send(toReport(entry));
    const result = await outcome;
    if (!result) return `The report went to the parent's daemon, which has not acknowledged it yet. It is ${saved}, and it is sent again whenever that daemon reconnects, until it does. Do not report it again.`;
    if (result.refused) return `The parent's daemon refused report ${entry.receipt}: ${result.refused}. It stays in ${relayOutboxPath(entry.receipt)} and is not sent again.`;
    return `Reported ${status} to the parent on another machine, as ${record.name}.`;
  }

  /**
   * A verdict the far judge reached about a child on this machine (issue
   * #693), under the receipt `key` gives it. It waits on disk like a report until the parent's daemon takes it,
   * and goes to each connected daemon of that parent now, without waiting for
   * the acknowledgement. Its status and text read as a progress report, for a
   * parent's daemon that predates the field.
   */
  verdict(record: RelayRecord, verdict: RelayVerdict, key: string): void {
    const entry: ForwardEntry = { receipt: verdictReceipt(record.childId, key), childId: record.childId, parentId: record.parentId, status: 'progress', text: verdictText(record, verdict), at: new Date(this.now()).toISOString(), verdict };
    this.keep(entry);
    for (const listener of this.subscribers) if (listener.parentIds.has(entry.parentId)) listener.send(toReport(entry));
  }

  /**
   * A child on this machine asked for a secret, and this daemon holds no
   * registry for it (issue #209): the record belongs to a parent on another
   * machine, so the request waits in the outbox as a report does, and that
   * daemon writes it on the child's record. Only names, purposes and public
   * keys cross; a value never does.
   */
  async secretRequest(record: RelayRecord, ask: { request: string; name: string; purpose: string; ttlMinutes?: number; kid: string; publicKey: JsonWebKey }): Promise<string> {
    const entry: ForwardEntry = {
      receipt: newReportReceipt(),
      childId: record.childId,
      parentId: record.parentId,
      status: 'needs-input',
      text: `${record.name} asks for the secret ${ask.name}: ${ask.purpose}`,
      at: new Date(this.now()).toISOString(),
      secretRequest: ask,
    };
    const tooLong = overLong(entry);
    if (tooLong) throw new Error(`secret_request ${tooLong} Nothing was sent. Give a shorter purpose.`);
    saveForward(entry);
    this.settleRecord(entry.childId, false);
    const saved = `saved as ${entry.receipt} in ${relayOutboxPath(entry.receipt)}`;
    const listeners = [...this.subscribers].filter((subscriber) => subscriber.parentIds.has(entry.parentId));
    for (const listener of listeners) listener.send(toReport(entry));
    if (!listeners.length) {
      this.log(`relay: kept the secret request ${entry.receipt} of child ${entry.childId} for parent ${entry.parentId}, whose daemon is not connected`);
      return `The parent runs on another machine, and its daemon is not connected to this one now. The request is ${saved}, and it is sent when that daemon connects. Do not ask again.`;
    }
    return `Asked the parent on another machine for ${ask.name}, as request ${ask.request}. The answer crosses back when it comes; do not ask again.`;
  }

  /**
   * A child on this machine asked for more depth, and the daemon that holds
   * its record runs on another machine (issue #610): the request waits in the
   * outbox as a report does. It answers whether a parent's daemon took it now.
   */
  depthRequest(record: RelayRecord, ask: FarDepthRequest): boolean {
    const entry: ForwardEntry = {
      receipt: newReportReceipt(),
      childId: record.childId,
      parentId: record.parentId,
      status: 'needs-input',
      text: ask.onBehalfOf ? `${record.name} forwards a request from its child ${ask.onBehalfOf.name} for depth ${ask.ceiling}, request ${ask.request}: ${ask.onBehalfOf.reason}` : `${record.name} asks for depth ${ask.ceiling}, request ${ask.request}: ${ask.reason}`,
      at: new Date(this.now()).toISOString(),
      depthRequest: ask,
    };
    const tooLong = overLong(entry);
    if (tooLong) throw new Error(`${ask.onBehalfOf ? 'The forwarded depth request' : 'agent_request_depth'} ${tooLong} Nothing was sent. Give a shorter reason.`);
    const listeners = [...this.subscribers].filter((subscriber) => subscriber.parentIds.has(entry.parentId));
    // A forward goes only to a parent's daemon that answers it. The daemon that owns the parent decides: the one connected
    // now, else the one that subscribed last (issues #819, #843).
    if (ask.onBehalfOf) {
      const owners = listeners.filter((listener) => speaksFor(listener, entry.parentId));
      const takes = owners.length ? owners.some((listener) => listener.takes?.has(RELAY_DEPTH_FORWARD)) : readRelayParentList(entry.parentId)?.depthForwards !== false;
      if (!takes) throw new Error(forwardPredates(entry.parentId));
      // A forward sent again under its id, after a stop, while its first copy still waits here: that copy goes, once (issue #843).
      const kept = listForwards().find((each) => !each.refused && each.childId === entry.childId && each.depthRequest?.request === ask.request);
      if (kept) {
        const takers = listeners.filter((listener) => listener.takes?.has(RELAY_DEPTH_FORWARD));
        return takers.length > 0;
      }
    }
    saveForward(entry);
    this.settleRecord(entry.childId, false);
    const takers = ask.onBehalfOf ? listeners.filter((listener) => listener.takes?.has(RELAY_DEPTH_FORWARD)) : listeners;
    for (const listener of takers) listener.send(toReport(entry));
    if (!takers.length) this.log(`relay: kept the depth request ${ask.request} of child ${entry.childId} for parent ${entry.parentId}, whose daemon is not connected`);
    return takers.length > 0;
  }

  /**
   * A child's adapter here deleted a revoked value, or could not. The answer
   * goes to the machine that keeps the record, which closes the grant only on
   * `dropped` (issue #321).
   */
  secretDropped(record: RelayRecord, dropped: { request: string; outcome: 'dropped' | 'failed'; reason?: string }): void {
    const entry: ForwardEntry = {
      receipt: newReportReceipt(),
      childId: record.childId,
      parentId: record.parentId,
      status: 'progress',
      text: dropped.outcome === 'dropped' ? `${record.name}: the value under request ${dropped.request} is deleted.` : `${record.name}: the value under request ${dropped.request} could not be deleted: ${dropped.reason ?? 'no reason given'}.`,
      at: new Date(this.now()).toISOString(),
      secretDropped: dropped,
    };
    if (overLong(entry)) return;
    saveForward(entry);
    for (const listener of this.subscribers) if (listener.parentIds.has(entry.parentId)) listener.send(toReport(entry));
  }

  /**
   * A child's adapter process here ended, and another said hello in its place:
   * the machine that keeps the child's record ends what the earlier process
   * held, because the keys and the file timers went with it (issue #320). It
   * carries no report, and a parent's daemon that predates the field reads its
   * text as progress.
   */
  secretEnded(record: RelayRecord, ended: { earlier?: string; now: string }): void {
    const entry: ForwardEntry = {
      receipt: newReportReceipt(),
      childId: record.childId,
      parentId: record.parentId,
      status: 'progress',
      text: `${record.name}: a new Bellwether process of its session said hello, so the requests and grants of ${ended.earlier ? `process ${ended.earlier}` : 'an earlier process'} ended.`,
      at: new Date(this.now()).toISOString(),
      secretEnded: ended,
    };
    if (overLong(entry)) return;
    saveForward(entry);
    for (const listener of this.subscribers) if (listener.parentIds.has(entry.parentId)) listener.send(toReport(entry));
  }

  /**
   * A child's adapter here opened a grant, or could not: the outcome goes to
   * the machine that holds its record, so the parent reads the path rather
   * than nothing at all (issue #209).
   */
  secretTaken(record: RelayRecord, taken: { request: string; kid?: string; path?: string; failed?: string }): void {
    const what = taken.failed ? `could not be opened: ${taken.failed}` : `was opened${taken.path ? ` at ${taken.path}` : ''}`;
    const entry: ForwardEntry = {
      receipt: newReportReceipt(),
      childId: record.childId,
      parentId: record.parentId,
      status: 'progress',
      text: `${record.name}: the secret under request ${taken.request} ${what}.`,
      at: new Date(this.now()).toISOString(),
      secretTaken: taken,
    };
    if (overLong(entry)) return;
    saveForward(entry);
    for (const listener of this.subscribers) if (listener.parentIds.has(entry.parentId)) listener.send(toReport(entry));
  }

  /**
   * A child on this machine ended its supervision itself, and this daemon
   * holds no registry for it: its record belongs to a parent on another
   * machine. The request crosses as a retirement does, and the daemon that
   * holds the record runs the freeing, writes both books and tells both
   * sides. A daemon that serves protocol 4 or older never sees it: it takes
   * the entry as the report its text describes, so `subscribe` refuses it by
   * name before that daemon can misread it.
   */
  async free(record: RelayRecord, reason?: string): Promise<string> {
    const at = new Date(this.now()).toISOString();
    const why = reason ? ` (${reason})` : '';
    // A parent's daemon that predates the request takes this as a report, so its text says what the child asked.
    const text = `${record.name} asked to be freed${why} from the machine it runs on, which does not hold its record. The parent's Bellwether predates a freeing a child asks for, so nothing was freed. Free it with agent_free on the machine that holds its record.`;
    const entry: ForwardEntry = { receipt: newReportReceipt(), childId: record.childId, parentId: record.parentId, status: 'needs-input', text, at, free: reason ? { reason } : {} };
    const tooLong = overLong(entry);
    if (tooLong) throw new Error(`agent_free's reason is too long to cross to the parent's machine: as one relay line the request takes more than the ${MAX_DAEMON_FRAME_BYTES} characters a line may carry. Nothing was saved. Give a shorter reason.`);
    this.keep(entry);
    this.settleRecord(entry.childId, false);
    const lead = `Not this machine's child: the daemon here holds no registry for ${record.name} (child ${record.childId}). Its record belongs to parent ${record.parentId}, whose daemon runs on another machine, so the request to free you goes there, the way a report does.`;
    const saved = `saved as ${entry.receipt} in ${relayOutboxPath(entry.receipt)}`;
    const close = 'That daemon frees you once it takes the request, and `bellwether doctor` on this machine shows the request until then. Do not ask again.';
    const listeners = [...this.subscribers].filter((subscriber) => subscriber.parentIds.has(entry.parentId) && subscriber.protocol >= FREE_REQUEST_PROTOCOL);
    if (!listeners.length) {
      this.log(`relay: kept the freeing request ${entry.receipt} of child ${entry.childId} for parent ${entry.parentId}, whose daemon is not connected`);
      return `${lead} That daemon is not connected to this machine now. The request is ${saved}, and it collects the request when it connects. ${close}`;
    }
    const outcome = new Promise<Outcome | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.acks.delete(entry.receipt);
        resolve(undefined);
      }, this.ackWaitMs);
      timer.unref?.();
      this.acks.set(entry.receipt, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
    for (const listener of listeners) listener.send(toReport(entry));
    this.log(`relay: sent the freeing request ${entry.receipt} of child ${entry.childId} to the daemon of parent ${entry.parentId}`);
    const result = await outcome;
    if (!result) return `${lead} That daemon has not acknowledged it yet. The request is ${saved}, and it goes again whenever that daemon reconnects, until it does. ${close}`;
    if (result.refused) return `${lead} That daemon refused it: ${result.refused}. It stays in ${relayOutboxPath(entry.receipt)} and does not go again. Ask the parent's session to free you with agent_free.`;
    if (!result.answer) return `${lead} That daemon took the request without an answer, so it predates a freeing a child asks for and freed nothing. Ask the parent's session to free you with agent_free.`;
    return `${lead}\n${result.answer}`;
  }

  /**
   * A child on this machine asked to be retired, and this daemon holds no
   * registry for it: its record belongs to a parent on another machine
   * (issue #227). The request waits in the outbox as a report does, the
   * relay record says so, and it goes to each connected daemon of that
   * parent, whose acknowledgement carries its answer for the child. The
   * child may close its tab either way, because the request is on disk.
   */
  async retire(record: RelayRecord, reason?: string, worktree?: string, children?: { kind: 'freed' | 'adopted'; to?: string; toName?: string; ids: readonly string[] }): Promise<string> {
    const at = new Date(this.now()).toISOString();
    const why = reason ? ` (${reason})` : '';
    // A parent's daemon that predates `retire` takes this as a report, so its text says what the child asked.
    const text = `${record.name} asked to be retired${why} from the machine it runs on, which does not hold its record. The parent's Bellwether predates a retirement request from another machine, so nothing was retired. Close the child with agent_stop, and remove its worktree by hand once its work is safe.`;
    const entry: ForwardEntry = { receipt: newReportReceipt(), childId: record.childId, parentId: record.parentId, status: 'needs-input', text, at, retire: { ...(reason ? { reason } : {}), ...(worktree ? { worktree } : {}), ...(children ? { children } : {}) } };
    const tooLong = overLong(entry);
    if (tooLong) throw new Error(`request_retirement's reason is too long to cross to the parent's machine: as one relay line the request takes more than the ${MAX_DAEMON_FRAME_BYTES} characters a line may carry. Nothing was saved. Give a shorter reason.`);
    this.keep(entry);
    updateRelayRecord(record.childId, (kept) => {
      relayRequestSaved(kept, 'retireRequest', { at, receipt: entry.receipt });
    });
    this.settleRecord(entry.childId, false);
    // The record is not lost: it belongs to the parent's daemon on another
    // machine, which the request reaches over this link.
    const lead = `${record.name} (child ${record.childId}) is not this daemon's child: its record belongs to parent ${record.parentId}, whose daemon runs on another machine, and the request crosses to that daemon the way a report does.`;
    const saved = `saved as ${entry.receipt} in ${relayOutboxPath(entry.receipt)}`;
    const close = 'You may close your tab now: the daemon that holds your record retires you once it takes the request, and `bellwether doctor` on this machine shows the request until then. Do not ask again.';
    const listeners = [...this.subscribers].filter((subscriber) => subscriber.parentIds.has(entry.parentId));
    if (!listeners.length) {
      this.log(`relay: kept the retirement request ${entry.receipt} of child ${entry.childId} for parent ${entry.parentId}, whose daemon is not connected`);
      return `${lead} That daemon is not connected to this machine now. The request is ${saved}, and it collects the request when it connects. ${close}`;
    }
    const outcome = new Promise<Outcome | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.acks.delete(entry.receipt);
        resolve(undefined);
      }, this.ackWaitMs);
      timer.unref?.();
      this.acks.set(entry.receipt, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
    for (const listener of listeners) listener.send(toReport(entry));
    this.log(`relay: sent the retirement request ${entry.receipt} of child ${entry.childId} to the daemon of parent ${entry.parentId}`);
    const result = await outcome;
    if (!result) return `${lead} That daemon has not acknowledged it yet. The request is ${saved}, and it goes again whenever that daemon reconnects, until it does. ${close}`;
    if (result.refused) return `${lead} That daemon refused it: ${result.refused}. It stays in ${relayOutboxPath(entry.receipt)} and does not go again. Ask your parent to close you with agent_stop.`;
    if (!result.answer) return `${lead} That daemon took the request without an answer, because it predates a retirement request from another machine: it showed your parent a request for input and retires nothing. Tell your parent with parent_report that your work is done, and ask it to close you with agent_stop.`;
    return `${lead}\n${result.answer}`;
  }

  /**
   * A child on this machine asked to be teleported, and this daemon holds no
   * registry for it (issue #226). The request crosses as a retirement does:
   * it waits in the outbox, the relay record says so, and each connected
   * daemon of the child's parent answers it in its acknowledgement. The child
   * keeps running here meanwhile, and nothing moves until that daemon takes it.
   */
  async teleport(record: RelayRecord, request: { machine?: string; cwd?: string; reason?: string }): Promise<string> {
    const at = new Date(this.now()).toISOString();
    const whereTo = `${request.machine ? `machine ${request.machine}` : 'another machine'}${request.cwd ? `, directory ${request.cwd}` : ''}`;
    // A parent's daemon that predates `teleport` takes this as a report, so its text says what the child asked.
    const text = `${record.name} asked to be teleported to ${whereTo}${request.reason ? ` (${request.reason})` : ''} from the machine it runs on, which does not hold its record. The parent's Bellwether predates a teleport request from another machine, so nothing moved. Teleport it with agent_teleport.`;
    const entry: ForwardEntry = { receipt: newReportReceipt(), childId: record.childId, parentId: record.parentId, status: 'needs-input', text, at, teleport: { ...(request.machine ? { machine: request.machine } : {}), ...(request.cwd ? { cwd: request.cwd } : {}), ...(request.reason ? { reason: request.reason } : {}) } };
    const tooLong = overLong(entry);
    if (tooLong) throw new Error(`agent_teleport's reason is too long to cross to the parent's machine: as one relay line the request takes more than the ${MAX_DAEMON_FRAME_BYTES} characters a line may carry. Nothing was saved. Give a shorter reason.`);
    this.keep(entry);
    updateRelayRecord(record.childId, (kept) => {
      relayRequestSaved(kept, 'teleportRequest', { at, receipt: entry.receipt, ...(request.machine ? { machine: request.machine } : {}) });
    });
    this.settleRecord(entry.childId, false);
    const lead = `Not this machine's child: the daemon here holds no registry for ${record.name} (child ${record.childId}). Its record belongs to parent ${record.parentId}, whose daemon runs on another machine, so the request to teleport you to ${whereTo} goes there, the way a report does.`;
    const saved = `saved as ${entry.receipt} in ${relayOutboxPath(entry.receipt)}`;
    const meanwhile = 'Until that daemon takes it, you keep running here as you are. Once it does, it teleports you when a turn ends, and your next input after that is the notice, on the destination. Do not ask again; `bellwether doctor` on this machine shows the request until then.';
    const listeners = [...this.subscribers].filter((subscriber) => subscriber.parentIds.has(entry.parentId));
    if (!listeners.length) {
      this.log(`relay: kept the teleport request ${entry.receipt} of child ${entry.childId} for parent ${entry.parentId}, whose daemon is not connected`);
      return `${lead} That daemon is not connected to this machine now. The request is ${saved}, and it goes to that daemon when it connects. ${meanwhile}`;
    }
    const outcome = new Promise<Outcome | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.acks.delete(entry.receipt);
        resolve(undefined);
      }, this.ackWaitMs);
      timer.unref?.();
      this.acks.set(entry.receipt, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
    for (const listener of listeners) listener.send(toReport(entry));
    this.log(`relay: sent the teleport request ${entry.receipt} of child ${entry.childId} to the daemon of parent ${entry.parentId}`);
    const result = await outcome;
    if (!result) return `${lead} That daemon has not acknowledged it yet. The request is ${saved}, and it goes again whenever that daemon reconnects, until it does. ${meanwhile}`;
    if (result.refused) return `${lead} That daemon refused it: ${result.refused}. It stays in ${relayOutboxPath(entry.receipt)} and does not go again. Ask your parent with parent_report to teleport you.`;
    if (!result.answer) return `${lead} That daemon took the request without an answer, because it predates a teleport request from another machine: it showed your parent a request for input, and nothing moves. Ask your parent with parent_report to teleport you.`;
    return `${lead}\n${result.answer}`;
  }

  /**
   * A child on this machine asked to restart itself, and this daemon holds no
   * registry for it: its record belongs to a parent on another machine (issue
   * #880). The request crosses as a teleport does: it waits in the outbox, the
   * relay record says so, and each connected daemon of the child's parent that
   * takes it answers it in its acknowledgement. A parent's daemon that
   * predates the request never receives it: this daemon refuses it by name.
   */
  async restart(record: RelayRecord, request: SelfRestartAsk): Promise<string> {
    const at = new Date(this.now()).toISOString();
    const asks = [request.via ? `via ${request.via}` : '', request.model ? `model ${request.model}` : '', request.addChannels?.length ? `adding ${request.addChannels.join(', ')}` : '', request.removeChannels?.length ? `removing ${request.removeChannels.join(', ')}` : '', request.addArgs?.length ? `adding args ${request.addArgs.join(' ')}` : '', request.removeArgs?.length ? `removing args ${request.removeArgs.join(', ')}` : ''].filter(Boolean).join(', ');
    // A parent's daemon that predates `restart` takes this as a report, so its text says what the child asked.
    const text = `${record.name} asked to be restarted${asks ? ` (${asks})` : ''} from the machine it runs on, which does not hold its record. The parent's Bellwether predates a restart request from another machine, so nothing was restarted. Restart it with agent_restart on the machine that holds its record.`;
    const entry: ForwardEntry = {
      receipt: newReportReceipt(),
      childId: record.childId,
      parentId: record.parentId,
      status: 'needs-input',
      text,
      at,
      restart: {
        ...(request.via !== undefined ? { via: request.via } : {}),
        ...(request.model !== undefined ? { model: request.model } : {}),
        ...(request.keyFile !== undefined ? { keyFile: request.keyFile } : {}),
        ...(request.provider !== undefined ? { provider: request.provider } : {}),
        ...(request.addChannels ? { addChannels: request.addChannels } : {}),
        ...(request.removeChannels ? { removeChannels: request.removeChannels } : {}),
        ...(request.addArgs ? { addArgs: request.addArgs } : {}),
        ...(request.removeArgs ? { removeArgs: request.removeArgs } : {}),
        ...(request.argv?.length ? { argv: request.argv } : {}),
        ...(request.nudge !== undefined ? { nudge: request.nudge } : {}),
      },
    };
    const tooLong = overLong(entry);
    if (tooLong) throw new Error(`agent_restart ${tooLong} Nothing was saved. Shorten nudge_text, and keep the request small.`);
    const listeners = [...this.subscribers].filter((subscriber) => subscriber.parentIds.has(entry.parentId));
    // The daemon that serves the parent decides: one connected now that serves it and does not take the request refuses it by name.
    const owners = listeners.filter((subscriber) => speaksFor(subscriber, entry.parentId));
    const takers = listeners.filter((subscriber) => subscriber.takes?.has(RELAY_SELF_RESTART));
    if (owners.length > 0 && takers.length === 0) throw new Error(restartPredates(entry.parentId));
    this.keep(entry);
    updateRelayRecord(record.childId, (kept) => {
      relayRequestSaved(kept, 'restartRequest', { at, receipt: entry.receipt });
    });
    this.settleRecord(entry.childId, false);
    const lead = `Not this machine's child: the daemon here holds no registry for ${record.name} (child ${record.childId}). Its record belongs to parent ${record.parentId}, whose daemon runs on another machine, so the request to restart you goes there, the way a report does.`;
    const saved = `saved as ${entry.receipt} in ${relayOutboxPath(entry.receipt)}`;
    const meanwhile = 'Until that daemon takes it, you keep running here as you are. Once it does, it restarts you on the same session once a turn ends, under the same child id. Do not ask again; `bellwether doctor` on this machine shows the request until then.';
    if (!takers.length) {
      this.log(`relay: kept the restart request ${entry.receipt} of child ${entry.childId} for parent ${entry.parentId}, whose daemon is not connected`);
      return `${lead} That daemon is not connected to this machine now. The request is ${saved}, and it goes to that daemon when it connects. ${meanwhile}`;
    }
    const outcome = new Promise<Outcome | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.acks.delete(entry.receipt);
        resolve(undefined);
      }, this.ackWaitMs);
      timer.unref?.();
      this.acks.set(entry.receipt, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
    for (const listener of takers) listener.send(toReport(entry));
    this.log(`relay: sent the restart request ${entry.receipt} of child ${entry.childId} to the daemon of parent ${entry.parentId}`);
    const result = await outcome;
    if (!result) return `${lead} That daemon has not acknowledged it yet. The request is ${saved}, and it goes again whenever that daemon reconnects, until it does. ${meanwhile}`;
    if (result.refused) return `${lead} That daemon refused it: ${result.refused}. It stays in ${relayOutboxPath(entry.receipt)} and does not go again. Ask your parent with parent_report to restart you.`;
    if (!result.answer) return `${lead} That daemon took the request without an answer, because it predates a restart request from another machine: it took the entry as a report, and nothing restarts. Ask your parent with parent_report to restart you.`;
    return `${lead}\n${result.answer}`;
  }

  /**
   * A child on this machine asked to compact itself, and this daemon holds no
   * registry for it: its record belongs to a parent on another machine. The
   * request waits in the outbox as a relay report that names `compact`, the
   * way a self-restart does, and a parent's daemon that predates the field
   * refuses it by name.
   */
  async compact(record: RelayRecord, request: SelfCompactAsk): Promise<string> {
    const at = new Date(this.now()).toISOString();
    const text = `${record.name} asked to be compacted from the machine it runs on, which does not hold its record. The parent's Bellwether predates a compaction request from another machine, so nothing was compacted. Run agent_compact from the session with the parent's daemon updated, or ask its parent to run agent_compact.`;
    const entry: ForwardEntry = {
      receipt: newReportReceipt(),
      childId: record.childId,
      parentId: record.parentId,
      status: 'needs-input',
      text,
      at,
      compact: { ...(request.instructions ? { instructions: request.instructions } : {}), ...(request.nudge !== undefined ? { nudge: request.nudge } : {}) },
    };
    const tooLong = overLong(entry);
    if (tooLong) throw new Error(`agent_compact ${tooLong} Nothing was saved. Shorten the instructions or nudge_text, and keep the request small.`);
    const listeners = [...this.subscribers].filter((subscriber) => subscriber.parentIds.has(entry.parentId));
    const owners = listeners.filter((subscriber) => speaksFor(subscriber, entry.parentId));
    const takers = listeners.filter((subscriber) => subscriber.takes?.has(RELAY_SELF_COMPACT));
    if (owners.length > 0 && takers.length === 0) throw new Error(compactPredates(entry.parentId));
    this.keep(entry);
    updateRelayRecord(record.childId, (kept) => {
      relayRequestSaved(kept, 'compactRequest', { at, receipt: entry.receipt });
    });
    this.settleRecord(entry.childId, false);
    const lead = `Not this machine's child: the daemon here holds no registry for ${record.name} (child ${record.childId}). Its record belongs to parent ${record.parentId}, whose daemon runs on another machine, so the request to compact you goes there, the way a report does.`;
    const saved = `saved as ${entry.receipt} in ${relayOutboxPath(entry.receipt)}`;
    const meanwhile = 'Until that daemon takes it, you keep running here as you are. Once it does, it has the machine you run on compact you once a turn ends. Do not ask again; `bellwether doctor` on this machine shows the request until then.';
    if (!takers.length) {
      this.log(`relay: kept the compaction request ${entry.receipt} of child ${entry.childId} for parent ${entry.parentId}, whose daemon is not connected`);
      return `${lead} That daemon is not connected to this machine now. The request is ${saved}, and it goes to that daemon when it connects. ${meanwhile}`;
    }
    const outcome = new Promise<Outcome | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.acks.delete(entry.receipt);
        resolve(undefined);
      }, this.ackWaitMs);
      timer.unref?.();
      this.acks.set(entry.receipt, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
    for (const listener of takers) listener.send(toReport(entry));
    this.log(`relay: sent the compaction request ${entry.receipt} of child ${entry.childId} to the daemon of parent ${entry.parentId}`);
    const result = await outcome;
    if (!result) return `${lead} That daemon has not acknowledged it yet. The request is ${saved}, and it goes again whenever that daemon reconnects, until it does. ${meanwhile}`;
    if (result.refused) return `${lead} That daemon refused it: ${result.refused}. It stays in ${relayOutboxPath(entry.receipt)} and does not go again. Ask your parent with parent_report to compact you.`;
    if (!result.answer) return `${lead} That daemon took the request without an answer, because it predates a compaction request from another machine: it took the entry as a report, and nothing compacts. Ask your parent with parent_report to compact you.`;
    return `${lead}\n${result.answer}`;
  }

  /**
   * The child's model read a parent's message that crossed from the parent's
   * machine. The read waits in the outbox as any report does, until the
   * parent's daemon acknowledges it, and goes to each connected one now.
   */
  messageRead(record: RelayRecord, messageId: string): void {
    const entry: ForwardEntry = { receipt: newReportReceipt(), childId: record.childId, parentId: record.parentId, status: 'progress', text: '', at: new Date(this.now()).toISOString(), messageRead: messageId };
    this.keep(entry);
    this.settleRecord(entry.childId, false);
    const listeners = [...this.subscribers].filter((subscriber) => subscriber.parentIds.has(entry.parentId));
    for (const listener of listeners) listener.send(toReport(entry));
    this.log(`relay: kept the read of message ${messageId} by child ${record.childId} for parent ${record.parentId}${listeners.length ? ', and sent it' : ', whose daemon is not connected'}`);
  }

  /**
   * A restart this daemon did for a parent's daemon on another machine
   * finished. Its answer also went to the request, but a connection that
   * ended before then lost it, so the answer waits here as a report does,
   * until that daemon acknowledges it (issue #211).
   */
  restartAnswer(record: RelayRecord, requestId: string, answer: RelayRestartAnswer): void {
    const entry: ForwardEntry = { receipt: newReportReceipt(), childId: record.childId, parentId: record.parentId, status: 'progress', text: '', at: new Date(this.now()).toISOString(), restartAnswer: { requestId, answer } };
    this.keep(entry);
    this.settleRecord(entry.childId, false);
    const listeners = [...this.subscribers].filter((subscriber) => subscriber.parentIds.has(entry.parentId));
    for (const listener of listeners) listener.send(toReport(entry));
    this.log(`relay: kept the answer of restart ${requestId} of child ${record.childId} for parent ${record.parentId}${listeners.length ? ', and sent it' : ', whose daemon is not connected'}`);
  }

  /**
   * Keep the answer of a relay-retire until the parent's daemon takes it
   * (issue #242). It needs no relay record: the child's record here may be
   * gone by the time its pane closes.
   */
  retireAnswer(parentId: string, childId: string, requestId: string, answer: RelayRetireAnswer): void {
    // Named after the request, so the parent's daemon that took the answer directly acknowledges this copy too.
    const entry: ForwardEntry = { receipt: retireAnswerReceipt(requestId), childId, parentId, status: 'progress', text: '', at: new Date(this.now()).toISOString(), retireAnswer: { requestId, answer } };
    this.keep(entry);
    const listeners = [...this.subscribers].filter((subscriber) => subscriber.parentIds.has(parentId));
    for (const listener of listeners) listener.send(toReport(entry));
    this.log(`relay: kept the answer of retirement ${requestId} of child ${childId} for parent ${parentId}${listeners.length ? ', and sent it' : ', whose daemon is not connected'}`);
  }

  /** The answer kept for a relay-retire request that waits to be taken, for a repeat of the same request. */
  keptRetireAnswer(requestId: string): RelayRetireAnswer | undefined {
    return listForwards().find((entry) => entry.retireAnswer?.requestId === requestId)?.retireAnswer?.answer;
  }

  /**
   * The answer kept for a restart whose request lost its connection, while it
   * waits to be taken. A parent's daemon that asks about that request again
   * takes it from here (issue #366).
   */
  keptRestartAnswer(requestId: string): RelayRestartAnswer | undefined {
    return listForwards().find((entry) => entry.restartAnswer?.requestId === requestId)?.restartAnswer?.answer;
  }

  /**
   * A freed child on this machine sends its former parent a message (issue
   * #262). It waits in the outbox as a report does, under the parent's
   * registry id, which that parent's daemon subscribes to, and carries the
   * pair's token, which that daemon checks before the session sees it.
   */
  async peer(record: Pick<RelayRecord, 'childId'>, registryId: string, peer: NonNullable<ForwardEntry['peer']>, text: string, toName: string): Promise<string> {
    const entry: ForwardEntry = { receipt: newReportReceipt(), childId: record.childId, parentId: registryId, status: 'progress', text, at: new Date(this.now()).toISOString(), peer };
    const tooLong = overLong(entry);
    if (tooLong) throw new Error(`peer_send ${tooLong} Nothing was saved. Send a shorter message.`);
    this.keep(entry);
    this.settleRecord(entry.childId, false);
    const listeners = [...this.subscribers].filter((subscriber) => subscriber.parentIds.has(entry.parentId));
    const saved = `saved as ${entry.receipt} in ${relayOutboxPath(entry.receipt)}`;
    if (!listeners.length) return `Sent to ${toName} as message ${peer.id}: its daemon runs on another machine and is not connected to this one now, so the message is ${saved}, and that daemon collects it when it connects. Do not send it again.`;
    const outcome = new Promise<Outcome | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.acks.delete(entry.receipt);
        resolve(undefined);
      }, this.ackWaitMs);
      timer.unref?.();
      this.acks.set(entry.receipt, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
    for (const listener of listeners) listener.send(toReport(entry));
    const result = await outcome;
    if (!result) return `Sent to ${toName} as message ${peer.id}: its daemon has not acknowledged it yet. It is ${saved}, and it goes again whenever that daemon reconnects. Do not send it again.`;
    if (result.refused) throw new Error(`${toName}'s daemon refused the message: ${result.refused}. It stays in ${relayOutboxPath(entry.receipt)} and does not go again.`);
    return `Sent to ${toName} (${peer.to}) as message ${peer.id}: it reaches that session as an event at its next turn.`;
  }

  /** Say on the child's relay record how many of its reports wait, and remove the record of a gone child once none does. */
  private settleRecord(childId: string, forwarded: boolean): void {
    const pending = this.waiting().filter((entry) => entry.childId === childId);
    const waiting = reportsWaiting(childId, pending);
    if (pending.length === 0 && readRelayRecord(childId)?.retiredAt) {
      removeRelayRecord(childId);
      this.log(`relay: removed the record of child ${childId}, which is gone and has no report left to collect`);
      return;
    }
    updateRelayRecord(childId, (record) => {
      if (forwarded) record.lastForwardedAt = new Date(this.now()).toISOString();
      if (waiting === 0) delete record.unforwarded;
      else record.unforwarded = waiting;
    });
  }
}

/** The fields that make an entry a one-shot request or an answer, whose second delivery would repeat it (issues #428, #819). */
const ONE_SHOT = ['free', 'retire', 'teleport', 'restart', 'compact', 'peer', 'secretRequest', 'restartAnswer', 'retireAnswer', 'messageRead', 'secretTaken', 'secretDropped', 'secretEnded', 'depthRequest', 'verdict'] as const;

/** A report with nothing but its text and status, which a receipt makes safe to deliver twice. */
function isPlainReport(entry: ForwardEntry): boolean {
  return ONE_SHOT.every((field) => entry[field] === undefined);
}

/**
 * Why a report cannot cross to the parent's machine, or undefined when it can.
 * It crosses as one protocol line, and the parent's daemon cuts a connection
 * that sends a line longer than a frame.
 */
function overLong(entry: ForwardEntry): string | undefined {
  const line = formatReply({ type: 'relay-report', report: toReport(entry) }).length;
  if (line <= MAX_DAEMON_FRAME_BYTES) return undefined;
  return `text is too long to cross to the parent's machine: as one relay line it takes ${line} characters, over the ${MAX_DAEMON_FRAME_BYTES} a line may carry.`;
}

export function toReport(entry: ForwardEntry): RelayReport {
  return { receipt: entry.receipt, childId: entry.childId, parentId: entry.parentId, status: entry.status, text: entry.text, at: entry.at, ...(entry.via ? { via: entry.via } : {}), ...(entry.toolOffered !== undefined ? { toolOffered: entry.toolOffered } : {}), ...(entry.messageRead ? { messageRead: entry.messageRead } : {}), ...(entry.restartAnswer ? { restartAnswer: entry.restartAnswer } : {}), ...(entry.retire ? { retire: entry.retire } : {}), ...(entry.teleport ? { teleport: entry.teleport } : {}), ...(entry.restart ? { restart: entry.restart } : {}), ...(entry.compact ? { compact: entry.compact } : {}), ...(entry.free ? { free: entry.free } : {}), ...(entry.retireAnswer ? { retireAnswer: entry.retireAnswer } : {}), ...(entry.peer ? { peer: entry.peer } : {}), ...(entry.secretRequest ? { secretRequest: entry.secretRequest } : {}), ...(entry.depthRequest ? { depthRequest: entry.depthRequest } : {}), ...(entry.secretTaken ? { secretTaken: entry.secretTaken } : {}), ...(entry.secretDropped ? { secretDropped: entry.secretDropped } : {}), ...(entry.secretEnded ? { secretEnded: entry.secretEnded } : {}), ...(entry.verdict ? { verdict: entry.verdict } : {}) };
}

/** A report this machine's outbox hands to a daemon on another machine over a link it already holds there (issue #310). */
export interface ForwardLink {
  /** The machines this daemon holds a connection to now. */
  connectedHosts(): string[];
  forward(host: string, report: RelayReport): Promise<RelayForwardAnswer>;
}

/** What the forwarder needs of the outbox, so a test can drive it without files. */
export interface ForwardQueue {
  waiting(): ForwardEntry[];
  /** Whether a daemon of that parent's machine collects this machine's outbox now. */
  connected(parentId: string): boolean;
  /** The fourth argument says the daemon that answered serves the parent, which its taking of the forward proved. */
  ack(receipt: string, refused?: string, answer?: string, owner?: boolean): void;
}

/**
 * Hand each waiting entry to a daemon on another machine, over a link this
 * machine already holds there (issue #310). A parent's daemon dials the machine
 * of each child it holds, so it never dials a machine where its record marks
 * the child exited. The reports that wait there then have no collector, and
 * this machine's outbox keeps them forever. Its own links can carry them
 * instead: the parent's daemon takes a report for a child it holds, and its
 * receipt makes a second copy harmless.
 *
 * An entry that a connected parent daemon already collects is skipped, so a
 * report never goes out both ways. A link that holds no such parent answers
 * `unknown`, and the next one is tried. A refusal keeps the entry, marked
 * refused, and the child is told. Returns how many entries left the outbox.
 */
export async function forwardWaiting(queue: ForwardQueue, links: ForwardLink, log: (line: string) => void = () => {}, inFlight = new Set<string>()): Promise<number> {
  const hosts = links.connectedHosts();
  if (!hosts.length) return 0;
  let sent = 0;
  for (const entry of queue.waiting()) {
    if (queue.connected(entry.parentId) || inFlight.has(entry.receipt)) continue;
    // A freeing a child asks for crosses only a subscription that stated a protocol which serves it: this path cannot ask.
    if (entry.free) continue;
    inFlight.add(entry.receipt);
    try {
      for (const host of hosts) {
        const answer = await links.forward(host, toReport(entry));
        if (answer.unknown) continue;
        if (answer.refused) {
          queue.ack(entry.receipt, answer.refused, undefined, true);
          log(`relay: machine ${host} refused report ${entry.receipt} from child ${entry.childId}: ${answer.refused}`);
        } else {
          queue.ack(entry.receipt, undefined, answer.answer, true);
          sent += 1;
          log(`relay: machine ${host} took report ${entry.receipt} from child ${entry.childId} for parent ${entry.parentId}, over the link this machine holds there`);
        }
        break;
      }
    } catch (error) {
      log(`relay: could not hand report ${entry.receipt} from child ${entry.childId} to a machine this daemon reaches: ${(error as Error).message}`);
    } finally {
      inFlight.delete(entry.receipt);
    }
  }
  return sent;
}

/** The words a parent's daemon that predates verdicts shows for one, as a progress report. */
function verdictText(record: RelayRecord, verdict: RelayVerdict): string {
  if (verdict.event === 'stuck') return verdict.call ? `${record.name} has been inside one ${verdict.call.tool} call since ${verdict.call.since}, with no result recorded, on its own machine.` : `${record.name} has produced nothing since ${verdict.quietSince ?? 'its last activity'}, and herdr on its machine has no status for it.`;
  if (verdict.event === 'mute') return `${record.name} cannot report: ${verdict.mute?.why ?? 'its session offers no parent_report'}.`;
  if (verdict.event === 'heard') return `${record.name} can report again.`;
  if (verdict.event === 'released') return `${record.name}'s machine hands judging back to its parent.`;
  if (verdict.event === 'judging') return `${record.name} is judged on its own machine from now on, in pane ${verdict.paneId ?? 'unknown'}.`;
  if (verdict.event === 'inactive') return `${record.name} has been quiet since ${verdict.quietSince ?? 'its last activity'} on its own machine.`;
  return `${record.name} finished turn ${verdict.completionSeq ?? 'unnumbered'} on its own machine${verdict.turnFailed ? `, which failed: ${verdict.turnFailed.message}` : ''}.`;
}
