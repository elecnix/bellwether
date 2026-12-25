// The watcher: subscribe to the child panes, reconcile against a snapshot,
// turn herdr states into events, and hand new events to the parent's adapter.
//
// The order matters and comes from herdr-lantern: subscribe first, then take a
// snapshot on a second connection, then reconcile. herdr does not replay
// events, so a subscription opened after the snapshot would miss whatever
// happened in between. After a disconnect the watcher takes a fresh snapshot
// for the same reason.
import { cutStart } from './cut-text.ts';
import { farChildrenSession } from './herdr-link.ts';
import { sessionOf } from './holder.ts';
import { childExited } from './delivery.ts';
import { closingNow, restartFailureText } from './restart.ts';
import { restartUnconnectedTold, compactTold, teleportTold } from './requests.ts';
import fs from 'node:fs';
import type { HerdrClient, HerdrEvent, Subscription } from './herdr-client.ts';
import { DEFAULT_LIMITS, advance, isReady, limitsFor, markReported, seedFor, seqHere, type ActivityCall, type ClassifierState, type SettleLimits } from './classifier.ts';
import { LOCAL_HOST, hostOf, type ClientFor } from './machine.ts';
import { Outbox } from './outbox.ts';
import { store } from './store/index.ts';
import { describeDecisions, mutateParent, readParent, recordDecisions, takeUntoldDecisions, updateChild } from './registry.ts';
import { endConsultation, learnChild, learnTranscript, learnWorkedTurn } from './knowledge-lineage.ts';
import { detectDialog, dialogName, watchStartup } from './startup-dialogs.ts';
import { harnessFor, harnessNamed, serverRuns, type RunState } from './harnesses/index.ts';
import { checkCommandReceipts } from './send.ts';
import { detectModal } from './modal.ts';
import { routedFirstTurn, routeServingModel } from './routes.ts';
import { BLANK_SCREEN, shownScreen } from './screen.ts';
import { agentNameOf, lastAssistantMessage, sessionFrom, transcriptActivity, type TurnError } from './transcript.ts';
import { readAppended, type TranscriptCursor } from './transcript-cursor.ts';
import { ActivityBook, EMPTY_CLOCK, foldActivity, foldAll, oldestCall, type TurnClock } from './turn-clock.ts';
import { keepsBriefs } from './brief-history.ts';
import { removeChildFiles } from './mcp-config.ts';
import { childLabel } from './label.ts';
import { reportViaLine, unreadableSpoolLine } from './report.ts';
import { spoolPath } from './paths.ts';
import { closedAfterKeptRestart, sameSession } from './pane-fate.ts';
import { resumedChildFor } from './adopted-session.ts';
import { claimCovers, ownsWorktree, realRetireOps, reapChild, retirementPending, type ReapDeps, type RetireOps } from './retire.ts';
import { isMoving } from './move-plan.ts';
import type { AgentStatus, ChildEventKind, ChildMessage, ChildRecord, DialogDecision, OutboxEntry, PaneEnd, ParentRecord, RelayHostState, RelayVerdict, ReportVia, SpoolReport } from './types.ts';
import { giftReceipt, giftedHolder } from './give.ts';
import { backInPane } from './adopt.ts';
import { parsePane, type HerdrPane } from './herdr-client.ts';
import { ClaimRefused, FarPredates, claimantOf, decideClaim, type StartedHold } from './pane-claims.ts';
import { AuthorityConflict, acquiredBy, adoptionSettled, claimSettled, claimUnconfirmed, farRecordHeld, farRecordLost, heldByAdoption, answersDialogs, awaitsReturn, checksStart, endsOnNewSession, replaced, settledCopy } from './authority.ts';
import { removeRelayRecord } from './relay-records.ts';
import { ClaimHeldElsewhere } from './remote.ts';
import { releaseWorkspace } from './workspace.ts';
import { endingOf } from './link-ending.ts';
import { harnessSeen, muteEnded, muteFound, reportPending, runEnds, sessionSeen, statusSeen, stopAwaiting, tabClosed, viewOf } from './incarnation.ts';
import { muteText } from './mute.ts';
import { agentNamed } from './placement.ts';
import { DEFAULT_INACTIVE_MS, INACTIVE_BATCH_WAIT_MS, batchedNotice, inactiveDueAfter, releasable } from './inactivity.ts';
import { busyAt, inactiveNoticed, judgedFarEnded, judgedFarFrom, stateSeqSeen, statusChanged, stuckCallTold, toldAs, transcriptFound, turnFailed, turnNumbered, turnTold } from './turn.ts';
import { cleanupDone, cleanupExpired, cleanupLeft, cleanupSuperseded } from './cleanup-pending.ts';
import { ChildBusyError, withChildLock } from './child-lock.ts';

/** herdr's status for a pane, or the child's last known status. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function statusOf(pane: Record<string, unknown> | undefined, fallback: AgentStatus): AgentStatus {
  const value = pane?.['agent_status'];
  return typeof value === 'string' && ['idle', 'working', 'blocked', 'done', 'unknown'].includes(value) ? (value as AgentStatus) : fallback;
}

/** How long an idle event waits for a far child's last message over the relay connection (issue #272). */
const REMOTE_READ_MS = 5_000;

export interface WatcherOptions {
  /** The parent's own herdr. */
  client: HerdrClient;
  /** The herdr for a child on another host. Defaults to refusing every host but the local one. */
  clientFor?: ClientFor;
  parentId: string;
  limits?: SettleLimits;
  /**
   * The turn clocks a child's own adapter fills with its activity events
   * (issue #693): the daemon's book, which its tool handler writes. A watcher
   * given none keeps an empty one of its own. A clock this watcher builds from
   * a transcript stays with the watcher.
   */
  activity?: ActivityBook;
  /** Called with every unread entry once new events appear. */
  onEntries: (entries: OutboxEntry[]) => void;
  now?: () => number;
  /** How often the local clock is checked for the stuck threshold. */
  tickMs?: number;
  /** How often a child with no transcript has its screen read. 0 turns it off. */
  screenPollMs?: number;
  log?: (message: string) => void;
  /** git, gh and the process table, for the retirement cleanup. Tests pass a fake. */
  retireOps?: RetireOps;
  /** Ask the daemon on another machine to retire a worktree there, over the relay (issue #242). Absent without a relay. */
  retireFar?: ReapDeps['retireFar'];
  /** Remove a retiring child's watches. The daemon supplies it. */
  removeWatches?: ReapDeps['removeWatches'];
  /** End a retiring child's scheduled jobs. The daemon supplies it. */
  endJobs?: ReapDeps['endJobs'];
  /** Remove a child's brief and MCP config on its own machine, for a child on another one. */
  cleanupRemote?: (child: ChildRecord) => Promise<void>;
  /**
   * Claim an adopted child's pane again on its own machine, under its child
   * id, once its harness came back there under the same session (issue #191).
   * Rejects with `ClaimHeldElsewhere` when that machine holds the session
   * under another id.
   */
  reclaimRemote?: (child: ChildRecord) => Promise<void>;
  /**
   * Ask a started child's machine whether the child still holds its pane
   * there, once the relay to it came back (issue #298).
   */
  confirmRemote?: (child: ChildRecord) => Promise<StartedHold>;
  /** Hear that a child came back without an event, so the daemon's relay links hold its machine open again. */
  childrenChanged?: () => void;
  /** How many times the cleanup looks again for a process leaving the worktree, and how long it waits. */
  retireBusyRetries?: number;
  retireBusyDelayMs?: number;
  /** How the daemon's connection to a remote child's machine stands, so a notice can say the parent is not hearing from it. */
  relayState?: (host: string) => RelayHostState | undefined;
  /**
   * Whether two spellings name one machine, so that a machine a relay link
   * names by herdr id reaches the children its records name by label
   * (issue #396). Without it, a spelling pair names two machines.
   */
  sameMachine?: (a: string, b: string) => boolean;
  /**
   * Read a child's last message on its own machine, over the relay connection
   * the daemon holds there, as agent_read does (issue #272). Without it, an
   * idle event from a child on another machine says it cannot read the message.
   */
  remoteLastMessage?: (child: ChildRecord) => Promise<string | undefined>;
  /** How long after its start a child herdr has not seen run is checked for a harness that already ended. */
  startConfirmMs?: number;
  /**
   * Answer the startup question a child on another machine is on, by a relay
   * request that the daemon there types (issue #762). The parent's daemon
   * supplies it. Without it, such a dialog reaches the parent as a blocked event.
   */
  answerFar?: (child: ChildRecord) => Promise<DialogDecision[]>;
  /**
   * An event about an agent or a closed pane that names no child of this parent.
   * The parent's own session may have moved there, so the service reads its pane
   * back from herdr (issue #479).
   */
  ownPaneEvent?: () => void;
}

/**
 * Whether herdr's new status ends a dialog that a Claude Code child's
 * Notification hook named. Claude Code sends no notice when a dialog closes,
 * so the dialog holds until herdr sees the child work again, as an approval
 * makes it, or sees it leave blocked, as a refusal does. herdr calling the
 * child idle or blocked while the dialog is up, and the turn count that idle
 * moves, are the same dialog.
 */
// TODO(api): a Claude Code hook that fires when a dialog closes would end the
// wait exactly, including a dialog refused while herdr kept reporting idle,
// which holds here until the child next works.
export function hookDialogClosed(prompt: ChildRecord['prompt'], previous: AgentStatus, status: AgentStatus): boolean {
  return harnessNamed(prompt?.source)?.classify.dialogs.from === 'hook' && status !== previous && (status === 'working' || previous === 'blocked');
}

/**
 * How long a new child's harness has to show herdr it runs before the watcher
 * asks whether it ended. herdr detects a harness within a second or two, and
 * a harness loading a large session can take longer, so this is generous.
 */
export const START_CONFIRM_MS = 20_000;

/**
 * How long a record may predate the pane it names. A child written a moment
 * ago has a pane that herdr may not list yet, and reading that as gone would
 * record an exit for a child that just started.
 */
export const PANE_GRACE_MS = 15_000;

/** How long the writes of one step in a session's folder settle before the watcher reads its status. */
const SERVER_SETTLE_MS = 50;

/**
 * How long a hello waits for a resumed child to come back before its reply goes
 * (issue #529). herdr answers a local socket in milliseconds, so this is only a
 * backstop for a herdr that has stopped answering; the pass finishes after it.
 */
const HELLO_REBIND_WAIT_MS = 1_500;

/** A child a pass recorded as exited because this machine's herdr no longer lists its pane, for the daemon to log. */
export interface MissingExit {
  parentId: string;
  childId: string;
  name: string;
  paneId: string;
}

/** What an inactive notice carries beside its text: its place in the quiet spell and when a batched one goes out. */
type InactiveNotice = Pick<OutboxEntry, 'inactiveSince' | 'notice' | 'quietKind' | 'batchedUntil'>;

export class Watcher {
  private readonly clientFor: ClientFor;
  /** The herdr session this parent's live children on a host share, which every read of that host dials (issue #504). */
  private linkOn(host: string): string | undefined {
    const record = readParent(this.parentId);
    return record ? farChildrenSession(record, host) : undefined;
  }
  private readonly parentId: string;
  private readonly limits: SettleLimits;
  private readonly activity: ActivityBook;
  private readonly onEntries: (entries: OutboxEntry[]) => void;
  private readonly now: () => number;
  private readonly tickMs: number;
  private readonly screenPollMs: number;
  private readonly log: (message: string) => void;
  private readonly retireOps: RetireOps;
  private readonly retireFar: ReapDeps['retireFar'];
  private readonly removeWatches: ReapDeps['removeWatches'];
  private readonly endJobs: ReapDeps['endJobs'];
  private readonly cleanupRemote: ((child: ChildRecord) => Promise<void>) | undefined;
  private readonly reclaimRemote: ((child: ChildRecord) => Promise<void>) | undefined;
  private readonly confirmRemote: ((child: ChildRecord) => Promise<StartedHold>) | undefined;
  private readonly childrenChanged: (() => void) | undefined;
  /** The cleanup on another machine that an exit started, which a child coming back waits for, so the cleanup cannot remove the claim made after it. */
  private readonly remoteCleanups = new Map<string, Promise<void>>();
  /** Adoptions in doubt being asked about now, and when each may be asked again. */
  private readonly settling = new Set<string>();
  private readonly doubtRetry = new Map<string, { at: number; delay: number }>();
  /** Cleanups that failed on another machine, and when to try again (issue #258). */
  private readonly cleanupRetry = new Map<string, { at: number; delay: number }>();
  private readonly cleaning = new Set<string>();
  private readonly retireBusy: { retries?: number; delayMs?: number };
  private readonly relayState: ((host: string) => RelayHostState | undefined) | undefined;
  private readonly sameMachine: (a: string, b: string) => boolean;
  private readonly remoteLastMessage: ((child: ChildRecord) => Promise<string | undefined>) | undefined;
  private readonly startConfirmMs: number;
  private readonly ownPaneEvent: (() => void) | undefined;
  private readonly answerFar: ((child: ChildRecord) => Promise<DialogDecision[]>) | undefined;
  /** Children whose start was checked once in this process, so the check never repeats. */
  private readonly startChecked = new Set<string>();
  /** Retirements in flight, so an exit event and a start never clean the same child at once. */
  private readonly retiring = new Map<string, Promise<void>>();
  /** Children with a notice that came while their cleanup ran, so it runs once more after. */
  private readonly retireAgain = new Set<string>();
  private readonly outbox: Outbox;
  private readonly states = new Map<string, ClassifierState>();
  /** A status herdr reported for a child that the record does not have yet: the pass writes it after its offer (issue #772). */
  private readonly observed = new Map<string, { status: AgentStatus; at: string }>();
  private readonly screenReadAt = new Map<string, number>();
  private readonly transcriptSizes = new Map<string, number>();
  /** The size and the growth of each child's transcript at the last look, for an event that says what it measured. */
  private readonly transcriptMoved = new Map<string, { bytes: number; delta: number }>();
  /** Each store-backed child's activity stamp at the last look, read from its harness's store. */
  private readonly storeStamps = new Map<string, number>();
  private readonly transcriptLookAt = new Map<string, number>();
  /**
   * Each live child whose run lives on its harness's server, with the watch on
   * the folder that server writes as the session moves (docs/pest.md). The
   * watch stands in for herdr's subscription: a change in the folder makes
   * the watcher read the session's status, and nothing reads it on a timer.
   */
  private readonly serverWatches = new Map<string, { watch: fs.FSWatcher; folder: string; timer?: NodeJS.Timeout }>();
  /** The last status each such child's server reported, for the pass that judges it. */
  private readonly serverStates = new Map<string, RunState>();

  private controller: AbortController | undefined;
  /**
   * One subscription per herdr host, since pane ids are scoped to one server,
   * with the panes it watches. A handover replaces the entry only once herdr
   * acknowledges the next subscription, so the panes stay watched throughout.
   */
  private readonly links = new Map<string, { subscription: Subscription; key: string; panes: string[] }>();
  /** When a host that failed may be tried again, so a dead machine is not dialled every tick. */
  private readonly retryAt = new Map<string, { at: number; delay: number }>();
  /**
   * Each other machine whose herdr the watcher cannot reach now: since when,
   * and why. Its children are unreachable, not exited, and the classifier
   * holds their events until the machine answers again.
   */
  private readonly away = new Map<string, { since: string; error: string }>();
  /** Each machine this holder is not observing, with the far children there and whether it already said so (issue #762). */
  private readonly outages = new Map<string, { since: string; children: string[]; told: boolean }>();
  private ticker: NodeJS.Timeout | undefined;
  /** The classifier pass that runs now, and the one that waits for it. */
  private evaluating: Promise<void> | undefined;
  private nextEvaluation: Promise<void> | undefined;
  private reconnecting = false;
  /** The reconcile pass that runs now. A later call joins it and asks for one more pass. */
  private reconciling: Promise<void> | undefined;
  /** Whether a call arrived during the running pass, so one more pass follows it. */
  private reconcileAgain = false;
  /** Which pass owns the `reconciling` field, so only the newest clears it. */
  private reconcileGeneration = 0;
  private spoolOffset = 0;
  /** The same position in bytes, which is what the spool's size on disk counts (issue #477). */
  private spoolBytes = 0;
  private stopped = true;

  constructor(options: WatcherOptions) {
    const local = options.client;
    this.clientFor = options.clientFor ?? ((host) => (host === LOCAL_HOST ? Promise.resolve(local) : Promise.reject(new Error(`no herdr client for host ${host}`))));
    this.parentId = options.parentId;
    this.limits = options.limits ?? DEFAULT_LIMITS;
    this.onEntries = options.onEntries;
    this.now = options.now ?? (() => Date.now());
    this.tickMs = options.tickMs ?? 5_000;
    this.screenPollMs = options.screenPollMs ?? 30_000;
    this.activity = options.activity ?? new ActivityBook();
    this.log = options.log ?? (() => {});
    this.retireOps = options.retireOps ?? realRetireOps();
    this.retireFar = options.retireFar;
    this.removeWatches = options.removeWatches;
    this.endJobs = options.endJobs;
    this.cleanupRemote = options.cleanupRemote;
    this.reclaimRemote = options.reclaimRemote;
    this.confirmRemote = options.confirmRemote;
    this.childrenChanged = options.childrenChanged;
    this.retireBusy = { retries: options.retireBusyRetries, delayMs: options.retireBusyDelayMs };
    this.relayState = options.relayState;
    this.sameMachine = options.sameMachine ?? ((a, b) => a === b);
    this.remoteLastMessage = options.remoteLastMessage;
    this.startConfirmMs = options.startConfirmMs ?? START_CONFIRM_MS;
    this.ownPaneEvent = options.ownPaneEvent;
    this.answerFar = options.answerFar;
    this.outbox = Outbox.load(this.parentId);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    // Resume the child spool where the last run stopped, so a restart neither
    // replays old reports nor drops one written while the parent was down. A
    // record from before issue #477 names only its units, and the spool gives
    // the bytes behind them.
    const position = store().reportCursor(this.parentId);
    this.spoolOffset = position.units;
    this.spoolBytes = position.bytes;
    this.controller = new AbortController();
    this.outages.clear();
    // A pass left over from before the stop belongs to the controller that just went away.
    this.reconciling = undefined;
    this.reconcileAgain = false;
    this.ticker = setInterval(() => void this.tick(), this.tickMs);
    this.ticker.unref?.();
    void this.reconcileAndSubscribe();
    // A daemon that stopped part of the way through a retirement finishes it.
    for (const child of readParent(this.parentId)?.children ?? []) {
      if (child.exitedAt && retirementPending(child)) void this.retire(child.id);
    }
  }

  /** Wait for the retirements in flight, for a test or a drain. */
  async retirements(): Promise<void> {
    while (this.retiring.size) await Promise.all([...this.retiring.values()]);
  }

