// Every request that someone made and that has not finished: a restart a
// session asked for of itself, a teleport a child asked for, a crossing under
// way, and the requests a far machine keeps for its parent's daemon (step 4 of
// docs/design-matrix.md). This module is the only writer of those fields.
// Every other module reads them through the phases below and changes them
// only through the transitions, so no module decides on its own when a
// request is over. `test/unit/requests-owner.test.ts` fails on a write
// anywhere else, and the types declare each owned field `readonly`, so the
// typecheck fails on a write through any alias too.
//
// Four defects on the night of 27 to 28 November 2026 came from that kind of
// decision taken in four places: a restart that waited forever (#220), a
// request whose act refused and left nothing to end it (#228), a retirement
// that claimed a removal it did not perform (#273, now `retire.ts`'s alone),
// and a wait whose stored bound outlived the wait that a new daemon armed.
//
// The fields stay flat on the records, where older daemons that take over the
// same registry read them. The phase is a pure function of the stored fields,
// in `restartPhase`, `teleportPhase` and `crossingPhase`, and each transition
// moves only along `TRANSITIONS`.
//
// A request is in one phase:
//
//   phase      means                                                             bound
//   requested  Recorded, and no daemon waits on it. The next service that        requestedAt + RESTART_DEFER_MS
//              starts for the session arms it or gives it up.
//   waiting    A daemon waits for the session's turn to end.                     wait.until
//   acted      The turn ended and the act took the request. It has not           wait.until (restart, reset to
//              answered yet.                                                     ACT_BOUND_MS when taken), or
//                                                                                moving.until (crossing)
//   answered   The act ran. Nothing is in flight.                                none
//   stalled    It gave up: the bound passed, or the act refused. The reason      none
//              stays until the next request.
//   failed     The act closed the pane and could not start the session again    none
//              (`restartFailed`, `crossingFailed`, owned by incarnation.ts).
//   in-doubt   The far machine's answer was lost with the connection             at + IN_DOUBT_BOUND_MS
//              (`restartInDoubt`, owned by incarnation.ts). The relay link
//              asks again as it reconnects (`settleRestartDoubt`).
//
// Every phase that is in flight (requested, waiting, acted, in-doubt) has a
// time by which it ends: a transition into it takes the bound as an argument
// the typecheck requires, and a record an older daemon wrote without one gets
// the bound its kind defaults to. `bellwether doctor` prints each with its
// bound and its owner, and a `fail` line once one outlives its bound.
//
// A parent's service is what arms, acts on and ends a request, so a request on
// a record whose parent has no session connected has nobody left to end it.
// The prune gives such a request up once its bound has passed (`restartOrphaned`
// and `teleportOrphaned` answer which, and `retirementOrphaned` in retire.ts is
// the third), and doctor reports it as `info` rather than `fail` (issue #338).
// A crossing under way and a restart in doubt stay as they are, because the
// daemon that runs the crossing and the relay link that keeps the answer do not
// end with a session.
//
// Which field holds each phase, and which transition writes it:
//
//   field                 phase         written by                         cleared by
//   restartReceipt        (kept)        restartFromAfarRequested          never
//   restartRequestedAt    requested,    restartRequested                   restartTaken, restartAnswered,
//                         waiting                                          restartStalled, restartFailedEnds
//   restartWait           waiting,      restartRequested, restartArmed,    restartAnswered, restartStalled,
//                         acted         restartTaken, waitStatusSeen        restartFailedEnds, restartDisarmed
//   restartRoute          waiting       restartRequested                   restartTaken, restartAnswered, restartStalled
//   restartNudge          waiting       restartRequested                   restartTaken, restartAnswered, restartStalled
//   restartStalled        stalled       restartStalled                     restartRequested
//   restartedAt           answered      restartAnswered                    never
//   teleportRequest       waiting,      teleportRequested, teleportArmed,  teleportAnswered, teleportStalled,
//                         acted         waitStatusSeen, teleportTaken      teleportCancelled, crossingEnded
//   teleportStalled       stalled       teleportStalled, crossingEnded     teleportRequested
//   teleportTell          stalled,      teleportAnswered, teleportStalled   teleportTold
//                         answered      (a teleport its parent asked for)
//   moving                acted         crossingBegun, crossingStep,       crossingEnded
//                                       keepCrossing
//   retireRequest,        requested     relayRequestSaved                  relayRequestAnswered
//   teleportRequest,
//   restartRequest
//   (relay record)
//   depthFarGrants        in doubt      farDepthSaved                      farDepthAnswered
//
// A depth grant to a child on another machine goes on the child's record
// before it is sent (issue #610), and leaves it only after the answer was
// recorded as a grant, so a crash at any step leaves it saved, and the relay
// link sends it again when it comes up. model/DepthRelay.tla checks the order.
//
// A parent that asks for a teleport on a working child gets a request of its
// own, with `by: 'parent'` (issue #398). The parent's service waits on it and
// acts on it, and the child's own service leaves it alone, so one request has
// one waiter. Only such a request can be cancelled: the child asked for its
// own, and its parent ends that by asking the child.
import type { RelayRecord } from './relay-records.ts';
import type { ChildRecord, CompactRequestRecord, Crossing, FarDepthGrant, ParentRecord, RestartCard, RestartStall, RestartWait, TeleportRequestRecord, TeleportTell } from './types.ts';

/** How long a self-restart or a self-teleport waits for its session's turn to end (issue #188). */
export const RESTART_DEFER_MS = 5 * 60_000;

/**
 * How long a compaction's act may run once it took the request: the ask to
 * compact, and the wait for the proof in the transcript. One Claude Code
 * compaction of a session near its context limit took 127 s, so this leaves
 * room over that.
 */
export const COMPACT_ACT_BOUND_MS = 5 * 60_000;

/** How long a restart's act may run once it took the request: the close hold, the startup hold and the harness's start, with room. */
export const ACT_BOUND_MS = 5 * 60_000;
/**
 * How long a crossing may run, which bounds a teleport whose request the
 * crossing took and whose mark has not gone on yet. It names the same window
 * `MOVE_WINDOW_MS` does in carry.ts, which re-exports nothing from here and
 * would close a cycle if it did.
 */
const CROSSING_WINDOW_MS = 15 * 60_000;
/** How long a lost far answer may stay in doubt before doctor fails it. The relay retries with backoff well inside this. */
export const IN_DOUBT_BOUND_MS = 60 * 60_000;
/** How long a widening self-restart waits on the operator's card before it gives up. */
export const APPROVAL_BOUND_MS = 24 * 60 * 60_000;

