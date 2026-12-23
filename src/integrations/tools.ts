// The Bellwether tools, in one list, so the Pi extension and the Claude
// MCP channel server register exactly the same names and schemas.
import type { GatewayReport } from '../core/gateway.ts';
import { countLines, gatewayLabel, loadGateways } from '../core/gateway-plugins.ts';
import { heldByAdoption, requireAuthority } from '../core/authority.ts';
import { childPaneEnd, herdrView, sameSession, type HerdrView } from '../core/pane-fate.ts';
import fs from 'node:fs';
import os from 'node:os';
import { HerdrApiError, HerdrClient, type HerdrPane } from '../core/herdr-client.ts';
import { BLANK_SCREEN, shownScreen } from '../core/screen.ts';
import { spawnChild, type RegisterRemote, type SpawnOptions } from '../core/spawn.ts';
import { harnessFor, harnessNamed, locateTranscript, serverRuns } from '../core/harnesses/index.ts';
import { REQUEST_DEPTH_TOOL, ceilingOf, childCeiling, depthRefusal, describeDepth, freedSelf, grantDepth, raiseOwnDepth, raiseTree, requestDepth, resendFarDepth, sessionCeiling, settleFarForwards, type DepthIO, type DepthUpstream } from '../core/depth.ts';
import { AGENT_PATCH_TOOL, FREED_DEPTH_ZERO_REFUSAL, SELF_WATCH_REFUSAL, farKnowledgeRefusal, isReplacedTool, readPatch, replacedRefusal, type Patch } from '../core/agent-patch.ts';
import { keepsBriefs, type NextBrief } from '../core/brief-history.ts';
import { removeChildFiles } from '../core/mcp-config.ts';
import { cardAgent, cardGate, openCardsOf, type CardAnswer, type CardGate } from '../core/open-cards.ts';
import { ACTIVITY_KINDS, ACTIVITY_NOTICE, activityEventFrom, type ActivityBook } from '../core/turn-clock.ts';
import { PROMPT_NOTICE, childOfCaller, localParentOf, notePromptForCaller, reportForCaller, reportViaLine } from '../core/report.ts';
import { settleCallerPane } from '../core/caller-pane.ts';
import { holderOf, otherHolder } from '../core/holder.ts';
import { childById, describeDecisions, listParents, mutateParent, parentId, readParent, sharedNames, updateChild } from '../core/registry.ts';
import { sessionIdentity } from '../core/session-identity.ts';
import { resumableChild } from '../core/resume.ts';
import { respawnLine } from '../core/schedule-leave.ts';
import { archivedByAgentName } from '../core/exited.ts';
import { SESSION_NAME_CALL, parentNamed } from '../core/placement.ts';
import { checkReads } from '../core/reads.ts';
import { checkChannelChange, describeChannels } from '../core/channels.ts';
import { checkArgChange, describeLaunchArgs } from '../core/launch-args.ts';
import { adoptPane, adoptTarget, adoptedReach, type AdoptTarget } from '../core/adopt.ts';
import type { HolderCheck } from '../core/dead-holder.ts';
// A target named to a tool and one named to `bellwether adopt` read the same way, so the rule lives in the core (issue #575).
export { adoptTarget, type AdoptTarget } from '../core/adopt.ts';
import { LOCAL_HOST, farSessionOf, hostOf, knownHosts, machineNames, overruledLine, type ClientFor, type FarSession } from '../core/machine.ts';
import { farChildrenSession, linkOf, localChildrenHerdr, ownPaneHerdr } from '../core/herdr-link.ts';
import { sessionOf } from '../core/machine-config.ts';
import { spawnResume } from '../core/spawn-resume.ts';
import { describeBrief } from '../core/brief-delivery.ts';
import { describeMessages, messageChild, type Inbox } from '../core/send.ts';
import { RESTART_DEFER_MS, RESTART_TOOL, checkNudge, restartNamed, runAgentRestart, type RestartHooks } from '../core/restart.ts';
import { COMPACT_TOOL, checkCompactNudge, checkInstructions, compactNamed, runAgentCompact, type CompactHooks } from '../core/compact.ts';
import { RETIRE_TOOL, goneCwdLine, realRetireOps, requestRetirement, retireLine, retireOnStop, type RetireOps } from '../core/retire.ts';
import type { RemoteOps } from '../core/remote.ts';
import { lastAssistantMessage } from '../core/transcript.ts';
import { moveChild } from '../core/move.ts';
import { endingOf } from '../core/link-ending.ts';
import { isMoving } from '../core/move-plan.ts';
import { readModelMap } from '../core/model-map.ts';
import { crossingState } from '../core/recover-crossing.ts';
import { compareVersions } from '../core/move-plan.ts';
import { cancelTeleport, deferChildTeleport, requestSelfTeleport, teleportChild, teleportReply } from '../core/teleport.ts';
import { teleportState } from '../core/teleport-plan.ts';
import { requestParentTeleport } from '../core/parent-crossing.ts';
import { crossingFar } from '../core/parent-crossing-far.ts';
import { GIVE_TOOL, RETURN_TOOL, giveChild, relayGone, returnChild, type GiveHooks } from '../core/give.ts';
import { FREE_TOOL, PEER_SEND_TOOL, freeNow, alreadyFree, childNamedLive, freeChild, freeSelfFromParent, freedEntry, freedNotice, heldDepthRefusal, ownRecordsOf, peerForSend, peerLaunchNotice, peerNotChild, peerSend, readoptFreed, type FreeHooks } from '../core/free.ts';
import { PEER_TOOL, linkPeer, type PeerAnswerOut } from '../core/peer-link.ts';
import { FREED_DEPTH_RAISE, freedRefusal, ownedPeerBook, peerBookHolding, sessionAddress, sessionAddresses, type PeerBook, type PeerEntry } from '../core/peers.ts';
import { predates } from '../daemon/relay-links.ts';
import { routeLabel, type FarRoute } from '../core/routes.ts';
import { parseWorkspaces, releaseWorkspace, workspaceColumn, workspaceName } from '../core/workspace.ts';
import { moveEndpoints, type EndpointFor } from '../core/move-endpoint.ts';
import type { Watcher } from '../core/watcher.ts';
import type { CallerIdentity, ChildRecord, FreedChild, ParentRecord, RelayHostState, ReportStatus } from '../core/types.ts';
import type { SessionReach } from '../core/adopted-session.ts';
import { featureNamed, serves } from '../daemon/features.ts';
import { runEnds } from '../core/incarnation.ts';
import { disposeNow } from '../core/disposition.ts';
import { transcriptFound } from '../core/turn.ts';
import { quietAge } from '../core/roster.ts';
import { cleanupLeft } from '../core/cleanup-pending.ts';
import { SECRET_CALL_NAMES, SECRET_DROPPED_NOTICE, SECRET_GRANT_TOOL, SECRET_KEY_NOTICE, SECRET_RECIPIENT_TOOL, SECRET_REQUEST_TOOL, SECRET_REVOKE_TOOL, SECRET_TAKEN_NOTICE, secretDropped, secretFind, secretKey, secretOpen, secretRequest, secretRevoke, secretSeal, secretTaken } from '../core/secret-actions.ts';
import { describeSecrets } from '../core/secrets.ts';
import { changeWatch, checkWatch, describeWatch, watchLine, watchedClosely } from '../core/watch.ts';
import { writeChildKnowledge, writeOwnKnowledge } from '../core/knowledge-write.ts';
import { KnowledgeRefused, checkKnowledgeShape } from '../core/knowledge-shape.ts';
import { knowledgeTarget, resumeKnowledgeHere, resumeKnowledgeThere, type KnowledgeResumeRequest } from '../core/knowledge-resume.ts';
import { cardOfSession, parentRelater } from '../core/knowledge-lineage.ts';
import { knowledgeKey, knowledgeName, type KnowledgeEntry } from '../core/knowledge.ts';
import { handlesHere, type HandleAsk } from '../core/session-handles.ts';
import { SEARCH_AGENT_EMPTY, SEARCH_AGENT_TOOL, describeSearch, gatherAgents, rankAgents, type HerdrListing } from '../core/agent-search.ts';
import { sameMachine } from '../core/machine-identity.ts';
import { store } from '../core/store/index.ts';
import { findKnowledge } from '../core/store/rules.ts';
import { newChildId } from '../core/outbox.ts';
import { childStartFiles, herdrLink, hostName } from '../core/spawn.ts';
import type { SecretTransport } from '../core/secrets.ts';
import { WATCH_ADD_TOOL, WATCH_LIST_TOOL, WATCH_READ_TOOL, WATCH_REMOVE_TOOL, WATCH_TOOL_NAMES, type WatchService } from '../daemon/watch-service.ts';
import { FarPredates } from '../core/pane-claims.ts';
import { farHoldMs, namedWorkflows, ownerIdsOfSession, type DepartureAnswer, type OwnedWorkflow, runningWorkflowsOfSession, stoppedLine, workflowDepartureRefusal } from '../core/workflow-departure.ts';
import { WORKFLOW_LIST_TOOL, WORKFLOW_START_TOOL, WORKFLOW_STOP_TOOL, WORKFLOW_TOOL_NAMES } from '../core/tool-names.ts';
import { CRON_ADD_TOOL, CRON_LIST_TOOL, CRON_TOOL_NAMES } from '../core/tool-names.ts';
import { cronAdd, cronList, cronRemove, type ScheduleHooks } from './cron-tools.ts';

export {
  childTools, fallbackTools, parentTools, patchTools, retireTools, secretChildTools, secretParentTools, servedTools, toolNames, toolSchema, toolsFor, UnknownTool, watchTools,
  type ToolDefinition, type ToolScope,
} from './tool-definitions.ts';
import { UnknownTool, toolNames } from './tool-definitions.ts';

/** Every call the daemon runs: the tools, and the notices an adapter sends that no model sees. */
export function daemonCallNames(): string[] {
  return [...toolNames(), PROMPT_NOTICE, ACTIVITY_NOTICE, SESSION_NAME_CALL, ...SECRET_CALL_NAMES];
}

export interface ToolContext {
  /** The parent's own herdr. */
  client: HerdrClient;
  /** This machine's relay outbox, for a depth request this session forwards to its parent on another machine (issue #843). */
  depthUpstream?: DepthUpstream;
  /** The herdr for a host: `local`, or a saved herdr machine. */
  clientFor?: ClientFor;
  parentId: string;
  watcher: Watcher;
  /**
   * The daemon's turn clocks, which a child's adapter fills with the events of
   * its turn and the watcher reads (issue #693). Each daemon has its own.
   */
  activity?: ActivityBook;
  /**
   * Drop a freed child from the watcher of the parent whose registry changed,
   * whoever asked: a child that frees itself runs the call from its own
   * service, and the watcher with the stale state and unread events is its
   * parent's. The daemon supplies it.
   */
  freed?: (parentId: string, childId: string) => void;
  /**
   * The registry ids of this child's own session here, read from the daemon's
   * connections: the child id its adapter says hello with, and its pane. A
   * record with no harness session reported by herdr has nothing else to find
   * it by (issue #394). The daemon supplies it.
   */
  ownRecords?: (child: ChildRecord) => readonly string[];
  /** git, gh and the process table, for the retirement request. Tests pass a fake. */
  retireOps?: RetireOps;
  /** A child's machine: registering it there over SSH, and reading its transcript over the daemon's connection. */
  remote?: RemoteOps;
  /** How the daemon's connection to a remote host stands, so a list can say which hosts it is not hearing from. */
  relayState?: (host: string) => RelayHostState | undefined;
  /** How a restart is deferred, waited on and stopped. The daemon supplies it; a test passes its own. */
  restart?: RestartHooks;
  /** How a compaction is deferred, waited on, proved and stopped, with the pi adapter door and the relay. The daemon supplies it. */
  compact?: CompactHooks;
  /** Each machine's side of a move: this one in process, another over SSH. Tests pass their own. */
  endpointFor?: EndpointFor;
  /** The hosts a child can run on, for a move that names no machine. */
  knownHosts?: () => Promise<string[]>;
  /** The daemon's log. */
  log?: (message: string) => void;
  /** The daemon's way into a child's own session, for a parent's message. Without it, a message is typed into the pane. */
  inbox?: Inbox;
  /** Whether a Bellwether adapter from a pane on this machine is connected to the daemon, so an adoption can say whether the session can report. */
  sessionReach?: (paneId: string) => SessionReach;
  /** The gateway the adapter connected from a pane on this machine reports, and a child's (issue #813). */
  sessionGateway?: (paneId: string) => GatewayReport | undefined;
  childGateway?: (childId: string) => GatewayReport | undefined;
  /** Whether the adapter connected from an adopted pane on this machine takes a parent's message, or undefined when none is. */
  sessionMessages?: (paneId: string) => boolean | undefined;
  /** The cards a session still waits on, asked before a retirement ends it. Tests pass their own; the daemon asks the inbox. */
  openCards?: (agent: string) => Promise<CardAnswer>;
  /** Tell a parent session's watcher that a child record this call adopted arrived in its registry. The daemon supplies it. */
  adopted?: (parentId: string, childId: string) => void;
  /** Tell the session whose registry a child record left to forget it. The daemon supplies it. */
  childrenLeft?: (parentId: string, childId: string) => void;
  /**
   * The way to a child's adapter for a secret: a key request, a sealed grant,
   * a revocation. The daemon supplies it; a test passes its own, or none when
   * it expects the refusal.
   */
  secretTransport?: SecretTransport;
  /** The daemon's watches: the tools, the supervisor and delivery (docs/design/watch-plugins.md). Without it, every watch tool refuses. */
  watches?: WatchService;
  /** The daemon's workflows (docs/design/workflows.md). Without it, every workflow tool refuses. */
  workflows?: WorkflowToolsPort;
  /** The job store and the clock, which the cron tools need (issue #630). */
  schedules?: ScheduleHooks;
  /** Register a watch for a child on another machine, over the relay link to that machine. */
  relayWatch?: (host: string, parentId: string, childId: string, args: Record<string, unknown>) => Promise<string>;
  /** Move a child's relay record on its own machine to another parent, over the link this daemon holds there. */
  relayGive?: GiveHooks['relayGive'];
  /** Re-read what the relay links hold open, after a give changed which parent a machine serves. */
  syncLinks?: () => void;
  /** Leave the answer to a link request from another machine in this machine's relay outbox (issue #836). */
  peerAnswer?: (answer: PeerAnswerOut) => Promise<string>;
  /** The sessions this machine's daemon holds, so a give finds a child's registry by the pane its adapter said hello from. */
  hellos?: () => readonly string[];
  /**
   * Whether the parent a record names as a pane's holder still runs, so an
   * adoption can take the pane of one that no longer does. The daemon
   * supplies it; without it every holder counts as alive.
   */
  holderCheck?: HolderCheck;
}

function clientFor(ctx: ToolContext, host: string, session?: string): Promise<HerdrClient> {
  if (ctx.clientFor) return ctx.clientFor(host, session);
  return host === LOCAL_HOST ? Promise.resolve(ctx.client) : Promise.reject(new Error(`This session cannot reach herdr machine ${host}.`));
}

