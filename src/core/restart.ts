// agent_restart: restart an agent in place of its session. The daemon closes
// the old pane, then starts the same harness on the same session in a new tab,
// so one process holds the session at a time and no pane is left over. A child
// keeps its child id, so history, receipts and retire state continue. A parent
// session's pane is closed only when herdr shows it still holding that session.
// A live agent no registry holds restarts too, in the pane it already has.
// herdr names the pane's session and its harness, and those two
// facts are all the act needs: it quits the harness at that pane's prompt and
// starts the same harness on the same session there, without closing or
// opening a pane. The act adopts nothing and writes no child record, so the
// session reports to nobody after it as it did before. A pane herdr gives no
// session for, a harness whose entry names no quit keys or no resume flag, a
// session with no file on this machine, and a file that names another session
// are refused before any key goes out.
//
// A session that restarts itself gets the reply first. The act is deferred
// until the caller's turn ends, because a tool that killed its own caller
// mid-call would leave no reply and nothing to see. The deferral is a field on
// the record, not a timer in memory: a daemon that stops mid-wait arms it
// again on its next start.
//
// The new tab opens before the old pane closes (issue #185). herdr closes a
// workspace with its last pane, so a session alone in its workspace that closed
// first had nowhere left to open. The harness still starts only once the old
// pane is closed, so one process holds the session at a time. A workspace that
// disappears all the same gives way to a new one under the old label. A
// restart that closed the old pane and then failed leaves `restartFailed` on
// the record: the parent's watcher sends an `exited` event about a child, and
// `bellwether doctor` names the session and its last pane.
//
// A session that is never idle never ends a turn, so a self-restart's wait is
// bounded (issue #188). While it waits, the daemon holds the Bellwether events
// bound for that session, which stay unread for the new session to take on its
// hello, because those events are what keeps an orchestrator busy. A wait that
// runs out gives up and records what held it, and a second call or
// `bellwether doctor` says what a pending restart waits for.
//
// A child on another machine restarts on that machine (issue #190). The
// parent's daemon sends relay-restart over the relay connection, and the
// daemon there runs the same act against its own herdr, keeping the record in
// memory and answering with the fields the parent's registry takes. A far
// daemon that predates the request answers unknown_type, and the parent
// refuses by name and puts its record back as it was.
//
// A session that comes back reads a nudge, "You were restarted. Please
// continue." by default, so it carries on rather than waiting at its prompt.
// A child takes it through the path agent_send uses, once its new session has
// connected, and a session that has not connected by then keeps it for its
// hello. A parent session takes it in the notice its hello reads. The caller
// turns it off or names other words, a self-restart keeps that choice on its
// request, and the reply says whether the session took it.
//
// The mid-turn rule: never restart a pane that is mid-turn unless the target
// is the caller. For another target the actor waits for herdr to report idle
// or done, with a bounded timeout, and refuses when the wait runs out.
import { holderOf, NotASession, requireSession, sessionOf as holderSessionOf, type SessionHolder } from './holder.ts';
import { reachedModel } from './delivery.ts';
import { AuthorityConflict, acquired, heldByAdoption, refusal, requireAuthority } from './authority.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMoving } from './move-plan.ts';
import { ChildBusyError, withChildLock } from './child-lock.ts';
import { HerdrApiError, HerdrClient, resolveSocketPath, type HerdrEvent, type HerdrPane, type Subscription } from './herdr-client.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { freedEntry, freedNotice, peerLaunchNotice } from './free.ts';
import { localMachineId, sameMachine } from './machine-identity.ts';
import { launchList } from './channel-config.ts';
import { ChannelRefused, channelArgsFor, launchChannels, type ChannelOutcome } from './channels.ts';
import { addedDirs, ArgRefused, argWords, decideArgs, planTokens, type ArgDecision, type ArgWho } from './launch-args.ts';
import { ownLine } from './own-line.ts';
import { NO_INBOX_REFUSAL, ackCard, argCardAgent, postCard, postedCard, waitOnCard, wideningText, wideningTitle, type ArgCardAnswer } from './ask-card.ts';
import { LaunchEnvRefused } from './channel-env.ts';
import { bellwetherHome } from './paths.ts';
import { withSessionCause } from './herdr-integration.ts';
import { claimantOf, decideClaim } from './pane-claims.ts';
import { joinDuplicate } from './duplicates.ts';
import { sameSession } from './pane-fate.ts';
import { readRelayRecord, removeRelayRecord } from './relay-records.ts';
import { childOfCaller } from './report.ts';
import { describeDecisions, takeUntoldDecisions, emptyParent, listParents, mutateParent, readParent, recordDecisions, updateChild } from './registry.ts';
import { holdsSession, resumeArgs, sessionOf, type HarnessSession } from './resume.ts';
import { clearRetirement } from './retire.ts';
import { restartUnconnected, APPROVAL_BOUND_MS, RESTART_DEFER_MS, restartAnswered, restartApproved, restartArmed, restartAwaitingCard, restartDisarmed, restartFailedEnds, restartFromAfarRequested, restartPhase, restartRanSince, restartRequested, restartStalled, restartTaken, waitStatusSeen } from './requests.ts';
import { answerLost, closingPane, firstRun, doubtSettled, holdEvents, paneClosed, paneOpened, releaseEvents, reportPending, runFailedToRestart, runStarts, type Place } from './incarnation.ts';
import { firstPlacement, tabLanded } from './placement.ts';
import { busyAt, firstTurn, statusChanged, toolsChosen, transcriptFound } from './turn.ts';
import { STARTUP_HOLD_MS, STARTUP_TIMEOUT_MS, childArgs, childEnv, childStartFiles, farChildFiles, herdrLink, readsRefusal, hostName, nextLaunch, recordLaunch, routeSource, startHarness, startWithRetry, tabStart, type LaunchRecord, type NextLaunch } from './spawn.ts';
import { foregroundArgvOf } from './start-check.ts';
import { quitHarness, type QuitResult } from './pane-reuse.ts';
import { CONSULT_DELIVER_ENV, consultEnvironment, knowledgeKey } from './knowledge.ts';
import { learnLaunch } from './knowledge-lineage.ts';
import { peerBookHolding, sessionAddresses } from './peers.ts';
import { BARE, ROUTE_ENV, ROUTE_KEY_FILE_ENV, ROUTE_TIER_ENV, launchLine, routeEnvironment, routeLabel, routeLaunch, routeOfAnyArgv, routeServingModel, routeSettings, routesFor, shellQuote, type InPlaceStart, type RouteChange } from './routes.ts';
import { watchStartup, type ApprovedDirs, type StartupWatch } from './startup-dialogs.ts';
import { claudeTranscriptPath, sessionFrom } from './transcript.ts';
import { readAppended } from './transcript-cursor.ts';
import { PLUGIN_FAILURE_WINDOW_MS, pluginCacheWindow, skippedServers, type PluginFailure } from './plugin-cache.ts';
import { harnessFor, harnessNamed, requireHarness, resolveTranscript, panelessRefusal } from './harnesses/index.ts';
import { agentNameFor } from './agent-name.ts';
import type { ChildFiles } from './harnesses/types.ts';
import { REGISTRY_SCHEMA, type ArgChange, type ArgPlan, type CallerIdentity, type ChannelChange, type ChannelMissing, type ChannelPlan, type ChildRecord, type ChildRoute, type ChildSession, type DialogDecision, type Harness, type ParentRecord, type RestartArgChange, type RestartCard, type RestartFailure, type RestartInDoubt, type RestartStall, type RestartWait } from './types.ts';
import { openReturnTab, parseWorkspaces, returnPlacement, undoChildTab, type ChildTab, type TabRequest, type WorkspacePlacement } from './workspace.ts';
import { RelayAnswerLost } from './relay-answer.ts';
import { RESTART_TOOL } from './tool-names.ts';
import { BRIEF_SESSION_WAIT_MS, adapterLabel, messageChild, type Inbox, type InboxAnswer } from './send.ts';
export { RESTART_TOOL };

/** What a restarted session reads once it comes back, unless the caller turns it off or names other words. */
export const RESTART_NUDGE = 'You were restarted. Please continue.';

/** Who a nudge comes from, as the session reads it. */
const NUDGE_FROM = 'Bellwether';

/**
 * How long after a call arrives its reply must go. The daemon client gives a
 * tool call 60 s, and the rest is for the reply's way back, so a nudge still
 * waiting for its session goes on after the reply rather than holding it.
 */
export const REPLY_BY_MS = 55_000;


/** A restart the daemon refuses, with the reason a person can act on. */
export class RestartRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RestartRefused';
  }
}

/**
 * How long agent_restart waits for another target's turn to end before
 * refusing. The daemon client gives a tool call 60 s, so the default leaves
 * room to answer.
 */
export const RESTART_WAIT_MS = 30_000;

/** The longest wait a caller may ask for, which still answers inside the client's 60 s. */
export const RESTART_WAIT_MAX_MS = 45_000;

// How long a deferred self-restart watches for the caller's turn to end before
// it gives up and says what held it (issue #188). The bound is part of the
// request's state, so src/core/requests.ts holds it.
export { RESTART_DEFER_MS };

/**
 * How long the record marks an old pane as closing. herdr answers a close
 * within its 5 s request bound, and the pane list after an error takes as
 * long, so the mark outlasts both and still expires for a daemon that stopped.
 */
export const CLOSING_HOLD_MS = 30_000;

/** The pane and tab a restart is closing for this child, while its mark holds. */
export function closingNow(child: Pick<ChildRecord, 'closing'>, now = Date.now()): ChildRecord['closing'] {
  return child.closing && Date.parse(child.closing.until) > now ? child.closing : undefined;
}

/** Whether herdr still lists a pane or tab, or `undefined` when herdr does not answer. */
async function stillListed(client: HerdrClient, pane: string, tab: string | undefined): Promise<boolean | undefined> {
  try {
    const panes = await client.paneList();
    return panes.some((entry) => (pane && entry.paneId === pane) || (tab !== undefined && entry.tabId === tab));
  } catch {
    return undefined;
  }
}

/** The one log line per restart outcome, beside the daemon's own state. */
export function restartLogPath(): string {
  return path.join(bellwetherHome(), 'restart.log');
}

function logRestart(line: Record<string, unknown>): void {
  fs.mkdirSync(bellwetherHome(), { recursive: true });
  fs.appendFileSync(restartLogPath(), `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);
}

/**
 * What the daemon hands the restart code: how a deferred act is kept running
 * and stopped, how long the waits are, and the hooks a tool context provides.
 */
export interface RestartHooks {
  /**
   * Keep a deferred act running after the tool has answered. The daemon queues
   * it and aborts it on stop; a test collects the promise. One act per key.
   */
  defer?: (key: string, job: () => Promise<void>) => void;
  /** Bound on the wait for another target's turn to end. */
  waitTimeoutMs?: number;
  /** Bound on the deferred watch for the caller's own turn to end. */
  deferTimeoutMs?: number;
  /** How long a restarted Claude Code pane may spend on its startup dialogs. Tests shorten it. */
  startupTimeoutMs?: number;
  /** How long a harness gets to leave its pane when a restart keeps that pane. Tests shorten it. */
  quitTimeoutMs?: number;
  /** How long the shell gets to take the foreground back once the harness left. Tests shorten it. */
  shellTimeoutMs?: number;
  /** How long a restart waits for herdr to name the session of the harness it started. Tests shorten it. */
  sessionReportMs?: number;
  /** How long a screen takes to redraw after a key. Tests shorten it. */
  redrawMs?: number;
  /** Aborted when the session's service stops. It ends a wait; an act that began runs to the end. */
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** The pi extension a restarted pi child loads. Defaults to the packaged one; tests pass their own. */
  piExtension?: () => string;
  /** Forget the watcher's stale measurements for a child whose pane changed. */
  reset?: (childId: string) => void;
  /**
   * Hold, or release, the Bellwether events bound for the session these hooks
   * serve while its own restart waits for a quiet turn end (issue #188).
   */
  hold?: (held: boolean) => void;
  /** How many events the hold keeps back for the session right now. */
  held?: () => number;
  /** Ask the daemon on a child's machine to restart it there, over the relay. Absent when this daemon holds no relay. */
  relay?: RelayRestart;
  /** The daemon's door into a child's own session, which a restarted child's nudge goes through, as agent_send's message does. */
  inbox?: Inbox;
  /** The herdr of the machine a child runs on, for a nudge to a harness that has no session path. */
  herdrFor?: (host: string, session?: string) => Promise<HerdrClient>;
  /**
   * Resolve with the session's answer once its hello pushes the restart notice
   * with this message id, or with undefined when the signal ends the wait. The
   * daemon supplies it; the wait starts before the harness does, so a hello
   * that comes at once is not missed.
   */
  noticeTold?: (noticeId: string, signal: AbortSignal) => Promise<InboxAnswer | undefined>;
  /** How long a nudge waits for a restarted session to connect. Defaults to the wait a start's brief has. Tests shorten it. */
  sessionWaitMs?: number;
  /**
   * Resolve true once an adapter of this parent session says hello, or false
   * once the signal ends the wait. The daemon supplies it, and a restart
   * starts the wait before the harness does, so a hello that comes at once
   * still counts (issue #860).
   */
  sessionHello?: (parentId: string, signal: AbortSignal) => Promise<boolean>;
  /** The same for a child's adapter, so a child's restart is done only once its new session says hello. */
  childHello?: (childId: string, signal: AbortSignal) => Promise<boolean>;
  /**
   * The deferred acts this daemon is running, by their defer key, shared by
   * every session's service. A session that connects while its own restart still
   * runs must not read that act as one a stopped daemon left behind.
   */
  liveActs?: Set<string>;
  /** Where Claude Code keeps its per-server MCP logs. Tests point it at a scratch directory. */
  mcpLogRoot?: string;
  /** Post a your-attention card for a widening self-restart (issue #884). Absent, the inbox command posts it. */
  postCard?: (ask: { agent: string; title: string; text: string }, options: { until?: string }) => Promise<{ card: string } | { unavailable: string }>;
  /** Wait for the operator's answer on a card. Absent, the inbox command watches for it. */
  waitOnCard?: (agent: string, card: string, options: { until?: string; signal?: AbortSignal }) => Promise<ArgCardAnswer>;
  /** Mark a card's answer read once the grant is on the record. Absent, the inbox command acks it. */
  ackCard?: (card: string) => Promise<string | undefined>;
  /** How long a widening self-restart waits on its card. Tests shorten it. */
  approvalTimeoutMs?: number;
  /** Push a notice into the session of this parent record while it stays connected. The daemon supplies it. */
  notifySelf?: (parentId: string, text: string) => boolean;
}

/** What a restart produced, for the reply and the log line. */
export interface RestartOutcome {
  /** Why a child's restart is not done: its new session has not said hello. */
  unconnected?: string;
  target: 'child' | 'parent';
  /** The child id, parent record id, or pane the target was named by. */
  id: string;
  name: string;
  oldPane: string;
  newPane: string;
  newTab?: string;
  /** The workspace the new pane opened in. */
  workspaceId?: string;
  session: string;
  /** The harness kind the restart started. */
  kind: string;
  /** The resume arguments the harness got, as one string for the reply. */
  command: string;
  /** Set when the restart changed the child's route. */
  route?: string;
  /** Which machine's routes file defined the route the child runs on, when that machine is another. */
  routeNote?: string;
  /**
   * Whether herdr named the session the restart asked for. Absent when herdr
   * named none for the new pane before the wait ran out, so the restart
   * compared nothing (issue #423).
   */
  sessionMatched?: boolean;
  /**
   * Whether herdr named a session for the new pane at all. Absent from an
   * answer an older daemon gives, which always compared the session it named.
   */
  sessionReported?: boolean;
  /** Whether the harness started again in the pane it already had, keeping its tab (issue #420). */
  samePane?: boolean;
  /** Why a restart that did not keep the pane opened a new tab instead. */
  newTabReason?: string;
  /** Set when the act waited for the target's turn to end. */
  waitedMs?: number;
  /**
   * Every channel entry the new launch line names, Bellwether's own last, for
   * a harness that loads channels (issue #561).
   */
  channels?: string[];
  /** What the restart changed about those entries, in the words its reply uses. */
  channelChange?: string;
  /** What the restart changed about the launch arguments, in the words its reply uses (issue #884). */
  argChange?: string;
  /** Every line of the machine's channel config this launch skipped, for the reply (issue #572). */
  channelNote?: string;
  /** What the restart left out of the launch, when the machine that holds the child predates a field (issue #883). */
  modelNote?: string;
  /** The machine the child runs on, when it is another one. */
  host?: string;
  /** What became of the nudge, in the words the reply gives after the nudge's text. Absent when the restart sent none. */
  nudge?: string;
  /** The wait for Claude Code's cached failure of a plugin channel to end, when the restart waited one out (issue #860). */
  pluginWait?: { server: string; failedAt: string; waitedMs: number };
  /** Whether the session's Bellwether adapter said hello after the start. Absent when the restart could not watch for it. */
  channel?: { connected: true; retried?: string } | { connected: false; missing: ChannelMissing };
}

/** What a restart names: a child of a registry, a parent session, or a live agent no registry holds. */
export type RestartTarget =
  | { kind: 'child'; parent: ParentRecord; child: ChildRecord; self: boolean }
  | { kind: 'parent'; parent: ParentRecord; self: boolean }
  | { kind: 'agent'; pane: HerdrPane };

function matchesChild(record: ParentRecord, target: string): ChildRecord | undefined {
  // A record that holds the session answers to the session id as well, so a
  // session a registry names restarts from its child's record, never as a pane
  // no registry holds.
  return record.children.find((child) => child.id === target || child.name === target || (child.paneId !== '' && child.paneId === target) || sameSession(child.session?.value, target));
}

const sameSessionValue = sameSession;

function agentInfo(result: unknown): Record<string, unknown> {
  const agent = typeof result === 'object' && result !== null ? (result as Record<string, unknown>)['agent'] : undefined;
  return typeof agent === 'object' && agent !== null && !Array.isArray(agent) ? (agent as Record<string, unknown>) : {};
}

/** How long a restart waits for herdr to name the session of the harness it started. */
const SESSION_REPORT_MS = 5_000;

/** How often that wait asks herdr again. */
const SESSION_REPORT_POLL_MS = 150;

/** What herdr reports for a pane, and whether it named a session for it. */
interface AgentRead {
  session?: ChildSession;
  status?: ChildRecord['lastStatus'];
  named: boolean;
}

/** The session and the status herdr reports for a pane. */
async function readAgent(client: HerdrClient, paneId: string): Promise<Omit<AgentRead, 'named'>> {
  try {
    const info = agentInfo(await client.request('agent.get', { target: paneId }));
    const value = info['agent_status'];
    return { session: sessionFrom(info['agent_session']), ...(typeof value === 'string' && value ? { status: value as ChildRecord['lastStatus'] } : {}) };
  } catch {
    // The watcher reads the session and the status on its next pass.
    return {};
  }
}

/**
 * What herdr reports for a pane a restart just started a harness in, waiting
 * while herdr names no session. herdr reports the agent detected before the
 * harness's own integration reports its session, and on herdr 0.9.5 with pi
 * the two arrive about 0.8 s apart, so one read at detection says the pane
 * holds no session and a comparison there reads a session that differs from
 * the one the restart asked for (issue #423). A harness whose session herdr
 * does not report is read once, since nothing would arrive.
 */
async function agentAfterStart(client: HerdrClient, kind: string, paneId: string, hooks: RestartHooks): Promise<AgentRead> {
  const expectSession = harnessFor(kind)?.session.from === 'herdr';
  const deadline = Date.now() + (hooks.sessionReportMs ?? SESSION_REPORT_MS);
  for (;;) {
    const read = await readAgent(client, paneId);
    if (read.session) return { ...read, named: true };
    if (!expectSession || hooks.signal?.aborted || Date.now() >= deadline) return { ...read, named: false };
    // TODO(api): herdr learns a session from the harness's own integration,
    // through its `pane.report_agent_session` request, and sends no event for
    // it (0.9.5). A `pane.agent_session_changed` event, or a session on
    // `pane.agent_detected`, would retire this wait.
    await new Promise((resolve) => setTimeout(resolve, SESSION_REPORT_POLL_MS));
  }
}

const RESTART_ARGS: ReadonlySet<string> = new Set(['target', 'child', 'wait_seconds', 'via', 'model', 'key_file', 'provider', 'reads', 'add_channels', 'remove_channels', 'add_args', 'remove_args', 'nudge', 'nudge_text']);

/**
 * What a call names. An argument that fails to name anything never means "this
 * session", which is what omitting both `target` and `child` asks for
 * (issue #816).
 */
export function restartNamed(args: Record<string, unknown>): { target?: string; childOnly?: true } {
  const refuse = (why: string): RestartRefused => new RestartRefused(`${why}, so nothing was restarted. Name one agent with child or target, or omit both to restart this session.`);
  const read = (key: 'target' | 'child'): string | undefined => {
    const value = args[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || !value.trim()) throw refuse(`${key} is ${JSON.stringify(value)}, which names no agent`);
    return value.trim();
  };
  const target = read('target');
  const child = read('child');
  if (target !== undefined && child !== undefined && target !== child) throw refuse(`child names "${child}" and target names "${target}"`);
  if (child !== undefined) return { target: child, childOnly: true };
  if (target !== undefined) return { target };
  const unknown = Object.keys(args).filter((key) => !RESTART_ARGS.has(key));
  if (unknown.length) throw refuse(`agent_restart takes no ${unknown.join(' or ')}`);
  return {};
}

/**
 * Resolve what a call names: no target is the caller itself, then a child of
 * this session, a child of another local session, a parent session, and last a
 * live agent herdr shows that no registry holds. A `childOnly` target is a
 * child of this session or nothing.
 */
export async function resolveRestartTarget(client: HerdrClient, ownParentId: string, caller: CallerIdentity, target?: string, changing = false, childOnly = false): Promise<RestartTarget> {
  const own = readParent(ownParentId);
  if (!target) {
    const self = childOfCaller(caller);
    if (self) return { kind: 'child', parent: self.parent, child: self.child, self: true };
    if (!own) throw new RestartRefused(`No Bellwether registry for ${ownParentId}, so this session cannot be restarted.`);
    // A session that was started as a child restarts as that child, which is
    // what the act does anyway. The change it asks for is checked against the
    // record the act launches from, so a removal finds what that record put
    // on the line, and the reply names the line the act will run.
    const asChild = sessionAsChild(own);
    if (asChild) return { kind: 'child', parent: asChild.parent, child: asChild.child, self: true };
    return { kind: 'parent', parent: own, self: true };
  }

  // herdr numbers panes per machine and reuses a closed one's id, so only a live child here is judged by its pane.
  const isSelf = (child: ChildRecord): boolean => (caller.childId !== undefined && caller.childId === child.id) || (caller.paneId !== undefined && caller.paneId === child.paneId && !child.exitedAt && hostOf(child) === LOCAL_HOST);
  const child = own ? matchesChild(own, target) : undefined;
  // A child of this session is never the session that calls, whatever pane its record names (issue #816).
  if (own && child) return { kind: 'child', parent: own, child, self: false };
  // A child this session freed is a peer now, so a restart names the freeing rather than a pane (issue #322).
  // A caller that asks to change the launch hears that the peer changes its own, and how to ask it (issue #799).
  const freed = freedEntry(own, target);
  if (freed) throw new RestartRefused(changing ? peerLaunchNotice(freed) : freedNotice(freed));
  if (childOnly) throw new RestartRefused(`No child of this session matches "${target}", so nothing was restarted. Call agent_list to see them, or pass target to name another agent.`);
  for (const parent of listParents()) {
    if (own && parent.id === own.id) continue;
    const other = matchesChild(parent, target);
    if (other) return { kind: 'child', parent, child: other, self: isSelf(other) };
  }
  for (const parent of listParents()) {
    // A workflow's record has no session or pane for a target to name; its id still finds it, and the act refuses it by name.
    if (parent.id === target || holderSessionOf(parent)?.session === target || (parent.paneId !== undefined && parent.paneId === target)) return { kind: 'parent', parent, self: parent.id === ownParentId };
  }

  const agents = await client.agentList();
  const byPane = agents.find((pane) => pane.paneId === target);
  if (byPane) return { kind: 'agent', pane: byPane };
  // A session id no record names still reaches the pane herdr shows running it.
  const bySession = agents.find((pane) => sameSession(pane.agentSessionId, target));
  if (bySession) return { kind: 'agent', pane: bySession };
  const byName = agents.filter((pane) => pane.name === target || pane.label === target);
  if (byName.length === 1) return { kind: 'agent', pane: byName[0] as HerdrPane };
  if (byName.length > 1) throw new RestartRefused(`More than one live agent matches "${target}": ${byName.map((pane) => `${pane.name ?? pane.label} in pane ${pane.paneId}`).join(', ')}. Name it by pane id.`);
  const bare = (await client.paneList().catch(() => [] as HerdrPane[])).find((pane) => pane.paneId === target);
  if (bare) throw new RestartRefused(`Pane ${target} holds no agent herdr recognizes, so there is nothing to restart.`);
  // A peer this session holds on another machine runs where this daemon's herdr cannot reach it, and its
  // launch is its own to change: the refusal names the peer, its machine and the two calls that reach it (issue #799).
  const peer = own ? peerBookHolding(sessionAddresses(own, caller.childId), target) : undefined;
  if (peer) {
    const there = peer.entry.host && peer.entry.host !== LOCAL_HOST ? ` on machine ${peer.entry.host}` : '';
    throw new RestartRefused(`"${target}" is your peer ${peer.entry.name}${there} at address ${peer.entry.address}, and a restart of it is its own to make: it runs agent_restart there, with via none to leave its route or via a route to take one, and you ask it with peer_send to ${peer.entry.address}.`);
  }
  throw new RestartRefused(`No child, parent session or live agent matches "${target}". Call agent_list for this session's children, or pass a child name or id, a session id, a parent id, or a live agent's name or pane.`);
}

const STATUS_EVENTS = new Set(['pane.agent_status_changed', 'pane_agent_status_changed']);
const CLOSE_EVENTS = new Set(['pane.exited', 'pane_exited', 'pane.closed', 'pane_closed', 'tab.closed', 'tab_closed']);

/**
 * Wait for a pane's turn to end: herdr reporting idle or done, or the pane
 * going away, and the result says which. The subscription opens before the
 * status is read, because herdr does not replay events. With `freshOnly`, a
 * status already on the record does not count, which is how a caller's own
 * restart waits for the turn that
 * contains its request to finish. Undefined means there was nothing to wait
 * for: the pane was already idle, or already gone.
 */
export async function waitForTurnEnd(client: HerdrClient, label: string, pane: { paneId: string; tabId?: string }, options: { timeoutMs: number; freshOnly?: boolean; readAtDeadline?: boolean; signal?: AbortSignal; onStatus?: (status: string) => void; timeoutText?: (status: string) => string; onTimeout?: 'refuse' | 'give-up' }): Promise<{ waitedMs: number; ended: 'idle' | 'gone'; timedOut?: true } | undefined> {
  if (options.signal?.aborted) throw new RestartRefused(`The restart of ${label} was cancelled before it began.`);
  const started = Date.now();
  const controller = new AbortController();
  const relay = (): void => {
    // A wait that already answered takes no second answer.
    if (settled) return;
    controller.abort();
    fail(new RestartRefused(`The restart of ${label} was cancelled before its turn ended, so nothing was restarted.`));
  };
  options.signal?.addEventListener('abort', relay, { once: true });
  let status = 'unknown';
  let settled = false;
  let gaveUp = false;
  let ending: 'idle' | 'gone' | undefined;
  let settle: (how: 'idle' | 'gone') => void = () => {};
  let fail: (error: Error) => void = () => {};
  const finished = new Promise<'idle' | 'gone'>((resolve, reject) => {
    settle = (how) => {
      if (settled) return;
      settled = true;
      ending = how;
      resolve(how);
    };
    fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
  });
  // A cancel that arrives during the opening read can reject this promise
  // before anything awaits it: the read's answer takes the fast path out of
  // the wait, and the rejection is left behind. The daemon's default handler
  // ends the process on that, and that process hosts every session (issue #405).
  // This handler marks the rejection observed; `await finished` below still
  // throws it.
  void finished.catch(() => undefined);
  let subscription: Subscription | undefined;
  try {
    subscription = await client.subscribe(
      [
        { type: 'pane.agent_status_changed', pane_id: pane.paneId },
        { type: 'pane.exited' },
        { type: 'pane.closed' },
        { type: 'tab.closed' },
      ],
      (event: HerdrEvent) => {
        const paneId = event.data['pane_id'];
        const tabId = event.data['tab_id'];
        if (CLOSE_EVENTS.has(event.event) && ((typeof paneId === 'string' && paneId === pane.paneId) || (pane.tabId !== undefined && tabId === pane.tabId))) settle('gone');
        if (STATUS_EVENTS.has(event.event) && paneId === pane.paneId) {
          const next = event.data['agent_status'];
          if (typeof next === 'string' && next !== status) {
            status = next;
            options.onStatus?.(next);
          }
          if (next === 'idle' || next === 'done') settle('idle');
        }
      },
      controller.signal,
    );
  } catch (error) {
    options.signal?.removeEventListener('abort', relay);
    if (options.signal?.aborted) throw new RestartRefused(`The restart of ${label} was cancelled before it began.`);
    throw new RestartRefused(`herdr would not report pane ${pane.paneId} to agent_restart, so nothing was restarted: ${(error as Error).message}`);
  }
  // A subscription that drops is not a turn ending: fail the wait rather than
  // act on a pane that may still be working.
  void subscription.closed.then(
    () => {
      if (!controller.signal.aborted) fail(new RestartRefused(`the herdr subscription for pane ${pane.paneId} closed before its turn ended, so nothing was restarted.`));
    },
    (error: unknown) => fail(new RestartRefused(`the herdr subscription for pane ${pane.paneId} was lost before its turn ended, so nothing was restarted: ${String(error)}`)),
  );
  const timedOut = (): void => {
    if (options.onTimeout === 'give-up') {
      gaveUp = true;
      settle('idle');
      return;
    }
    fail(new RestartRefused(options.timeoutText?.(status) ?? `${label} is still ${status} after the ${(options.timeoutMs / 1000).toFixed(1)} s wait; agent_restart never restarts a pane mid-turn. Ask it to finish, or call again once it is idle.`));
  };
  const timer = setTimeout(() => {
    if (!options.readAtDeadline) return timedOut();
    // herdr sends no change for a pane whose status stays as it was, so a
    // turn that ended while it read idle never ends the wait. One read at
    // the deadline takes the fact that is there rather than wait for an event
    // that may never come (issue #220). It is a snapshot at a bound, not a poll.
    client.request('agent.get', { target: pane.paneId }).then(
      (result) => {
        const value = agentInfo(result)['agent_status'];
        if (typeof value === 'string' && value && value !== status) {
          status = value;
          options.onStatus?.(value);
        }
        if (value === 'idle' || value === 'done') settle('idle');
        else timedOut();
      },
      (error: unknown) => {
        if (error instanceof HerdrApiError && (error.code === 'agent_not_found' || error.code === 'pane_not_found')) settle('gone');
        else timedOut();
      },
    );
  }, options.timeoutMs);
  timer.unref?.();
  try {
    // The snapshot comes after the subscription, so nothing between the two is lost.
    let current: string | undefined;
    try {
      const result = await client.request('agent.get', { target: pane.paneId });
      const value = agentInfo(result)['agent_status'];
      if (typeof value === 'string' && value) current = value;
    } catch (error) {
      if (error instanceof HerdrApiError && (error.code === 'agent_not_found' || error.code === 'pane_not_found')) {
        settle('gone');
        return undefined;
      }
      throw new RestartRefused(`herdr could not report pane ${pane.paneId}, so agent_restart stopped without waiting for it: ${(error as Error).message}`);
    }
    if (current) {
      status = current;
      options.onStatus?.(current);
      if (!options.freshOnly && (current === 'idle' || current === 'done')) {
        settle('idle');
        return undefined;
      }
    }
    await finished;
    // A pane that went away ends the wait too, and a caller that carries a child
    // has to tell that from a turn that ended (issue #398).
    return { waitedMs: Date.now() - started, ended: ending ?? 'idle', ...(gaveUp ? { timedOut: true as const } : {}) };
  } finally {
    clearTimeout(timer);
    subscription.close();
    options.signal?.removeEventListener('abort', relay);
  }
}

export interface RestartOptions {
  /** Wait for the target's turn to end before closing or starting anything. */
  wait?: boolean;
  /** A change of route. Without one, the restart uses the request on the record, or keeps the child's route. */
  change?: RouteChange;
  waitTimeoutMs?: number;
  /** The tab label for a parent session whose pane is gone, when its record keeps none. */
  label?: string;
  /**
   * For `bellwether resume`, which has checked that no pane holds the session:
   * the pane on the parent's record is gone or holds someone else now, so the
   * start neither closes it nor reads it as the session.
   */
  paneGone?: boolean;
  /**
   * For a consultation: the session comes back to answer questions, not as
   * the work it was retired from, so it reads no notice about a launch nobody
   * changed, and nothing on its record reads as a restart.
   */
  consult?: boolean;
  /**
   * What the launch names for channels, already decided and checked against
   * the change, for a restart whose pane must not close before that answer is
   * known (issue #561).
   */
  channels?: ChannelOutcome;
  /** The directories the operator approved for a restart that carries no change of its own, as one for a parent on another machine does. */
  approvedDirs?: ApprovedDirs;
  /** The words the session reads once it comes back. Absent, the restart sends no nudge. */
  nudge?: string;
  /** When the reply to the call that asked must go, in epoch ms. A nudge still waiting then goes on without it. Absent for a deferred act, which has no reply to give. */
  replyBy?: number;
  /** The message id a parent session's notice goes under, which the wait for its hello names. Set by restartParent. */
  noticeId?: string;
  /**
   * Wait out Claude Code's cached failure of a plugin channel the launch
   * loads, for a deferred act that no caller waits on. Without it, an open
   * window refuses the restart before anything closes (issue #860).
   */
  waitForPlugins?: boolean;
  /** Set on the one start again after Claude Code skipped Bellwether's server for a cached failure: when that window ends, and what the first start saw. */
  channelRetry?: { notBefore: number; firstPane: string; error: string };
  /** How the caller stands to the target, for an argument change that widens (issue #884). Absent, another session, which may not widen. */
  argWho?: ArgWho;
  /** The launch arguments already decided for this act: the plan the record keeps, the tokens the line carries and the reply's words. */
  argumentPlan?: { plan: ArgPlan; extra: string[]; words: string };
}

/**
 * Restart a child in place of its session: close the tab Bellwether started,
 * then start the same harness on the same session in a new tab, under the same
 * child id, so history, receipts and retire state continue. The lock per child
 * is held across the wait and the act, so two callers produce one restart.
 */
export async function restartChild(client: HerdrClient, parentId: string, childId: string, hooks: RestartHooks = {}, options: RestartOptions = {}): Promise<RestartOutcome> {
  const first = readParent(parentId)?.children.find((entry) => entry.id === childId);
  const label = first ? `${first.name} (child ${first.id})` : `child ${childId}`;
  const outcome = await withChildLock(childId, label, `restart of ${first?.name ?? childId}`, () => restartChildLocked(client, parentId, childId, hooks, options), undefined, undefined, { action: 'restarted' });
  // The nudge goes once the lock is free, so a wait for the new session to
  // connect holds up no other act on the child.
  if (options.nudge === undefined) return outcome;
  return { ...outcome, nudge: await nudgeChild(client, parentId, childId, options.nudge, hooks, options.replyBy) };
}

/**
 * Send a restarted child its nudge through the path agent_send uses: into its
 * new session once that session has connected, kept for its hello when it has
 * not connected by the end of the wait, and typed only for a harness that has
 * no session path, after the pane gate. It never throws: the restart is done
 * whatever becomes of the nudge, and the words say what did.
 */
async function nudgeChild(client: HerdrClient, parentId: string, childId: string, text: string, hooks: RestartHooks, replyBy: number | undefined): Promise<string> {
  const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
  if (!child) return `none sent, because child ${childId} is gone from the registry of ${parentId}.`;
  const refused = refusal(child, 'message');
  if (refused) return `none sent: ${refused}`;
  if (!hooks.inbox) return `none sent, because this call holds no daemon connection to ${child.name}'s session, and Bellwether types a nudge into no pane without one.`;
  const host = hostOf(child);
  let herdr: HerdrClient | undefined = host === LOCAL_HOST ? client : undefined;
  if (hooks.herdrFor) {
    try {
      herdr = await hooks.herdrFor(host, child.paneHerdr);
    } catch (error) {
      return `none sent, because Bellwether cannot reach herdr on machine ${host}: ${(error as Error).message}`;
    }
  }
  if (!herdr) return `none sent, because this call holds no herdr client for machine ${host}.`;
  const id = `m-${crypto.randomBytes(4).toString('hex')}`;
  const sent = messageChild({ herdr, parentId, from: NUDGE_FROM, child, text, inbox: hooks.inbox, id, awaitSession: true, hold: true, expectIdle: true }).then(
    (outcome) => outcome.text,
    (error: unknown) => `not delivered: ${(error as Error).message}`,
  );
  if (replyBy === undefined) return sent;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, replyBy - Date.now()));
  });
  try {
    const said = await Promise.race([sent, late]);
    if (said !== undefined) return said;
  } finally {
    clearTimeout(timer);
  }
  // The push goes on after the reply: the session takes it when it connects,
  // and a session that never does is offered it at its next hello.
  void sent.then((said) => hooks.log?.(`restart of ${child.name}: nudge ${id}: ${said}`));
  return `${child.name}'s new session had not taken message ${id} when this reply had to go. Bellwether goes on waiting for the session to connect and then pushes it, or keeps it for the session's next hello; nothing was typed into its pane, and agent_list shows when its model reads it.`;
}