export type RequestPhase = 'requested' | 'approving' | 'waiting' | 'acted' | 'answered' | 'stalled' | 'failed' | 'in-doubt';
export type RequestKind = 'restart' | 'teleport' | 'crossing' | 'retire' | 'depth' | 'compact';

/** What can happen to a request. Only a teleport a parent asked for can be cancelled (issue #398). */
export type RequestEvent = 'request' | 'ask' | 'approve' | 'arm' | 'disarm' | 'status' | 'take' | 'answer' | 'stall' | 'fail' | 'cancel' | 'unconnected';

/** The phases a request is in flight in, each of which carries a bound. */
export const IN_FLIGHT: readonly RequestPhase[] = ['requested', 'approving', 'waiting', 'acted', 'in-doubt'];

/**
 * Every move the machine allows, from each phase on each event. A pair left
 * out is refused, and the record stays as it was. `none` is a record that
 * never asked.
 */
export const TRANSITIONS: Record<RequestPhase | 'none', Partial<Record<RequestEvent, RequestPhase | 'none'>>> = {
  none: {
    unconnected: 'stalled',
    request: 'waiting',
    // A self-restart that widens waits on the operator's card first (issue #884).
    ask: 'approving',
    // A direct agent_restart by a parent asks nothing first, and its act still answers.
    answer: 'answered',
  },
  requested: {
    // A request with nothing waiting on it is replaced by a new one (issue #220).
    request: 'waiting',
    // A self-restart that widens waits on the operator's card first (issue #884).
    ask: 'approving',
    // The next service for the session arms it again, with a full bound.
    arm: 'waiting',
    // A direct restart took it, or the record shows the restart ran after it.
    take: 'acted',
    answer: 'answered',
    stall: 'stalled',
    fail: 'failed',
    // Its parent withdrew it before anything waited on it (issue #398).
    cancel: 'none',
  },
  approving: {
    // The operator approved on the card: the request is a plain one again, with the approval on it, and arms.
    approve: 'requested',
    // The operator declined, or the card's bound passed, before anything waited on the turn.
    stall: 'stalled',
    answer: 'answered',
    // Its parent withdrew it while the card waited (issue #398).
    cancel: 'none',
  },
  waiting: {
    // A second call while one waits is answered with the wait, and never writes. A new daemon arms the wait again.
    arm: 'waiting',
    status: 'waiting',
    // The daemon stopped mid-wait: the request stays for the next daemon.
    disarm: 'requested',
    take: 'acted',
    answer: 'answered',
    // The bound passed, or the act refused before it closed anything (issues #220, #228).
    stall: 'stalled',
    fail: 'failed',
    // Its parent withdrew it while it waited for a turn to end (issue #398).
    cancel: 'none',
  },
  acted: {
    unconnected: 'stalled',
    status: 'acted',
    answer: 'answered',
    // The daemon stopped between the take and the crossing's mark: the next service waits on it again.
    arm: 'waiting',
    // The act refused or threw without a failure mark: the reason stays rather than nothing.
    stall: 'stalled',
    fail: 'failed',
  },
  answered: { unconnected: 'stalled', request: 'waiting', answer: 'answered' },
  stalled: { unconnected: 'stalled', request: 'waiting', answer: 'answered' },
  failed: { unconnected: 'stalled', request: 'waiting', answer: 'answered' },
  // The far daemon hands its kept answer over; incarnation.ts settles the doubt.
  'in-doubt': { answer: 'answered', fail: 'failed', stall: 'stalled' },
};

/** The phase a request moves to on an event, or undefined when the machine refuses the move. */
export function next(phase: RequestPhase | 'none', event: RequestEvent): RequestPhase | 'none' | undefined {
  return TRANSITIONS[phase][event];
}

/** The restart fields a parent record and a child record both carry. */
export interface RestartHolder {
  readonly restartRequestedAt?: string;
  readonly restartWait?: RestartWait;
  readonly restartStalled?: RestartStall;
  readonly restartedAt?: string;
  readonly restartReceipt?: string;
  readonly restartRoute?: ChildRecord['restartRoute'];
  readonly restartCard?: RestartCard;
  readonly restartNudge?: ChildRecord['restartNudge'];
  readonly restartFailed?: ChildRecord['restartFailed'];
  readonly restartInDoubt?: ChildRecord['restartInDoubt'];
}

type Writable<T> = { -readonly [K in keyof T]: T[K] };
function writable<T>(record: T): Writable<T> {
  return record as Writable<T>;
}