  /**
   * Start the cleanup of a child that agent_stop closed. The stop marks the
   * child exited itself, so the pane_closed that follows finds the exit
   * already recorded. Both start the cleanup, and whichever comes first does
   * the work. agent_stop records a retirement for a child that never asked,
   * so the parent's stop is the child's retirement. The promise settles when
   * this pass ends, which may leave the work pending until herdr drops the pane.
   */
  childStopped(childId: string): Promise<void> {
    return this.retire(childId);
  }

  /**
   * Clean up after a child that asked to be retired, once it has exited. The
   * cleanup itself refuses anything still alive or out of bounds.
   */
  private retire(childId: string): Promise<void> {
    const running = this.retiring.get(childId);
    if (running) {
      // The running pass may have found the pane still listed and left the
      // work pending. This notice can be the one that says the pane is gone,
      // so look once more after it. A finished retirement makes that a no-op.
      this.retireAgain.add(childId);
      return running;
    }
    const job = reapChild(this.parentId, childId, {
      ops: this.retireOps,
      ...(this.retireFar ? { retireFar: this.retireFar } : {}),
      ...(this.removeWatches ? { removeWatches: this.removeWatches } : {}),
      ...(this.endJobs ? { endJobs: this.endJobs } : {}),
      paneOrTabLive: (child) => this.paneOrTabLive(child),
      log: this.log,
      busyRetries: this.retireBusy.retries,
      busyDelayMs: this.retireBusy.delayMs,
    })
      .then(() => undefined)
      .catch((error: unknown) => this.log(`retirement of ${childId} failed: ${String(error)}`))
      .finally(() => {
        this.retiring.delete(childId);
        if (this.retireAgain.delete(childId)) void this.retire(childId);
      });
    this.retiring.set(childId, job);
    return job;
  }

  /** Whether herdr still lists the child's pane, or any pane in its tab. A run on its harness's server is live until that server says it stopped. */
  private async paneOrTabLive(child: ChildRecord): Promise<boolean> {
    const runs = serverRuns(child);
    if (runs) {
      const state = await runs.status(child);
      return state !== undefined && state.state !== 'stopped';
    }
    const client = await this.clientFor(hostOf(child), child.paneHerdr);
    const result = await client.request('pane.list', {});
    const panes = isRecord(result) && Array.isArray(result['panes']) ? (result['panes'] as Record<string, unknown>[]) : [];
    return panes.some((pane) => (child.paneId && pane['pane_id'] === child.paneId) || (child.tabId && pane['tab_id'] === child.tabId));
  }

  stop(): void {
    this.stopped = true;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = undefined;
    // A pass in flight sees the aborted signal, and closes the subscription it
    // opens after the stop rather than leaving it behind (issue #407).
    for (const link of this.links.values()) link.subscription.close();
    this.links.clear();
    for (const childId of [...this.serverWatches.keys()]) this.unwatchServer(childId);
    this.controller?.abort();
    this.controller = undefined;
    this.reconcileAgain = false;
  }

  /**
   * Forget what the watcher measured for a child, for one that comes back in a
   * new pane: its classifier state and baselines belong to the old one.
   */
  reset(childId: string): void {
    this.states.delete(childId);
    this.startChecked.delete(childId);
    this.screenReadAt.delete(childId);
    this.transcriptSizes.delete(childId);
    this.storeStamps.delete(childId);
    this.transcriptLookAt.delete(childId);
    this.lastScreen.delete(childId);
    this.cursors.delete(childId);
    this.transcriptClocks.delete(childId);
    this.activity.forget(childId);
  }

  /**
   * The panes the live subscription on a host watches, or undefined while the
   * watcher holds none there. A handover still names the panes of the
   * subscription that is open, because the next one replaces it only after
   * herdr acknowledges it (issue #386). A test reads this fact instead of
   * counting the subscriptions a fake herdr was handed (issue #392).
   */
  subscribedPanes(host: string): string[] | undefined {
    const link = this.links.get(host);
    return link ? [...link.panes] : undefined;
  }

  /** Since when, and why, the herdr on another machine has not answered, or undefined while it answers. */
  unreachable(host: string): { since: string; error: string } | undefined {
    const state = this.away.get(host);
    return state ? { ...state } : undefined;
  }

  /**
   * Tell this holder once when a machine whose far children it no longer
   * watches stops answering, and once when it answers again (issue #762). The
   * notice is the watcher's, not the connection's: it names every far child
   * left unobserved there, because dropping the subscription made the far
   * daemon the only judge they have. A timeout never brings the subscription
   * back, which would put two judges on one child; the next far verdict, or a
   * new hello, is what hands judging on.
   */
  private noticeOutages(record: ParentRecord | undefined): void {
    if (!record) return;
    const far = groupByHost(record.children.filter((child) => watched(child) && farEnds(child)));
    for (const host of [...this.outages.keys()]) if (!far.has(host)) this.outages.delete(host);
    for (const [host, children] of far) {
      const state = this.relayState?.(host);
      if (!state) continue;
      // A link that never answered is not an outage the watcher can place in time; the child's own start or inactivity notice covers it.
      if (state.lastConnectedAt === undefined) continue;
      if (state.status !== 'connected') {
        const outage = this.outages.get(host) ?? { since: state.since, children: [], told: false };
        outage.children = children.map((child) => childLabel(child));
        this.outages.set(host, outage);
        if (outage.told) continue;
        const heard = state.lastConnectedAt ? `It last answered at ${state.lastConnectedAt}` : 'It has not answered yet';
        const why = state.lastError ?? endingOf(state)?.text ?? `the connection is ${state.status}`;
        this.noticeMachine(host, 'unreachable', new Date(this.now()).toISOString(), `${why}. ${heard}, and since ${outage.since} these far children there have no judge observing them: ${outage.children.join(', ')}. They are unobserved, not exited. Bellwether reads them again when the machine answers, and every verdict that waited there arrives then, each once.`);
        outage.told = true;
        continue;
      }
      const outage = this.outages.get(host);
      if (!outage) continue;
      this.outages.delete(host);
      if (outage.told) this.noticeMachine(host, 'reachable', new Date(this.now()).toISOString(), `Machine ${host} answers again after being unobserved since ${outage.since}. Its far children there are observed again: ${outage.children.join(', ')}. Every verdict that waited there now arrives, each once.`);
    }
  }

  private noticeMachine(host: string, event: 'unreachable' | 'reachable', at: string, text: string): void {
    this.outbox.offer({ childId: `machine:${host}`, name: `machine ${host}`, kind: 'relay', paneId: '', event, text, at });
    this.outbox.prune();
    this.outbox.save(this.parentId);
    this.publish();
  }

  /** A host's herdr stopped answering. Its children stay as they were: a dropped link is not an exit. */
  private lostHost(host: string, error: unknown): void {
    if (host === LOCAL_HOST || this.away.has(host)) return;
    this.away.set(host, { since: new Date(this.now()).toISOString(), error: String(error) });
    this.log(`machine ${host} is unreachable; its children are not exited, and are read again once it answers: ${String(error)}`);
  }

  /** A host answered again, and the snapshot that follows brings its children's state up to date. */
  private foundHost(host: string): void {
    const was = this.away.get(host);
    if (!was) return;
    this.away.delete(host);
    this.log(`machine ${host} answers again, after being unreachable since ${was.since}`);
  }

  outboxEntries(): OutboxEntry[] {
    return this.outbox.all();
  }

  /**
   * Unread entries ready to deliver, after any a newer child state made stale
   * has been settled. A reconnect replays these, so it never replays a dialog
   * someone already answered.
   */
  pendingEntries(): OutboxEntry[] {
    this.settleStale();
    return releasable(this.outbox.pending(), this.now(), new Set());
  }

  markRead(receipt: string): void {
    if (!this.outbox.markRead(receipt)) return;
    this.outbox.save(this.parentId);
  }

  /**
   * A child another parent handed to this session's registry: seed its state
   * from the record and subscribe to its pane now, rather than at the next
   * tick. The record already names the pane and the run the child is in.
   */
  adopted(childId: string): void {
    if (this.stopped) return;
    this.reset(childId);
    this.childrenChanged?.();
    void this.reconcileAndSubscribe();
  }

  /** Forget a child whose spawn failed: no state, and no event left to send. */
  forget(childId: string): void {
    this.states.delete(childId);
    this.screenReadAt.delete(childId);
    this.transcriptSizes.delete(childId);
    this.storeStamps.delete(childId);
    this.transcriptLookAt.delete(childId);
    this.lastScreen.delete(childId);
    this.cursors.delete(childId);
    this.transcriptClocks.delete(childId);
    this.activity.forget(childId);
    if (this.outbox.drop(childId)) this.outbox.save(this.parentId);
  }

  /**
   * Subscribe to the current child panes, then reconcile against a snapshot.
   * A pane that has gone away must be dropped first: herdr rejects the whole
   * subscription when one pane id no longer exists, which would silence every
   * other child.
   *
   * One pass runs at a time, and a call that arrives while one runs asks for a
   * single more pass once it ends. A burst of close events therefore costs one
   * rebuild, not one per event, which is the leak of issue #407: two overlapping
   * passes each opened an `events.subscribe`, the later one took the map entry,
   * and the earlier one was never closed.
   */
  private reconcileAndSubscribe(): Promise<void> {
    const running = this.reconciling;
    if (running) {
      this.reconcileAgain = true;
      return running;
    }
    const controller = this.controller;
    this.reconcileGeneration += 1;
    const generation = this.reconcileGeneration;
    const run = (async (): Promise<void> => {
      try {
        do {
          this.reconcileAgain = false;
          await this.reconcileOnce();
          // A watcher that stopped, or restarted under a fresh controller, takes
          // no more passes from this run.
        } while (this.reconcileAgain && !this.stopped && this.controller === controller);
      } finally {
        // Cleared here rather than in a chained handler, so a caller that runs
        // in the same drain as the loop's last pass finds no stale run to join.
        if (this.reconcileGeneration === generation) this.reconciling = undefined;
      }
    })();
    this.reconciling = run;
    return run;
  }

  /** One reconcile pass: the work a single call of {@link reconcileAndSubscribe} does. */
  private async reconcileOnce(): Promise<void> {
    if (this.stopped) return;
    const controller = this.controller;
    const signal = controller?.signal;
    if (!controller || !signal) return;
    const record = readParent(this.parentId);
    // A child whose run lives on its harness's server is watched through that server's folder, never herdr.
    this.syncServerRuns(record);
    // A child whose own machine judges it, answers its dialogs and tells its end needs no subscription on that machine's herdr (issue #762).
    const byHost = groupByHost((record?.children ?? []).filter(watched).filter((child) => !farEnds(child) && !serverRuns(child)));
    // A host whose last child left needs no subscription.
    for (const [host, link] of this.links) {
      if (byHost.has(host)) continue;
      link.subscription.close();
      this.links.delete(host);
    }
    for (const host of this.away.keys()) if (!byHost.has(host)) this.away.delete(host);
    let failed = false;
    for (const [host, children] of byHost) {
      if ((this.retryAt.get(host)?.at ?? 0) > Date.now()) continue;
      try {
        const client = await this.clientFor(host, this.linkOn(host));
        const live = await this.livePanes(client, signal);
        const addressable: ChildRecord[] = [];
        const awaiting: ChildRecord[] = [];
        for (const child of children) {
          // An adopted harness that ended in its pane: the pane is watched for its return while it stays open.
          if (child.exitedAt) {
            if (live.has(child.paneId)) awaiting.push(child);
            else this.stopAwaiting(child, 'its pane closed');
            continue;
          }
          // A child changing machines closed its old pane on purpose, and a
          // restart closing it has yet to name the new one. An adoption whose
          // far answer was lost is watched once that machine confirms it. A
          // record written a moment ago may predate its pane.
          if (leavingAlone(child, Date.now())) {
            if (child.paneId) addressable.push(child);
            continue;
          }
          if (live.has(child.paneId)) {
            addressable.push(child);
            continue;
          }
          this.markExited(child, undefined, undefined, 'missing');
        }
        await this.ensureSubscription(host, client, addressable, signal);
        this.foundHost(host);
        await this.reconcile(client, addressable, signal);
        // A harness that came back while no subscription watched, as when the daemon was down.
        if (awaiting.length) {
          const agents = await client.agentList(signal);
          for (const child of awaiting) {
            const agent = agents.find((pane) => pane.paneId === child.paneId);
            if (agent?.agent) await this.comeBack(host, child, agent);
          }
        }
        this.retryAt.delete(host);
      } catch (error) {
        this.lostHost(host, error);
        const delay = Math.min((this.retryAt.get(host)?.delay ?? 500) * 2, 60_000);
        this.retryAt.set(host, { at: Date.now() + delay, delay });
        // One unreachable host must not silence the children on the others.
        this.log(`reconcile failed on ${host}: ${String(error)}`);
        // A pass from before a stop and restart must not close the link the fresh one opened.
        if (this.controller === controller) {
          this.links.get(host)?.subscription.close();
          this.links.delete(host);
        }
        failed = true;
      }
    }
    this.publish();
    if (failed) this.scheduleReconnect();
  }

  /**
   * Whether the herdr of a child's machine still lists the child's pane, asked
   * once before an alert about a quiet child goes out. A machine
   * that cannot be asked answers yes: its silence is the link's, and the
   * watcher never ends a child on a guess.
   */
  private async paneStillListed(child: ChildRecord, host: string): Promise<boolean> {
    if (!child.paneId) return true;
    try {
      const client = await this.clientFor(host, this.linkOn(host));
      return (await herdrPanes(client, this.controller?.signal)).has(child.paneId);
    } catch (error) {
      this.log(`could not ask ${host} whether pane ${child.paneId} of ${child.name} is still there: ${String(error)}`);
      return true;
    }
  }

  /**
   * Every pane id one herdr currently knows about. A failure throws, because
   * an empty answer would read as every child having exited.
   */
  private async livePanes(client: HerdrClient, signal?: AbortSignal): Promise<Set<string>> {
    return herdrPanes(client, signal);
  }

  /**
   * Record the exit of every live child of this parent whose pane this
   * machine's herdr no longer lists, for a parent no session is connected for
   * (issue #428). Nothing subscribes to such a parent's panes and no event can
   * say a pane went away, so its record would read as a live child forever.
   *
   * The rules are the ones the reconcile pass above applies: a child changing
   * machines, a restart closing its pane, an adoption whose far answer is lost,
   * a record younger than the pane it names and a child awaiting its harness's
   * return are left as they are. A child on another machine is that machine's
   * daemon's to reconcile, since this machine's herdr knows nothing of a pane
   * there.
   *
   * A caller takes one pane list and uses a watcher it never started, so this
   * writes records and subscribes to nothing.
   */
  recordMissingExits(live: ReadonlySet<string>, seen: readonly ChildRecord[]): MissingExit[] {
    const exits: MissingExit[] = [];
    const now = this.now();
    // The children as the caller read them before asking herdr, so a record a
    // resume or a restart wrote after that read is left to that act: its pane
    // is younger than the list this pass compares against.
    const before = new Map(seen.map((child) => [child.id, runOf(child)]));
    // The caller checks that no session is connected with no await before this
    // read, so a session that greets meanwhile either finds the entry with its
    // hello or is connected first and leaves this parent to its own watcher.
    for (const child of readParent(this.parentId)?.children ?? []) {
      const asked = before.get(child.id);
      if (!asked || !sameRun(child, asked)) continue;
      if (hostOf(child) !== LOCAL_HOST || child.exitedAt || leavingAlone(child, now) || live.has(child.paneId)) continue;
      this.markExited(child, undefined, undefined, 'missing');
      exits.push({ parentId: this.parentId, childId: child.id, name: child.name, paneId: child.paneId });
    }
    return exits;
  }

  /**
   * A child herdr has not seen run since its start window closed: ask herdr
   * once whether its harness is there. herdr keeps an agent it launched as
   * pending when the process ends before detection, and then the pane's
   * foreground process is its shell again. That child never started, and the
   * parent hears it as an exit. Returns true when the child turned out gone.
   */
  private async endedBeforeSeen(child: ChildRecord): Promise<boolean> {
    if (child.harnessSeenAt || !checksStart(child) || !child.paneId || this.startChecked.has(child.id)) return false;
    const since = Date.parse(child.resumedAt ?? child.startedAt);
    if (!(Date.now() - since >= this.startConfirmMs)) return false;
    this.startChecked.add(child.id);
    try {
      const client = await this.clientFor(hostOf(child), child.paneHerdr);
      const result = await client.request('agent.get', { target: child.paneId }, { signal: this.controller?.signal }).catch(() => undefined);
      const agent = isRecord(result) && isRecord(result['agent']) ? result['agent'] : undefined;
      if (typeof agent?.['agent'] === 'string' && agent['agent']) {
        updateChild(this.parentId, child.id, (entry) => {
          harnessSeen(entry, new Date().toISOString());
        });
        return false;
      }
      const reply = await client.request('pane.process_info', { pane_id: child.paneId }, { signal: this.controller?.signal });
      const info = isRecord(reply) && isRecord(reply['process_info']) ? reply['process_info'] : undefined;
      const shell = info?.['shell_pid'];
      const foreground = info?.['foreground_process_group_id'];
      if (typeof shell !== 'number' || foreground !== shell) return false;
      this.log(`${child.name}'s harness is not running in pane ${child.paneId}: herdr never detected it, and the pane's foreground process is its shell`);
      this.markExited(child, undefined, 'in-pane');
      this.dropLink(hostOf(child));
      void this.reconcileAndSubscribe();
      return true;
    } catch (error) {
      this.log(`could not check whether ${child.name} started: ${String(error)}`);
      return false;
    }
  }

  /** Whether a child got to its task: a report, a finished turn, a busy status, or an event the parent was sent. */
  private heardFrom(child: ChildRecord): boolean {
    if (child.lastReport || (child.completionSeq ?? 0) > 0) return true;
    if (child.lastStatus === 'working' || child.lastStatus === 'blocked' || child.lastStatus === 'done') return true;
    return this.outbox.all().some((entry) => entry.childId === child.id);
  }

  /** The tab of a child whose harness already ended was closed: forget the pane, and say nothing. */
  private closeQuietly(child: ChildRecord): void {
    // herdr can name one tab close twice, as pane_closed and tab_closed. Both
    // reach the watcher when they arrive with a subscription's acknowledgement,
    // before dropLink knows that subscription. The record decides, as it does
    // for an exit, so the workspace is released and retirement started once.
    if (readParent(this.parentId)?.children.find((entry) => entry.id === child.id)?.tabClosedAt) return;
    updateChild(this.parentId, child.id, (entry) => {
      tabClosed(entry, new Date().toISOString());
    });
    removeChildFiles(child.id, hostOf(child) === LOCAL_HOST ? child.cwd : undefined, { briefs: !this.keepsBriefs(child), keepLaunch: true });
    // A consultation stops being one when its child leaves (issue #501).
    if (child.session?.value) endConsultation({ kind: child.kind, session: child.session.value }, child.id);
    void this.releaseWorkspace(child);
    void this.retire(child.id);
  }