async function restartChildLocked(client: HerdrClient, parentId: string, childId: string, hooks: RestartHooks, options: RestartOptions): Promise<RestartOutcome> {
  const parent = readParent(parentId);
  let child = parent?.children.find((entry) => entry.id === childId);
  if (!parent || !child) throw new RestartRefused(`child ${childId} is gone from the registry of ${parentId}, so there is nothing to restart.`);
  // A move closes and reopens the child itself, and outlasts the lock's stale age.
  if (isMoving(child)) throw new RestartRefused(`${child.name} (child ${child.id}) is being moved to ${child.moving?.to === LOCAL_HOST ? 'this machine' : `machine ${child.moving?.to}`}, since ${child.moving?.since}. Wait for the move to finish, then restart it.`);
  // A lost answer leaves the far side's state unknown: the session may already run in a new pane there (issue #211).
  if (child.restartInDoubt) throw new RestartRefused(`the outcome of the last restart of ${child.name} on machine ${child.restartInDoubt.host} is unknown since ${child.restartInDoubt.at}, so a second restart could start the session twice. The daemon there keeps its answer, and this daemon takes it when the connection to ${child.restartInDoubt.host} returns; restart it after that.`);
  requireAuthority(child, 'restart', {}, (message) => new RestartRefused(message));
  const paneless = panelessRefusal(child, 'restarted');
  if (paneless) throw new RestartRefused(paneless);
  const session = sessionOf(child);
  if (!session) throw new RestartRefused(await withSessionCause(`${child.name} (child ${child.id}, pane ${child.paneId || 'none'}) has no recorded session, so agent_restart cannot reopen it. Resume it once with agent_spawn and resume, which records the session herdr reports.`, client, requireHarness(child.kind), child));
  // A record's pane can lag the pane that runs its session, as a resume by hand
  // leaves it (#643). The restart judges the pane herdr reports, or its
  // background gate reads a dead pane's empty process tree and falls back to
  // transcript markers that stand for work which ended long ago.
  if ((child.host ?? LOCAL_HOST) === LOCAL_HOST) {
    const live = (await client.agentList()).find((pane) => holdsSession(pane, session));
    if (live && live.paneId !== child.paneId) {
      const from = child.paneId;
      const id = child.id;
      const duplicate = duplicateAt(parentId, child, live.paneId, session);
      const follow = (): void => void updateChild(parentId, id, (entry) => paneOpened(entry, { paneId: live.paneId, tabId: live.tabId }, false));
      if (!duplicate) follow();
      else {
        const kept = child;
        // The other record's lock comes before the move, so a busy one leaves both records as they were.
        await withChildLock(duplicate.id, `${duplicate.name} (child ${duplicate.id})`, `restart of ${kept.name}, which runs the same session`, async () => {
          follow();
          const refused = joinDuplicate(parentId, id, duplicate.id, hooks.log);
          if (!refused) return void hooks.reset?.(duplicate.id);
          updateChild(parentId, id, (entry) => paneOpened(entry, { paneId: from, tabId: kept.tabId }));
          throw new RestartRefused(`${kept.name} (child ${id}) and child ${duplicate.id} are two records of this parent for one session in pane ${live.paneId}, and Bellwether cannot join them yet: ${refused}. Nothing was closed.`);
        }, undefined, undefined, { action: 'changed' });
      }
      child = readParent(parentId)?.children.find((entry) => entry.id === id) ?? child;
      hooks.log?.(`restart: ${child.name} runs in pane ${live.paneId}, and its record named pane ${from}, so the restart reads the pane herdr reports`);
    }
  }
  // Decided before the old pane closes, so a refused route leaves the child running.
  // A child on another machine has its route decided there, by the same rule a
  // spawn follows: that machine's file describes the launcher that runs there.
  let change = options.change ?? child.restartRoute ?? {};
  // Every channel entry the new launch names, decided before anything is
  // written and before the old pane closes: a channel the harness cannot load
  // leaves the child running as it was (issue #561). A channel resolves on the
  // machine that runs the child, as a route does, so a child on another
  // machine has that machine decide, from its own list and its own installs
  // (issue #574).
  const far = hostOf(child) !== LOCAL_HOST;
  // A record that names no route, as an adoption's does, keeps the one its pane
  // runs under: started bare, the harness resumes on the tier its session file
  // saved, and a tier does not resolve without its launcher. The pane's own
  // foreground process group names the launcher, so the restart reads it there.
  if (!far && !child.route && !change.via?.trim()) {
    const kept = await keptRoute(client, child);
    if (kept) {
      change = { ...change, via: kept.name, ...(kept.tier ? { model: kept.tier } : {}) };
      hooks.log?.(`restart: ${child.name} keeps the route its pane runs under, ${kept.name}${kept.tier ? `:${kept.tier}` : ''}`);
    }
  }
  // The launch arguments, decided before the old pane closes, like the
  // channels: a flag Bellwether owns, a removal the line does not carry, or a
  // widening the caller may not grant leaves the child running (issue #884).
  const argWho = options.argWho ?? OTHER_ARG_WHO;
  const argDecision = childArgDecision(child, change.args, argWho, new Date().toISOString(), !far);
  if (argDecision.needsApproval) {
    throw cannotWiden(`${child.name} (child ${child.id})`, argWho.kind === 'self' ? 'the restart asks to widen its own permissions' : 'this caller may not widen its permissions');
  }
  const argumentPlan = { plan: argDecision.plan, extra: argDecision.extra, words: argWords(argDecision) };
  const decided: RestartOptions = far ? { ...options, argumentPlan } : { ...options, change, channels: restartChannels(child, change.channels), argumentPlan };
  // A new read set goes on the record before the start files are written, which list it.
  if (change.reads !== undefined) {
    const entry = requireHarness(child.kind);
    if (change.reads.length && !entry.launchReads) throw new RestartRefused(readsRefusal(entry, child.name));
    if (change.reads.length) child.reads = change.reads;
    else delete child.reads;
    updateChild(parentId, child.id, (record) => {
      if (change.reads?.length) record.reads = change.reads;
      else delete record.reads;
    });
  }
  if (far) return restartRemoteChild(parent, child, session, change, hooks, decided);
  const launch = nextLaunch(child, change, 'restarted');
  // A bare launch would pass the model the record saved. When that model is a
  // route's tier, only the launcher resolves it, and Bellwether will not take a
  // route nobody asked for: a relaunch keeps the account the session started
  // with, and the caller names the route to change that (issue #799).
  if (!launch.route && launch.harnessModel && !change.via?.trim()) {
    const tierOf = routeServingModel(child.kind, launch.harnessModel);
    if (tierOf) {
      throw new RestartRefused(`${child.name} was not restarted, and nothing was closed: its model ${launch.harnessModel} is a tier of route ${tierOf}, so a bare start would run it on a model its harness does not know. Restart it with via ${tierOf} to run it through the launcher that serves that tier, or with another model to keep it off the route.`);
    }
  }

  const store: RestartStore = {
    parent,
    update: (change) => void updateChild(parentId, child.id, change),
    decisions: (decisions) => recordDecisions(parentId, child.id, decisions),
    // The same start files a spawn and a resume give it: a Claude Code
    // child's own MCP configuration, and the extension a pi child loads.
    startFiles: (entry, model) => childStartFiles(parent, entry, undefined, undefined, hooks.piExtension, model, routeSettings(launch.config, launch.route, entry.kind)),
  };
  return restartInPlace(client, store, child, session, launch, hooks, decided);
}

/**
 * This parent's other record for the session in the pane a restart is about to
 * take up, which the restart joins into the child it restarts. Any other holder
 * of that pane refuses the restart, before the record names a pane that would
 * then have two holders.
 */
function duplicateAt(parentId: string, child: ChildRecord, paneId: string, session: HarnessSession): ChildRecord | undefined {
  const refuse = (why: string): RestartRefused => new RestartRefused(`${child.name} (child ${child.id}) was not restarted, and nothing was closed: herdr runs its session in pane ${paneId}, and ${why.replace(/\.$/, '')}.`);
  let holder: ReturnType<typeof claimantOf>;
  try {
    holder = claimantOf(paneId);
  } catch (error) {
    if (error instanceof AuthorityConflict) throw refuse(error.message);
    throw error;
  }
  const decision = decideClaim({ parentId, paneId, session: session.value }, holder);
  if (decision.kind === 'refuse') throw refuse(decision.reason);
  // A claim whose session left the pane goes, as an adoption removes one, so a session that returns there answers to one parent.
  if (decision.kind === 'take' && holder?.where === 'away') removeRelayRecord(holder.record.childId);
  if (decision.kind === 'take' || decision.childId === child.id) return undefined;
  const other = readParent(parentId)?.children.find((entry) => entry.id === decision.childId);
  if (!other) return undefined;
  if (!sameSession(other.session?.value, session.value)) throw refuse(`this parent's record of ${other.name} (child ${other.id}) names that pane for session ${other.session?.value ?? 'none'}`);
  return other;
}

/**
 * The route the child's pane runs under, read from the argv of its foreground
 * process group, or undefined when no launcher in this machine's routes file
 * starts that line.
 */
async function keptRoute(client: HerdrClient, child: ChildRecord): Promise<ChildRoute | undefined> {
  if (!child.paneId) return undefined;
  const reply = await client.request('pane.process_info', { pane_id: child.paneId }).catch(() => undefined);
  return routeOfAnyArgv(foregroundArgvOf(reply), routesFor(undefined));
}

/**
 * Where a restart keeps the child's record while it acts: the parent's
 * registry on the parent's machine, or, on a child's machine that restarts it
 * for a parent elsewhere, a copy in memory whose fields go back to that
 * parent's daemon in the answer.
 */
interface RestartStore {
  parent: ParentRecord;
  update(change: (entry: ChildRecord) => void): void;
  decisions(decisions: readonly DialogDecision[]): void;
  /** The files the child starts with, and the variables its tab adds. */
  startFiles(child: ChildRecord, model?: string): Promise<ChildFiles>;
}

/**
 * The act of a restart on the machine the child runs on: open the new tab,
 * close the old pane, start the same harness on the same session in the new
 * tab under the same child id, and read the session herdr reports there.
 */