/** How many results search_agent shows by default, and at most. */
const SEARCH_AGENT_LIMIT = 5;
const SEARCH_AGENT_LIMIT_MAX = 50;
/** How long one machine's herdr has to list its agents before the search names it as silent. */
const SEARCH_HOST_MS = 8_000;

/** One herdr server's agents, tabs and workspaces, for search_agent, under one deadline. */
async function herdrListing(ctx: ToolContext, host: string, deadline: number): Promise<HerdrListing> {
  const client = await clientFor(ctx, host);
  const left = Math.max(deadline - Date.now(), 1);
  const signal = AbortSignal.timeout(left);
  const [agents, tabs, workspaces] = await Promise.all([
    client.agentList(signal),
    client.request('tab.list', {}, { signal, timeoutMs: left }).then((result) => (result && typeof result === 'object' && Array.isArray((result as Record<string, unknown>)['tabs']) ? ((result as Record<string, unknown>)['tabs'] as Record<string, unknown>[]) : [])),
    client.workspaceList(signal),
  ]);
  return { agents, tabs, workspaces };
}

/**
 * The signing handles of the listed sessions on one machine, read from their
 * transcripts there (issue #838). This machine reads its own. A saved
 * machine's daemon answers `relay-search-handles` over the relay connection,
 * within what is left of the one deadline the whole search shares, and one that cannot is named in the reply
 * while its agents are still found by everything else.
 */
function searchHandles(ctx: ToolContext, host: string, asks: HandleAsk[], deadline: number): Promise<Record<string, string>> {
  if (host === LOCAL_HOST) return Promise.resolve(handlesHere(asks));
  if (!ctx.remote?.handles) return Promise.reject(new Error(`this session holds no relay connection to machine ${host}`));
  const left = deadline - Date.now();
  if (left <= 0) return Promise.reject(new Error(`the search's ${SEARCH_HOST_MS / 1000} s deadline passed before machine ${host} was asked`));
  return ctx.remote.handles(host, asks, left);
}

const optionalString = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/**
 * The child a tool call names: by child id, by the name the parent gave it or
 * by pane, and failing those by the name the harness gave itself. Two children
 * that answer to the harness name are refused, never guessed between.
 */
/**
 * Refuse an act on a pane or tab whose id herdr reused for another session.
 * herdr numbers panes and tabs per workspace and hands a closed one's id to the
 * next it opens, so a record's pane id alone proves nothing (2026-12-07).
 */
function requirePaneSession(child: ChildRecord, agents: HerdrPane[] | undefined, act: 'read' | 'stop', where: 'pane' | 'tab' = 'pane'): void {
  if (!agents || !child.session) return;
  const holder = agents.find((pane) => (where === 'tab' ? pane.tabId === child.tabId : pane.paneId === child.paneId));
  if (holder?.agentSessionId && !sameSession(holder.agentSessionId, child.session.value)) {
    const named = where === 'tab' ? `tab ${child.tabId}` : `pane ${child.paneId}`;
    const did = act === 'read' ? 'read nothing' : 'closed nothing';
    throw new Error(`${child.name}'s record names ${named}, and herdr reports session ${holder.agentSessionId} there, so Bellwether ${did}: another session holds it. Call agent_list, and adopt the session herdr reports if it is yours.`);
  }
}

/** What a child's transcript measures, for a refusal that had to look: its size, or the fact that there is none. */
function transcriptFacts(child: ChildRecord): string {
  if (!child.transcript) return 'its harness keeps no transcript Bellwether can read.';
  try {
    return `its transcript is ${fs.statSync(child.transcript).size} bytes.`;
  } catch {
    return `its transcript at ${child.transcript} is not there.`;
  }
}

function resolve(record: ReturnType<typeof readParent>, child: string): ChildRecord | undefined {
  if (!record) return undefined;
  const direct = childById(record, child);
  if (direct) return direct;
  // The name a harness gave itself follows the same rule: the one live child that has it wins (issue #473).
  const all = record.children.filter((entry) => entry.agentName === child);
  const live = all.filter((entry) => !entry.exitedAt);
  const named = live.length ? live : all;
  if (named.length > 1) throw new Error(`"${child}" is the name ${named.map((entry) => entry.name).join(' and ')} each gave themselves. Name the child by the name you gave it, or by its pane.`);
  if (named[0]) return named[0];
  // An exited child the prune archived answers to the same id, name and pane, so a call that names it finds it there (issue #447).
  const archived = resumableChild(record, child);
  if (archived) return archived;
  const own = archivedByAgentName(record.id, child);
  if (own.length > 1) throw new Error(`"${child}" is the name ${own.map((entry) => entry.name).join(' and ')} each gave themselves. Name the child by the name you gave it, or by its pane.`);
  return own[0] ? resumableChild(record, own[0].id) : undefined;
}

/**
 * The refusal for a pane id that this machine lacks while a saved machine
 * carries its first half as a label: the target reads two ways, and the
 * caller names which (issue #233).
 */
async function ambiguousTarget(ctx: ToolContext, given: string, parsed: AdoptTarget, error: Error): Promise<Error> {
  const other = parsed.otherReading;
  if (!other) return error;
  const hosts = await (ctx.knownHosts ?? (() => knownHosts()))().catch(() => [] as string[]);
  if (!hosts.some((host) => machineNames.same(host, other.host))) return error;
  return new Error(`${given} reads two ways: pane ${given} on this machine, which herdr does not show (${error.message.replace(/\.$/, '')}), or the agent ${other.target} on the saved machine ${other.host}. Name the machine to adopt there, with machine: "${other.host}" and target: "${other.target}", or ${other.host}:${other.target} with a pane id, as ${other.host}:w1:p1.`);
}

/** How long agent_stop waits for the retirement it starts before it answers without the outcome. */
const STOP_RETIRE_WAIT_MS = 10_000;

/** A child's host, with a warning when the daemon is not hearing from that machine. */
function hostColumn(child: ChildRecord, relayState: ToolContext['relayState']): string {
  const host = hostOf(child);
  if (host === LOCAL_HOST || !relayState) return host;
  const state = relayState(host);
  if (!state) return child.exitedAt ? host : `${host} (no connection)`;
  if (state.status === 'connected') return host;
  const ending = endingOf(state);
  return `${host} (not heard from: ${state.status}${ending ? `, ${ending.text}` : ''})`;
}

/**
 * The children a child of this session holds, read from that child's own
 * registry on this machine (issue #575). A session that adopted a pane or
 * spawned a child keeps it in a registry of its own, keyed by its harness and
 * session, so this daemon reads the grandchildren it holds even while no
 * adapter of that session is connected. A child on another machine keeps its
 * registry there, and this daemon reads only its own.
 */
function describeGrandchildren(children: readonly ChildRecord[], routeOf: (child: ChildRecord) => string): { rows: string[]; live: ChildRecord[] } {
  const rows: string[] = [];
  const live: ChildRecord[] = [];
  for (const child of children) {
    if (hostOf(child) !== LOCAL_HOST || !child.session) continue;
    const own = readParent(parentId(child.harness, sessionIdentity(child.session.value)));
    for (const held of own?.children ?? []) {
      const state = held.exitedAt ? `exited${held.exitCode === undefined ? '' : ` (${held.exitCode})`}` : held.lastStatus;
      if (!held.exitedAt) live.push(held);
      rows.push(`${child.name}\t${held.name}\t${held.kind}\t${routeOf(held)}\t${state}\t${held.paneId}\t${held.depth}/${ceilingOf(held)}\t${held.cwd ?? ''}`);
    }
  }
  return { rows, live };
}

/** How long a list waits on another machine for the gateways its sessions report. */
const GATEWAY_WAIT_MS = 5_000;

/**
 * The gateway each child's session reports now: from this daemon's connections,
 * and for a live child elsewhere from the daemon on its machine. A machine that
 * does not answer leaves its children with what their records hold.
 */
async function gatewayReader(ctx: ToolContext, children: readonly ChildRecord[]): Promise<(child: ChildRecord) => string> {
  const plugins = loadGateways();
  const reports = new Map<string, GatewayReport>();
  const away = new Map<string, string[]>();
  for (const child of children) {
    const host = hostOf(child);
    if (child.exitedAt) continue;
    if (host === LOCAL_HOST) continue;
    away.set(host, [...(away.get(host) ?? []), child.id]);
  }
  const remote = ctx.remote;
  if (remote?.gateways) {
    await Promise.all([...away].map(async ([host, childIds]) => {
      for (const [childId, report] of Object.entries(await remote.gateways!(host, childIds, GATEWAY_WAIT_MS).catch(() => ({})))) reports.set(childId, report as GatewayReport);
    }));
  }
  return (child) => {
    const report = reports.get(child.id) ?? (hostOf(child) === LOCAL_HOST && !child.exitedAt ? ctx.childGateway?.(child.id) : undefined) ?? child.gateway;
    return gatewayLabel({ report, launcher: child.route?.launcher }, plugins);
  };
}

function describeChild(child: ChildRecord, route: string, watcher: Watcher, relayState?: ToolContext['relayState'], view?: HerdrView, shared?: ReturnType<typeof sharedNames>): string {
  const unread = watcher.outboxEntries().filter((entry) => !entry.read && entry.childId === child.id).length;
  const age = Math.max(0, Math.round((Date.now() - Date.parse(child.startedAt)) / 1000));
  const restart = child.restartRequestedAt ? ', restart pending' : '';
  const retire = child.retireOutcome === 'removed' ? ', retired' : child.retireOutcome === 'partial' ? ', retired in part' : child.retireOutcome === 'refused' ? ', retirement refused' : child.retireRequestedAt ? ', retirement requested' : '';
  const away = child.exitedAt ? undefined : watcher.unreachable(hostOf(child));
  const live = away ? `unreachable since ${away.since} (last seen ${child.lastStatus})` : child.lastStatus;
  // A child that is crossing to another machine is unreachable, not exited (issue #219 was the same confusion for a far claim).
  const crossing = isMoving(child) ? crossingState(child) : undefined;
  const noAdapter = child.noAdapter && !child.exitedAt && heldByAdoption(child) ? ', no adapter' : '';
  // A live child that holds no connection offering parent_report cannot report, so its silence means nothing (issue #552).
  const mute = child.mute && !child.exitedAt ? `, cannot report since ${child.mute.at}` : '';
  // A live child whose channel drops its messages takes them typed into its pane (issue #837).
  const deaf = child.deaf && !child.exitedAt ? `, channel drops messages since ${child.deaf.at}, so messages are typed` : '';
  // A child whose last turn failed on its provider is not healthy, whatever herdr says it is doing (#401).
  const failing = child.turnFailed && !child.exitedAt ? `, last turn failed${child.turnFailed.auth ? ' (auth)' : ''}` : '';
  const state = `${crossing ?? (child.exitedAt ? `exited${child.exitCode === undefined ? '' : ` (${child.exitCode})`}` : live)}${failing}${child.crossingFailed ? ', on neither machine since a crossing failed' : ''}${noAdapter}${mute}${deaf}${restart}${retire}`;
  // An exited child names what became of its last pane, in a column of its own at the end (issue #187).
  const ended = childPaneEnd(child, hostOf(child) === LOCAL_HOST ? view : undefined) ?? '-';
  // A name more than one record has carries a mark, because a call by that name reaches one of them (issue #473).
  const sharing = shared?.get(child.name)?.records.length;
  const name = `${child.name}${sharing ? ` [name shared by ${sharing} records]` : ''}${child.agentName ? ` (${child.agentName})` : ''}`;
  // A session running on a pair other than the one it started on says so in its own column.
  const substituted = child.modelChanges?.at(-1);
  const current = child.model ? `${child.model.provider}/${child.model.id}` : undefined;
  const mapped = substituted && current === substituted.to ? `, mapped from ${substituted.from}` : '';
  const kind = `${child.model ? `${child.kind} (${current ?? ''})` : child.kind}${mapped}`;
  return `${name}\t${kind}\t${routeLabel(child.route)}\t${route}\t${state}\t${age}s\t${hostColumn(child, relayState)}\t${workspaceColumn(child)}\t${child.paneId}\t${child.depth}/${ceilingOf(child)}\tunread ${unread}\t${child.cwd ?? ''}\t${ended}`;
}

/** Each child a teleport runs on a pair other than the one its session used, with when and by whom. */function describeModelChanges(children: readonly ChildRecord[]): string[] {
  return children.flatMap((child) => (child.modelChanges ?? []).map((change) => `${child.name} ran on ${change.from} and a teleport put it on ${change.to} at ${change.at}, asked by ${change.by}.`));
}

/** The children a parent freed, and who asked for each freeing, in the parent's own list. */
function describeFreed(entries: readonly FreedChild[]): string[] {
  if (!entries.length) return [];
  return [
    'Freed, no longer children. Each is a peer, reached with peer_send:',
    ...entries.map((entry) => {
      const how = entry.freedBy === entry.id ? 'freed itself' : 'freed by this session';
      return `${entry.name} (${entry.id}) ${how} at ${entry.freedAt}${entry.reason ? `: ${entry.reason}` : ''}. peer_send to ${entry.id}`;
    }),
  ];
}

/**
 * The adopted children that hold no Bellwether adapter, with what the parent
 * can do about it now and at their next start (issue #149), so the answer
 * survives the adoption's reply.
 */
function describeNoAdapter(children: readonly ChildRecord[]): string[] {
  return children
    .filter((child) => child.noAdapter && !child.exitedAt)
    .map((child) => {
      const next = child.noAdapter?.nextStart;
      const resumes = next?.line
        ? `agent_spawn with resume once its harness quits, or \`${next.line}\` in pane ${child.paneId}`
        : next?.gap
          ? `agent_spawn with resume once its harness quits. Bellwether has no line for pane ${child.paneId}: ${next.gap}`
          : 'agent_spawn with resume once its harness quits';
      return `${child.name}: reports from its shell with \`bellwether report --child ${child.id}\`, and gains an adapter at its next start: ${resumes}.`;
    });
}

/** What a freed session reads in its own list: the freeing it went through, and the address to reach its old parent. */
function freedSelfLine(book: PeerBook): string {
  const freed = book.freed;
  const parent = book.peers.find((peer) => peer.relation === 'former-parent');
  const how = freed?.askedBy === 'child' ? 'you asked to be freed from' : 'you were freed by';
  return `You are a freed agent: ${how} ${freed?.byName ?? 'your former parent'} (${freed?.by ?? 'unknown'}) at ${freed?.at ?? 'an unknown time'}. You are a peer at address ${book.address}${parent ? `; reach it with peer_send to ${parent.address}` : ''}. No parent takes your reports, grants your depth or retires you. ${FREED_DEPTH_RAISE}`;
}

/** The last report of each child, with the path that sent it. */
function describeLastReports(children: readonly ChildRecord[]): string[] {
  return children.flatMap((child) => {
    const report = child.lastReport;
    if (!report) return [];
    return [`${child.name}: ${report.status} at ${report.at}, ${reportViaLine(report.via, report.toolOffered)}.`];
  });
}

/**
 * agent_send with text to a peer this session holds: the pair's token, the
 * peer's session only, and a reply that opens by saying what the peer is.
 * Nothing goes on the parent's record, because a peer is not a child, so no
 * later reader takes the message for a child's (issue #262).
 */