/** The phase of a restart, from the stored fields. */
export function restartPhase(holder: RestartHolder): RequestPhase | 'none' {
  if (holder.restartInDoubt) return 'in-doubt';
  if (holder.restartRequestedAt) {
    if (holder.restartCard) return 'approving';
    return holder.restartWait ? 'waiting' : 'requested';
  }
  if (holder.restartWait) return 'acted';
  if (holder.restartFailed) return 'failed';
  if (holder.restartStalled && !(holder.restartedAt && holder.restartedAt >= holder.restartStalled.at)) return 'stalled';
  if (holder.restartedAt) return 'answered';
  return 'none';
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Apply a move when the table allows it, and say whether it did. */
function move(phase: RequestPhase | 'none', event: RequestEvent, apply: () => void): boolean {
  if (!next(phase, event)) return false;
  apply();
  return true;
}

export interface Bound {
  /** The pane whose turn the request waits on. */
  paneId: string;
  /** When the wait gives up. Required: no request waits without one. */
  until: string;
}

/**
 * A session asked to be restarted once its turn ends. The nudge the caller
 * chose goes on the record in the same write, so whichever daemon acts on the
 * request sends what the caller asked for; absent, the act sends the default.
 */
export function restartRequested(holder: RestartHolder, at: string, bound: Bound, route?: ChildRecord['restartRoute'], nudge?: ChildRecord['restartNudge']): boolean {
  return move(restartPhase(holder), 'request', () => {
    const entry = writable(holder);
    entry.restartRequestedAt = at;
    entry.restartWait = { until: bound.until, paneId: bound.paneId };
    delete entry.restartStalled;
    delete entry.restartCard;
    if (route) entry.restartRoute = route;
    else delete entry.restartRoute;
    if (nudge === undefined) delete entry.restartNudge;
    else entry.restartNudge = nudge;
  });
}

/**
 * A child on another machine asked its parent's daemon to restart it (issue
 * #880). The request is a self-restart's, and the receipt its machine gave it
 * stays on the record after the request ends, so a second delivery of that
 * same request is taken once.
 */
export function restartFromAfarRequested(holder: RestartHolder, at: string, bound: Bound, receipt: string, route?: ChildRecord['restartRoute'], nudge?: ChildRecord['restartNudge'], card?: RestartCard): boolean {
  return move(restartPhase(holder), 'request', () => {
    const entry = writable(holder);
    entry.restartRequestedAt = at;
    if (card) {
      entry.restartCard = card;
      delete entry.restartWait;
    } else {
      entry.restartWait = { until: bound.until, paneId: bound.paneId };
    }
    entry.restartReceipt = receipt;
    delete entry.restartStalled;
    if (route) entry.restartRoute = route;
    else delete entry.restartRoute;
    if (nudge === undefined) delete entry.restartNudge;
    else entry.restartNudge = nudge;
  });
}

/**
 * A self-restart that widens waits on the operator's card for the answer
 * (issue #884). The request sits on the record with the card it waits on, so a
 * daemon that starts again watches the same card.
 */
export function restartAwaitingCard(holder: RestartHolder, at: string, card: RestartCard, route?: ChildRecord['restartRoute'], nudge?: ChildRecord['restartNudge']): boolean {
  return move(restartPhase(holder), 'ask', () => {
    const entry = writable(holder);
    entry.restartRequestedAt = at;
    entry.restartCard = card;
    delete entry.restartWait;
    delete entry.restartStalled;
    if (route) entry.restartRoute = route;
    else delete entry.restartRoute;
    if (nudge === undefined) delete entry.restartNudge;
    else entry.restartNudge = nudge;
  });
}

/**
 * The operator approved on the card: the approval goes on the change the
 * request carries, the card leaves the record, and the request waits for its
 * turn again as any requested restart does.
 */
export function restartApproved(holder: RestartHolder, at: string): boolean {
  return move(restartPhase(holder), 'approve', () => {
    const entry = writable(holder);
    const card = holder.restartCard as RestartCard;
    const route = holder.restartRoute ?? {};
    entry.restartRoute = { ...route, args: { ...(route.args ?? {}), approval: { card: card.card, at } } };
    delete entry.restartCard;
  });
}

/** A daemon waits on a request again, with a fresh bound. */
export function restartArmed(holder: RestartHolder, bound: Bound): boolean {
  return move(restartPhase(holder), 'arm', () => {
    writable(holder).restartWait = { until: bound.until, paneId: bound.paneId };
  });
}

/** The daemon that waited stopped: the request stays for the next one, and nothing waits on it now. */
export function restartDisarmed(holder: RestartHolder): boolean {
  return move(restartPhase(holder), 'disarm', () => {
    delete writable(holder).restartWait;
  });
}

/** Keep the status herdr reports for the waiting pane, for a second call and doctor. */
export function waitStatusSeen(wait: RestartWait | undefined, status: string, at = new Date().toISOString()): void {
  if (!wait) return;
  const entry = writable(wait);
  entry.status = status;
  entry.statusSince = at;
}

/** The turn ended and the act took the request: it now has the act's bound. */
export function restartTaken(holder: RestartHolder, paneId: string, now = Date.now()): boolean {
  return move(restartPhase(holder), 'take', () => {
    const entry = writable(holder);
    entry.restartWait = { ...(holder.restartWait ?? {}), paneId: holder.restartWait?.paneId ?? paneId, until: iso(now + ACT_BOUND_MS), acting: iso(now) };
    delete entry.restartRequestedAt;
    delete entry.restartRoute;
    delete entry.restartCard;
    delete entry.restartNudge;
  });
}

/** The act ran: the session runs again on its session. */
export function restartAnswered(holder: RestartHolder, at: string): boolean {
  return move(restartPhase(holder), 'answer', () => {
    const entry = writable(holder);
    entry.restartedAt = at;
    delete entry.restartRequestedAt;
    delete entry.restartWait;
    delete entry.restartRoute;
    delete entry.restartCard;
    delete entry.restartNudge;
  });
}

/** The request gave up: its bound passed, or its act refused. The reason stays until the next request. */
export function restartStalled(holder: RestartHolder, reason: string, at = new Date().toISOString()): boolean {
  const requestedAt = holder.restartRequestedAt;
  const paneId = holder.restartWait?.paneId;
  return move(restartPhase(holder), 'stall', () => {
    const entry = writable(holder);
    entry.restartStalled = { at, ...(requestedAt ? { requestedAt } : {}), ...(paneId ? { paneId } : {}), reason };
    delete entry.restartRequestedAt;
    delete entry.restartWait;
    delete entry.restartRoute;
    delete entry.restartCard;
    delete entry.restartNudge;
  });
}

/**
 * The harness started and its session never said hello, as when it stops on a
 * question nobody answers. The restart is not done, so restartedAt stays unwritten.
 */
export function restartUnconnected(holder: RestartHolder, reason: string, at = new Date().toISOString()): boolean {
  return move(restartPhase(holder), 'unconnected', () => {
    const entry = writable(holder);
    entry.restartStalled = { at, reason, unconnected: true };
    delete entry.restartRequestedAt;
    delete entry.restartWait;
    delete entry.restartRoute;
    delete entry.restartCard;
    delete entry.restartNudge;
  });
}

/** The session of an unconnected restart said hello after all: the restart is done now. */
export function restartConnected(holder: RestartHolder, at = new Date().toISOString()): boolean {
  if (!holder.restartStalled?.unconnected) return false;
  delete writable(holder).restartStalled;
  writable(holder).restartedAt = at;
  return true;
}

/** The parent has its one event about an unconnected restart. */
export function restartUnconnectedTold(holder: RestartHolder): void {
  const stall = holder.restartStalled;
  if (stall?.unconnected) writable(holder).restartStalled = { ...stall, told: true };
}

/** The act closed the pane and failed to start the session: incarnation.ts records the failure, and the request ends. */
export function restartFailedEnds(holder: RestartHolder): boolean {
  return move(restartPhase(holder), 'fail', () => {
    const entry = writable(holder);
    delete entry.restartRequestedAt;
    delete entry.restartWait;
    delete entry.restartRoute;
    delete entry.restartCard;
    delete entry.restartNudge;
  });
}

/** Whether the record shows the restart ran after it was asked for. */
export function restartRanSince(holder: RestartHolder): boolean {
  return Boolean(holder.restartRequestedAt && holder.restartedAt && holder.restartedAt >= holder.restartRequestedAt);
}

// A teleport that waits for the child's turn to end: the child's own ask
// (issue #226), or its parent's on a working child (issue #398).

type TeleportHolder = Pick<ChildRecord, 'name' | 'teleportRequest' | 'teleportStalled' | 'teleportTell' | 'moving' | 'crossingFailed'>;

/** The phase of a teleport that waits for the child's turn, from the stored fields. */
export function teleportPhase(child: TeleportHolder): RequestPhase | 'none' {
  const asked = child.teleportRequest;
  if (asked) {
    if (child.moving?.verb === 'teleport' || asked.takenAt) return 'acted';
    return asked.wait ? 'waiting' : 'requested';
  }
  if (child.crossingFailed?.verb === 'teleport') return 'failed';
  if (child.teleportStalled) return 'stalled';
  return 'none';
}

export interface TeleportAsk {
  at: string;
  machine: string;
  cwd?: string;
  reason?: string;
  acceptLoss?: boolean;
  /** Lift the unsent-text refusal on the source pane of an adopted child (issue #858), as `restartNudge` rides a restart request. */
  closeAdopted?: boolean;
  /** Who asked, and the harness it asked to resume as (issue #398). Absent reads as the child's own ask. */
  by?: 'self' | 'parent';
  kind?: string;
  /** The pi pair the child runs on at the destination, when the pair its session uses is not offered there. */
  modelMap?: Record<string, string>;
}

/** A teleport waits for the child's turn to end: its own ask, or its parent's. */
export function teleportRequested(child: TeleportHolder, ask: TeleportAsk, bound: Bound): boolean {
  return move(teleportPhase(child), 'request', () => {
    const entry = writable(child);
    entry.teleportRequest = { at: ask.at, machine: ask.machine, ...(ask.cwd ? { cwd: ask.cwd } : {}), ...(ask.reason ? { reason: ask.reason } : {}), ...(ask.acceptLoss ? { acceptLoss: true } : {}), ...(ask.closeAdopted ? { closeAdopted: true } : {}), ...(ask.by ? { by: ask.by } : {}), ...(ask.kind ? { kind: ask.kind } : {}), ...(ask.modelMap ? { modelMap: ask.modelMap } : {}), wait: { until: bound.until, paneId: bound.paneId } };
    delete entry.teleportStalled;
  });
}

/**
 * A daemon waits on a teleport request again, with a fresh bound, so doctor
 * never reads the bound of a wait that ended with its daemon. A request the
 * crossing took but never marked moving came from a daemon that stopped before
 * it began the crossing: the take goes with it, and the wait starts over.
 */
export function teleportArmed(child: TeleportHolder, bound: Bound): boolean {
  const asked = child.teleportRequest;
  if (!asked) return false;
  return move(teleportPhase(child), 'arm', () => {
    const entry = writable(child);
    if (child.moving) return;
    const { takenAt: _taken, ...waiting } = asked;
    entry.teleportRequest = { ...waiting, wait: { until: bound.until, paneId: bound.paneId } };
  });
}

/**
 * The turn ended and the crossing takes the request (issue #398). From here no
 * cancel reaches the child: its session is about to stop, and the crossing
 * either carries it or puts it back where it was.
 */
export function teleportTaken(child: TeleportHolder, at = new Date().toISOString()): boolean {
  return move(teleportPhase(child), 'take', () => {
    const entry = writable(child);
    if (entry.teleportRequest) entry.teleportRequest = { ...entry.teleportRequest, takenAt: at };
  });
}

/**
 * The parent withdrew the teleport it asked for, while it still waited for the
 * child's turn (issue #398). A teleport the child asked for is not the
 * parent's to withdraw: it ends that by asking the child to stop.
 */
export function teleportCancelled(child: TeleportHolder): boolean {
  return move(teleportPhase(child), 'cancel', () => {
    delete writable(child).teleportRequest;
  });
}

/**
 * The teleport ran. One the parent asked for leaves the text that tells the
 * parent so, which `teleportTold` clears once the watcher offered it.
 */
export function teleportAnswered(child: TeleportHolder, tell?: string, at = new Date().toISOString()): boolean {
  const asked = child.teleportRequest;
  return move(teleportPhase(child), 'answer', () => {
    const entry = writable(child);
    delete entry.teleportRequest;
    if (tell && asked?.by === 'parent') entry.teleportTell = { at, requestedAt: asked.at, text: tell };
  });
}

/** How the teleport a parent asked for ended, once the crossing answered it (issue #398). */
export function teleportTells(child: TeleportHolder, text: string, at = new Date().toISOString(), requestedAt = new Date().toISOString()): void {
  const entry = writable(child);
  entry.teleportTell = { at, requestedAt, text };
}

/** The teleport gave up: its bound passed, or the crossing refused. */
/**
 * The teleport gave up: its bound passed, or the crossing refused. A parent
 * that asked reads it as one line that names the ask, which the watcher offers
 * once.
 */
export function teleportStalled(child: TeleportHolder, reason: string, paneId: string | undefined, at = new Date().toISOString()): boolean {
  const asked = child.teleportRequest;
  return move(teleportPhase(child), 'stall', () => {
    const entry = writable(child);
    entry.teleportStalled = { at, ...(asked?.at ? { requestedAt: asked.at } : {}), ...(paneId ? { paneId } : {}), machine: asked?.machine, reason };
    delete entry.teleportRequest;
    if (asked?.by === 'parent' && asked.at) entry.teleportTell = { at, requestedAt: asked.at, text: `The teleport of ${child.name} you asked for at ${asked.at} did not run: ${reason}` };
  });
}

/** The watcher handed the parent how its teleport ended; the parent hears it once. */
export function teleportTold(child: Pick<ChildRecord, 'teleportTell'>): boolean {
  if (!child.teleportTell) return false;
  delete writable(child).teleportTell;
  return true;
}

// A compaction a session asked for itself, or its parent asked for it, which
// waits for the session's turn to end (agent_compact).

type CompactHolder = Pick<ChildRecord, 'compactRequest' | 'compactStalled' | 'compactedAt'> & Partial<Pick<ChildRecord, 'compactTell' | 'compactReceipt'>>;

/** What a call to agent_compact asks the record to keep until the turn ends. */
export interface CompactAsk {
  at: string;
  /** Who asked: the session itself, or the parent of a child. */
  by?: 'self' | 'parent';
  /** The text for `/compact <instructions>`, or pi's compaction. */
  instructions?: string;
  /** The nudge the session reads once compacted: the words, or false for none. */
  nudge?: string | false;
  /** The receipt of a request a child on another machine sent, taken once. */
  receipt?: string;
}

/** The phase of a compaction request, from the stored fields. */
export function compactPhase(holder: CompactHolder): RequestPhase | 'none' {
  const asked: CompactRequestRecord | undefined = holder.compactRequest;
  if (asked) {
    if (asked.takenAt) return 'acted';
    return asked.wait ? 'waiting' : 'requested';
  }
  if (holder.compactStalled && !(holder.compactedAt && holder.compactedAt >= holder.compactStalled.at)) return 'stalled';
  if (holder.compactedAt) return 'answered';
  return 'none';
}

/** A session asked to be compacted once its turn ends. */
export function compactRequested(holder: CompactHolder, ask: CompactAsk, bound: Bound): boolean {
  return move(compactPhase(holder), 'request', () => {
    const entry = writable(holder);
    entry.compactRequest = {
      at: ask.at,
      ...(ask.by ? { by: ask.by } : {}),
      ...(ask.instructions ? { instructions: ask.instructions } : {}),
      ...(ask.nudge === undefined ? {} : { nudge: ask.nudge }),
      wait: { until: bound.until, paneId: bound.paneId },
    };
    if (ask.receipt) entry.compactReceipt = ask.receipt;
    delete entry.compactStalled;
  });
}

/** A daemon waits on a compaction request again, with a fresh bound. A request the act took is never armed: the act waits for its proof. */
export function compactArmed(holder: CompactHolder, bound: Bound): boolean {
  const asked = holder.compactRequest;
  if (!asked || asked.takenAt) return false;
  return move(compactPhase(holder), 'arm', () => {
    writable(holder).compactRequest = { ...asked, wait: { until: bound.until, paneId: bound.paneId } };
  });
}

/** The daemon that waited stopped: the request stays for the next one, and nothing waits on it now. */
export function compactDisarmed(holder: CompactHolder): boolean {
  return move(compactPhase(holder), 'disarm', () => {
    const asked = holder.compactRequest;
    if (!asked) return;
    const { wait: _wait, ...rest } = asked;
    writable(holder).compactRequest = rest;
  });
}

/**
 * The turn ended and the act takes the request, with the act's bound. From
 * here nothing asks the session to compact a second time: the act waits for
 * the proof the transcript carries.
 */
export function compactTaken(holder: CompactHolder, paneId: string, now = Date.now()): boolean {
  return move(compactPhase(holder), 'take', () => {
    const asked = holder.compactRequest;
    if (!asked) return;
    writable(holder).compactRequest = { ...asked, takenAt: iso(now), wait: { ...(asked.wait ?? {}), paneId: asked.wait?.paneId ?? paneId, until: iso(now + COMPACT_ACT_BOUND_MS), acting: iso(now) } };
  });
}

/** The act proved the session compacted. One its parent asked for leaves the text that tells the parent so. */
export function compactAnswered(holder: CompactHolder, at: string, tell?: string): boolean {
  const asked = holder.compactRequest;
  return move(compactPhase(holder), 'answer', () => {
    const entry = writable(holder);
    delete entry.compactRequest;
    entry.compactedAt = at;
    if (tell && asked?.by === 'parent') entry.compactTell = { at, requestedAt: asked.at, text: tell };
  });
}

/** The compaction gave up: its bound passed, the act refused, or no proof came. A parent that asked reads it as one line, offered once. */
export function compactStalled(holder: CompactHolder, reason: string, tell?: string, at = new Date().toISOString()): boolean {
  const asked = holder.compactRequest;
  return move(compactPhase(holder), 'stall', () => {
    const entry = writable(holder);
    entry.compactStalled = { at, ...(asked?.at ? { requestedAt: asked.at } : {}), ...(asked?.wait?.paneId ? { paneId: asked.wait.paneId } : {}), reason };
    delete entry.compactRequest;
    if (asked?.by === 'parent' && asked.at) entry.compactTell = { at, requestedAt: asked.at, text: tell ?? `The compaction you asked for at ${asked.at} did not run: ${reason}` };
  });
}

/** The watcher handed the parent how its compaction ended; the parent hears it once. */
export function compactTold(child: Pick<ChildRecord, 'compactTell'>): boolean {
  if (!child.compactTell) return false;
  delete writable(child).compactTell;
  return true;
}

// A teleport a parent session asked for itself (issue #383).

type ParentTeleportHolder = Pick<ParentRecord, 'teleportRequest' | 'teleportStalled' | 'crossing' | 'parentCrossingFailed'>;

/** The phase of a teleport a parent asked for, from the stored fields. */
export function parentTeleportPhase(parent: ParentTeleportHolder): RequestPhase | 'none' {
  const asked = parent.teleportRequest;
  if (asked) {
    if (parent.crossing && parent.crossing.stage !== 'checked' && parent.crossing.stage !== 'copied') return 'acted';
    return asked.wait ? 'waiting' : 'requested';
  }
  if (parent.parentCrossingFailed) return 'failed';
  if (parent.teleportStalled) return 'stalled';
  return 'none';
}

/** A parent session asked to be teleported once its turn ends. */
export function parentTeleportRequested(parent: ParentTeleportHolder, ask: TeleportAsk, bound: Bound): boolean {
  return move(parentTeleportPhase(parent), 'request', () => {
    const entry = writableParent(parent);
    entry.teleportRequest = { at: ask.at, machine: ask.machine, ...(ask.cwd ? { cwd: ask.cwd } : {}), ...(ask.reason ? { reason: ask.reason } : {}), ...(ask.acceptLoss ? { acceptLoss: true } : {}), wait: { until: bound.until, paneId: bound.paneId } };
    delete entry.teleportStalled;
  });
}

/** A daemon waits on a parent's teleport request again, with a fresh bound. */
export function parentTeleportArmed(parent: ParentTeleportHolder, bound: Bound): boolean {
  const asked = parent.teleportRequest;
  if (!asked) return false;
  return move(parentTeleportPhase(parent), 'arm', () => {
    writableParent(parent).teleportRequest = { ...asked, wait: { until: bound.until, paneId: bound.paneId } };
  });
}

/** The teleport ran, so the request is over. */
export function parentTeleportAnswered(parent: ParentTeleportHolder): boolean {
  return move(parentTeleportPhase(parent), 'answer', () => {
    delete writableParent(parent).teleportRequest;
  });
}

/** The teleport gave up: its bound passed, or the crossing refused. */
export function parentTeleportStalled(parent: ParentTeleportHolder, reason: string, paneId: string | undefined, at = new Date().toISOString()): boolean {
  const asked = parent.teleportRequest;
  if (!asked) return false;
  return move(parentTeleportPhase(parent), 'stall', () => {
    const entry = writableParent(parent);
    entry.teleportStalled = { at, requestedAt: asked.at, ...(paneId ? { paneId } : {}), machine: asked.machine, reason };
    delete entry.teleportRequest;
  });
}

/** The fields of a parent record this module alone may write. */
type WritableParent = { -readonly [K in keyof ParentTeleportHolder]: ParentTeleportHolder[K] };
function writableParent(record: ParentTeleportHolder): WritableParent {
  return record as WritableParent;
}

// A crossing under way: a move or a teleport that runs (issue #226).

/** The phase of a crossing mark. A mark is always an act under way, with its own bound. */
export function crossingPhase(child: Pick<ChildRecord, 'moving' | 'crossingFailed'>): RequestPhase | 'none' {
  if (child.moving) return 'acted';
  if (child.crossingFailed) return 'failed';
  return 'none';
}

/** A crossing begins. `until` is part of the mark, so a crossing never runs without a bound. */
export function crossingBegun(child: Pick<ChildRecord, 'moving'>, mark: Crossing): void {
  writable(child).moving = mark;
}

/** A crossing finished a step. Only the daemon that runs it writes its steps. */
export function crossingStep(child: Pick<ChildRecord, 'moving'>, daemon: string, change: Partial<Crossing>): boolean {
  if (child.moving?.daemon !== daemon) return false;
  writable(child).moving = { ...child.moving, ...change };
  return true;
}

/** Keep on a copy of the record the mark a hook wrote to the stored one, so a later write of the copy does not drop it. */
export function keepCrossing(child: Pick<ChildRecord, 'moving'>, mark: Crossing | undefined): void {
  if (mark) writable(child).moving = mark;
}

/** A copy of the record with no crossing mark, for a resume that must not refuse a child as being moved. */
export function withoutCrossing<T extends Pick<ChildRecord, 'moving'>>(child: T): T {
  const copy = { ...child };
  delete writable(copy).moving;
  return copy;
}

/**
 * A crossing ended. A teleport the child asked for itself ends with it: the
 * crossing it asked for ran, or was undone. Without this a daemon that
 * recovered the crossing left the request standing, and the next service
 * armed a second teleport of a child already at its destination.
 */
export function crossingEnded(child: TeleportHolder, outcome: { ran: true } | { ran: false; reason: string }): void {
  const verb = child.moving?.verb;
  const entry = writable(child);
  delete entry.moving;
  if (verb !== 'teleport' || !child.teleportRequest) return;
  if (outcome.ran) teleportAnswered(child);
  else teleportStalled(child, outcome.reason, child.teleportRequest.wait?.paneId);
}

// The requests a far machine keeps in its relay record for the parent's daemon.

type RelayRequestKind = 'retireRequest' | 'teleportRequest' | 'restartRequest' | 'compactRequest';

/** A request saved in the relay outbox, for doctor on the machine that runs the child. */
export function relayRequestSaved(record: RelayRecord, kind: RelayRequestKind, request: { at: string; receipt: string; machine?: string }): void {
  const entry = writable(record);
  if (kind === 'retireRequest') entry.retireRequest = { at: request.at, receipt: request.receipt };
  else if (kind === 'restartRequest') entry.restartRequest = { at: request.at, receipt: request.receipt };
  else if (kind === 'compactRequest') entry.compactRequest = { at: request.at, receipt: request.receipt };
  else entry.teleportRequest = { at: request.at, receipt: request.receipt, ...(request.machine ? { machine: request.machine } : {}) };
}

/** The parent's daemon took the request, or refused it. */
export function relayRequestAnswered(record: RelayRecord, kind: RelayRequestKind, receipt: string, refused?: string): void {
  const kept = record[kind];
  if (kept?.receipt !== receipt) return;
  const entry = writable(record);
  if (refused) entry[kind] = { ...kept, refused } as never;
  else delete entry[kind];
}

// Depth grants to a child on another machine (issue #610).

/** Save a grant before it is sent. The same request id saved twice stays one entry. */
export function farDepthSaved(child: Pick<ChildRecord, 'depthFarGrants'>, grant: FarDepthGrant): void {
  const kept = child.depthFarGrants ?? [];
  if (kept.some((entry) => entry.requestId === grant.requestId)) return;
  writable(child).depthFarGrants = [...kept, grant];
}

/** That machine answered, and the record already holds the outcome: the grant stops waiting. */
export function farDepthAnswered(child: Pick<ChildRecord, 'depthFarGrants'>, requestId: string): void {
  const kept = (child.depthFarGrants ?? []).filter((entry) => entry.requestId !== requestId);
  const entry = writable(child);
  if (kept.length) entry.depthFarGrants = kept;
  else delete entry.depthFarGrants;
}

/** A saved grant whose machine has not answered: in doubt until the relay link comes up again. */
export function depthInFlight(child: Pick<ChildRecord, 'depthFarGrants'>, who: string): InFlight[] {
  return (child.depthFarGrants ?? []).map((grant) => ({
    kind: 'depth',
    who,
    phase: 'in-doubt',
    since: grant.savedAt,
    until: new Date(Date.parse(grant.savedAt) + IN_DOUBT_BOUND_MS).toISOString(),
    owner: `the relay link to machine ${grant.host}, which sends grant ${grant.requestId} again each time it comes up`,
    sessionOwned: false,
  }));
}

// What doctor prints.

/** One request in flight, or one that ended without running, as doctor reads it. */
export interface InFlight {
  kind: RequestKind;
  /** Who asked, in words: `session <id>`, or `<name> (child <id> of <parent>)`. */
  who: string;
  phase: RequestPhase;
  since: string;
  /** When it ends at the latest. An in-flight phase always has one. */
  until: string;
  /** What ends it: the code that acts on it, or the event it waits for. */
  owner: string;
  /**
   * Whether a session's service is what arms, acts on and ends it. A crossing
   * belongs to the daemon that runs it, and a restart in doubt to the relay
   * link, so neither is given up when no session is connected (issue #338).
   */
  sessionOwned: boolean;
  /**
   * Whether a session that could end it is connected to the daemon. The
   * parent's service is what arms, acts on and ends each session-owned request,
   * so a request whose parent has no service has no owner left (issue #338).
   * Absent when the caller did not say, which reads as live, so a request no
   * session owns never takes this branch.
   */
  live?: boolean;
}

function statusWords(wait: RestartWait | undefined): string {
  return wait?.status ? `herdr reports it ${wait.status}${wait.statusSince ? ` since ${wait.statusSince}` : ''}` : 'herdr has reported no status for it yet';
}

function addMs(at: string, ms: number): string {
  return iso(Date.parse(at) + ms);
}

/**
 * When a restart in flight ends at the latest, and when it began. Undefined for
 * a phase that is not in flight, and for doubt, whose bound belongs to the relay
 * link rather than to the session's service.
 */
function restartDeadline(holder: RestartHolder): { since: string; until: string } | undefined {
  const phase = restartPhase(holder);
  if (phase === 'requested') {
    const since = holder.restartRequestedAt as string;
    return { since, until: addMs(since, RESTART_DEFER_MS) };
  }
  if (phase === 'approving') {
    const card = holder.restartCard as RestartCard;
    return { since: card.since, until: card.until };
  }
  if (phase === 'waiting') return { since: holder.restartRequestedAt as string, until: holder.restartWait?.until as string };
  if (phase === 'acted') {
    const wait = holder.restartWait as RestartWait;
    return { since: wait.acting ?? wait.until, until: wait.until };
  }
  if (phase === 'in-doubt') {
    const doubt = holder.restartInDoubt as NonNullable<RestartHolder['restartInDoubt']>;
    return { since: doubt.at, until: addMs(doubt.at, IN_DOUBT_BOUND_MS) };
  }
  return undefined;
}

/**
 * The bound an orphaned restart outlived, or undefined when nothing waits on it
 * or it is still within its bound. Doubt is not one of these: the relay link
 * settles that, and a session ending does not stop it (issue #338).
 */
export function restartOrphaned(holder: RestartHolder, now: number): string | undefined {
  const phase = restartPhase(holder);
  if (phase !== 'requested' && phase !== 'approving' && phase !== 'waiting' && phase !== 'acted') return undefined;
  const until = restartDeadline(holder)?.until;
  return until && Date.parse(until) <= now ? until : undefined;
}

/** The restart in flight on a record, with its bound and owner. */
export function restartInFlight(holder: RestartHolder, who: string, session: string): InFlight | undefined {
  const phase = restartPhase(holder);
  const deadline = restartDeadline(holder);
  if (phase === 'requested' && deadline) return { kind: 'restart', who, phase, since: deadline.since, until: deadline.until, sessionOwned: true, owner: `no daemon waits on it; the next service for ${session} arms it or gives it up` };
  if (phase === 'approving' && deadline) return { kind: 'restart', who, phase, since: deadline.since, until: deadline.until, sessionOwned: true, owner: `the daemon's wait on the operator's answer to your-attention card ${holder.restartCard?.card}, which the operator approves or declines` };
  if (phase === 'waiting' && deadline) return { kind: 'restart', who, phase, since: deadline.since, until: deadline.until, sessionOwned: true, owner: `the daemon's deferred restart, waiting for pane ${holder.restartWait?.paneId} to end its turn (${statusWords(holder.restartWait)})` };
  if (phase === 'acted' && deadline) {
    return { kind: 'restart', who, phase, since: deadline.since, until: deadline.until, sessionOwned: true, owner: `the restart act, closing pane ${holder.restartWait?.paneId} and starting the session in a new tab` };
  }
  if (phase === 'in-doubt' && deadline) {
    const doubt = holder.restartInDoubt as NonNullable<RestartHolder['restartInDoubt']>;
    return { kind: 'restart', who, phase, since: deadline.since, until: deadline.until, sessionOwned: false, owner: `the relay link to ${doubt.host}, which asks the daemon there for the answer it kept, or, when that daemon stopped before it kept one, for the pane that holds the session (issue #366); the connection ended with: ${doubt.error ?? 'no cause given'}, and the pane before the restart was ${doubt.oldPane || '(none)'}` };
  }
  return undefined;
}

/** When a teleport a child asked for ends at the latest, and when it began. A crossing under way carries its own bound in the mark. */
function teleportDeadline(child: ChildRecord): { since: string; until: string } | undefined {
  const asked = child.teleportRequest;
  if (!asked) return undefined;
  const phase = teleportPhase(child);
  if (phase === 'requested') return { since: asked.at, until: addMs(asked.at, RESTART_DEFER_MS) };
  if (phase === 'waiting') return { since: asked.at, until: asked.wait?.until as string };
  if (phase === 'acted' && child.moving) return { since: asked.at, until: child.moving.until };
  // A request the crossing took before its mark went on: the crossing bounds it, from the take.
  if (phase === 'acted' && asked.takenAt) return { since: asked.at, until: addMs(asked.takenAt, CROSSING_WINDOW_MS) };
  return undefined;
}

/**
 * The bound an orphaned teleport outlived, or undefined when nothing waits on it
 * or it is still within its bound. A crossing under way is left alone: the
 * daemon that runs it marks the child moving, and the next daemon finishes or
 * undoes it wherever the session stayed or went.
 */
export function teleportOrphaned(child: ChildRecord, now: number): string | undefined {
  const phase = teleportPhase(child);
  const taken = phase === 'acted' && !child.moving;
  if (phase !== 'requested' && phase !== 'waiting' && !taken) return undefined;
  const until = teleportDeadline(child)?.until;
  return until && Date.parse(until) <= now ? until : undefined;
}

/** The teleport that waits for a child's turn, in flight, with its bound and owner. */
export function teleportInFlight(child: ChildRecord, who: string): InFlight | undefined {
  const asked = child.teleportRequest;
  const deadline = teleportDeadline(child);
  if (!asked || !deadline) return undefined;
  const phase = teleportPhase(child);
  const askedBy = asked.by === 'parent' ? 'the parent' : 'the child';
  if (phase === 'requested') return { kind: 'teleport', who, phase, since: deadline.since, until: deadline.until, sessionOwned: true, owner: `no daemon waits on it; the service of the parent that holds the record arms it when it starts` };
  if (phase === 'waiting') return { kind: 'teleport', who, phase, since: deadline.since, until: deadline.until, sessionOwned: true, owner: `the ${askedBy}'s deferred teleport, waiting for pane ${asked.wait?.paneId} to end its turn (${statusWords(asked.wait)})` };
  if (phase !== 'acted') return undefined;
  if (child.moving) return { kind: 'teleport', who, phase, since: deadline.since, until: deadline.until, sessionOwned: false, owner: `the crossing run by daemon ${child.moving.daemon ?? '(unknown)'}` };
  return { kind: 'teleport', who, phase, since: deadline.since, until: deadline.until, sessionOwned: false, owner: 'the crossing, which took the request and has not marked the child moving yet' };
}

/** A crossing mark, with its bound and owner. A self-teleport's crossing is listed once, under the teleport. */
export function crossingInFlight(child: ChildRecord, who: string): InFlight | undefined {
  const mark = child.moving;
  if (!mark || teleportPhase(child) === 'acted') return undefined;
  return { kind: 'crossing', who, phase: 'acted', since: mark.since, until: mark.until, sessionOwned: false, owner: `the ${mark.verb ?? 'move'} run by daemon ${mark.daemon ?? '(unknown)'}, at step ${mark.stage ?? 'unknown'}; a daemon that starts after it stopped finishes or undoes it` };
}

/** When a compaction request ends at the latest, and when it began. */
function compactDeadline(holder: CompactHolder): { since: string; until: string } | undefined {
  const asked = holder.compactRequest;
  if (!asked) return undefined;
  const phase = compactPhase(holder);
  if (phase === 'requested') return { since: asked.at, until: addMs(asked.at, RESTART_DEFER_MS) };
  if (phase === 'waiting') return { since: asked.at, until: asked.wait?.until as string };
  if (phase === 'acted') return { since: asked.takenAt as string, until: asked.wait?.until as string };
  return undefined;
}

/**
 * The bound an orphaned compaction request outlived, or undefined when nothing
 * waits on it or it is still within its bound (issue #338).
 */
export function compactOrphaned(holder: CompactHolder, now: number): string | undefined {
  const phase = compactPhase(holder);
  if (phase !== 'requested' && phase !== 'waiting' && phase !== 'acted') return undefined;
  const until = compactDeadline(holder)?.until;
  return until && Date.parse(until) <= now ? until : undefined;
}

/** The compaction in flight on a record, with its bound and owner. */
export function compactInFlight(holder: CompactHolder, who: string, session: string): InFlight | undefined {
  const phase = compactPhase(holder);
  const deadline = compactDeadline(holder);
  if (phase === 'requested' && deadline) return { kind: 'compact', who, phase, since: deadline.since, until: deadline.until, sessionOwned: true, owner: `no daemon waits on it; the next service for ${session} arms it or gives it up` };
  if (phase === 'waiting' && deadline) return { kind: 'compact', who, phase, since: deadline.since, until: deadline.until, sessionOwned: true, owner: `the daemon's deferred compaction, waiting for pane ${holder.compactRequest?.wait?.paneId} to end its turn (${statusWords(holder.compactRequest?.wait)})` };
  if (phase === 'acted' && deadline) return { kind: 'compact', who, phase, since: deadline.since, until: deadline.until, sessionOwned: true, owner: `the compaction act, asking pane ${holder.compactRequest?.wait?.paneId} to compact and waiting for the proof in its transcript` };
  return undefined;
}

/**
 * Every request in flight on the parents' records. With `connected`, each item
 * says whether a session that could end it is connected, which decides whether
 * doctor fails a late one or reports it as information (issue #338).
 */
export function requestsInFlight(parents: readonly ParentRecord[], extra: (child: ChildRecord, who: string) => InFlight | undefined = () => undefined, connected?: ReadonlySet<string>): InFlight[] {
  const found: InFlight[] = [];
  for (const parent of parents) {
    const live = connected ? connected.has(parent.id) : undefined;
    const mark = <T extends InFlight>(item: T | undefined): T | undefined => (item && item.sessionOwned && live !== undefined ? { ...item, live } : item);
    const own = mark(restartInFlight(parent, `session ${parent.id}`, `session ${parent.id}`));
    if (own) found.push(own);
    const ownCompact = mark(compactInFlight(parent, `session ${parent.id}`, `session ${parent.id}`));
    if (ownCompact) found.push(ownCompact);
    for (const child of parent.children) {
      const who = `${child.name} (child ${child.id} of ${parent.id})`;
      for (const item of [restartInFlight(child, who, `session ${parent.id}`), compactInFlight(child, who, `session ${parent.id}`), teleportInFlight(child, who), crossingInFlight(child, who), ...depthInFlight(child, who), extra(child, who)]) {
        const liveItem = mark(item);
        if (liveItem) found.push(liveItem);
      }
    }
  }
  return found;
}

/**
 * One doctor line per request in flight: `info` within its bound, `fail` once it
 * outlived it. A request no session could end is `info` too: nothing a reader
 * does closes it, and the next prune gives it up (issue #338).
 */
export function requestLines(items: readonly InFlight[], now = Date.now()): string[] {
  return items.map((item) => {
    const over = Date.parse(item.until) <= now;
    const head = `request: ${item.kind} of ${item.who}, ${item.phase} since ${item.since}`;
    if (!over) return `info  ${head}, ends by ${item.until}. Owner: ${item.owner}.`;
    if (item.live === false) return `info  ${head}, outlived its bound ${item.until}. No session of that parent is connected, so nothing will ever end it: its owner was ${item.owner}. The next prune gives it up.`;
    if (item.phase === 'in-doubt') return `fail  ${head}, outlived its bound ${item.until}. Its owner, ${item.owner}, never ended it: the relay has stayed down since. Bring that machine back and update its Bellwether, or end the child with agent_stop.`;
    return `fail  ${head}, outlived its bound ${item.until}. Its owner, ${item.owner}, never ended it. Run agent_list for the child, then ask again or restart the daemon, which arms or gives up each request it finds.`;
  });
}

/** The fields this module owns, which the ownership gate reads: on a child record, a parent record and a relay record. */
export const REQUEST_FIELDS = ['restartRequestedAt', 'restartRoute', 'restartCard', 'restartNudge', 'restartWait', 'restartStalled', 'restartedAt', 'restartReceipt', 'teleportRequest', 'teleportStalled', 'teleportTell', 'moving', 'retireRequest', 'restartRequest', 'depthFarGrants', 'compactRequest', 'compactStalled', 'compactedAt', 'compactTell', 'compactReceipt'] as const;