async function restartInPlace(client: HerdrClient, store: RestartStore, child: ChildRecord, session: HarnessSession, launch: NextLaunch, hooks: RestartHooks, options: RestartOptions): Promise<RestartOutcome> {
  const parentId = store.parent.id;
  const resume = resumeArgs(child.kind, session);
  // What the launch names for channels, which the caller decided before the
  // old pane closed. A restart on a child's machine for a parent elsewhere
  // without a list of its own reads that machine's user list (issue #561).
  const launching = options.channels ?? restartChannels(child, undefined);
  const argumentPlan = options.argumentPlan ?? { plan: child.argPlan ?? {}, extra: planTokens(child.kind, child.argPlan), words: '' };
  let waitedMs: number | undefined;
  if (options.wait && child.paneId) {
    const wait = await waitForTurnEnd(client, child.name, { paneId: child.paneId, tabId: child.tabId }, { timeoutMs: options.waitTimeoutMs ?? hooks.waitTimeoutMs ?? RESTART_WAIT_MS, signal: hooks.signal });
    waitedMs = wait?.waitedMs;
  }

  const oldPane = child.paneId;
  const oldTab = child.tabId;
  const workspaceId = child.workspaceId ?? store.parent.workspaceId;
  // A child the parent adopted from a person keeps that standing, because the
  // pane stays theirs (issue #419). Only a pane Bellwether opened may close.
  const adopted = heldByAdoption(child);

  // 1. Write the child's start files before anything changes, so a failure
  // here leaves it running where it was.
  let files: ChildFiles;
  try {
    files = await store.startFiles(child, launch.harnessModel);
  } catch (error) {
    // A refusal about the environment the child would start in is not a file
    // that could not be written: it names the variable and the file that sets
    // it, and nothing was closed (channel-env.ts).
    if (error instanceof LaunchEnvRefused) throw new RestartRefused(`${child.name} was not restarted, and nothing was closed: ${error.reason}`);
    throw new RestartRefused(`${child.name} was not restarted: its start files could not be written, so nothing was closed or started: ${(error as Error).message}`);
  }
  const toolSource = files.toolSource;
  const env = { ...childEnv(store.parent, child, files.piExtension), ...files.env };

  // 2. The record marks the old pane as closing before any key goes out or
  // herdr closes it, so the release or close is read as part of this restart,
  // not as the child exiting. It keeps naming that pane, which exists until
  // herdr closes it: a daemon that stops mid-act leaves a record that names a
  // real pane (issue #211). From here the act runs to the end. Closing the
  // caller's own tab makes its adapter say bye, which stops its service, so
  // the act takes no signal.
  store.update((entry) => {
    reportPending(entry, false);
    // A pending self-restart, if any, is now this act's: it takes the act's bound.
    restartTaken(entry, oldPane);
    // The mark's `until` is the bound on a daemon that dies mid-act: once it
    // passes, `closingNow` is false, so the watcher judges the child normally
    // and records the exit. Every path that finishes the act clears it sooner,
    // with `paneClosed` or with `runStarts` (issue #516).
    if (oldPane) closingPane(entry, { pane: oldPane, ...(oldTab ? { tab: oldTab } : {}), until: new Date(Date.now() + CLOSING_HOLD_MS).toISOString() });
    holdEvents(entry, new Date(Date.now() + STARTUP_HOLD_MS).toISOString());
  });
  const release = (): void => {
    store.update((entry) => {
      paneClosed(entry);
      releaseEvents(entry);
    });
  };

  // 3. Keep the pane the child already has when its harness can leave it
  // cleanly: the tab keeps its id, its place and its label (issue #420).
  // Quitting is the only way there, so a pane that cannot be quit is refused
  // before anything changes when closing it would lose something: an adopted
  // child's pane is never Bellwether's to close, and text nobody sent is lost
  // whichever start opened the pane (issue #423). Every other reason gives way
  // to a new tab below. A child that restarts itself ends its own adapter when
  // its harness quits, and the daemon stops its service then (issue #407), so
  // from here the act runs on its own.
  const { signal: _serviceSignal, ...act } = hooks;
  let quit: QuitResult | undefined;
  if (oldPane) {
    try {
      quit = await quitHarness(client, { name: child.name, kind: child.kind, paneId: oldPane }, { timeoutMs: hooks.quitTimeoutMs, shellTimeoutMs: hooks.shellTimeoutMs, log: hooks.log, childId: child.id, transcript: child.transcript, ...(child.session ? { session: child.session.value } : {}), ...(child.cwd ? { cwd: child.cwd } : {}) });
    } catch (error) {
      release();
      throw new RestartRefused(`${child.name} was not restarted: ${(error as Error).message}`);
    }
  }
  // A session that still runs work in the background is refused whatever its
  // origin: quitting it would stop that work, and detaching it to make the
  // restart succeed is a loss (issue #573).
  if (quit?.ended === 'not-reusable' && quit.holds === 'background-work') {
    release();
    throw new RestartRefused(`${child.name} (child ${child.id}) was not restarted, and pane ${oldPane} still runs its session: ${quit.reason}`);
  }
  if (quit?.ended === 'not-reusable' && (quit.holds === 'draft' || adopted)) {
    release();
    const opener = adopted ? 'was adopted' : 'was started by Bellwether';
    const next = quit.holds === 'draft'
      ? 'Send it or clear it, then restart, or stop the child and resume the session in a tab of its own.'
      : 'Restart it once it is settled, or stop it and resume the session in a tab of its own.';
    throw new RestartRefused(`${child.name} (child ${child.id}) ${opener}, so Bellwether keeps its pane ${oldPane} and will not close it: ${quit.reason} ${next}`);
  }
  const inPlace = quit?.ended === 'prompt';
  const newTabReason = quit?.ended === 'pane-gone'
    ? `pane ${oldPane} closed with the harness, so Bellwether started it in a new tab.`
    : quit?.ended === 'no-prompt'
      ? `pane ${oldPane} came back with something other than its shell in the foreground, so Bellwether left it open and started a new tab.`
      : quit?.ended === 'not-reusable'
        ? `Bellwether did not keep pane ${oldPane}: ${quit.reason}`
        : undefined;

  // 4. Without a pane to keep, open the new tab while the old one still holds
  // its workspace open (issue #185), then close what Bellwether started. A pane
  // that already left with its harness has nothing to close, and herdr can
  // close a tab and still answer an error, as a timeout does, so an error is
  // checked against herdr's pane list before the restart decides (issue #211).
  let opened: ChildTab | undefined;
  let closeError: string | undefined;
  if (inPlace) {
    hooks.log?.(`restart ${child.name}: kept pane ${oldPane} for the new harness`);
  } else {
    try {
      // A child in a workspace Bellwether made for it goes back there, or to a
      // new one under the same label once herdr has closed it.
      const placement = await returnPlacement(client, child, workspaceId);
      opened = await openRestartTab(client, placement, { cwd: child.cwd, label: child.name, env, focus: false }, child.name);
    } catch (error) {
      // The harness may already have left its pane, in which case the child is
      // gone and the record says so. A pane that was not reusable is untouched.
      if (quit?.ended === 'pane-gone' || quit?.ended === 'no-prompt') {
        const failure: RestartFailure = { at: new Date().toISOString(), oldPane, ...(workspaceId ? { workspaceId } : {}), session: session.value, error: (error as Error).message, reopen: `agent_spawn and resume ${session.value}` };
        store.update((entry) => markRestartFailed(entry, failure));
        logRestart({ outcome: 'failed', target: 'child', parent: parentId, child: child.id, name: child.name, oldPane, session: session.value, error: (error as Error).message });
        throw new RestartRefused(`${child.name} left pane ${oldPane} and the new tab did not open, so it is gone: ${(error as Error).message}. Bring it back with agent_spawn and resume ${session.value}.`);
      }
      release();
      throw new RestartRefused(`the new tab for ${child.name} did not open, so the restart stopped before closing ${oldTab ? `tab ${oldTab}` : `pane ${oldPane || '(none)'}`} and nothing changed: ${(error as Error).message}`);
    }
    // A pane that went with its harness has nothing to close, and one whose
    // shell handed the foreground to another program is not Bellwether's to
    // close: that program may be a job the person started there.
    if (quit?.ended !== 'pane-gone' && quit?.ended !== 'no-prompt') {
      const closed = oldTab ? `tab ${oldTab}` : `pane ${oldPane}`;
      try {
        if (oldTab) await client.tabClose(oldTab);
        else if (oldPane) await client.paneClose(oldPane);
      } catch (error) {
        closeError = (error as Error).message;
        const listed = await stillListed(client, oldPane, oldTab);
        if (listed !== false) {
          await undoChildTab(client, opened);
          release();
          if (listed) throw new RestartRefused(`closing ${child.name}'s ${closed} failed, and herdr still lists pane ${oldPane}, so the restart stopped and nothing else changed: ${closeError}`);
          // herdr answered neither the close nor the pane list. The record keeps
          // naming the old pane, and the watcher's next pass reads whether it is gone.
          hooks.log?.(`restart ${child.name}: closing ${closed} failed and herdr did not list its panes, so whether ${oldPane} is open is unknown: ${closeError}`);
          logRestart({ outcome: 'failed', target: 'child', parent: parentId, child: child.id, name: child.name, oldPane, session: session.value, error: closeError, oldPaneState: 'unknown' });
          throw new RestartRefused(`closing ${child.name}'s ${closed} failed, and herdr then did not list its panes, so Bellwether cannot tell whether pane ${oldPane} is still open. The restart stopped and closed the new tab. The record still names ${oldPane}, and the watcher reports the child exited if herdr no longer has it: ${closeError}`);
        }
        // herdr no longer lists the old pane: the close did its work, so the restart goes on.
        hooks.log?.(`restart ${child.name}: herdr answered an error to closing ${closed} but no longer lists ${oldPane}, so the restart goes on: ${closeError}`);
      }
    }
  }
  const newPane = inPlace ? oldPane : (opened?.paneId as string);
  const newTab = inPlace ? oldTab : (opened?.tabId ?? newPane);

  // 5. Start the same harness on the same session, under the same child id.
  // A kept pane gets the child's directory and variables on the typed line,
  // since no tab carries them there. The line runs the program through `env`,
  // so the shell's own function of the harness's name cannot take the start.
  let startup: StartupWatch | undefined;
  const helloWatch = new AbortController();
  let hello: Promise<boolean> | undefined;
  try {
    // The record names the pane before the harness starts, as a spawn does.
    // It keeps the closing mark until the harness has started, because the
    // watcher reads herdr's release of the old agent as part of this restart
    // only while the mark is there. Without it the watcher takes the release
    // for an exit, and removes the very start files this launch line names
    // (issue #516). `runStarts` clears the mark with the rest of the run.
    store.update((entry) => {
      paneOpened(entry, { paneId: newPane, tabId: inPlace ? oldTab : opened?.tabId }, false);
      toolsChosen(entry, toolSource);
      if (opened) tabLanded(entry, opened);
    });
    // The wait starts before the harness, so a hello that comes at once still counts.
    const reports = requireHarness(child.kind).reports.via;
    if (hooks.childHello && (reports === 'mcp-config' || reports === 'extension')) hello = hooks.childHello(child.id, helloWatch.signal);
    const dialogs = requireHarness(child.kind).startup;
    if (dialogs) {
      const timeoutMs = hooks.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
      store.update((entry) => {
        holdEvents(entry, new Date(Date.now() + Math.max(STARTUP_HOLD_MS, timeoutMs + 15_000)).toISOString());
      });
      // The watch opens before the start: the dialog appears with the harness.
      startup = await watchStartup(client, newPane, undefined, { timeoutMs, redrawMs: hooks.redrawMs, dialogs, by: 'restart', approved: options.approvedDirs ?? approvedDirs(options.change?.args, child.cwd), addsDirs: addedDirs(argumentPlan.extra).length > 0 });
    }
    const harnessArgs = childArgs(child.kind, { model: launch.harnessModel, provider: launch.provider, args: argumentPlan.extra }, files, { resume, ...(child.origin ? { origin: child.origin } : {}), ...(launching.channels.length ? { channels: launching.channels } : {}) });
    const place = inPlace ? { inPlace: tabStart(child.cwd, env) } : {};
    await startHarness(client, { name: child.name, kind: child.kind, paneId: newPane, args: harnessArgs, ...place, ...(launch.route && launch.config ? { launch: routeLaunch(launch.config, launch.route, child.kind, harnessArgs), start: tabStart(child.cwd, env) } : {}) });
    if (startup) {
      await startup.answer();
      store.decisions(startup.decisions);
      startup.close();
    }
  } catch (error) {
    startup?.close();
    helloWatch.abort();
    // A kept pane is never closed: it belongs to the child's tab, or to the
    // person who opened it (issue #419).
    if (opened) await undoChildTab(client, opened);
    const message = (error as Error).message;
    const failure: RestartFailure = { at: new Date().toISOString(), oldPane, pane: quit?.ended === 'pane-gone' ? 'closed' : 'open', ...(workspaceId ? { workspaceId } : {}), session: session.value, error: message, reopen: `agent_spawn and resume ${session.value}` };
    store.update((entry) => markRestartFailed(entry, failure));
    hooks.log?.(`restart ${child.name} failed${inPlace ? ` in kept pane ${oldPane}` : ` after closing ${oldPane}`}: ${message}`);
    logRestart({ outcome: 'failed', target: 'child', parent: parentId, child: child.id, name: child.name, oldPane, session: session.value, error: message, ...(inPlace ? { keptPane: true } : {}) });
    const where = paneAfterFailedStart(quit, inPlace, oldPane);
    throw new RestartRefused(`${child.name} did not come back: ${message}. ${where} bring it back with agent_spawn and resume ${session.value}.`);
  }

  // 5. Read what herdr reports for the new pane: the session it names, and the
  // status. herdr names a session only once the harness's integration has
  // reported it, so the read waits for one (issue #423).
  const agent = await agentAfterStart(client, child.kind, newPane, act);
  const reported = agent.session;
  const status = agent.status;
  const matched = sameSessionValue(reported?.value, session.value);
  // A restart that keeps an adopted child's own pane leaves it adopted, since
  // the pane stays the person's. A tab Bellwether opened makes it one it
  // started, as a resume does (issue #256).
  const staysAdopted = inPlace && adopted;
  store.update((entry) => {
    markRestarted(entry, { session: reported ?? { kind: session.kind, value: session.value }, ...(status ? { status } : {}), launch, change: options.change ?? {}, staysAdopted, channels: launching.plan, argPlan: argumentPlan.plan, awaitsHello: hello !== undefined });
    const transcript = requireHarness(entry.kind).conversation.locate(entry.session?.value, entry.cwd).path;
    if (transcript) transcriptFound(entry, { path: transcript });
  });
  hooks.reset?.(child.id);
  let unconnected: string | undefined;
  if (hello) {
    const waitMs = hooks.sessionWaitMs ?? BRIEF_SESSION_WAIT_MS;
    const said = await within(hello, waitMs);
    helloWatch.abort();
    if (!said) unconnected = `the new session in pane ${newPane} did not say hello within ${secondsWords(waitMs)}, so the restart is not done. ${await screenTail(client, newPane)}`;
    store.update((entry) => {
      if (unconnected) restartUnconnected(entry, unconnected);
      else restartAnswered(entry, new Date().toISOString());
    });
  }
  hooks.log?.(`restart ${child.name}: ${inPlace ? `kept pane ${oldPane}` : `closed ${oldPane}, opened ${newPane}`} on session ${session.value}, ${!agent.named ? 'herdr has named no session for the new pane yet' : matched ? 'the session matched' : 'herdr reported another session'}`);
  logRestart({ outcome: 'restarted', target: 'child', parent: parentId, child: child.id, name: child.name, oldPane, newPane, ...(newTab ? { newTab } : {}), ...(inPlace ? { keptPane: true } : {}), session: session.value, ...(agent.named ? { sessionMatched: matched } : { sessionReported: false }), ...(waitedMs !== undefined ? { waitedMs } : {}), ...(closeError ? { closeError } : {}) });
  const landed = opened?.workspaceId ?? workspaceId;
  return { target: 'child', id: child.id, name: child.name, oldPane, newPane, ...(newTab ? { newTab } : {}), ...(landed ? { workspaceId: landed } : {}), session: session.value, kind: child.kind, command: commandWords(child.kind, resume, launch), route: routeMove(child.route, launch), ...channelOutcome(launching, child.kind), ...(argumentPlan.words ? { argChange: argumentPlan.words } : {}), ...(agent.named ? { sessionMatched: matched } : { sessionReported: false }), ...(waitedMs !== undefined ? { waitedMs } : {}), ...(inPlace ? { samePane: true } : {}), ...(!inPlace && newTabReason ? { newTabReason } : {}), ...(unconnected ? { unconnected } : {}) };
}

/** The last lines on a pane, for the record of a session that has not connected. */
async function screenTail(client: HerdrClient, paneId: string): Promise<string> {
  // Pane feature: the parent and the operator read what the unconnected session shows, such as a question it waits on.
  const screen = await client.paneRead({ paneId, source: 'visible', lines: 40 }).catch(() => undefined);
  const tail = screen?.plain.trim().split('\n').slice(-8).join('\n');
  return tail ? `The pane shows:\n${tail}` : 'herdr could not read the pane.';
}

/**
 * The directories the operator approved on the card for this restart, or
 * undefined when the restart has no card. A directory an earlier restart or a
 * spawn put on the line is not among them.
 */
export function approvedDirs(change: RestartArgChange | undefined, cwd: string | undefined): ApprovedDirs | undefined {
  const dirs = addedDirs(change?.add ?? []);
  return change?.approval && dirs.length ? { card: change.approval.card, dirs, ...(cwd ? { cwd } : {}) } : undefined;
}

/** Put on a record that a restart closed the child's pane and could not start it again. */
function markRestartFailed(entry: ChildRecord, failure: RestartFailure): void {
  // The record names the pane the child last ran in, which the failure closed.
  runFailedToRestart(entry, failure);
  restartFailedEnds(entry);
}

/** Put on a record that the child runs again on its session, after a restart on whichever machine it runs on. */
function markRestarted(entry: ChildRecord, back: { session: ChildSession; status?: ChildRecord['lastStatus']; launch: NextLaunch; /** What the caller asked to change about how the child starts, kept with the launch on the record. */ change?: RouteChange; /** What a restart on another machine says it started, which overrides what this daemon could decide. */ settled?: NextLaunch; where?: Place; /** Set when the child keeps an adopted pane, so it stays one the parent did not start. */ staysAdopted?: boolean; /** What this launch decided about the child's channels, kept for the next launch (issue #561). */ channels?: ChannelPlan; /** The launch arguments the child runs with after this restart (issue #884). */ argPlan?: ArgPlan; /** Set when a hello is still to come, which is what answers the request. */ awaitsHello?: boolean }): void {
  const at = new Date().toISOString();
  if (back.status && entry.lastStatus !== back.status) statusChanged(entry, at);
  busyAt(entry, at);
  if (!back.awaitsHello) restartAnswered(entry, at);
  applyLaunch(entry, back.settled ?? back.launch, back.change ?? {});
  // The card a resume replays follows the launch the restart chose, so a route
  // this restart left never comes back on the next resume (issue #799).
  if (entry.session?.value && hostOf(entry) === LOCAL_HOST) learnLaunch(knowledgeKey(entry.kind, entry.session.value), entry);
  // Every field of the run before goes. The new harness has yet to show herdr
  // it runs, and the watcher checks it once after its start window.
  runStarts(entry, { ...back.where, session: back.session, ...(back.status ? { status: back.status } : {}), resumedAt: at, ...(back.staysAdopted ? {} : { launchedAt: at }) });
  // What this launch decided about the channels it names, which the next
  // restart reads instead of guessing (issue #561).
  if (back.channels && Object.keys(back.channels).length) entry.channelPlan = back.channels;
  else if (back.channels) delete entry.channelPlan;
  // The arguments the launch carried: the spawn's, less what a restart took
  // off, plus what one added (issue #884).
  keepArgPlan(entry, back.argPlan);
  // A child brought back did not ask for this run to end its worktree.
  clearRetirement(entry);
}

/** What a restart's reply says about the channels its launch line names (issue #561). */
function channelOutcome(launched: ChannelOutcome, kind: string): Pick<RestartOutcome, 'channels' | 'channelChange' | 'channelNote'> {
  const entry = requireHarness(kind);
  const flags = launched.channels.length ? channelArgsFor(kind, launched.channels).join(' ') : '';
  const added = launched.added.length ? `added ${launched.added.join(', ')}` : '';
  const removed = launched.removed.length ? `removed ${launched.removed.join(', ')}` : '';
  const said = added && removed ? `${added} and ${removed}` : added || removed;
  const limit = removed && entry.channels?.removalLimit ? ` ${entry.channels.removalLimit}` : '';
  return {
    ...(launched.channels.length ? { channels: launched.channels } : {}),
    channelChange: `${said ? ` The launch ${said}.` : ''}${flags ? ` The launch line names ${flags}.` : ''}${limit}`,
    ...(launched.note ? { channelNote: launched.note } : {}),
  };
}

/**
 * The channel entries a launch names and what it decided about them, refused
 * as a restart with the target named, before anything closes (issue #561).
 */
function restartChannels(child: ChildRecord, change: ChannelChange | undefined): ChannelOutcome {
  try {
    const listed = launchList(child.kind);
    return launchChannels({ kind: child.kind, plan: child.channelPlan, reported: child.channels, list: listed.list, config: listed.config, ...(change ? { change } : {}), ...(child.cwd ? { cwd: child.cwd } : {}) });
  } catch (error) {
    if (error instanceof ChannelRefused) throw new RestartRefused(`${child.name} (child ${child.id}) was not restarted: ${error.message}`);
    throw error;
  }
}

/** The harness kind of a parent session's record, or undefined for a workflow's or a record with no session. */
export function parentSessionKind(record: ParentRecord): string | undefined {
  try {
    return parentSessionPlan(record).kind;
  } catch {
    return undefined;
  }
}

/** How a direct call stands to the target, when the caller named none: another session, which may not widen a line (issue #884). */
const OTHER_ARG_WHO: ArgWho = { kind: 'other', who: 'another session' };

/** A parent session's standing when it restarts its own child: the parent's own line limits how far it may widen the child's. */
export function parentArgWho(parent: ParentRecord): ArgWho {
  return { kind: 'parent', who: 'its parent', parent: ownLine(parent) };
}

/** The standing of a session's own deferred restart, once the operator's approval, if one was needed, is on the change. */
function selfArgWho(change: RouteChange | undefined): ArgWho {
  const approval = change?.args?.approval;
  return { kind: 'self', who: 'itself', ...(approval ? { approved: approval } : {}) };
}

/**
 * Decide a child's launch arguments, refusing what cannot work as a restart
 * with the child named, before anything closes (issue #884).
 */
function childArgDecision(child: Pick<ChildRecord, 'kind' | 'name' | 'argPlan' | 'argv'>, change: ArgChange | undefined, who: ArgWho, at: string, knownLine = true): ArgDecision {
  try {
    return decideArgs({ kind: child.kind, name: child.name, ...(child.argPlan ? { plan: child.argPlan } : {}), ...(knownLine && child.argv ? { argv: child.argv } : {}) }, change, who, at);
  } catch (error) {
    if (error instanceof ArgRefused) throw new RestartRefused(`${child.name} was not restarted: ${error.message}`);
    throw error;
  }
}

/** The refusal a direct call earns when a widening reaches a session without its own card or its own parent. */
function cannotWiden(name: string, why: string): RestartRefused {
  return new RestartRefused(`${name} was not restarted, and nothing was closed: ${why}. Only the session itself, which waits on the operator's card, or its parent within its own launch line, may widen its permissions.`);
}

/** Put a decided argument plan on a record that carries one, or drop what the record had when the plan is empty. */
function keepArgPlan(entry: { argPlan?: ArgPlan }, plan: ArgPlan | undefined): void {
  if (!plan) return;
  const keys = [plan.spawn?.length, plan.added?.length, plan.removed?.length, plan.changes?.length];
  if (keys.some(Boolean)) entry.argPlan = plan;
  else delete entry.argPlan;
}

/** The card a widening self-restart posts, or the refusal that says the operator cannot be asked. */
async function postWideningCard(kind: string, name: string, session: string | undefined, decision: ArgDecision, added: readonly string[], since: string, until: string, hooks: RestartHooks, asker: { paneId?: string | undefined; shown?: string; session?: string } = {}): Promise<RestartCard> {
  const agent = argCardAgent(kind, session);
  if (!agent) throw new RestartRefused(`${name} has no recorded session, so Bellwether cannot post a card for the operator to approve the widening. Nothing was closed.`);
  const ask = { agent, title: wideningTitle(asker.shown ?? name, kind), text: wideningText(asker.shown ?? name, added, decision.current, decision.widenings, { ...asker, kind }) };
  const posted = await (hooks.postCard ? hooks.postCard(ask, { until }) : postCard(ask, { until }));
  if ('unavailable' in posted) throw new RestartRefused(`${name} asks to widen its own permissions, and ${NO_INBOX_REFUSAL} (${posted.unavailable})`);
  return { ...postedCard(posted.card, ask), since, until };
}

/** The bound a new card carries. */
function cardUntil(hooks: RestartHooks, now = Date.now()): string {
  return new Date(now + (hooks.approvalTimeoutMs ?? APPROVAL_BOUND_MS)).toISOString();
}

/** Wait on a card's answer, or on the inbox command to watch for it. */
function waitForCard(agent: string, card: RestartCard, hooks: RestartHooks): Promise<ArgCardAnswer> {
  const options = { until: card.until, ...(hooks.signal ? { signal: hooks.signal } : {}) };
  return hooks.waitOnCard ? hooks.waitOnCard(agent, card.card, options) : waitOnCard(agent, card, options);
}

/** Mark a card's answer read once the grant or the refusal is on the record. */
async function ackCardAnswer(card: string, hooks: RestartHooks): Promise<void> {
  const said = await (hooks.ackCard ? hooks.ackCard(card) : ackCard(card)).catch((error: unknown) => String(error));
  if (said) hooks.log?.(`arg card ${card}: ${said}`);
}

/** Why a card's answer ended the request without a restart, in the words the session reads. */
function cardRefusalReason(card: string, until: string, answer: ArgCardAnswer, name: string): string {
  if (answer.kind === 'declined') return `the operator declined the widening on your-attention card ${card}${answer.comment ? `: "${answer.comment}"` : ''}. ${name} stays as it was. Ask with other arguments, or let its parent grant it.`;
  if (answer.kind === 'expired') return `the operator did not answer your-attention card ${card} by ${until}, so the widening did not run. ${name} stays as it was; ask again to post another card.`;
  if (answer.kind === 'withdrawn' && answer.returned) return `the inbox's triage sent your-attention card ${card} back before the operator saw it${answer.reason ? `: "${answer.reason}"` : ''}. The widening did not run, and ${name} stays as it was; ask again to post another card.`;
  if (answer.kind === 'withdrawn') return `your-attention card ${card} was closed without an answer, so the widening did not run. ${name} stays as it was; ask again to post another card.`;
  if (answer.kind === 'unverified') return `the approval on your-attention card ${card} did not count, because the card was not the one Bellwether posted, or could not be read back. ${name} stays as it was; ask again to post another card.`;
  if (answer.kind === 'unavailable') return `Bellwether could not watch your-attention card ${card}: ${answer.reason}. ${name} stays as it was.`;
  return `the wait on your-attention card ${card} was cancelled, so the widening did not run. ${name} stays as it was.`;
}

/**
 * What the parent's registry holds about a child on another machine, and the
 * daemon there needs to restart it: where it runs, how it starts, and its
 * session. The parent decides the launch, so a model or provider change is
 * checked on the parent's machine, where the child's record lives.
 */
export interface RelayRestartChild {
  name: string;
  kind: string;
  harness: string;
  paneId: string;
  tabId?: string;
  workspaceId?: string;
  workspaceLabel?: string;
  ownsWorkspace?: boolean;
  cwd?: string;
  depth: number;
  maxDepth?: number;
  reads?: string[];
  /**
   * The directories the operator approved on the card for this restart, so that
   * machine answers Claude Code's question about them Yes. A daemon there that
   * predates the field answers No and says so.
   */
  approvedDirs?: ApprovedDirs;
  /** Whether the parent holds the child by adoption, so a kept pane stays one the person opened (issue #419). */
  adopted?: boolean;
  session: { kind: string; value: string };
  /** The route the child runs on now, whose definition lives on that machine. */
  route?: ChildRoute;
  /** The pi provider and model the child runs on, for a bare start there. */
  model?: { provider: string; id: string };
  /**
   * The model the child's last bare launch named, for a harness that takes a
   * single model flag, so a restart there replays it as a local restart does
   * (issue #883). A field a daemon there predates is left off, and the reply
   * says the restart ran without it.
   */
  bareModel?: string;
  /** What the caller asked to change about the route. That machine resolves it against its own file. */
  change?: { via?: string; model?: string; keyFile?: string; provider?: string };
  /**
   * Every channel entry the parent's launch line names, decided on the
   * machine that holds the child's record and the user's list (issue #561).
   */
  channels?: string[];
  /**
   * That the caller asked this restart to change those entries, so a daemon
   * there that predates them must refuse rather than start the child without
   * the change. A restart that asks for none reaches an older daemon as it
   * always did, and that machine then loses the entries it cannot carry.
   */
  channelsAsked?: boolean;
  /**
   * What the caller asked this restart to add or remove, which the machine
   * that runs the child resolves against its own list and its own installs
   * (issue #574). A daemon there that predates it is refused by name.
   */
  channelChange?: ChannelChange;
  /** Every entry the child's own command line reported, which its machine cannot read from here. */
  reported?: string[];
  /** The machine's label, as the parent names it, for a refusal about an entry there that says whose machine it is. */
  machine?: string;
  /** What that launch decided about them, which the parent's record keeps once the answer says the child came back. */
  channelPlan?: ChannelPlan;
  /** The launch arguments the parent's record will carry after this restart, which that machine launches with (issue #884). */
  argPlan?: ArgPlan;
}

/** The fields of the child's record that a restart on its own machine hands back to the parent's registry. */
export interface RelayRestartRecord {
  paneId: string;
  tabId?: string;
  /** The route the child runs on there now, which that machine's file decided. Absent for a bare start. */
  route?: ChildRoute;
  /** The pi provider and model a bare start there runs on, as the restart chose them. */
  model?: { provider: string; id: string };
  /** The harness model a bare start there ran on, for a harness that takes one flag (issue #883). */
  bareModel?: string;
  /** The routes file that gave the route, so the parent's reply says which machine's definition ran. */
  routeFile?: string;
  workspaceId?: string;
  workspaceLabel?: string;
  ownsWorkspace?: boolean;
  session?: ChildSession;
  lastStatus?: ChildRecord['lastStatus'];
  toolSource?: ChildRecord['toolSource'];
  /** What the launch there decided about the child's channels, absent from a daemon that predates the field (issue #561). */
  channelPlan?: ChannelPlan;
  /** The launch arguments the child starts with there, absent from a daemon that predates the field (issue #884). */
  argPlan?: ArgPlan;
}

/**
 * The answer of the daemon on a child's machine to a relay restart. A refusal
 * changed nothing there. A failure after the old pane closed carries the
 * failure, so the parent's record says the child is gone.
 */
export type RelayRestartAnswer =
  | {
      restarted: true;
      outcome: RestartOutcome;
      record: RelayRestartRecord;
      decisions?: DialogDecision[];
      /**
       * Set by the parent's relay link when that machine predates
       * relay-restart.bareModel: the request went without the recorded model,
       * and the reply says so (issue #883).
       */
      omittedModel?: string;
    }
  | {
      restarted: false;
      reason: string;
      failure?: RestartFailure;
      decisions?: DialogDecision[];
      /**
       * That machine could not say what the restart left, so it answers
       * nothing about it: the parent keeps the doubt, and asks again on its
       * next connection (issue #366).
       */
      unknown?: true;
    };

/** What a parent's daemon sends to restart a child on another machine. */
export interface RelayRestartAsk {
  parentId: string;
  childId: string;
  child: RelayRestartChild;
  /** The machine's label, as the parent names it, so a refusal there can say whose routes file answered. */
  machine?: string;
  waitTimeoutMs?: number;
  /** Names the request, so the far daemon keeps its answer in the relay outbox too (issue #211). */
  requestId?: string;
}

/** Ask the daemon on a child's machine to restart the child there, over the relay. */
export type RelayRestart = (host: string, ask: RelayRestartAsk) => Promise<RelayRestartAnswer>;

/**
 * What a child on another machine asks for when it restarts itself (issue
 * #880): what a local self-restart keeps on its request, which the parent's
 * daemon writes on the child's record for the act to run.
 */
export interface SelfRestartAsk {
  via?: string;
  model?: string;
  keyFile?: string;
  provider?: string;
  addChannels?: string[];
  removeChannels?: string[];
  addArgs?: string[];
  removeArgs?: string[];
  /** The child's own command line there, as its adapter read it, for the judge of a widening (issue #884). */
  argv?: string[];
  /** The words the session reads once it comes back, or false for none. Absent, the act sends the default. */
  nudge?: string | false;
}

/** The change of launch a far child's request asks for, or undefined when it asks for none. */
function selfRestartChange(ask: SelfRestartAsk): ChildRecord['restartRoute'] | undefined {
  const channels: ChannelChange | undefined = ask.addChannels || ask.removeChannels ? { ...(ask.addChannels ? { add: ask.addChannels } : {}), ...(ask.removeChannels ? { remove: ask.removeChannels } : {}) } : undefined;
  const args: ArgChange | undefined = ask.addArgs || ask.removeArgs ? { ...(ask.addArgs ? { add: ask.addArgs } : {}), ...(ask.removeArgs ? { remove: ask.removeArgs } : {}) } : undefined;
  if (ask.via === undefined && ask.model === undefined && ask.keyFile === undefined && ask.provider === undefined && !channels && !args) return undefined;
  return { ...(ask.via !== undefined ? { via: ask.via } : {}), ...(ask.model !== undefined ? { model: ask.model } : {}), ...(ask.keyFile !== undefined ? { keyFile: ask.keyFile } : {}), ...(ask.provider !== undefined ? { provider: ask.provider } : {}), ...(channels ? { channels } : {}), ...(args ? { args } : {}) };
}

/**
 * What a parent's daemon asks about a restart whose answer it never heard
 * (issue #366): whether that very request left the session running anywhere on
 * that machine. The far daemon decides from the answer it kept, or, when a
 * restart of its own stopped the daemon before it kept one, from the panes
 * its herdr shows. The fields the parent's record holds travel with it,
 * because that machine's herdr answers with a pane and not with a record.
 */