async function sendToPeer(ctx: ToolContext, record: ParentRecord, addresses: readonly (string | undefined)[], caller: CallerIdentity, peer: { entry: PeerEntry; freed?: FreedChild }, text: string): Promise<string> {
  const holding = peerBookHolding(addresses, peer.entry.address);
  const own = ownedPeerBook(addresses);
  const book = holding?.book ?? own?.book;
  const address = holding?.address ?? own?.address ?? caller.childId ?? ctx.parentId;
  const prefix = peerNotChild(peer.entry, peer.freed);
  try {
    const sent = await peerSend(freeHooks(ctx), { address, registryId: ctx.parentId, name: book?.name ?? address }, peer.entry.address, text);
    return `${prefix} Sent as a peer message: ${sent}`;
  } catch (error) {
    throw new Error(`${prefix} ${(error as Error).message}`);
  }
}

/** The scheduled-job tools, on the daemon's store and clock, with agent_spawn's machine and route lookups. */
async function runCronTool(ctx: ToolContext, name: string, args: Record<string, unknown>, caller: CallerIdentity): Promise<string> {
  if (!ctx.schedules) throw new Error(`${name} runs in the Bellwether daemon, which holds the job store, and this call did not reach one.`);
  const call = {
    parentId: ctx.parentId,
    caller,
    schedules: ctx.schedules,
    clientFor: (host: string) => clientFor(ctx, host),
    ...(ctx.endpointFor ? { endpointFor: ctx.endpointFor } : {}),
    spawnHooks: { resolveRemoteRoute: routeThere(ctx), localWorkspaces: async () => parseWorkspaces(await ctx.client.workspaceList()) },
    // The same act as the owner's own agent_stop without force: a busy agent keeps running, and the owner forces the stop itself when it means to.
    stop: (childId: string) => runBellwetherTool(ctx, 'agent_stop', { child: childId }, caller),
  };
  if (name === CRON_ADD_TOOL) return cronAdd(call, args);
  if (name === CRON_LIST_TOOL) return cronList(call);
  return cronRemove(call, args);
}

/**
 * Run one tool for a session. `caller` is the identity the session's adapter
 * sent with the call; parent_report routes by it and by the child records
 * this daemon holds, never by the daemon's own environment.
 */
