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
//
// The judge follows the pane, not the adapter's connection. A hello tells it
// the pane, and a connection that closes leaves the following as it was: the
// turn clock then comes from the transcript, as after a daemon restart. A
// daemon here that starts again follows each pane its relay records say it
// judges, with no hello. The following ends when the pane ends or a new run
// says hello from another pane. When the judge cannot go on, as when herdr
// refuses its subscription or the relay record is gone, it hands judging back
// with a `released` entry under its epoch, and the parent judges the child
// again (FarJudge.tla, OneJudge).
import { cutText } from '../core/cut-text.ts';
import { DEFAULT_LIMITS, advance, initialState, isReady, type ClassifierState, type SettleLimits } from '../core/classifier.ts';
import type { HerdrClient, HerdrEvent, Subscription } from '../core/herdr-client.ts';
import { harnessFor } from '../core/harnesses/index.ts';
import { detectModal } from '../core/modal.ts';
import { BLANK_SCREEN } from '../core/screen.ts';
import { listRelayRecords, readRelayParentList, readRelayRecord, updateRelayRecord, type RelayRecord } from '../core/relay-records.ts';
import { lastAssistantMessage, transcriptActivity } from '../core/transcript.ts';
import { readAppended, type TranscriptCursor } from '../core/transcript-cursor.ts';
import { EMPTY_CLOCK, foldActivity, foldAll, oldestCall, type ActivityBook, type TurnClock } from '../core/turn-clock.ts';
import type { AgentStatus, FarEnd, RelayVerdict } from '../core/types.ts';

/** How often the judge looks at each child, for the settle times and the thresholds. */
export const JUDGE_TICK_MS = 1_000;