export interface RelayRestartAgainAsk {
  parentId: string;
  childId: string;
  /** The request whose answer was lost, as the parent's daemon named it. */
  requestId: string;
  name: string;
  kind: string;
  harness: string;
  /** The session the restart was resuming, which is the thread that finds it in a pane. */
  session: ChildSession;
  /** The pane the restart closed: the one the session ran in before it. */
  oldPane: string;
  oldTab?: string;
  /** Where the parent's record put the child, so a pane herdr shows keeps the workspace it had. */
  workspaceId?: string;
  workspaceLabel?: string;
  ownsWorkspace?: boolean;
  /** The machine's label, as the parent names it, for a refusal that says whose herdr answered. */
  machine?: string;
}

/** Ask the daemon on a child's machine what became of a restart whose answer was lost. */
export type RelayRestartAgain = (host: string, ask: RelayRestartAgainAsk) => Promise<RelayRestartAnswer>;

/**
 * Restart a child on another machine, from its parent's daemon (issue #190).
 * The daemon there holds the child's pane, its herdr and its start files, so
 * it does the act, as this daemon does for a child here, and answers with the
 * new pane. This daemon's record marks the old pane as closing first, so its
 * watcher reads the close there as part of the restart, and takes the new
 * pane from the answer. A refusal there puts the record back as it was. A
 * connection that ends after the request went out leaves the record in doubt,
 * never claiming an outcome, until the far side's kept answer arrives.
 */
async function restartRemoteChild(parent: ParentRecord, child: ChildRecord, session: HarnessSession, change: RouteChange, hooks: RestartHooks, options: RestartOptions): Promise<RestartOutcome> {
  const host = hostOf(child);
  const refused = (reason: string): RestartRefused => new RestartRefused(`${child.name} runs on machine ${host}, and it was not restarted: ${reason}`);
  if (!hooks.relay) throw refused('this daemon holds no relay connection to that machine, which a restart there goes through.');
  const waitTimeoutMs = options.wait ? (options.waitTimeoutMs ?? hooks.waitTimeoutMs ?? RESTART_WAIT_MS) : undefined;
  const ask: RelayRestartAsk = {
    parentId: parent.id,
    childId: child.id,
    child: {
      name: child.name,
      kind: child.kind,
      harness: child.harness,
      paneId: child.paneId,
      ...(child.tabId ? { tabId: child.tabId } : {}),
      ...(child.workspaceId ? { workspaceId: child.workspaceId } : {}),
      ...(child.workspaceLabel ? { workspaceLabel: child.workspaceLabel } : {}),
      ...(child.ownsWorkspace ? { ownsWorkspace: true } : {}),
      ...(child.cwd ? { cwd: child.cwd } : {}),
      depth: child.depth,
      ...(child.maxDepth === undefined ? {} : { maxDepth: child.maxDepth }),
      ...(child.reads?.length ? { reads: child.reads } : {}),
      ...(heldByAdoption(child) ? { adopted: true } : {}),
      session: { kind: session.kind, value: session.value },
      ...(child.route ? { route: child.route } : {}),
      ...(child.model ? { model: { provider: child.model.provider, id: child.model.id } } : {}),
      ...(child.bareModel ? { bareModel: child.bareModel } : {}),
      change: { via: change.via, model: change.model, keyFile: change.keyFile, provider: change.provider },
      // A relative directory is that machine's to resolve, against the child's folder there.
      ...(approvedDirs(change.args, undefined) ? { approvedDirs: approvedDirs(change.args, undefined) } : {}),
      // Only what the caller asked to change crosses. The list and the plan an
      // earlier launch kept are that machine's to read, because it is where
      // the child runs and where an entry has to be able to load (issue #574).
      ...(change.channels ? { channelChange: change.channels, channelsAsked: true } : {}),
      ...(child.channelPlan ? { channelPlan: child.channelPlan } : {}),
      ...(options.argumentPlan && Object.keys(options.argumentPlan.plan).length ? { argPlan: options.argumentPlan.plan } : {}),
      ...(child.channels?.length ? { reported: child.channels } : {}),
      machine: host,
    },
    machine: host,
    ...(waitTimeoutMs === undefined ? {} : { waitTimeoutMs }),
  };
  const oldPane = child.paneId;
  const oldTab = child.tabId;
  const held = { startingUntil: child.startingUntil };
  const restore = (): void => {
    updateChild(parent.id, child.id, (entry) => {
      paneClosed(entry);
      if (held.startingUntil) holdEvents(entry, held.startingUntil);
      else releaseEvents(entry);
    });
  };
  // The hold covers the wait for a turn there, the startup dialogs and the start.
  const holdMs = (waitTimeoutMs ?? 0) + Math.max(STARTUP_HOLD_MS, (hooks.startupTimeoutMs ?? STARTUP_TIMEOUT_MS) + 15_000);
  // The record keeps naming the old pane, marked as closing, so the watcher
  // reads the close there as part of the restart, and a record left by a
  // daemon that stops mid-restart names a real pane (issue #211). The mark
  // outlasts the relay's own bound on the answer.
  updateChild(parent.id, child.id, (entry) => {
    closingPane(entry, { pane: oldPane, ...(oldTab ? { tab: oldTab } : {}), until: new Date(Date.now() + holdMs + 2 * STARTUP_TIMEOUT_MS + CLOSING_HOLD_MS).toISOString() });
    holdEvents(entry, new Date(Date.now() + holdMs).toISOString());
  });
  const requestId = `rs-${crypto.randomBytes(8).toString('hex')}`;
  let answer: RelayRestartAnswer;
  try {
    answer = await hooks.relay(host, { ...ask, requestId });
  } catch (error) {
    const message = (error as Error).message;
    if (!(error instanceof RelayAnswerLost)) {
      // The request never went out, so nothing there changed.
      restore();
      throw refused(message);
    }
    // The request went out and its answer did not come back. The far side may
    // have closed the old pane and started the session in a new one, so the
    // record claims neither until that side's kept answer arrives.
    const doubt: RestartInDoubt = { host, requestId, at: new Date().toISOString(), oldPane, ...(oldTab ? { oldTab } : {}), error: message, launch: requestedLaunch(child, change, child.channelPlan) };
    updateChild(parent.id, child.id, (entry) => {
      paneClosed(entry);
      releaseEvents(entry);
      answerLost(entry, doubt);
    });
    hooks.log?.(`restart ${child.name} on machine ${host}: the answer was lost with the connection, so the outcome is unknown until ${host} hands over its kept answer: ${message}`);
    logRestart({ outcome: 'unknown', target: 'child', host, parent: parent.id, child: child.id, name: child.name, oldPane, session: session.value, requestId, error: message });
    throw new RestartRefused(`${child.name} runs on machine ${host}, and the connection to ${host} ended after the restart request went out and before its answer came back, so Bellwether does not know whether ${host} restarted it: ${message}. The daemon on ${host} keeps its answer, and this daemon takes it when the connection returns. Until then the record marks the outcome as unknown.`);
  }
  const settled = settleRemoteRestart(parent.id, child, host, session.value, requestedLaunch(child, change, child.channelPlan), answer, hooks, { undo: restore, refused });
  // The far daemon's act says what the launch line carries, and what the arguments changed is the parent's to say, since it decided them.
  return options.argumentPlan?.words && !settled.argChange ? { ...settled, argChange: options.argumentPlan.words } : settled;
}

/**
 * What a restart on another machine was asked to start the child on. That
 * machine's own file decides the definition, so the record names the route the
 * request asked for, and the answer replaces it with the route that ran.
 */
function requestedLaunch(child: ChildRecord, change: RouteChange, plan?: ChannelPlan): RestartInDoubt['launch'] {
  const via = change.via?.trim();
  const route = via === BARE ? undefined : via ? { name: via, ...(change.model ? { tier: change.model } : {}) } : child.route;
  // The channels the request named, which the record takes once that machine says the child came back.
  const channels = plan ? { channels: { plan } } : {};
  if (route) return { route, ...(change.provider ? { provider: change.provider } : {}), ...channels };
  // A bare start: the pair the change names, the pair the child ran on, or the bare model its last launch named (issue #883).
  const provider = change.provider ?? child.model?.provider;
  const harnessModel = change.model ?? child.model?.id ?? child.bareModel;
  return { ...(provider ? { provider } : {}), ...(harnessModel ? { harnessModel } : {}), ...channels };
}

/**
 * What a restart on another machine says it started the child on. A record
 * from a daemon that predates a route or a model there says nothing about it,
 * so the parent's own reading of the record stands.
 */
function settledLaunch(record: RelayRestartRecord): NextLaunch | undefined {
  if (!record.route && !record.model && !record.bareModel) return undefined;
  return { ...(record.route ? { route: record.route } : {}), ...(record.model ? { harnessModel: record.model.id, provider: record.model.provider } : record.bareModel ? { harnessModel: record.bareModel } : {}) };
}

/**
 * Put a far daemon's answer to a restart on the parent's record: the new pane,
 * the failure after the old pane closed, or the refusal that changed nothing
 * there. It serves the answer to the request and the answer kept in the relay
 * outbox after a lost connection alike (issue #211).
 */
function settleRemoteRestart(parentId: string, child: ChildRecord, host: string, sessionValue: string, launch: RestartInDoubt['launch'], answer: RelayRestartAnswer, hooks: RestartHooks, how: { undo: () => void; refused: (reason: string) => RestartRefused; learned?: boolean }): RestartOutcome {
  const learned = how.learned ? { learned: true } : {};
  if (answer.decisions?.length) recordDecisions(parentId, child.id, answer.decisions);
  if (!answer.restarted) {
    if (!answer.failure) {
      how.undo();
      if (how.learned) logRestart({ outcome: 'refused', target: 'child', host, parent: parentId, child: child.id, name: child.name, session: sessionValue, error: answer.reason, ...learned });
      throw how.refused(answer.reason);
    }
    const failure = answer.failure;
    updateChild(parentId, child.id, (entry) => {
      doubtSettled(entry);
      markRestartFailed(entry, failure);
    });
    hooks.log?.(`restart ${child.name} on machine ${host} failed after closing ${failure.oldPane}: ${failure.error}`);
    logRestart({ outcome: 'failed', target: 'child', host, parent: parentId, child: child.id, name: child.name, oldPane: failure.oldPane, session: sessionValue, error: failure.error, ...learned });
    throw new RestartRefused(`${child.name} did not come back on machine ${host}: ${failure.error}. Its old pane ${failure.oldPane} there is closed, so it is gone; bring it back with agent_spawn and resume ${sessionValue}.`);
  }
  const { record, outcome } = answer;
  const settled = settledLaunch(record);
  updateChild(parentId, child.id, (entry) => {
    // The far daemon's placement decided the workspace there, as tabLanded does here.
    if (record.workspaceId) tabLanded(entry, record);
    toolsChosen(entry, record.toolSource);
    // A remote child's transcript stays on its own machine's disk.
    const keptPane = record.paneId === child.paneId;
    // The plan that machine's launch decided, or the one this daemon asked for when it predates the field.
    markRestarted(entry, { session: record.session ?? { kind: child.session?.kind ?? 'id', value: sessionValue }, ...(record.lastStatus ? { status: record.lastStatus } : {}), launch, ...(settled ? { settled } : {}), where: { paneId: record.paneId, tabId: record.tabId || undefined }, ...(keptPane && heldByAdoption(child) ? { staysAdopted: true } : {}), ...(record.channelPlan || launch.channels?.plan ? { channels: record.channelPlan ?? launch.channels?.plan ?? {} } : {}), ...(record.argPlan ? { argPlan: record.argPlan } : {}) });
  });
  hooks.reset?.(child.id);
  hooks.log?.(`restart ${child.name} on machine ${host}: closed ${outcome.oldPane}, opened ${outcome.newPane} on session ${sessionValue}${how.learned ? ', learned from the answer kept there' : ''}`);
  logRestart({ outcome: 'restarted', target: 'child', host, parent: parentId, child: child.id, name: child.name, oldPane: outcome.oldPane, newPane: outcome.newPane, ...(outcome.newTab ? { newTab: outcome.newTab } : {}), session: sessionValue, ...(outcome.sessionReported === false ? { sessionReported: false } : { sessionMatched: outcome.sessionMatched }), ...(outcome.waitedMs !== undefined ? { waitedMs: outcome.waitedMs } : {}), ...learned });
  const note = routeSource(record.route, record.routeFile ? { machine: host, file: record.routeFile } : undefined);
  // A daemon there that predates the bare model ran the restart without it, and the record keeps the model it had.
  const modelNote = answer.omittedModel ? `The restart ran without the recorded model ${answer.omittedModel}, because machine ${host} runs Bellwether that predates relay-restart.bareModel, which came with bellwether 0.1.44. Update @elecnix/bellwether on machine ${host}; the record keeps ${answer.omittedModel} for the next restart.` : undefined;
  return { ...outcome, target: 'child', id: child.id, name: child.name, host, route: routeMove(child.route, launch), ...(note ? { routeNote: note } : {}), ...(modelNote ? { modelNote } : {}) };
}

/**
 * The answer a far daemon kept in its relay outbox for a restart whose
 * answer was lost with the connection (issue #211). It settles the record
 * only while the record is in doubt about that very request: an answer that
 * already came back on the request, or one for an older request, changes
 * nothing. Returns what it did, for the daemon's log.
 */
export function learnRelayRestart(parentId: string, childId: string, host: string, requestId: string, answer: RelayRestartAnswer, hooks: RestartHooks = {}): string {
  const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
  const doubt = child?.restartInDoubt;
  if (!child || !doubt || doubt.requestId !== requestId || doubt.host !== host) return `the answer of restart ${requestId} of child ${childId} from machine ${host} was already settled`;
  const undo = (): void => {
    updateChild(parentId, childId, (entry) => {
      doubtSettled(entry);
    });
  };
  const refused = (reason: string): RestartRefused => new RestartRefused(reason);
  try {
    const outcome = settleRemoteRestart(parentId, child, host, child.session?.value ?? '', doubt.launch, answer, hooks, { undo, refused, learned: true });
    return `child ${childId} came back on machine ${host} in pane ${outcome.newPane}, as the answer kept there says`;
  } catch (error) {
    return `child ${childId} on machine ${host}: ${(error as Error).message}`;
  }
}

/**
 * Settle a restart on another machine whose answer never came back and whose
 * answer that machine never kept (issue #366). The relay there is up again, so
 * this daemon asks it about that very request. The far daemon answers from the
 * answer it kept, or, when it stopped mid-act and kept none, from the panes it
 * shows now. A daemon that predates the question answers `unknown_type`, and
 * the doubt stays as it was, because asking that machine to act again could
 * start the session twice.
 */
export async function settleRestartDoubt(parentId: string, childId: string, host: string, again: RelayRestartAgain, hooks: RestartHooks = {}): Promise<string> {
  const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
  const doubt = child?.restartInDoubt;
  if (!child || !doubt || doubt.host !== host) return `child ${childId} is no longer in doubt about machine ${host}`;
  const ask: RelayRestartAgainAsk = {
    parentId,
    childId,
    requestId: doubt.requestId,
    name: child.name,
    kind: child.kind,
    harness: child.harness,
    session: { kind: child.session?.kind ?? 'id', value: child.session?.value ?? '' },
    oldPane: doubt.oldPane,
    ...(doubt.oldTab ? { oldTab: doubt.oldTab } : {}),
    ...(child.workspaceId ? { workspaceId: child.workspaceId } : {}),
    ...(child.workspaceLabel ? { workspaceLabel: child.workspaceLabel } : {}),
    ...(child.ownsWorkspace ? { ownsWorkspace: true } : {}),
  };
  let answer: RelayRestartAnswer;
  try {
    answer = await again(host, ask);
  } catch (error) {
    return `child ${childId} on machine ${host}: ${error instanceof RelayAnswerLost ? 'the answer was lost again; asked on the next connection' : (error as Error).message}`;
  }
  if (answer.restarted === false && answer.unknown) return `child ${childId} on machine ${host}: ${answer.reason}; the doubt stays until the next connection`;
  return learnRelayRestart(parentId, childId, host, doubt.requestId, answer, hooks);
}

/**
 * What a restart whose answer was never kept left on the child's machine,
 * judged from the panes herdr shows there (issue #366). A daemon that stopped
 * between closing the old pane and keeping its answer leaves one of three
 * states: the session in a new pane, the session in no pane, or the old pane
 * still holding it because the act never reached the close.
 */
export async function restartFromPanes(client: HerdrClient, ask: RelayRestartAgainAsk): Promise<RelayRestartAnswer> {
  let agents: HerdrPane[];
  try {
    agents = await client.agentList();
  } catch (error) {
    return { restarted: false, unknown: true, reason: `herdr on that machine could not list its agents, so nothing there can say where session ${ask.session.value} runs: ${(error as Error).message}` };
  }
  const session: ChildSession = { kind: ask.session.kind === 'path' ? 'path' : 'id', value: ask.session.value };
  const holder = agents.find((pane) => sameSession(pane.agentSessionId, ask.session.value));
  if (!holder) {
    const error = `the daemon there stopped between closing pane ${ask.oldPane} and starting the session again, so it kept no answer, and no pane on that machine holds session ${ask.session.value}`;
    const failure: RestartFailure = { at: new Date().toISOString(), oldPane: ask.oldPane, ...(ask.workspaceId ? { workspaceId: ask.workspaceId } : {}), session: ask.session.value, error, reopen: `agent_spawn and resume ${ask.session.value}` };
    return { restarted: false, reason: error, failure };
  }
  if (holder.paneId === ask.oldPane) return { restarted: false, reason: `pane ${ask.oldPane} on that machine still holds session ${ask.session.value}, so the restart never closed it and nothing there changed` };
  // The restarted session runs in a pane the act opened, so the answer is the one that act would have given.
  const record: RelayRestartRecord = {
    paneId: holder.paneId,
    ...(holder.tabId ? { tabId: holder.tabId } : {}),
    ...(holder.workspaceId ? { workspaceId: holder.workspaceId } : {}),
    ...(ask.ownsWorkspace && holder.workspaceId ? { ownsWorkspace: true } : {}),
    session,
    ...(holder.agentStatus && holder.agentStatus !== 'unknown' ? { lastStatus: holder.agentStatus } : {}),
  };
  const outcome: RestartOutcome = {
    target: 'child',
    id: ask.childId,
    name: ask.name,
    oldPane: ask.oldPane,
    newPane: holder.paneId,
    ...(holder.tabId ? { newTab: holder.tabId } : {}),
    ...(holder.workspaceId ? { workspaceId: holder.workspaceId } : {}),
    session: ask.session.value,
    kind: ask.kind,
    command: `resume ${ask.session.value}`,
    sessionMatched: true,
  };
  return { restarted: true, outcome, record };
}

/** What the daemon on a child's machine needs to answer a question about a restart there. */
export interface FarRestartAgainOptions {
  /** The herdr session the parent reaches this machine through. Absent or `default`, the socket herdr itself would pick. */
  herdrSession?: string;
  /** A herdr client for a socket, which tests replace. */
  connect?: (socketPath: string) => HerdrClient;
  /** The restart of that request this machine runs now, so a question about it waits for that act's answer. */
  running?: (requestId: string) => Promise<RelayRestartAnswer> | undefined;
  /** The answer this machine kept in its relay outbox for that request, while it waits there. */
  kept?: (requestId: string) => RelayRestartAnswer | undefined;
}

/**
 * The daemon on a child's machine answers a parent's question about a restart
 * it asked for and never heard the outcome of (issue #366). The answer it kept
 * settles it; so does the act still running here. A restart this daemon stopped
 * in the middle of kept nothing, so the panes herdr shows now decide, which is
 * exactly what the act left behind. This machine changes nothing either way.
 */
export async function restartAgainForRelay(ask: RelayRestartAgainAsk, options: FarRestartAgainOptions = {}): Promise<RelayRestartAnswer> {
  const kept = options.kept?.(ask.requestId);
  if (kept) return kept;
  const running = options.running?.(ask.requestId);
  if (running) return running;
  const relay = readRelayRecord(ask.childId);
  if (!relay || relay.parentId !== ask.parentId) return { restarted: false, unknown: true, reason: `that machine holds no running child ${ask.childId} for parent ${ask.parentId}, so it cannot say what the restart of ${ask.name} left` };
  const socketPath = options.herdrSession && options.herdrSession !== 'default' ? resolveSocketPath({ session: options.herdrSession }) : resolveSocketPath();
  if (!fs.existsSync(socketPath)) return { restarted: false, unknown: true, reason: `no herdr answers on that machine at ${socketPath}, so nothing there can say where session ${ask.session.value} runs` };
  const client = options.connect?.(socketPath) ?? new HerdrClient({ socketPath });
  return restartFromPanes(client, ask);
}

/** What a far daemon needs to restart a child here for a parent on another machine. */
export interface FarRestartOptions {
  /** The machine's label, as the parent names it, for a refusal that says whose routes file answered. */
  machine?: string;
  /** The herdr session the parent reaches this machine through. Absent or `default`, the socket herdr itself would pick. */
  herdrSession?: string;
  waitTimeoutMs?: number;
  /** Hooks for the act: waits, startup timing and the log. */
  hooks?: RestartHooks;
  /** A herdr client for a socket, which tests replace. */
  connect?: (socketPath: string) => HerdrClient;
}

/**
 * The daemon on a child's machine restarts the child for its parent on
 * another machine (issue #190): the same act as a restart here, against this
 * machine's herdr, with the child's start files written here as
 * `bellwether relay-register` wrote them. It refuses, and changes nothing,
 * when this machine holds no relay record of the child for that parent, when
 * the child's session is not on this machine, and when no herdr answers here.
 */
export async function restartForRelay(parentId: string, childId: string, wanted: RelayRestartChild, options: FarRestartOptions = {}): Promise<RelayRestartAnswer> {
  const relay = readRelayRecord(childId);
  if (!relay || relay.parentId !== parentId || relay.retiredAt) return { restarted: false, reason: `that machine holds no running child ${childId} for parent ${parentId}.` };
  const entry = harnessFor(wanted.kind);
  if (!entry) return { restarted: false, reason: `that machine's Bellwether knows no ${wanted.kind} harness, so it cannot start the child again.` };
  const cwd = wanted.cwd ?? relay.cwd;
  const found = entry.conversation.locate(wanted.session.value, cwd);
  if (!found.path) return { restarted: false, reason: `session ${wanted.session.value} is not on that machine: ${found.missing ?? 'its harness keeps no file for it there'}` };
  const socketPath = options.herdrSession && options.herdrSession !== 'default' ? resolveSocketPath({ session: options.herdrSession }) : resolveSocketPath();
  if (!fs.existsSync(socketPath)) return { restarted: false, reason: `no herdr answers on that machine at ${socketPath}, so nothing there can close the child's pane or open its new tab.` };
  const client = options.connect?.(socketPath) ?? new HerdrClient({ socketPath });
  try {
    await client.request('agent.list', {});
  } catch (error) {
    return { restarted: false, reason: `no herdr answers on that machine at ${socketPath}, so nothing there can close the child's pane or open its new tab: ${(error as Error).message}` };
  }

  const at = new Date().toISOString();
  const session: HarnessSession = { value: wanted.session.value, kind: wanted.session.kind === 'path' ? 'path' : 'id' };
  // The child as this machine runs it: here, under the parent's child id.
  let held: ChildRecord = {
    id: childId,
    name: wanted.name,
    kind: wanted.kind,
    harness: wanted.harness,
    ...firstRun({ paneId: wanted.paneId, tabId: wanted.tabId || undefined, host: LOCAL_HOST, cwd: cwd || undefined, session: { kind: session.kind, value: session.value } }),
    // The parent's record of the child decided its workspace, so the far restart keeps it.
    ...firstPlacement({ at: relay.registeredAt, workspaceId: wanted.workspaceId, workspaceLabel: wanted.workspaceLabel, ownsWorkspace: wanted.ownsWorkspace }),
    // An adopted child keeps that standing here too, so the act quits its
    // harness and never closes the pane a person opened (issue #419).
    ...acquired(wanted.adopted ? 'adopt' : 'spawn'),
    ...firstTurn({ at }),
    depth: wanted.depth,
    ...(wanted.maxDepth === undefined ? {} : { maxDepth: wanted.maxDepth }),
    ...(wanted.reads?.length ? { reads: wanted.reads } : {}),
    // The model the parent's record keeps for a bare start runs here again, as a local restart replays it (issue #883).
    ...(wanted.bareModel ? { bareModel: wanted.bareModel } : {}),
    // The launch arguments the parent's daemon decided, which this launch carries again (issue #884).
    ...(wanted.argPlan ? { argPlan: wanted.argPlan } : {}),
  };
  const decisions: DialogDecision[] = [];
  // The parent's registry is on its own machine. The act reads only its id, for the child's environment.
  const parent: ParentRecord = emptyParent(wanted.harness as Harness, parentId, cwd ?? '', { id: parentId, host: 'another machine', depth: Math.max(0, wanted.depth - 1), updatedAt: at });
  // The route resolves here, against this machine's own file, exactly as a
  // spawn's does: only a name crossed the relay, and the launcher that runs is
  // the one an operator installed on this machine. A refusal here changes
  // nothing: no pane has closed yet.
  let launch: NextLaunch;
  try {
    launch = nextLaunch({ ...held, route: wanted.route, ...(wanted.model ? { model: { ...wanted.model, source: 'caller' as const } } : {}) }, wanted.change ?? {}, 'restarted', options.machine);
  } catch (error) {
    // The parent's refusal opens with the child and the machine, so this one answers with the clause that follows.
    const reason = (error as Error).message.replace(new RegExp(`^${wanted.name} was not restarted: `), '');
    return { restarted: false, reason };
  }

  const store: RestartStore = {
    parent,
    update: (change) => {
      const next = structuredClone(held);
      change(next);
      held = next;
    },
    decisions: (list) => void decisions.push(...list),
    // The files relay-register wrote at the spawn, written again here, so the
    // new tab gets this machine's paths and variables.
    startFiles: async (child) => farChildFiles(child, routeSettings(launch.config, launch.route, child.kind)),
  };
  const hooks = options.hooks ?? {};
  // The channels resolve here, on the machine that runs the child, as a route
  // does (issue #574): this machine's list, each name the caller gave, and an
  // install check for each entry an earlier launch added. A request from a
  // daemon that decided the line itself, from before this rule, carries the
  // entries it named in `channels`, and they go on the line as it sent them.
  const machine = wanted.machine ?? options.machine ?? 'this machine';
  let decided: ChannelOutcome | undefined;
  if (wanted.channels) {
    decided = { channels: wanted.channels, plan: wanted.channelPlan ?? {}, added: [], removed: [] };
  } else {
    try {
      const listed = launchList(wanted.kind);
      decided = launchChannels({ kind: wanted.kind, machine, plan: wanted.channelPlan, list: listed.list, config: listed.config, ...(wanted.channelChange ? { change: wanted.channelChange } : {}), ...(wanted.reported?.length ? { reported: wanted.reported } : {}), ...(cwd ? { cwd } : {}) });
    } catch (error) {
      if (error instanceof ChannelRefused) return { restarted: false, reason: error.message };
      throw error;
    }
  }
  try {
    const outcome = await withChildLock(childId, `${wanted.name} (child ${childId})`, `restart of ${wanted.name} for a parent on another machine`, () =>
      restartInPlace(client, store, held, session, launch, hooks, { wait: options.waitTimeoutMs !== undefined, ...(options.waitTimeoutMs === undefined ? {} : { waitTimeoutMs: options.waitTimeoutMs }), ...(decided ? { channels: decided } : {}), ...(wanted.approvedDirs ? { approvedDirs: { ...wanted.approvedDirs, ...(cwd ? { cwd } : {}) } } : {}) }), undefined, undefined, { action: 'restarted' });
    const record: RelayRestartRecord = {
      paneId: held.paneId,
      ...(held.route ? { route: held.route } : {}),
      ...(held.route && launch.from ? { routeFile: launch.from.file } : {}),
      ...(held.model ? { model: { provider: held.model.provider, id: held.model.id } } : {}),
      ...(held.bareModel ? { bareModel: held.bareModel } : {}),
      ...(held.tabId ? { tabId: held.tabId } : {}),
      ...(held.workspaceId ? { workspaceId: held.workspaceId } : {}),
      ...(held.workspaceLabel ? { workspaceLabel: held.workspaceLabel } : {}),
      ...(held.ownsWorkspace ? { ownsWorkspace: true } : {}),
      ...(held.session ? { session: held.session } : {}),
      lastStatus: held.lastStatus,
      ...(held.toolSource ? { toolSource: held.toolSource } : {}),
      ...(held.channelPlan ? { channelPlan: held.channelPlan } : {}),
      ...(held.argPlan ? { argPlan: held.argPlan } : {}),
    };
    return { restarted: true, outcome, record, ...(decisions.length ? { decisions } : {}) };
  } catch (error) {
    if (!(error instanceof RestartRefused) && !(error instanceof ChildBusyError)) throw error;
    return { restarted: false, reason: error.message, ...(held.restartFailed ? { failure: held.restartFailed } : {}), ...(decisions.length ? { decisions } : {}) };
  }
}