export async function runBellwetherTool(ctx: ToolContext, name: string, args: Record<string, unknown>, caller: CallerIdentity = {}): Promise<string> {
  // A name agent_patch took over reaches here only from an adapter of its
  // release or later: the daemon translates an older adapter's call at its
  // boundary (translateCall in src/core/agent-patch.ts).
  if (isReplacedTool(name)) throw new Error(replacedRefusal(name));
  // Checked first, so a tool from a newer client gets a refusal the client can name, not a complaint about its arguments.
  if (!daemonCallNames().includes(name)) throw new UnknownTool(name);
  const record = readParent(ctx.parentId);
  // A session can go by an adoption's child id, which is not the address its peer book is kept under (issue #337).
  const addresses = sessionAddresses(record, caller.childId, ctx.parentId);
  const ownBook = ownedPeerBook(addresses);
  // A freed agent has no parent to report to, to grant its depth or to retire it (issue #262).
  // A record that holds the child again answers for it, here or through the machine that runs it (issue #600).
  const freedSelf = ownBook?.book.freed && freeNow(caller.childId) ? ownBook.book : undefined;
  if (freedSelf && (name === 'parent_report' || name === REQUEST_DEPTH_TOOL || name === RETIRE_TOOL)) throw new Error(freedRefusal(name, freedSelf));
  // A pane herdr moved keeps the id its shell started with, so the call may
  // name the id the pane had before the move (issue #788). Settled here, once,
  // for every tool that routes by the caller's pane.
  caller = await settleCallerPane(caller, async (target, holder) => {
    const socket = linkOf(target, holder);
    return socket ? new HerdrClient({ socketPath: socket }) : undefined;
  });

  if (name === PEER_SEND_TOOL) {
    const to = optionalString(args['to']);
    const text = optionalString(args['text']);
    if (!to || !text) throw new Error('peer_send needs both to and text');
    // Read the book under every address that names this session before refusing, so a miss in one is not a false statement (issue #337).
    const holding = peerBookHolding(addresses, to);
    const book = holding?.book ?? ownBook?.book;
    const address = holding?.address ?? ownBook?.address ?? caller.childId ?? ctx.parentId;
    const selfName = book?.name ?? address;
    return peerSend(freeHooks(ctx), { address, registryId: ctx.parentId, name: selfName }, to, text);
  }

  if (name === PEER_TOOL) {
    const target = optionalString(args['target']);
    if (!target) throw new Error('agent_peer needs a target');
    const remote = ctx.remote;
    return linkPeer(
      {
        clientFor: (host) => clientFor(ctx, host),
        ...(remote?.peerLink ? { relayLink: (host: string, ask: Parameters<NonNullable<typeof remote.peerLink>>[1]) => (remote.peerLink as NonNullable<typeof remote.peerLink>)(host, ask) } : {}),
        ...(ctx.syncLinks ? { keepLinks: () => ctx.syncLinks?.() } : {}),
        ...(ctx.peerAnswer ? { answerFar: ctx.peerAnswer } : {}),
        ...(ctx.log ? { log: ctx.log } : {}),
      },
      ctx.parentId,
      caller,
      { target, ...(optionalString(args['machine']) ? { machine: optionalString(args['machine']) } : {}), ...(optionalString(args['reason']) ? { reason: optionalString(args['reason']) } : {}), ...(args['decline'] === true ? { decline: true } : {}) },
    );
  }

  if (name === SESSION_NAME_CALL) {
    // Sent by a session's own adapter when its harness names the session, which
    // can come after the hello: pi runs the extension loaded with `-e` before
    // the extension that mints the name. It is never offered to a model.
    const named = optionalString(args['name']);
    if (!named) return 'This session reported no name, and its record keeps the one it has.';
    const updated = mutateParent(ctx.parentId, (parentRecord) => parentNamed(parentRecord, named));
    if (!updated) throw new Error(`${SESSION_NAME_CALL} came from a session this daemon holds no record of, so nothing was recorded.`);
    return `Recorded that this session is ${updated.agentName}.`;
  }

  if ((WATCH_TOOL_NAMES as readonly string[]).includes(name)) return runWatchTool(ctx, name, args, caller);
  if ((WORKFLOW_TOOL_NAMES as readonly string[]).includes(name)) return runWorkflowTool(ctx, name, args, caller);
  if ((CRON_TOOL_NAMES as readonly string[]).includes(name)) return runCronTool(ctx, name, args, caller);

  // Routed by the caller's identity and the records this daemon holds, as parent_report is.
  if (name === AGENT_PATCH_TOOL) return patchAgent(ctx, args, caller);

  if (name === 'parent_report') {
    const status = optionalString(args['status']) as ReportStatus | undefined;
    const text = optionalString(args['text']);
    if (!status || !text) throw new Error('parent_report needs both status and text');
    const written = reportForCaller(caller, status, text);
    return `Reported ${status} to the parent, as ${written.childName}.`;
  }

  if (name === PROMPT_NOTICE) {
    // Sent by a pi child's extension or a Claude Code child's hook, never offered to a model.
    // The source names the harness whose adapter sent it; pi's extension, the first, sends none.
    const source = harnessNamed(optionalString(args['source']))?.harness ?? 'pi';
    return notePromptForCaller(caller, { open: args['open'] === true, title: optionalString(args['title']), kind: optionalString(args['kind']), source });
  }

  if (name === ACTIVITY_NOTICE) {
    // Sent by a child's own adapter for each event of its turn, never offered
    // to a model (issue #693). The clock belongs to the child id and the pane
    // the adapter's hello named, so this reads no registry.
    const event = activityEventFrom(args, Date.now());
    if (!event) throw new Error(`${ACTIVITY_NOTICE} needs an event: one of ${ACTIVITY_KINDS.join(', ')}.`);
    if (!caller.childId || !caller.paneId) return 'Not recorded: the session names no child id and no pane.';
    if (!ctx.activity) return 'Not recorded: this daemon keeps no turn clocks.';
    ctx.activity.note(caller.childId, caller.paneId, [event]);
    return 'Recorded.';
  }

  // A secret's six calls. The value itself is never among the arguments a
  // parent's model wrote: the adapter seals it, and only ciphertext arrives.
  if (name === SECRET_REQUEST_TOOL) return secretRequest(ctx, args, caller);
  if (name === 'secret_open') return secretOpen(ctx, args);
  if (name === 'secret_find') return secretFind(ctx, args);
  if (name === 'secret_seal') return secretSeal(ctx, args);
  if (name === 'secret_decline') return secretSeal(ctx, { ...args, decline: true });
  if (name === SECRET_REVOKE_TOOL) return secretRevoke(ctx, args, caller);
  if (name === SECRET_KEY_NOTICE) return secretKey(ctx, args, caller);
  if (name === SECRET_TAKEN_NOTICE) return secretTaken(ctx, args, caller);
  if (name === SECRET_DROPPED_NOTICE) return secretDropped(ctx, args, caller);
  if (name === SECRET_GRANT_TOOL || name === SECRET_RECIPIENT_TOOL) {
    // The adapter runs these, because the value lives in its process: its
    // environment for a grant, its grant store for a revocation.
    throw new Error(`${name} is answered by the session's own Bellwether adapter, and this daemon received it instead. Update Bellwether in the install that started this session's adapter, then call it again. Nothing was changed.`);
  }

  if (name === REQUEST_DEPTH_TOOL) {
    // Routed by the caller's identity and this daemon's records, like parent_report.
    const levels = typeof args['levels'] === 'number' ? (args['levels'] as number) : Number.NaN;
    return requestDepth(caller, levels, optionalString(args['reason']) ?? '');
  }

  if (name === RETIRE_TOOL) {
    // A retirement ends the session that posted the cards, so the person's
    // answer would reach nobody: the gate names each card the session still
    // waits on, and `orphan_cards` is the caller's word to leave them anyway.
    const asked = childOfCaller(caller);
    const cards = await cardAsk(ctx, asked ? cardAgent(asked.child.kind, asked.child.session?.value) : undefined, args['orphan_cards'] === true, asked?.child.name ?? 'This session');
    if (cards.refusal) throw new Error(cards.refusal);
    // Read before the retirement, which leaves the jobs as they are.
    const back = ctx.schedules && asked ? respawnLine(ctx.schedules.deps().store, { childId: asked.child.id, ...(asked.child.session ? { session: asked.child.session.value } : {}) }) : '';
    // Routed by the caller's identity and this daemon's records, like parent_report.
    const text = await requestRetirement(caller, ctx.retireOps ?? realRetireOps(), optionalString(args['reason']), optionalString(args['worktree']), {
      ...(optionalString(args['children']) === undefined ? {} : { children: optionalString(args['children']) as string }),
      ...(optionalString(args['workflows']) === undefined ? {} : { workflows: optionalString(args['workflows']) as string }),
      ...(ctx.workflows ? { stopWorkflows: (ids: readonly string[], why: string) => (ctx.workflows as WorkflowToolsPort).stopOwned(ids, why), departWorkflows: (ownerIds: readonly string[]) => (ctx.workflows as WorkflowToolsPort).depart(ownerIds) } : {}),
      free: freeHooks(ctx),
      ...(ctx.ownRecords ? { ownRecords: (child: ChildRecord) => ctx.ownRecords?.(child) ?? [] } : {}),
      ...(ctx.adopted ? { watched: ctx.adopted } : {}),
      ...(ctx.childrenLeft || ctx.adopted ? { forgotten: (ownerId: string, childId: string) => (ownerId === ctx.parentId ? ctx.watcher.forget(childId) : ctx.childrenLeft?.(ownerId, childId)) } : {}),
      ...(ctx.log ? { log: ctx.log } : {}),
    });
    return [text, back, cards.note].filter(Boolean).join('\n');
  }

  if (name === RESTART_TOOL) {
    // Routed by the caller's identity and the records this daemon holds.
    const channels = checkChannelChange(args['add_channels'], args['remove_channels']);
    const argChange = checkArgChange(args['add_args'], args['remove_args']);
    const change = { via: optionalString(args['via']), model: optionalString(args['model']), keyFile: optionalString(args['key_file']), provider: optionalString(args['provider']), reads: checkReads(args['reads']), ...(channels ? { channels } : {}), ...(argChange ? { args: argChange } : {}) };
    // Checked before the target is read, so a contradiction closes nothing.
    const nudge = checkNudge(args['nudge'], args['nudge_text']);
    const named = restartNamed(args);
    const remote = ctx.remote;
    const relay = remote?.restart ? (host: string, ask: Parameters<NonNullable<typeof remote.restart>>[1]) => (remote.restart as NonNullable<typeof remote.restart>)(host, ask) : undefined;
    // The nudge goes through the door agent_send's message takes, into the child's own session, and to the herdr of the machine it runs on.
    const inbox = ctx.restart?.inbox ?? ctx.inbox;
    const hooks: RestartHooks = { ...(ctx.restart ?? {}), reset: (childId) => ctx.watcher.reset(childId), ...(relay ? { relay } : {}), ...(inbox ? { inbox } : {}), herdrFor: ctx.restart?.herdrFor ?? ((host, session) => clientFor(ctx, host, session)) };
    return runAgentRestart(ctx.client, ctx.parentId, caller, hooks, named.target, typeof args['wait_seconds'] === 'number' ? (args['wait_seconds'] as number) : undefined, change, named.childOnly, nudge);
  }

  if (name === COMPACT_TOOL) {
    // Routed by the caller's identity and the records this daemon holds.
    const nudge = checkCompactNudge(args['nudge'], args['nudge_text']);
    const instructions = checkInstructions(args['instructions']);
    const named = compactNamed(args);
    const remote = ctx.remote;
    const relayCompact = remote?.compact ? (host: string, ask: Parameters<NonNullable<typeof remote.compact>>[1]) => (remote.compact as NonNullable<typeof remote.compact>)(host, ask) : undefined;
    const inbox = ctx.compact?.inbox ?? ctx.restart?.inbox ?? ctx.inbox;
    const hooks: CompactHooks = { ...(ctx.restart ?? {}), ...(ctx.compact ?? {}), ...(relayCompact ? { relayCompact } : {}), ...(inbox ? { inbox } : {}), herdrFor: ctx.compact?.herdrFor ?? ctx.restart?.herdrFor ?? ((host, session) => clientFor(ctx, host, session)) };
    return runAgentCompact(ctx.client, ctx.parentId, caller, hooks, { ...(named.target ? { target: named.target } : {}), ...(instructions ? { instructions } : {}), nudge });
  }

  // Without child the call moves the caller, so an argument that fails to name a child never means that (issue #816).
  if (name === 'agent_teleport' && !optionalString(args['child']) && (args['child'] !== undefined || args['target'] !== undefined)) {
    throw new Error(`agent_teleport takes the child to carry in child, and this call named none, so nothing was teleported. Pass child, or omit child and target to teleport this session itself.`);
  }

  if (name === 'agent_teleport' && !optionalString(args['child']) && args['model_map'] !== undefined) {
    throw new Error('model_map applies to a child that agent_teleport carries, and this call moves the session itself. Add the pair to the destination models.json there, then ask again.');
  }

  if (name === 'agent_teleport' && !optionalString(args['child']) && !caller.childId) {
    // A parent session teleports itself, and its registry follows it (issues #235, #383).
    return requestParentTeleport(
      {
        clientFor: (host) => clientFor(ctx, host),
        endpointFor: ctx.endpointFor ?? moveEndpoints(),
        knownHosts: ctx.knownHosts ?? (() => knownHosts()),
        far: crossingFar(),
        log: ctx.log,
        restart: ctx.restart ?? {},
      },
      ctx.parentId,
      { machine: optionalString(args['machine']), cwd: optionalString(args['cwd']), reason: optionalString(args['reason']), acceptLoss: args['accept_loss'] === true },
    );
  }

  if (name === 'agent_teleport' && !optionalString(args['child'])) {
    // A child teleports itself: routed by the caller's identity, as a self-restart is (issue #226).
    const remote = ctx.remote;
    return requestSelfTeleport(
      {
        clientFor: (host) => clientFor(ctx, host),
        endpointFor: ctx.endpointFor ?? moveEndpoints(),
        knownHosts: ctx.knownHosts ?? (() => knownHosts()),
        ...(remote ? { registerFor: (parentId: string) => (child, brief, settings, channels) => remote.register({ id: parentId }, child, brief, settings, channels), cleanupRemote: (child) => remote.cleanup(child), resolveRemoteRoute: (host, request) => remote.route(host, request) } : {}),
        log: ctx.log,
        tree: { far: crossingFar(), log: ctx.log },
        ...(ctx.inbox ? { inbox: ctx.inbox } : {}),
        inbound: async (host) => farInboundGap(host, ctx.relayState?.(host)),
        from: 'Bellwether, at your own request',
      },
      caller,
      { machine: optionalString(args['machine']), cwd: optionalString(args['cwd']), reason: optionalString(args['reason']), kind: optionalString(args['kind']) },
      { ...(ctx.restart ?? {}) },
    );
  }

  if (!record) throw new Error(`No Bellwether registry for ${ctx.parentId}. Start a session with the Bellwether extension loaded.`);

  if (name === 'agent_teleport' && args['cancel'] === true) {
    // A parent withdraws the teleport it asked for on a child that still works (issue #398).
    const target = optionalString(args['child']);
    if (!target) throw new Error('agent_teleport needs a child to cancel its teleport');
    const child = childById(record, target);
    if (!child) throw new Error(`No child of this session matches "${target}". Call agent_list to see them.`);
    return cancelTeleport(ctx.parentId, child);
  }

  // A session that names a child it freed is told the address to use, whichever tool it asks for (issue #262).
  const named = optionalString(args['child']) ?? optionalString(args['resume']) ?? optionalString(args['target']);
  const freedNamed = named ? freedEntry(record, named) : undefined;
  if (name === 'agent_send' && named && !childNamedLive(record, named)) {
    // A message is not an act of a parent: agent_send reaches a peer this session holds, and its reply says so (issue #262).
    const peer = peerForSend(record, addresses, named);
    if (peer && 'refusal' in peer) throw new Error(peer.refusal);
    if (peer) {
      const keys = Array.isArray(args['keys']) ? (args['keys'] as string[]) : undefined;
      if (keys?.length) throw new Error(`${peerNotChild(peer.entry, peer.freed)} Keys go into a pane, and a peer's pane is not this session's, so nothing was sent. Send text instead.`);
      const text = optionalString(args['text']);
      if (text) return sendToPeer(ctx, record, addresses, caller, peer, text);
    }
  }
  // A freed peer is adopted back with agent_adopt, which the block below runs.
  if (name !== 'agent_adopt' && named && freedNamed && !childNamedLive(record, named)) throw new Error(freedNotice(freedNamed));

  if (name === 'agent_spawn' && optionalString(args['resume'])) {
    const freed = freedEntry(record, optionalString(args['resume']) ?? '');
    if (freed && !record.children.some((entry) => entry.id === freed.id)) {
      // A route the caller names is a launch change, and a peer changes its own (issue #799).
      const changing = args['via'] !== undefined || args['model'] !== undefined || args['provider'] !== undefined;
      throw new Error(changing ? peerLaunchNotice(freed) : freedNotice(freed));
    }
    const target = optionalString(args['resume']) ?? '';
    const held = record.children.find((entry) => entry.id === target || entry.name === target || entry.session?.value === target);
    if (held && args['owns_worktree'] !== undefined) {
      throw new Error(`owns_worktree applies to a child that starts now: ${held.name} keeps the claim its spawn gave it, and its record already says whether retirement may remove its worktree.`);
    }
    if (args['add_channels'] !== undefined) {
      throw new Error(`add_channels starts a channel on a launch that builds a line now, and a resume continues one: call agent_restart on ${held?.name ?? target} with add_channels, which keeps the same session and names the entry on its next launch.`);
    }
    if (args['accept_undescribed'] === true && !(held === undefined && knowledgeTarget(target))) {
      throw new Error(`accept_undescribed applies to a knowledge entry resumed as a consultation, and "${target}" names ${held ? `a child of this session (${held.name})` : 'no knowledge entry'}. Drop it, or pass the key a knowledge search prints.`);
    }
    // A knowledge entry resumed as a consultation goes to the machine its card
    // names, which may be another one, and it is a child of this session rather
    // than a message to an earlier one (issue #501).
    if (!held && knowledgeTarget(target)) {
      return resumeKnowledge(ctx, record, caller, target, args);
    }
    const result = await spawnResume((host) => clientFor(ctx, host), ctx.parentId, {
      target: optionalString(args['resume']) ?? '',
      prompt: optionalString(args['prompt']),
      kind: optionalString(args['kind']),
      name: optionalString(args['name']),
      cwd: optionalString(args['cwd']),
      host: optionalString(args['machine']),
      ownsWorktree: args['owns_worktree'] === true,
      model: optionalString(args['model']),
      via: optionalString(args['via']),
      keyFile: optionalString(args['key_file']),
      provider: optionalString(args['provider']),
      args: Array.isArray(args['args']) ? (args['args'] as string[]) : undefined,
      focus: args['focus'] === true,
      registerRemote: registrar(ctx, record),
      resolveRemoteRoute: routeThere(ctx),
      cleanupRemote: remoteCleanup(ctx),
      inbox: ctx.inbox,
      from: senderName(record),
      workspace: optionalString(args['workspace']),
      workspaceLabel: optionalString(args['workspace_label']),
      localWorkspaces: async () => parseWorkspaces(await ctx.client.workspaceList()),
    });
    const { child } = result;
    const lines = result.corrected ? [result.corrected] : [];
    if (result.action === 'messaged') {
      if (result.corrected) ctx.watcher.reset(child.id);
      lines.push(`${child.name} is still alive in pane ${child.paneId}, so the prompt went to it as a message, with no new tab.`, result.reply, `herdr link: ${result.link}`);
      return lines.join('\n');
    }
    ctx.watcher.reset(child.id);
    const where = child.host === LOCAL_HOST ? '' : ` on machine ${child.host}`;
    const room = (args['workspace'] !== undefined || args['workspace_label'] !== undefined) && child.workspaceId ? `, in workspace ${workspaceName(child)}${child.ownsWorkspace ? ', which Bellwether created for it' : ''}` : '';
    lines.push(`${child.name} resumed session ${result.session.value}${where} in pane ${child.paneId}, as the same child ${child.id}, on route ${routeLabel(child.route)}${room}.`, 'Bellwether watches it again, and its earlier events and receipts carry on.');
    const repeated = repeatedBriefNote(child, result.brief);
    if (repeated) lines.push(repeated);
    if (result.briefNote) lines.push(result.briefNote);
    if (result.channelNote) lines.push(result.channelNote);
    lines.push(`herdr link: ${result.link}`);
    return lines.join('\n');
  }

  if (name === 'agent_spawn') {
    const asked = typeof args['max_depth'] === 'number' ? (args['max_depth'] as number) : undefined;
    const depth = childCeiling(record, asked, caller);
    const options: SpawnOptions = {
      kind: optionalString(args['kind']) ?? 'pi',
      name: optionalString(args['name']) ?? '',
      cwd: optionalString(args['cwd']),
      prompt: optionalString(args['prompt']),
      model: optionalString(args['model']),
      via: optionalString(args['via']),
      keyFile: optionalString(args['key_file']),
      provider: optionalString(args['provider']),
      parentModel: caller.model,
      callerRoute: caller.route,
      args: Array.isArray(args['args']) ? (args['args'] as string[]) : undefined,
      focus: args['focus'] === true,
      stuckMinutes: typeof args['stuck_minutes'] === 'number' ? (args['stuck_minutes'] as number) : undefined,
      reads: checkReads(args['reads']),
      addChannels: checkChannelChange(args['add_channels'], undefined)?.add,
      inactiveMinutes: typeof args['inactive_minutes'] === 'number' ? (args['inactive_minutes'] as number) : undefined,
      maxDepth: depth.ceiling,
      spawnerCeiling: depth.spawnerCeiling,
      host: optionalString(args['machine']) ?? LOCAL_HOST,
      workspace: optionalString(args['workspace']),
      workspaceLabel: optionalString(args['workspace_label']),
      ownsWorktree: args['owns_worktree'] === true,
    };
    if (!optionalString(args['kind'])) throw new Error('agent_spawn needs a kind for a new child, or resume to message an earlier one.');
    if (!options.name) throw new Error('agent_spawn needs a name for a new child, or resume to message an earlier one.');
    // Where this session's children live on that machine: beside its live ones there, else beside it (issue #504).
    const linked = (options.host ?? LOCAL_HOST) === LOCAL_HOST ? localChildrenHerdr(record) : undefined;
    const pinned = farChildrenSession(record, options.host ?? LOCAL_HOST);
    // Resolve the machine before anything is written, so a typo leaves no record.
    const client = await clientFor(ctx, options.host ?? LOCAL_HOST, pinned);
    const { child, link, modelNote, harnessNote, envNote, startNote, briefNote, channelNote, integrationNote, inheritNote, decisions } = await spawnChild(client, record, options, undefined, {
      forget: (childId) => ctx.watcher.forget(childId),
      registerRemote: registrar(ctx, record),
      resolveRemoteRoute: routeThere(ctx),
      cleanupRemote: remoteCleanup(ctx),
      localWorkspaces: async () => parseWorkspaces(await ctx.client.workspaceList()),
      inbox: ctx.inbox,
      from: senderName(record),
    });
    // The depth-0 session's max_depth is the tree's ceiling, raised only by its own spawns.
    const tree = raiseTree(record, asked);
    if (tree !== undefined) mutateParent(record.id, (parentRecord) => {
      parentRecord.maxDepth = tree;
    });
    const where = child.host === LOCAL_HOST ? '' : ` on machine ${child.host}`;
    const room = child.ownsWorkspace ? `, in workspace ${workspaceName(child)}, which Bellwether created for it` : options.workspace && child.workspaceId ? `, in workspace ${workspaceName(child)}` : '';
    // A child that runs on its harness's own server has no pane, tab or herdr link to give, and its session is what names it there.
    const onServer = serverRuns(child) !== undefined;
    const started = onServer
      ? `${child.name} started as a ${child.kind} agent${where} on ${child.kind}'s server, as session ${child.session?.value ?? 'unknown'}.`
      : `${child.name} started as a ${child.kind} agent${where} in pane ${child.paneId}, tab ${child.tabId ?? child.paneId}${room}${child.route ? `, on route ${routeLabel(child.route)}` : ''}.`;
    const lines = [started, `Bellwether watches it, and your next turn starts when it changes state.`, ...(onServer ? [] : [`herdr link: ${link}`])];
    // The claim shows here, while a person can still stop it (issue #341).
    const placed = placementNote(child.host, linked, ownPaneHerdr(record), pinned, farSessionOf(client));
    if (placed) lines.push(placed);
    if (child.ownsWorktree && child.cwd) lines.push(`Retirement will remove its worktree ${child.cwd} and its branch once it exits, if its work is merged, on a remote branch or in a merged pull request.`);
    if (briefNote) lines.push(briefNote);
    if (depth.note) lines.push(depth.note);
    if (inheritNote) lines.push(inheritNote);
    if (modelNote) lines.push(modelNote);
    if (harnessNote) lines.push(harnessNote);
    if (startNote) lines.push(startNote);
    if (envNote) lines.push(envNote);
    if (channelNote) lines.push(channelNote);
    if (integrationNote) lines.push(integrationNote);
    if (decisions?.length) lines.push(describeDecisions(child.name, decisions));
    return lines.join('\n');
  }

  if (name === 'agent_adopt') {
    const given = optionalString(args['target']);
    if (!given) throw new Error('agent_adopt needs a target: a pane id or a live agent name');
    const parsed = adoptTarget(given, optionalString(args['machine']));
    const { host, target } = parsed;
    let client: HerdrClient;
    try {
      client = await clientFor(ctx, host);
    } catch (error) {
      throw new Error(`Cannot adopt ${target} on machine ${host}: ${(error as Error).message}`);
    }
    const claim = ctx.remote?.claim?.bind(ctx.remote);
    // A freed peer comes back as the child it was, under the id the freeing kept (issue #801).
    const freed = freedEntry(record, given) ?? (target === given ? undefined : freedEntry(record, target));
    const { child, link, already, revived, from, replaced, restored, unconfirmed, inDoubt, takenFrom, session: farReach, messages: farMessages } = await adoptPane(client, record, { target, host, name: optionalString(args['name']), ...(freed ? { readopt: { id: freed.id, name: freed.name, ...(freed.session ? { session: freed.session } : {}) } } : {}), stuckMinutes: typeof args['stuck_minutes'] === 'number' ? (args['stuck_minutes'] as number) : undefined, inactiveMinutes: typeof args['inactive_minutes'] === 'number' ? (args['inactive_minutes'] as number) : undefined, ...(claim ? { claim } : {}), ...(ctx.sessionReach ? { sessionReach: ctx.sessionReach } : {}), ...(ctx.sessionGateway ? { sessionGateway: ctx.sessionGateway } : {}), ...(ctx.holderCheck ? { holderCheck: ctx.holderCheck } : {}), ...(ctx.log ? { log: ctx.log } : {}) }).catch(async (error: unknown) => {
      throw await ambiguousTarget(ctx, given, parsed, error as Error);
    });
    if (already) {
      const held = `${child.name} in pane ${child.paneId} is already a child of this session.`;
      // Issue #219: the claim on the child's machine was asked for again.
      if (restored) return [`${held} Machine ${host} had lost its record of it, and holds it again as child ${child.id}.`, adoptedReach(farReach, host, farMessages, child.kind, child), `herdr link: ${link}`].join('\n');
      if (unconfirmed) return `${held} Machine ${host} could not confirm it: ${unconfirmed}.`;
      return held;
    }
    // Issue #211: the relay lost the far machine's answer, so the claim there is unknown until the watcher asks again.
    if (inDoubt) return [`Machine ${host} did not answer the adoption of pane ${child.paneId} (${inDoubt}), so Bellwether does not know whether it recorded it. The child stands as ${child.name}, child ${child.id}, in doubt: Bellwether asks that machine again and reports what it learns. Until then the child sends no events.`, `herdr link: ${link}`].join('\n');
    const where = host === LOCAL_HOST ? '' : ` on machine ${host}`;
    const session = child.session ? ` Its harness session is ${child.session.value}.` : '';
    const outage = host === LOCAL_HOST ? '' : ` While the connection to machine ${host} is down, agent_list shows it unreachable, not exited.`;
    const reach = host === LOCAL_HOST ? ctx.sessionReach?.(child.paneId) : farReach;
    const messages = host === LOCAL_HOST ? ctx.sessionMessages?.(child.paneId) : farMessages;
    // The agent is this session's child again, and the freeing's record leaves its peer list.
    let filesNote = '';
    const readopted = freed && child.id === freed.id;
    if (readopted && freed) {
      readoptFreed(ctx.parentId, freed.id);
      // The freeing removed the launch files, so the adoption writes them again and a
      // restart starts the child with its own id without anyone rebuilding them by hand.
      if (host === LOCAL_HOST) {
        try {
          await childStartFiles(record, child, undefined);
          filesNote = " Its settings and MCP configuration are in this machine's Bellwether home again, so a restart starts it with its own child id.";
        } catch (error) {
          filesNote = ` Bellwether could not write its launch files here: ${(error as Error).message} agent_restart writes them before it starts the child.`;
        }
      }
    }
    // Issue #191: a harness that resumed the session of a child adopted before is that child, under its id.
    const first = readopted && freed
      ? `Adopted ${child.name} back, as the same child ${child.id}: this session freed it at ${freed.freedAt}, and it is its child again${where}.${filesNote} Its history stays its own, since the knowledge entry keeps its id, its names and its stages.`
      : revived
      ? `Adopted ${child.name} again, as the same child ${child.id}: its harness resumed session ${child.session?.value ?? 'unknown'} in pane ${child.paneId}${from ? `, where pane ${from} ran it before` : ''}. Bellwether watches it from now on.${outage}`
      : `Adopted ${child.name}, a ${child.kind} agent${where} in pane ${child.paneId}, as child ${child.id}.${takenFrom ? ` It was held by session ${takenFrom.parentId}, which no longer runs: ${takenFrom.why}. Its record moved to this session under the same child id, so the reports its adapter already sends reach this one, and Bellwether watches it from now on.` : ' Bellwether watches it from now on.'}${session}${outage}${replaced ? ` Machine ${host} holds session ${child.session?.value ?? 'unknown'} in pane ${child.paneId} as child ${child.id}, so that child id replaces ${replaced}, which stays exited.` : ''}`;
    // A record moved from a parent that ended: subscribe to its pane now, not at the watcher's next pass.
    if (takenFrom) ctx.adopted?.(ctx.parentId, child.id);
    return [first, adoptedReach(reach, host, messages, child.kind, child), `herdr link: ${link}`].join('\n');
  }

  if (name === SEARCH_AGENT_TOOL) {
    const query = typeof args['query'] === 'string' ? args['query'].trim() : '';
    if (!query) throw new Error(SEARCH_AGENT_EMPTY);
    const given = args['limit'];
    const limit = given === undefined ? SEARCH_AGENT_LIMIT : Math.min(Math.max(Math.floor(Number(given)), 1), SEARCH_AGENT_LIMIT_MAX);
    if (!Number.isFinite(limit)) throw new Error(`search_agent takes limit as a whole number from 1 to ${SEARCH_AGENT_LIMIT_MAX}, and ${String(given)} is not one`);
    const machine = optionalString(args['machine']);
    // A machine list that fails leaves this machine to search, and the reply says so.
    let hostsError: string | undefined;
    const hosts = ctx.knownHosts ? await ctx.knownHosts().catch((error: unknown) => { hostsError = (error as Error).message; return [LOCAL_HOST]; }) : [LOCAL_HOST];
    // One deadline for the whole search: every machine's listing and its handles, so one slow machine holds up nothing past it.
    const deadline = Date.now() + SEARCH_HOST_MS;
    const gathered = await gatherAgents({ hosts, herdr: (host) => herdrListing(ctx, host, deadline), parents: listParents(), knowledge: store().knowledgeEntries(), caller: { ...(record ? { record } : {}), ...(ownBook ? { book: ownBook.book } : {}) }, handles: (host, asks) => searchHandles(ctx, host, asks, deadline) }, machine ? { machine } : {});
    const text = describeSearch(query, rankAgents(gathered.agents, query), gathered, limit);
    return hostsError ? `${text}\n\nOnly this machine was searched, because herdr could not list the saved machines: ${hostsError}` : text;
  }

  if (name === 'agent_list') {
    const freedLines = describeFreed(record.freed ?? []);
    // A session that is itself freed has no children; it reads what it is and where its former parent is.
    const self = freedSelf;
    const selfLine = self ? freedSelfLine(self) : undefined;
    const tail = [...(freedLines.length ? ['', ...freedLines] : []), ...(selfLine ? ['', selfLine] : [])];
    if (!record.children.length) return ['No children yet. Start one with agent_spawn.', ...tail].join('\n');
    const nested = record.children.flatMap((child) => (hostOf(child) === LOCAL_HOST && child.session ? (readParent(parentId(child.harness, sessionIdentity(child.session.value)))?.children ?? []) : []));
    const routeOf = await gatewayReader(ctx, [...record.children, ...nested]);
    const header = 'name\tkind\tvia\troute\tstate\tage\thost\tworkspace\tpane\tdepth\tunread\tcwd\tlast pane';
    const depth = record.children.flatMap((child) => describeDepth(child));
    // A grant line names the seal and the path, and never the value.
    const secrets = record.children.flatMap((child) => describeSecrets(child));
    const briefs = record.children.flatMap((child) => describeBrief(child));
    const messages = record.children.flatMap((child) => describeMessages(child));
    const modelChanges = describeModelChanges(record.children);
    // One look at herdr says whether an exited child's workspace went with its pane.
    const view = record.children.some((child) => child.exitedAt && hostOf(child) === LOCAL_HOST) ? await herdrView(ctx.client) : undefined;
    const reports = describeLastReports(record.children);
    const adapters = describeNoAdapter(record.children);
    const watch = describeWatch(record.children);
    const channels = describeChannels(record.children);
    const launchArgs = describeLaunchArgs(record.children);
    // A child that adopted or spawned children of its own holds them in a registry of its own, which this machine keeps (issue #575).
    const grandchildren = describeGrandchildren(record.children, routeOf);
    const counted = countLines([...record.children.filter((child) => !child.exitedAt), ...grandchildren.live].map((child) => ({ machine: hostOf(child), route: routeOf(child) })));
    // An exited child keeps its name, so a respawn under that name leaves two rows that answer to it (issue #473).
    const shared = sharedNames(record.children);
    const sharing = [...shared].map(([shareName, { records, reaches }]) => {
      const live = records.filter((child) => !child.exitedAt).length;
      if (!reaches) return `${shareName}: ${records.length} records share this name, and ${live} of them are live, so a call by the name is refused. Name a pane or an id.`;
      const which = live ? `the live child, ${reaches.id} in pane ${reaches.paneId}` : `the newest, ${reaches.id} in pane ${reaches.paneId}`;
      return `${shareName}: ${records.length} records share this name${live ? '' : ', none of them live'}. A call by the name reaches ${which}. Name a pane or an id to reach another.`;
    });
    return [header, ...record.children.map((child) => describeChild(child, routeOf(child), ctx.watcher, ctx.relayState, view, shared)), ...(counted.length ? ['', 'Routes by machine:', ...counted] : []), ...tail, ...(sharing.length ? ['', 'Names more than one record has:', ...sharing] : []), ...(modelChanges.length ? ['', 'Model changes a teleport made:', ...modelChanges] : []), ...(grandchildren.rows.length ? ['', 'Children of your children, from each one\'s own registry on this machine:', 'parent\tchild\tkind\troute\tstate\tpane\tdepth\tcwd', ...grandchildren.rows] : []), ...(depth.length ? ['', 'Depth requests and grants:', ...depth] : []), ...(watch.length ? ['', 'Watch thresholds other than the defaults, which the watch field of agent_patch changes:', ...watch] : []), ...(channels.length ? ['', 'Channels the last launch decided on the machine that ran each child:', ...channels] : []), ...(launchArgs.length ? ['', 'Launch arguments a restart changed from what each child was spawned with:', ...launchArgs] : []), ...(secrets.length ? ['', 'Secrets:', ...secrets] : []), ...(briefs.length ? ['', `Each child's newest brief and how it arrived (on the record, children[].briefs[].delivery):`, ...briefs] : []), ...(messages.length ? ['', 'Messages to children, newest three each:', ...messages] : []), ...(adapters.length ? ['', 'Adopted without a Bellwether adapter:', ...adapters] : []), ...(reports.length ? ['', 'Last reports:', ...reports] : [])].join('\n');
  }

  if (name === GIVE_TOOL || name === RETURN_TOOL) {
    const target = optionalString(args['child']);
    if (!target) throw new Error(`${name} needs a child`);
    const hooks = giveHooks(ctx);
    const hellos = ctx.hellos?.() ?? [];
    if (name === GIVE_TOOL) {
      const to = optionalString(args['to']);
      if (!to) throw new Error(`agent_give needs a session to give the child to, as \`to\``);
      return giveChild(hooks, ctx.parentId, { child: target, to, ...(optionalString(args['reason']) ? { reason: optionalString(args['reason']) } : {}) }, hellos);
    }
    const reason = optionalString(args['reason']);
    if (!reason) throw new Error('agent_return needs a reason: it says why the child cannot stay with this session');
    return returnChild(hooks, ctx.parentId, { child: target, reason, ...(optionalString(args['to']) ? { to: optionalString(args['to']) } : {}) });
  }

  if (name === FREE_TOOL) {
    const target = optionalString(args['child']);
    if (!target) throw new Error('agent_free needs a child');
    // A freed agent keeps its own children, so agent_free stays available for them, and not for its former parent.
    const own = freedSelf;
    const former = own?.peers.find((peer) => peer.relation === 'former-parent');
    if (own && (target === former?.address || target === former?.name || target === own.freed?.by)) throw new Error(alreadyFree(own));
    // A child is free to end its own supervision, naming its parent's address or its own (issue #262).
    const held = caller.childId ? localParentOf(caller.childId) : undefined;
    if (held && caller.childId) {
      const parentAddress = sessionAddress(held.parent);
      const itself = target === caller.childId || target === held.child.name || target === held.child.paneId;
      if (itself || target === held.parent.id || target === parentAddress) return freeSelfFromParent(freeHooks(ctx), caller.childId, { reason: optionalString(args['reason']) });
    }
    return freeChild(freeHooks(ctx), ctx.parentId, caller, { child: target, reason: optionalString(args['reason']) });
  }

  if (name === 'agent_move') {
    const target = optionalString(args['child']);
    if (!target) throw new Error('agent_move needs a child');
    const known = childById(record, target);
    try {
      const result = await moveChild(
        {
          clientFor: (host) => clientFor(ctx, host),
          endpointFor: ctx.endpointFor ?? moveEndpoints(),
          knownHosts: ctx.knownHosts ?? (() => knownHosts()),
          registerRemote: registrar(ctx, record),
          resolveRemoteRoute: routeThere(ctx),
          cleanupRemote: remoteCleanup(ctx),
          log: ctx.log,
          tree: { far: crossingFar(), log: ctx.log },
        },
        ctx.parentId,
        { child: target, machine: optionalString(args['machine']), cwd: optionalString(args['cwd']), kind: optionalString(args['kind']), reason: optionalString(args['reason']), acceptLoss: args['accept_loss'] === true },
      );
      const place = (host: string): string => (host === LOCAL_HOST ? 'this machine' : `machine ${host}`);
      return [
        `${result.child.name} moved from ${place(result.from)} to ${place(result.to)}, as the same child ${result.child.id}, and resumed its session in pane ${result.child.paneId}.`,
        `Its session crossed as ${result.bytes} bytes and was verified at ${result.sessionFile}. Bellwether watches it there, and collects its reports from that machine.`,
        ...(result.leftBehind.length ? [`Left behind, as accept_loss allowed:`, ...result.leftBehind.map((line) => `- ${line}`)] : []),
        `herdr link: ${result.link}`,
      ].join('\n');
    } finally {
      // The child's old pane and its classifier state belong to the machine it left, or to the start that failed.
      if (known) ctx.watcher.reset(known.id);
    }
  }

  if (name === 'agent_teleport') {
    const target = optionalString(args['child']);
    if (!target) throw new Error('agent_teleport needs a child');
    const known = childById(record, target);
    if (!known) throw new Error(`No child of this session matches "${target}". Call agent_list to see them.`);
    const request = { machine: optionalString(args['machine']), cwd: optionalString(args['cwd']), kind: optionalString(args['kind']), reason: optionalString(args['reason']), acceptLoss: args['accept_loss'] === true, ...(args['close_adopted'] === true ? { closeAdopted: true } : {}), ...(args['model_map'] !== undefined ? { modelMap: readModelMap(args['model_map']) } : {}) };
    const remote = ctx.remote;
    // What a teleport needs of this daemon, whichever path runs it: the same deps serve a direct crossing and a deferred one.
    const crossing = {
      clientFor: (host: string) => clientFor(ctx, host),
      endpointFor: ctx.endpointFor ?? moveEndpoints(),
      knownHosts: ctx.knownHosts ?? (() => knownHosts()),
      ...(remote ? { registerFor: (parentId: string) => (child: ChildRecord, brief?: string, settings?: Parameters<typeof remote.register>[3], channels?: Parameters<typeof remote.register>[4]) => remote.register({ id: parentId }, child, brief, settings, channels), cleanupRemote: (child: ChildRecord) => remote.cleanup(child), resolveRemoteRoute: (host: string, ask: Parameters<typeof remote.route>[1]) => remote.route(host, ask) } : {}),
      log: ctx.log,
      tree: { far: crossingFar(), log: ctx.log },
      ...(ctx.inbox ? { inbox: ctx.inbox } : {}),
      inbound: async (host: string) => farInboundGap(host, ctx.relayState?.(host)),
      from: senderName(record),
    };
    try {
      // A working or blocked child is asked for, not refused: the request waits for herdr to report the turn over (issue #398).
      const state = teleportState(known);
      if (state === 'live' && (known.lastStatus === 'working' || known.lastStatus === 'blocked')) {
        return await deferChildTeleport(crossing, ctx.parentId, known, request, { ...(ctx.restart ?? {}) });
      }
      const result = await teleportChild({ ...crossing, registerRemote: registrar(ctx, record), resolveRemoteRoute: routeThere(ctx), cleanupRemote: remoteCleanup(ctx), by: record.id, requester: 'parent' }, ctx.parentId, { child: target, ...request });
      return teleportReply(result).join('\n');
    } finally {
      // The child's old pane and its classifier state belong to the machine it left, or to the start that failed.
      if (known) ctx.watcher.reset(known.id);
    }
  }

  const target = optionalString(args['child']);
  if (!target) throw new Error(`${name} needs a child`);
  const child = resolve(record, target);
  if (!child) {
    const freed = freedEntry(record, target);
    if (freed) throw new Error(freedNotice(freed));
    throw new Error(`No child of this session matches "${target}". Call agent_list to see them.`);
  }
  // Pane ids are scoped to one herdr server, so every call goes to the child's host.
  const herdr = await clientFor(ctx, hostOf(child), child.paneHerdr);

  // A child whose run lives on its harness's server has no pane: its reads,
  // messages and stop go to that server, and herdr is never asked about it.
  const runs = serverRuns(child);
  if (runs && name === 'agent_read') {
    if (typeof args['lines'] === 'number') throw new Error(`${child.name} has no screen to read: its session runs on ${harnessFor(child.kind)?.label ?? 'its harness'}'s own server and has no pane. Call agent_read without lines for its last answer.`);
    const note = goneCwdLine(child, ctx.retireOps ?? realRetireOps()) ?? (child.retireOutcome ? retireLine(child) : undefined);
    const last = await runs.last(child);
    const answer = last.text ?? (last.failed ? `${child.name}'s last turn failed: ${last.failed}` : (harnessFor(child.kind)?.conversation.pending?.(child).note ?? `${child.name} has no answer yet.`));
    return note ? `${note}\n${answer}` : answer;
  }

  if (name === 'agent_read') {
    // herdr reuses a closed pane's id, so a read of the recorded pane must find
    // this child's session there, or it would show a stranger's screen.
    requirePaneSession(child, await herdr.agentList().catch(() => undefined), 'read');
    const lines = typeof args['lines'] === 'number' ? (args['lines'] as number) : undefined;
    // Pane feature: agent_read with lines, a screen the parent asked to see.
    if (lines) return shownScreen(await herdr.paneRead({ paneId: child.paneId, source: 'recent_unwrapped', lines }));
    if (hostOf(child) !== LOCAL_HOST) return readRemoteChild(ctx, child, herdr);
    // A working directory that is gone, or a retirement, comes first, in one line.
    const note = goneCwdLine(child, ctx.retireOps ?? realRetireOps()) ?? (child.retireOutcome ? retireLine(child) : undefined);
    if (note) return `${note}\n${await readLocalChild(ctx, child, herdr)}`;
    return readLocalChild(ctx, child, herdr);
  }

  if (name === 'agent_send') {
    // Text and keys alike go only to a child this parent may speak for (issue #279).
    requireAuthority(child, 'message');
    const text = optionalString(args['text']);
    const keys = Array.isArray(args['keys']) ? (args['keys'] as string[]) : undefined;
    if (keys?.length && runs) throw new Error(`${child.name} takes no keys: its session runs on ${harnessFor(child.kind)?.label ?? 'its harness'}'s own server and has no pane. Send text with agent_send.`);
    if (keys?.length) {
      // Keys go into a pane, so the pane must be the child's: herdr reuses a
      // closed pane's id, and a working child's turn is not a parent's to cut
      // short (2026-12-07: a parent released a child that was mid-turn).
      const live = (await herdr.agentList().catch(() => undefined))?.find((pane) => pane.paneId === child.paneId);
      if (live?.agentSessionId && child.session && !sameSession(live.agentSessionId, child.session.value)) {
        throw new Error(`${child.name}'s record names pane ${child.paneId}, and herdr reports session ${live.agentSessionId} there, so Bellwether sent no keys: another session holds that pane. Call agent_list, and restart or adopt the session herdr reports.`);
      }
      const status = live?.agentStatus ?? child.lastStatus;
      if (status === 'working') {
        throw new Error(`${child.name} is working, and Bellwether sends no keys to a child mid-turn: herdr reports ${status}, it has been quiet for ${quietAge(child.lastBusyAt, Date.now())}, and ${transcriptFacts(child)} Send text with agent_send, or wait for its turn to end.`);
      }
      // Pane feature: agent_send keys, which the parent chose to send.
      await herdr.sendKeys(child.paneId, keys);
      return `Sent ${keys.join(' ')} to ${child.name}.`;
    }
    if (!text) throw new Error('agent_send needs text or keys');
    return (await messageChild({ herdr, parentId: ctx.parentId, from: senderName(record), child, text, inbox: ctx.inbox, expectIdle: true })).text;
  }

  if (name === 'agent_stop') {
    // The stop ends the session, so a card it posted would have nobody to take
    // the person's answer.
    const cards = await cardAsk(ctx, cardAgent(child.kind, child.session?.value), args['orphan_cards'] === true, child.name);
    if (cards.refusal) throw new Error(cards.refusal);
    if (!args['force'] && runs && child.lastStatus === 'working') {
      return `${child.name} is working, so agent_stop refused to stop it. Pass force to stop it anyway. Its session runs on ${harnessFor(child.kind)?.label ?? 'its harness'}'s own server, so agent_read gives its last answer rather than a screen.`;
    }
    if (!args['force'] && !runs && (child.lastStatus === 'working' || child.lastStatus === 'blocked')) {
      // Pane feature: agent_stop shows the parent what the busy child is doing.
      const tail = shownScreen(await herdr.paneRead({ paneId: child.paneId, source: 'recent_unwrapped', lines: 20 }).catch(() => BLANK_SCREEN));
      return `${child.name} is ${child.lastStatus}, so agent_stop refused to close it. Pass force to close it anyway.\n${tail}`;
    }
    // A child that spawned children of its own names what becomes of them
    // before its tab closes, or the stop is refused with nothing written.
    const holder = readParent(ctx.parentId);
    if (!holder) throw new Error(`No Bellwether registry for ${ctx.parentId}, so this session holds no child to close.`);
    const own = ownRecordsOf(child.session?.value, [child.id], ctx.ownRecords?.(child) ?? []);
    const back = ctx.schedules ? respawnLine(ctx.schedules.deps().store, { childId: child.id, ...(child.session ? { session: child.session.value } : {}) }) : '';
    // So does a child that owns running workflows on this machine: they stop
    // with it, or the stop is refused with their ids and nothing written.
    const running = runningWorkflowsOfSession(store(), child.session?.value, [child.id], ctx.ownRecords?.(child) ?? []);
    const workflowRefusal = workflowDepartureRefusal(child.name, running, optionalString(args['workflows']), 'agent_stop');
    if (workflowRefusal) throw new Error(workflowRefusal);
    if (running.length && !ctx.workflows) throw new Error(`${child.name} owns running workflows (${namedWorkflows(running)}), and this daemon has no engine to stop them. Nothing was written.`);
    // A child on another machine has its workflows in that machine's store: its daemon runs the same check now, and stops them only after every local check below has passed.
    const far = await farDepartureCheck(ctx, child, optionalString(args['workflows']));
    if (far?.refused) throw new Error(far.refused);
    // No workflow starts for the departing owner from here until the retirement is written, or one that started in between would outlive it.
    const releaseOwners = (ctx.workflows as WorkflowToolsPort | undefined)?.depart(ownerIdsOfSession(child.session?.value, [child.id], ctx.ownRecords?.(child) ?? []));
    let disposal: string | undefined;
    let workflowsStopped: string;
    let leftAlone: string | undefined;
    try {
      disposal = (await disposeNow(
        { holder, retiring: child, ...(optionalString(args['children']) === undefined ? {} : { requested: optionalString(args['children']) as string }), grandparent: holder, own, asker: 'parent', ...(ctx.adopted ? { watched: ctx.adopted } : {}), ...(ctx.childrenLeft ? { forgotten: ctx.childrenLeft } : {}) },
        freeHooks(ctx),
        ctx.log,
      ))?.text;
      // herdr reuses a closed tab's id, so the tab about to close must hold this
      // child's session: another session there is not this parent's to end. This
      // check runs before any workflow stops, so a refusal here stops nothing.
      if (!runs) requirePaneSession(child, await herdr.agentList().catch(() => undefined), 'stop', child.tabId ? 'tab' : 'pane');
      // Every check that can refuse the stop has passed, so the far workflows stop now, and then the local ones.
      const farStopped = (await far?.stop()) ?? [];
      // The stop retires the child: the intent is written before the tab closes,
      // and the daemon removes the worktree after it, never the child. Issue #143.
      if (running.length) await (ctx.workflows as WorkflowToolsPort).stopOwned(running.map((workflow) => workflow.id), `its owner ${child.name} was stopped`);
      workflowsStopped = stoppedLine(running.length ? running : farStopped);
      const retireOps = ctx.retireOps ?? realRetireOps();
      leftAlone = await retireOnStop(ctx.parentId, child, retireOps).catch((error: unknown) => `Retirement could not read its working directory ${child.cwd}, so it leaves it in place: ${(error as Error).message}`);
    } finally {
      releaseOwners?.();
      // The far mark ends with the parent's own, whether the stop reached its write or not.
      await far?.release().catch((error: Error) => ctx.log?.(`agent_stop: could not release ${child.name}'s far departure mark: ${error.message}`));
    }
    // A tab or pane herdr no longer has is already closed, as a pane herdr
    // dropped with no event reaching the watcher leaves it: the stop finishes
    // the record instead of failing on a close of nothing.
    let alreadyGone = false;
    // A session on its harness's server stops through that server, for good.
    const closeTarget = runs ? runs.stop(child) : child.tabId ? herdr.tabClose(child.tabId) : herdr.paneClose(child.paneId);
    await closeTarget.catch((error: unknown) => {
      if (runs || !closedAlready(error)) throw error;
      alreadyGone = true;
    });
    updateChild(ctx.parentId, child.id, (entry) => {
      runEnds(entry, { at: new Date().toISOString() });
    });
    // A brief nothing shows the child read stays, so a resume can still hand it over.
    removeChildFiles(child.id, hostOf(child) === LOCAL_HOST ? child.cwd : undefined, { briefs: !keepsBriefs(child) });
    // A workspace Bellwether made for the child closes once nothing is left in it.
    const released = await releaseWorkspace(herdr, child).catch((error: unknown) => {
      ctx.log?.(`agent_stop: could not check ${child.name}'s workspace ${child.workspaceId}: ${(error as Error).message}`);
      return undefined;
    });
    const roomNote = released === 'kept' ? ` Its workspace ${workspaceName(child)} stays open, because it still holds another tab.` : '';
    // The stop marked the exit, so the pane_closed that follows finds it
    // recorded. The cleanup starts here as well, and the first to see the pane
    // gone does it, once. Issue #120.
    // The reply waits a bounded time for that pass, so it can say what became of the worktree.
    let waited: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([ctx.watcher.childStopped(child.id), new Promise<void>((done) => (waited = setTimeout(done, STOP_RETIRE_WAIT_MS)))]);
    clearTimeout(waited);
    const settled = readParent(ctx.parentId)?.children.find((entry) => entry.id === child.id) ?? child;
    // The line covers each worktree on another machine too, which the daemon there retires on this one's request (issue #242).
    const line = leftAlone ?? retireLine(settled);
    const retireNote = line ? ` ${line}` : '';
    // A child on another machine has its brief, config and relay record there.
    if (hostOf(child) !== LOCAL_HOST && ctx.remote) {
      try {
        await ctx.remote.cleanup(child);
      } catch (error) {
        const reason = (error as Error).message.trim().replace(/\.$/, '');
        ctx.log?.(`agent_stop: could not remove ${child.name}'s files on machine ${hostOf(child)}, and the watcher tries again: ${reason}`);
        // The watcher owns the retry (issue #258).
        cleanupLeft(ctx.parentId, child.id, hostOf(child), reason, Date.now());
        return `Closed ${child.name}.${workflowsStopped ? ` ${workflowsStopped}` : ''}${roomNote}${retireNote} Its brief, MCP config and relay record on machine ${hostOf(child)} could not be removed: ${reason}. Bellwether tries again for ${Math.round(RESTART_DEFER_MS / 60_000)} minutes, and on each relay connection to that machine; \`bellwether relay-cleanup --child ${child.id}\` on that machine removes them by hand.${back ? ` ${back}` : ''}`;
      }
    }
    return `Closed ${child.name}.${workflowsStopped ? ` ${workflowsStopped}` : ''}${alreadyGone ? ' Its tab was already gone from herdr.' : ''}${disposal ? ` ${disposal}` : ''}${roomNote}${retireNote}${cards.note ? ` ${cards.note}` : ''}${back ? ` ${back}` : ''}`;
  }

  throw new UnknownTool(name);
}

