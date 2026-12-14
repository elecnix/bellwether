// The classifier: turns herdr states into child events, with a settle time for
// each. It is a pure function of (state, clock, observation) so tier 1 can run
// it against a fake clock without a socket.
import { DEFAULT_INACTIVE_MS, inactiveDueAfter, inactiveMsOf } from './inactivity.ts';
import type { AgentStatus, ChildEventKind, ChildRecord } from './types.ts';

/** Starting values. The lab tunes these; they are not measurements. */
export const DEFAULT_LIMITS: SettleLimits = {
  idleMs: 5_000,
  blockedMs: 3_000,
  stuckMs: 10 * 60_000,
  inactiveMs: DEFAULT_INACTIVE_MS,
};

export interface SettleLimits {
  /** How long an idle child waits, so a quick next turn sends no message. */
  idleMs: number;
  /** How long a blocked child waits before its dialog is worth reading. */
  blockedMs: number;
  /** How long a child herdr has no status for may be quiet before it is stuck. */
  stuckMs: number;
  /**
   * How long a child may show no activity of any kind before it is reported.
   * Optional so limits written before this existed still compile; absent means
   * the default, and limitsFor always sets it on the watcher's path.
   */
  inactiveMs?: number;
}

/** The per-child clock the classifier keeps between observations. */
export interface ClassifierState {
  status: AgentStatus;
  /** When the status last changed, for the settle time. */
  statusSince: number;
  /** herdr's completion_seq for the newest finished turn. */
  completionSeq?: number;
  /**
   * The newest turn the parent has already heard about, by a report or an
   * idle event. It is the last emitted state the idle event compares against,
   * so a status herdr repeats, or a snapshot that reads the same turn again,
   * raises nothing. The watcher keeps it on the child record as turnNotified.
   */
  reportedFor?: number;
  /**
   * Set when a final report arrives while the turn that made it still runs.
   * The report covers that turn, so when it ends it moves reportedFor to the
   * turn's number instead of raising an idle event.
   */
  reportPending?: boolean;
  /** The last time the child moved: output, transcript growth, or a report. */
  lastBusyAt: number;
  /** Set once an event fired for the current quiet period, so it fires once. */
  firedStuckSince?: number;
  /**
   * The id of the tool call a stuck event already named. One call is told once
   * however long it stays open, and the record keeps the id, so a daemon that
   * starts again does not tell it twice (issue #693).
   */
  firedStuckCall?: string;
  /** Set once the blocked event fired, so the dialog is reported once. */
  firedBlocked?: boolean;
  /**
   * The lastActivityAt of the quiet period that already fired its inactive
   * event. A period ends only when new activity moves lastActivityAt past it.
   */
  firedInactiveFor?: number;
  /**
   * How many inactivity notices the current quiet spell has sent. Each one
   * doubles the wait for the next, so a child that stays quiet reaches its
   * parent now and then rather than on every threshold.
   */
  inactiveNotices?: number;
  /**
   * The moment the next notice of the quiet spell counts from: the last
   * activity, or the start of a call the child is inside. It is the point the
   * notices of one spell are spaced from, and the record keeps it so a daemon
   * that starts again goes on with the same spacing.
   */
  lastInactiveAt?: number;
  /**
   * Which moment that is. A child inside a tool call is quiet because of the
   * command, and the command's own start is the clock its notices count from
   * (issue #592).
   */
  inactiveKind?: 'activity' | 'call';
  /** The last observable activity: a status change, a new turn, output, or a report. */
  lastActivityAt: number;
  /**
   * The dialog the child waits on, named in one line, while one is open. herdr
   * can report such a child idle or working, so an open prompt is a block of
   * its own, beside herdr's blocked status.
   */
  prompt?: string;
  /** When the open prompt appeared, for the blocked settle time. */
  promptSince?: number;
  /** The pane this state counts turns in. A child in another pane starts from a new seed. */
  paneId?: string;
  /**
   * Set in a pane the child crossed into, until it works there (issue #271).
   * The parent heard every earlier turn, so meanwhile a ready status or a
   * number herdr shows is the starting point, not the end of a turn.
   */
  fresh?: boolean;
  /** The number herdr showed in this pane before the child worked here, which no turn ended. */
  base?: number;
  /**
   * A turn number the classifier made up because herdr ended the turn without
   * one, held while the child stays ready. A number herdr gives during that
   * spell is the same turn's (issue #271).
   */
  counted?: number;
}