/** The label herdr gives a workspace, or undefined when it lists none under that id. */
async function workspaceLabelOf(client: HerdrClient, workspaceId: string): Promise<string | undefined> {
  const listed = parseWorkspaces(await client.workspaceList().catch(() => [] as Record<string, unknown>[]));
  return listed.find((entry) => entry.id === workspaceId)?.label || undefined;
}

/** The label herdr gives one tab, which a restart gives the tab it opens in that tab's place. */
async function tabLabelOf(client: HerdrClient, tabId: string | undefined, workspaceId: string | undefined): Promise<string | undefined> {
  if (!tabId || !workspaceId) return undefined;
  const tabs = await client.tabList(workspaceId).catch(() => [] as Record<string, unknown>[]);
  const label = tabs.find((entry) => entry['tab_id'] === tabId)?.['label'];
  return typeof label === 'string' && label.length ? label : undefined;
}

/**
 * The label a restarted session's tab carries: what the caller named, then the
 * label of the pane and of the tab it ran in, then the record's, then the name
 * the harness gave the agent, then a name this session's own folder and id
 * make. The harness kind never names a tab: a restart that found nothing else
 * wrote `claude-code` on the record, and every restart after it kept that.
 */
function sessionLabel(record: ParentRecord, named: { caller?: string | undefined; pane?: HerdrPane | undefined; tab?: string | undefined }): string {
  for (const candidate of [named.caller, named.pane?.label, named.tab, record.label, record.agentName, named.pane?.name]) {
    if (!candidate) continue;
    if (candidate === holderSessionOf(record)?.harness || harnessNamed(candidate)) continue;
    return candidate;
  }
  return fallbackSessionLabel(record);
}

/** The label a session has when nothing names it: its folder and the end of its id. */
function fallbackSessionLabel(record: ParentRecord): string {
  // Two sessions started a second apart share the front of a time-ordered id, so the label takes its end.
  const holder = sessionToRestart(record);
  const id = path.basename(holder.session, '.jsonl');
  return `${path.basename(record.cwd) || holder.harness}-${id.slice(-6)}`;
}

/**
 * Open the tab a restarted session runs in. When herdr no longer knows the
 * workspace, the session gets a new one under the old label: a session that
 * comes back somewhere is worth more than a tidy layout (issue #185).
 */
async function openRestartTab(client: HerdrClient, placement: WorkspacePlacement, tab: TabRequest, label: string): Promise<ChildTab> {
  const opened = await openReturnTab(client, placement, tab, label);
  if (!opened.paneId) {
    await undoChildTab(client, opened);
    throw new Error('herdr created no pane for the restarted tab');
  }
  return opened;
}

/**
 * The `bellwether doctor` lines for each restart that closed a session's pane
 * and did not bring the session back, newest first. Each names the session,
 * the pane it last ran in, the error and how to bring it back.
 */
export function restartFailureLines(parents: ParentRecord[]): string[] {
  const found: { at: string; line: string }[] = [];
  const where = (failure: RestartFailure): string => `last pane ${failure.oldPane || '(none)'}${failure.workspaceId ? ` in workspace ${failure.workspaceId}` : ''}`;
  for (const parent of parents) {
    const own = parent.restartFailed;
    if (own) found.push({ at: own.at, line: `fail  restart: session ${parent.id} (${holderOf(parent).kind === 'session' ? sessionToRestart(parent).harness : 'workflow'}, ${where(own)}) did not come back at ${own.at}: ${own.error}. Bring it back with ${own.reopen}.` });
    for (const child of parent.children) {
      const failure = child.restartFailed;
      if (failure) found.push({ at: failure.at, line: `fail  restart: ${child.name} (child ${child.id} of ${parent.id}, ${where(failure)}) did not come back at ${failure.at}: ${failure.error}. Bring it back with ${failure.reopen}.` });
    }
  }
  return found.sort((a, b) => b.at.localeCompare(a.at)).map((entry) => entry.line);
}

/**
 * The `bellwether doctor` lines for each pending self-restart, saying what it
 * waits for, and for each one that gave up, saying what held it (issue #188),
 * and for each restart on another machine whose answer was lost (issue #211).
 */
export function restartWaitLines(parents: ParentRecord[]): string[] {
  // A request in flight, with its bound and owner, is src/core/requests.ts's line. This one says why a request ended without running.
  const stallLine = (who: string, stall: RestartStall): string =>
    stall.unconnected ? `warn  restart: ${who} is not restarted yet, since ${stall.at}: ${stall.reason.split('\n')[0]}` : `warn  restart: ${who} gave up ${stall.requestedAt ? `the restart it requested at ${stall.requestedAt}${stall.paneId ? ` on pane ${stall.paneId}` : ''}, at ${stall.at}` : `a restart at ${stall.at}`}: ${stall.reason}`;
  const lines: string[] = [];
  for (const parent of parents) {
    if (restartPhase(parent) === 'stalled' && parent.restartStalled) lines.push(stallLine(`session ${parent.id}`, parent.restartStalled));
    for (const child of parent.children) {
      if (restartPhase(child) === 'stalled' && child.restartStalled) lines.push(stallLine(`${child.name} (child ${child.id} of ${parent.id})`, child.restartStalled));
    }
  }
  return lines;
}

/** The text of the event a child's parent receives about a restart that left the child gone. */
export function restartFailureText(child: Pick<ChildRecord, 'name' | 'id'>, failure: RestartFailure): string {
  const left = failure.pane === 'open' ? `Pane ${failure.oldPane || '(none)'} is open with no harness in it` : `Its last pane ${failure.oldPane || '(none)'} is closed, so it is gone`;
  return `${child.name} (child ${child.id}) did not come back from a restart at ${failure.at}: ${failure.error}. ${left}; bring it back with ${failure.reopen}.`;
}

/** The record's route and model after a start, which a later restart or resume replays. */
function applyLaunch(entry: ChildRecord, launch: NextLaunch, change: RouteChange = {}): void {
  recordLaunch(entry, launch, change);
}

/**
 * What became of the pane a failed start left, in the words a refusal uses.
 * A pane the harness left to another program is still there, and saying it
 * closed sends a person looking for a pane they can see (issue #516).
 */
function paneAfterFailedStart(quit: QuitResult | undefined, inPlace: boolean, oldPane: string): string {
  if (inPlace) return `Pane ${oldPane} is open at its shell, so`;
  if (quit?.ended === 'pane-gone') return `Its old pane ${oldPane} closed with its harness, so`;
  if (quit?.ended === 'no-prompt') return `Pane ${oldPane} is open with another program in the foreground and no harness in it, so`;
  if (quit?.ended === 'not-reusable') return `Pane ${oldPane} is open as it was, so`;
  return oldPane ? `Its old pane ${oldPane} is closed, so it is gone;` : 'It had no pane, so';
}

/** What the reply names as the command: the harness's resume flag, behind the route's launcher when there is one. */
function commandWords(kind: string, resume: string[], launch: NextLaunch): string {
  if (!launch.route || !launch.config) return resume.join(' ');
  return launchLine(routeLaunch(launch.config, launch.route, kind, resume));
}

/** A sentence for a route that changed, or undefined when it did not. */
function routeMove(before: ChildRoute | undefined, launch: NextLaunch): string | undefined {
  const from = routeLabel(before);
  const to = routeLabel(launch.route);
  return from === to ? undefined : `It moved from route ${from} to ${to}, on the same session.`;
}

/**
 * The launch a restart of a parent session starts it on, decided before its
 * pane closes so a refused route leaves the session running. A parent carries
 * its route and model under the same names a child does, so the same rules
 * apply: no `via` keeps the route, `via: none` leaves it, and a model named
 * with no route is the harness's own.
 */
function parentLaunch(record: ParentRecord, change: RouteChange): NextLaunch {
  const kind = parentSessionPlan(record).kind;
  return nextLaunch(
    {
      name: `session ${record.id}`,
      kind,
      ...(record.route ? { route: record.route } : {}),
      ...(record.model ? { model: { provider: record.model.provider, id: record.model.id } } : {}),
      ...(record.bareModel ? { bareModel: record.bareModel } : {}),
    },
    change,
    'restarted',
  );
}

/**
 * The channels a parent session's restart loads: every entry its own command
 * line reported, the user's list, and the entries a restart added or removed,
 * with Bellwether's own plugin when it reports none, which is what a parent
 * restart carried before (issues #517, #561).
 */
function parentChannels(record: ParentRecord, change: RouteChange | undefined): ChannelOutcome {
  try {
    const listed = launchList(parentSessionPlan(record).kind);
    return launchChannels({ kind: parentSessionPlan(record).kind, parent: true, plan: record.channelPlan, reported: record.channels, list: listed.list, config: listed.config, ...(change?.channels ? { change: change.channels } : {}), ...(record.cwd ? { cwd: record.cwd } : {}) });
  } catch (error) {
    if (error instanceof ChannelRefused) throw new RestartRefused(`This session was not restarted: ${error.message}`);
    throw error;
  }
}

/**
 * The arguments a parent session starts with: its model, every channel its
 * launch names, and the session it resumes. A harness whose launch takes no
 * channel gets none.
 */
function parentArgs(record: ParentRecord, launch: NextLaunch, resume: string[], launched?: ChannelOutcome, extra: string[] = []): string[] {
  const entry = requireHarness(parentSessionPlan(record).kind);
  const channels = (launched ?? parentChannels(record, undefined)).channels;
  return entry.launchArgs({ model: launch.harnessModel, provider: launch.provider, ...(extra.length ? { extra } : {}), resume, files: {}, ...(channels.length ? { channels } : {}) });
}

/**
 * What a restart changed about how a session starts, as the words that
 * session reads once: the model or route it ran on before, and the one it
 * runs on now. Undefined when the launch did not change, or when the record
 * and the harness's own transcript say nothing about what it ran on.
 */
function launchNotice(record: ParentRecord, launch: NextLaunch): string | undefined {
  const before = record.route
    ? `route ${record.route.name}${record.route.tier ? ` at tier ${record.route.tier}` : ''}`
    : record.bareModel
      ? `a bare start with --model ${record.bareModel}`
      : record.model
        ? `${record.model.id} of provider ${record.model.provider}`
        : undefined;
  const after = launch.route
    ? `route ${launch.route.name}${launch.route.tier ? ` at tier ${launch.route.tier}` : ''}`
    : launch.harnessModel
      ? `a bare start with --model ${launch.harnessModel}`
      : 'a bare start with no model flag';
  if (before === after) return undefined;
  // A session Bellwether did not start carries no route, and its harness
  // resumes it on the model its own file saved. The transcript names that
  // model, so the notice says what changed rather than only what is.
  const ran = before ?? lastTurnModel(record);
  if (!ran) return undefined;
  return `Bellwether restarted this session on a different launch: it ran on ${ran}, and it now runs on ${after}. A harness resumes a session on the model its own file saved unless its launch says otherwise, which is why a restart that leaves a route names a model of its own. Its conversation, its children and its record are unchanged.`;
}

/** The model a session's own transcript says its last turn ran on, or undefined when the transcript does not say. */
function lastTurnModel(record: ParentRecord): string | undefined {
  const plan = parentSessionPlan(record);
  const entry = requireHarness(plan.kind);
  const located = entry.conversation.locate(plan.session, record.cwd);
  if (located.missing || !located.path) return undefined;
  return entry.conversation.lastModel?.(located.path);
}

/** Record the route and model a parent session's restart started it on, as a child's record keeps them. */
function applyParentLaunch(entry: ParentRecord, launch: NextLaunch, change: RouteChange): void {
  recordLaunch(entry, launch, change);
}

/**
 * The notice a restarted session reads once about what its restart changed,
 * or undefined when it has none to read. It goes into the session through its
 * adapter and is never typed, so a session whose adapter takes no message
 * keeps it on the record and is offered it again at its next connection.
 */
export function restartNoticeFor(record: ParentRecord): string | undefined {
  return record.restartNotice && !record.restartNotice.toldAt ? record.restartNotice.text : undefined;
}

/**
 * Mark the notice read by the session, so a later connection is not told again.
 * A session that has read what its restart left no longer needs the failure
 * line `bellwether doctor` prints, so that goes with the notice.
 */
export function restartNoticeTold(parentId: string): void {
  mutateParent(parentId, (parentRecord) => {
    if (parentRecord.restartNotice) parentRecord.restartNotice.toldAt = new Date().toISOString();
    delete parentRecord.restartFailed;
  });
}

/** The sentence a reply or a notice gives the launch a restart chose. */
function launchWords(launch: NextLaunch): string {
  if (launch.route) return `It starts on route ${launch.route.name}${launch.route.tier ? ` at tier ${launch.route.tier}` : ''}.`;
  return launch.harnessModel ? `It starts bare with --model ${launch.harnessModel}.` : 'It starts bare with no model flag.';
}

/** The session a parent record names, and the arguments that reopen it. */
function parentSessionPlan(record: ParentRecord): { kind: string; sessionValue: string; resume: string[]; harness: Harness; session: string } {
  const holder = sessionToRestart(record);
  if (holder.harness === 'claude-code' && holder.session.startsWith('pid-')) {
    throw new RestartRefused(`session ${record.id} holds ${holder.session}, a process marker, so there is no session to resume. A Claude Code session that started without CLAUDE_CODE_SESSION_ID cannot be restarted; start it again by hand.`);
  }
  const kind = holder.harness === 'pi' ? 'pi' : 'claude';
  let sessionValue = holder.session;
  if (holder.harness === 'pi') {
    const file = resolveTranscript('pi', holder.session, record.cwd);
    if (!file) throw new RestartRefused(`session ${record.id} names pi session ${holder.session}, and no session file for it sits under ${path.join(os.homedir(), '.pi', 'agent', 'sessions')}, so pi cannot reopen it.`);
    sessionValue = file;
  }
  const session: HarnessSession = { value: sessionValue, kind: sessionValue.includes('/') ? 'path' : 'id' };
  return { kind, sessionValue, resume: resumeArgs(kind, session), harness: holder.harness, session: holder.session };
}

/**
 * The session a restart reopens. A workflow's record has none, and gets the
 * refusal that names the workflow; a session's record without its session id
 * has nothing to resume.
 */
function sessionToRestart(record: ParentRecord): SessionHolder {
  try {
    return requireSession(record, 'agent_restart');
  } catch (error) {
    if (error instanceof NotASession) throw new RestartRefused(error.message);
    throw new RestartRefused(`session ${record.id} has no session id on its record, so there is nothing to resume.`);
  }
}

/** The child record of a session that was itself started as a child, so a restart keeps its parent. */
function sessionAsChild(record: ParentRecord): { parent: ParentRecord; child: ChildRecord } | undefined {
  const live = (entry: ChildRecord): boolean => !entry.exitedAt && hostOf(entry) === LOCAL_HOST;
  // The pane first, as before. A child record can name the pane its last run
  // had while the session's own record names the one it runs in now, so the
  // harness session, which both records name, finds it too.
  const parents = listParents().filter((parent) => parent.id !== record.id);
  if (record.paneId) {
    for (const parent of parents) {
      const child = parent.children.find((entry) => live(entry) && entry.paneId === record.paneId);
      if (child) return { parent, child };
    }
  }
  // A workflow's record has no session, so only a session's can be a child somewhere.
  const session = holderSessionOf(record)?.session;
  if (!session) return undefined;
  for (const parent of parents) {
    const child = parent.children.find((entry) => live(entry) && entry.session !== undefined && sameSessionValue(entry.session.value, session));
    if (child) return { parent, child };
  }
  return undefined;
}


/** The name Claude Code gives Bellwether's own plugin server. */
const BELLWETHER_PLUGIN_SERVER = 'plugin:bellwether:bellwether';

/** The margin past the end of Claude Code's window before a start, so no clock difference puts the start inside it. */
const PLUGIN_CLEAR_MARGIN_MS = 2_000;

/** Whether a launch loads Bellwether's own plugin channel, the one whose hello a restart waits for. */
function loadsBellwetherPlugin(channels: readonly string[]): boolean {
  return channels.some((entry) => entry.startsWith('plugin:bellwether@'));
}

/** Why Claude Code would skip a plugin server at a start now, in the words a reply and a log give. */
function pluginFailureWords(failure: PluginFailure): string {
  return `Claude Code skips ${failure.server} at a start until ${failure.clearAt}, because a try of it failed at ${failure.failedAt} (${failure.error.replace(/[.\s]+$/, '')}, logged in ${failure.file})`;
}

/** Resolve after `ms`, or reject once the signal ends the wait. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    const stop = (): void => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** The promise's value, or undefined once `ms` passes first. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * Wait until Claude Code tries every plugin channel a launch loads, when some
 * process on this machine failed one of them within the last 15 minutes. A
 * start inside that window skips the server, and the session never connects
 * it (issue #860). A deferred act waits, and a call whose caller waits on the
 * reply is refused before anything closes, with the time to try again.
 */
async function waitOutPluginCache(sessionId: string, channels: readonly string[], hooks: RestartHooks, options: RestartOptions): Promise<RestartOutcome['pluginWait']> {
  // Only a Claude Code launch names `plugin:` entries, so another harness finds no server here.
  const now = Date.now();
  const failure = pluginCacheWindow(channels, now, hooks.mcpLogRoot ? { root: hooks.mcpLogRoot } : {});
  const notBefore = options.channelRetry?.notBefore ?? 0;
  const until = Math.max(failure ? Date.parse(failure.clearAt) : 0, notBefore);
  if (until <= now) return undefined;
  const why = failure && Date.parse(failure.clearAt) >= notBefore
    ? pluginFailureWords(failure)
    : `Claude Code skipped ${BELLWETHER_PLUGIN_SERVER} at the start in pane ${options.channelRetry?.firstPane} (${options.channelRetry?.error.replace(/[.\s]+$/, '')}), and that cached failure holds until ${new Date(notBefore).toISOString()}`;
  if (!options.waitForPlugins) {
    throw new RestartRefused(`session ${sessionId} was not restarted, and nothing was closed: ${why}. A start before then brings the session back without that channel. Restart it after ${new Date(until).toISOString()}, or have the session restart itself, which waits for that time.`);
  }
  hooks.log?.(`restart of session ${sessionId} waits until ${new Date(until).toISOString()}: ${why}`);
  const ms = until - now + PLUGIN_CLEAR_MARGIN_MS;
  // A request on the record waits with this bound now, so doctor's request line reads the wait rather than a bound the turn's wait already spent.
  mutateParent(sessionId, (parentRecord) => {
    const paneId = parentRecord.restartWait?.paneId ?? parentRecord.paneId;
    if (parentRecord.restartRequestedAt && paneId) restartArmed(parentRecord, { paneId, until: new Date(now + ms + RESTART_DEFER_MS).toISOString() });
  });
  try {
    await pause(ms, hooks.signal);
  } catch {
    throw new RestartRefused(`the restart of session ${sessionId} stopped while it waited for Claude Code's cached plugin failure to end, and nothing was closed: ${why}.`);
  }
  const server = failure && Date.parse(failure.clearAt) >= notBefore ? failure.server : BELLWETHER_PLUGIN_SERVER;
  const failedAt = failure && Date.parse(failure.clearAt) >= notBefore ? failure.failedAt : new Date(notBefore - PLUGIN_FAILURE_WINDOW_MS).toISOString();
  return { server, failedAt, waitedMs: ms };
}

/** What a restart reply adds about Claude Code's plugin cache and the session's Bellwether channel (issue #860). */
export function channelWords(outcome: Pick<RestartOutcome, 'pluginWait' | 'channel'>): string {
  const waited = outcome.pluginWait ? `\nThe restart first waited ${secondsWords(outcome.pluginWait.waitedMs)}, because Claude Code skips ${outcome.pluginWait.server} at a start for 15 minutes after the try that failed at ${outcome.pluginWait.failedAt}.` : '';
  if (!outcome.channel) return waited;
  if (outcome.channel.connected) return `${waited}${outcome.channel.retried ? `\n${outcome.channel.retried}` : ''}`;
  const missing = outcome.channel.missing;
  const again = missing.clearAt ? ` Restart it again after ${missing.clearAt}, when Claude Code tries that server again.` : ' Restart it again once the cause is gone.';
  return `${waited}\nThe session came back without its Bellwether channel: ${missing.server}: ${missing.error.replace(/[.\s]+$/, '')}. Bellwether keeps every event and message for it until an adapter of the session says hello, and bellwether doctor names it.${again}`;
}

/**
 * Restart a parent session in place: close the pane its record names, then
 * start the same harness on the same session in a new tab. The daemon keeps
 * running after the client stops, so it can start the new pane after it
 * closed the caller's own. It closes the old pane only when herdr shows it
 * still holding that session, so two processes never share one session and
 * no pane is left for the person to close.
 */
export async function restartParent(client: HerdrClient, parentId: string, hooks: RestartHooks = {}, options: RestartOptions = {}): Promise<RestartOutcome> {
  // The nudge rides on the notice the session's hello reads, under an id the
  // wait names. The wait starts before the harness does, so a hello that
  // comes at once still settles it.
  const noticeId = options.nudge === undefined ? undefined : `rt_${crypto.randomBytes(4).toString('hex')}`;
  const watching = new AbortController();
  const told = noticeId ? hooks.noticeTold?.(noticeId, watching.signal) : undefined;
  try {
    const outcome = await withChildLock(`parent:${parentId}`, `session ${parentId}`, `restart of ${parentId}`, () => restartParentLocked(client, parentId, hooks, noticeId ? { ...options, noticeId } : options), undefined, undefined, { action: 'restarted' });
    // A session that is itself a child was nudged as that child.
    if (!noticeId || outcome.target !== 'parent') return outcome;
    return { ...outcome, nudge: await noticeNudge(told, noticeId, hooks, options.replyBy) };
  } finally {
    watching.abort();
  }
}

/** What became of a parent session's nudge, from the answer its hello gave or the wait that ran out. */
async function noticeNudge(told: Promise<InboxAnswer | undefined> | undefined, noticeId: string, hooks: RestartHooks, replyBy: number | undefined): Promise<string> {
  const kept = 'the nudge waits on its record, and its adapter puts it in the session at its next hello. Nothing was typed into its pane.';
  if (!told) return `this call cannot watch for the session's hello, so ${kept}`;
  const ms = Math.max(0, Math.min(hooks.sessionWaitMs ?? BRIEF_SESSION_WAIT_MS, replyBy === undefined ? Number.POSITIVE_INFINITY : replyBy - Date.now()));
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  const answer = await Promise.race([told, late]).finally(() => clearTimeout(timer));
  if (!answer) return `no adapter of the session took it within ${secondsWords(ms)}, so ${kept}`;
  if (!answer.delivered) return `the session's adapter refused it at its hello, because ${answer.reason.replace(/[.\s]+$/, '')}. Nothing was typed into its pane.`;
  if (answer.unanswered) return `pushed at the session's hello as message ${noticeId}, but ${answer.unanswered.replace(/[.\s]+$/, '')}; nothing was typed into its pane.`;
  return `delivered at the session's hello as message ${noticeId}, through its ${adapterLabel(answer.via)}; nothing was typed into its pane.`;
}