/** A local child's last message, from its harness's store or transcript, or its screen when neither holds one yet. */
async function readLocalChild(ctx: ToolContext, child: ChildRecord, herdr: HerdrClient): Promise<string> {
  // A harness whose conversation sits in a store of its own, such as
  // OpenCode's, answers from there, not from a transcript file.
  const conversation = harnessFor(child.kind)?.conversation;
  if (conversation?.lastMessage) {
    const answer = conversation.lastMessage(child);
    if (answer) return answer;
    const pending = conversation.pending?.(child);
    if (pending) {
      if (!pending.withScreen) return pending.note;
      // Pane feature: agent_read for a child whose store holds no answer yet.
      const screen = shownScreen(await herdr.paneRead({ paneId: child.paneId, source: 'recent_unwrapped', lines: 40 }).catch(() => BLANK_SCREEN));
      return screen ? `${pending.note}\n${screen}` : pending.note;
    }
  }
  const transcript = child.transcript ?? transcriptFromSession(ctx.parentId, child);
  const message = transcript ? lastAssistantMessage(transcript) : undefined;
  if (message) return message;
  // Pane feature: agent_read for a child whose transcript holds no message yet.
  return shownScreen(await herdr.paneRead({ paneId: child.paneId, source: 'recent_unwrapped', lines: 40 }));
}

