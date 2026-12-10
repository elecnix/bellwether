// The far judge (issue #693, its far half). A child whose parent runs on
// another machine is judged here, on the machine that runs it, because the
// facts that decide its events are here: herdr's status for its pane, the
// events its own adapter sends, and its transcript. The judge runs the same
// classifier the parent's watcher runs, and each verdict goes to the parent's
// daemon through the relay outbox, the way a report does: a stuck event for
// one call, an inactivity notice, and the idle event that ends a turn with
// the turn's outcome inside. The parent's watcher words the event and offers
// no idle event of its own for such a child, so a turn end has one source.
//
// The judge keeps its classifier state in memory. Each verdict goes in the
// outbox under a receipt made from what it tells, and then what it told goes
// on the relay record: the pane it judges in, the call a stuck verdict named
// and the turn an idle verdict ended. A daemon here that stops between the
// two sends the verdict again under the same receipt, which the parent's
// daemon takes once, and one that stops after them reads the record and
// tells neither again (model/FarJudge.tla).
import { DEFAULT_LIMITS, advance, initialState, isReady, type ClassifierState, type SettleLimits } from '../core/classifier.ts';
import type { HerdrClient, HerdrEvent, Subscription } from '../core/herdr-client.ts';
import { harnessFor } from '../core/harnesses/index.ts';
import { readRelayParentList, readRelayRecord, updateRelayRecord, type RelayRecord } from '../core/relay-records.ts';
import { lastAssistantMessage, transcriptActivity } from '../core/transcript.ts';
import { readAppended, type TranscriptCursor } from '../core/transcript-cursor.ts';
import { EMPTY_CLOCK, foldActivity, foldAll, oldestCall, type ActivityBook, type TurnClock } from '../core/turn-clock.ts';
import type { AgentStatus, RelayVerdict } from '../core/types.ts';

/** How often the judge looks at each child, for the settle times and the thresholds. */
export const JUDGE_TICK_MS = 1_000;

/** Where a verdict goes: this machine's relay outbox. */
export interface VerdictSink {
  verdict(record: RelayRecord, verdict: RelayVerdict, key: string): void;
}

export interface RelayJudgeOptions {
  /** The turn clocks this daemon's tool handler fills from each child's adapter. */
  activity: ActivityBook;
  sink: VerdictSink;
  /** The herdr a child's adapter named in its hello. */
  herdrFor: (socketPath: string) => HerdrClient;
  log?: (line: string) => void;
  now?: () => number;
  tickMs?: number;
}

/** One child the judge follows: its pane, its session, and what it knows of its turn. */
interface Judged {
  childId: string;
  paneId: string;
  session?: string;
  client: HerdrClient;
  status: AgentStatus;
  completionSeq?: number;
  state?: ClassifierState;
  subscription?: Subscription;
  abort: AbortController;
  cursor?: TranscriptCursor;
  clock?: TurnClock;
  /** Whether herdr answered for the pane once, after the subscription opened. */
  ready?: boolean;
}

export class RelayJudge {
  private readonly judged = new Map<string, Judged>();
  /** Each adapter connection that said hello, with its child, so the last one to close ends the following. */
  private readonly connections = new Map<object, string>();
  private readonly activity: ActivityBook;
  private readonly sink: VerdictSink;
  private readonly herdrFor: (socketPath: string) => HerdrClient;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly timer: ReturnType<typeof setInterval>;
  private passing = false;

  constructor(options: RelayJudgeOptions) {
    this.activity = options.activity;
    this.sink = options.sink;
    this.herdrFor = options.herdrFor;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
    this.timer = setInterval(() => void this.pass(), options.tickMs ?? JUDGE_TICK_MS);
    this.timer.unref?.();
  }

  /**
   * A child's adapter said hello from a pane. The judge follows the child
   * when this machine holds a relay record for it, which says its parent runs
   * on another machine.
   */
  follow(connection: object, childId: string, paneId: string, ran: { session?: string; herdrSocket?: string }): void {
    this.connections.set(connection, childId);
    const record = readRelayRecord(childId);
    if (!record || record.retiredAt || record.freed || !ran.herdrSocket) return;
    // A harness whose turn this machine cannot read, from its adapter's events
    // or its transcript, is judged by its parent from the screen, as before.
    const source = harnessFor(record.kind)?.classify.activity;
    if (source !== 'events' && source !== 'transcript') return;
    const held = this.judged.get(childId);
    if (held && held.paneId === paneId) return;
    if (held) this.drop(childId);
    const judged: Judged = { childId, paneId, ...(ran.session ? { session: ran.session } : {}), client: this.herdrFor(ran.herdrSocket), status: 'unknown', abort: new AbortController() };
    this.judged.set(childId, judged);
    void this.subscribe(judged);
  }

  /** An adapter connection closed. The judge stops following its child once none of the child's is left. */
  leave(connection: object): void {
    const childId = this.connections.get(connection);
    this.connections.delete(connection);
    if (childId && ![...this.connections.values()].includes(childId)) this.drop(childId);
  }