/** A wait in seconds, as a reply gives it. */
function secondsWords(ms: number): string {
  const seconds = ms / 1000;
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} s`;
}

async function restartParentLocked(client: HerdrClient, parentId: string, hooks: RestartHooks, options: RestartOptions): Promise<RestartOutcome> {
  const record = readParent(parentId);
  if (!record) throw new RestartRefused(`No Bellwether registry for ${parentId}, so there is no session to restart.`);
  const here = hostName() || os.hostname();
  if (!sameMachine(record, here)) {
    const id = localMachineId();
    const why = record.machineId
      ? `record ${record.id} belongs to machine ${record.host} (machine id ${record.machineId}), and this machine's id is ${id}`
      : `record ${record.id} ran on ${record.host}, and this machine is ${here}; the record predates the machine id that would tell the two names apart`;
    throw new RestartRefused(`session ${record.id} runs on another machine: ${why}. This daemon restarts only its own sessions, so run \`bellwether restart ${record.id}\` there.`);
  }
  const plan = parentSessionPlan(record);

  // A session that was itself started as a child restarts as that child: the
  // same child id and MCP configuration, and its own parent reads the close as
  // part of the restart rather than as an exit.
  const asChild = options.paneGone ? undefined : sessionAsChild(record);
  if (asChild) {
    const outcome = await restartChild(client, asChild.parent.id, asChild.child.id, hooks, options);
    mutateParent(record.id, (parentRecord) => {
      parentRecord.paneId = outcome.newPane;
      delete parentRecord.paneFollowed;
      delete parentRecord.paneEnd;
      restartAnswered(parentRecord, new Date().toISOString());
    });
    return outcome;
  }

  let agents: HerdrPane[];
  try {
    agents = await client.agentList();
  } catch (error) {
    throw new RestartRefused(`herdr could not list its agents, so agent_restart cannot tell what pane ${record.paneId ?? '(none)'} holds and changed nothing: ${(error as Error).message}`);
  }
  const live = record.paneId && !options.paneGone ? agents.find((pane) => pane.paneId === record.paneId) : undefined;
  // The session running in a pane its record does not name is not this
  // daemon's to close, and starting it again would make a second copy.
  const elsewhere = agents.find((pane) => pane.paneId !== live?.paneId && (sameSessionValue(pane.agentSessionId, plan.session) || sameSessionValue(pane.agentSessionId, plan.sessionValue)));
  if (elsewhere) throw new RestartRefused(`session ${record.id} already runs in pane ${elsewhere.paneId} (workspace ${elsewhere.workspaceId}), not in pane ${record.paneId ?? '(none)'} that its record names, so agent_restart closed nothing and started nothing. The daemon follows it to pane ${elsewhere.paneId} on its next pass.`);
  // A pane this daemon's herdr does not list, on a record that reports no end
  // for it, may run under another herdr session (a separate herdr server),
  // where this daemon can neither see nor quit it. Starting it here would make
  // a second copy of one session, as it did on hawthorne (2026-12-07).
  if (!live && !options.paneGone && record.paneId && !record.paneEnd && !record.disconnectedAt) {
    throw new RestartRefused(`session ${record.id} names pane ${record.paneId}, which this daemon's herdr does not list, and its record reports no end for that pane, so the session may run under another herdr session, where Bellwether cannot quit it. agent_restart started nothing. Run the restart from the herdr session that holds the pane, or stop the session there and bring it back here with \`bellwether resume ${record.id}\`.`);
  }
  if (live) {
    // The pane on the record must still be this session, or closing it would
    // end something else.
    if (live.agent && live.agent !== plan.kind) throw new RestartRefused(`pane ${live.paneId} now runs ${live.agent}, not the ${plan.kind} session ${record.id}, so agent_restart closed nothing and started nothing.`);
    if (live.agentSessionId && !sameSessionValue(live.agentSessionId, plan.session) && !sameSessionValue(live.agentSessionId, plan.sessionValue)) {
      throw new RestartRefused(`pane ${live.paneId} now holds session ${live.agentSessionId}, not ${plan.session}, so agent_restart closed nothing and started nothing.`);
    }
  }
  const tabLabel = live ? await tabLabelOf(client, live.tabId, live.workspaceId) : undefined;
  const label = sessionLabel(record, { caller: options.label, pane: live, tab: tabLabel });
  // herdr takes a name that reads as a slug and a tab takes free text, so the
  // label names the tab and the name goes to the agent. A person may rename a
  // tab to anything, and a restart must never fail on that (2026-12-07).
  const agentName = agentNameFor(live?.name, label, fallbackSessionLabel(record));
  // Claude Code skips a plugin server at a start for 15 minutes after any
  // process on this machine failed it, and a session that skipped
  // Bellwether's never hears from it. The wait comes before the wait for a
  // turn end, so the turn it waits for is the last one before the quit (issue #860).
  const pluginWait = await waitOutPluginCache(record.id, parentChannels(record, options.change ?? {}).channels, hooks, options);
  let waitedMs: number | undefined;
  if (options.wait && live) {
    const wait = await waitForTurnEnd(client, label, { paneId: live.paneId, tabId: live.tabId }, { timeoutMs: options.waitTimeoutMs ?? hooks.waitTimeoutMs ?? RESTART_WAIT_MS, signal: hooks.signal });
    waitedMs = wait?.waitedMs;
  }

  const oldPane = live?.paneId ?? '';
  const workspaceNow = live?.workspaceId ?? record.workspaceId;
  // Decided before the pane closes, so a refused route or model leaves the
  // session running. A request that named no change keeps the
  // route and model the record holds, and a session that names neither starts
  // the way the operator starts it by hand.
  const change = options.change ?? {};
  const launch = parentLaunch(record, change);
  // The environment the session would start in is read before its pane is
  // quit or closed, because a session whose channels a variable silences
  // looks healthy and hears nothing (channel-env.ts).
  const envRefusal = harnessFor(plan.kind)?.envRefusal?.({ ...(record.cwd ? { cwd: record.cwd } : {}), env: process.env });
  if (envRefusal) throw new RestartRefused(`session ${record.id} was not restarted, and nothing was closed: ${envRefusal}`);
  // Every channel the new line names, decided before the pane closes (issue #561).
  const launched = parentChannels(record, change);
  // The launch arguments, decided before the pane closes too (issue #884).
  const argWho = options.argWho ?? OTHER_ARG_WHO;
  let argsDecision: ArgDecision;
  try {
    argsDecision = decideArgs({ kind: plan.kind, name: `session ${record.id}`, ...(record.argPlan ? { plan: record.argPlan } : {}), ...(record.argv ? { argv: record.argv } : {}) }, change.args, argWho, new Date().toISOString());
  } catch (error) {
    if (error instanceof ArgRefused) throw new RestartRefused(`session ${record.id} was not restarted: ${error.message}`);
    throw error;
  }
  if (argsDecision.needsApproval) {
    throw cannotWiden(`session ${record.id}`, argWho.kind === 'self' ? 'the restart asks to widen its own permissions' : 'this caller may not widen its permissions');
  }
  const argumentPlan = { plan: argsDecision.plan, extra: argsDecision.extra, words: argWords(argsDecision) };
  const args = parentArgs(record, launch, plan.resume, launched, argumentPlan.extra);
  // What the launch changed, and the nudge after it, in one message, so the
  // session takes one turn on both.
  const changed = options.consult ? undefined : launchNotice(record, launch);
  const nudged = options.consult ? undefined : options.nudge;
  const notice = [changed, nudged].filter(Boolean).join('\n\n') || undefined;
  const reopen = `${plan.kind} ${args.join(' ')}`;
  const bringBack = `\`bellwether resume ${record.id}\`, or by hand with \`${reopen}\` in ${record.cwd}`;
  // A session whose folder this machine does not have is not started anywhere:
  // a kept pane would take the `cd` and leave the harness in the shell's own
  // folder, and a new tab would open somewhere else (2026-12-07). Refused
  // before any key, so the session keeps running.
  const missingFolder = [record.cwd, live?.cwd].find((folder) => folder !== undefined && !isDirectory(folder));
  if (missingFolder !== undefined) {
    throw new RestartRefused(`session ${record.id} runs in folder ${missingFolder}, and this machine has no such folder, so agent_restart closed nothing and started nothing; the session keeps running. Point its record at the folder the session really runs in with \`bellwether resume ${record.id} --cwd <folder>\`, or restore ${missingFolder}, then restart.`);
  }
  // Keep the pane the session already has when its harness can leave it
  // cleanly, so the tab keeps its id, its place and its label (issue #420).
  // The quit ends this session's own adapter, and the daemon stops its service
  // then (issue #407), so from here the act runs on its own: a self-restart
  // that took that stop would lose the very event that says the harness left,
  // and open a new tab instead of keeping the pane.
  const { signal: _serviceSignal, ...act } = hooks;
  let quit: QuitResult | undefined;
  if (live) {
    quit = await quitHarness(client, { name: label, kind: plan.kind, paneId: live.paneId }, { timeoutMs: hooks.quitTimeoutMs, shellTimeoutMs: hooks.shellTimeoutMs, log: hooks.log, session: plan.session, cwd: record.cwd }).catch((error: unknown): QuitResult => ({ ended: 'not-reusable', reason: (error as Error).message }));
  }
  // Work a session still runs in the background stops the restart here too,
  // and its pane keeps running (issue #573).
  if (quit?.ended === 'not-reusable' && quit.holds === 'background-work') {
    throw new RestartRefused(`session ${record.id} was not restarted: ${quit.reason}`);
  }
  // Text nobody sent stops the restart here too: the operator's own draft is
  // as much theirs as a child's (issue #423).
  if (quit?.ended === 'not-reusable' && quit.holds === 'draft') {
    throw new RestartRefused(`session ${record.id} was not restarted: ${quit.reason} Send it or clear it, then restart, or bring it back with ${bringBack}.`);
  }
  const inPlace = quit?.ended === 'prompt';
  const newTabReason = quit?.ended === 'pane-gone'
    ? `pane ${oldPane} closed with the harness, so Bellwether started it in a new tab.`
    : quit?.ended === 'no-prompt'
      ? `pane ${oldPane} came back with something other than its shell in the foreground, so Bellwether left it open and started a new tab.`
      : quit?.ended === 'not-reusable'
        ? `Bellwether did not keep pane ${oldPane}: ${quit.reason}`
        : undefined;

  let opened: ChildTab | undefined;
  let newPane: string;
  let newTab: string | undefined;
  let closeError: string | undefined;
  if (inPlace) {
    newPane = oldPane;
    newTab = live?.tabId;
    // From here the act runs to the end. Closing the caller's own pane makes
    // its adapter say bye, which stops its service, so the act takes no signal.
    mutateParent(record.id, (parentRecord) => {
      restartTaken(parentRecord, oldPane);
    });
    // The pane's shell may sit in another directory, and the resume writes its
    // session under the directory it runs in, so the line changes into the
    // session's own first. herdr's agent.start then types the harness's name,
    // which is the operator's own shell function as they start it by hand.
    const here = live?.cwd;
    if (record.cwd && (!here || path.resolve(here) !== path.resolve(record.cwd))) {
      // TODO(api): herdr's agent.start takes no working directory, so a kept
      // pane whose shell sits elsewhere needs one typed line to get there.
      // A `cwd` field on agent.start would retire this keystroke.
      await client.sendInput(oldPane, `cd ${shellQuote(record.cwd)}`, ['Enter']);
    }
  } else {
    // Open the new tab while the old pane still holds its workspace open (issue
    // #185): herdr closes a workspace with its last pane, so a session alone in
    // its workspace that closed first had nowhere left to open.
    try {
      const workspaceLabel = workspaceNow ? await workspaceLabelOf(client, workspaceNow) : undefined;
      opened = await openRestartTab(client, { mode: 'default', workspaceId: workspaceNow }, { cwd: live?.cwd ?? record.cwd, label, env: consultEnvironment(options.consult === true), focus: false }, workspaceLabel ?? label);
    } catch (error) {
      throw new RestartRefused(`the new tab for session ${record.id} did not open, so the restart stopped before closing ${oldPane ? `pane ${oldPane}` : 'anything'} and nothing changed: ${(error as Error).message}`);
    }
    newPane = opened.paneId as string;
    newTab = opened.tabId ?? newPane;
    mutateParent(record.id, (parentRecord) => {
      restartTaken(parentRecord, oldPane);
    });
    // herdr can close the pane and still answer an error, so an error is
    // checked against herdr's pane list before the restart decides (issue #211).
    if (live && quit?.ended !== 'pane-gone') {
      try {
        await client.paneClose(live.paneId);
      } catch (error) {
        closeError = (error as Error).message;
        const listed = await stillListed(client, live.paneId, undefined);
        if (listed !== false) {
          await undoChildTab(client, opened);
          if (listed) throw new RestartRefused(`closing pane ${live.paneId} of session ${record.id} failed, and herdr still lists it, so the restart stopped and nothing else changed: ${closeError}`);
          logRestart({ outcome: 'failed', target: 'parent', parent: record.id, oldPane, session: plan.session, error: closeError, oldPaneState: 'unknown' });
          throw new RestartRefused(`closing pane ${live.paneId} of session ${record.id} failed, and herdr then did not list its panes, so Bellwether cannot tell whether that pane is still open. The restart stopped and closed the new tab: ${closeError}`);
        }
        hooks.log?.(`restart of session ${record.id}: herdr answered an error to closing ${live.paneId} but no longer lists it, so the restart goes on: ${closeError}`);
      }
    }
  }

  // The wait for the new session's hello starts before its harness, so a hello
  // that comes at once still counts, and the transcript is read from where it
  // stands now, so only what this start wrote can name a skipped server (issue #860).
  const helloWatch = new AbortController();
  const hello = hooks.sessionHello && loadsBellwetherPlugin(launched.channels) ? hooks.sessionHello(record.id, helloWatch.signal) : undefined;
  const transcriptFile = hello && record.cwd ? claudeTranscriptPath(plan.session, record.cwd) : undefined;
  const transcriptBefore = transcriptFile ? readAppended(transcriptFile, undefined, { tail: 0 })?.cursor : undefined;

  // The harness starts only now, so one process holds the session at a time.
  let startup: StartupWatch | undefined;
  try {
    // The notice goes on the record before the harness starts, so the hello
    // that follows reads it, and the session reads it once.
    if (notice) {
      const at = new Date().toISOString();
      mutateParent(record.id, (parentRecord) => {
        parentRecord.restartNotice = { at, text: notice, ...(nudged && options.noticeId ? { id: options.noticeId } : {}) };
      });
    }
    // The channel flag always asks its question, and the new pane is the daemon's own to answer.
    if (plan.kind === 'claude') startup = await watchStartup(client, newPane, undefined, { timeoutMs: hooks.startupTimeoutMs ?? STARTUP_TIMEOUT_MS, redrawMs: hooks.redrawMs, approved: approvedDirs(change.args, record.cwd), addsDirs: addedDirs(argumentPlan.extra).length > 0 });
    // A kept pane's line carries what its tab would have carried, and clears
    // the route variables this launch does not set, so a session that left a
    // route no longer reports one.
    // A consultation takes no card answer (issue #596), and any other start clears what an earlier consultation left in the shell.
    const env = { ...routeEnvironment(launch.route), ...consultEnvironment(options.consult === true) };
    const place = { ...(record.cwd ? { cwd: record.cwd } : {}), env, unset: [ROUTE_ENV, ROUTE_TIER_ENV, ROUTE_KEY_FILE_ENV, CONSULT_DELIVER_ENV].filter((name) => env[name] === undefined) };
    await startParentSession(client, { name: agentName, kind: plan.kind, paneId: newPane, args, launch, kept: change.via === undefined, ...(inPlace ? { inPlace: place } : {}) });
    if (startup) {
      await startup.answer();
      startup.close();
      // A session has no child record to keep a decision on, so it reads in its notice which directory it did not get.
      const without = startup.decisions.filter((decision) => decision.dialog === 'add-dir');
      if (without.length) {
        const words = describeDecisions('this session', without);
        mutateParent(record.id, (parentRecord) => {
          const before = parentRecord.restartNotice;
          parentRecord.restartNotice = before && !before.toldAt ? { ...before, text: `${before.text}\n${words}` } : { at: new Date().toISOString(), text: words };
        });
      }
    }
  } catch (error) {
    startup?.close();
    helloWatch.abort();
    if (opened) await undoChildTab(client, opened);
    const message = (error as Error).message;
    const failure: RestartFailure = { at: new Date().toISOString(), oldPane: oldPane || record.paneId || record.restartFailed?.oldPane || '', ...(workspaceNow ? { workspaceId: workspaceNow } : {}), session: plan.session, error: message, reopen: bringBack };
    mutateParent(record.id, (parentRecord) => {
      delete parentRecord.paneId;
      parentRecord.restartFailed = failure;
      // A self-restart answers its caller before the act runs, so a failure has
      // nobody left to tell there. The notice waits on the record and reaches
      // the session at its next connection (2026-12-07).
      parentRecord.restartNotice = {
        at: failure.at,
        text: `Bellwether could not restart this session at ${failure.at}: ${message}. This session runs again now. Run \`bellwether doctor\` for the record of it, and \`agent_restart\` to try again.`,
      };
      restartFailedEnds(parentRecord);
    });
    hooks.log?.(`restart of session ${record.id} failed${inPlace ? ` in kept pane ${oldPane}` : oldPane ? ` after closing ${oldPane}` : ''}: ${message}`);
    logRestart({ outcome: 'failed', target: 'parent', parent: record.id, oldPane, session: plan.session, error: message, ...(inPlace ? { keptPane: true } : {}) });
    const closed = paneAfterFailedStart(quit, inPlace, oldPane);
    throw new RestartRefused(`Restarting session ${record.id} failed: ${message}. ${closed} bring it back with ${bringBack}.`);
  }

  const agent = await agentAfterStart(client, plan.kind, newPane, act);
  const reported = agent.session;
  const matched = sameSessionValue(reported?.value, plan.session);
  const at = new Date().toISOString();
  mutateParent(record.id, (parentRecord) => {
    parentRecord.paneId = newPane;
    applyParentLaunch(parentRecord, launch, change);
    keepArgPlan(parentRecord, argumentPlan.plan);
    // The record just took the pane the restart opened, so it owes herdr no follow (issue #479).
    delete parentRecord.paneFollowed;
    delete parentRecord.paneEnd;
    const workspace = opened?.workspaceId ?? workspaceNow;
    if (workspace) parentRecord.workspaceId = workspace;
    parentRecord.label = label;
    if (Object.keys(launched.plan).length) parentRecord.channelPlan = launched.plan;
    else delete parentRecord.channelPlan;
    // A session whose adapter is still to say hello is not back yet.
    if (!hello) restartAnswered(parentRecord, at);
    delete parentRecord.restartFailed;
    delete parentRecord.channelMissing;
  });
  hooks.log?.(`restart session ${record.id}: ${inPlace ? `kept pane ${oldPane}` : `${oldPane ? `closed ${oldPane}, ` : ''}opened ${newPane}`} on ${plan.sessionValue}, ${!agent.named ? 'herdr has named no session for the new pane yet' : matched ? 'the session matched' : 'herdr reported another session'}`);
  logRestart({ outcome: 'restarted', target: 'parent', parent: record.id, oldPane, newPane, ...(newTab ? { newTab } : {}), ...(inPlace ? { keptPane: true } : {}), session: plan.session, ...(agent.named ? { sessionMatched: matched } : { sessionReported: false }), ...(waitedMs !== undefined ? { waitedMs } : {}), ...(closeError ? { closeError } : {}) });
  let channel: RestartOutcome['channel'];
  if (hello) {
    const waitMs = hooks.sessionWaitMs ?? BRIEF_SESSION_WAIT_MS;
    const said = await within(hello, waitMs);
    helloWatch.abort();
    if (said) {
      mutateParent(record.id, (parentRecord) => {
        restartAnswered(parentRecord, new Date().toISOString());
      });
      channel = { connected: true, ...(options.channelRetry ? { retried: `Claude Code skipped Bellwether's server at the first start, in pane ${options.channelRetry.firstPane} (${options.channelRetry.error.replace(/[.\s]+$/, '')}), so Bellwether waited for that cached failure to end and started the session again, and its adapter said hello.` } : {}) };
    } else {
      const lines = transcriptFile ? (readAppended(transcriptFile, transcriptBefore)?.lines ?? []) : [];
      const skipped = skippedServers(lines).find((server) => server.name.startsWith('plugin:bellwether:'));
      const clearAt = skipped?.cached ? Date.parse(skipped.at ?? at) + PLUGIN_FAILURE_WINDOW_MS : undefined;
      if (skipped && clearAt !== undefined) logRestart({ outcome: 'channel-skipped', target: 'parent', parent: record.id, newPane, session: plan.session, error: skipped.error });
      // A deferred act starts the session once more after the window, and
      // only once, so a cause that outlives it ends on the record instead.
      if (skipped && clearAt !== undefined && options.waitForPlugins && !options.channelRetry) {
        hooks.log?.(`restart of session ${record.id}: Claude Code skipped ${skipped.name} in pane ${newPane} (${skipped.error}), so the restart starts the session again after ${new Date(clearAt).toISOString()}`);
        return restartParentLocked(client, parentId, act, { ...options, wait: true, paneGone: false, channelRetry: { notBefore: clearAt, firstPane: newPane, error: skipped.error } });
      }
      const missing: ChannelMissing = {
        at: new Date().toISOString(),
        pane: newPane,
        server: skipped?.name ?? BELLWETHER_PLUGIN_SERVER,
        error: skipped ? `Claude Code lists it as failed: ${skipped.error}` : `no Bellwether adapter of the session said hello within ${secondsWords(waitMs)}, and its transcript lists no failed Bellwether server`,
        ...(clearAt !== undefined ? { clearAt: new Date(clearAt).toISOString() } : {}),
      };
      mutateParent(record.id, (parentRecord) => {
        parentRecord.channelMissing = missing;
        restartUnconnected(parentRecord, `the session in pane ${newPane} did not say hello, so the restart is not done. ${missing.error}.`);
      });
      hooks.log?.(`restart of session ${record.id}: the session came back in pane ${newPane} without its Bellwether channel: ${missing.server}: ${missing.error}`);
      logRestart({ outcome: 'channel-missing', target: 'parent', parent: record.id, newPane, session: plan.session, server: missing.server, error: missing.error, ...(missing.clearAt ? { clearAt: missing.clearAt } : {}) });
      channel = { connected: false, missing };
    }
  }
  const landed = opened?.workspaceId ?? workspaceNow;
  return { ...(pluginWait ? { pluginWait } : {}), ...(channel ? { channel } : {}), target: 'parent', id: record.id, name: label, oldPane, newPane, ...(newTab ? { newTab } : {}), ...(landed ? { workspaceId: landed } : {}), session: plan.session, kind: plan.kind, command: change.via === undefined && !launch.route ? plan.resume.join(' ') : commandWords(plan.kind, args, launch), ...(changed ? { route: launchWords(launch) } : {}), ...channelOutcome(launched, plan.kind), ...(argumentPlan.words ? { argChange: argumentPlan.words } : {}), ...(agent.named ? { sessionMatched: matched } : { sessionReported: false }), ...(waitedMs !== undefined ? { waitedMs } : {}), ...(inPlace ? { samePane: true } : {}), ...(!inPlace && newTabReason ? { newTabReason } : {}) };
}

/**
 * Start a parent session's harness after a restart. A restart that names no
 * change types the harness's name as the operator does, through the shell
 * function their own start uses. One that names a route, or `none`, types the
 * line that carries it instead: the route's launcher, or the program behind
 * `command`, which a shell function of that name cannot take.
 */
async function startParentSession(
  client: HerdrClient,
  params: { name: string; kind: string; paneId: string; args: string[]; launch: NextLaunch; kept: boolean; inPlace?: InPlaceStart },
): Promise<void> {
  if (params.kept && !params.launch.route) {
    await startWithRetry(client, { name: params.name, kind: params.kind, paneId: params.paneId, args: params.args });
    return;
  }
  await startHarness(client, {
    name: params.name,
    kind: params.kind,
    paneId: params.paneId,
    args: params.args,
    ...(params.inPlace ? { inPlace: params.inPlace } : {}),
    ...(params.launch.route && params.launch.config ? { launch: routeLaunch(params.launch.config, params.launch.route, params.kind, params.args) } : {}),
  });
}

/** The wait a caller asked for, kept inside the daemon client's own timeout. */
function waitFor(waitSeconds: number | undefined, hooks: RestartHooks): number {
  if (waitSeconds === undefined || !Number.isFinite(waitSeconds)) return hooks.waitTimeoutMs ?? RESTART_WAIT_MS;
  return Math.min(Math.max(1_000, Math.round(waitSeconds * 1000)), RESTART_WAIT_MAX_MS);
}

function matchNote(outcome: Pick<RestartOutcome, 'sessionMatched' | 'sessionReported'>): string {
  if (outcome.sessionReported === false) return 'herdr has not named a session for the new pane yet, so Bellwether compared nothing: read that pane with agent_read before trusting it.';
  return outcome.sessionMatched ? 'The session id matches.' : 'herdr reports another session for the new pane, so read it with agent_read before trusting it.';
}

function waitNote(outcome: RestartOutcome): string {
  return outcome.waitedMs === undefined ? '' : ` It waited ${outcome.waitedMs} ms for the turn to end.`;
}

function paneWords(outcome: RestartOutcome): string {
  return `pane ${outcome.newPane}${outcome.newTab ? ` (tab ${outcome.newTab})` : ''}`;
}

/** What a restart of a pane no registry holds changed, for its reply. */
interface UnmanagedRestart {
  paneId: string;
  tabId: string;
  label: string;
  kind: string;
  session: string;
  command: string;
  /** What the pane was doing before the restart, which decides what the reply says was lost. */
  before: 'idle' | 'turn-ended' | 'turn-cut';
  waitedMs?: number;
  /** The session herdr named for the pane afterwards. */
  reported?: string;
  sessionMatched?: boolean;
  sessionReported?: boolean;
  /** The local record that already held this session, which keeps the session to one entry. */
  reused?: string;
}

/** A local record that already names a session, which a restart of an unmanaged pane reuses rather than adding another. */
interface HeldSession {
  kind: 'child' | 'parent';
  parentId: string;
  childId?: string;
  label: string;
  paneId?: string;
}

/**
 * The local record that already names a session, anywhere in this machine's
 * registries. A restart of a pane no registry holds reuses it rather than
 * writing a second one, so the topology and `agent_list` show the session
 * once. An exited child, one waiting to come back in its pane, and one asked
 * to retire stay as they are: their record says something else about them.
 */
function recordHolding(session: string): HeldSession | undefined {
  for (const record of listParents()) {
    for (const child of record.children) {
      if (child.exitedAt || child.awaitsResume || child.retireRequestedAt || (child.host ?? LOCAL_HOST) !== LOCAL_HOST) continue;
      if (sameSession(child.session?.value, session)) return { kind: 'child', parentId: record.id, childId: child.id, label: `${child.name} (child ${child.id})`, ...(child.paneId ? { paneId: child.paneId } : {}) };
    }
    const holder = holderSessionOf(record);
    if (holder && sameSession(holder.session, session)) return { kind: 'parent', parentId: record.id, label: `session ${record.id}`, ...(record.paneId ? { paneId: record.paneId } : {}) };
  }
  return undefined;
}

/**
 * The session id a harness wrote into the first line of its session file, when
 * it names one: pi writes `{type: "session", id}`, and Claude Code writes
 * `sessionId` on each line. A file that names another id is not the session a
 * restart was told to reopen.
 */