  /** Whether the record, as saved now, shows the child has a brief it never read. */
  private keepsBriefs(child: ChildRecord): boolean {
    return keepsBriefs(readParent(this.parentId)?.children.find((entry) => entry.id === child.id) ?? child);
  }

  /**
   * Close the workspace Bellwether made for a child once nothing is left in
   * it. A tab kept open on the child's last screen, another child, or a
   * person's shell keeps it, and a workspace Bellwether did not make is never
   * touched.
   */
  private async releaseWorkspace(child: ChildRecord): Promise<void> {
    if (!child.ownsWorkspace) return;
    try {
      const outcome = await releaseWorkspace(await this.clientFor(hostOf(child), child.paneHerdr), child);
      if (outcome === 'closed') this.log(`closed workspace ${child.workspaceId}, which Bellwether made for ${child.name} and which nothing else used`);
    } catch (error) {
      this.log(`could not check ${child.name}'s workspace ${child.workspaceId}: ${(error as Error).message}`);
    }
  }

  /** Stop watching an exited adopted child's pane for its return. */
  private stopAwaiting(child: ChildRecord, why: string): void {
    updateChild(this.parentId, child.id, (entry) => {
      stopAwaiting(entry);
    });
    this.log(`stopped watching pane ${child.paneId} for ${child.name}'s return: ${why}`);
  }