/**
 * A local child's transcript, found from its session when the record holds
 * none yet: a pi session is the file itself. What is found goes on the record.
 */
/**
 * The watch tools. The owner is the calling session, by its registry id and
 * the child id it goes by. A parent's `child` names a child it started: a
 * local one owns the watch by its child id, and one on another machine gets
 * it from that machine's daemon over the relay.
 */
async function runWatchTool(ctx: ToolContext, name: string, args: Record<string, unknown>, caller: CallerIdentity): Promise<string> {
  const watches = ctx.watches;
  if (!watches) throw new Error('This daemon runs no watches. A daemon from this release does: `bellwether doctor` says which one this session reached.');
  const self = { ownerId: ctx.parentId, ...(caller.childId ? { ownerChildId: caller.childId } : {}) };
  if (name === WATCH_ADD_TOOL) {
    const target = optionalString(args['child']);
    const { child: _child, ...rest } = args;
    if (!target) return watches.add(self, rest);
    const holder = readParent(ctx.parentId);
    if (!holder) throw new Error(`No Bellwether registry for ${ctx.parentId}, so this session holds no child to add a watch for.`);
    const child = resolve(holder, target);
    if (!child) throw new Error(`No child of this session matches "${target}". Call agent_list to see them.`);
    if (child.exitedAt) throw new Error(`${child.name} has exited, so it has no session to receive a watch's events.`);
    requireAuthority(child, 'watch');
    const host = hostOf(child);
    if (host !== LOCAL_HOST) {
      if (!ctx.relayWatch) throw new Error(`${child.name} runs on machine ${host}, and this daemon has no relay to add a watch there.`);
      return ctx.relayWatch(host, ctx.parentId, child.id, rest);
    }
    return watches.add({ ownerId: `child:${child.id}`, ownerChildId: child.id, registeredBy: ctx.parentId }, rest);
  }
  if (name === WATCH_LIST_TOOL) return watches.list(self, ctx.parentId);
  if (name === WATCH_READ_TOOL) return watches.read(self, args);
  if (name !== WATCH_REMOVE_TOOL) throw new UnknownTool(name);
  return watches.remove(self, args, ctx.parentId);
}