export interface Observation {
  status: AgentStatus;
  completionSeq?: number;
  /**
   * True when the child moved since the last look, for a harness whose only
   * record is its screen or a store stamp. A harness that keeps a turn record
   * gives `movedAt` instead, and never this.
   */
  busy?: boolean;
  /**
   * The last moment the turn produced something, from the harness's own
   * record: a turn start, a model message, a call or a result (issue #693).
   * A redraw is none of these, so it moves nothing.
   */
  movedAt?: number;
  /**
   * The call the turn has been inside longest, from the harness's own record:
   * its id, its tool, what it names, and when it started. One open past the
   * stuck threshold is stuck, whatever herdr's status, because the record
   * shows the call has not returned (issue #512).
   */
  call?: ActivityCall;
  /** The one-line name of a dialog the child waits on, while it is open. */
  prompt?: string;
  /**
   * True while the child's transcript shows a tool call with no result, so the
   * child is inside a command and the quiet is the command's (issue #592).
   * Never set for a harness whose record the caller cannot read: the quiet is
   * then all it has, and today's rule stands.
   */
  inCall?: boolean;
  /**
   * True while the machine the child runs on cannot be reached. That silence
   * is the link's, not the child's, so the parent hears it even about a child
   * that rests at its prompt (issue #636).
   */
  unreachable?: boolean;
}

/** A call the harness's record shows open. */
export interface ActivityCall {
  id: string;
  tool: string;
  detail?: string;
  since: number;
}

export interface InitialSeed {
  /** When the child last showed activity, from the registry after a restart. */
  activityAt?: number;
  /** The quiet period whose inactive event already went out, from the registry. */
  firedInactiveFor?: number;
  /** How many inactivity notices that quiet period has sent, and which clock spaced them. */
  inactiveNotices?: number;
  inactiveKind?: 'activity' | 'call';
  /** The turn the classifier last saw end, from the registry. */
  completionSeq?: number;
  /** The newest turn the parent heard about, from the registry. */
  reportedFor?: number;
  /** A final report that waits for its turn to end, from the registry. */
  reportPending?: boolean;
  /** The pane the state counts turns in. */
  paneId?: string;
  /** The call a stuck event already named, from the registry. */
  stuckCall?: string;
  /** A pane the child crossed into and has not worked in yet, with herdr's number there. */
  fresh?: boolean;
  base?: number;
}

export function initialState(status: AgentStatus, now: number, seed: InitialSeed = {}): ClassifierState {
  const activityAt = seed.activityAt ?? now;
  return {
    status,
    statusSince: now,
    // The record says when the child last moved. A seeded clock that starts at
    // now would mean a child first seen through its record never reaches the
    // stuck threshold the record has already passed (issue #592).
    lastBusyAt: activityAt,
    lastActivityAt: activityAt,
    firedInactiveFor: seed.firedInactiveFor,
    inactiveNotices: seed.inactiveNotices,
    lastInactiveAt: seed.inactiveNotices ? seed.firedInactiveFor : undefined,
    inactiveKind: seed.inactiveNotices ? (seed.inactiveKind ?? 'activity') : undefined,
    ...(seed.completionSeq === undefined ? {} : { completionSeq: seed.completionSeq }),
    ...(seed.reportedFor === undefined ? {} : { reportedFor: seed.reportedFor }),
    ...(seed.reportPending ? { reportPending: true } : {}),
    ...(seed.paneId === undefined ? {} : { paneId: seed.paneId }),
    ...(seed.stuckCall === undefined ? {} : { firedStuckCall: seed.stuckCall }),
    ...(seed.fresh ? { fresh: true } : {}),
    ...(seed.base === undefined ? {} : { base: seed.base }),
  };
}