  /** Stop following a child: its record went, or nothing here proves it runs. */
  private drop(childId: string): void {
    const held = this.judged.get(childId);
    if (!held) return;
    held.abort.abort();
    held.subscription?.close();
    this.judged.delete(childId);
  }

  stop(): void {
    clearInterval(this.timer);
    this.connections.clear();
    for (const childId of [...this.judged.keys()]) this.drop(childId);
  }

  /** Subscribe first, then read the pane's status, so no change between the two is lost. */
  private async subscribe(judged: Judged): Promise<void> {
    try {
      judged.subscription = await judged.client.subscribe([{ type: 'pane.agent_status_changed', pane_id: judged.paneId }], (event) => this.onEvent(judged, event), judged.abort.signal);
      const pane = (await judged.client.agentList(judged.abort.signal)).find((entry) => entry.paneId === judged.paneId);
      if (pane) this.saw(judged, pane.agentStatus, pane.completionSeq);
      judged.ready = true;
    } catch (error) {
      if (!judged.abort.signal.aborted) this.log(`relay judge: could not follow pane ${judged.paneId} of child ${judged.childId}: ${(error as Error).message}`);
    }
  }

  private onEvent(judged: Judged, event: HerdrEvent): void {
    if (event.event !== 'pane.agent_status_changed' && event.event !== 'pane_agent_status_changed') return;
    if (event.data['pane_id'] !== judged.paneId) return;
    const status = event.data['agent_status'];
    const seq = event.data['completion_seq'];
    if (typeof status === 'string') this.saw(judged, status as AgentStatus, typeof seq === 'number' ? seq : undefined);
    void this.pass();
  }

  private saw(judged: Judged, status: AgentStatus, completionSeq: number | undefined): void {
    judged.status = status;
    if (completionSeq !== undefined) judged.completionSeq = completionSeq;
  }

  /** One look at every child the judge follows. */
  async pass(): Promise<void> {
    if (this.passing) return;
    this.passing = true;
    try {
      for (const judged of [...this.judged.values()]) this.judge(judged);
    } finally {
      this.passing = false;
    }
  }

  private judge(judged: Judged): void {
    const record = readRelayRecord(judged.childId);
    if (!record || record.retiredAt || record.freed) return this.drop(judged.childId);
    if (!judged.ready) return;
    // A parent's daemon that never said it takes verdicts judges the child
    // itself, so this machine stays silent and keeps no state for it.
    if (!readRelayParentList(record.parentId)?.verdicts) {
      delete judged.state;
      return;
    }
    // Before the first verdict for a pane, the parent learns that this
    // machine judges the child there, so it stops judging the child itself.
    // It counts after the turn herdr numbers now, whose end was the parent's
    // to tell, and the relay record keeps that number, so a daemon here that
    // starts again counts from it rather than from a later turn (FarJudge.tla,
    // SeedAtFollow).
    if (record.judging !== judged.paneId) {
      const after = judged.completionSeq;
      // The base turn is part of the receipt: one this daemon announces again
      // after a stop is a new entry, and the parent keeps the higher base.
      this.send(record, `judging:${judged.paneId}:${after ?? 'none'}`, { event: 'judging', paneId: judged.paneId, ...(after === undefined ? {} : { completionSeq: after }) });
      updateRelayRecord(record.childId, (entry) => {
        entry.judging = judged.paneId;
        if (after === undefined) delete entry.turnTold;
        else entry.turnTold = { seq: after, paneId: judged.paneId };
      });
      delete judged.state;
      return this.judge(judged);
    }
    const now = this.now();
    const state = judged.state ?? seedOf(record, judged, now);
    const turn = this.turnOf(record, judged, state);
    const call = turn.call;
    const observation = { status: judged.status, ...(judged.completionSeq === undefined ? {} : { completionSeq: judged.completionSeq }), busy: false, ...(turn.movedAt === undefined ? {} : { movedAt: turn.movedAt }), ...(call ? { call } : {}), inCall: call !== undefined };
    const { state: next, event } = advance(state, observation, now, limitsOf(record));
    judged.state = next;
    if (event === 'stuck') {
      const named = next.firedStuckCall !== undefined && next.firedStuckCall !== state.firedStuckCall ? call : undefined;
      const quietSince = new Date(next.lastBusyAt).toISOString();
      this.send(record, named ? `stuck:${named.id}` : `stuck:${judged.paneId}:${quietSince}`, { event: 'stuck', status: judged.status, quietSince, ...(named ? { call: callOf(named) } : {}) });
      if (named) updateRelayRecord(record.childId, (entry) => void (entry.stuckCall = named.id));
      return;
    }
    if (event === 'inactive') {
      const quietSince = new Date(next.lastInactiveAt ?? next.lastActivityAt).toISOString();
      this.send(record, `inactive:${judged.paneId}:${quietSince}:${next.inactiveNotices ?? 1}`, { event: 'inactive', status: judged.status, quietSince, ...(next.inactiveNotices === undefined ? {} : { notices: next.inactiveNotices }), ...(call ? { call: callOf(call) } : {}) });
      return;
    }
    if (event === 'idle') {
      const seq = next.reportedFor ?? judged.completionSeq;
      // The pane had finished no turn the parent heard of: none this machine
      // told, and none before it began, when the parent judged the child.
      const told = record.turnTold?.paneId === judged.paneId ? record.turnTold.seq : 0;
      const firstTurn = told === 0;
      this.send(record, `idle:${judged.paneId}:${seq ?? now}`, { event: 'idle', status: judged.status, paneId: judged.paneId, ...(seq === undefined ? {} : { completionSeq: seq }), ...this.outcomeOf(record, judged, firstTurn) });
      if (seq !== undefined) updateRelayRecord(record.childId, (entry) => void (entry.turnTold = { seq, paneId: judged.paneId }));
    }
  }