/** What a session's tools need of the daemon's workflows. */
export interface WorkflowToolsPort {
  start(ownerId: string, caller: CallerIdentity, args: Record<string, unknown>): string;
  list(ownerId: string, args: Record<string, unknown>): string;
  stop(ownerId: string, args: Record<string, unknown>): Promise<string>;
  /** Stop the workflows of a departing owner, by id, each with its steps, before the departure is recorded. */
  stopOwned(ids: readonly string[], reason: string): Promise<void>;
  /** Mark owners as departing, so no workflow starts for them until the release runs. */
  depart(ownerIds: readonly string[]): () => void;
}

/**
 * The departure of a child on another machine (issue #717), in the phases that
 * machine's daemon keeps apart. `check` runs its refusal and marks the owner
 * for a bound, and stops nothing, so a later local refusal leaves its workflows
 * running. `stop` runs once every local check that can refuse the stop has
 * passed, and it stops what it lists again. `release` clears the mark in the
 * same finally that releases this daemon's own.
 */
interface FarDeparture {
  refused?: string;
  stop(): Promise<OwnedWorkflow[]>;
  release(): Promise<void>;
}

/** The bound a far check's mark stands for: one relay read, and the window this stop may take after the answer. */
const FAR_HOLD_READ_MS = 15_000;

async function farDepartureCheck(ctx: ToolContext, child: ChildRecord, workflows: string | undefined): Promise<FarDeparture | undefined> {
  const host = hostOf(child);
  const departure = ctx.remote?.departure;
  if (host === LOCAL_HOST || !departure) return undefined;
  const ask = (phase: 'check' | 'stop' | 'release', holdMs?: number) => ({ parentId: ctx.parentId, childId: child.id, phase, ...(holdMs === undefined ? {} : { holdMs }), ...(workflows === undefined ? {} : { workflows }) });
  let checked: DepartureAnswer;
  try {
    checked = await departure(host, ask('check', farHoldMs(FAR_HOLD_READ_MS, STOP_RETIRE_WAIT_MS)));
  } catch (error) {
    if (error instanceof FarPredates) return undefined;
    throw new Error(`${child.name} runs on machine ${host}, which did not answer the check for the workflows it owns there (${(error as Error).message}), so agent_stop closed nothing. Try again once the link is back.`);
  }
  if ('refused' in checked) return { refused: checked.refused, stop: async () => [], release: async () => undefined };
  const call = async (phase: 'stop' | 'release'): Promise<DepartureAnswer> => {
    try {
      return await departure(host, ask(phase));
    } catch (error) {
      if (phase === 'release') throw error;
      throw new Error(`${child.name} runs on machine ${host}, which did not answer the stop (${(error as Error).message}), so agent_stop closed nothing. Try again once the link is back.`);
    }
  };
  return {
    async stop() {
      const answer = await call('stop');
      if ('refused' in answer) throw new Error(answer.refused);
      return answer.phase === 'stop' ? answer.stopped : [];
    },
    async release() {
      await call('release');
    },
  };
}

/** The three workflow tools, for the calling session as the owner. */
async function runWorkflowTool(ctx: ToolContext, name: string, args: Record<string, unknown>, caller: CallerIdentity): Promise<string> {
  const workflows = ctx.workflows;
  if (!workflows) throw new Error('This daemon runs no workflows. A daemon from this release does: `bellwether doctor` says which one this session reached.');
  if (name === WORKFLOW_START_TOOL) return workflows.start(ctx.parentId, caller, args);
  if (name === WORKFLOW_LIST_TOOL) return workflows.list(ctx.parentId, args);
  if (name !== WORKFLOW_STOP_TOOL) throw new UnknownTool(name);
  return workflows.stop(ctx.parentId, args);
}

function transcriptFromSession(parentId: string, child: ChildRecord): string | undefined {
  if (!child.session) return undefined;
  const found = locateTranscript(child.harness, child.session.value, child.cwd);
  if (!found.path) return undefined;
  updateChild(parentId, child.id, (entry) => {
    transcriptFound(entry, found);
  });
  return found.path;
}

/** Who a message comes from, as the child reads it: the sender's own name under its parent, or its session. */
function senderName(record: ParentRecord): string {
  const own = record.childId ? localParentOf(record.childId)?.child.name : undefined;
  if (own) return `your parent, ${own}`;
  const holder = holderOf(record);
  return holder.kind === 'session' ? `your parent, ${holder.harness} session ${holder.session}` : `your parent, the ${otherHolder(holder)}`;
}

/** Whether a name, id or pane given as agent is this child record. */
function namesChild(child: ChildRecord, given: string): boolean {
  return child.id === given || child.name === given || child.paneId === given || child.agentName === given;
}

/** The knowledge entry a read shows, or why this machine holds none. A read never creates an entry. */
function knowledgeLine(entry: KnowledgeEntry | undefined, missing?: string): string {
  if (missing) return `knowledge: ${missing}`;
  const description = entry?.description;
  if (!description) return 'knowledge: none written';
  return `knowledge: written by ${description.writtenBy === 'parent' ? 'its parent' : description.writtenBy === 'pushed' ? `a push from ${description.pushedBy ?? 'outside'}` : 'the agent itself'} at ${description.writtenAt}, four parts, ${description.text.length} characters`;
}

function depthLine(ceiling: number, depth: number, grants: ChildRecord['depthGrants']): string {
  const last = grants?.[grants.length - 1];
  return `depth: ceiling ${ceiling}, at depth ${depth}${last ? `, last raised by ${last.by} at ${last.at} (request ${last.requestId}): ${last.reason}` : ''}`;
}

function watchReadLine(child: ChildRecord): string {
  return `watch: ${watchLine(child)}${watchedClosely(child) ? '' : ', both at the default'}`;
}

/** What agent_patch with no field answers: the target's metadata, read without a write. */
function describeMetadata(target: { self: true; record: ParentRecord; own?: ChildRecord; caller: CallerIdentity } | { self: false; child: ChildRecord }): string {
  if (!target.self) {
    const { child } = target;
    const far = hostOf(child) !== LOCAL_HOST;
    const entry = !far && child.session?.value ? store().knowledge(knowledgeKey(child.kind, child.session.value)) : undefined;
    return [
      `${child.name} (child ${child.id}) has:`,
      depthLine(ceilingOf(child), child.depth, child.depthGrants),
      knowledgeLine(entry, far ? `kept on machine ${hostOf(child)}, whose daemon stores it` : child.session?.value ? undefined : 'none yet, because herdr has not reported its session'),
      watchReadLine(child),
    ].join('\n');
  }
  const { record, own, caller } = target;
  const card = own?.session?.value && hostOf(own) === LOCAL_HOST ? { kind: own.kind, session: own.session.value } : cardOfSession(record);
  return [
    `This session${own ? `, ${own.name} (child ${own.id}),` : ` (${record.id})`} has:`,
    depthLine(sessionCeiling(record, caller), record.depth, own?.depthGrants ?? record.depthGrants),
    knowledgeLine(store().knowledge(knowledgeKey(card.kind, card.session))),
    own ? `${watchReadLine(own)}, as your parent set them` : 'watch: no parent watches this session',
  ].join('\n');
}

/**
 * agent_patch: find the target, then the actor, check every field, and only
 * then apply them in the schema's order, depth, knowledge and watch. Each
 * field calls the action its old tool called, with the same rule check, so a
 * field writes only what that action already wrote.
 */
async function patchAgent(ctx: ToolContext, args: Record<string, unknown>, caller: CallerIdentity): Promise<string> {
  const patch: Patch = readPatch(args);
  const record = readParent(ctx.parentId);
  if (!record) throw new Error(`No Bellwether registry for ${ctx.parentId}, so there is no session to patch.`);
  // A target that gives the caller's own name, id or pane patches the caller itself.
  const own = childOfCaller(caller);
  // A freed session has no parent to grant it depth, so it raises its own ceiling (issue #796). Its peer book keeps the name and address it answers to.
  const freedBook = own ? undefined : freedSelf(record, caller);
  const self = patch.agent === undefined || (own !== undefined && namesChild(own.child, patch.agent)) || (freedBook !== undefined && (patch.agent === freedBook.name || patch.agent === freedBook.address));
  const freed = self ? freedBook : undefined;
  let child: ChildRecord | undefined;
  if (!self) {
    child = resolve(record, patch.agent as string);
    if (!child) {
      const freed = freedEntry(record, patch.agent as string);
      if (freed) throw new Error(freedNotice(freed));
      throw new Error(`No child of this session matches "${patch.agent}". Call agent_list to see them.`);
    }
  }

  // Every field is checked before any is written, and the refusals arrive together.
  const refusals: string[] = [];
  if (self) {
    if (patch.depth && !freed) refusals.push(heldDepthRefusal(own, ownedPeerBook(sessionAddresses(record, caller.childId, ctx.parentId))?.book));
    if (patch.depth && freed && patch.depth.levels < 1) refusals.push(FREED_DEPTH_ZERO_REFUSAL);
    if (patch.watch !== undefined) refusals.push(SELF_WATCH_REFUSAL);
  } else if (child) {
    if (patch.depth) {
      const refused = depthRefusal(child, patch.depth.levels);
      if (refused) refusals.push(refused);
    }
    if (patch.knowledge !== undefined && hostOf(child) !== LOCAL_HOST) refusals.push(farKnowledgeRefusal(child.name, hostOf(child)));
    if (patch.watch !== undefined) {
      try {
        requireAuthority(child, 'watch');
      } catch (error) {
        refusals.push((error as Error).message);
      }
    }
  }
  if (patch.knowledge) {
    const findings = checkKnowledgeShape(patch.knowledge);
    if (findings.length) refusals.push(`Field knowledge: refused. ${new KnowledgeRefused(findings).message} Nothing changed.`);
  }
  if (patch.watch) {
    try {
      checkWatch(patch.watch as Record<string, unknown>);
    } catch (error) {
      refusals.push((error as Error).message);
    }
  }
  if (refusals.length) throw new Error(refusals.join('\n'));

  if (!patch.depth && patch.knowledge === undefined && patch.watch === undefined) {
    return describeMetadata(self ? { self: true, record, ...(own ? { own: own.child } : {}), caller } : { self: false, child: child as ChildRecord });
  }

  const label = self ? (own ? own.child.name : (freed?.name ?? 'This session')) : (child as ChildRecord).name;
  const outcomes: string[] = [];
  const lines: string[] = [];
  const step = async (field: string, act: () => Promise<{ outcome: string; text: string }>): Promise<void> => {
    try {
      const done = await act();
      outcomes.push(done.outcome);
      lines.push(done.text);
    } catch (error) {
      // A patch cannot write two fields in one transaction, so a later failure says what already took effect.
      const took = outcomes.length ? ` ${outcomes.join(', ')} took effect before it.` : ' Nothing changed.';
      throw new Error(`${label}: field ${field} failed: ${(error as Error).message}${took}`);
    }
  };
  if (patch.depth && child) {
    const depth = patch.depth;
    const target = child;
    await step('depth', async () => {
      const before = ceilingOf(target);
      const text = await grantDepth(ctx.parentId, caller, { child: target, levels: depth.levels, requestId: depth.request, reason: depth.reason }, depthIO(ctx));
      const after = readParent(ctx.parentId)?.children.find((entry) => entry.id === target.id);
      const ceiling = after ? ceilingOf(after) : before;
      const waiting = after?.depthFarGrants?.[after.depthFarGrants.length - 1];
      if (waiting && ceiling <= before) return { outcome: `depth ${waiting.ceiling} pending on machine ${waiting.host}`, text };
      return { outcome: ceiling > before ? `depth ceiling raised to ${ceiling}` : `depth answered, ceiling still ${ceiling}`, text };
    });
  }
  if (patch.depth && freed) {
    const depth = patch.depth;
    await step('depth', async () => {
      const raised = raiseOwnDepth(ctx.parentId, label, depth.levels, depth.reason);
      return { outcome: raised.after > raised.before ? `depth ceiling raised to ${raised.after}` : `depth ceiling still ${raised.after}`, text: raised.text };
    });
  }
  if (patch.knowledge !== undefined) {
    const knowledge = patch.knowledge;
    await step('knowledge', async () => ({
      outcome: knowledge === null ? 'knowledge cleared' : 'knowledge written',
      text: self ? writeOwnKnowledge(caller, ctx.parentId, knowledge) : writeChildKnowledge(record, child as ChildRecord, knowledge),
    }));
  }
  if (patch.watch !== undefined && child) {
    const watch = patch.watch === null ? { stuck_minutes: null, inactive_minutes: null } : patch.watch;
    const id = child.id;
    await step('watch', async () => {
      // Read again, so a depth grant written a moment ago is not written back over.
      const current = readParent(ctx.parentId)?.children.find((entry) => entry.id === id) ?? (child as ChildRecord);
      const text = changeWatch(ctx.parentId, current, watch as Record<string, unknown>);
      return { outcome: patch.watch === null ? 'watch restored to the defaults' : 'watch patched', text: await handFarThresholds(ctx, current, text) };
    });
  }
  return [`${label}: ${outcomes.join(', ')}.`, ...lines].join('\n');
}

/**
 * A child on another machine is judged there (issue #693), so the thresholds
 * a patch changed go to the relay record on that machine too. The reply says
 * whether that machine took them, and which thresholds it judges by if not.
 */
async function handFarThresholds(ctx: ToolContext, before: ChildRecord, said: string): Promise<string> {
  const host = hostOf(before);
  const now = readParent(ctx.parentId)?.children.find((entry) => entry.id === before.id);
  if (host === LOCAL_HOST || !now || (now.stuckMs === before.stuckMs && now.inactiveMs === before.inactiveMs)) return said;
  if (!ctx.remote?.thresholds) return `${said}\nThis session holds no connection to machine ${host}, so the daemon there judges ${before.name} by the thresholds it had until a restart or resume registers it again.`;
  try {
    await ctx.remote.thresholds(host, { parentId: ctx.parentId, childId: before.id, ...(now.stuckMs === undefined ? {} : { stuckMs: now.stuckMs }), ...(now.inactiveMs === undefined ? {} : { inactiveMs: now.inactiveMs }) });
    return `${said}\nMachine ${host}, which judges ${before.name}, keeps them too.`;
  } catch (error) {
    return `${said}\nMachine ${host} did not take them: ${(error as Error).message}. Its daemon judges ${before.name} by the thresholds it had until a restart or resume registers it again.`;
  }
}

/**
 * Give a child the answer to its depth request the way agent_send gives a
 * message: into its session where it can, typed into its pane otherwise. The
 * grant itself is already on the record before the child is told, so the
 * path changes only how the child hears of it, not what it means. The answer
 * comes from the chain above it, which its own parent started. A child that
 * has gone keeps the answer on its record.
 */
/** What a depth grant needs from this session's context: the way to tell a child, and the relay to a far child's machine (issue #610). */
function depthIO(ctx: ToolContext): DepthIO {
  const remote = ctx.remote;
  return { tell: (child, text) => tellChild(ctx, child, text), ...(remote?.depth ? { far: (host, ask) => (remote.depth as NonNullable<typeof remote.depth>)(host, ask) } : {}), ...(ctx.depthUpstream ? { upstream: ctx.depthUpstream } : {}) };
}