/** The limits one child is judged by: the base, with the child's own thresholds. */
export function limitsFor(child: ChildRecord, base: SettleLimits): SettleLimits {
  const limits: SettleLimits = { ...base, inactiveMs: inactiveMsOf(child) };
  return child.stuckMs === undefined ? limits : { ...limits, stuckMs: child.stuckMs };
}

/**
 * herdr's turn number for the pane the child runs in now, or undefined when
 * the record's number came from an earlier pane. herdr numbers each pane on
 * its own (issue #271).
 */
export function seqHere(child: Pick<ChildRecord, 'completionSeq' | 'completionPane' | 'turnNotified' | 'paneId'>): number | undefined {
  if (child.completionSeq === undefined) return undefined;
  const from = child.completionPane ?? child.turnNotified?.paneId ?? child.paneId;
  return from === child.paneId ? child.completionSeq : undefined;
}

/**
 * The state a child starts from, recovered from its registry record. A parent
 * that restarts resumes the same quiet period instead of a fresh one, and does
 * not send the inactive event again for a period it already reported. It also
 * starts from the turn the parent last heard about, so a new service, a daemon
 * that took over, or an adopted pane does not announce a turn twice.
 *
 * That turn belongs to the pane that ran it. A child in another pane, after a
 * restart, resume, move or teleport, has had every earlier turn told, so it
 * starts fresh: nothing in the new pane is a turn until the child works there
 * (issue #271). `crossed` says the watcher saw the child in another pane.
 *
 * turnNotified does one job here: it is the classifier's memory of the turn it
 * last told, restored from the record, and for a pane herdr does not number it
 * is where the count of turns starts. The seed spares the classifier a
 * re-offer of that turn. It does not guarantee the parent hears a turn once:
 * the outbox's refusal of a turn it already took does that (issue #772).
 */
export function seedFor(child: ChildRecord, now: number, options: { crossed?: boolean } = {}): ClassifierState {
  const activityAt = Math.max(Date.parse(child.lastBusyAt), Date.parse(child.statusChangedAt));
  const fired = child.inactiveNotifiedFor === undefined ? NaN : Date.parse(child.inactiveNotifiedFor);
  // A record written before the count existed names the quiet period its one
  // notice went out for, so that spell has sent one, and the next comes a
  // threshold later rather than repeating what the parent already heard.
  const notices = child.inactiveNotices ?? (Number.isFinite(fired) ? 1 : 0);
  const common = { activityAt: Number.isFinite(activityAt) ? activityAt : now, firedInactiveFor: Number.isFinite(fired) ? fired : undefined, inactiveNotices: notices, inactiveKind: child.inactiveKind, paneId: child.paneId, ...(child.stuckCall ? { stuckCall: child.stuckCall } : {}) };
  const notified = child.turnNotified && child.turnNotified.paneId === child.paneId ? child.turnNotified.seq : undefined;
  if (notified !== undefined) {
    return initialState(child.lastStatus, now, { ...common, completionSeq: seqHere(child) ?? notified, reportedFor: notified, reportPending: child.reportPending });
  }
  const baseline = child.turnBaseline?.paneId === child.paneId ? child.turnBaseline : undefined;
  const crossed = baseline !== undefined || options.crossed || (child.turnNotified !== undefined && child.turnNotified.paneId !== child.paneId);
  if (!crossed) return initialState(child.lastStatus, now, { ...common, completionSeq: seqHere(child), reportPending: child.reportPending });
  // A final report waiting for a turn in an earlier pane covers nothing here.
  const seq = baseline ? baseline.seq : seqHere(child);
  return initialState(child.lastStatus, now, { ...common, completionSeq: seq, reportedFor: seq, base: seq, fresh: !baseline?.worked });
}