/** How many times a subscription herdr closes is opened again before the judge hands judging back. */
const RESUBSCRIBE_LIMIT = 3;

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
  /** The herdr the child's own pane is in, from ownPaneHerdr. */
  herdr: string;
  /** The relay record as the judge last read it, so a hand-back still names the parent once the record is gone. */
  last: RelayRecord;
  /** Whether this process announced the pane, which a daemon that starts again does once more under the same receipt. */
  announced?: boolean;
  /** Whether that announcement said this machine covers the pane's dialogs and its end (issue #762). */
  announcedEnds?: boolean;
  /** The tab herdr put the pane in, whose close ends the pane with no pane event. */
  inTab?: string;
  /** herdr's number for the pane's newest status, from its event. */
  stateSeq?: number;
  /** The dialog a screen read found on an idle pane, held until the status moves (issue #762). */
  prompt?: string;
  /** How many times herdr closed the subscription since the judge last heard from the pane. */
  reopened: number;
  client: HerdrClient;
  status: AgentStatus;
  completionSeq?: number;
  /** The classifier's state for the pane, which a restart rebuilds from the relay record. */
  classifier?: ClassifierState;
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
  follow(connection: object, childId: string, paneId: string, ran: { session?: string; herdr?: string }): void {
    this.connections.set(connection, childId);
    if (ran.herdr) this.start(childId, paneId, { ...(ran.session ? { session: ran.session } : {}), herdr: ran.herdr });
  }

  /**
   * Follow each pane this machine's relay records say it judges, with the
   * session and herdr the hello named then. A daemon that starts again calls
   * it, so a child whose adapter is gone is still judged.
   */
  resume(): void {
    for (const record of listRelayRecords()) {
      if (record.judging && record.judgedIn && record.endTold !== record.judging) this.start(record.childId, record.judging, record.judgedIn);
    }
  }

  private start(childId: string, paneId: string, ran: { session?: string; herdr: string }): void {
    const record = readRelayRecord(childId);
    if (!record || record.retiredAt || record.freed || record.endTold === paneId) return;
    // A harness whose turn this machine cannot read, from its adapter's events
    // or its transcript, is judged by its parent from the screen, as before.
    const source = harnessFor(record.kind)?.classify.activity;
    if (source !== 'events' && source !== 'transcript') return;
    const held = this.judged.get(childId);
    if (held && held.paneId === paneId) return;
    if (held) this.drop(childId);
    const judged: Judged = { childId, paneId, ...(ran.session ? { session: ran.session } : {}), herdr: ran.herdr, last: record, reopened: 0, client: this.herdrFor(ran.herdr), status: 'unknown', abort: new AbortController() };
    this.judged.set(childId, judged);
    void this.subscribe(judged);
  }

  /**
   * An adapter connection closed. The judge keeps following the pane: the
   * child may still be working there, and its turn clock now comes from the
   * transcript.
   */
  leave(connection: object): void {
    this.connections.delete(connection);
  }

  /**
   * Whether this judge tells the parent the child's turns in that pane. It
   * does once it has announced itself, because only then does it hand judging
   * back when it fails (FarJudge.tla, Refuse).
   */
  tells(childId: string, paneId: string): boolean {
    return this.judged.get(childId)?.paneId === paneId && readRelayRecord(childId)?.judging === paneId;
  }

  /** Whether an adapter connection of the child is open here, whose events fill its turn clock. */
  private connected(childId: string): boolean {
    return [...this.connections.values()].includes(childId);
  }

  /** Stop following a child: its pane ended, its run ended, or the judge handed it back. */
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

  /**
   * Subscribe first, then read the pane's status, so no change between the
   * two is lost. A pane herdr no longer lists has ended, and the following
   * ends with it. A subscription herdr refuses, or keeps closing, hands
   * judging back.
   */
  private async subscribe(judged: Judged): Promise<void> {
    judged.ready = false;
    try {
      const subscription = await judged.client.subscribe([
        { type: 'pane.agent_status_changed', pane_id: judged.paneId },
        { type: 'pane.exited', pane_id: judged.paneId },
        { type: 'pane.closed', pane_id: judged.paneId },
        // A tab close sends no pane event, and a harness that ends leaves its pane open on the shell: herdr releases the agent (issue #762).
        { type: 'tab.closed' },
        { type: 'pane.agent_detected', pane_id: judged.paneId },
      ], (event) => this.onEvent(judged, event), judged.abort.signal);
      judged.subscription = subscription;
      // herdr ending the subscription rejects `closed`: either way the judge opens it again or hands the child back, and never lets the rejection end the daemon.
      void subscription.closed.then(() => this.closed(judged), () => this.closed(judged));
      const pane = (await judged.client.agentList(judged.abort.signal)).find((entry) => entry.paneId === judged.paneId);
      if (!pane) return this.ended(judged, { how: 'missing', at: new Date(this.now()).toISOString() });
      judged.inTab = pane.tabId;
      this.saw(judged, pane.agentStatus, pane.completionSeq);
      judged.ready = true;
    } catch (error) {
      if (judged.abort.signal.aborted) return;
      this.log(`relay judge: could not follow pane ${judged.paneId} of child ${judged.childId}: ${(error as Error).message}`);
      this.release(judged, (error as Error).message);
    }
  }

  /** herdr closed the subscription: open it again, a few times, then hand judging back. */
  private closed(judged: Judged): void {
    if (judged.abort.signal.aborted || this.judged.get(judged.childId) !== judged) return;
    judged.reopened += 1;
    if (judged.reopened > RESUBSCRIBE_LIMIT) return this.release(judged, `herdr closed the subscription ${judged.reopened} times`);
    void this.subscribe(judged);
  }

  /**
   * Hand judging back to the parent (FarJudge.tla, Refuse): the entry under
   * this epoch goes in the outbox first, then the record starts the next
   * epoch, so a daemon that stops between the two judges under the epoch the
   * parent has let go of, and the parent hears none of it.
   */
  private release(judged: Judged, why: string): void {
    const record = readRelayRecord(judged.childId);
    const told = record ?? judged.last;
    if (told.judging === judged.paneId && readRelayParentList(told.parentId)?.verdicts) {
      const epoch = told.judgeEpoch ?? 1;
      this.send(told, `released:${judged.paneId}:${epoch}`, { event: 'released', paneId: judged.paneId, epoch });
      this.log(`relay judge: hands child ${judged.childId} in pane ${judged.paneId} back to its parent: ${why}`);
    }
    if (record?.judging === judged.paneId) {
      updateRelayRecord(judged.childId, (entry) => {
        entry.judgeEpoch = (entry.judgeEpoch ?? 1) + 1;
        delete entry.judging;
        delete entry.judgedIn;
      });
    }
    this.drop(judged.childId);
  }

  /**
   * The pane ended (issue #762). When this machine covers the pane's end for a
   * parent that takes it, the end goes to that parent as one `exited` entry
   * under a receipt for this run's pane, and then the relay record notes it, so
   * a daemon here that starts again follows no pane that ended. A pane this
   * machine never announced, or a parent that does not take ends, hears
   * nothing from here: its own herdr subscription tells it.
   */
  private ended(judged: Judged, end: FarEnd): void {
    const record = readRelayRecord(judged.childId) ?? judged.last;
    if (record.judging === judged.paneId && endsTaken(record)) {
      const epoch = record.judgeEpoch ?? 1;
      this.send(record, `exited:${judged.paneId}:${record.registeredAt}`, { event: 'exited', epoch, paneId: judged.paneId, end });
      updateRelayRecord(judged.childId, (entry) => void (entry.endTold = judged.paneId));
    }
    this.drop(judged.childId);
  }

  private onEvent(judged: Judged, event: HerdrEvent): void {
    const at = new Date(this.now()).toISOString();
    if ((event.event === 'tab.closed' || event.event === 'tab_closed') && judged.inTab !== undefined && event.data['tab_id'] === judged.inTab) return this.ended(judged, { how: 'closed', at });
    if (event.data['pane_id'] !== judged.paneId) return;
    const code = typeof event.data['exit_code'] === 'number' ? (event.data['exit_code'] as number) : undefined;
    if (event.event === 'pane.exited' || event.event === 'pane_exited') return this.ended(judged, { how: 'exited', at, ...(code === undefined ? {} : { code }) });
    if (event.event === 'pane.closed' || event.event === 'pane_closed') return this.ended(judged, { how: 'closed', at, ...(code === undefined ? {} : { code }) });
    // herdr releases a pane's agent when the harness ends and the shell it ran in stays.
    if ((event.event === 'pane.agent_detected' || event.event === 'pane_agent_detected') && event.data['released'] === true) return this.ended(judged, { how: 'harness-ended', at, harnessEnded: true });
    if (event.event !== 'pane.agent_status_changed' && event.event !== 'pane_agent_status_changed') return;
    judged.reopened = 0;
    const status = event.data['agent_status'];
    const seq = event.data['completion_seq'];
    const stateSeq = event.data['state_change_seq'];
    if (typeof stateSeq === 'number') judged.stateSeq = stateSeq;
    if (typeof status === 'string') this.saw(judged, status as AgentStatus, typeof seq === 'number' ? seq : undefined);
    void this.pass();
  }

  private saw(judged: Judged, status: AgentStatus, completionSeq: number | undefined): void {
    // A dialog read on the screen holds until the status moves, as the parent's record holds it.
    if (status !== judged.status) delete judged.prompt;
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
    if (!record) return this.release(judged, 'its relay record is gone');
    if (record.retiredAt || record.freed) return this.drop(judged.childId);
    judged.last = record;
    if (!judged.ready) return;
    // A parent's daemon that never said it takes verdicts judges the child
    // itself, so this machine stays silent and keeps no state for it.
    if (!readRelayParentList(record.parentId)?.verdicts) {
      delete judged.classifier;
      return;
    }
    // Before the first verdict for a pane, the parent learns that this
    // machine judges the child there, so it stops judging the child itself.
    // It counts after the turn herdr numbers now, whose end was the parent's
    // to tell, and the relay record keeps that number, so a daemon here that
    // starts again counts from it rather than from a later turn (FarJudge.tla,
    // SeedAtFollow).
    // The announcement goes on the record first, so a daemon here that stops
    // before the entry follows the pane again when it starts and announces it
    // then. A daemon that starts again announces the pane once more, with the
    // turn its record says it told: the base turn and the epoch are part of
    // the receipt, so an announcement the parent already took is the same
    // entry, and one with a later base is a new one, of which the parent
    // keeps the higher base.
    const epoch = record.judgeEpoch ?? 1;
    const ends = endsTaken(record);
    // The status leaving blocked ends the note of the dialog this machine told.
    if (record.blockedTold && (record.blockedTold !== judged.paneId || judged.status !== 'blocked')) updateRelayRecord(record.childId, (entry) => void delete entry.blockedTold);
    if (record.judging !== judged.paneId || !judged.announced || judged.announcedEnds !== ends) {
      const fresh = record.judging !== judged.paneId;
      const after = fresh ? judged.completionSeq : record.turnTold?.paneId === judged.paneId ? record.turnTold.seq : undefined;
      updateRelayRecord(record.childId, (entry) => {
        entry.judging = judged.paneId;
        entry.judgedIn = { ...(judged.session ? { session: judged.session } : {}), herdr: judged.herdr };
        if (!fresh) return;
        if (after === undefined) delete entry.turnTold;
        else entry.turnTold = { seq: after, paneId: judged.paneId };
      });
      // The receipt names what the entry says, so one that adds the coverage is a new entry the parent takes after the first.
      this.send(record, `judging:${judged.paneId}:${epoch}:${after ?? 'none'}${ends ? ':ends' : ''}`, { event: 'judging', paneId: judged.paneId, epoch, ...(after === undefined ? {} : { completionSeq: after }), ...(ends ? { covers: ['blocked', 'exited'] as ('blocked' | 'exited')[] } : {}) });
      judged.announced = true;
      judged.announcedEnds = ends;
      delete judged.classifier;
      return this.judge(judged);
    }
    const now = this.now();
    const state = judged.classifier ?? { ...seedOf(record, judged, now), ...(record.blockedTold === judged.paneId && judged.status === 'blocked' ? { firedBlocked: true } : {}) };
    const turn = this.turnOf(record, judged, state);
    const call = turn.call;
    const observation = { status: judged.status, ...(judged.completionSeq === undefined ? {} : { completionSeq: judged.completionSeq }), ...(judged.prompt === undefined ? {} : { prompt: judged.prompt }), busy: false, ...(turn.movedAt === undefined ? {} : { movedAt: turn.movedAt }), ...(call ? { call } : {}), inCall: call !== undefined };
    const { state: next, event } = advance(state, observation, now, limitsOf(record));
    judged.classifier = next;
    if (event === 'stuck') {
      const named = next.firedStuckCall !== undefined && next.firedStuckCall !== state.firedStuckCall ? call : undefined;
      const quietSince = new Date(next.lastBusyAt).toISOString();
      this.send(record, named ? `stuck:${named.id}` : `stuck:${judged.paneId}:${quietSince}`, { event: 'stuck', epoch, status: judged.status, quietSince, ...(named ? { call: callOf(named) } : {}) });
      if (named) updateRelayRecord(record.childId, (entry) => void (entry.stuckCall = named.id));
      return;
    }
    if (event === 'inactive') {
      const quietSince = new Date(next.lastInactiveAt ?? next.lastActivityAt).toISOString();
      this.send(record, `inactive:${judged.paneId}:${quietSince}:${next.inactiveNotices ?? 1}`, { event: 'inactive', epoch, status: judged.status, quietSince, ...(next.inactiveNotices === undefined ? {} : { notices: next.inactiveNotices }), ...(call ? { call: callOf(call) } : {}) });
      return;
    }
    if (event === 'blocked') {
      // The parent answers or words the dialog from this machine's screen, once this machine says it covers dialogs.
      if (ends) void this.dialog(judged, record, epoch, next, now, undefined);
      return;
    }
    if (event === 'idle') {
      if (ends) return void this.idleOrDialog(judged, record, epoch, state, next, now);
      this.idle(judged, record, epoch, next, now);
    }
  }

  private idle(judged: Judged, record: RelayRecord, epoch: number, next: ClassifierState, now: number): void {
    const seq = next.reportedFor ?? judged.completionSeq;
    // The pane had finished no turn the parent heard of: none this machine
    // told, and none before it began, when the parent judged the child.
    const told = record.turnTold?.paneId === judged.paneId ? record.turnTold.seq : 0;
    const firstTurn = told === 0;
    this.send(record, `idle:${judged.paneId}:${seq ?? now}`, { event: 'idle', epoch, status: judged.status, paneId: judged.paneId, ...(seq === undefined ? {} : { completionSeq: seq }), ...this.outcomeOf(record, judged, firstTurn) });
    if (seq !== undefined) updateRelayRecord(record.childId, (entry) => void (entry.turnTold = { seq, paneId: judged.paneId }));
  }

  /**
   * herdr reports a harness that waits on a dialog as idle when the harness
   * never told it otherwise, so a turn end is read against the screen here,
   * as the parent's watcher reads it for a child beside it: a dialog on the
   * screen is the verdict, the turn stays unreported, and the idle verdict
   * comes once the dialog closes (issue #762).
   */
  private async idleOrDialog(judged: Judged, record: RelayRecord, epoch: number, before: ClassifierState, next: ClassifierState, now: number): Promise<void> {
    // TODO(api): the screen tells a finished turn from a dialog for a harness that does not report its prompts, here as on the parent's machine (see the watcher's idle branch). A status herdr maps every harness's dialog to blocked would retire the read.
    const screen = await judged.client.paneRead({ paneId: judged.paneId, source: 'detection', lines: 30 }, judged.abort.signal).catch(() => BLANK_SCREEN);
    if (this.judged.get(judged.childId) !== judged) return;
    const line = detectModal(screen);
    if (!line) return this.idle(judged, record, epoch, next, now);
    judged.prompt = line;
    judged.classifier = { ...next, reportedFor: before.reportedFor, prompt: line, promptSince: now, firedBlocked: true };
    await this.dialog(judged, record, epoch, judged.classifier, now, { line, screen: screen.plain });
  }

  /**
   * A dialog the child waits on, with its text and the screen it is on (issue
   * #762). The judge reports it and never answers it: the parent decides, and
   * a startup question it answers goes back as a relay request.
   */
  private async dialog(judged: Judged, record: RelayRecord, epoch: number, state: ClassifierState, now: number, read: { line: string; screen: string } | undefined): Promise<void> {
    // TODO(api): the screen is the only evidence of which dialog a blocked pane is on, here as on the parent's machine (see the watcher's blocked branch).
    const screen = read ? undefined : await judged.client.paneRead({ paneId: judged.paneId, source: 'detection', lines: 30 }, judged.abort.signal).catch(() => BLANK_SCREEN);
    if (this.judged.get(judged.childId) !== judged) return;
    const line = read?.line ?? (screen ? detectModal(screen) : undefined);
    const plain = read?.screen ?? screen?.plain ?? '';
    const tail = plain.split('\n').slice(-30).map((entry) => cutText(entry, 200)).join('\n').trim();
    const key = `blocked:${judged.paneId}:${judged.stateSeq ?? state.statusSince ?? now}`;
    this.send(record, key, { event: 'blocked', epoch, status: judged.status, paneId: judged.paneId, ...(line ? { line } : {}), ...(tail ? { screen: tail } : {}) });
    updateRelayRecord(record.childId, (entry) => void (entry.blockedTold = judged.paneId));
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
    // The adapter's events while a connection of it is open; the transcript
    // otherwise, as after a daemon restart.
    let clock = this.connected(judged.childId) ? this.activity.read(judged.childId, judged.paneId) : undefined;
    if (!clock) {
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

/** Whether the parent of the child this record names takes the blocked and exited verdicts (issue #762). */
function endsTaken(record: RelayRecord): boolean {
  return readRelayParentList(record.parentId)?.ends === true;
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