/** Settle each depth request this session forwarded to its parent on another machine, once that machine's answer is here (issue #843). */
export function settleForwardedDepth(ctx: ToolContext, options: { resend?: boolean } = {}): Promise<void> {
  return settleFarForwards(ctx.parentId, depthIO(ctx), options);
}

/** Send again each depth grant this session saved for a child on a machine whose relay link just came up (issue #610). */
export function resendDepthGrants(ctx: ToolContext, isHost: (host: string) => boolean): Promise<void> {
  return resendFarDepth(ctx.parentId, isHost, depthIO(ctx), ctx.log);
}

async function tellChild(ctx: ToolContext, child: ChildRecord, text: string): Promise<void> {
  if (child.exitedAt || !child.paneId) return;
  const parentId = localParentOf(child.id)?.parent.id ?? ctx.parentId;
  try {
    const outcome = await messageChild({ herdr: await clientFor(ctx, hostOf(child), child.paneHerdr), parentId, from: 'Bellwether depth grant', child, text, inbox: ctx.inbox });
    ctx.log?.(`depth: told ${child.name} by ${outcome.message.path === 'session' ? `its session (${outcome.message.via})` : `keystrokes in pane ${child.paneId} (${outcome.message.reason})`}, as message ${outcome.message.id}`);
  } catch (error) {
    ctx.log?.(`depth: could not tell ${child.name} in pane ${child.paneId}: ${(error as Error).message}`);
  }
}

/**
 * The sentence a spawn's reply gives when its child did not open in the herdr
 * a reader expects: beside live children in another session than the caller's
 * own pane, beside a far machine's live children rather than what its file now
 * records, or where a far file overruled a session the saved profile named.
 */
export function placementNote(host: string, local: ReturnType<typeof localChildrenHerdr> | undefined, hello: string | undefined, pinned: string | undefined, far: FarSession | undefined): string | undefined {
  if (host === LOCAL_HOST) {
    if (!local || !('socket' in local) || local.from !== 'children' || !hello || local.socket === hello) return undefined;
    return `It opened in herdr session ${sessionOf(local.socket)} (${local.socket}), where this session's other children here live, not in ${sessionOf(hello)}, where this session's own pane is: one session's children on one machine share one herdr session, so a new spawn joins them until they have all ended.`;
  }
  if (pinned) return `It opened in herdr session ${pinned} on machine ${host}, where this session's other children there live. A new spawn there joins them until they have all ended, and then takes the session that machine's file records.`;
  return far ? overruledLine(host, far) : undefined;
}

/**
 * What a give needs of the daemon: the path a message takes to the child's
 * session, the watcher of the registry it leaves and the one it joins, and the
 * relay link to the machine that routes the child's reports.
 */
function giveHooks(ctx: ToolContext): GiveHooks {
  return {
    client: ctx.client,
    ...(ctx.clientFor ? { clientFor: (host: string) => clientFor(ctx, host) } : {}),
    ...(ctx.inbox ? { inbox: ctx.inbox } : {}),
    forget: (parentId, childId) => (ctx.freed ? ctx.freed(parentId, childId) : ctx.watcher.forget(childId)),
    ...(ctx.adopted ? { adopted: (parentId, childId) => ctx.adopted?.(parentId, childId) } : {}),
    ...(ctx.relayGive ? { relayGive: (host, ask) => (ctx.relayGive as NonNullable<ToolContext['relayGive']>)(host, ask) } : {}),
    relayLost: (error) => relayGone(error),
    ...(ctx.syncLinks ? { syncLinks: () => ctx.syncLinks?.() } : {}),
    ...(ctx.log ? { log: ctx.log } : {}),
  };
}

/** What a freeing and a peer message need from the daemon: the inbox, the relay link and the watcher. */
/**
 * The cards a session still waits on, asked before a call ends it: the
 * refusal that names them, or the note the reply carries when the caller said
 * to orphan them. A record with no harness session names no
 * agent, so no card can be its own.
 */
async function cardAsk(ctx: ToolContext, agent: string | undefined, orphan: boolean, actor: string): Promise<CardGate> {
  if (!agent) return {};
  const answer = ctx.openCards ? await ctx.openCards(agent) : await openCardsOf(agent);
  return cardGate(actor, agent, answer, orphan);
}

function freeHooks(ctx: ToolContext): FreeHooks {
  const remote = ctx.remote;
  return {
    ...(ctx.inbox ? { inbox: ctx.inbox } : {}),
    ...(remote?.free ? { relayFree: (host: string, ask: Parameters<NonNullable<typeof remote.free>>[1]) => (remote.free as NonNullable<typeof remote.free>)(host, ask) } : {}),
    ...(remote?.peerMessage ? { relayPeer: (...given: Parameters<NonNullable<typeof remote.peerMessage>>) => (remote.peerMessage as NonNullable<typeof remote.peerMessage>)(...given) } : {}),
    ...(remote?.peerHosts ? { relayHosts: () => (remote.peerHosts as NonNullable<typeof remote.peerHosts>)() } : {}),
    forget: (parentId, childId) => (ctx.freed ? ctx.freed(parentId, childId) : ctx.watcher.forget(childId)),
    ...(ctx.ownRecords ? { ownRecords: (child: ChildRecord) => ctx.ownRecords?.(child) ?? [] } : {}),
    ...(ctx.log ? { log: ctx.log } : {}),
  };
}

/**
 * Resume a knowledge entry as a consulting child of this session (issue #501).
 * The entry's card says which machine ran the session, so the work happens
 * there: here when the card names this machine, and otherwise over the relay,
 * as one request that machine answers with a pane. The entry's paragraph and
 * last working turn stay as they were, and the reply says which of them the
 * consultation kept.
 */
async function resumeKnowledge(ctx: ToolContext, record: ParentRecord, caller: CallerIdentity, target: string, args: Record<string, unknown>): Promise<string> {
  const parsed = knowledgeTarget(target);
  if (!parsed) throw new Error(`"${target}" is not a knowledge entry key. A search prints one as \`kind:session\`.`);
  const entry = findKnowledge(store().knowledgeEntries(), target);
  const here = hostName();
  const asked = optionalString(args['machine']);
  const onThisMachine = entry ? sameMachine({ host: entry.card.host, ...(entry.card.machineId ? { machineId: entry.card.machineId } : {}) }, here) : asked === undefined || asked === LOCAL_HOST;
  const host = onThisMachine ? LOCAL_HOST : (entry?.card.host ?? asked);
  if (!host) throw new Error(`no knowledge entry on this machine answers to "${target}", and no machine was named: pass machine, or run \`bellwether knowledge search\` on the machine that holds it.`);
  if (asked !== undefined && asked !== LOCAL_HOST && entry && entry.card.host !== asked && !onThisMachine) {
    throw new Error(`${target} ran on machine ${entry.card.host}, not ${asked}: a consultation starts where the session ran, so nothing was started.`);
  }
  const kind = entry?.card.kind ?? parsed.kind;
  const harness = harnessNamed(kind);
  if (!harness) throw new Error(`Bellwether does not know the harness ${kind} that ${target} names, so nothing was started.`);
  const childId = newChildId();
  const label = optionalString(args['name']) ?? (entry ? knowledgeName(entry) : `${parsed.kind}-${parsed.session.slice(-6)}`);
  const request: KnowledgeResumeRequest = {
    key: target,
    childId,
    name: label,
    caller: parentRelater(record),
    ...(optionalString(args['cwd']) ? { cwd: optionalString(args['cwd']) } : {}),
    ...(args['accept_undescribed'] === true ? { acceptUndescribed: true } : {}),
    ...(optionalString(args['prompt']) ? { prompt: optionalString(args['prompt']) } : {}),
    ...(optionalString(args['via']) ? { via: optionalString(args['via']) } : {}),
    ...(optionalString(args['model']) ? { model: optionalString(args['model']) } : {}),
    ...(optionalString(args['provider']) ? { provider: optionalString(args['provider']) } : {}),
  };
  const lines: string[] = [];
  if (onThisMachine) {
    if (!entry) throw new Error(`no knowledge entry on this machine answers to "${target}". Run \`bellwether knowledge search <term>\` to find one, or pass machine to ask the machine that holds it.`);
    const answer = await resumeKnowledgeHere({ client: ctx.client, ...(ctx.inbox ? { inbox: ctx.inbox } : {}), ...(ctx.log ? { log: ctx.log } : {}) }, record, entry, request, { ...(ctx.restart ?? {}) });
    ctx.watcher.reset(answer.child.id);
    lines.push(`Resumed ${knowledgeName(entry)} (${entry.key}) as a consultation in pane ${answer.child.paneId}, as child ${answer.child.id}, on route ${routeLabel(answer.child.route)}.`);
    lines.push(`The entry keeps its paragraph${entry.knownAsOf ? ` and its last working turn at ${entry.knownAsOf}` : ''}, and records a consulted stage for ${request.caller.name} (${request.caller.address}) at ${new Date().toISOString()}. Its turns leave the last working turn alone.`);
    if (answer.movedFrom) lines.push(`Its folder ${answer.movedFrom} had gone, so Bellwether copied its session to ${answer.cwd} and read every file back before starting it.`);
    if (answer.undescribed) lines.push('The entry holds no paragraph, which accept_undescribed accepted: ask it to write one before it reports.');
    if (answer.undelivered) lines.push(`The notice that says this is a consultation did not reach its model: ${answer.undelivered}`);
    lines.push(`herdr link: ${herdrLink('pane', answer.child.paneId)}`);
    return lines.join('\n');
  }
  // A route change is decided by the daemon on the machine that runs the child,
  // and the consult request carries none: the refusal names the calls that
  // change a launch there (issue #799).
  if (request.via !== undefined || request.model !== undefined || request.provider !== undefined) {
    throw new Error(`${target} ran on machine ${host}, and a route change needs a restart there: nothing was started. The session there runs agent_restart with via none to leave its route, or via a route to take one, and its parent or a peer asks it to.`);
  }
  if (!ctx.remote?.knowledgeResume) throw new Error(`${target} ran on machine ${host}, and this session holds no relay connection to it, so nothing was started.`);
  const answer = await resumeKnowledgeThere({ ask: (machine, ask) => (ctx.remote as NonNullable<ToolContext['remote']>).knowledgeResume!(machine, ask) }, record, request, host as string, { kind, harness: harness.harness });
  ctx.watcher.reset(answer.child.id);
  lines.push(`Resumed ${entry ? knowledgeName(entry) : target} (${target}) as a consultation on machine ${host} in pane ${answer.paneId}, as child ${answer.child.id}.`);
  lines.push('That machine read its own entry, set the consulting marker and started the session there. The entry keeps its paragraph and its last working turn, and its turns leave the last working turn alone.');
  if (answer.movedFrom) lines.push(`Its folder ${answer.movedFrom} had gone, so Bellwether copied its session to ${answer.cwd} and read every file back before starting it.`);
  if (answer.undescribed) lines.push('The entry holds no paragraph, which accept_undescribed accepted: ask it to write one before it reports.');
  if (answer.undelivered) lines.push(`The notice that says this is a consultation did not reach its model there: ${answer.undelivered}`);
  lines.push(`herdr link: ${herdrLink('pane', answer.paneId)}`);
  return lines.join('\n');
}

function registrar(ctx: ToolContext, record: { id: string }): RegisterRemote | undefined {
  const remote = ctx.remote;
  return remote ? (child, brief, settings, channels) => remote.register(record, child, brief, settings, channels) : undefined;
}

function remoteCleanup(ctx: ToolContext): ((child: ChildRecord) => Promise<void>) | undefined {
  const remote = ctx.remote;
  return remote ? (child) => remote.cleanup(child) : undefined;
}

/** Ask the machine a child will run on what its routes file says, so the route resolves there and not here. */
function routeThere(ctx: ToolContext): FarRoute | undefined {
  const remote = ctx.remote;
  return remote ? (host, request) => remote.route(host, request) : undefined;
}

/**
 * Read a child on another machine. Its transcript sits on that machine's disk,
 * so the read goes over the connection the daemon holds to that machine for
 * its reports, and works after the child exits, while the transcript is still
 * there. When the hop fails, the
 * last report the child sent is what this machine holds, and then the screen,
 * which only a live child has.
 */
async function readRemoteChild(ctx: ToolContext, child: ChildRecord, herdr: HerdrClient): Promise<string> {
  let hopError: string | undefined;
  try {
    const message = await ctx.remote?.lastMessage(child);
    if (message?.trim()) return message;
  } catch (error) {
    hopError = (error as Error).message;
  }
  const why = hopError ? `Its transcript on machine ${child.host} could not be read (${hopError}).` : `Machine ${child.host} has no transcript message for it.`;
  if (child.lastReport) return `${why} Its last report, ${child.lastReport.status} at ${child.lastReport.at}:\n${child.lastReport.text}`;
  if (!child.exitedAt) {
    // Pane feature: agent_read on a remote child with no transcript and no report.
    const screen = shownScreen(await herdr.paneRead({ paneId: child.paneId, source: 'recent_unwrapped', lines: 40 }).catch(() => BLANK_SCREEN));
    if (screen) return screen;
  }
  return `${why} It never reported${child.exitedAt ? ', and it has exited, so there is no screen to read' : ''}.`;
}

export function hostEnv(): Record<string, string> {
  return { host: os.hostname() };
}

/**
 * What the reply says when a resume handed over a brief the child had not
 * read: why, and the file that still holds the first one (issue #132).
 */
function repeatedBriefNote(child: ChildRecord, brief: NextBrief | undefined): string | undefined {
  if (!brief?.repeats) return undefined;
  const first = Math.min(...(brief.brief.carries ?? [brief.repeats.n]));
  const original = child.briefs?.find((entry) => entry.n === first)?.file ?? brief.repeats.file;
  const how = brief.reused ? `Bellwether handed that brief over again, from ${brief.brief.file}` : `Bellwether put that brief ahead of your prompt in ${brief.brief.file}`;
  return `${child.name} had not read the brief it started on: its record shows no report and no finished turn since. ${how}. Its first brief stays at ${original}.`;
}

/**
 * Why the daemon on another machine cannot put a teleport's notice into the
 * child's session there, as the relay connection to it last reported: a
 * Bellwether that predates relay-message. A machine with no connection yet
 * says nothing here, and its answer to the notice itself decides.
 */
export function farInboundGap(host: string, state: RelayHostState | undefined): string | undefined {
  if (host === LOCAL_HOST || !state?.farVersion) return undefined;
  const since = featureNamed('relay-message')?.version;
  if (since && (compareVersions(state.farVersion, since) ?? 0) < 0) return predates(state, 'relay-message');
  return undefined;
}

/**
 * Whether herdr answered that the tab or pane a call asked to close is not
 * there any more, which is what a pane herdr dropped with no event reaching
 * the watcher leaves behind. The close already happened, so the caller
 * finishes its record rather than failing on it.
 */
function closedAlready(error: unknown): boolean {
  return error instanceof HerdrApiError && (error.code === 'tab_not_found' || error.code === 'pane_not_found' || error.code === 'agent_not_found');
}