export function isReady(status: AgentStatus): boolean {
  return status === 'idle' || status === 'done';
}

/**
 * Fold one observation into the state and say whether an event is due.
 * The returned state is a new object; the classifier never mutates its input.
 */
export function advance(state: ClassifierState, observation: Observation, now: number, limits: SettleLimits = DEFAULT_LIMITS): { state: ClassifierState; event?: ChildEventKind } {
  if (state.fresh) {
    // A pane the child crossed into: what herdr shows before the child works
    // here is where counting starts, not a turn (issue #271).
    const settled: ClassifierState = { ...state, status: observation.status, completionSeq: observation.completionSeq, reportedFor: observation.completionSeq, base: observation.completionSeq, prompt: observation.prompt };
    if (observation.status !== state.status) settled.statusSince = now;
    if (observation.status !== state.status || observation.busy) settled.lastActivityAt = now;
    if (observation.busy) settled.lastBusyAt = now;
    // Work in this pane: from here on, the next ready status ends a turn.
    if (observation.status === 'working') return advance({ ...settled, fresh: undefined }, observation, now, limits);
    return { state: settled };
  }
  const next: ClassifierState = { ...state };
  // herdr numbered a turn the classifier had already counted, while the child
  // stayed ready: the same turn, so the number replaces the count (issue #271).
  if (state.counted !== undefined && state.counted === state.completionSeq && observation.completionSeq !== undefined && observation.completionSeq !== state.completionSeq && isReady(state.status) && isReady(observation.status)) {
    next.completionSeq = observation.completionSeq;
    if (state.reportedFor === state.counted) next.reportedFor = observation.completionSeq;
    next.counted = undefined;
    return advance(next, observation, now, limits);
  }
  if (!isReady(observation.status)) next.counted = undefined;
  const seqMoved = observation.completionSeq !== undefined && observation.completionSeq !== state.completionSeq;
  if (observation.status !== state.status || seqMoved || observation.busy) {
    next.lastActivityAt = now;
  }
  // What the turn produced, at the moment the record says it did. The look
  // may come much later, and a quiet that started then is no shorter.
  if (observation.movedAt !== undefined && observation.movedAt > next.lastBusyAt) {
    next.lastBusyAt = observation.movedAt;
    if (observation.movedAt > next.lastActivityAt) next.lastActivityAt = observation.movedAt;
    next.firedStuckSince = undefined;
  }
  if (observation.status !== state.status) {
    next.status = observation.status;
    next.statusSince = now;
    next.firedStuckSince = undefined;
    // A turn that starts resets the clock: the quiet before it was the child
    // waiting at its prompt, and it is never charged to the turn (issue #623).
    if (observation.status === 'working') next.lastBusyAt = now;
    // A dialog that stays open across the change is the same block. Claude
    // Code's hook can name it before herdr moves the child from working to idle.
    if (state.prompt === undefined || observation.prompt === undefined) next.firedBlocked = undefined;
  }
  const becameReady = isReady(observation.status) && !isReady(state.status);
  const counted = !seqMoved && observation.completionSeq === undefined && becameReady;
  if (seqMoved) {
    next.completionSeq = observation.completionSeq;
    next.statusSince = now;
  } else if (counted) {
    // herdr reports completion_seq on AgentInfo, and the watcher reads that
    // projection, so a reconciled child normally carries one. The field is
    // still absent before the first reconcile finishes, and on a pane herdr
    // has not observed working for: a turn that ends faster than screen
    // detection catches it leaves the value unchanged. A turn that ends is
    // also visible as a status change into idle or done, so count those.
    next.completionSeq = (state.completionSeq ?? 0) + 1;
    next.counted = next.completionSeq;
    next.statusSince = now;
  }
  // The turn a final report covered has ended, so the report was its event.
  if ((seqMoved || counted) && next.reportPending) {
    next.reportedFor = next.completionSeq;
    next.reportPending = undefined;
  }
  if (observation.prompt !== state.prompt) {
    next.lastActivityAt = now;
    if (observation.prompt === undefined) {
      // The prompt closed. A child that answered it and goes on working is in
      // the same turn, so the idle settle starts again from here rather than
      // counting the wait as a finished turn.
      next.prompt = undefined;
      next.promptSince = undefined;
      next.statusSince = now;
      next.firedBlocked = undefined;
    } else if (state.prompt === undefined) {
      next.prompt = observation.prompt;
      next.promptSince = now;
      next.firedBlocked = undefined;
    } else {
      // The same wait with a reworded line is still one block.
      next.prompt = observation.prompt;
    }
  }
  if (observation.busy) {
    next.lastBusyAt = now;
    next.firedStuckSince = undefined;
    // Output under an open prompt is the dialog redrawing, not a new block.
    if (next.prompt === undefined) next.firedBlocked = undefined;
  }

  // A blocked child stays blocked until someone answers it, so report the
  // dialog once and then wait for the status to move rather than repeating it
  // on every tick.
  const blockedSince = next.prompt !== undefined ? (next.promptSince ?? now) : next.status === 'blocked' ? next.statusSince : undefined;
  if (blockedSince !== undefined && now - blockedSince >= limits.blockedMs && !next.firedBlocked) {
    return { state: { ...next, firedBlocked: true }, event: 'blocked' };
  }
  // A child waiting on a prompt has not finished its turn, and it is neither
  // stuck nor inactive: it is blocked, which it already said.
  if (next.prompt !== undefined) return { state: next };
  if (isReady(next.status) && next.completionSeq !== undefined && next.completionSeq !== next.reportedFor && now - next.statusSince >= limits.idleMs) {
    return { state: { ...next, reportedFor: next.completionSeq }, event: 'idle' };
  }
  // A child first seen already settled still owes its parent one message.
  if (isReady(next.status) && next.completionSeq === undefined && state.status !== next.status && now - next.statusSince >= limits.idleMs) {
    return { state: { ...next, completionSeq: 1, reportedFor: 1 }, event: 'idle' };
  }
  // One call the harness's record shows open past the stuck threshold is
  // stuck, whatever herdr's status says: herdr reports such a child working,
  // and its spinner keeps the screen moving, so neither tells a call that
  // never returns from a long healthy one (issue #512). The record does. The
  // call is told once, by its id.
  const call = observation.call;
  if (call && (next.status === 'working' || next.status === 'unknown') && next.firedStuckCall !== call.id && now - call.since >= limits.stuckMs) {
    const spell = next.firedInactiveFor === undefined || next.lastActivityAt > next.firedInactiveFor ? 0 : (next.inactiveNotices ?? 0);
    const due = now - next.lastBusyAt >= inactiveDueAfter(Math.min(limits.inactiveMs ?? DEFAULT_INACTIVE_MS, limits.stuckMs), spell);
    const spoken = due ? { firedInactiveFor: next.lastActivityAt, inactiveNotices: spell + 1, lastInactiveAt: next.lastBusyAt, inactiveKind: 'call' as const } : {};
    return { state: { ...next, firedStuckCall: call.id, firedStuckSince: next.lastBusyAt, ...spoken }, event: 'stuck' };
  }
  // Only a child herdr has no status for can be stuck. A child herdr reports
  // working is mid-turn, and calling that stuck interrupted a live turn on
  // 2026-12-07: its parent read the event and released it. Work that goes
  // quiet reaches its parent through the inactivity notice below, which names
  // what the child is doing. Growth since the last look already moves the clock.
  if (next.status === 'unknown' && !observation.inCall && call === undefined && next.firedStuckSince !== next.lastBusyAt && now - next.lastBusyAt >= limits.stuckMs) {
    // A stuck event is a notice about the same quiet, so when one comes due in
    // this pass the stuck event stands for it: the outbox holds one entry per
    // child, and a second offer would drop the one that says more.
    const spell = next.firedInactiveFor === undefined || next.lastActivityAt > next.firedInactiveFor ? 0 : (next.inactiveNotices ?? 0);
    const due = now - next.lastBusyAt >= inactiveDueAfter(limits.inactiveMs ?? DEFAULT_INACTIVE_MS, spell);
    const spoken = due ? { firedInactiveFor: next.lastActivityAt, inactiveNotices: spell + 1, lastInactiveAt: next.lastBusyAt, inactiveKind: 'activity' as const } : {};
    return { state: { ...next, firedStuckSince: next.lastBusyAt, ...spoken }, event: 'stuck' };
  }
  // Inactivity is checked last, so it never displaces a more specific event
  // from the same pass. Whatever it defers fires on a later pass, because
  // nothing here consumes the inactivity clock until it fires.
  //
  // A child inside a tool call is working, and stuck does not speak for it, so
  // the inactivity notice is the one that reaches its parent. It therefore
  // comes at the earlier of the two thresholds: the child's own inactivity
  // threshold, whose default is the shorter, and the stuck one, so a parent
  // that set inactivity high still hears about a long command at the point it
  // would have heard a stall (issue #592).
  //
  // The notices of one spell come at doubling gaps, and the record keeps how
  // many went out, so a daemon that starts again goes on from the same spell.
  // Activity after a notice starts a new spell, whose first notice comes at
  // the threshold again.
  // Only work, or a wait on somebody else, says anything a parent must act
  // on. A child that finished its turn and waits for input is where it should
  // be, and a daemon's ticks do not turn that into news.
  if (!(observation.unreachable === true || next.status === 'working' || next.status === 'unknown' || next.status === 'blocked')) return { state: next };
  const spell = next.firedInactiveFor === undefined || next.lastActivityAt > next.firedInactiveFor ? 0 : (next.inactiveNotices ?? 0);
  const callClock = (observation.inCall === true || call !== undefined) && now - next.lastBusyAt >= limits.stuckMs;
  const anchor = callClock ? next.lastBusyAt : next.lastActivityAt;
  const kind = callClock ? 'call' : 'activity';
  // Inside a call the spell counts from the earlier of the two thresholds, so
  // its first notice comes where a stall would have been reported.
  const threshold = callClock ? Math.min(limits.inactiveMs ?? DEFAULT_INACTIVE_MS, limits.stuckMs) : (limits.inactiveMs ?? DEFAULT_INACTIVE_MS);
  if (now - anchor >= inactiveDueAfter(threshold, spell)) {
    return { state: { ...next, firedInactiveFor: next.lastActivityAt, inactiveNotices: spell + 1, lastInactiveAt: anchor, inactiveKind: kind }, event: 'inactive' };
  }
  return { state: next };
}

/**
 * Fold a report into the state. A report is activity. A final report, `done`
 * or `needs-input`, also covers a turn, so no idle event follows it: the turn
 * that already ended when the child is settled, or else the turn in progress,
 * once it ends. A `progress` report covers nothing, because the turn goes on,
 * and the parent still hears once when it ends.
 */
export function markReported(state: ClassifierState, now: number, final = true): ClassifierState {
  const next: ClassifierState = { ...state, lastBusyAt: now, lastActivityAt: now };
  if (!final) return next;
  if (isReady(state.status) && state.prompt === undefined) {
    // Count from 0 when no turn was numbered yet, so the first-seen rule in
    // advance does not announce the turn this report covered.
    const seq = state.completionSeq ?? 0;
    return { ...next, completionSeq: seq, reportedFor: seq, reportPending: undefined };
  }
  return { ...next, reportPending: true };
}