function declaredSession(file: string): string | undefined {
  let first: string | undefined;
  try {
    first = fs.readFileSync(file, 'utf8').split('\n', 1)[0];
  } catch {
    return undefined;
  }
  if (!first) return undefined;
  try {
    const line = JSON.parse(first) as Record<string, unknown>;
    const id = line['id'] ?? line['sessionId'];
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a folder exists here and is a folder, which a start line may change into. */
function isDirectory(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Restart a live agent that no registry holds, in the pane it already has:
 * quit its harness at that pane's prompt, then start the same harness on the
 * same session there, from what herdr names for the pane. Nothing here closes
 * a pane or opens one, and the act writes no child record: the session reports
 * to nobody after it, as it did before. A child record that already holds the
 * session takes the pane, and a parent's own record follows it on the daemon's
 * next pass, so the session appears once.
 */
async function restartUnmanagedPane(client: HerdrClient, pane: HerdrPane, hooks: RestartHooks, waitTimeoutMs: number): Promise<UnmanagedRestart> {
  const paneId = pane.paneId;
  const label = pane.name ?? pane.label ?? pane.agent ?? paneId;
  const kind = pane.agent;
  // The start line changes into the pane's folder, so a folder this machine
  // does not have would leave the pane at a shell with no harness (2026-12-07).
  if (pane.cwd !== undefined && !isDirectory(pane.cwd)) {
    throw new RestartRefused(`pane ${paneId} runs in folder ${pane.cwd}, and this machine has no such folder, so agent_restart closed nothing and started nothing, and the session keeps running. Bring its shell to a folder that exists, then restart it.`);
  }
  if (!kind) throw new RestartRefused(`Pane ${paneId} holds no agent herdr recognizes, so there is nothing to restart.`);
  const entry = harnessFor(kind);
  if (!entry) throw new RestartRefused(`Pane ${paneId} runs ${kind}, and Bellwether's harness registry has no entry for it, so it knows neither the keys that quit that harness nor the flag that reopens its session. Nothing was sent to the pane.`);
  if (!entry.quit) throw new RestartRefused(`Bellwether's entry for the ${kind} harness names no keys that quit it, so agent_restart cannot leave pane ${paneId} at its shell and will not close it. Nothing was sent to the pane.`);
  if (!entry.resume) throw new RestartRefused(`Bellwether's entry for the ${kind} harness names no flag that reopens a session, so a restart could not bring its session back into pane ${paneId}. Nothing was sent to the pane.`);
  const reportedSession = sessionFrom(pane.agentSessionId);
  // herdr's own value says whether it is a file or an id, and a value that is
  // neither is the id a harness can be asked for.
  const session: HarnessSession | undefined = reportedSession ? { value: reportedSession.value, kind: reportedSession.kind === 'path' ? 'path' : 'id' } : undefined;
  if (!session) throw new RestartRefused(`herdr reports no session for pane ${paneId}, which runs ${kind} and reads ${pane.agentStatus}, so Bellwether cannot tell which session to reopen. Nothing was sent to the pane.`);
  // A session with no file on this machine cannot be reopened, and a file that
  // names another session is not the one herdr reported.
  const located = entry.conversation.locate(session.value, pane.cwd);
  if (!located.path) throw new RestartRefused(`Bellwether cannot find a file for session ${session.value} on this machine, so a restart would have nothing to reopen: ${located.missing} Nothing was sent to pane ${paneId}.`);
  const declared = declaredSession(located.path);
  const named = path.basename(located.path, '.jsonl');
  if (declared && !sameSession(declared, session.value) && !sameSession(declared, named)) {
    throw new RestartRefused(`the file ${located.path} that herdr names for pane ${paneId} carries session ${declared}, not ${session.value}, so Bellwether cannot prove it is the session herdr reported. Nothing was sent to the pane.`);
  }
  // A record that names the session and a pane herdr still lists holds a live
  // copy of it, so restarting this pane would leave two.
  const held = recordHolding(session.value);
  if (held?.paneId && held.paneId !== paneId) {
    const listed = await client.paneList().catch(() => undefined);
    if (!listed) throw new RestartRefused(`Bellwether cannot read herdr's pane list, so it cannot tell whether ${held.label} still runs session ${session.value} in pane ${held.paneId}. Nothing was sent to pane ${paneId}.`);
    if (listed.some((other) => other.paneId === held.paneId)) throw new RestartRefused(`${held.label} already names session ${session.value} in pane ${held.paneId}, which herdr still lists, so restarting pane ${paneId} would leave two copies of one session. Nothing was sent to the pane.`);
  }
  // A turn that is still running when the wait ends is the one the restart
  // cuts, and the reply says so. An idle pane loses nothing.
  let before: UnmanagedRestart['before'] = 'idle';
  let waitedMs: number | undefined;
  if (pane.agentStatus === 'working') {
    const wait = await waitForTurnEnd(client, label, { paneId, tabId: pane.tabId }, { timeoutMs: waitTimeoutMs, readAtDeadline: true, onTimeout: 'give-up', signal: hooks.signal });
    waitedMs = wait?.waitedMs;
    if (wait?.ended === 'gone') throw new RestartRefused(`pane ${paneId} went away while its turn was ending, so nothing was restarted.`);
    before = wait?.timedOut ? 'turn-cut' : 'turn-ended';
  }
  const resume = resumeArgs(kind, session);
  const command = `${kind} ${resume.join(' ')}`;
  // A harness whose channels the pane's environment would silence is refused
  // before any key goes out, so the session is left where it runs.
  const envRefusal = entry.envRefusal?.({ ...(pane.cwd ? { cwd: pane.cwd } : {}), env: process.env });
  if (envRefusal) throw new RestartRefused(`${label} in pane ${paneId} was not restarted, and nothing was sent to it: ${envRefusal}`);
  const quit = await quitHarness(client, { name: label, kind, paneId }, { timeoutMs: hooks.quitTimeoutMs, shellTimeoutMs: hooks.shellTimeoutMs, signal: hooks.signal, log: hooks.log, allowMidTurn: before === 'turn-cut' }).catch((error: unknown): QuitResult => ({ ended: 'not-reusable', reason: (error as Error).message }));
  if (quit.ended === 'not-reusable') {
    const next = quit.holds === 'draft' ? ' Send it or clear it, then restart.' : '';
    throw new RestartRefused(`${label} in pane ${paneId} was not restarted, and nothing was sent to it: ${quit.reason}${next}`);
  }
  if (quit.ended === 'pane-gone') throw new RestartRefused(`pane ${paneId} closed with its ${kind} harness, so the pane is gone and the session is not running. Bellwether opened no new pane for it. Start it again where you want it with \`${command}\`.`);
  if (quit.ended === 'no-prompt') throw new RestartRefused(`the ${kind} harness left pane ${paneId}, and a program other than its shell has the foreground there now, so Bellwether will not type a start into it. No ${kind} session runs now, and nothing opened a pane: start \`${command}\` where you want it.`);
  // The pane keeps its own shell and its tab: the line changes into the
  // harness's directory and runs the program through `env`, as a kept child
  // pane does (issue #420).
  try {
    await startHarness(client, { name: agentNameFor(pane.name, label), kind, paneId, args: resume, inPlace: { ...(pane.cwd ? { cwd: pane.cwd } : {}), env: {}, unset: [] } }, hooks.signal);
  } catch (error) {
    throw new RestartRefused(`pane ${paneId} is at its shell, and ${kind} did not start there, so the session is not running: ${(error as Error).message} Start it with \`${command}\` in that pane.`);
  }
  const agent = await agentAfterStart(client, kind, paneId, hooks);
  const reported = agent.session?.value;
  const matched = sameSession(reported, session.value);
  let reused: string | undefined;
  if (held) {
    reused = held.label;
    // A child's record takes the pane through the module that owns that field.
    // A parent session's record follows its session to the pane on the daemon's
    // next pass, which is where that write belongs (src/core/parent-pane.ts).
    if (held.kind === 'child' && held.childId) updateChild(held.parentId, held.childId, (child) => paneOpened(child, { paneId, tabId: pane.tabId }, false));
  }
  hooks.log?.(`restart of ${label}: kept pane ${paneId} for the same session, ${before}, ${!agent.named ? 'herdr has named no session for the pane yet' : matched ? 'the session matched' : 'herdr reported another session'}`);
  logRestart({ outcome: 'restarted', target: 'agent', pane: paneId, tab: pane.tabId, kind, session: session.value, keptPane: true, was: before, ...(waitedMs !== undefined ? { waitedMs } : {}), ...(agent.named ? { sessionMatched: matched } : { sessionReported: false }), ...(reused ? { record: reused } : {}) });
  return { paneId, tabId: pane.tabId, label, kind, session: session.value, command, before, ...(waitedMs !== undefined ? { waitedMs } : {}), ...(reported ? { reported } : {}), ...(agent.named ? { sessionMatched: matched } : { sessionReported: false }), ...(reused ? { reused } : {}) };
}

/** What a restart of a pane no registry holds says it interrupted, and what became of the session there. */
function unmanagedReply(outcome: UnmanagedRestart, waitTimeoutMs: number): string {
  const was =
    outcome.before === 'idle'
      ? 'The pane was idle before the restart, so no turn was lost.'
      : outcome.before === 'turn-ended'
        ? 'herdr reported it working, and its turn ended before the restart, so no turn was lost.'
        : `herdr reported it working, and it had not ended a turn within ${waitTimeoutMs} ms, so the turn it was in is gone.`;
  const session =
    outcome.sessionReported === false
      ? 'herdr named no session for the pane afterwards, so Bellwether compared none: read the pane with agent_read before trusting it.'
      : outcome.sessionMatched
        ? 'herdr names the same session for the pane.'
        : `herdr names session ${outcome.reported} for the pane, not ${outcome.session}, so read it with agent_read before trusting it.`;
  const record = outcome.reused
    ? `The record of ${outcome.reused} already held this session; the daemon points it at pane ${outcome.paneId}, so the topology shows the session once.`
    : "Bellwether recorded nothing for it: the session reports to no parent, and this session's children are as they were.";
  return `Restarted ${outcome.label} in pane ${outcome.paneId}, keeping tab ${outcome.tabId}, with \`${outcome.command}\` on the same session. ${was} ${session} ${record}`;
}

/**
 * The agent_restart tool. It resolves the target, refuses what it must, and
 * either acts and answers with the new identity or, for the caller itself,
 * records the request, arms the deferred act and answers first.
 */
export async function runAgentRestart(client: HerdrClient, ownParentId: string, caller: CallerIdentity, hooks: RestartHooks, target?: string, waitSeconds?: number, change?: RouteChange, childOnly = false, nudge: string | false = RESTART_NUDGE): Promise<string> {
  const replyBy = Date.now() + REPLY_BY_MS;
  const nudging: Pick<RestartOptions, 'nudge' | 'replyBy'> = nudge === false ? {} : { nudge, replyBy };
  const changing = change && Object.values(change).some((value) => value !== undefined);
  // A child registered on another machine belongs to its parent's daemon.
  if (!target && caller.childId && readRelayRecord(caller.childId) && !childOfCaller(caller)) {
    throw new RestartRefused(`This session is child ${caller.childId}, registered on another machine, and only its parent's daemon can restart it in place. Report home and ask the parent to run agent_restart.`);
  }
  const resolved = await resolveRestartTarget(client, ownParentId, caller, target, changing, childOnly);
  const waitTimeoutMs = waitFor(waitSeconds, hooks);
  if (resolved.kind === 'child') {
    if (resolved.self) return deferChildRestart(client, ownParentId, resolved.parent, resolved.child, caller, hooks, changing ? change : undefined, nudge);
    // A parent may widen its own child's line, only as far as its own line runs (issue #884).
    const argWho = resolved.parent.id === ownParentId ? parentArgWho(resolved.parent) : OTHER_ARG_WHO;
    const outcome = await restartChild(client, resolved.parent.id, resolved.child.id, hooks, { wait: true, waitTimeoutMs, ...(changing ? { change } : {}), ...nudging, argWho });
    const where = outcome.samePane ? `kept ${paneWords(outcome)} and started ${outcome.kind} there` : `closed pane ${outcome.oldPane}, started ${outcome.kind} in ${paneWords(outcome)}`;
    const why = outcome.newTabReason ? ` ${outcome.newTabReason}` : '';
    const { taken } = takeUntoldDecisions(resolved.parent.id, resolved.child.id);
    const decided = taken.length ? `\n${describeDecisions(outcome.name, taken)}` : '';
    return `Restarted ${outcome.name} (child ${outcome.id})${outcome.host ? ` on machine ${outcome.host}` : ''}: ${where} with ${outcome.command}.${why}${outcome.argChange ?? ''}${outcome.channelChange ?? ''}${outcome.route ? ` ${outcome.route}` : ''} ${matchNote(outcome)}${waitNote(outcome)}${outcome.routeNote ? `\n${outcome.routeNote}` : ''}${outcome.modelNote ? `\n${outcome.modelNote}` : ''}${outcome.channelNote ? `\n${outcome.channelNote}` : ''}${nudgeLine(nudge, outcome)}${decided}${outcome.unconnected ? `\nNot done: ${outcome.unconnected}` : ''}\nherdr link: ${herdrLink('pane', outcome.newPane)}`;
  }
  if (resolved.kind === 'parent') {
    // A session restarts itself under a change as a child does: the request is
    // checked and recorded now, and the act runs once its turn ends.
    if (resolved.self) return deferParentRestart(client, resolved.parent, caller, hooks, changing ? change : undefined, nudge);
    const outcome = await restartParent(client, resolved.parent.id, hooks, { wait: true, waitTimeoutMs, ...(changing ? { change } : {}), ...nudging });
    const where = outcome.samePane ? `kept ${paneWords(outcome)}` : `${outcome.oldPane ? `closed pane ${outcome.oldPane}, ` : ''}started ${outcome.kind} in ${paneWords(outcome)}`;
    const why = outcome.newTabReason ? ` ${outcome.newTabReason}` : '';
    const started = outcome.samePane ? ` and started ${outcome.kind} there` : '';
    return `Restarted ${outcome.name}: ${where}${started} with ${outcome.command}, on the same session.${why}${outcome.argChange ?? ''}${outcome.channelChange ?? ''}${outcome.route ? ` ${outcome.route}` : ''} ${matchNote(outcome)}${waitNote(outcome)}${outcome.channelNote ? `\n${outcome.channelNote}` : ''}${channelWords(outcome)}${nudgeLine(nudge, outcome)}\nherdr link: ${herdrLink('pane', outcome.newPane)}`;
  }
  if (changing) throw new RestartRefused(`via, model, key_file, provider, reads, add_channels, remove_channels, add_args and remove_args change how a session starts, and pane ${resolved.pane.paneId} holds no session a Bellwether registry names. Drop them, or name a child or a parent session.`);
  const pane = resolved.pane;
  const outcome = await restartUnmanagedPane(client, pane, hooks, waitTimeoutMs);
  // No registry holds the session, so no adapter connection is known for it, and a pane Bellwether did not start takes no keys from it.
  const untold = nudge === false ? '' : '\nNudge: none sent, because no Bellwether registry holds this session, so Bellwether has no connection to its adapter, and it never types into a pane it did not start.';
  return `${unmanagedReply(outcome, waitTimeoutMs)}${untold}\nherdr link: ${herdrLink('pane', outcome.paneId)}`;
}

/**
 * The nudge a call asks for, from its `nudge` and `nudge_text`: the words the
 * session reads, or false for none. A call that turns the nudge off and names
 * its words, or names empty words, is refused before anything closes.
 */
export function checkNudge(nudge: unknown, text: unknown): string | false {
  if (nudge !== undefined && typeof nudge !== 'boolean') throw new RestartRefused('nudge takes true or false, so nothing was restarted: true, the default, sends the session a nudge once it comes back, and false sends none.');
  if (text !== undefined && typeof text !== 'string') throw new RestartRefused('nudge_text takes the words the session reads once it comes back, as a string, so nothing was restarted.');
  if (nudge === false && text !== undefined) throw new RestartRefused('nudge_text names the words of a nudge, and nudge false sends none, so nothing was restarted. Drop one of the two.');
  if (typeof text === 'string' && !text.trim()) throw new RestartRefused(`nudge_text is empty, so nothing was restarted. Name the words the session reads, leave it out for "${RESTART_NUDGE}", or pass nudge false to send none.`);
  if (nudge === false) return false;
  return typeof text === 'string' ? text.trim() : RESTART_NUDGE;
}

/** The reply's line for the nudge, or nothing when the caller turned it off. */
function nudgeLine(nudge: string | false, outcome: Pick<RestartOutcome, 'nudge'>): string {
  if (nudge === false) return '';
  return `\nNudge "${nudge}": ${outcome.nudge ?? 'none sent, because the restart gave no answer about it.'}`;
}

/** What a self-restart's reply says about the nudge the act will send. */
function nudgePromise(nudge: string | false): string {
  return nudge === false ? '' : ` Once the new session connects, Bellwether sends it "${nudge}" in its own session, so it carries on without waiting for a message.`;
}

/** The nudge a request on the record asks the act to send: its words, the default for a request that names none, or nothing. */
function requestedNudge(holder: { restartNudge?: string | false }): Pick<RestartOptions, 'nudge'> {
  if (holder.restartNudge === false) return {};
  return { nudge: holder.restartNudge ?? RESTART_NUDGE };
}

/** The bound a deferred self-restart waits under, in words. */
function boundWords(hooks: RestartHooks): string {
  const ms = hooks.deferTimeoutMs ?? RESTART_DEFER_MS;
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${(ms / 1000).toFixed(1)} s`;
}

/** The live children of a session's own registry that herdr reports working. */
function workingChildren(sessionParentId: string): ChildRecord[] {
  return (readParent(sessionParentId)?.children ?? []).filter((entry) => !entry.exitedAt && entry.lastStatus === 'working');
}

/** The messages that reached a child's model since a time, by either path: read, or typed. A message still pushed or in doubt started no turn. */
function messagesSince(child: ChildRecord | undefined, since: string): number {
  return (child?.messages ?? []).filter((message) => message.at >= since && reachedModel(message)).length;
}

/**
 * What a pending self-restart waits for, as one paragraph: the pane and the
 * status herdr reports for it, what came in since the request, and when the
 * wait gives up (issue #188).
 */
export function restartWaitText(who: string, requestedAt: string, wait: RestartWait | undefined, facts: { held?: number; messages?: number; working?: ChildRecord[] }): string {
  const pane = wait?.paneId ?? 'its pane';
  const status = wait?.status ? `herdr reports it ${wait.status}${wait.statusSince ? ` since ${wait.statusSince}` : ''}` : 'herdr has reported no status for it yet';
  const held = facts.held ? ` Bellwether holds ${facts.held} event${facts.held === 1 ? '' : 's'} for the new session, so they do not start another turn.` : '';
  const messages = facts.messages ? ` ${facts.messages} message${facts.messages === 1 ? '' : 's'} reached the session since the request, each a turn of its own.` : '';
  const working = facts.working?.length ? ` ${facts.working.length} of its children ${facts.working.length === 1 ? 'is' : 'are'} working: ${facts.working.map((entry) => entry.name).join(', ')}.` : '';
  const until = wait?.until ? ` At ${wait.until} it reads the pane from herdr once more: idle restarts it, and anything else gives up and says why.` : '';
  return `${who} has a restart pending since ${requestedAt}. It waits for pane ${pane} to end its turn, and ${status}.${held}${messages}${working}${until}`;
}

/** Why a wait that ran out did not restart the session, naming what held it. */
function stallReason(pane: string, wait: RestartWait | undefined, bound: string, facts: { messages: number; working: ChildRecord[]; error: string }): string {
  const status = wait?.status;
  const parts = [
    status && status !== 'unknown'
      ? `pane ${pane} did not end a turn within ${bound}: herdr reported it ${status}${wait?.statusSince ? ` since ${wait.statusSince}` : ''}, so the turn was live the whole time`
      : `herdr reported no status for pane ${pane} within ${bound}, nor when the daemon read the pane at the deadline, so the daemon could not tell that its turn had ended`,
  ];
  if (facts.messages) parts.push(`${facts.messages} message${facts.messages === 1 ? '' : 's'} reached the session during the wait`);
  if (facts.working.length) parts.push(`${facts.working.length} of its children ${facts.working.length === 1 ? 'was' : 'were'} working (${facts.working.map((entry) => entry.name).join(', ')})`);
  const timeout = /still \S+ after/.test(facts.error) ? '' : ` (${facts.error})`;
  return `${parts.join('; ')}${timeout}. Nothing was closed. End the turn and call agent_restart again, or ask the parent or the operator to restart it.`;
}

/** The clause a reply adds when its request replaces one that nothing was waiting on. */
function replaces(orphan: string | undefined): string {
  return orphan ? ` It replaces the request from ${orphan}, which nothing was waiting on.` : '';
}

/** Why a deferred act that refused after its wait ended its request (issue #220). */
function refusedReason(message: string): string {
  return `the restart did not run: ${message.replace(/\.?\s*$/, '.')} Call agent_restart again once the cause is settled.`;
}

/** The bound a new request or a new wait carries: no request waits without one. */
function boundFor(paneId: string, hooks: RestartHooks, now = Date.now()): { paneId: string; until: string } {
  return { paneId, until: new Date(now + (hooks.deferTimeoutMs ?? RESTART_DEFER_MS)).toISOString() };
}

/** What a second call on a request that waits on the operator's card is told. */
function cardWaitText(who: string, card: { card: string; until: string }): string {
  return `${who} has a restart waiting on the operator's approval of a wider launch line: your-attention card ${card.card}, which the operator answers by ${card.until}. Bellwether restarts it once the operator approves and its turn ends.`;
}

/** Why a request found taken by an act whose daemon is gone ends (step 4 of docs/design-matrix.md). */
const ACT_LOST_REASON = 'the daemon that ran the restart stopped before the act answered, so its outcome is the record as the act left it: agent_list shows whether the child runs. Call agent_restart again if it does not.';

async function deferChildRestart(client: HerdrClient, ownParentId: string, parent: ParentRecord, childNow: ChildRecord, caller: CallerIdentity, hooks: RestartHooks, change: RouteChange | undefined, nudge: string | false): Promise<string> {
  const child = readParent(parent.id)?.children.find((entry) => entry.id === childNow.id) ?? childNow;
  if (child.restartRequestedAt && child.restartWait) return restartWaitText(`${child.name} (child ${child.id})`, child.restartRequestedAt, child.restartWait, { held: hooks.held?.(), messages: messagesSince(child, child.restartRequestedAt), working: workingChildren(ownParentId) });
  if (child.restartRequestedAt && child.restartCard) return cardWaitText(`${child.name} (child ${child.id})`, child.restartCard);
  // A request with no wait on its record has nothing that would ever end it (issue #220): a new call replaces it.
  const orphan = child.restartRequestedAt;
  if (!hooks.defer) throw new RestartRefused('This daemon cannot defer a restart, so it cannot restart the session that asked.');
  if (hostOf(child) !== LOCAL_HOST) throw new RestartRefused(`${child.name} runs on machine ${hostOf(child)}, and this daemon only restarts agents on its own machine.`);
  requireAuthority(child, 'restart', {}, (message) => new RestartRefused(message));
  const session = sessionOf(child);
  if (!session) throw new RestartRefused(await withSessionCause(`${child.name} (child ${child.id}, pane ${child.paneId || 'none'}) has no recorded session, so agent_restart cannot reopen it. Resume it once with agent_spawn and resume, which records the session herdr reports.`, client, requireHarness(child.kind), child));
  const resume = resumeArgs(child.kind, session);
  // A wrong route, reads for a harness that takes none, or a channel no
  // harness entry loads, is refused now, while the caller can still read why.
  const launch = nextLaunch(child, change ?? {}, 'restarted');
  const launched = restartChannels(child, change?.channels);
  if (change?.reads?.length && !requireHarness(child.kind).launchReads) throw new RestartRefused(readsRefusal(requireHarness(child.kind), child.name));
  const paneId = caller.paneId ?? child.paneId;
  if (!paneId) throw new RestartRefused(`${child.name} (child ${child.id}) is in no pane the daemon can watch, so it cannot tell when this turn ends. Ask the parent to restart it with agent_restart.`);
  const now = Date.now();
  const at = new Date(now).toISOString();
  // A widening waits on the operator's card first, and the turn's wait comes
  // after the approval (issue #884).
  const argDecision = childArgDecision(child, change?.args, { kind: 'self', who: 'itself' }, at);
  let recorded = false;
  if (argDecision.needsApproval) {
    const asked = await postWideningCard(child.kind, child.name, session.value, argDecision, change?.args?.add ?? [], at, cardUntil(hooks, now), hooks, { paneId });
    const { card, until } = asked;
    updateChild(parent.id, child.id, (entry) => {
      recorded = restartAwaitingCard(entry, at, asked, change, nudge);
    });
    if (!recorded) throw new RestartRefused(`${child.name} (child ${child.id}) has a restart under way already, so this request was not recorded. Call agent_restart again once it has come back.`);
    hooks.defer(`child:${child.id}`, () => waitChildCardApproval(client, ownParentId, parent.id, child.id, hooks));
    const flags = (change?.args?.add ?? []).join(' ');
    return `Restart requested for ${child.name} (child ${child.id}), which asks to widen what it may do without asking (${argDecision.widenings.join(', ')}), so it waits on the operator. Bellwether asked the operator on your-attention card ${card} to approve adding ${flags} to its launch line; the line now is ${argDecision.current.length ? argDecision.current.join(' ') : '(no extra arguments)'}. Once the operator approves, the daemon restarts it on the same session once this turn ends, keeping the same child id, and Bellwether holds the events bound for this session until then. If the operator declines, or the card goes unanswered until ${until}, the session stays as it is and Bellwether tells you why.`;
  }
  updateChild(parent.id, child.id, (entry) => {
    recorded = restartRequested(entry, at, boundFor(paneId, hooks, now), change, nudge);
  });
  if (!recorded) throw new RestartRefused(`${child.name} (child ${child.id}) has a restart under way already, so this request was not recorded. Call agent_restart again once it has come back.`);
  hooks.hold?.(true);
  hooks.defer(`child:${child.id}`, () => deferredChildRestart(client, ownParentId, parent.id, child.id, paneId, child.tabId, hooks));
  const moved = routeMove(child.route, launch);
  const channels = channelOutcome(launched, child.kind);
  const args = argWords(argDecision);
  return `Restart requested for ${child.name} (child ${child.id}).${replaces(orphan)} Once this turn ends, the daemon restarts it on the same session with ${commandWords(child.kind, resume, launch)}, keeping the same child id, so its history and receipts continue. It keeps pane ${paneId} when the harness can leave it cleanly, and opens a new tab when it cannot.${args}${moved ? ` ${moved}` : ''}${channels.channelChange ?? ''}${channels.channelNote ? `\n${channels.channelNote}` : ''} Until then Bellwether holds the events bound for this session, which the new session receives.${nudgePromise(nudge)} If the turn has not ended within ${boundWords(hooks)}, the daemon reads the pane from herdr once: idle restarts it, and anything else gives up and says what held it. Finish your reply first; the session carries on either way.`;
}

/**
 * Wait on the operator's card for a widening self-restart of a child, and
 * take the answer: an approval arms the ordinary wait for the turn to end and
 * restarts the child; a declined, expired or unwatchable card ends the request
 * and tells the child why (issue #884).
 */
async function waitChildCardApproval(client: HerdrClient | undefined, sessionParentId: string, parentId: string, childId: string, hooks: RestartHooks): Promise<void> {
  const first = readParent(parentId)?.children.find((entry) => entry.id === childId);
  if (!first?.restartCard || !first.restartRequestedAt) return;
  const card = first.restartCard;
  const agent = argCardAgent(first.kind, first.session?.value);
  if (!agent) return;
  const answer = await waitForCard(agent, card, hooks);
  if (hooks.signal?.aborted) return;
  if (answer.kind === 'approved') {
    let moved = false;
    updateChild(parentId, childId, (entry) => {
      moved = restartApproved(entry, answer.at);
    });
    if (!moved) return;
    await ackCardAnswer(card.card, hooks);
    const now = readParent(parentId)?.children.find((entry) => entry.id === childId);
    const paneId = now?.restartWait?.paneId ?? now?.paneId ?? first.paneId;
    if (!paneId) {
      updateChild(parentId, childId, (entry) => {
        restartStalled(entry, NO_PANE_REASON);
      });
      return;
    }
    hooks.log?.(`arg card ${card.card} approved at ${answer.at}: restarting ${first.name} (child ${childId})`);
    await deferredChildRestart(client, sessionParentId, parentId, childId, paneId, now?.tabId ?? first.tabId, hooks, { freshOnly: false });
    return;
  }
  const reason = cardRefusalReason(card.card, card.until, answer, first.name);
  let stalled = false;
  updateChild(parentId, childId, (entry) => {
    stalled = restartStalled(entry, reason);
  });
  if (answer.kind === 'unverified') hooks.log?.(`arg card ${card.card}: ${answer.why}`);
  if (answer.kind === 'declined' || answer.kind === 'expired' || answer.kind === 'unverified') await ackCardAnswer(card.card, hooks);
  if (!stalled) return;
  hooks.log?.(`restart of ${first.name} (child ${childId}) did not run: ${reason}`);
  logRestart({ outcome: 'refused', target: 'child', parent: parentId, child: childId, name: first.name, error: reason });
  if (hostOf(first) === LOCAL_HOST) await tellChild(parentId, childId, `Your restart did not run: ${reason}`, hooks, client);
  else await tellFarChild(parentId, childId, `Your restart did not run: ${reason}`, hooks);
}

/** Tell a child on this machine, in its own session, what became of a request it made, without typing into its pane. */
async function tellChild(parentId: string, childId: string, text: string, hooks: RestartHooks, client: HerdrClient | undefined): Promise<void> {
  const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
  if (!child || hostOf(child) !== LOCAL_HOST) return;
  const herdr = client ?? (hooks.herdrFor ? await hooks.herdrFor(LOCAL_HOST, child.paneHerdr).catch(() => undefined) : undefined);
  if (!herdr || !hooks.inbox) return;
  const id = `m-${crypto.randomBytes(4).toString('hex')}`;
  const said = await messageChild({ herdr, parentId, from: NUDGE_FROM, child, text, inbox: hooks.inbox, id, awaitSession: true, hold: true, typing: false }).then(
    (outcome) => outcome.text,
    (error: unknown) => `not delivered: ${(error as Error).message}`,
  );
  hooks.log?.(`restart of ${child.name} did not run; told it as message ${id}: ${said}`);
}

/**
 * The parent's side of a restart a child asked for from the machine it runs on
 * (issue #880). The request goes on the child's record here, where the
 * parent's service waits for the child's turn to end on that machine's herdr
 * and then restarts it there, through the relay-restart the parent's own
 * agent_restart sends. The answer goes back to the child in the relay-ack. A
 * refusal throws, and its message is the answer. A request while another waits
 * is answered with that wait, and writes nothing.
 */
export async function acceptRestartFromAfar(parentId: string, childId: string, request: SelfRestartAsk, receipt: string, hooks: RestartHooks = {}): Promise<string> {
  const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
  if (!child) throw new RestartRefused(`the daemon of parent ${parentId} holds no child ${childId}`);
  const phase = restartPhase(child);
  // A second delivery of a request this daemon already took ends with what the record says about it, and records nothing again.
  if (receipt && child.restartReceipt === receipt) {
    const askedAt = child.restartStalled?.requestedAt ?? child.restartStalled?.at;
    if (phase === 'acted') return `The restart of ${child.name} (child ${child.id}) you asked for is under way: this daemon took the request once its turn ended, and the answer its record gets says what became of the child.`;
    if (phase === 'approving' && child.restartCard) return cardWaitText(`${child.name} (child ${child.id})`, child.restartCard);
    if (phase === 'waiting' || phase === 'requested') return child.restartRequestedAt && child.restartWait ? restartWaitText(`${child.name} (child ${child.id})`, child.restartRequestedAt, child.restartWait, { messages: messagesSince(child, child.restartRequestedAt), working: [] }) : `The daemon of parent ${parentId} already took the restart of ${child.name} (child ${child.id}) this request asked for, and records nothing again.`;
    if (child.restartStalled) return `The restart of ${child.name} (child ${child.id}) you asked for${askedAt ? ` at ${askedAt}` : ''} did not run: ${child.restartStalled.reason}`;
    if (child.restartFailed) return `The restart of ${child.name} (child ${child.id}) did not bring it back: ${child.restartFailed.error}`;
    if (child.restartedAt) return `The restart of ${child.name} (child ${child.id}) you asked for already ran at ${child.restartedAt}; nothing restarted it again.`;
    // The request ended, and a resume cleared the failure it left: the record keeps the receipt and nothing asks again.
    return `The daemon of parent ${parentId} already took the restart of ${child.name} (child ${child.id}) this request asked for, and records nothing again.`;
  }
  if (child.restartRequestedAt && child.restartWait) return restartWaitText(`${child.name} (child ${child.id})`, child.restartRequestedAt, child.restartWait, { messages: messagesSince(child, child.restartRequestedAt), working: [] });
  if (child.restartRequestedAt && child.restartCard) return cardWaitText(`${child.name} (child ${child.id})`, child.restartCard);
  if (child.restartInDoubt) throw new RestartRefused(`the outcome of the last restart of ${child.name} on machine ${child.restartInDoubt.host} is unknown since ${child.restartInDoubt.at}, so a second restart could start the session twice. The daemon there keeps its answer, and this daemon takes it when the connection to ${child.restartInDoubt.host} returns; restart it after that.`);
  requireAuthority(child, 'restart', {}, (message) => new RestartRefused(message));
  const paneless = panelessRefusal(child, 'restarted');
  if (paneless) throw new RestartRefused(paneless);
  if (!sessionOf(child)) throw new RestartRefused(`${child.name} (child ${child.id}, pane ${child.paneId || 'none'}) has no recorded session, so agent_restart cannot reopen it. Resume it once with agent_spawn and resume, which records the session herdr reports.`);
  const paneId = child.paneId;
  if (!paneId) throw new RestartRefused(`${child.name} (child ${child.id}) is in no pane the daemon can watch, so it cannot tell when this turn ends.`);
  const change = selfRestartChange(request);
  const now = Date.now();
  const at = new Date(now).toISOString();
  const orphan = child.restartRequestedAt;
  // A widening waits on the operator's card, from the machine that holds the
  // record and can reach the inbox (issue #884). The child's own command line
  // rides in the request, since only its machine's daemon heard its hello.
  const argDecision = childArgDecision({ kind: child.kind, name: child.name, ...(child.argPlan ? { argPlan: child.argPlan } : {}), ...(request.argv ? { argv: request.argv } : {}) }, change?.args, { kind: 'self', who: 'itself' }, at);
  const asked = argDecision.needsApproval ? await postWideningCard(child.kind, child.name, child.session?.value, argDecision, change?.args?.add ?? [], at, cardUntil(hooks, now), hooks) : undefined;
  let recorded = false;
  updateChild(parentId, childId, (entry) => {
    recorded = restartFromAfarRequested(entry, at, { paneId, until: asked?.until ?? new Date(now + (hooks.deferTimeoutMs ?? RESTART_DEFER_MS)).toISOString() }, receipt, change, request.nudge, asked);
  });
  if (!recorded) throw new RestartRefused(`${child.name} (child ${child.id}) has a restart under way already, so this request was not recorded. Call agent_restart again once it has come back.`);
  const what = change?.via !== undefined || change?.model !== undefined ? `${change.via !== undefined ? ` via ${change.via}` : ''}${change.model !== undefined ? ` on model ${change.model}` : ''}` : '';
  const nudge = request.nudge;
  if (asked) {
    const { card, until } = asked;
    const line = argDecision.current.length ? argDecision.current.join(' ') : '(no extra arguments)';
    return `Restart requested for ${child.name} (child ${child.id}), which asks to widen what it may do without asking (${argDecision.widenings.join(', ')}), so it waits on the operator. Bellwether asked the operator on your-attention card ${card} to approve adding ${(change?.args?.add ?? []).join(' ')} to its launch line; the line now is ${line}. Once the operator approves, the daemon restarts it on the same session once this turn ends, keeping the same child id. If the operator declines, or the card goes unanswered until ${until}, the session stays as it is and Bellwether tells you why.`;
  }
  return `Restart requested for ${child.name} (child ${child.id})${what}.${replaces(orphan)} Once this turn ends, the daemon restarts it on the same session, keeping the same child id, so its history and receipts continue. It keeps pane ${paneId} when the harness can leave it cleanly, and opens a new tab when it cannot.${nudgePromise(nudge === undefined ? RESTART_NUDGE : nudge)} If the turn has not ended within ${boundWords(hooks)}, the daemon reads the pane from herdr once: idle restarts it, and anything else gives up and says what held it. Finish your reply first; the session carries on either way.`;
}

/**
 * Start the wait for a restart a far child asked for, on the parent's record
 * (issue #880). The service of the parent whose registry lists the child runs
 * it, with a full bound; `bellwether doctor` and the next call read the wait.
 */
export function armRestartFromAfar(parentId: string, childId: string, hooks: RestartHooks): boolean {
  const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
  if (!child?.restartRequestedAt || !hooks.defer) return false;
  // These hooks serve the parent's session, not the child's, so nothing is held for it.
  const { hold: _hold, held: _held, ...parentHooks } = hooks;
  if (restartPhase(child) === 'approving' && child.restartCard) {
    hooks.defer(`child:${childId}`, () => waitChildCardApproval(undefined, parentId, parentId, childId, parentHooks));
    return true;
  }
  if (!child.restartWait) return false;
  if (restartPhase(child) !== 'requested' && restartPhase(child) !== 'waiting') return false;
  const paneId = child.restartWait.paneId || child.paneId;
  if (!paneId) {
    updateChild(parentId, childId, (entry) => {
      restartStalled(entry, NO_PANE_REASON);
    });
    return false;
  }
  hooks.defer(`child:${childId}`, () => deferredChildRestart(undefined, parentId, parentId, childId, paneId, child.tabId, parentHooks));
  return true;
}

async function deferParentRestart(client: HerdrClient, record: ParentRecord, caller: CallerIdentity, hooks: RestartHooks, change: RouteChange | undefined, nudge: string | false): Promise<string> {
  if (record.restartRequestedAt && record.restartWait) return restartWaitText('This session', record.restartRequestedAt, record.restartWait, { held: hooks.held?.(), working: workingChildren(record.id) });
  if (record.restartRequestedAt && record.restartCard) return cardWaitText('This session', record.restartCard);
  const orphan = record.restartRequestedAt;
  if (!hooks.defer) throw new RestartRefused('This daemon cannot defer a restart, so it cannot restart the session that asked.');
  const plan = parentSessionPlan(record);
  // A wrong route, or a model its routes file does not know, is refused now,
  // while the caller can read why, and the act runs on the change recorded
  // here rather than on one read again after the turn (issue #188).
  const requested = change ?? {};
  const launch = parentLaunch(record, requested);
  // Refused now, while the caller can read why, and decided once the act runs (issue #561).
  const launched = parentChannels(record, requested);
  // The launch arguments are checked the same way (issue #884).
  const now = Date.now();
  const at = new Date(now).toISOString();
  let argsDecision: ArgDecision;
  try {
    argsDecision = decideArgs({ kind: plan.kind, name: `session ${record.id}`, ...(record.argPlan ? { plan: record.argPlan } : {}), ...(record.argv ? { argv: record.argv } : {}) }, requested.args, { kind: 'self', who: 'itself' }, at);
  } catch (error) {
    if (error instanceof ArgRefused) throw new RestartRefused(`This session was not restarted: ${error.message}`);
    throw error;
  }
  if (!argsDecision.needsApproval) {
    const args = parentArgs(record, launch, plan.resume, launched, argsDecision.extra);
    const paneId = record.paneId ?? caller.paneId;
    if (!paneId) throw new RestartRefused(`This session is in no herdr pane the daemon knows, so it cannot tell when this turn ends. Ask the operator to restart it.`);
    let recorded = false;
    mutateParent(record.id, (parentRecord) => {
      recorded = restartRequested(parentRecord, at, boundFor(paneId, hooks, now), Object.keys(requested).length ? requested : undefined, nudge);
    });
    if (!recorded) throw new RestartRefused('This session has a restart under way already, so this request was not recorded. Call agent_restart again once it has come back.');
    hooks.hold?.(true);
    hooks.defer(`parent:${record.id}`, () => deferredParentRestart(client, record.id, paneId, hooks));
    const what = requested.via !== undefined || requested.model !== undefined ? `${launchWords(launch)} ` : '';
    const argsWords = argWords(argsDecision);
    return `Restart requested.${replaces(orphan)} Once this turn ends, the daemon restarts ${plan.kind} on the same session with ${args.join(' ')} in ${record.cwd}. It keeps this pane (${paneId}) when the harness can leave it cleanly, and opens a new tab when it cannot. ${what}${argsWords ? `${argsWords} ` : ''}Until then Bellwether holds the events bound for this session, which the new session receives.${nudgePromise(nudge)} If the turn has not ended within ${boundWords(hooks)}, the daemon reads the pane from herdr once: idle restarts it, and anything else gives up and says what held it. Finish your reply first; the session carries on either way.`;
  }
  const asked = await postWideningCard(plan.kind, `session ${record.id}`, plan.session, argsDecision, requested.args?.add ?? [], at, cardUntil(hooks, now), hooks, { paneId: record.paneId ?? caller.paneId, shown: `top-level ${plan.kind}`, session: record.id });
  const { card, until } = asked;
  let recorded = false;
  mutateParent(record.id, (parentRecord) => {
    recorded = restartAwaitingCard(parentRecord, at, asked, Object.keys(requested).length ? requested : undefined, nudge);
  });
  if (!recorded) throw new RestartRefused('This session has a restart under way already, so this request was not recorded. Call agent_restart again once it has come back.');
  hooks.defer(`parent:${record.id}`, () => waitParentCardApproval(client, record.id, hooks));
  const line = argsDecision.current.length ? argsDecision.current.join(' ') : '(no extra arguments)';
  return `Restart requested. This request widens what the session may do without asking (${argsDecision.widenings.join(', ')}), so it waits on the operator: Bellwether asked the operator on your-attention card ${card} to approve adding ${(requested.args?.add ?? []).join(' ')} to the line now (${line}). Once the operator approves and this turn ends, the daemon restarts ${plan.kind} on the same session, keeping this pane when the harness can leave it cleanly, and opens a new tab when it cannot. Bellwether holds the events bound for this session until then. If the operator declines, or the card goes unanswered until ${until}, the session stays as it is and Bellwether tells you why.`;
}

/** What the agent id of a parent session's card is, or undefined when its kind is unknown. */
function parentCardAgent(plan: ReturnType<typeof parentSessionPlan>): string | undefined {
  return argCardAgent(plan.kind, plan.session);
}

/**
 * Wait on the operator's card for a widening self-restart of a parent session,
 * and take the answer: an approval waits for the turn to end and restarts the
 * session; a declined, expired or unwatchable card ends the request and tells
 * the session why (issue #884).
 */
async function waitParentCardApproval(client: HerdrClient, parentId: string, hooks: RestartHooks): Promise<void> {
  const record = readParent(parentId);
  if (!record?.restartCard || !record.restartRequestedAt) return;
  const card = record.restartCard;
  const plan = parentSessionPlan(record);
  const agent = parentCardAgent(plan);
  if (!agent) return;
  const answer = await waitForCard(agent, card, hooks);
  if (hooks.signal?.aborted) return;
  if (answer.kind === 'approved') {
    let moved = false;
    mutateParent(parentId, (parentRecord) => {
      moved = restartApproved(parentRecord, answer.at);
    });
    if (!moved) return;
    await ackCardAnswer(card.card, hooks);
    const after = readParent(parentId);
    const paneId = after?.restartWait?.paneId ?? after?.paneId;
    if (!paneId) {
      mutateParent(parentId, (parentRecord) => {
        restartStalled(parentRecord, NO_PANE_REASON);
      });
      return;
    }
    hooks.log?.(`arg card ${card.card} approved at ${answer.at}: restarting session ${parentId}`);
    await deferredParentRestart(client, parentId, paneId, hooks, { freshOnly: false });
    return;
  }
  const reason = cardRefusalReason(card.card, card.until, answer, 'This session');
  let stalled = false;
  mutateParent(parentId, (parentRecord) => {
    stalled = restartStalled(parentRecord, reason);
  });
  if (answer.kind === 'unverified') hooks.log?.(`arg card ${card.card}: ${answer.why}`);
  if (answer.kind === 'declined' || answer.kind === 'expired' || answer.kind === 'unverified') await ackCardAnswer(card.card, hooks);
  if (!stalled) return;
  hooks.log?.(`restart of session ${parentId} did not run: ${reason}`);
  logRestart({ outcome: 'refused', target: 'parent', parent: parentId, error: reason });
  const text = `Your restart did not run: ${reason}`;
  if (!hooks.notifySelf?.(parentId, text)) {
    mutateParent(parentId, (parentRecord) => {
      parentRecord.restartNotice = { at: new Date().toISOString(), text };
    });
  }
}

/** Keep the status herdr reports for the waiting pane on the record, for a second call and doctor. */
export function noteStatus(update: (change: (wait: RestartWait) => void) => void): (status: string) => void {
  return (status) => update((wait) => waitStatusSeen(wait, status));
}

/** The deferred half: wait for the caller's turn to end, then restart it in place. A child on another machine (issue #880) is waited on through that machine's herdr and restarted there over the relay. */
async function deferredChildRestart(...args: Parameters<typeof runDeferredChildRestart>): Promise<void> {
  const [, , , childId, , , hooks] = args;
  await whileLive(hooks, `child:${childId}`, () => runDeferredChildRestart(...args));
}

/** Count an act as running while it does. */
async function whileLive(hooks: RestartHooks, key: string, act: () => Promise<void>): Promise<void> {
  hooks.liveActs?.add(key);
  try {
    await act();
  } finally {
    hooks.liveActs?.delete(key);
  }
}

async function runDeferredChildRestart(client: HerdrClient | undefined, sessionParentId: string, parentId: string, childId: string, paneId: string, tabId: string | undefined, hooks: RestartHooks, options: { freshOnly?: boolean } = {}): Promise<void> {
  const first = readParent(parentId)?.children.find((entry) => entry.id === childId);
  const name = first?.name ?? childId;
  const host = first ? hostOf(first) : LOCAL_HOST;
  const far = host !== LOCAL_HOST;
  const timeoutMs = hooks.deferTimeoutMs ?? RESTART_DEFER_MS;
  // A far child's caller was answered long ago and holds no record here, so a request that cannot run is told in its session, as the parent's agent_restart tells a working child.
  const tell = async (reason: string): Promise<void> => {
    if (!far) return;
    const said = `The restart of ${name} you asked for${first?.restartRequestedAt ? ` at ${first.restartRequestedAt}` : ''} did not run: ${reason}`;
    await tellFarChild(parentId, childId, said, hooks);
  };
  const onStatus = noteStatus((change) =>
    updateChild(parentId, childId, (entry) => {
      if (entry.restartWait) change(entry.restartWait);
    }),
  );
  // A child on another machine is waited on through that machine's herdr, as the watcher follows its pane.
  let clientNow = client;
  try {
    try {
      let missingClient: string | undefined;
      if (far) {
        try {
          clientNow = hooks.herdrFor ? await hooks.herdrFor(host, first?.paneHerdr) : undefined;
        } catch (error) {
          clientNow = undefined;
          missingClient = (error as Error).message;
        }
        if (!clientNow) throw new RestartRefused(missingClient ? `Bellwether could not reach herdr on machine ${host}: ${missingClient}` : `this daemon holds no herdr client for machine ${host}`);
      }
      if (!clientNow) throw new RestartRefused('this daemon holds no herdr client for the machine the child runs on');
      await waitForTurnEnd(clientNow, name, { paneId, tabId }, { timeoutMs, freshOnly: options.freshOnly ?? true, readAtDeadline: true, signal: hooks.signal, onStatus });
    } catch (error) {
      // A daemon that stops mid-wait leaves the marker for its next start.
      if (hooks.signal?.aborted) return;
      const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
      const reason = stallReason(paneId, child?.restartWait, boundWords(hooks), { messages: child?.restartRequestedAt ? messagesSince(child, child.restartRequestedAt) : 0, working: far ? [] : workingChildren(sessionParentId), error: (error as Error).message });
      updateChild(parentId, childId, (entry) => {
        restartStalled(entry, reason);
      });
      hooks.log?.(`deferred restart of ${childId} did not run: ${reason}`);
      logRestart({ outcome: 'timeout', target: 'child', parent: parentId, child: childId, error: reason });
      await tell(reason);
      return;
    }
    const current = readParent(parentId)?.children.find((entry) => entry.id === childId);
    if (!current?.restartRequestedAt) return;
    // The wait stays on the record until the act ends, so a request is never
    // left pending with nothing that would end it (issue #220).
    // The nudge and the launch change the request asked for, read before the act takes them off the record.
    const nudge = requestedNudge(current);
    const change = far ? current.restartRoute : undefined;
    const argWho = selfArgWho(current.restartRoute);
    if (far) {
      // A far act writes its outcome on the record through the answer, so the request moves to acted here, with the act's bound.
      let taken = false;
      updateChild(parentId, childId, (entry) => {
        taken = restartTaken(entry, paneId);
      });
      if (!taken) return;
    }
    try {
      const outcome = await restartChild(clientNow as HerdrClient, parentId, childId, hooks, { ...nudge, argWho, ...(far && change ? { change } : {}) });
      if (outcome.nudge) hooks.log?.(`deferred restart of ${childId}: nudge: ${outcome.nudge}`);
      if (far && outcome.modelNote) await tellFarChild(parentId, childId, `Your restart finished. ${outcome.modelNote}`, hooks);
    } catch (error) {
      const message = (error as Error).message;
      hooks.log?.(`deferred restart of ${childId} failed: ${message}`);
      // An act refused before it closed anything still holds the request open.
      let refused = false;
      updateChild(parentId, childId, (entry) => {
        refused = restartStalled(entry, refusedReason(message));
      });
      if (refused) {
        logRestart({ outcome: 'refused', target: 'child', parent: parentId, child: childId, error: message });
        await tell(refusedReason(message));
      }
    }
  } finally {
    // A daemon that stops mid-wait leaves the request for its next start, with nothing waiting on it.
    // An act that took the request answers it, or its bound runs out and the next daemon ends it.
    if (hooks.signal?.aborted) {
      updateChild(parentId, childId, (entry) => {
        restartDisarmed(entry);
      });
    }
    hooks.hold?.(false);
  }
}

/**
 * Tell a child on another machine, in its own session, that a request it made
 * did not run (issue #880). The notice is never typed into its pane: a far
 * session that does not take it is offered it at its next hello.
 */
async function tellFarChild(parentId: string, childId: string, text: string, hooks: RestartHooks): Promise<void> {
  const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
  if (!child || hostOf(child) === LOCAL_HOST || !hooks.inbox) return;
  let herdr: HerdrClient | undefined;
  try {
    herdr = hooks.herdrFor ? await hooks.herdrFor(hostOf(child), child.paneHerdr) : undefined;
  } catch (error) {
    hooks.log?.(`restart of ${child.name} did not run, and Bellwether cannot reach machine ${hostOf(child)} to tell it: ${(error as Error).message}`);
    return;
  }
  if (!herdr) return;
  const id = `m-${crypto.randomBytes(4).toString('hex')}`;
  const said = await messageChild({ herdr, parentId, from: NUDGE_FROM, child, text, inbox: hooks.inbox, id, awaitSession: true, hold: true, typing: false }).then(
    (outcome) => outcome.text,
    (error: unknown) => `not delivered: ${(error as Error).message}`,
  );
  hooks.log?.(`restart of ${child.name} on machine ${hostOf(child)} did not run; told it as message ${id}: ${said}`);
}

async function deferredParentRestart(...args: Parameters<typeof runDeferredParentRestart>): Promise<void> {
  const [, parentId, , hooks] = args;
  await whileLive(hooks, `parent:${parentId}`, () => runDeferredParentRestart(...args));
}

async function runDeferredParentRestart(client: HerdrClient, parentId: string, paneId: string, hooks: RestartHooks, options: { freshOnly?: boolean } = {}): Promise<void> {
  const onStatus = noteStatus((change) =>
    mutateParent(parentId, (parentRecord) => {
      if (parentRecord.restartWait) change(parentRecord.restartWait);
    }),
  );
  try {
    try {
      await waitForTurnEnd(client, parentId, { paneId }, { timeoutMs: hooks.deferTimeoutMs ?? RESTART_DEFER_MS, freshOnly: options.freshOnly ?? true, readAtDeadline: true, signal: hooks.signal, onStatus });
    } catch (error) {
      // A daemon that stops mid-wait leaves the marker for its next start.
      if (hooks.signal?.aborted) return;
      const reason = stallReason(paneId, readParent(parentId)?.restartWait, boundWords(hooks), { messages: 0, working: workingChildren(parentId), error: (error as Error).message });
      mutateParent(parentId, (parentRecord) => {
        restartStalled(parentRecord, reason);
      });
      hooks.log?.(`deferred restart of session ${parentId} did not run: ${reason}`);
      logRestart({ outcome: 'timeout', target: 'parent', parent: parentId, error: reason });
      return;
    }
    const waiting = readParent(parentId);
    if (!waiting?.restartRequestedAt) return;
    try {
      const outcome = await restartParent(client, parentId, hooks, { ...(waiting.restartRoute ? { change: waiting.restartRoute } : {}), ...requestedNudge(waiting), waitForPlugins: true, argWho: selfArgWho(waiting.restartRoute) });
      if (outcome.nudge) hooks.log?.(`deferred restart of session ${parentId}: nudge: ${outcome.nudge}`);
      const said = channelWords(outcome).trim();
      if (said) hooks.log?.(`deferred restart of session ${parentId}: ${said.replace(/\n/g, ' ')}`);
    } catch (error) {
      const message = (error as Error).message;
      hooks.log?.(`deferred restart of session ${parentId} failed: ${message}`);
      let refused = false;
      mutateParent(parentId, (parentRecord) => {
        refused = restartStalled(parentRecord, refusedReason(message));
      });
      if (refused) logRestart({ outcome: 'refused', target: 'parent', parent: parentId, error: message });
    }
  } finally {
    if (hooks.signal?.aborted) {
      mutateParent(parentId, (parentRecord) => {
        restartDisarmed(parentRecord);
      });
    }
    hooks.hold?.(false);
  }
}

/** Why a request a new daemon finds with no pane gives up at once (issue #220). */
const NO_PANE_REASON = 'the daemon that took this request stopped, and the request has no pane on its record, so no daemon can tell when its turn ends. Nothing was closed. Call agent_restart again from the session.';

/**
 * Arm the restarts a daemon stopped part of the way through: a record that
 * still carries `restartRequestedAt` with no `restartedAt` after it. Called
 * when a session's service starts, so a pending act is never lost with the
 * process that was watching it.
 */
export function armPendingRestarts(client: HerdrClient, parent: ParentRecord, hooks: RestartHooks): void {
  if (!hooks.defer) return;
  const fresh = readParent(parent.id) ?? parent;
  // The next step for a request this daemon finds: end it when it ran or cannot
  // run, or wait on it again with a full bound. A request never stays on a
  // record with nothing that would end it (issue #220).
  const settle = (key: string, record: Parameters<typeof restartPhase>[0], change: (apply: (entry: Parameters<typeof restartPhase>[0]) => void) => void): 'arm' | 'card' | undefined => {
    const phase = restartPhase(record);
    // This daemon still runs the act, which answers the request itself.
    if (phase === 'acted' && hooks.liveActs?.has(key)) return undefined;
    if (phase === 'approving') return 'card';
    if (phase === 'acted') {
      change((entry) => {
        if (entry.restartedAt && entry.restartWait?.acting && entry.restartedAt >= entry.restartWait.acting) restartAnswered(entry, entry.restartedAt);
        else restartStalled(entry, ACT_LOST_REASON);
      });
      return undefined;
    }
    if (phase !== 'requested' && phase !== 'waiting') return undefined;
    if (restartRanSince(record)) {
      change((entry) => restartAnswered(entry, entry.restartedAt as string));
      return undefined;
    }
    return 'arm';
  };
  const own = settle(`parent:${fresh.id}`, fresh, (apply) => mutateParent(fresh.id, apply));
  if (own === 'card' && fresh.restartCard) {
    hooks.defer(`parent:${fresh.id}`, () => waitParentCardApproval(client, fresh.id, hooks));
  } else if (own === 'arm') {
    const paneId = fresh.restartWait?.paneId ?? fresh.paneId;
    if (!paneId) {
      mutateParent(fresh.id, (parentRecord) => {
        restartStalled(parentRecord, NO_PANE_REASON);
      });
    } else {
      // The wait starts again with its full bound, and the session's events wait with it.
      mutateParent(fresh.id, (parentRecord) => {
        restartArmed(parentRecord, boundFor(paneId, hooks));
      });
      hooks.hold?.(true);
      hooks.defer(`parent:${fresh.id}`, () => deferredParentRestart(client, fresh.id, paneId, hooks));
    }
  }
  for (const child of fresh.children) {
    const step = settle(`child:${child.id}`, child, (apply) => updateChild(fresh.id, child.id, apply));
    if (step === 'card' && child.restartCard) {
      // These hooks serve the parent's session, not the child's, so nothing is held for it.
      const { hold: _hold, held: _held, ...parentHooks } = hooks;
      hooks.defer(`child:${child.id}`, () => waitChildCardApproval(client, fresh.id, fresh.id, child.id, parentHooks));
      continue;
    }
    if (step !== 'arm') continue;
    const paneId = child.restartWait?.paneId ?? child.paneId;
    if (!paneId) {
      updateChild(fresh.id, child.id, (entry) => {
        restartStalled(entry, NO_PANE_REASON);
      });
      continue;
    }
    const { tabId } = child;
    updateChild(fresh.id, child.id, (entry) => {
      restartArmed(entry, boundFor(paneId, hooks));
    });
    // These hooks serve the parent's session, not the child's, so nothing is held for it.
    const { hold: _hold, held: _held, ...parentHooks } = hooks;
    hooks.defer(`child:${child.id}`, () => deferredChildRestart(client, child.id, fresh.id, child.id, paneId, tabId, parentHooks));
  }
}