  /**
   * A connected adapter said hello from a pane and named its session (issue
   * #529). A child this parent holds by adoption that exited there and waits
   * for that session may come back on the hello alone: herdr reports an agent
   * before its harness reports the session, so the event that named the agent
   * carried none to compare, and nothing else would ever bring it back.
   */
  async helloInPane(paneId: string, session: string): Promise<void> {
    if (this.stopped) return;
    const resumed = resumedChildFor({ paneId, session });
    if (!resumed || resumed.parentId !== this.parentId) return;
    const back = this.comeBack(hostOf(resumed.child), resumed.child, undefined, session).catch((error: unknown) => {
      this.log(`could not bring ${resumed.child.name} back on its hello in pane ${paneId}: ${(error as Error).message}`);
    });
    // The hello's reply waits for the record, so this daemon finds the new
    // adapter the moment the session is connected, and a parent that speaks to
    // it at once is not typed into its pane. What herdr has to say about the
    // pane may take longer than that, and the pass goes on after the reply.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, HELLO_REBIND_WAIT_MS);
      timer.unref?.();
      void back.finally(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /**
   * An agent in the pane of an adopted child whose harness ended there. The
   * same session is the same child, which comes back under its id: its claim
   * on its machine is made again, and the watcher follows its status again.
   * Another session in the pane is another agent, and the wait ends (issue #191).
   *
   * herdr may name the agent but not its session yet, because a harness's
   * integration reports the session after herdr detects the agent. A connected
   * adapter's hello that names this pane and this session is then the proof
   * (issue #529): two facts instead of one, and herdr must not name the session
   * in another pane, because a session herdr moved keeps its old pane in its
   * own environment (issue #479).
   */
  private async comeBack(host: string, child: ChildRecord, seen: HerdrPane | undefined, hello?: string): Promise<void> {
    let agent = seen;
    if (!agent?.agentSessionId) {
      try {
        // The event did not carry the session, so herdr's agent.get answers for it.
        agent = parsePane(await (await this.clientFor(host, this.linkOn(host))).request('agent.get', { target: child.paneId }, { signal: this.controller?.signal }).then((result) => (isRecord(result) && isRecord(result['agent']) ? result['agent'] : result))) ?? agent;
      } catch {
        // herdr shows no agent in the pane yet, which does not rule one out.
      }
    }
    if (agent?.agentSessionId && agent.agentSessionId !== child.session?.value) {
      this.stopAwaiting(child, `pane ${child.paneId} now runs session ${agent.agentSessionId}, not ${child.session?.value ?? 'an unrecorded one'}`);
      return;
    }
    const session = agent?.agentSessionId ?? (hello && sameSession(hello, child.session?.value ?? '') ? hello : undefined);
    if (!session) return;
    if (!agent?.agentSessionId) {
      if (await this.sessionInAnotherPane(host, session, child.paneId)) {
        this.log(`${child.name} waits in pane ${child.paneId} for session ${session}, and an adapter there named it, but herdr runs it in another pane: not bringing it back`);
        return;
      }
      // herdr knows no agent in the pane, so the hello and the record are what the
      // start records: nothing else of the pane is known, and the next pass fills it.
      agent = { paneId: child.paneId, workspaceId: child.workspaceId ?? '', tabId: child.tabId ?? '', terminalId: '', focused: false, revision: 0, ...(child.cwd ? { cwd: child.cwd } : {}), agent: child.kind, agentStatus: child.lastStatus, agentSessionId: session };
    }
    if (!agent.agent) return;
    if (hostOf(child) === LOCAL_HOST) {
      // A parent on another machine may have adopted the pane before this
      // watcher heard the session come back. Its claim stands, as a far
      // child's reclaim yields to one, so the session answers to one parent (issue #244).
      // Two holders that disagree leave the pane to neither, and the record says which two (issue #279).
      let holder: ReturnType<typeof claimantOf>;
      try {
        holder = claimantOf(child.paneId);
      } catch (error) {
        if (!(error instanceof AuthorityConflict)) throw error;
        this.stopAwaiting(child, error.message.replace(/\.$/, ''));
        return;
      }
      const decision = decideClaim({ parentId: this.parentId, paneId: child.paneId, session: agent.agentSessionId }, holder);
      if (decision.kind === 'refuse') {
        this.stopAwaiting(child, decision.reason);
        return;
      }
      if (decision.kind === 'take' && holder?.where === 'away') removeRelayRecord(holder.record.childId);
    } else if (this.reclaimRemote) {
      await this.remoteCleanups.get(child.id);
      try {
        await this.reclaimRemote(child);
      } catch (error) {
        if (error instanceof ClaimHeldElsewhere) {
          updateChild(this.parentId, child.id, (entry) => {
            replaced(entry, error.childId);
            stopAwaiting(entry);
          });
          this.log(`${child.name} came back in pane ${child.paneId}, and ${error.message}; adopt the pane again to watch it under that id`);
          return;
        }
        this.log(`${child.name} came back in pane ${child.paneId}, but its claim on machine ${host} failed: ${(error as Error).message}`);
      }
    }
    const back = agent;
    updateChild(this.parentId, child.id, (entry) => backInPane(entry, back));
    this.reset(child.id);
    this.log(`${child.name} came back in pane ${child.paneId} under session ${back.agentSessionId}, as the same child ${child.id}${ownsWorktree(child) && back.cwd && !claimCovers(child, back.cwd) ? `, in ${back.cwd}, which its worktree claim on ${child.cwd ?? 'no directory'} does not cover, so that claim ended` : ''}`);
    this.childrenChanged?.();
    this.dropLink(host);
    void this.reconcileAndSubscribe();
  }

  /**
   * Whether herdr runs a session in a pane other than this one. A hello names
   * the pane its adapter started in, which a session herdr moved keeps from
   * before the move (issue #479), so the hello is proof only when herdr does
   * not place the same session elsewhere. An answer herdr cannot give counts as
   * no other pane, because the pane's own agent, when there is one, has already
   * answered.
   */
  private async sessionInAnotherPane(host: string, session: string, paneId: string): Promise<boolean> {
    try {
      const agents = await (await this.clientFor(host, this.linkOn(host))).agentList(this.controller?.signal);
      return agents.some((pane) => pane.paneId !== paneId && pane.agentSessionId === session);
    } catch {
      return false;
    }
  }

  private markExited(child: ChildRecord, code: number | undefined, ended?: 'in-pane', how: PaneEnd['how'] = ended ? 'harness-ended' : 'closed', detail: Pick<PaneEnd, 'session' | 'reason'> = {}): void {
    // One exit can arrive twice: the reconcile after a subscribe finds the pane
    // gone, and the pane_closed event for it lands too. agent_stop also marks
    // the exit before herdr's event arrives. The record decides, so the exit is
    // offered and the workspace released once. Retirement starts either way:
    // agent_stop starts it too, retire() runs one pass at a time, and the
    // cleanup skips a child whose outcome is already recorded.
    if (readParent(this.parentId)?.children.find((entry) => entry.id === child.id)?.exitedAt) {
      void this.retire(child.id);
      return;
    }
    // A child that exits between two looks wrote its file after the last one,
    // so look once more. The session and transcript stay on the record, so a
    // retired child can still be read and resumed.
    if (!child.transcript && child.session && hostOf(child) === LOCAL_HOST) this.recordTranscript(child, child.session.value);
    // A child the parent never heard from never ran its task, whatever ended it.
    const beforeStart = !this.heardFrom(child);
    const harnessEnded = ended ? (beforeStart ? 'before-start' : 'in-pane') : undefined;
    // An adopted harness that ended in its open pane may come back there, as a
    // quit and a resume of the same session do, and it is the same child then (issue #191).
    // A pane that went to another session holds another agent, so nothing waits there.
    const awaitsResume = Boolean(harnessEnded) && awaitsReturn(child) && how !== 'session-changed';
    let unread: ChildMessage[] = [];
    updateChild(this.parentId, child.id, (entry) => {
      const at = new Date().toISOString();
      // What became of the pane, for agent_list and doctor (issue #187).
      runEnds(entry, { at, code, statusUnknown: true, paneEnd: { pane: entry.paneId, ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}), how, at, ...(code === undefined ? {} : { code }), ...detail }, ...(harnessEnded ? { harnessEnded } : {}), awaitsResume });
      // A message in the session that the model never received is undelivered, and the exit event says so.
      unread = childExited(entry, 'the child exited before its model received it');
    });
    // The view keeps the pane's end whether or not it carries a session or a
    // reason: the exit text reads it to say a kept pane closed anyway.
    child = viewOf(child, { ...(harnessEnded ? { harnessEnded } : {}), paneEnd: { pane: child.paneId, how, at: new Date().toISOString(), ...detail } });
    // A brief nothing shows the child read stays for the resume that hands it over (issue #132).
    removeChildFiles(child.id, hostOf(child) === LOCAL_HOST ? child.cwd : undefined, { briefs: !this.keepsBriefs(child), keepLaunch: true });
    // A consultation stops being one when its child exits, and its later work counts again (issue #501).
    if (child.session?.value) endConsultation({ kind: child.kind, session: child.session.value }, child.id);
    if (hostOf(child) !== LOCAL_HOST && this.cleanupRemote) {
      const left = child;
      const cleanup = this.cleanupRemote(child).catch((error: unknown) => {
        const reason = (error as Error).message.trim().replace(/\.$/, '');
        // The claim or the files stay there, and the watcher tries again (issue #258).
        cleanupLeft(this.parentId, left.id, hostOf(left), reason, this.now());
        this.log(`could not remove ${left.name}'s files on machine ${hostOf(left)}, and tries again: ${reason}`);
      });
      this.remoteCleanups.set(child.id, cleanup);
      void cleanup.finally(() => {
        if (this.remoteCleanups.get(child.id) === cleanup) this.remoteCleanups.delete(child.id);
      });
    }
    const startLine = awaitsResume ? child.noAdapter?.nextStart?.line : undefined;
    const watching = awaitsResume
      ? ` Bellwether keeps watching pane ${child.paneId}, and a resume of the same session there is the same child again.${startLine ? ` \`${startLine}\` starts it there with parent_report.` : ''}`
      : '';
    this.offer(child, 'exited', `${this.describeExit(child, code, beforeStart)}${watching}${unreadNote(unread)}`);
    void this.releaseWorkspace(child);
    void this.retire(child.id);
  }

  /**
   * herdr's status subscriptions are per pane, so the subscription is rebuilt
   * whenever the set of child panes changes.
   */
  private async ensureSubscription(host: string, client: HerdrClient, children: ChildRecord[], signal: AbortSignal): Promise<void> {
    const key = paneKey(children);
    const current = this.links.get(host);
    if (current && current.key === key) return;
    const panes = children.filter((child) => !child.exitedAt).map((child) => child.paneId);
    const subscriptions: Record<string, unknown>[] = [
      { type: 'pane.exited' },
      { type: 'pane.closed' },
      // A tab close sends tab_closed and no pane event, so this is the only
      // signal that a child whose tab went away is gone.
      { type: 'tab.closed' },
      { type: 'pane.agent_detected' },
      ...panes.map((paneId) => ({ type: 'pane.agent_status_changed', pane_id: paneId })),
    ];
    // Open the next subscription before closing the last (issue #386). A pane
    // in both sets is then watched without a gap, and herdr never replays what
    // it sent into one. An event both subscriptions deliver reaches the
    // classifier twice and raises one turn.
    const subscription = await client.subscribe(subscriptions, (event) => void this.onHerdrEvent(host, event), signal);
    // The pass that asked may have ended while herdr answered: the watcher
    // stopped, or it restarted under a fresh controller. Nothing else knows
    // this subscription exists, so this pass closes it (issue #407).
    if (this.stopped || signal.aborted) {
      subscription.close();
      return;
    }
    // Read the entry again rather than trust the one captured before the
    // await: a pass from another controller may have replaced it, and both
    // that entry and the captured one are this pass's to close.
    const held = this.links.get(host);
    this.links.set(host, { subscription, key, panes });
    held?.subscription.close();
    if (current && current !== held) current.subscription.close();
    this.log(`subscribed to ${children.length} child pane(s) on ${host}`);
    void subscription.closed.catch((error: unknown) => {
      this.log(`subscription lost on ${host}: ${String(error)}`);
      if (this.links.get(host)?.subscription === subscription) {
        this.links.delete(host);
        if (!this.stopped) this.lostHost(host, error);
      }
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnecting) return;
    this.reconnecting = true;
    let delay = 250;
    const attempt = (): void => {
      if (this.stopped) return;
      void this.reconcileAndSubscribe()
        .then(() => {
          this.reconnecting = false;
        })
        .catch(() => {
          delay = Math.min(delay * 2, 10_000);
          setTimeout(attempt, delay).unref?.();
        });
    };
    setTimeout(attempt, delay).unref?.();
  }

  private async onHerdrEvent(host: string, event: HerdrEvent): Promise<void> {
    const paneId = typeof event.data['pane_id'] === 'string' ? event.data['pane_id'] : undefined;
    const tabId = typeof event.data['tab_id'] === 'string' ? event.data['tab_id'] : undefined;
    if (!paneId && !tabId) {
      if (event.event === 'events.lost' || event.event === 'events_lost') {
        this.log(`herdr on ${host} reported lost events; resubscribing`);
        this.dropLink(host);
        void this.reconcileAndSubscribe();
      }
      return;
    }
    const record = readParent(this.parentId);
    // A tab close names a tab and carries no pane id, so match either.
    // A pane can hold a live child and an older record of one that exited there: the live one, then one awaiting its return, answers.
    const matching = (record?.children ?? []).filter((entry) => hostOf(entry) === host && ((paneId !== undefined && entry.paneId === paneId) || (tabId !== undefined && entry.tabId === tabId)));
    const child = matching.find((entry) => !entry.exitedAt) ?? matching.find((entry) => entry.awaitsResume) ?? matching[0];
    if (!child) {
      // No child of this parent owns that pane. A session herdr moved can land
      // in another pane, and one whose pane closed can go away, so an event that
      // names the parent's own pane, or the session herdr reports in it, makes
      // the service read its pane back from herdr (issue #479).
      if ((CLOSE_EVENTS.has(event.event) || AGENT_EVENTS.has(event.event)) && this.ownPaneEvent) {
        const own = readParent(this.parentId);
        const session = sessionFrom(event.data['agent_session']);
        const ownSession = own ? sessionOf(own)?.session : undefined;
        const mine = own !== undefined && ((paneId !== undefined && own.paneId === paneId) || (session !== undefined && ownSession !== undefined && sameSession(session.value, ownSession)));
        if (mine) this.ownPaneEvent();
      }
      return;
    }
    if (CLOSE_EVENTS.has(event.event)) {
      // agent_move closed this pane, and the child goes on elsewhere under the
      // same id; or agent_restart closed it, and the child goes on in a new tab.
      if (isMoving(child) || closingNow(child) || child.restartInDoubt) {
        this.dropLink(host);
        void this.reconcileAndSubscribe();
        return;
      }
      const code = typeof event.data['exit_code'] === 'number' ? (event.data['exit_code'] as number) : undefined;
      if (child.awaitsResume) this.stopAwaiting(child, 'its pane closed');
      // A harness that already ended in this pane was reported then; the tab closing says nothing new.
      if (child.exitedAt && child.harnessEnded) this.closeQuietly(child);
      else this.markExited(child, code, undefined, event.event === 'pane.exited' || event.event === 'pane_exited' ? 'exited' : 'closed');
      // The subscription named that pane, so it has to be rebuilt without it.
      this.dropLink(host);
      void this.reconcileAndSubscribe();
      return;
    }
    // An adoption in doubt says nothing until its machine confirms it (issue #211).
    if (child.adoptInDoubt) return;
    if (STATUS_EVENTS.has(event.event)) {
      // A harness that ended in its pane is reported; the pane's last status changes say nothing more.
      if (child.exitedAt && child.harnessEnded) return;
      const status = statusOf(event.data, child.lastStatus);
      const stateSeq = typeof event.data['state_change_seq'] === 'number' ? (event.data['state_change_seq'] as number) : undefined;
      // herdr numbers the turn on the event that ends it. Read the number here,
      // as reconcile does from a snapshot, so the turn has one number from its
      // end on: a later snapshot that reads the same turn finds it already known.
      const seq = typeof event.data['completion_seq'] === 'number' ? (event.data['completion_seq'] as number) : undefined;
      const ended = seq !== undefined && seq !== child.completionSeq ? new Date().toISOString() : undefined;
      const turned = updateChild(this.parentId, child.id, (entry) => {
        if (seq !== undefined && (seq !== entry.completionSeq || entry.completionPane !== entry.paneId)) turnNumbered(entry, seq, new Date().toISOString());
        if (status !== 'unknown') harnessSeen(entry, new Date().toISOString());
        if (entry.prompt?.source === 'screen' && (entry.lastStatus !== status || (stateSeq !== undefined && stateSeq !== entry.stateChangeSeq))) delete entry.prompt;
        if (hookDialogClosed(entry.prompt, entry.lastStatus, status)) delete entry.prompt;
        // herdr 0.9.5 sends no state_change_seq on this event, so a seq
        // read before the change no longer describes the status.
        if (entry.lastStatus !== status || stateSeq !== undefined) stateSeqSeen(entry, stateSeq);
      });
      this.observeStatus(child, status, new Date().toISOString());
      // A finished turn is the end of the agent's work, which a search sorts by (issue #501).
      if (ended && turned) learnWorkedTurn(turned, ended);
      // A pi child can reach herdr's detection after the spawn looked, and
      // after the agent_detected event, so a status change of a child with no
      // session is when to ask herdr for it.
      if (!child.session) await this.learnAgent(host, child, event.data);
      // Read the registry again rather than reusing the copy taken above,
      // which still holds the status from before this event.
      await this.evaluate();
      return;
    }
    if (AGENT_EVENTS.has(event.event)) {
      // The harness of an adopted child that ended here may be back.
      if (child.exitedAt && child.awaitsResume) {
        if (event.data['released'] !== true) await this.comeBack(host, child, parsePane(event.data));
        return;
      }
      // herdr releases a pane's agent when the harness process ends and the
      // shell it ran in stays: the child is gone, though its tab is not.
      if (event.data['released'] === true) {
        if (!child.exitedAt && !isMoving(child) && !closingNow(child) && !child.restartInDoubt) {
          this.markExited(child, undefined, 'in-pane');
          this.dropLink(host);
          void this.reconcileAndSubscribe();
        }
        return;
      }
      if (typeof event.data['agent'] === 'string' && event.data['agent'] && !child.harnessSeenAt) {
        updateChild(this.parentId, child.id, (entry) => {
          harnessSeen(entry, new Date().toISOString());
        });
      }
      const signal = this.controller?.signal;
      if (signal) await this.reconcile(await this.clientFor(host, this.linkOn(host)), (record?.children ?? []).filter((entry) => hostOf(entry) === host), signal);
    }
  }

  /**
   * Record the session and the harness's own name for a child herdr knows by
   * now: from the event when it carries them, otherwise from one agent.get.
   * A local child's transcript is looked up with the session.
   */
  private async learnAgent(host: string, child: ChildRecord, data: Record<string, unknown>): Promise<void> {
    let agent = data;
    if (!sessionFrom(agent['agent_session'])) {
      try {
        const result = await (await this.clientFor(host, this.linkOn(host))).request('agent.get', { target: child.paneId }, { signal: this.controller?.signal });
        agent = isRecord(result) && isRecord(result['agent']) ? result['agent'] : isRecord(result) ? result : {};
      } catch {
        return;
      }
    }
    const session = sessionFrom(agent['agent_session']);
    const agentName = agentNameOf(agent, child.name);
    if (!session && !agentName) return;
    const changed = updateChild(this.parentId, child.id, (entry) => {
      if (session) sessionSeen(entry, session);
      agentNamed(entry, agentName);
    });
    if (changed) this.learnKnowledge(changed);
    if (session && host === LOCAL_HOST && !child.transcript) this.recordTranscript(child, session.value);
  }

  private dropLink(host: string): void {
    this.links.get(host)?.subscription.close();
    this.links.delete(host);
  }

  /** Read the live status of every child and fold it into the classifier. */
  private async reconcile(client: HerdrClient, children: ChildRecord[], signal: AbortSignal): Promise<void> {
    if (!children.length) return;
    let panes: Record<string, unknown>[] = [];
    let agents: Record<string, unknown>[] = [];
    try {
      // session.snapshot answers {type, snapshot: {panes, agents, tabs, ...}}.
      const result = await client.snapshot(signal);
      const snapshot = isRecord(result['snapshot']) ? result['snapshot'] : result;
      const paneList = snapshot['panes'] ?? snapshot['pane_list'];
      panes = Array.isArray(paneList) ? (paneList as Record<string, unknown>[]) : [];
      const agentList = snapshot['agents'];
      agents = Array.isArray(agentList) ? (agentList as Record<string, unknown>[]) : [];
    } catch (error) {
      this.log(`snapshot failed: ${String(error)}`);
      return;
    }
    // A pane entry is a PaneInfo, which carries no completion_seq. The agent
    // entry beside it is an AgentInfo, which does, so the agent entry wins.
    const byId = new Map<string, Record<string, unknown>>();
    for (const pane of [...panes, ...agents]) {
      const paneId = pane['pane_id'];
      if (typeof paneId === 'string') byId.set(paneId, pane);
    }
    for (const child of children) {
      const pane = byId.get(child.paneId);
      if (!pane) continue;
      const status = statusOf(pane, child.lastStatus);
      const seq = typeof pane['completion_seq'] === 'number' ? (pane['completion_seq'] as number) : undefined;
      const stateSeq = typeof pane['state_change_seq'] === 'number' ? (pane['state_change_seq'] as number) : undefined;
      const session = sessionFrom(pane['agent_session']);
      const sessionChanged = session !== undefined && (session.value !== child.session?.value || session.kind !== child.session?.kind);
      // An adopted child stands for the session it was adopted on: Bellwether
      // started nothing in the pane, so no child id rides in the session, and
      // the pane and session are the child's whole identity. Another session in
      // the pane, after a /clear, a /resume or herdr reusing the pane id, is
      // another agent, which no parent adopted (issue #211, item 7).
      if (endsOnNewSession(child) && child.session && session && session.value !== child.session.value) {
        this.markExited(child, undefined, 'in-pane', 'session-changed', { session: session.value });
        this.dropLink(hostOf(child));
        void this.reconcileAndSubscribe();
        continue;
      }
      const agentName = agentNameOf(pane, child.name);
      const nameChanged = agentName !== undefined && agentName !== child.agentName;
      const seen = !child.harnessSeenAt && ((typeof pane['agent'] === 'string' && pane['agent'] !== '') || status !== 'unknown');
      if (seen) {
        updateChild(this.parentId, child.id, (entry) => {
          harnessSeen(entry, new Date().toISOString());
        });
      }
      if (status !== child.lastStatus || (seq !== undefined && seq !== child.completionSeq) || (stateSeq !== undefined && stateSeq !== child.stateChangeSeq) || sessionChanged || nameChanged) {
        const at = new Date().toISOString();
        const worked = seq !== undefined && seq !== child.completionSeq;
        const changed = updateChild(this.parentId, child.id, (entry) => {
          // A dialog read off the screen holds only until herdr says something new.
          if (entry.prompt?.source === 'screen' && (status !== entry.lastStatus || (seq !== undefined && seq !== entry.completionSeq) || (stateSeq !== undefined && stateSeq !== entry.stateChangeSeq))) delete entry.prompt;
          if (hookDialogClosed(entry.prompt, entry.lastStatus, status)) delete entry.prompt;
          // A new turn is activity even when the status did not change. The
          // record keeps it, so a restarted parent does not lose the period.
          if (seq !== undefined && seq !== entry.completionSeq) busyAt(entry, at);
          if (seq !== undefined) turnNumbered(entry, seq);
          if (stateSeq !== undefined) stateSeqSeen(entry, stateSeq);
          if (session) sessionSeen(entry, session);
          agentNamed(entry, agentName);
        });
        this.observeStatus(child, status, at);
        if (changed) this.learnKnowledge(changed);
        // A finished turn is the end of the agent's work, which a search sorts by (issue #501).
        if (worked && changed) learnWorkedTurn(changed, at);
        // A new session is a new file to read, and for pi the session is the file.
        if (session && sessionChanged && hostOf(child) === LOCAL_HOST) this.recordTranscript(child, session.value, true);
      }
    }
    await this.evaluate();
  }

  /**
   * Run one classifier pass, or join the pass that waits for the running one.
   * A pass reads each child's state, waits on herdr or the disk, then stores
   * the state it computed. The ticker and every herdr event start a pass, so
   * without this two passes would read the same state, and the slower one
   * would raise its event again and store an older state over the newer one.
   * A caller that arrives during a pass gets the next one, which reads the
   * registry after the running pass has stored what it found.
   */
  /**
   * A child's classifier state for the pane its record names: the one the
   * watcher holds, or one seeded from the record and kept. A state built for
   * another pane counts that pane's turns: a restart, resume, move or teleport
   * gave the child a new one (issue #271).
   */
  /**
   * Watch the folder of each live child whose run lives on its harness's
   * server, and stop watching one that left. The registry alone decides, so
   * the tick that calls this reads no status. A watch that opens reads the
   * session's status once, after it is in place, as a herdr subscription is
   * followed by its snapshot, so no change between the two goes unseen.
   */
  private syncServerRuns(record: ParentRecord | undefined): void {
    if (this.stopped) return;
    const live = new Set<string>();
    for (const child of record?.children ?? []) {
      const runs = serverRuns(child);
      if (!runs || child.exitedAt || hostOf(child) !== LOCAL_HOST) continue;
      live.add(child.id);
      if (this.serverWatches.has(child.id)) continue;
      const folder = runs.folder(child);
      // The record lands before the session exists: the next tick watches it.
      if (!folder || !fs.existsSync(folder)) continue;
      let watch: fs.FSWatcher;
      try {
        watch = fs.watch(folder, () => this.serverChanged(child.id));
      } catch (error) {
        this.log(`could not watch ${child.name}'s session folder ${folder}: ${String(error)}`);
        continue;
      }
      watch.on('error', (error) => {
        this.log(`the watch on ${child.name}'s session folder ${folder} failed: ${String(error)}`);
        this.unwatchServer(child.id);
      });
      watch.unref?.();
      this.serverWatches.set(child.id, { watch, folder });
      this.log(`watching ${child.name}'s session folder ${folder}`);
      this.serverChanged(child.id);
    }
    for (const childId of [...this.serverWatches.keys()]) if (!live.has(childId)) this.unwatchServer(childId);
  }

  private unwatchServer(childId: string): void {
    const held = this.serverWatches.get(childId);
    if (!held) return;
    if (held.timer) clearTimeout(held.timer);
    held.watch.close();
    this.serverWatches.delete(childId);
  }

  /** A change in a session's folder: read its status once the burst of writes settles. */
  private serverChanged(childId: string): void {
    const held = this.serverWatches.get(childId);
    if (!held || held.timer) return;
    held.timer = setTimeout(() => {
      held.timer = undefined;
      void this.readServerRun(childId).catch((error: unknown) => this.log(`could not read the status of child ${childId}: ${String(error)}`));
    }, SERVER_SETTLE_MS);
    held.timer.unref?.();
  }

  /**
   * Read one session's status from its harness's server and hand it to the
   * classifier as herdr's status event would: the turn number, the status,
   * then a pass. A stopped session is an exit. A server that no longer holds
   * the folder is started again, and a message that waited for its receipt
   * is read once the conversation holds it.
   */
  private async readServerRun(childId: string): Promise<void> {
    const child = readParent(this.parentId)?.children.find((entry) => entry.id === childId);
    const runs = serverRuns(child);
    if (!child || !runs || child.exitedAt || this.stopped) return;
    const state = await runs.status(child);
    if (!state) {
      this.unwatchServer(child.id);
      this.markExited(child, undefined, undefined, 'missing');
      return;
    }
    this.serverStates.set(child.id, state);
    if (state.state === 'stopped') {
      this.unwatchServer(child.id);
      this.markExited(child, undefined, undefined, 'exited');
      return;
    }
    if (!state.served) void runs.ensure(child).catch((error: unknown) => this.log(`could not start the server for ${child.name}: ${String(error)}`));
    const at = new Date().toISOString();
    const ended = state.state === 'idle' && state.turn > 0 && state.turn !== child.completionSeq;
    const turned = updateChild(this.parentId, child.id, (entry) => {
      harnessSeen(entry, at);
      if (ended) turnNumbered(entry, state.turn, at);
    });
    // A message that waits in the inbox is work the session takes next, so it counts as a turn under way.
    const status: AgentStatus = state.state === 'working' || state.inbox > 0 ? 'working' : 'idle';
    this.observeStatus(turned ?? child, status, at);
    if (ended && turned) learnWorkedTurn(turned, at);
    await checkCommandReceipts(this.parentId, turned ?? child).catch((error: unknown) => this.log(`could not read ${child.name}'s message receipts: ${String(error)}`));
    await this.evaluate();
  }

  private stateFor(child: ChildRecord, now: number): ClassifierState {
    const held = this.states.get(child.id);
    if (held && held.paneId === child.paneId) return held;
    const seeded = seedFor(child, now, { crossed: held !== undefined });
    this.states.set(child.id, seeded);
    this.countCaughtUp.delete(child.id);
    return seeded;
  }

  /** Children whose working spell has had its turn count raised to the outbox's (issue #772). */
  private readonly countCaughtUp = new Set<string>();

  /**
   * A start this watcher reads in a pane herdr does not number belongs to a
   * turn after every turn the outbox took there, since the outbox takes a
   * turn's idle only once that turn has ended. A daemon that stopped after an
   * offer and before its record write left the count a turn behind the
   * outbox, so the count rises to the outbox's here, once per working spell,
   * and the turn that ends next is a new one to the outbox. An idle the
   * watcher reads without its start counts from the record, and the outbox
   * refuses it when it is the turn the stopped daemon offered.
   */
  private catchUpCount(child: ChildRecord, state: ClassifierState): ClassifierState {
    if (this.seenStatus(child) !== 'working') {
      this.countCaughtUp.delete(child.id);
      return state;
    }
    if (!child.paneId || seqHere(child) !== undefined || this.countCaughtUp.has(child.id)) return state;
    this.countCaughtUp.add(child.id);
    const last = this.outbox.lastTurn(child.id, child.paneId);
    if (last === undefined || last <= (state.completionSeq ?? 0)) return state;
    const raised = { ...state, completionSeq: last };
    this.states.set(child.id, raised);
    return raised;
  }

  /**
   * Where a status herdr reports enters the watcher (issue #481). The status
   * event handler and the snapshot reconcile both call it, and neither writes
   * lastStatus itself. It seeds the child's classifier state from the record
   * as it stood before the status arrived, when the watcher holds none, and
   * keeps the status in memory. The next classifier pass, which both callers
   * run, advances that state on it, offers what the transition yields, and
   * only then writes the status to the record in settleRecord (issue #772).
   * A watcher that starts, or subscribes again, can learn a finished turn
   * before it has a state for the child, and a state seeded after a write
   * would start at idle. A daemon that stops between the offer and the write
   * leaves the record as it was, so the next watcher sees the change again and
   * offers the same turn, which the outbox takes once.
   * test/unit/status-owner.test.ts holds the rule.
   */
  private observeStatus(child: ChildRecord, status: AgentStatus, at: string): void {
    if (child.exitedAt) {
      this.observed.set(child.id, { status, at });
      this.settleRecord(child);
      return;
    }
    this.stateFor(child, this.now());
    this.observed.set(child.id, { status, at });
  }

  /** The status the pass judges a child by: the one herdr reported last, before the record has it. */
  private seenStatus(child: ChildRecord): AgentStatus {
    return this.observed.get(child.id)?.status ?? child.lastStatus;
  }

  private evaluate(): Promise<void> {
    if (!this.evaluating) {
      this.evaluating = this.evaluateOnce().finally(() => {
        this.evaluating = undefined;
      });
      return this.evaluating;
    }
    this.nextEvaluation ??= this.evaluating
      .catch(() => {})
      .then(() => {
        this.nextEvaluation = undefined;
        return this.evaluate();
      });
    return this.nextEvaluation;
  }

  /**
   * One classifier pass over every child. It reads the registry itself, so a
   * caller can never hand it a stale copy.
   */
  private async evaluateOnce(): Promise<void> {
    const record = readParent(this.parentId);
    if (!record) return;
    const now = this.now();
    for (const child of record.children) {
      try {
        // A restart that closed the child's pane and could not start it again
        // left the child gone, and the parent hears of it once (issue #185). The
        // restart may have run in another session's service, so the record
        // carries it here.
        if (child.restartFailed && !child.restartFailed.told) {
          const failure = child.restartFailed;
          updateChild(this.parentId, child.id, (entry) => {
            if (entry.restartFailed) entry.restartFailed.told = true;
          });
          this.offer(child, 'exited', restartFailureText(child, failure));
        }
        // A restarted session that never said hello is stuck or cut off, and the parent hears of it once.
        if (child.restartStalled?.unconnected && !child.restartStalled.told) {
          const stall = child.restartStalled;
          updateChild(this.parentId, child.id, (entry) => {
            restartUnconnectedTold(entry);
          });
          this.offer(child, 'blocked', `${child.name} (child ${child.id}) is not restarted yet: ${stall.reason}`);
        }
        // The parent hears how the teleport it asked for on a working child
        // ended, once (issue #398). Cancelling leaves nothing to tell, and the
        // event names the request's time so the parent knows which ask it answers.
        if (child.teleportTell) {
          const tell = child.teleportTell;
          updateChild(this.parentId, child.id, (entry) => {
            teleportTold(entry);
          });
          this.offer(child, 'report', `${childLabel(child)} ${tell.text}`);
        }
        // The parent hears how the compaction it asked for ended, once.
        if (child.compactTell) {
          const tell = child.compactTell;
          updateChild(this.parentId, child.id, (entry) => {
            compactTold(entry);
          });
          this.offer(child, 'report', `${childLabel(child)} ${tell.text}`);
        }
        if (child.exitedAt) continue;
        // The spawn is answering this child's startup dialogs. Its first state
        // is read once the spawn is done.
        if (child.startingUntil && Date.parse(child.startingUntil) > Date.now()) {
          this.states.delete(child.id);
          continue;
        }
        // A child changing machines is read again once it runs on the new one,
        // and a child whose restart answer was lost, once that answer arrives.
        if (isMoving(child) || child.restartInDoubt || child.adoptInDoubt) {
          this.states.delete(child.id);
          continue;
        }
        // A child whose own machine judges it, answers its dialogs and tells its
        // end is read from that machine's verdicts alone (issue #762): this
        // watcher holds no connection to that machine's herdr for it.
        if (farEnds(child)) continue;
        // A machine the watcher cannot reach says nothing new about its children.
        const away = this.away.has(hostOf(child));
        if (!away && (await this.endedBeforeSeen(child))) continue;
        if (this.seenStatus(child) !== 'blocked') this.gaveUp.delete(child.id);
        // A state built for another pane counts that pane's turns: a restart,
        // resume, move or teleport gave the child a new one (issue #271).
        const state = this.catchUpCount(child, this.stateFor(child, now));
        // The harness's own record of the turn, on this machine, when it keeps
        // one: when the turn last produced something and which call is open
        // (issue #693). A child with one is judged by it alone, and its screen
        // resets nothing.
        const turn = away ? undefined : await this.turnRecord(child, state);
        const busy = away || turn ? false : await this.childIsBusy(child, now);
        // A spawn can set its own stuck and inactivity thresholds. The stuck one
        // is what the lab uses to reach that event in seconds rather than minutes.
        // While its machine is unreachable a child is never stuck, because its
        // quiet is the link's; the inactivity notice still comes, and says so.
        const limits = limitsFor(child, this.limits);
        const observation = { status: this.seenStatus(child), completionSeq: seqHere(child), busy, prompt: child.prompt?.line, ...(turn?.movedAt === undefined ? {} : { movedAt: turn.movedAt }), ...(turn?.call ? { call: turn.call } : {}) };
        // A child inside a tool call is doing that call, so its quiet is the
        // call's (issue #592), and one open past the stuck threshold is stuck
        // (issue #512). The parent hears which call either way.
        const inside = turn?.call;
        const { state: next, event } = advance(state, { ...observation, inCall: inside !== undefined, unreachable: away }, now, away ? { ...limits, stuckMs: Number.POSITIVE_INFINITY } : limits);
        // A child its own machine judges gets its stuck, inactive and idle
        // events from there (issue #693), so a turn end reaches the parent from
        // one source. The parent still answers a dialog and reads an exit.
        if (event !== 'blocked' && event !== 'exited' && this.judgedFar(child, event ?? 'stuck', seqHere(child))) {
          // The state keeps the turn this watcher last told, not the one it
          // passed over, so the record never claims a turn the parent heard
          // from nobody. A verdict read while this pass waited set it last.
          const latest = this.states.get(child.id);
          this.states.set(child.id, { ...next, reportedFor: latest && latest.paneId === next.paneId ? latest.reportedFor : state.reportedFor });
          continue;
        }
        // A pane herdr closed with no event reaching this watcher, as a
        // subscription that went quiet on a far link does, would otherwise raise
        // one stuck and one inactivity alert about a pane that no longer exists.
        // Before such an alert goes out, ask herdr once, and a pane it no longer
        // lists ends the child's record as an exit.
        if ((event === 'stuck' || event === 'inactive') && !(await this.paneStillListed(child, hostOf(child)))) {
          this.states.delete(child.id);
          this.markExited(child, undefined, undefined, 'missing');
          this.dropLink(hostOf(child));
          void this.reconcileAndSubscribe();
          continue;
        }
        this.states.set(child.id, next);
        // The call a stuck event names goes on the record before the offer, so
        // a daemon that starts again does not tell it twice (issue #693).
        const stuckOn = event === 'stuck' && next.firedStuckCall !== undefined && next.firedStuckCall !== state.firedStuckCall ? inside : undefined;
        if (stuckOn) {
          updateChild(this.parentId, child.id, (entry) => {
            stuckCallTold(entry, stuckOn.id);
          });
        }
        // How many notices the quiet spell has sent goes on the record before
        // the offer, whether this pass raised one or a stuck event stood for it,
        // so a daemon that starts again cannot send the same one twice.
        if (next.inactiveNotices !== undefined && next.lastInactiveAt !== undefined && (next.inactiveNotices !== (child.inactiveNotices ?? 0) || next.firedInactiveFor !== Date.parse(child.inactiveNotifiedFor ?? ''))) {
          const since = new Date(next.firedInactiveFor ?? next.lastActivityAt).toISOString();
          const notices = next.inactiveNotices;
          const kind = next.inactiveKind ?? 'activity';
          updateChild(this.parentId, child.id, (entry) => {
            inactiveNoticed(entry, since, notices, kind);
          });
        }
        if (!event) continue;
        // An inactive notice due after the batching point waits for another
        // event, or for its wait to end, rather than waking the parent alone.
        const quiet = next.lastInactiveAt === undefined ? 0 : now - next.lastInactiveAt;
        const notice = event === 'inactive'
          ? {
              inactiveSince: new Date(next.firedInactiveFor ?? next.lastActivityAt).toISOString(),
              notice: next.inactiveNotices ?? 1,
              quietKind: next.inactiveKind ?? 'activity',
              ...(batchedNotice(quiet) ? { batchedUntil: new Date(now + INACTIVE_BATCH_WAIT_MS).toISOString() } : {}),
            }
          : undefined;
        // Bellwether reports a dialog and never answers it, apart from the
        // dialogs in the harness's set, which answerStartupDialog owns: Claude
        // Code's startup questions, and the two questions it declines for a
        // child it started. Approving a permission question is the operator's
        // decision, not the tool's: do not add a keystroke on this path.
        // test/integration/blocked-modal.test.ts fails when one reaches the pane.
        if (event === 'blocked') {
          // A dialog the hook already named reaches the parent as it is: herdr
          // reports a Claude Code dialog blocked at 3 s, before the hook's 6 s, so
          // a question Bellwether answers is read from the screen below first.
          if (child.prompt) {
            this.offer(child, event, this.describeBlocked(child, child.prompt.line));
            continue;
          }
          // TODO(api): the screen decides whether this blocked child is on a Claude
          // Code startup question, which the watcher answers itself. herdr's blocked
          // status does not say which dialog is up, and Claude Code runs no hook for
          // its startup questions: the Notification hook fires for a permission or
          // MCP dialog only, about 6 s after it opens, which is after this event
          // settles. A field on herdr's status event naming the pending dialog, or a
          // Claude Code hook that fires as any dialog opens, would retire the read
          // as evidence. The same text names the dialog for the parent.
          const dialog = await this.clientFor(hostOf(child), child.paneHerdr)
            .then((client) => client.paneRead({ paneId: child.paneId, source: 'detection', lines: 30 }))
            .catch(() => BLANK_SCREEN);
          if (this.answerStartupDialog(child, dialog.plain)) continue;
          this.offer(child, event, this.describeBlocked(child, detectModal(dialog)));
          continue;
        }
        if (event === 'idle') {
          // herdr reports a harness that waits on a dialog as idle or done when
          // the harness never told it otherwise, as pi does for an extension's
          // dialog and Claude Code does for its account-mismatch question.
          // TODO(api): the screen tells a finished turn from a dialog for a harness
          // that does not report its prompts. A child whose harness reported one
          // never gets here: the open prompt holds idle back. pi's ui_prompt_start
          // retires this read for a local pi child, and the Notification hook in a
          // local Claude Code child's own settings retires it for a permission or
          // MCP dialog that outlasts Claude Code's 6 s wait before it notifies.
          // Three cases still come here: a Claude Code dialog younger than that
          // wait when idle settles at 5 s, a dialog Claude Code sends no notification
          // for (its startup questions, a free-text box, a custom screen), a child
          // started with CLAUDE_CODE_DISABLE_PERMISSION_PROMPT_NOTIFY_HOOKS, and any child on
          // another machine, whose hook and pi notice reach only that machine's
          // daemon. A Claude Code hook that fires as any dialog opens, with no
          // delay, or a herdr status that maps every harness's dialog to blocked,
          // would retire the rest.
          // detectModal decides a dialog first, on every line, and needs its marker
          // or y/n question solid, so a faint suggestion in the box is no dialog.
          // A run on its harness's server has no screen, and no dialog to read on one.
          const screen = serverRuns(child)
            ? BLANK_SCREEN
            : await this.clientFor(hostOf(child), child.paneHerdr)
                .then((client) => client.paneRead({ paneId: child.paneId, source: 'detection', lines: 30 }))
                .catch(() => BLANK_SCREEN);
          const line = detectModal(screen);
          if (line) {
            // The turn stays unreported, so the idle event still comes once the
            // dialog closes and the child settles.
            const held: ClassifierState = { ...next, reportedFor: state.reportedFor, prompt: line, promptSince: now, firedBlocked: true };
            if (this.answerStartupDialog(child, screen.plain)) {
              this.states.set(child.id, state);
              continue;
            }
            updateChild(this.parentId, child.id, (entry) => {
              entry.prompt = { line, source: 'screen', since: new Date(now).toISOString() };
            });
            this.states.set(child.id, held);
            this.offer(child, 'blocked', this.describeBlocked(child, line));
            continue;
          }
        }
        // A turn that ended on a provider or authentication error leaves the
        // record as a failure before the parent hears of the turn, so neither
        // agent_list nor the idle event calls such a child healthy (#401).
        const failure = event === 'idle' ? this.turnError(child) : undefined;
        // The parent has heard of no turn in this pane yet, so this one was the first there.
        const first = child.turnNotified?.paneId !== child.paneId;
        const fresh = failure && failure.at !== child.turnFailed?.at ? { ...failure, ...(first ? { firstTurn: true as const } : {}) } : undefined;
        if (fresh) updateChild(this.parentId, child.id, (entry) => turnFailed(entry, fresh));
        // A turn that finished clears the failure, so the record always speaks
        // of the newest turn rather than of the last one that went wrong.
        if (event === 'idle' && !failure && child.turnFailed) updateChild(this.parentId, child.id, (entry) => turnFailed(entry, undefined));
        const quietSince = event === 'inactive' ? next.lastActivityAt : next.lastBusyAt;
        // The turn this idle event tells: the pane and its number, which the
        // outbox takes once (issue #772). The record learns it after the offer.
        const idleTurn = event === 'idle' && next.completionSeq !== undefined && (child.paneId || serverRuns(child)) ? { paneId: child.paneId, seq: next.completionSeq } : undefined;
        this.offer(child, event, fresh ? this.describeFailure(child, fresh) : await this.describe(child, event, quietSince, now, inside, stuckOn), undefined, notice, idleTurn);
      } finally {
        // The status herdr reported, the turn told and a report that waits, in one write after any offer.
        this.settleRecord(child);
      }
    }
    for (const child of record.children) this.settleRecord(child);
    this.publish();
  }

  /**
   * Write what a pass decided for a child, in one record write after any offer
   * it made: the status herdr reported (with `withStatus`), the turn the parent
   * last heard about, and a final report that waits for its turn to end. A
   * watcher seeds a child from these, so a new service, a daemon that took
   * over, or a reconnect compares against what the parent was told rather than
   * against herdr's current answer. The seed only spares the classifier a
   * re-offer: the outbox's refusal of a turn it took is what tells a parent of
   * it once (issue #772). This is the one place the watcher writes a status,
   * which test/unit/status-owner.test.ts holds.
   */
  private settleRecord(child: ChildRecord, withStatus = true): void {
    const seen = withStatus ? this.observed.get(child.id) : undefined;
    if (seen) this.observed.delete(child.id);
    const turn = this.toldTurn(child);
    if (!seen && !turn) return;
    updateChild(this.parentId, child.id, (entry) => {
      if (seen) {
        if (entry.lastStatus !== seen.status) statusChanged(entry, seen.at);
        statusSeen(entry, seen.status);
      }
      // The record moved to another pane since this pass read it: that pane counts its own turns.
      if (!turn || entry.paneId !== child.paneId) return;
      turnTold(entry, child.paneId, turn.told);
      reportPending(entry, turn.pending);
    });
    if (!turn) return;
    toldAs(child, readParent(this.parentId)?.children.find((entry) => entry.id === child.id));
    reportPending(child, turn.pending);
  }

  /** What the record should keep of the turns told in the child's pane, or nothing when it keeps it already. */
  private toldTurn(child: ChildRecord): { told: { crossing: boolean; seq: number | undefined; baseline: ChildRecord['turnBaseline'] }; pending: boolean } | undefined {
    const state = this.states.get(child.id);
    if (!state || !(child.paneId || serverRuns(child)) || state.paneId !== child.paneId) return undefined;
    const pending = Boolean(state.reportPending);
    // In a pane the child crossed into, before a turn there was told, the
    // record keeps where counting starts rather than a turn (issue #271): a
    // turn number would read as a turn the child finished in this pane.
    const told = state.reportedFor !== undefined && !state.fresh && state.reportedFor !== state.base ? state.reportedFor : undefined;
    const crossing = state.fresh || state.base !== undefined;
    const baseline = crossing && told === undefined ? { paneId: child.paneId, ...(state.base === undefined ? {} : { seq: state.base }), ...(state.fresh ? {} : { worked: true as const }) } : undefined;
    const known = child.turnNotified?.paneId === child.paneId ? child.turnNotified.seq : undefined;
    const sameBaseline = JSON.stringify(child.turnBaseline ?? null) === JSON.stringify(baseline ?? null);
    if (crossing ? known === told && sameBaseline : known === state.reportedFor) {
      if (Boolean(child.reportPending) === pending) return undefined;
    }
    return { told: crossing ? { crossing, seq: told, baseline } : { crossing, seq: state.reportedFor, baseline: undefined }, pending };
  }

  private readonly answering = new Set<string>();
  /** Children whose startup dialog outlasted its wait in this blocked spell. */
  private readonly gaveUp = new Set<string>();

  /**
   * A Claude Code startup dialog on a child's screen is Bellwether's to
   * answer, never the operator's: a resumed session shows the development
   * channel question again, long after its spawn returned. Answer it here and
   * publish nothing. Returns false for any other dialog, and for one whose
   * answer already failed, which then reaches the parent as blocked.
   */
  private answerStartupDialog(child: ChildRecord, screen: string): boolean {
    const dialogs = harnessFor(child.kind)?.startup;
    const dialog = dialogs && this.answers(child) ? detectDialog(screen, dialogs) : undefined;
    if (!dialogs || !dialog || this.gaveUp.has(child.id)) return false;
    if (this.answering.has(child.id)) return true;
    // A child on another machine whose daemon covers its dialogs is answered by a relay request that daemon types (issue #762).
    const far = farEnds(child);
    if (far && !this.answerFar) return false;
    this.answering.add(child.id);
    this.log(`${child.name} is on ${dialogName(dialog, dialogs)}; answering it${far ? ` through machine ${hostOf(child)}` : ''}`);
    void (async () => {
      // Each decision goes on the record as its Enter goes out, ahead of the idle event it causes.
      const onDecision = (decision: DialogDecision): void => recordDecisions(this.parentId, child.id, [decision]);
      if (far && this.answerFar) {
        // The decisions come back with the answer, once the far daemon has typed it.
        recordDecisions(this.parentId, child.id, await this.answerFar(child));
        return;
      }
      const watch = await watchStartup(await this.clientFor(hostOf(child), child.paneHerdr), child.paneId, this.controller?.signal, { dialogs, by: 'watcher', onDecision });
      try {
        await watch.answer();
      } finally {
        watch.close();
      }
    })()
      .catch((error: unknown) => {
        this.log(`answering ${child.name}'s startup dialog failed: ${String(error)}`);
        this.gaveUp.add(child.id);
        const state = this.states.get(child.id);
        if (state) this.states.set(child.id, { ...state, firedBlocked: undefined });
      })
      .finally(() => this.answering.delete(child.id));
    return true;
  }

  /**
   * Whether Bellwether answers this child's dialogs: only for a child it
   * started. An adopted child's session began under someone else's settings,
   * and a parent never types into a pane it does not own, so each of its
   * dialogs reaches the parent as blocked.
   */
  private answers(child: ChildRecord): boolean {
    return answersDialogs(child) && Boolean(harnessFor(child.kind)?.startup);
  }

  /**
   * The child's transcript. A spawn can finish before herdr has detected the
   * agent, and Claude Code writes its file only at the first turn, so the path
   * is resolved lazily rather than only at spawn time.
   */
  private async transcriptFor(child: ChildRecord): Promise<string | undefined> {
    // A remote child's transcript sits on its own machine's disk. A child that
    // moved away keeps the path of the one it left here, which ends before the
    // move, so that path never stands for it (issue #272).
    if (hostOf(child) !== LOCAL_HOST) return undefined;
    if (child.transcript) return child.transcript;
    // With the session known, a look is a file check, so it runs every pass.
    if (child.session) return this.recordTranscript(child, child.session.value);
    // Without it, a look costs a herdr call. A child whose harness reports no
    // session would otherwise cost one per tick forever, so look again once a
    // minute at most, because herdr can report the session a little after the
    // spawn returns.
    const lastLook = this.transcriptLookAt.get(child.id) ?? 0;
    if (this.now() - lastLook < TRANSCRIPT_LOOK_INTERVAL_MS) return undefined;
    this.transcriptLookAt.set(child.id, this.now());
    try {
      const result = await (await this.clientFor(LOCAL_HOST)).request('agent.get', { target: child.paneId });
      const record = isRecord(result) && isRecord(result['agent']) ? result['agent'] : isRecord(result) ? result : undefined;
      const session = sessionFrom(record?.['agent_session']);
      if (!session) return undefined;
      const changed = updateChild(this.parentId, child.id, (entry) => {
        sessionSeen(entry, session);
      });
      if (changed) this.learnKnowledge(changed);
      return this.recordTranscript(child, session.value);
    } catch {
      return undefined;
    }
  }

  /**
   * Give the child its knowledge entry once its harness session is known
   * (issue #501). A far child's entry is its own machine's to write, and
   * `learnChild` writes nothing for one.
   */
  private learnKnowledge(child: ChildRecord): void {
    if (!child.session?.value) return;
    const parent = readParent(this.parentId);
    if (parent) learnChild(parent, child);
  }

  /**
   * Look for the transcript of a session on this machine and write what was
   * found to the record: the path, or why there is none. The registry is
   * written only when that changes. The knowledge entry keeps the same path
   * and whether the file was there, because a search promises a resume only
   * for an entry whose last check found it (issue #501).
   */
  private recordTranscript(child: ChildRecord, session: string, newSession = false): string | undefined {
    const conversation = harnessFor(child.kind)?.conversation;
    const found = conversation ? conversation.locate(session, child.cwd) : { missing: `Bellwether knows no ${child.kind} harness` };
    const at = new Date().toISOString();
    if (found.path) {
      // A pi child started on pi's default names it in its session file.
      const model = !child.model ? conversation?.modelOf?.(found.path) : undefined;
      const changed = updateChild(this.parentId, child.id, (entry) => {
        transcriptFound(entry, found);
        if (model && !entry.model) entry.model = { ...model, source: 'session' };
      });
      if (changed) learnTranscript(changed, found, at);
      return found.path;
    }
    if (found.missing !== child.transcriptMissing) {
      const changed = updateChild(this.parentId, child.id, (entry) => {
        transcriptFound(entry, found, newSession);
      });
      if (changed) learnTranscript(changed, found, at);
    }
    return undefined;
  }

  /** Whether the child moved since the last look. Transcript growth, then screen. */
  private async childIsBusy(child: ChildRecord, now: number): Promise<boolean> {
    // A run on its harness's server says when it last moved in the status the folder's change made the watcher read.
    if (serverRuns(child)) {
      const stamp = this.serverStates.get(child.id)?.activity;
      if (stamp === undefined) return false;
      const previous = this.storeStamps.get(child.id);
      this.storeStamps.set(child.id, stamp);
      if (previous === undefined || stamp <= previous) return false;
      updateChild(this.parentId, child.id, (entry) => {
        busyAt(entry, new Date().toISOString());
      });
      return true;
    }
    // A harness with a store of its own, such as OpenCode, changes a row with
    // each step its session takes, and the store says so without a screen read.
    const activity = harnessFor(child.kind)?.conversation.activity;
    if (activity) {
      const stamp = activity(child);
      if (stamp === undefined) return false;
      const previous = this.storeStamps.get(child.id);
      this.storeStamps.set(child.id, stamp);
      if (previous === undefined || stamp <= previous) return false;
      updateChild(this.parentId, child.id, (entry) => {
        busyAt(entry, new Date().toISOString());
      });
      return true;
    }
    const transcript = await this.transcriptFor(child);
    if (transcript) {
      try {
        const size = fs.statSync(transcript).size;
        const previous = this.transcriptSizes.get(child.id);
        this.transcriptSizes.set(child.id, size);
        this.transcriptMoved.set(child.id, { bytes: size, delta: previous === undefined ? 0 : Math.max(0, size - previous) });
        // The first look only sets the baseline.
        if (previous === undefined || size <= previous) return false;
        if (!conversationGrowth(readRange(transcript, previous, size))) return false;
        updateChild(this.parentId, child.id, (entry) => {
          busyAt(entry, new Date().toISOString());
        });
        return true;
      } catch {
        return false;
      }
    }
    // A harness with no transcript moves only its screen, which costs a read.
    if (this.screenPollMs <= 0) return false;
    const last = this.screenReadAt.get(child.id) ?? 0;
    if (now - last < this.screenPollMs) return false;
    this.screenReadAt.set(child.id, now);
    try {
      // TODO(api): a screen diff stands in for an activity signal on a harness with
      // no transcript. herdr's schema lists a `pane_output_changed` event carrying the
      // pane's output revision, but herdr 0.9.5 offers it neither in events.subscribe
      // nor in events.wait, which answers that it supports only agent status matches.
      // A subscribable `pane_output_changed` would replace this read.
      // A suggestion that changes in the box is not the child at work, so the diff reads content only.
      const screen = (await (await this.clientFor(hostOf(child), child.paneHerdr)).paneRead({ paneId: child.paneId, source: 'recent_unwrapped', lines: 40 })).content;
      const lines = screen.split('\n').filter((line) => line.trim().length > 0 && !/⏱|\[\d+% ·/.test(line));
      const previous = this.lastScreen.get(child.id);
      this.lastScreen.set(child.id, lines.join('\n'));
      if (previous !== undefined && previous !== lines.join('\n')) {
        updateChild(this.parentId, child.id, (entry) => {
          busyAt(entry, new Date().toISOString());
        });
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  private readonly lastScreen = new Map<string, string>();

  /**
   * What the parent is told about a child event. `inside` is the tool call the
   * child's transcript shows it in, when this pass read one: the quiet is then
   * the command's, and the parent hears which command (issue #592).
   */
  private async describe(child: ChildRecord, event: ChildEventKind, quietSince: number, now: number, inside?: ActivityCall, stuckOn?: ActivityCall): Promise<string> {
    const age = this.age(Date.parse(child.startedAt));
    if (event === 'exited') return this.describeExit(child, child.exitCode, child.harnessEnded === 'before-start');
    if (event === 'blocked') {
      if (child.prompt) return this.describeBlocked(child, child.prompt.line);
      // Pane feature: the parent's event text names the dialog its child is blocked on.
      const dialog = await this.clientFor(hostOf(child), child.paneHerdr)
        .then((client) => client.paneRead({ paneId: child.paneId, source: 'detection', lines: 30 }))
        .catch(() => BLANK_SCREEN);
      return this.describeBlocked(child, detectModal(dialog));
    }
    // Measure the quiet period on the classifier's own clock. The registry's
    // lastBusyAt can be written by another process that only sees file size.
    // A stuck event is a claim about a child herdr cannot name a status for, so
    // it carries the measurements the claim rests on: the status, the
    // transcript and its growth since the last look, and the quiet time
    // (2026-12-07: a stuck event interrupted a child that was mid-turn).
    // A stuck call is a claim the harness's own record makes: the call it
    // started has no result yet. The event names the call and its age, and
    // what herdr reports beside it (issue #512).
    if (event === 'stuck' && stuckOn) {
      const named = stuckOn.detail ? `: ${stuckOn.detail}` : '';
      return `${childLabel(child)} has been inside one ${stuckOn.tool} call for ${this.age(stuckOn.since, now)}${named}. Its harness recorded the call starting and no result since, and herdr reports it ${child.lastStatus}. Read its screen with agent_read before acting: the call may be waiting on something that will never answer. Last screen lines:\n${trim(await this.screenTail(child))}`;
    }
    if (event === 'stuck') return `${childLabel(child)} has been quiet for ${this.age(quietSince, now)}, and herdr reports no status for it. ${this.stuckMeasures(child)} Last screen lines:\n${trim(await this.screenTail(child))}`;
    if (event === 'inactive') {
      const call = inside ? this.insideCall(inside, now) : '';
      return `${childLabel(child)} has shown no activity for ${this.age(quietSince, now)}, and its status is ${child.lastStatus}.${call}${this.awayWarning(child)}${this.relayWarning(child)}${this.nextNotice(child)} Last screen lines:\n${trim(await this.screenTail(child))}`;
    }
    // The turn's own last message, never the last report: a report is an event
    // of its own, and the record keeps it after the turn it belonged to.
    const last = await this.lastMessage(child);
    if (last.text) return `${childLabel(child)} went idle after ${age}${silence(child)}:\n${last.text}`;
    const screen = trim(await this.screenTail(child));
    // A child on another machine whose message the relay could not fetch: say
    // so, and label the screen, so an empty prompt never reads as its answer.
    if (last.why) return `${childLabel(child)} went idle after ${age}${silence(child)}. ${last.why}${this.relayWarning(child)}${screen ? ` Last screen lines:\n${screen}` : ' Its screen shows nothing readable either.'}`;
    return `${childLabel(child)} went idle after ${age}${silence(child)}:${screen ? `\n${screen}` : ' no message and no readable screen.'}`;
  }

  /** What the watcher measured about a child it calls stuck: its transcript, or the fact that it has none to read. */
  private stuckMeasures(child: ChildRecord): string {
    const moved = this.transcriptMoved.get(child.id);
    if (!moved) return 'Its harness keeps no transcript Bellwether can read.';
    const grown = moved.delta > 0 ? `+${this.bytes(moved.delta)} since the last look` : 'unchanged since the last look';
    return `Its transcript is ${this.bytes(moved.bytes)} (${grown}).`;
  }

  /** A size in bytes, or in kB or MB for a long transcript. */
  private bytes(size: number): string {
    if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
    if (size >= 1024) return `${(size / 1024).toFixed(1)} kB`;
    return `${size} bytes`;
  }

  /** For a child whose machine's herdr the watcher cannot reach, one sentence that says it is unreachable, not exited. */
  private awayWarning(child: ChildRecord): string {
    const away = this.away.get(hostOf(child));
    if (!away) return '';
    return ` Bellwether cannot reach herdr on machine ${hostOf(child)} since ${away.since} (${away.error}), so that status is the last one it saw: the child is unreachable, not exited, and Bellwether reads it again once the machine answers.`;
  }

  /**
   * For a child on another machine the daemon cannot reach, one sentence that
   * says so: its quiet may be the connection's, and a report may be waiting there.
   */
  private relayWarning(child: ChildRecord): string {
    const host = hostOf(child);
    if (host === LOCAL_HOST || !this.relayState) return '';
    const state = this.relayState(host);
    if (state?.status === 'connected') return '';
    if (!state) return ` Bellwether holds no connection to machine ${host}, so it is not hearing from it.`;
    const heard = state.lastConnectedAt ? `last connected at ${state.lastConnectedAt}` : 'never connected';
    const ending = endingOf(state);
    // A connection that stopped is not a failed attempt, and a machine that drained reads as one that works (issue #432).
    const why = ending ? (ending.stopped ? `, and the connection ${ending.text}` : `, and the last attempt failed with ${ending.text}`) : '';
    return ` Bellwether is not hearing from machine ${host}: it is ${state.status} (${heard})${why}. A report the child made waits there and arrives once the connection returns.`;
  }

  /**
   * One line for the dialog, not the screen: enough to tell a trust question
   * from a permission question. agent_read shows the whole screen.
   */
  private describeBlocked(child: ChildRecord, line: string | undefined): string {
    const what = line ? `: ${line}` : ', which Bellwether could not name from the screen';
    return `${childLabel(child)} is blocked on a dialog after ${this.age(Date.parse(child.startedAt))}${what}\nIt waits for a person to answer, and Bellwether does not answer it. Read the screen with agent_read, then answer with agent_send keys.`;
  }

  private describeExit(child: ChildRecord, code: number | undefined, beforeStart = false): string {
    if (child.paneEnd?.how === 'claim-lost' && !heldByAdoption(child)) return `${childLabel(child)} is not a child of this session any more: once the relay came back, machine ${hostOf(child)} no longer held pane ${child.paneId} for it: ${child.paneEnd.reason ?? 'it gave no reason'}. Bellwether stopped watching the pane.`;
    if (child.paneEnd?.how === 'claim-lost') return `${childLabel(child)} is not a child of this session any more: once the relay came back, machine ${hostOf(child)} no longer held this session's claim on pane ${child.paneId} and refused it: ${child.paneEnd.reason ?? 'it gave no reason'}. Bellwether stopped watching the pane.`;
    if (child.paneEnd?.how === 'adopt-refused') return `${childLabel(child)} is not a child of this session: machine ${hostOf(child)} refused the adoption Bellwether was not sure of: ${child.paneEnd.reason ?? 'it gave no reason'}. Bellwether stopped watching pane ${child.paneId}.`;
    if (child.paneEnd?.how === 'session-changed') return `${childLabel(child)} left its pane: herdr reports ${child.paneEnd.session ? `session ${child.paneEnd.session}` : 'another session'} in pane ${child.paneId} now, not ${child.session?.value ?? 'the adopted one'}, the session this parent adopted. Bellwether stopped watching the pane: adopt it again to watch the new session.`;
    const coded = code === undefined ? '' : ` with code ${code}`;
    // A restart that reported keeping this pane owes the parent the news that
    // the pane went anyway (2026-12-07: a pi pane closed after a kept restart).
    const kept = closedAfterKeptRestart(child) ? ` Its pane ${child.paneId} closed at ${child.paneEnd?.at}, though the restart at ${child.restartedAt} reported keeping it.` : '';
    const tab = child.harnessEnded ? ' Its tab stays open on the shell the harness ran in, with what the harness printed before it ended: agent_read shows that screen, and agent_stop closes the tab.' : '';
    if (beforeStart) return `${childLabel(child)} never started: its ${child.kind} process ended${coded} before it reported anything, so it did not run its task.${tab}`;
    return `${childLabel(child)} exited${coded}.${kept}${tab}`;
  }

  /**
   * The error the child's latest turn ended on, read from its transcript on
   * this machine. A child on another machine is not read here: its transcript
   * is on that machine's disk, and the relay read gives its last message only.
   */
  private turnError(child: ChildRecord): TurnError | undefined {
    if (hostOf(child) !== LOCAL_HOST) return undefined;
    // A run on its harness's server names its last turn's failure in its status.
    if (serverRuns(child)) {
      const state = this.serverStates.get(child.id);
      return state?.failed ? { at: new Date(state.activity ?? Date.parse(child.lastBusyAt)).toISOString(), message: state.failed, auth: false } : undefined;
    }
    const read = harnessFor(child.kind)?.conversation.turnError;
    if (!read) return undefined;
    const transcript = child.transcript;
    if (!transcript) return undefined;
    return read(transcript);
  }

  /**
   * The idle event of a child whose turn failed. It names the provider's own
   * words and what the parent can do, so a child that takes its brief and then
   * fails every turn is never reported as a finished turn (#401).
   */
  private describeFailure(child: ChildRecord, failure: TurnError): string {
    const provider = failure.provider ? `provider ${failure.provider}` : 'its provider';
    const model = failure.model ? ` and model ${failure.model}` : '';
    // A route that serves the model is the one whose launcher can supply the
    // key, and naming it here saves the parent from working that out.
    const route = routeServingModel(child.kind, failure.model);
    const fix = route
      ? `Start it on route ${route}, whose launcher supplies the key, with agent_restart via ${route}. Or give it a provider and model whose key its own shell holds.`
      : 'Start it with the credential its provider reads, or give it a provider and model whose key its own shell holds.';
    const why = failure.auth
      ? `${provider}${model} did not accept its credential, so every turn it takes fails until the credential changes. ${fix}`
      : `${provider}${model} answered with an error, so the turn did not finish. It can try again on its next turn, and agent_restart starts it on the same session if the provider keeps failing.`;
    const routed = routedFirstTurn(child, failure);
    return `${childLabel(child)} went idle after ${this.age(Date.parse(child.startedAt))}, and its last turn failed: ${why}${routed ? ` ${routed}` : ''}\nWhat ${harnessFor(child.kind)?.label ?? 'the harness'} reported: ${failure.message}`;
  }

  /**
   * The sentence an inactivity notice carries for a child inside a tool call:
   * which tool, how long it has run, and what it names, so a parent reads a
   * long command rather than a frozen screen (issue #592).
   */
  private insideCall(call: ActivityCall, now: number): string {
    const ran = Number.isFinite(call.since) ? ` that started ${this.age(call.since, now)} ago` : '';
    const named = call.detail ? `: ${call.detail}` : '';
    return ` Its harness recorded it inside a ${call.tool} call${ran}${named}, with no result yet.`;
  }

  /**
   * What the harness's own record says about the child's turn on this machine
   * (issue #693): the last moment the turn produced something, and the call it
   * has been inside longest. Undefined for a harness that keeps no such record
   * and for a child on another machine, which are judged as before.
   *
   * A harness whose adapter sends its events has them in the book already.
   * Otherwise the transcript is read from a byte cursor, never whole, so each
   * look costs the lines the harness wrote since the last one. A harness that
   * keeps a record this pass could not read yet gives an empty answer: nothing
   * moves its clock, and its screen does not stand in.
   */
  private async turnRecord(child: ChildRecord, state: ClassifierState): Promise<{ movedAt?: number; call?: ActivityCall } | undefined> {
    // TODO(api): a child on another machine is judged there once that
    // machine's daemon says so (judgedFar, issue #693), and this watcher then
    // offers none of its stuck, inactive or idle events. Until then, after
    // that machine hands judging back, and for good on a machine whose
    // Bellwether predates the far judge or for a harness that keeps no record
    // that machine can read, the screen diff in
    // childIsBusy stands in: its transcript and its adapter's events are on
    // that machine, and no clock crosses.
    if (hostOf(child) !== LOCAL_HOST) return undefined;
    const source = harnessFor(child.kind)?.classify.activity;
    if (source !== 'events' && source !== 'transcript') return undefined;
    const run = child.paneId;
    // The adapter's own events, once it sent any for this run, say everything.
    let clock = this.activity.read(child.id, run);
    if (!clock) {
      const kept = this.transcriptClocks.get(child.id);
      let built = kept && kept.run === run ? kept.clock : undefined;
      const file = await this.transcriptFor(child);
      const added = file ? readAppended(file, this.cursors.get(child.id)) : undefined;
      if (added) {
        this.cursors.set(child.id, added.cursor);
        this.transcriptMoved.set(child.id, { bytes: added.size, delta: added.grew });
        built = foldAll(built ?? EMPTY_CLOCK, transcriptActivity(added.lines, this.now()));
      }
      // herdr reports the child back at its prompt: the turn ended, and a call
      // its transcript left without a result ended with it.
      if (built && isReady(child.lastStatus) && !isReady(state.status)) built = foldActivity(built, { kind: 'turn-stop', at: this.now() });
      if (built) this.transcriptClocks.set(child.id, { run, clock: built });
      clock = built;
    }
    if (!clock) return {};
    const call = oldestCall(clock);
    return {
      ...(clock.movedAt === undefined ? {} : { movedAt: clock.movedAt }),
      ...(call ? { call: { id: call.id, tool: call.tool, since: call.since, ...(call.detail ? { detail: call.detail } : {}) } } : {}),
    };
  }

  /** Where the watcher stands in each child's transcript. */
  private readonly cursors = new Map<string, TranscriptCursor>();

  /** The clock each child's transcript built, for the run in the pane it was read for. */
  private readonly transcriptClocks = new Map<string, { run: string; clock: TurnClock }>();

  private async screenTail(child: ChildRecord, lines = 40): Promise<string> {
    if (serverRuns(child)) return '';
    // Pane feature: the last screen lines go into the parent's event text, for a
    // stuck or inactive child, or an idle one with no report and no transcript.
    // A suggestion in the input box stays out of it, and its last line says what
    // the box holds, so a parent never reads a suggestion as somebody's words.
    return this.clientFor(hostOf(child), child.paneHerdr)
      .then((client) => client.paneRead({ paneId: child.paneId, source: 'recent_unwrapped', lines }))
      .then(shownScreen)
      .catch(() => '');
  }

  /**
   * The child's last assistant message: from its transcript or store on this
   * machine, or over the relay connection for a child on another machine
   * (issue #272). `why` says, for a far child, why no message came back.
   */
  private async lastMessage(child: ChildRecord): Promise<{ text?: string; why?: string }> {
    const host = hostOf(child);
    if (host !== LOCAL_HOST) {
      if (!this.remoteLastMessage) return { why: `Bellwether could not read its last message on machine ${host}, because this session holds no connection there.` };
      // The read goes only over a connection that is open, and waits a bounded
      // time: the watcher's pass serves every child, and a read that waited on
      // a reconnect would hold back each event behind it.
      const link = this.relayState?.(host);
      if (this.relayState && link?.status !== 'connected') return { why: `Bellwether could not read its last message on machine ${host}, because its connection there is not open.` };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const late = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${REMOTE_READ_MS} ms`)), REMOTE_READ_MS);
        });
        const text = (await Promise.race([this.remoteLastMessage(child), late]))?.trim();
        return text ? { text } : { why: `Bellwether could not read its last message on machine ${host}: that machine has no transcript message for it.` };
      } catch (error) {
        return { why: `Bellwether could not read its last message on machine ${host}: ${(error as Error).message}.` };
      } finally {
        clearTimeout(timer);
      }
    }
    const runs = serverRuns(child);
    if (runs) {
      const last = await runs.last(child).catch((error: unknown) => ({ failed: (error as Error).message }) as { text?: string; failed?: string });
      return last.text ? { text: last.text } : { why: last.failed ? `Its last turn failed: ${last.failed}` : `${harnessFor(child.kind)?.label ?? 'Its harness'} holds no answer from it yet.` };
    }
    const fromStore = harnessFor(child.kind)?.conversation.lastMessage;
    if (fromStore) return { text: fromStore(child) };
    const transcript = await this.transcriptFor(child);
    return { text: transcript ? lastAssistantMessage(transcript) : undefined };
  }

  private offer(child: ChildRecord, event: ChildEventKind, given: string, via?: ReportVia, notice?: InactiveNotice, turn?: { paneId: string; seq: number }): void {
    // The parent hears each answer Bellwether gave for the child once, with
    // the first event after it, right under the event's first line.
    const { taken, earlier } = takeUntoldDecisions(this.parentId, child.id);
    const [headline = '', ...rest] = given.split('\n');
    const text = taken.length ? [headline, describeDecisions(childLabel(child), taken, earlier), ...rest].join('\n') : given;
    const state = event === 'blocked' || event === 'stuck' || event === 'idle' ? { status: this.seenStatus(child), stateChangeSeq: child.stateChangeSeq } : {};
    this.outbox.offer({ childId: child.id, name: child.name, kind: child.kind, paneId: child.paneId, event, text, at: new Date().toISOString(), ...state, ...(via ? { via } : {}), ...(notice ?? {}), ...(turn ? { turn } : {}) });
    this.outbox.prune();
    this.outbox.save(this.parentId);
  }

  /** Settle the entries a newer child state made stale, against the registry as it is now. */
  private settleStale(): void {
    const children = readParent(this.parentId)?.children ?? [];
    this.outbox.settleSuperseded(children);
  }

  /** The receipts this parent's adapter already received, so a repeat neither starts an alert nor releases a held notice. */
  private readonly handed = new Set<string>();

  /**
   * Hand the adapter every unread entry, plus each entry settled without a
   * receipt since the last call, marked read, so a client holding one drops
   * it instead of sending it again. A notice that waits for another event
   * goes only beside one the parent has not received, or once its wait ends.
   */
  private publish(): void {
    this.settleStale();
    const settled = this.outbox.takeSettled();
    const pending = this.outbox.pending();
    const releasing = releasable(pending, this.now(), this.handed);
    const receipts = new Set(pending.map((entry) => entry.receipt));
    for (const receipt of [...this.handed]) if (!receipts.has(receipt)) this.handed.delete(receipt);
    for (const entry of releasing) this.handed.add(entry.receipt);
    if (!releasing.length && !settled.length) return;
    this.onEntries([...settled, ...releasing]);
  }

  /** Read parent_report lines the children appended to the spool. */
  private tailSpool(): void {
    // The position is a byte count, so it meets the size the prune reads off disk whatever the text holds (issue #477).
    const read = store().reportsSince(this.parentId, { bytes: this.spoolBytes, units: this.spoolOffset });
    if (!read) return;
    this.spoolBytes = read.cursor.bytes;
    this.spoolOffset = read.cursor.units;
    store().markReportsRead(this.parentId, read.cursor);
    for (const line of read.unreadable) this.log(unreadableSpoolLine(spoolPath(this.parentId), line));
    for (const report of read.reports) this.acceptReport(report);
  }

  private acceptReport(report: SpoolReport): void {
    if (report.peer) return this.acceptPeer(report, report.peer);
    if (report.gift) return this.acceptGift(report, report.gift);
    if (report.resumed) return this.acceptResumed(report, report.resumed);
    if (report.schedule) return this.acceptSchedule(report, report.schedule);
    if (report.verdict) return void this.acceptVerdict(report, report.verdict).catch((error: unknown) => this.log(`could not offer the verdict ${report.receipt ?? ''} for child ${report.childId ?? report.childName}: ${(error as Error).message}`));
    if (report.workflow) return this.acceptWorkflow(report, report.workflow);
    if (report.mute) return this.acceptMute(report, report.mute);
    const record = readParent(this.parentId);
    // The child id decides. A name can belong to a stopped child and to the
    // live one spawned after it under the same name, so a name alone finds
    // only a child that has not exited.
    const children = record?.children ?? [];
    const child = (report.childId ? children.find((entry) => entry.id === report.childId) : undefined) ?? children.find((entry) => !entry.exitedAt && entry.name === report.childName);
    if (!child) {
      // The child was given away while this line waited: it belongs to the session that took it now (issue #600).
      const handed = record && report.childId ? giftedHolder(record, report.childId) : undefined;
      if (handed) this.forwardGiven(report, handed);
      return;
    }
    updateChild(this.parentId, child.id, (entry) => {
      entry.lastReport = { status: report.status, text: report.text, at: report.at, seq: report.seq, ...(report.via ? { via: report.via } : {}), ...(report.toolOffered !== undefined ? { toolOffered: report.toolOffered } : {}) };
      // A report from the child is proof that an adapter is there now (issue #149).
      delete entry.noAdapter;
      busyAt(entry, report.at);
    });
    // A child this watcher has not evaluated yet starts from its record, so the
    // report covers the right turn either way.
    const now = this.now();
    this.states.set(child.id, markReported(this.stateFor(child, now), now, report.status !== 'progress'));
    // A status herdr reported waits for the pass that judges it, so the report writes only what it decided.
    this.settleRecord(child, false);
    const label = report.status === 'needs-input' ? 'needs input' : report.status;
    const path = report.via ? `, ${reportViaLine(report.via, report.toolOffered)}` : '';
    this.offer(child, 'report', `${childLabel(child)} reported ${label}${path}:\n${report.text}`, report.via);
    this.publish();
  }

  /**
   * A verdict the child's own machine reached about it (issue #693), read from
   * the spool line this daemon wrote when the relay handed it over. That
   * machine read the turn from the harness's own record, so the parent offers
   * the event as it would its own, and writes what it told on the record
   * before the offer, as its own pass does.
   */
  private async acceptVerdict(report: SpoolReport, verdict: RelayVerdict): Promise<void> {
    const child = readParent(this.parentId)?.children.find((entry) => entry.id === report.childId);
    if (!child || (child.exitedAt && !child.awaitsResume)) return;
    const now = this.now();
    const held = this.states.get(child.id);
    const state = held && held.paneId === child.paneId ? held : seedFor(child, now, { crossed: held !== undefined });
    const call = verdict.call ? { id: verdict.call.id, tool: verdict.call.tool, since: Date.parse(verdict.call.since), ...(verdict.call.detail ? { detail: verdict.call.detail } : {}) } : undefined;
    const quietSince = verdict.quietSince ? Date.parse(verdict.quietSince) : now;
    if (verdict.event === 'exited') {
      // The child's own machine read the pane end (issue #762). It speaks only under the epoch this record holds, as its other verdicts do. An exit already recorded starts the retirement again, which runs one pass at a time and ends at the record's outcome.
      const epoch = verdict.epoch ?? 1;
      if (epoch <= (child.farReleased ?? 0) || epoch < (child.judgedFar?.epoch ?? 1)) return;
      const end = verdict.end;
      if (!end || (verdict.paneId && verdict.paneId !== child.paneId)) return;
      this.markExited(child, end.code, end.harnessEnded ? 'in-pane' : undefined, end.how, { ...(end.session ? { session: end.session } : {}), ...(end.reason ? { reason: end.reason } : {}) });
      this.dropLink(hostOf(child));
      void this.reconcileAndSubscribe();
      this.publish();
      return;
    }
    if (verdict.event === 'judging') {
      // No event for the parent: from here on that machine's verdicts speak
      // for this pane. A second announcement for the pane, from a daemon there
      // that stopped before it wrote the first down, can name a later base
      // turn, and the parent keeps the higher one, so every turn up to it
      // stays its own to tell (FarJudge.tla).
      // An announcement from an epoch that machine handed back, or older than
      // the one this record holds, crossed late and takes nothing back.
      const pane = verdict.paneId;
      const epoch = verdict.epoch ?? 1;
      if (!pane || pane !== child.paneId || epoch <= (child.farReleased ?? 0)) return;
      const held = child.judgedFar?.paneId === pane ? child.judgedFar : undefined;
      if (held && (held.epoch ?? 1) > epoch) return;
      const after = held?.after === undefined ? verdict.completionSeq : verdict.completionSeq === undefined ? held.after : Math.max(held.after, verdict.completionSeq);
      // The coverage an earlier announcement of this epoch gave is never taken back by a copy that crossed without it.
      const covers = verdict.covers ?? (held && (held.epoch ?? 1) === epoch ? held.covers : undefined);
      if (!held || held.after !== after || (held.epoch ?? 1) !== epoch || (held.covers ?? []).join() !== (covers ?? []).join()) {
        updateChild(this.parentId, child.id, (entry) => judgedFarFrom(entry, pane, held?.since ?? report.at, after, epoch, covers));
        // A machine that now covers the pane's dialogs and end leaves this watcher no subscription to keep there, once the turns before the hand-over are told.
        if (covers?.length) void this.reconcileAndSubscribe();
      }
      return;
    }
    if (verdict.event === 'released') {
      // That machine can no longer judge the child, so this watcher judges it
      // again from its next turn (FarJudge.tla, OneJudge).
      const epoch = verdict.epoch ?? 1;
      if (epoch > (child.farReleased ?? 0)) {
        const covered = farEnds(child);
        updateChild(this.parentId, child.id, (entry) => judgedFarEnded(entry, epoch));
        // The statuses this watcher stopped reading are read again, from a snapshot, with a subscription it opens now.
        if (covered) {
          this.states.delete(child.id);
          void this.reconcileAndSubscribe();
        }
      }
      return;
    }
    if (verdict.event === 'mute') {
      // The finding of #552 for a child on another machine, written through the same owner as a local one.
      const mute = verdict.mute;
      if (!mute || child.mute) return;
      updateChild(this.parentId, child.id, (entry) => muteFound(entry, mute));
      this.offer(child, 'mute', muteText(child, mute, false));
      this.publish();
      return;
    }
    if (verdict.event === 'heard') {
      if (child.mute) updateChild(this.parentId, child.id, (entry) => muteEnded(entry));
      return;
    }
    // A stuck, inactive or idle verdict from an epoch that machine handed
    // back, or older than the one this record holds, is not heard: this
    // watcher judges the child again. One that crossed ahead of its own
    // announcement is heard, because this watcher stopped no turn of its own
    // for it, and the turn and call checks below keep the two from doubling
    // (FarJudge.tla, Heard).
    const epoch = verdict.epoch ?? 1;
    if (epoch <= (child.farReleased ?? 0) || epoch < (child.judgedFar?.epoch ?? 1)) return;
    if (verdict.event === 'blocked') {
      // The dialog the child waits on, read from the screen on its own machine (issue #762). A startup question this watcher answers goes back as a relay request, and the parent types nothing; any other dialog reaches the parent as it is, and Bellwether answers none of them.
      if (this.answerStartupDialog(child, verdict.screen ?? '')) return;
      this.offer(child, 'blocked', this.describeBlocked(child, verdict.line));
    } else if (verdict.event === 'stuck') {
      // That machine wrote the call before it sent the verdict, and this record keeps it too, so a copy never tells one call twice.
      if (call && child.stuckCall === call.id) return;
      if (call) updateChild(this.parentId, child.id, (entry) => stuckCallTold(entry, call.id));
      this.states.set(child.id, { ...state, ...(call ? { firedStuckCall: call.id } : { firedStuckSince: quietSince }) });
      this.offer(child, 'stuck', await this.describe(child, 'stuck', quietSince, now, undefined, call));
    } else if (verdict.event === 'inactive') {
      const notices = verdict.notices ?? 1;
      const since = new Date(quietSince).toISOString();
      const kind = call ? 'call' : 'activity';
      updateChild(this.parentId, child.id, (entry) => inactiveNoticed(entry, since, notices, kind));
      this.offer(child, 'inactive', await this.describe(child, 'inactive', quietSince, now, call), undefined, { inactiveSince: since, notice: notices, quietKind: kind });
    } else {
      const seq = verdict.completionSeq;
      const pane = verdict.paneId ?? child.paneId;
      // This watcher told that turn itself before it read that the child's machine judges it.
      if (seq !== undefined && child.turnNotified?.paneId === pane && child.turnNotified.seq >= seq) return;
      if (verdict.turnFailed) updateChild(this.parentId, child.id, (entry) => turnFailed(entry, verdict.turnFailed));
      else if (child.turnFailed) updateChild(this.parentId, child.id, (entry) => turnFailed(entry, undefined));
      if (seq !== undefined && pane === child.paneId) {
        updateChild(this.parentId, child.id, (entry) => turnTold(entry, pane, { crossing: false, seq, baseline: undefined }));
        this.states.set(child.id, { ...state, reportedFor: seq });
      }
      const age = this.age(Date.parse(child.startedAt));
      const text = verdict.turnFailed ? this.describeFailure(child, verdict.turnFailed) : verdict.lastMessage ? `${childLabel(child)} went idle after ${age}${silence(child)}:\n${verdict.lastMessage.trim()}` : await this.describe(child, 'idle', quietSince, now);
      this.offer(child, 'idle', text);
    }
    this.publish();
  }

  /**
   * Whether the child's own machine judges this event and sends it as a
   * verdict (issue #693): that machine said so for the pane the child runs in
   * now. A turn up to the one it counts after stays this watcher's to tell,
   * so a turn that ended as that machine began is never told by neither
   * side (FarJudge.tla, StopAtJudging). The record is read again, because a
   * verdict read from the spool while this pass waited may have changed it.
   */
  private judgedFar(child: ChildRecord, event: ChildEventKind, seq: number | undefined): boolean {
    if (hostOf(child) === LOCAL_HOST) return false;
    const judged = (readParent(this.parentId)?.children.find((entry) => entry.id === child.id) ?? child).judgedFar;
    if (!judged || judged.paneId !== child.paneId) return false;
    return !(event === 'idle' && judged.after !== undefined && seq !== undefined && seq <= judged.after);
  }

  /**
   * A give this session made, read from the spool line it wrote for the
   * recipient: the recipient hears once that it has a new child, and takes no
   * action for it (issue #600).
   */
  private acceptGift(report: SpoolReport, gift: NonNullable<SpoolReport['gift']>): void {
    const child = readParent(this.parentId)?.children.find((entry) => entry.id === gift.childId);
    if (!child) return;
    const label = childLabel(child);
    this.offer(child, 'given', `${label} is now your child, given by ${gift.fromName} (${gift.from}) at ${gift.at}${gift.reason ? `, because ${gift.reason}` : ''}.\n${report.text.split('\n').slice(1).join('\n')}`);
    this.publish();
  }

  /**
   * A resume a plugin asked for, read from the spool line the daemon wrote: the
   * parent hears once that its child came back without its asking, and who
   * asked (issue #596). A parent that ran nowhere then reads it when it comes back.
   */
  private acceptResumed(report: SpoolReport, resumed: NonNullable<SpoolReport['resumed']>): void {
    const child = readParent(this.parentId)?.children.find((entry) => entry.id === resumed.childId);
    if (!child) return;
    this.offer(child, 'resumed', report.text);
    this.publish();
  }

  /**
   * The end of a workflow this session started (docs/design/workflows.md): the
   * daemon wrote it to the spool once, under a receipt named for the workflow,
   * and the entry keeps its text so a later state never supersedes it.
   */
  private acceptWorkflow(report: SpoolReport, workflow: NonNullable<SpoolReport['workflow']>): void {
    this.outbox.offer({ childId: `workflow:${workflow.workflow}`, name: `workflow ${workflow.name}`, kind: 'workflow', paneId: '', event: 'workflow', text: report.text, at: report.at });
    this.outbox.prune();
    this.outbox.save(this.parentId);
    this.publish();
  }

  /**
   * A scheduled job's notice to the session that owns it (issue #629): the job
   * held because it cannot tell whether its agent runs, or it paused after three
   * spawns that ended without a word. No child record changes, since the job is
   * no child, and the entry keeps its text so a later state never supersedes it.
   */
  private acceptSchedule(report: SpoolReport, schedule: NonNullable<SpoolReport['schedule']>): void {
    this.outbox.offer({ childId: `job:${schedule.job}`, name: `job ${schedule.name}`, kind: 'schedule', paneId: '', event: 'schedule', text: report.text, at: report.at });
    this.outbox.prune();
    this.outbox.save(this.parentId);
    this.publish();
  }

  /**
   * The daemon's finding that a live child cannot report, read from the spool
   * line it wrote (issue #552): the parent hears once which child went mute
   * and what it lost. A child that exited since has nothing left to say.
   */
  private acceptMute(report: SpoolReport, mute: NonNullable<SpoolReport['mute']>): void {
    const child = readParent(this.parentId)?.children.find((entry) => entry.id === mute.childId);
    if (!child || child.exitedAt) return;
    this.offer(child, 'mute', report.text);
    this.publish();
  }

  /**
   * A report the giver's spool still held when the child was given away
   * (issue #600). It is written into the recipient's spool with a receipt, so
   * a line read twice applies once, and the recipient sees it as its child's.
   */
  private forwardGiven(report: SpoolReport, to: { parent: ParentRecord; child: ChildRecord }): void {
    if (!report.childId) return;
    const written = store().appendReport({
      parentId: to.parent.id,
      ...(to.parent.paneId ? { parentPaneId: to.parent.paneId } : {}),
      childId: to.child.id,
      childName: to.child.name,
      ...(report.paneId ? { paneId: report.paneId } : {}),
      status: report.status,
      text: report.text,
      at: report.at,
      receipt: giftReceipt(report),
      ...(report.via ? { via: report.via } : {}),
      ...(report.toolOffered !== undefined ? { toolOffered: report.toolOffered } : {}),
    });
    if (!written.duplicate) this.log(`gave ${report.childId} to ${to.parent.id} before its report was read, so the report followed it`);
  }

  /**
   * A message from a peer this session holds an address for (issue #262). The
   * daemon that wrote it checked the pair's token. It is no child's event, so
   * no child record changes: it wakes the session once, with how to answer.
   */
  private acceptPeer(report: SpoolReport, peer: NonNullable<SpoolReport['peer']>): void {
    const text =
      peer.about === 'link-request'
        ? `Link request ${peer.id} from ${peer.name} (address ${peer.from}), sent at ${report.at}:\n${report.text}`
        : peer.about === 'link-answer'
          ? `Answer ${peer.id} from ${peer.name} (address ${peer.from}) to your link request, sent at ${report.at}:\n${report.text}`
          : `Message ${peer.id} from your peer ${peer.name} (address ${peer.from}), sent at ${report.at}:\n${report.text}\nReply with peer_send to ${peer.from}.`;
    this.outbox.offer({ childId: peer.from, name: peer.name, kind: peer.kind, paneId: '', event: 'peer-message', text, at: report.at });
    this.outbox.prune();
    this.outbox.save(this.parentId);
    this.publish();
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    this.tailSpool();
    const record = readParent(this.parentId);
    this.noticeOutages(record);
    this.syncServerRuns(record);
    // A child whose own machine judges it, answers its dialogs and tells its end needs no subscription on that machine's herdr (issue #762).
    const byHost = groupByHost((record?.children ?? []).filter(watched).filter((child) => !farEnds(child) && !serverRuns(child)));
    // A new child, or one that left, changes the set of panes to watch. The
    // tick reads only the local registry, so the steady state stays at zero
    // herdr calls.
    const due = (host: string): boolean => (this.retryAt.get(host)?.at ?? 0) <= Date.now();
    const changed = [...byHost].some(([host, children]) => due(host) && this.links.get(host)?.key !== paneKey(children)) || [...this.links.keys()].some((host) => !byHost.has(host));
    for (const child of record?.children ?? []) if (child.adoptInDoubt && !child.exitedAt) void this.settleAdoption(child);
    for (const child of record?.children ?? []) if (child.claimUnconfirmed && !child.adoptInDoubt && !child.exitedAt) void (heldByAdoption(child) ? this.confirmClaim(child) : this.confirmStarted(child));
    for (const child of record?.children ?? []) if (child.cleanupPending) void this.retryCleanup(child, false);
    if (changed) {
      await this.reconcileAndSubscribe();
      return;
    }
    await this.evaluate();
  }

  /**
   * The relay to a machine came up, after a first connection or a reconnect:
   * confirm each child this parent holds there, and try once more each
   * cleanup that failed there, expired or not. While the relay was down, the
   * watcher could not see the pane, and another parent may have taken it
   * over. The pane's session may since have come back, so the record matches
   * the pane again, and only that machine can say whether it still holds the
   * pane for this child: by the claim an adoption left (issue #257), or by
   * the started child's own adapter connection (issue #298).
   */
  relayUp(host: string): void {
    this.confirmClaims(host);
    for (const child of readParent(this.parentId)?.children ?? []) {
      if (child.cleanupPending?.host !== host) continue;
      this.cleanupRetry.delete(child.id);
      void this.retryCleanup(child, true);
    }
  }

  /**
   * Run `relay-cleanup` again for a child whose exit left its claim or its
   * files on another machine (issue #258). The tick calls it, waiting longer
   * after each failure, up to a minute, until the deadline; a relay that comes
   * up calls it with `force`. It holds the child's lock and reads the record
   * again, so it never removes what a resume, a restart or a return there
   * registered under the same id since.
   */
  private async retryCleanup(child: ChildRecord, force: boolean): Promise<void> {
    const pending = child.cleanupPending;
    if (!pending || !this.cleanupRemote || this.cleaning.has(child.id)) return;
    if (!force) {
      if (pending.expiredAt) return;
      if (this.now() >= Date.parse(pending.until)) {
        cleanupExpired(this.parentId, child.id, this.now());
        this.log(`stopped trying to remove what ${child.name} (child ${child.id}) left on machine ${pending.host}: the deadline ${pending.until} passed; the next relay connection there tries once more`);
        return;
      }
      const retry = this.cleanupRetry.get(child.id);
      if (retry && retry.at > Date.now()) return;
    }
    this.cleaning.add(child.id);
    const cleanupRemote = this.cleanupRemote;
    try {
      await withChildLock(child.id, `${child.name} (child ${child.id})`, 'retry relay-cleanup', async () => {
        const current = readParent(this.parentId)?.children.find((entry) => entry.id === child.id);
        if (!current?.cleanupPending) return;
        if (cleanupSuperseded(current)) {
          cleanupDone(this.parentId, child.id);
          return;
        }
        // A view of the record on the machine the cleanup failed on, never stored.
        await cleanupRemote(viewOf(current, { host: current.cleanupPending.host }));
        cleanupDone(this.parentId, child.id);
        this.cleanupRetry.delete(child.id);
        this.log(`removed what child ${child.id} left on machine ${current.cleanupPending.host}`);
      });
    } catch (error) {
      if (error instanceof ChildBusyError) return;
      const retry = this.cleanupRetry.get(child.id);
      const delay = Math.min((retry?.delay ?? 500) * 2, 60_000);
      this.cleanupRetry.set(child.id, { at: Date.now() + delay, delay });
      const reason = (error as Error).message.trim().replace(/\.$/, '');
      cleanupLeft(this.parentId, child.id, pending.host, reason, this.now());
    } finally {
      this.cleaning.delete(child.id);
    }
  }

  confirmClaims(host: string): void {
    for (const child of readParent(this.parentId)?.children ?? []) {
      if (!this.sameMachine(hostOf(child), host) || child.exitedAt || child.adoptInDoubt || !child.paneId) continue;
      if (heldByAdoption(child)) {
        this.doubtRetry.delete(child.id);
        void this.confirmClaim(child);
        continue;
      }
      // A start, a crossing or a restart in flight settles the pane itself, and its adapter may not have said hello yet.
      if ((child.startingUntil && Date.parse(child.startingUntil) > Date.now()) || isMoving(child) || child.restartInDoubt) continue;
      this.doubtRetry.delete(child.id);
      void this.confirmStarted(child);
    }
  }

  /**
   * Ask a started child's machine whether the child still holds its pane
   * there (issue #298). A child whose adapter is connected from the pane
   * stays as it is. Another holder of the pane, or a session that left it,
   * ends the child with the reason. A machine with no record of the child
   * leaves `farRecordLost`. A machine that cannot tell, or no answer at all,
   * leaves the child marked unconfirmed for doctor, and the tick asks again,
   * up to once a minute. A machine whose Bellwether predates the request
   * leaves the child as it is.
   */
  private async confirmStarted(child: ChildRecord): Promise<void> {
    if (!this.confirmRemote || this.settling.has(child.id)) return;
    const retry = this.doubtRetry.get(child.id);
    if (retry && retry.at > Date.now()) return;
    this.settling.add(child.id);
    const host = hostOf(child);
    try {
      const hold = await this.confirmRemote(child);
      // A child that came back elsewhere, or ended, while the question was out has an answer about a run that is over.
      const current = readParent(this.parentId)?.children.find((entry) => entry.id === child.id);
      if (!current || current.exitedAt || current.paneId !== child.paneId || hostOf(current) !== host) return;
      if (hold.state === 'absent') throw new Error(hold.reason);
      this.doubtRetry.delete(child.id);
      if (hold.state === 'running') {
        updateChild(this.parentId, child.id, (entry) => {
          claimSettled(entry);
          farRecordHeld(entry);
        });
        this.log(`machine ${host} confirmed that ${child.name} (child ${child.id}) still runs in pane ${child.paneId}`);
      } else if (hold.state === 'unheld') {
        updateChild(this.parentId, child.id, (entry) => {
          claimSettled(entry);
          farRecordLost(entry, { host, reason: hold.reason });
        });
        this.log(`machine ${host} holds no record of ${child.name} (child ${child.id}): ${hold.reason}`);
      } else {
        this.log(`machine ${host} no longer holds pane ${child.paneId} for ${child.name} (child ${child.id}): ${hold.reason}`);
        this.endLostHold(current, 'claim-lost', hold.reason);
      }
    } catch (error) {
      const reason = (error as Error).message.trim().replace(/\.$/, '');
      if (error instanceof FarPredates) {
        this.doubtRetry.delete(child.id);
        this.log(`could not confirm that ${child.name} (child ${child.id}) still runs in pane ${child.paneId}, and leaves it as it is: ${reason}`);
        return;
      }
      const delay = Math.min((retry?.delay ?? 500) * 2, 60_000);
      this.doubtRetry.set(child.id, { at: Date.now() + delay, delay });
      updateChild(this.parentId, child.id, (entry) => {
        // Nobody asks again about a child that ended meanwhile, so a doubt on it would refuse every later resume.
        if (!entry.exitedAt && entry.paneId === child.paneId) claimUnconfirmed(entry, { host, reason });
      });
      this.log(`could not confirm that ${child.name} (child ${child.id}) still runs in pane ${child.paneId} on machine ${host}: ${reason}`);
    } finally {
      this.settling.delete(child.id);
    }
  }

  /**
   * Send one child's claim to its machine again. A kept or restored claim
   * clears the mark. A refusal, or the pane held for this session under
   * another id, ends the child with the reason. Any other failure leaves the
   * child as it is, marked unconfirmed for doctor, and the tick asks again,
   * up to once a minute. The answer is about the run the question named, so a
   * record that resumed, restarted or exited meanwhile drops it, and the next
   * tick asks about the run the record describes then (issue #307).
   */
  private async confirmClaim(child: ChildRecord): Promise<void> {
    if (!this.reclaimRemote || this.settling.has(child.id)) return;
    const retry = this.doubtRetry.get(child.id);
    if (retry && retry.at > Date.now()) return;
    this.settling.add(child.id);
    const asked = runOf(child);
    /** The record as it stands, when it still describes the run the question was about. */
    const current = (): ChildRecord | undefined => {
      const found = readParent(this.parentId)?.children.find((entry) => entry.id === child.id);
      return found && !found.exitedAt && sameRun(found, asked) ? found : undefined;
    };
    try {
      await this.reclaimRemote(child);
      if (!current()) {
        this.log(`machine ${hostOf(child)} answered about ${child.name} (child ${child.id}) in pane ${asked.paneId ?? 'no pane'}, and its record has moved since: the answer is dropped, and the next tick asks again`);
        return;
      }
      this.doubtRetry.delete(child.id);
      updateChild(this.parentId, child.id, (entry) => {
        claimSettled(entry);
        farRecordHeld(entry);
      });
      this.log(`machine ${hostOf(child)} confirmed the claim on pane ${child.paneId} for ${child.name}, as child ${child.id}`);
    } catch (error) {
      if (!current()) {
        this.log(`machine ${hostOf(child)} answered about ${child.name} (child ${child.id}) in pane ${asked.paneId ?? 'no pane'}, and its record has moved since: the answer is dropped, and the next tick asks again`);
        return;
      }
      if (error instanceof ClaimRefused || error instanceof ClaimHeldElsewhere) {
        this.doubtRetry.delete(child.id);
        this.endRefusedClaim(child, error, 'claim-lost');
        return;
      }
      const delay = Math.min((retry?.delay ?? 500) * 2, 60_000);
      this.doubtRetry.set(child.id, { at: Date.now() + delay, delay });
      const reason = (error as Error).message.trim().replace(/\.$/, '');
      updateChild(this.parentId, child.id, (entry) => {
        claimUnconfirmed(entry, { host: hostOf(child), reason });
      });
      this.log(`could not confirm the claim on pane ${child.paneId} for ${child.name} on machine ${hostOf(child)}: ${reason}`);
    } finally {
      this.settling.delete(child.id);
    }
  }

  /** End a child whose machine refused its claim, or holds the pane for this session under another id. */
  private endRefusedClaim(child: ChildRecord, error: ClaimRefused | ClaimHeldElsewhere, how: 'adopt-refused' | 'claim-lost'): void {
    const reason = error instanceof ClaimHeldElsewhere ? `it holds pane ${child.paneId} for this session as child ${error.childId}; adopt the pane again to watch it under that id` : error.message.trim().replace(/\.$/, '');
    this.endLostHold(child, how, reason, error instanceof ClaimHeldElsewhere ? error.childId : undefined);
  }

  /** End a child whose machine no longer holds its pane for this parent, with the reason that machine gave. */
  private endLostHold(child: ChildRecord, how: 'adopt-refused' | 'claim-lost', reason: string, replacedBy?: string): void {
    updateChild(this.parentId, child.id, (entry) => {
      adoptionSettled(entry);
      claimSettled(entry);
      if (replacedBy) replaced(entry, replacedBy);
    });
    this.markExited(settledCopy(child), undefined, undefined, how, { reason });
    this.dropLink(hostOf(child));
    void this.reconcileAndSubscribe();
  }

  /**
   * Ask the far machine again about an adoption whose first answer the relay
   * lost (issue #211, item 6). The ask is the same claim, so it settles the
   * doubt either way: that machine holds the pane for this child, refuses it,
   * or holds it for this parent under another id. A failed ask waits longer
   * before the next one, up to a minute.
   */
  private async settleAdoption(child: ChildRecord): Promise<void> {
    if (!this.reclaimRemote || this.settling.has(child.id)) return;
    const retry = this.doubtRetry.get(child.id);
    if (retry && retry.at > Date.now()) return;
    this.settling.add(child.id);
    try {
      await this.reclaimRemote(child);
      this.doubtRetry.delete(child.id);
      updateChild(this.parentId, child.id, adoptionSettled);
      this.log(`machine ${hostOf(child)} confirmed the adoption of ${child.name} in pane ${child.paneId}, as child ${child.id}`);
      this.childrenChanged?.();
      this.dropLink(hostOf(child));
      void this.reconcileAndSubscribe();
    } catch (error) {
      if (error instanceof ClaimRefused || error instanceof ClaimHeldElsewhere) {
        this.doubtRetry.delete(child.id);
        this.endRefusedClaim(child, error, 'adopt-refused');
        return;
      }
      const delay = Math.min((retry?.delay ?? 500) * 2, 60_000);
      this.doubtRetry.set(child.id, { at: Date.now() + delay, delay });
      this.log(`could not ask machine ${hostOf(child)} again about ${child.name}'s adoption: ${(error as Error).message}`);
    } finally {
      this.settling.delete(child.id);
    }
  }

  /**
   * How long after this notice the parent hears about the same quiet again,
   * for an inactive event. Each notice of a quiet spell doubles the wait, so
   * the line says when the next comes rather than leaving a parent to guess
   * whether it comes at all.
   */
  private nextNotice(child: ChildRecord): string {
    const state = this.states.get(child.id);
    const notices = state?.inactiveNotices ?? 0;
    const threshold = limitsFor(child, this.limits).inactiveMs ?? DEFAULT_INACTIVE_MS;
    const wait = inactiveDueAfter(threshold, notices) - inactiveDueAfter(threshold, Math.max(0, notices - 1));
    return ` Notice ${notices}, and the next ${this.wait(wait)} after it unless the child moves first.`;
  }

  /** A waiting time, in the shape the inactivity line uses. */
  private wait(ms: number): string {
    const now = this.now();
    return this.age(now - ms, now);
  }

  private age(since: number, now = this.now()): string {
    const seconds = Math.max(0, Math.round((now - since) / 1000));
    if (seconds < 90) return `${seconds}s`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 90) return `${minutes} min`;
    return `${Math.round(minutes / 60)} h`;
  }
}

export function trim(value: string, limit = 3000): string {
  return cutStart(value.trim(), limit);
}

/** Read a byte range of a file, for the part appended since the last look. */
function readRange(file: string, from: number, to: number): string {
  const length = to - from;
  if (length <= 0) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, from);
    return buffer.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Whether appended transcript bytes show the agent working. A session file also
 * collects entries an extension writes, and this machine's `pi-cpu-sample`
 * appends one every thirty seconds, so file size alone says nothing. Only an
 * entry that is not a `custom` one counts as the conversation moving.
 */
function conversationGrowth(added: string): boolean {
  for (const line of added.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (entry['type'] !== 'custom') return true;
    } catch {
      // A half-written line is not evidence of work either way.
    }
  }
  return false;
}

/**
 * herdr names an event in a subscription request with dots and sends the frame
 * with underscores, so both spellings are accepted here. A tab close arrives
 * as `tab_closed` and names the tab rather than the pane.
 */
const CLOSE_EVENTS = new Set(['pane.exited', 'pane_exited', 'pane.closed', 'pane_closed', 'tab.closed', 'tab_closed']);

const STATUS_EVENTS = new Set(['pane.agent_status_changed', 'pane_agent_status_changed']);

/** herdr names an event by its subscription type in some places and with underscores on the wire. */
const AGENT_EVENTS = new Set(['pane.agent_detected', 'pane_agent_detected']);

/** How often to ask herdr for a child's session when no transcript is known. */
const TRANSCRIPT_LOOK_INTERVAL_MS = 60_000;

/** A child the watcher follows: a live one, or an adopted one whose pane it watches for the harness's return. */
function watched(child: ChildRecord): boolean {
  return !child.exitedAt || Boolean(child.awaitsResume);
}

/**
 * Every pane id one herdr currently knows about. A failure throws, because an
 * empty answer would read as every child having exited.
 */
export async function herdrPanes(client: HerdrClient, signal?: AbortSignal): Promise<Set<string>> {
  const result = await client.request('pane.list', {}, signal ? { signal } : {});
  const list = isRecord(result) && Array.isArray(result['panes']) ? (result['panes'] as Record<string, unknown>[]) : [];
  return new Set(list.map((pane) => pane['pane_id']).filter((id): id is string => typeof id === 'string'));
}

/**
 * Whether a live child is left as it is whatever `pane.list` says, for a reason
 * that is not an exit: it is changing machines, a restart is closing its pane,
 * an adoption's far answer is lost, or its record is younger than the pane it
 * names. The reconcile pass and `recordMissingExits` judge every record by this
 * one table.
 */
function leavingAlone(child: ChildRecord, now: number): boolean {
  if (isMoving(child) || closingNow(child) || child.restartInDoubt) return true;
  if (child.adoptInDoubt) return true;
  return !child.paneId || now - Date.parse(child.startedAt) < PANE_GRACE_MS;
}

/** The run of a child a question about its pane was asked about (issue #307). */
export function runOf(child: ChildRecord): { paneId: string | undefined; session: string | undefined; resumedAt: string | undefined } {
  return { paneId: child.paneId, session: child.session?.value, resumedAt: child.resumedAt };
}

/** Whether the record still describes that run: the same pane, the same session, and no resume since. */
export function sameRun(child: ChildRecord, asked: ReturnType<typeof runOf>): boolean {
  return child.paneId === asked.paneId && child.session?.value === asked.session && child.resumedAt === asked.resumedAt;
}

/** Live children grouped by the herdr host they run on. */
function groupByHost(children: ChildRecord[]): Map<string, ChildRecord[]> {
  const groups = new Map<string, ChildRecord[]>();
  for (const child of children) {
    const host = hostOf(child);
    const group = groups.get(host) ?? [];
    group.push(child);
    groups.set(host, group);
  }
  return groups;
}

/**
 * Whether the child's own machine judges its turns, reads its dialogs and
 * tells its end, so this watcher holds no subscription on that machine's herdr
 * for it (issue #762). The machine said so for the pane the child runs in, and
 * every turn up to the one it counts after is told here already, so no turn
 * ends unheard between the two. A child in the middle of a change, or one a
 * parent no longer watches, stays with this watcher's own reads.
 */
export function farEnds(child: ChildRecord): boolean {
  const judged = child.judgedFar;
  if (hostOf(child) === LOCAL_HOST || !judged || judged.paneId !== child.paneId) return false;
  if (!judged.covers?.includes('exited') || !judged.covers.includes('blocked')) return false;
  if (child.exitedAt || child.adoptInDoubt || child.restartInDoubt || isMoving(child) || closingNow(child)) return false;
  const told = child.turnNotified?.paneId === child.paneId ? child.turnNotified.seq : 0;
  return told >= (judged.after ?? 0);
}

/** The set of panes the subscription must cover, as one comparable string. */
function paneKey(children: ChildRecord[]): string {
  return children
    .filter((child) => !child.exitedAt && !child.adoptInDoubt && child.paneId)
    .map((child) => `${child.paneId}:${child.harness === 'other' ? 'raw' : 'agent'}`)
    .sort()
    .join(',');
}

/**
 * For an idle event, the clause that says the child has not called
 * parent_report since its latest start, resume or adoption, or nothing when it
 * has. A harness that refuses the child's own report, or a model that never
 * calls it, ends the turn the same way a quiet finish does, so the parent needs
 * the fact to look closer. It names the fact, not a reason: the record cannot
 * tell a refused call from one never made. It rides on the turn's one idle
 * event, so it adds no wake.
 */
export function silence(child: ChildRecord): string {
  const started = child.resumedAt ?? child.startedAt;
  const reportedAt = child.lastReport ? Date.parse(child.lastReport.at) : NaN;
  if (Number.isFinite(reportedAt) && reportedAt >= Date.parse(started)) return '';
  const since = child.resumedAt ? 'it resumed' : acquiredBy(child) === 'adopt' ? 'Bellwether adopted it' : 'it started';
  return `, and it has not called parent_report since ${since} at ${started}`;
}

/** The sentence an exit event adds for each session message the child never read. */
function unreadNote(unread: readonly ChildMessage[]): string {
  if (!unread.length) return '';
  const list = unread.map((message) => `${message.id} (sent at ${message.at}: "${message.preview}")`).join(', ');
  return ` It never read ${unread.length === 1 ? 'message' : 'messages'} ${list}, which ${unread.length === 1 ? 'is' : 'are'} undelivered: send ${unread.length === 1 ? 'it' : 'them'} again once the child runs, if ${unread.length === 1 ? 'it' : 'they'} still matter.`;
}