  /** The turn's last message and, when it failed, its error, read from the transcript here. */
  private outcomeOf(record: RelayRecord, judged: Judged, firstTurn: boolean): Pick<RelayVerdict, 'turnFailed' | 'lastMessage'> {
    const file = this.transcriptOf(record, judged);
    if (!file) return {};
    const failed = harnessFor(record.kind)?.conversation.turnError?.(file);
    const message = lastAssistantMessage(file);
    return { ...(failed ? { turnFailed: firstTurn ? { ...failed, firstTurn: true } : failed } : {}), ...(message ? { lastMessage: message } : {}) };
  }

  private transcriptOf(record: RelayRecord, judged: Judged): string | undefined {
    if (!judged.session) return undefined;
    return harnessFor(record.kind)?.conversation.locate(judged.session, record.cwd).path;
  }

  /**
   * When the turn last produced something and which call is open, from the
   * child's own adapter or its transcript, as the parent's watcher reads a
   * child on its own machine.
   */
  private turnOf(record: RelayRecord, judged: Judged, state: ClassifierState): { movedAt?: number; call?: { id: string; tool: string; detail?: string; since: number } } {
    const source = harnessFor(record.kind)?.classify.activity;
    let clock = this.activity.read(judged.childId, judged.paneId);
    if (!clock && source === 'transcript') {
      const file = this.transcriptOf(record, judged);
      const added = file ? readAppended(file, judged.cursor) : undefined;
      if (added) {
        judged.cursor = added.cursor;
        judged.clock = foldAll(judged.clock ?? EMPTY_CLOCK, transcriptActivity(added.lines, this.now()));
      }
      if (judged.clock && isReady(judged.status) && !isReady(state.status)) judged.clock = foldActivity(judged.clock, { kind: 'turn-stop', at: this.now() });
      clock = judged.clock;
    }
    if (!clock) return {};
    const call = oldestCall(clock);
    return { ...(clock.movedAt === undefined ? {} : { movedAt: clock.movedAt }), ...(call ? { call: { id: call.id, tool: call.tool, since: call.since, ...(call.detail ? { detail: call.detail } : {}) } } : {}) };
  }

  private send(record: RelayRecord, key: string, verdict: RelayVerdict): void {
    this.sink.verdict(record, verdict, key);
    this.log(`relay judge: ${verdict.event} for child ${record.childId} goes to parent ${record.parentId}`);
  }
}

function callOf(call: { id: string; tool: string; detail?: string; since: number }): NonNullable<RelayVerdict['call']> {
  return { id: call.id, tool: call.tool, since: new Date(call.since).toISOString(), ...(call.detail ? { detail: call.detail } : {}) };
}

/** The thresholds the parent set, which the relay record keeps. */
function limitsOf(record: RelayRecord): SettleLimits {
  return { ...DEFAULT_LIMITS, ...(record.stuckMs === undefined ? {} : { stuckMs: record.stuckMs }), ...(record.inactiveMs === undefined ? {} : { inactiveMs: record.inactiveMs }) };
}

/**
 * The classifier's first state for a child this judge starts to follow. A
 * turn that ended before then was the parent's to tell, while it still judged
 * the child, so counting starts at herdr's turn number now, or at the turn
 * this machine last told in the same pane.
 */
function seedOf(record: RelayRecord, judged: Judged, now: number): ClassifierState {
  const told = record.turnTold?.paneId === judged.paneId ? record.turnTold.seq : undefined;
  const reportedFor = told ?? judged.completionSeq;
  return initialState(judged.status, now, {
    paneId: judged.paneId,
    ...(judged.completionSeq === undefined ? {} : { completionSeq: judged.completionSeq }),
    ...(reportedFor === undefined ? {} : { reportedFor }),
    ...(record.stuckCall ? { stuckCall: record.stuckCall } : {}),
  });
}
