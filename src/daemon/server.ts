// The daemon: one local socket that owns a herdr subscription, a registry and
// an outbox for every parent session on the machine. A client says hello, gets
// the events it missed, runs the Bellwether tools through the daemon, and marks
// receipts read. The daemon starts on demand, drains for an upgrade, and exits
// when no session needs it.
import { processParents as readProcessParents, processStartTime } from '../core/process-start.ts';
import type { SessionConnections } from '../core/running-session.ts';
import { execFileSync } from 'node:child_process';
import { handlesHere } from '../core/session-handles.ts';
import type { GatewayReport } from '../core/gateway.ts';
import { localChildrenHerdr, ownPaneFields, ownPaneHerdr, splitNotice, workflowHolderPane } from '../core/herdr-link.ts';
import { requireSession, sessionIfWhole, sessionOf } from '../core/holder.ts';
import { translateCall } from '../core/agent-patch.ts';
import { ActivityBook } from '../core/turn-clock.ts';
import { MemoryWatch } from './process-keeper.ts';
import { tightenHome } from '../core/private-modes.ts';
import { joinDuplicates } from '../core/duplicates.ts';
import { inRelayDoubt, messagePushed, messageRead as recordRead, messageRefused, relayAnswered } from '../core/delivery.ts';
import { heldByAdoption } from '../core/authority.ts';
import { locateHerdr } from '../core/herdr-bin.ts';
import { migrateLegacyChannels } from '../core/channel-config.ts';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DAEMON_PROTOCOL, MAX_DAEMON_FRAME_BYTES, MIN_CLIENT_PROTOCOL, ProtocolError, acceptsClientProtocol, formatReply, namedRequestId, parseRequest, type DaemonReply, type DaemonRequest, type ParentHello, type SessionInfo } from './protocol.ts';
import { ActCount, REQUEST_DUTY } from './acts.ts';
import { DRAIN_GRACE_MS, drainDecision } from './handover.ts';
import { BELLWETHER_BUILD_ID, BELLWETHER_VERSION } from '../core/version.ts';
import { listParents, mutateParent, readParent } from '../core/registry.ts';
import { restartConnected } from '../core/requests.ts';
import { onStoreChanged, onParentReleased } from '../core/store/listeners.ts';
import { store } from '../core/store/index.ts';
import { verifyObserver, type ObserverConnection } from '../core/observers.ts';
import { inScope, topologyDelta, topologyOf, type Topology, type TopologyInput } from '../core/topology.ts';
import { HerdrApiError, HerdrClient, machineHerdrClient, openHerdrConnections, parsePane, resolveSocketPath, useMachineHerdr, type HerdrPane } from '../core/herdr-client.ts';
import { machineHerdrResolver, startMachineHerdr } from '../core/machine-config.ts';
import { resumeSession } from '../core/session-resume.ts';
import { ancestry } from '../core/ancestry.ts';
import { PRUNE_DELAY_MS, PRUNE_EVERY_MS, pruneState } from '../core/hygiene.ts';
import { defaultServiceFactory, parentIdOf, type ParentService, type ServiceFactory } from './service.ts';
import { reconcileQuietParents } from '../core/quiet-parent.ts';
import { followParentPane, helloKeepsFollowed } from '../core/parent-pane.ts';
import { pruneRelayRecords } from '../core/relay-prune.ts';
import { acquire, isAlive, readLock, recordLockBinaries, recordLockHerdr, release, type DaemonStarter } from './lock.ts';
import { forgetMachineBinaries, machineToolPath, resolveMachineBinaries } from '../core/machine-binaries.ts';
import { useMachineTools } from '../core/tool-path.ts';
import { DaemonRunning } from './already-running.ts';
import { RelayJudge } from './relay-judge.ts';
import { RELAY_DEPTH_FORWARD, RELAY_VERDICT, RELAY_VERDICT_ENDS } from '../core/tool-names.ts';
import { watchStartup } from '../core/startup-dialogs.ts';
import { RelayOutbox, forwardWaiting, type RelaySubscriber } from './relay.ts';
import { RelayAnswerLost } from '../core/relay-answer.ts';
import { checkNudge, restartNamed, RESTART_TOOL, RestartRefused, acceptRestartFromAfar, learnRelayRestart, restartAgainForRelay, restartForRelay, restartNoticeFor, restartNoticeTold, settleRestartDoubt, type RelayRestartAnswer, type SelfRestartAsk } from '../core/restart.ts';
import { typedMessage } from '../core/message-text.ts';
import { acceptCompactFromAfar, checkCompactNudge, checkInstructions, compactForRelay, requireTypedFits, COMPACT_TOOL, type CompactAck, type CompactDoor, type RelayCompactAnswer } from '../core/compact.ts';
import type { SelfCompactAsk } from './protocol.ts';
import { COMPACT_ACT_BOUND_MS } from '../core/requests.ts';
import { checkChannelChange } from '../core/channels.ts';
import { checkArgChange } from '../core/launch-args.ts';
import { RelayLinks, relayInbox } from './relay-links.ts';
import { remoteOps } from '../core/remote.ts';
import { departuresOf } from '../core/departures.ts';
import { LOCAL_HOST, hostOf, knownHosts, machineClients, machineNames } from '../core/machine.ts';
import { moveEndpoints } from '../core/move-endpoint.ts';
import { ParentMovedAway, acceptLocalReport, isReportStatus, localParentOf, routeReport, type ReportInput, type ReportRoute } from '../core/report.ts';
import { listRelayRecords, readRelayParentList, readRelayRecord, removeRelayParentList, saveRelayParentList, updateRelayRecord } from '../core/relay-records.ts';
import { childLeft, childSaidHello, claimPane, registryHolderOf, startedHold } from '../core/pane-claims.ts';
import { holderLife, releaseToFarAdopter, type HolderCheck } from '../core/dead-holder.ts';
import { adoptedInboxGap, adoptedParentOf, resumedChildFor, type SessionReach } from '../core/adopted-session.ts';
import { displacedBy, judgeClaim, mismatchNote, namesChildFile, nearestHarnessAncestor, reclaimStranded, recordOfChild, refusalNotice, sameHarnessSession, type Claimant, type ClaimVerdict, type HarnessAncestor } from '../core/child-identity.ts';
import { nextStart } from '../core/next-start.ts';
import { clearDrain, readDrain, writeDrain } from '../core/daemon-record.ts';
import { lastAssistantMessage } from '../core/transcript.ts';
import { mcpConfigPath } from '../core/paths.ts';
import { processInfoOf } from '../core/start-check.ts';
import { harnessFor, harnesses, harnessNamed, resolveTranscript } from '../core/harnesses/index.ts';
import type { CallerIdentity, ChildRecord, DialogDecision, OutboxEntry, ParentRecord } from '../core/types.ts';
import { TeleportRefusedError, acceptTeleportFromAfar } from '../core/teleport.ts';
import { crossingFar } from '../core/parent-crossing-far.ts';
import { serveTreeOp } from '../core/child-tree.ts';
import { takeParentCross, writeCrossList } from '../core/parent-crossing.ts';
import { RETIRE_TOOL, RetireRefused, learnRelayRetire, realRetireOps, requestRetirementFromAfar, retireForRelay, retirementPending, sameWorktree, type RelayRetireAnswer, type RetireOps } from '../core/retire.ts';
import { disposeNow, type DispositionAsk } from '../core/disposition.ts';
import type { RosterChild } from '../core/roster.ts';
import type { InboxMessage, MessageAckRequest, RelayForwardAnswer, RelayFreeAnswer, RelayHostState, RelayMessageAnswer, RelayMessageRequest, RelayReport, ServedTool } from './protocol.ts';
import { BRIEF_SESSION_WAIT_MS, BRIEF_TURN_WAIT_MS, unreadSessionMessages, type Inbox, type InboxAnswer } from '../core/send.ts';
import { paneGate, paneRefusalText } from '../core/pane-gate.ts';
import { updateChild } from '../core/registry.ts';
import { MUTE_GRACE_MS, judgedForMute, muteText, refusedHelloRemedy } from '../core/mute.ts';
import { muteEnded, muteFound } from '../core/incarnation.ts';
import { writeKnowledgeByChildId } from '../core/knowledge-write.ts';
import { applyKnowledgePut, parseKnowledgePut } from '../core/knowledge-put.ts';
import { adoptFromShell } from '../core/adopt-shell.ts';
import { consultKnowledge } from '../core/knowledge-consult.ts';
import { backfillKnowledgeHandles, endStaleConsultations } from '../core/knowledge-lineage.ts';
import { knowledgeResumeForRelay } from '../core/knowledge-resume.ts';
import { learnFreed } from '../core/knowledge-lineage.ts';
import { localMachineId } from '../core/machine-identity.ts';
import { repairToolFiles } from '../core/tool-files.ts';
import { UnknownTool, servedTools, type ToolScope } from '../integrations/tools.ts';
import { cronForOperator } from '../integrations/cron-tools.ts';
import { endOwnedJobs, settleEnd } from '../core/schedule-end.ts';
import { pruneEndedJobs } from '../core/schedules.ts';
import { respawnLine } from '../core/schedule-leave.ts';
import { FEATURES } from './features.ts';
import crypto from 'node:crypto';
import { acceptPeerLink, checkFarAnswer, deliverLinked } from '../core/peer-link.ts';
import { addPeer, findPeer, peerBookHolding, forgetFormerParent, freedBookOfSession, freedOf, ownedPeerBook, readPeerBook, sessionAddress, sessionAddresses, tokensMatch, verifyPeer } from '../core/peers.ts';
import { acceptRelayGive } from '../core/give.ts';
import { failureSettles } from '../core/failed-start.ts';
import { freeNow } from '../core/free.ts';
import { FREE_TOOL, FreeRefused, PEER_SEND_TOOL, childNamedLive, dropMirrors, freeSelfFromParent, freeingRefusal, ownRecordsOf, peerNotChild, restorePeerAddress, type FreeHooks, type FreeingParty } from '../core/free.ts';
import { spoolHasReceipt, writeReport } from '../core/report.ts';
import { REQUEST_DEPTH_TOOL, acceptDepthRequestFromAfar, acceptFarDepth, farDepthAsked, farDepthRequest, refuseForwardHere } from '../core/depth.ts';
import { SECRET_DROPPED_NOTICE, SECRET_REQUEST_TOOL, SECRET_TAKEN_NOTICE, acceptSecretRequestFromAfar, endHeldByEarlierInstance, grantsToReplay, learnSecretTaken, refusalsToReplay } from '../core/secret-actions.ts';
import { SECRET_TTL_MAX, SECRET_TTL_MIN, confirmRevoke, findRequest, grantUntil, liveGrant, markDelivered, nameRefusal, newSecretRequestId, purposeRefusal, refusalHanded, requestRevoke, secretLedger, sweepSecrets, ttlRefusal, type SecretDelivery, type SecretTransport } from '../core/secrets.ts';
import { checkPublicKey, keyId } from '../core/sealed.ts';
import { DAEMON_OWNER, pruneWatches } from '../core/watches.ts';
import type { WatchEvent } from '../core/watch-types.ts';
import { store as homeStore } from '../core/store/index.ts';
import { ScheduleClock } from './schedule-clock.ts';
import { scheduleDeps } from './schedule-act.ts';
import { WorkflowSupervisor } from './workflow-supervisor.ts';
import { WorkflowEngine } from './workflow-engine.ts';
import { workflowHost } from './workflow-host.ts';
import { WorkflowTools } from './workflow-tools.ts';
import { answerDeparture } from './relay-departure.ts';
import { repoBaseAt } from '../core/repo-base.ts';
import { ownerIdsOfSession, runningWorkflowsOfSession, stoppedLine, workflowDepartureRefusal } from '../core/workflow-departure.ts';
import { runJobTick, type TickDeps } from '../core/schedule-tick.ts';
import { archivedRecord } from '../core/exited.ts';
import { WatchSupervisor } from './watch-supervisor.ts';
import { WatchService, machinesWithChildren, ownedBy, type OwnerConnection } from './watch-service.ts';
import { PluginBus, type PluginConnection, type SessionKey } from './plugin-bus.ts';
import { attachedNamespaces, grantPlugin, removePlugin as removePluginGrant } from '../core/plugins.ts';
import { pluginToolName } from '../core/plugin-tools.ts';
import { ResumeService, type Requester, type ResumeAnswer } from './resume-service.ts';
import { readPresets } from '../core/watch-plugins.ts';
import { visibleTo } from '../core/plugins.ts';
import { cleanupRelayChild, registerRelayChild } from '../core/relay-register.ts';

/**
 * The roster for entries about to reach a parent, when one is due. Only an
 * unread entry is an alert, so a push that only settles entries asks for none
 * and spends nothing. A test's fake service may keep no roster.
 */
function rosterFor(service: ParentService, entries: OutboxEntry[]): { roster?: RosterChild[] } {
  const alerts = entries.filter((entry) => !entry.read);
  if (!alerts.length) return {};
  const roster = service.roster?.(alerts.map((entry) => entry.childId));
  return roster ? { roster } : {};
}

/** What this daemon serves, by name, sent in its hello so a client and doctor need not infer it. */
const SERVED = FEATURES.map((feature) => feature.name);

export type { ParentService, ServiceFactory } from './service.ts';

export interface DaemonOptions {
  socketPath: string;
  /** The home whose lock and registry the daemon uses. */
  home?: string;
  /** Exit after this long with no client and no call. Default 5 min. */
  idleMs?: number;
  /** How often the idle clock is checked. Default 30 s. */
  idleCheckMs?: number;
  factory?: ServiceFactory;
  log?: (message: string) => void;
  now?: () => number;
  pid?: number;
  /** The reports children on this machine made for parents on other machines, which those parents' daemons collect. */
  relayOutbox?: RelayOutbox;
  /** The connections this daemon holds to the machines its parents' children run on. Tests pass one with a fake ssh. */
  links?: RelayLinks;
  /** The entry point this daemon process runs, which the lock records. The process entry passes its own file, and `bellwether daemon` its install's. */
  entry?: string;
  /** Whether `bellwether daemon` runs this daemon in the foreground, which the lock records. */
  foreground?: boolean;
  /** The process that started this daemon, which the lock records so doctor can name the session behind it (issue #131). */
  starter?: DaemonStarter;
  /**
   * Resolve this machine's herdr session once the lock is taken, seeding the
   * machine file when it names none, and send every herdr read of this process
   * that names no socket there (issue #504). The two entries that run a real
   * daemon set it, and a test's in-process daemon does not.
   */
  machineHerdr?: boolean;
  /** The watch supervisor, which a test builds with its own plugin directories and waits. Default: one over this home's plugins. */
  watchSupervisor?: (onEvent: (event: WatchEvent) => void) => WatchSupervisor;
  /** How long the daemon waits, after it starts or a child's connection is refused or closes, before it calls a live child mute (issue #552). Default 60 s. */
  muteGraceMs?: number;
  /** How long a drain waits for calls in flight before it closes anyway. Default 60 s. */
  drainGraceMs?: number;
  /** How often the idle tick prunes the state no live session needs, after the first prune. Default an hour; false never prunes. */
  pruneEveryMs?: number | false;
  /** How long after start the first prune waits, so the sessions of a hand-over reconnect first. Default 1 min. */
  pruneDelayMs?: number;
  /** How long a child's session has to take a parent's message before it is typed instead. Default 5 s. */
  messageAckMs?: number;
  /** How long a revocation waits for the child's adapter to confirm the delete. Default 5 s. */
  dropWaitMs?: number;
  /** How long a start's brief waits for the child's session to connect before it is typed instead. Default 30 s. */
  sessionWaitMs?: number;
  /** How long a start's brief waits for the child's model after its adapter received it, before it goes once more. Default 20 s. */
  briefTurnWaitMs?: number;
  /** The end of that wait, held by a test that fires it by hand. Default a timer. */
  briefDeadline?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** What retirement asks of git, gh and the process table, for a request that crosses from another machine. Tests pass a fake git. */
  retireOps?: RetireOps;
  /** The tools a session gets, by its hello. Default the feature table's tools for its identity; a test passes a newer table. */
  tools?: (parent: ParentHello) => ServedTool[];
  /**
   * This machine's herdr, as the quiet pass reads it (issue #428). A test
   * points it at its fake socket. Default: the herdr of this machine.
   */
  herdr?: () => HerdrClient;
  /**
   * The daemon protocol this daemon claims and serves, instead of this install's own. A drill runs one
   * daemon a protocol behind another to check that a mixed fleet still speaks (issue #414); production
   * leaves it out.
   */
  protocol?: number;
  /**
   * The clock over the scheduled jobs, which a test brings with its own wait.
   * Default: one over this home's jobs, started with the daemon and stopped
   * with it (docs/design/scheduled-spawns.md).
   */
  scheduleClock?: ScheduleClock;
  /** The command that starts a workflow's runner, which a test replaces with its stand-in. */
  workflowRunner?: () => string[];
  /** How long a runner may stay silent before the daemon ends it, shortened by a test. */
  workflowStallMs?: number;
  /** The wait before a crashed runner starts again, shortened by a test. */
  workflowRestartDelay?: (crashes: number) => number;
}

export interface Daemon {
  socketPath: string;
  pid: number;
  readonly closed: boolean;
  /** Close the daemon now, stopping every parent service. */
  close(): Promise<void>;
  parents(): string[];
  connections(): number;
  /** Wait until the daemon has closed for any reason. */
  whenClosed(): Promise<void>;
  /** The state of every connection to a remote host. */
  relay(): RelayHostState[];
  /** Whether a drain has started, so the daemon takes no new call and closes once its calls finish. */
  readonly draining: boolean;
}

interface Session {
  parentId: string;
  service: ParentService;
}

/** What a hello told the daemon about the session on one connection. */
interface Attached {
  parentId: string;
  parent: ParentHello;
  client: string;
  build?: string;
  protocol: number;
  connectedAt: string;
  /** The start time the process of its harness had at the hello, so a later process under that pid is never taken for it. */
  harnessStart?: string;
  /** The tool list this session was last served, as JSON, so a push goes only when it changes. */
  tools?: string;
}

/**
 * Who a session answers to, for its tool list: the parent and child id its
 * start gave it, or else the parent that adopted its pane, so a session
 * Bellwether did not start offers parent_report once it has someone to
 * report to.
 */
function scopeOf(parent: ParentHello): ToolScope {
  const adopted = parent.childId || parent.reportsTo ? undefined : adoptedParentOf(parent);
  // An adopted session that was freed keeps the child id its own record took at the freeing, so it loses the child's tools from then on.
  const mine = parent.childId ?? adopted?.childId ?? readParent(parentIdOf(parent))?.childId;
  // A freed agent answers to nobody, so it gets no child's tools (issue #262).
  if (freeNow(mine)) return {};
  if (parent.reportsTo || parent.childId) return { ...(parent.reportsTo ? { reportsTo: parent.reportsTo } : {}), ...(parent.childId ? { childId: parent.childId } : {}) };
  return adopted ? { reportsTo: adopted.parentId } : {};
}

/**
 * Start the daemon on a socket. Another live daemon on the same home wins, and
 * this call refuses rather than stealing its socket.
 */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const pid = options.pid ?? process.pid;
  const home = options.home ?? path.dirname(options.socketPath);
  const log = options.log ?? (() => {});
  const now = options.now ?? (() => Date.now());
  const factory = options.factory ?? defaultServiceFactory;
  // The turn clocks of this daemon's children, which belong to it alone: a
  // process can run several daemons, and child ids repeat across homes (issue #693).
  const activity = new ActivityBook();
  /** The one memory watch over the process groups this daemon supervises, stopped at its close. */
  const memoryWatch = new MemoryWatch();
  const builtInTools = options.tools ?? ((parent: ParentHello): ServedTool[] => servedTools(scopeOf(parent)));
  // A session's tools are Bellwether's own and the plugin tools its visibility includes (docs/design/watch-plugins.md).
  let bus: PluginBus | undefined;
  const sessionTools = (parent: ParentHello): ServedTool[] => [...builtInTools(parent), ...(bus?.toolsFor(sessionKeyOf(parent)) ?? [])];
  // The protocol this daemon claims and serves, which a mixed-fleet drill (BELLWETHER_DAEMON_PROTOCOL) can put one behind the install (issue #414).
  const ownProtocol = options.protocol ?? DAEMON_PROTOCOL;
  /** The protocols this daemon serves, sent with a protocol_mismatch so the client can quote them. */
  const servedRange = { protocol: ownProtocol, minProtocol: MIN_CLIENT_PROTOCOL, version: BELLWETHER_VERSION };
  const idleMs = options.idleMs ?? 5 * 60_000;
  const idleCheckMs = options.idleCheckMs ?? 30_000;
  // What a drain waits for: the requests REQUEST_DUTY calls an act, counted
  // around the dispatch, and the work one of them starts and does not await.
  // A deferred restart is not among them: `liveActs` covers its wait for the
  // caller's turn as well as the act, that wait can outlast the grace, and the
  // next daemon arms a waiting request again. An act a drain cuts there is
  // settled by the next daemon, as answered or as stalled.
  const acts = new ActCount();
  // A new entry may take a link this machine already holds to the parent's machine (issue #310).
  let handOverWaiting: () => void = () => {};
  const outbox = options.relayOutbox ?? new RelayOutbox({
    log,
    saved: () => handOverWaiting(),
    // A forwarded depth request that the parent's daemon cannot answer settles here, refused by name (issue #843).
    forwardRefused: (entry, refusal) => {
      if (!entry.depthRequest) return;
      refuseForwardHere(entry.childId, entry.depthRequest.request, refusal);
      depthAnsweredFor(entry.childId);
    },
  });
  /** Settle the forwarded depth requests of each session here that runs as child `childId` of a parent on another machine (issue #843). No caller waits for it, so it counts as an act of its own. */
  const depthAnsweredFor = (childId: string): void => {
    for (const session of listParents()) {
      if (session.childId !== childId) continue;
      void acts.acting(() => services.get(session.id)?.depthAnswered?.()).catch((error: Error) => log(`depth: settling forwarded requests of ${session.id} failed: ${error.message}`));
    }
  };
  // Each child here whose parent runs on another machine is judged here, where its turn is (issue #693).
  const judge = new RelayJudge({ activity, sink: outbox, herdrFor: (socketPath) => new HerdrClient({ socketPath }), log });
  // A pane this machine judged before it stopped is followed again, with no hello (issue #693).
  judge.resume();
  // A tool file written before an upgrade can name an install path the
  // upgrade deleted, and this install's path takes its place (issue #266).
  const repairTools = (childId?: string): void => {
    try {
      repairToolFiles({ ...(childId ? { childId } : {}), log });
    } catch (error) {
      log(`could not check the tool files${childId ? ` of child ${childId}` : ''}: ${(error as Error).message}`);
    }
  };
  // The relay and the other decisions that name a machine share one table of herdr's names (issue #396).
  const links = options.links ?? new RelayLinks({ log, names: machineNames, protocol: ownProtocol });
  // One SSH surface for the questions this daemon asks a machine a child will run on.
  const remote = remoteOps(undefined, {}, links);
  // Reports a parent's daemon never dials in for ride the link this machine holds for a child of its own (issue #310).
  const forwarding = new Set<string>();
  handOverWaiting = () => {
    void forwardWaiting(outbox, links, log, forwarding).catch((error: Error) => log(`relay: forwarding this machine's outbox failed: ${error.message}`));
  };
  links.onConnected(() => handOverWaiting());
  const retireOps = options.retireOps ?? realRetireOps();

  // A daemon that answers on this socket serves every session, so a second start
  // is not an error a caller repairs: it names the holder and leaves, which is
  // what a unit that runs the entry reads as success (issue #556).
  if (await canConnect(options.socketPath)) throw new DaemonRunning(options.socketPath, home, readLock(home));
  const lock = acquire(home, options.socketPath, pid, undefined, { ...(options.entry ? { entry: options.entry } : {}), ...(options.foreground ? { foreground: true } : {}), ...(options.starter ? { starter: options.starter } : {}), ...(options.protocol === undefined ? {} : { protocol: ownProtocol }) });
  if (lock.kind === 'held' && lock.record.pid !== pid) throw new DaemonRunning(options.socketPath, home, lock.record);

  // Only the daemon that holds the lock may seed the machine file, so a start
  // that finds another daemon serving never writes it (issue #504).
  /** The resolver this daemon put on the process, which its close takes away again. */
  let machineResolver: (() => string) | undefined;
  if (options.machineHerdr) {
    const machine = await startMachineHerdr({ home, log });
    machineResolver = machineHerdrResolver(machine);
    useMachineHerdr(machineResolver);
    recordLockHerdr(home, machine.socket ?? '', pid);
    // gh, git and ssh as a unit-started daemon must find them, off a PATH that may lack them (issue #551).
    // A detached daemon's PATH is the client session's that started it, so only a foreground one, a unit's, reads its own.
    const binaries = await resolveMachineBinaries(process.env, { servicePath: options.foreground === true });
    recordLockBinaries(home, binaries, pid);
    useMachineTools((name) => machineToolPath(name));
    for (const [name, found] of Object.entries(binaries)) log('path' in found ? `${name}: ${found.path} (${found.via})` : `${name}: ${found.error}`);
  }

  // A home a release before issue #487 wrote keeps 0644 records and 0755
  // directories until something writes them again, so the daemon narrows them
  // once here, before it serves anyone.
  try {
    const narrowed = tightenHome(home);
    if (narrowed.length) log(`private modes: narrowed ${narrowed.length} path${narrowed.length === 1 ? '' : 's'} under ${home} to 0600 or 0700 (issue #487)`);
  } catch (error) {
    log(`private modes: could not narrow ${home}: ${(error as Error).message}`);
  }

  // One parent's two records for one session in one pane, which an adoption or
  // a restart before 0.1.46 left, become one before any service reads them.
  try {
    joinDuplicates(log);
  } catch (error) {
    log(`duplicates: could not join the records of one session: ${(error as Error).message}`);
  }

  // The machine's channel list moved from a text file to the JSON config with
  // 0.1.26 (issue #572). A daemon from this release is the first process that
  // may delete the old file, because only a newer client hands over to it, so
  // the move happens here, before any launch reads either file.
  try {
    const moved = migrateLegacyChannels({ home });
    if (moved.status === 'moved') log(`channels: moved ${moved.legacy} into ${moved.file}`);
    else if (moved.status === 'refused' && moved.reason) log(`channels: ${moved.reason}`);
  } catch (error) {
    log(`channels: could not move the 0.1.25 list: ${(error as Error).message}`);
  }

  // A consultation that a daemon stopped during leaves its marker on the entry
  // (issue #501). The first pass here clears each marker whose child no record
  // holds, so the session's next ordinary turn counts as work again.
  const consultationHolds = (childId: string): boolean => listParents().some((parent) => parent.children.some((child) => child.id === childId && !child.retireOutcome)) || readRelayRecord(childId) !== undefined;
  for (const key of endStaleConsultations(consultationHolds)) log(`knowledge: cleared a consultation marker on ${key}, whose child no record holds`);
  const handleBackfill = backfillKnowledgeHandles();
  if (handleBackfill.length) log(`knowledge: read the signing handle for ${handleBackfill.length} existing entr${handleBackfill.length === 1 ? 'y' : 'ies'} from a transcript still on disk`);

  fs.mkdirSync(path.dirname(options.socketPath), { recursive: true });
  fs.rmSync(options.socketPath, { force: true });

  const services = new Map<string, ParentService>();
  const subscribers = new Map<string, Set<net.Socket>>();
  const sockets = new Set<net.Socket>();
  const paneWatches = new Map<net.Socket, (() => void)[]>();
  const attached = new Map<net.Socket, Attached>();
  /**
   * Whether the session a record names as a pane's holder still runs: a
   * connection here, or its session in a pane the herdr it said hello from
   * lists. An adoption takes a pane only from a holder this answers dead for,
   * and the answer errs toward alive: a herdr that cannot be read, a record
   * with no socket, a restart it asked for and a crossing each count as life.
   */
  const holderCheck: HolderCheck = {
    connected: (parentId) => services.has(parentId),
    life: async (parent) => {
      const connected = services.has(parent.id);
      const own = ownPaneHerdr(parent);
      if (connected || !own) return holderLife(parent, { connected, agents: undefined });
      const client = options.herdr ? options.herdr() : new HerdrClient({ socketPath: own });
      const agents = await client.agentList().catch((error: unknown) => {
        log(`could not read the agents herdr lists for session ${parent.id}, to tell whether it still runs: ${(error as Error).message}`);
        return undefined;
      });
      return holderLife(parent, { connected: services.has(parent.id), agents });
    },
  };
  const relaySockets = new Set<net.Socket>();
  // Watches (docs/design/watch-plugins.md): the supervisor runs every plugin on
  // this machine, and the service hands each committed event to the owner's
  // adapters that accept `watch`.
  let watchService: WatchService | undefined;
  const onWatchEvent = (event: WatchEvent): void => {
    watchService?.deliver(event);
    // A watch that ends takes its plugin's tools out of its sessions' lists.
    if (event.kind === 'health' && event.meta?.['state'] === 'done') pushTools();
  };
  // A plugin's resume request, which the resume service answers once it exists below.
  let resumeService: ResumeService | undefined;
  const onSupervisedResume = (watchId: string, request: { key: string; to: string; text: string; card?: string; by?: 'person'; host?: string; asked?: string }, reply: (frame: { type: 'resume-result'; key: string; outcome: 'resumed' | 'queued' | 'refused'; paneId?: string; session?: string; position?: number; reason?: string }) => void): void => {
    const record = homeStore().watch(watchId);
    const preset = record?.preset ? readPresets()[record.preset] : undefined;
    const requester: Requester = {
      plugin: record?.plugin ?? watchId,
      // A preset a person wrote grants it, read now, so editing the preset takes it back.
      mayResume: preset?.mayResume === true,
      sees: (owner) => Boolean(record && (record.visibility === 'machine' || ownedBy(record, { ownerId: owner.ownerId, ...(owner.ownerChildId ? { childId: owner.ownerChildId } : {}) }))),
    };
    const answer = (result: ResumeAnswer): void => reply({ type: 'resume-result', key: request.key, ...result });
    void (resumeService as ResumeService).request(request, requester, answer).then(answer);
  };
  const supervisor = options.watchSupervisor ? options.watchSupervisor(onWatchEvent) : new WatchSupervisor({ log, memoryWatch, onEvent: onWatchEvent, onResume: onSupervisedResume, machinesFor: (record) => (record.ownerId === DAEMON_OWNER ? machinesWithChildren(listParents()) : undefined) });
  /** The clock over the scheduled jobs, which keeps the daemon up while a job ticks (docs/design/scheduled-spawns.md). */
  const scheduleClock =
    options.scheduleClock ??
    new ScheduleClock({
      store: homeStore(),
      log,
      now,
      // A tick reads the registry, the sessions connected here and the owner's spool, which only the daemon holds (issue #629).
      act: (job, window) => runJobTick(scheduleTickDeps(), job, window),
      // The end of a job: at its until, and the stop an hour later (issue #631).
      finish: (job, at) => settleEnd(scheduleTickDeps(), job, at),
    });
  /** A connection as the watch service sees it. */
  const watchConnection = (socket: net.Socket, entry: Attached): OwnerConnection => ({
    push: (frame) => {
      if (socket.writable) socket.write(formatReply(frame));
    },
    takesWatch: entry.parent.accepts?.includes('watch') === true,
    ...(entry.parent.channel === undefined ? {} : { channel: entry.parent.channel }),
  });
  watchService = new WatchService({
    supervisor,
    log,
    now,
    checkTools: (found, owner, visibility) => bus?.checkWatchTools(found, owner, visibility),
    onRead: (record, eventId) => bus?.messageRead(record, eventId),
    changed: () => pushTools(),
    connections: (owner) =>
      [...attached]
        .filter(([socket, entry]) => socket.writable && ownedBy(owner, { ownerId: parentIdOf(entry.parent), ...(childIdOf(entry) ? { childId: childIdOf(entry) as string } : {}) }))
        .map(([socket, entry]) => watchConnection(socket, entry)),
  });
  bus = new PluginBus({ supervisor, watches: watchService, log, now, toolsChanged: () => pushTools() });
  resumeService = new ResumeService({ watches: watchService, clientFor: (host) => machineClients(herdrOfThisMachine())(host), connections: () => connections(), log, now });
  /** The attached plugin each plugin connection speaks for. */
  const pluginSockets = new Map<net.Socket, { name: string; connection: PluginConnection }>();
  /** The parents each relay connection subscribed for, so a freed record knows whether its pair still holds this machine (issue #428). */
  const relayParents = new Map<net.Socket, string[]>();
  /** The subscription each relay connection holds, so its acknowledgement is read against the other daemons of that parent (issue #819). */
  const relaySubscribers = new Map<net.Socket, RelaySubscriber>();
  const startedAt = new Date(now()).toISOString();
  const drainGraceMs = options.drainGraceMs ?? DRAIN_GRACE_MS;
  let lastActivity = now();
  let closed = false;
  let drainingSince: number | undefined;
  let drainTimer: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;
  let closeResolve: () => void = () => {};
  const closedPromise = new Promise<void>((resolve) => {
    closeResolve = resolve;
  });

  const herdrOfThisMachine = options.herdr ?? (() => machineHerdrClient());
  /** The quiet pass that runs now. A later call asks for one more pass after it. */
  let quietRun: Promise<void> | undefined;
  let quietAgain = false;
  /**
   * Record the exits of the children of every parent no session is connected
   * for, whose pane this machine's herdr no longer lists (issue #428). It runs
   * at this daemon's start and again each time a session's last connection
   * closes, which are the two moments a watcher can stop without the record
   * learning what became of its children. One pass runs at a time, so a burst
   * of closes costs one `pane.list`, not one per session.
   */
  const reconcileQuiet = (): void => {
    // A closed daemon judges no pane: the next daemon on this home serves its sessions, and their records are that one's to write.
    if (closed) return;
    if (quietRun) {
      quietAgain = true;
      return;
    }
    quietRun = (async (): Promise<void> => {
      try {
        do {
          quietAgain = false;
          const exits = await reconcileQuietParents({
            clientAt: (socket) => (options.herdr ? options.herdr() : new HerdrClient({ socketPath: socket })),
            // Once this daemon closes, every session counts as connected, so a pass in flight writes no exit.
            connected: (parentId) => closed || services.has(parentId),
            log,
            now,
            retireOps,
            retireFar: (host, ask) => links.retire(host, ask),
          });
          for (const exit of exits) log(`${exit.name} of session ${exit.parentId} exited: the herdr of that session's last hello no longer lists pane ${exit.paneId}`);
          // The relay records: a parent's daemon said what its registry holds,
          // so a record for a child that parent dropped can go (issue #428).
          let agents: Awaited<ReturnType<HerdrClient['agentList']>> | undefined;
          try {
            // A far parent's children live in the session the machine file records, which this daemon's own reads dial.
            agents = await herdrOfThisMachine().agentList();
          } catch {
            // Not being able to ask is no proof that a child stopped, so the loose match keeps its record.
          }
          if (closed) return;
          pruneRelayRecords({
            connected: connectedChildIds(),
            ...(agents ? { agents } : {}),
            linked: (parentId) => [...relayParents.values()].some((ids) => ids.includes(parentId)),
            log,
            now,
          });
          // A session no connection watches keeps the pane its hello named, so the pass follows each record (issue #479).
          await followPanes(listParents());
        } while (quietAgain && !closed);
      } catch (error) {
        log(`could not record the exits of an unconnected session's children: ${(error as Error).message}`);
      } finally {
        quietRun = undefined;
      }
    })();
  };

  /**
   * Follow each session's own pane by the session id herdr reports (issue #479),
   * on the herdr socket that session said hello from. A record that names no
   * socket is left alone: another herdr server's panes would be its own. Two
   * records on the same socket share one read, and an answer herdr did not give
   * changes nothing.
   */
  const followPanes = async (records: readonly ParentRecord[]): Promise<void> => {
    const reads = new Map<string, HerdrPane[] | undefined>();
    for (const record of records) {
      const socket = ownPaneHerdr(record);
      if (!socket || record.releasedAt) continue;
      if (!reads.has(socket)) {
        const client = options.herdr ? options.herdr() : new HerdrClient({ socketPath: socket });
        reads.set(
          socket,
          await client.agentList().catch((error: unknown) => {
            log(`could not read the agents herdr lists for session ${record.id}: ${(error as Error).message}`);
            return undefined;
          }),
        );
      }
      const agents = reads.get(socket);
      // A read that answered after this daemon closed is no verdict on a session the next daemon may serve.
      if (!agents || closed) continue;
      followParentPane(record.id, agents, { connected: [...attached.values()].some((entry) => entry.parentId === record.id), log, now });
    }
  };

  /**
   * The observers connected now (issue #332), each with the machines it asked
   * to see and the token its stream is checked against. An observer connection
   * reads the topology and is refused every act.
   */
  const observers = new Map<net.Socket, { name: string; token: string; machines?: string[]; connectedAt: string }>();
  /** What the current topology was read from, so the next change is a diff and not a whole fleet. */
  let lastTopologyInput: TopologyInput | undefined;
  let topologyScheduled = false;
  const currentTopologyInput = (): TopologyInput => ({
    parents: store().snapshot().parents,
    links: links.states().map((state) => ({ host: state.host, status: state.status, since: state.since, ...(state.lastError ? { lastError: state.lastError } : {}), ...(state.lastStoppedAt ? { lastStoppedAt: state.lastStoppedAt } : {}), ...(state.lastStopReason ? { lastStopReason: state.lastStopReason } : {}) })),
    sessions: [...attached.values()].map((entry) => ({ parentId: entry.parentId, connectedAt: entry.connectedAt })),
    now,
  });
  /**
   * Send every observer what changed since its snapshot. A change is
   * scheduled once and read once, so a burst of registry writes reaches an
   * observer as one push, and every observer sees the same record of it.
   */
  const flushTopology = (): void => {
    topologyScheduled = false;
    if (!observers.size) {
      lastTopologyInput = undefined;
      return;
    }
    const input = currentTopologyInput();
    const before = lastTopologyInput ?? input;
    lastTopologyInput = input;
    const events = topologyDelta(before, input);
    if (!events.length) return;
    for (const [socket, observer] of [...observers]) {
      // The record is checked at every push, so a removal ends the stream before the next event reaches it.
      if (!verifyObserver(observer.name, observer.token)) {
        log(`observer ${observer.name}: its record is gone, so its stream ends`);
        if (socket.writable) socket.write(formatReply({ type: 'error', code: 'observer_revoked', message: `the observer record ${observer.name} is gone, so this stream ends; \`bellwether observer add ${observer.name}\` opens a new one` }));
        observers.delete(socket);
        socket.end();
        continue;
      }
      const kept = events.filter((event) => inScope(event, observer.machines));
      if (kept.length && socket.writable) socket.write(formatReply({ type: 'topology', observer: observer.name, events: kept }));
    }
  };
  const topologyChanged = (): void => {
    if (closed || topologyScheduled) return;
    topologyScheduled = true;
    setImmediate(flushTopology);
  };
  /** A pending change lands before a new observer reads its snapshot, so no change is counted twice or lost. */
  const settleTopology = (): void => {
    if (topologyScheduled) flushTopology();
  };

  // A parent's message waits here for the child's session to take it.
  const messageAckMs = options.messageAckMs ?? MESSAGE_ACK_MS;
  const inboxWaits = new Map<string, { socket: net.Socket; settle: (answer: InboxAnswer) => void }>();
  /**
   * Messages pushed to a session that had not answered when the wait ran out.
   * Nothing types them, because the session may still take its copy, and a
   * late answer lands on the record here.
   */
  const lapsed = new Set<string>();
  // A start's brief waits here for the child's session to say hello.
  const sessionWaitMs = options.sessionWaitMs ?? BRIEF_SESSION_WAIT_MS;
  // A start waits on these for its brief's read receipt (issue #176), from
  // this machine's adapter or across the relay.
  const readWaits = new Map<string, Set<(at: string) => void>>();
  const messageRead = (messageId: string, at: string): void => {
    const waiting = readWaits.get(messageId);
    readWaits.delete(messageId);
    for (const settle of waiting ?? []) settle(at);
  };
  const arrivals = new Map<string, Set<() => void>>();
  // A restart waits on these for the session it brought back to take the notice that carries its nudge.
  const noticeWaits = new Map<string, (answer: InboxAnswer) => void>();
  // The deferred restarts this daemon is running, which a session that connects mid-act must not read as lost.
  const liveActs = new Set<string>();
  // A restart waits for its session's hello, keyed by the parent record (issue #860).
  const helloWaits = new Map<string, Set<() => void>>();

  /**
   * The child a connected session is: the child id its start gave it, or,
   * for a session Bellwether did not start, the child id of the adoption that
   * claims its pane, here or from a parent on another machine, or the address a
   * freeing gave it. An adoption made after the hello is found at once, and a
   * stop drops it, because the claim is read each time rather than copied onto
   * the connection.
   */
  const childIdOf = (entry: Attached): string | undefined => {
    const own = readParent(parentIdOf(entry.parent));
    return entry.parent.childId ?? adoptedParentOf(entry.parent)?.childId ?? own?.childId ?? own?.peerAddress;
  };

  /**
   * The identity of a call, with the child id this daemon knows the session by
   * even though its hello named none: the adoption of its pane, or the record
   * its own freeing left behind. An adopted session that was freed keeps its
   * peer address this way after the parent's registry lets it go.
   */
  const effectiveCaller = (caller: CallerIdentity, hello: ParentHello | undefined): CallerIdentity => {
    // The adapter process comes from the connection, never from the call: a
    // secret request keeps it, so a new process can end what it held (#320).
    const named = hello?.instance ? { ...caller, instance: hello.instance } : caller;
    if (!hello || named.childId) return named;
    const own = readParent(parentIdOf(hello));
    const childId = adoptedParentOf(hello)?.childId ?? own?.childId ?? own?.peerAddress;
    return childId ? { ...named, childId } : named;
  };

  /** A session as the plugin bus judges it, from its hello. */
  const sessionKeyOf = (parent: ParentHello): SessionKey => {
    const own = readParent(parentIdOf(parent));
    const childId = parent.childId ?? adoptedParentOf(parent)?.childId ?? own?.childId ?? own?.peerAddress;
    return { registryId: parentIdOf(parent), ...(childId ? { childId } : {}), ...(parent.paneId ? { paneId: parent.paneId } : {}), harness: parent.harness };
  };

  /** The live connections of one child's session, newest last. */
  const childSockets = (childId: string): [net.Socket, Attached][] => [...attached].filter(([socket, entry]) => socket.writable && childIdOf(entry) === childId);
  /** The child ids whose adapter is connected here now, so a relay record for one of them is never pruned (issue #428). */
  const connectedChildIds = (): Set<string> => {
    const ids = new Set<string>();
    for (const entry of attached.values()) {
      const id = childIdOf(entry);
      if (id) ids.add(id);
    }
    return ids;
  };

  /**
   * The registry ids this machine's connections name for a child's own session.
   * A child whose harness reported no session has nothing on disk to find its
   * own registry by, so the connections are the only record of it (issue #394).
   */
  const ownRecordIds = (childId: string): string[] => [...new Set([...attached].filter(([, entry]) => childIdOf(entry) === childId).map(([, entry]) => parentIdOf(entry.parent)))];

  /** Whether a connected session of this child is offered parent_report now. */
  const offersReport = (childId: string): boolean => childSockets(childId).some(([, entry]) => sessionTools(entry.parent).some((tool) => tool.name === 'parent_report'));

  /** The newest connection of a child's own session that takes messages. */
  const inboxSocket = (childId: string): net.Socket | undefined =>
    childSockets(childId)
      .filter(([, entry]) => entry.parent.accepts?.includes('message'))
      .at(-1)?.[0];

  /**
   * A live child that cannot report (issue #552). Each refused hello, each
   * hello that offers the child no parent_report, each closed connection that
   * left it none, and the daemon's own start, set one timer per child; when it
   * fires, the daemon reads its connections and the record in one synchronous
   * step, so no hello lands between the two. A finding goes on the record and
   * in the parent's spool under a receipt for this run, so the parent hears it
   * once, even from a daemon that crashed between the two writes.
   */
  const muteGraceMs = options.muteGraceMs ?? MUTE_GRACE_MS;
  const muteTimers = new Map<string, NodeJS.Timeout>();
  /** What the daemon last saw go wrong for a child, by child id: a refused hello or a closed connection, which a finding quotes. */
  const refusedHellos = new Map<string, string>();
  const judgeMuteLater = (childId: string): void => {
    if (muteTimers.has(childId) || closed) return;
    const timer = setTimeout(() => {
      muteTimers.delete(childId);
      judgeMute(childId);
    }, muteGraceMs);
    timer.unref?.();
    muteTimers.set(childId, timer);
  };
  const judgeMute = (childId: string): void => {
    const found = localParentOf(childId);
    if (!found) return judgeFarMute(childId);
    const { parent, child } = found;
    const verdict = judgedForMute(child, now());
    if (verdict === 'later') return judgeMuteLater(childId);
    if (verdict === 'skip' || offersReport(childId)) {
      refusedHellos.delete(childId);
      return;
    }
    const fromPane = [...attached].some(([socket, entry]) => socket.writable && entry.parent.paneId === child.paneId && !entry.parent.childId);
    const why =
      refusedHellos.get(childId) ??
      (fromPane
        ? `a Bellwether server of its session is connected from pane ${child.paneId} without its child id, so it offers no parent_report, and the child's own server has not said hello to this machine's daemon`
        : `no Bellwether adapter of its session has said hello to this machine's daemon within ${Math.round(muteGraceMs / 1000)} s, so nothing offers it parent_report`);
    refusedHellos.delete(childId);
    const ownTools = new Set(servedTools({}).map((tool) => tool.name));
    const lost = servedTools({ reportsTo: parent.id, childId }).map((tool) => tool.name).filter((name) => !ownTools.has(name));
    const mute = { at: new Date(now()).toISOString(), why, lost };
    const receipt = `mute:${childId}:${child.paneId}:${child.launchedAt ?? child.resumedAt ?? child.startedAt}`;
    try {
      // TODO(api): #696 gives the daemon's own events a path of their own into the parent's inbox. Until then the finding rides the spool as a report line, marked by `mute`, which the watcher turns into a `mute` event.
      if (!spoolHasReceipt(parent.id, receipt)) writeReport({ parentId: parent.id, ...(parent.paneId ? { parentPaneId: parent.paneId } : {}), childId, childName: child.name, paneId: child.paneId, status: 'progress', text: muteText(child, mute, !inboxSocket(childId)), receipt, mute: { childId, ...mute } });
      updateChild(parent.id, childId, (entry) => muteFound(entry, mute));
      log(`child ${child.name} (${childId}) of ${parent.id} cannot report: ${why}`);
    } catch (error) {
      log(`could not record that child ${childId} cannot report: ${(error as Error).message}`);
    }
  };
  /**
   * A child here whose parent runs on another machine that takes verdicts
   * (issue #552, its far case): the same finding, sent as a verdict through
   * the relay outbox under a receipt for this run, then marked on the relay
   * record, so a daemon that stops between the two sends the same entry.
   */
  const judgeFarMute = (childId: string): void => {
    const relay = readRelayRecord(childId);
    if (!relay || relay.retiredAt || relay.freed || relay.mute || !readRelayParentList(relay.parentId)?.verdicts) return;
    const reports = harnessFor(relay.kind)?.reports;
    if (!reports || reports.via === 'none' || offersReport(childId)) {
      refusedHellos.delete(childId);
      return;
    }
    const why = refusedHellos.get(childId) ?? `no Bellwether adapter of its session has said hello to the daemon on its machine within ${Math.round(muteGraceMs / 1000)} s, so nothing offers it parent_report`;
    refusedHellos.delete(childId);
    const ownTools = new Set(servedTools({}).map((tool) => tool.name));
    const lost = servedTools({ reportsTo: relay.parentId, childId }).map((tool) => tool.name).filter((name) => !ownTools.has(name));
    const at = new Date(now()).toISOString();
    try {
      outbox.verdict(relay, { event: 'mute', mute: { at, why, lost } }, `mute:${relay.registeredAt}`);
      updateRelayRecord(childId, (farRecord) => void (farRecord.mute = at));
      log(`child ${relay.name} (${childId}) of ${relay.parentId} on another machine cannot report: ${why}`);
    } catch (error) {
      log(`could not send that child ${childId} cannot report: ${(error as Error).message}`);
    }
  };
  /** A connection of this child offers parent_report again, so the mark goes. */
  const muteHeard = (childId: string): void => {
    const relay = readRelayRecord(childId);
    if (relay?.mute && offersReport(childId)) {
      refusedHellos.delete(childId);
      outbox.verdict(relay, { event: 'heard' }, `heard:${relay.mute}`);
      updateRelayRecord(childId, (farRecord) => void delete farRecord.mute);
      log(`child ${childId} offers parent_report again, and its parent on another machine hears so`);
      return;
    }
    refusedHellos.delete(childId);
    if (!offersReport(childId) || !localParentOf(childId)?.child.mute) return;
    const found = localParentOf(childId);
    if (found) updateChild(found.parent.id, childId, (entry) => muteEnded(entry));
    log(`child ${childId} offers parent_report again`);
  };
  /** The live child on this machine that runs in a pane, for a connection that names no child id. */
  /**
   * The hellos whose claim on a child id this daemon refused, by connection,
   * and the adapter process whose claim on each child id it last accepted
   * (issues #849 and #877). `src/core/child-identity.ts` gives the rule.
   */
  const refusedClaims = new Map<net.Socket, Extract<ClaimVerdict, { holds: false }>>();
  const claimInstances = new Map<string, string>();

  /** The harness session herdr reports in a pane: a session, null for none, undefined when herdr can't be read. */
  const sessionInPane = async (hello: ParentHello, paneId: string): Promise<string | null | undefined> => {
    try {
      const client = options.herdr ? options.herdr() : new HerdrClient({ socketPath: ownPaneHerdr(hello) });
      const result = await client.request('agent.get', { target: paneId });
      const agent = typeof result === 'object' && result !== null && 'agent' in result ? (result as { agent: unknown }).agent : result;
      return parsePane(agent)?.agentSessionId ?? null;
    } catch (error) {
      if (error instanceof HerdrApiError && (error.code === 'agent_not_found' || error.code === 'pane_not_found')) return null;
      log(`could not read the session herdr reports in pane ${paneId}, to judge a hello that claims a child: ${(error as Error).message}`);
      return undefined;
    }
  };

  /** Each process's parent, from the process table, or an empty map when ps can't be read. */
  const processParents = (): Map<number, number> => {
    try {
      return readProcessParents();
    } catch (error) {
      log(`could not read the process table, to judge a hello that claims a child: ${(error as Error).message}`);
      return new Map();
    }
  };

  /** The sessions connected here whose hello named their harness's process, which every start asks (issue #1023). */
  const connections: SessionConnections = () =>
    [...attached.values()].flatMap(({ parent, harnessStart, connectedAt }) => (parent.harnessPid !== undefined && harnessStart ? [{ harness: parent.harness, session: parent.session, pid: parent.harnessPid, start: harnessStart, seenAt: Date.parse(connectedAt), cwd: parent.cwd }] : []));

  /** A harness process at a pid: one whose harness files name its session, or the harness of a connection here. */
  const harnessAt = (pid: number): HarnessAncestor | undefined => {
    for (const entry of harnesses()) {
      const session = entry.processes?.sessionOf(pid);
      if (session) return { pid, session };
    }
    for (const entry of attached.values()) if (entry.parent.harnessPid === pid) return { pid, session: entry.parent.session };
    return undefined;
  };

  /**
   * The refusal of a hello's claim on a child id, or undefined when the claim
   * holds (issues #877 and #893). A claim from a session other than the one
   * the record and herdr name holds too, with a log line.
   */
  const refusedClaim = async (hello: ParentHello): Promise<Extract<ClaimVerdict, { holds: false }> | undefined> => {
    const childId = hello.childId;
    if (!childId) return undefined;
    const recorded = localParentOf(childId)?.child.session?.value ?? readRelayRecord(childId)?.session;
    const lastInstance = claimInstances.get(childId);
    // An adapter older than the field names no process, and its harness's own files may still name it.
    const harnessPid = hello.harnessPid ?? harnessNamed(hello.harness)?.processes?.pidOf(hello.session);
    const facts = { childId, session: hello.session, ...(hello.paneId ? { paneId: hello.paneId } : {}), ...(hello.instance ? { instance: hello.instance } : {}), ...(lastInstance ? { lastInstance } : {}), ...(harnessPid !== undefined ? { harnessPid } : {}) };
    // The session on record, or one connection already here, settles the claim without the process table.
    const settled = (recorded && sameHarnessSession(hello.session, recorded)) || (hello.instance !== undefined && hello.instance === lastInstance);
    const nestedUnder = !settled && harnessPid !== undefined ? nearestHarnessAncestor(harnessPid, processParents(), harnessAt) : undefined;
    const verdict = judgeClaim({ ...facts, ...(nestedUnder ? { nestedUnder } : {}) });
    if (!verdict.holds) return verdict;
    if (!settled) {
      const inPane = hello.paneId ? await sessionInPane(hello, hello.paneId) : undefined;
      const note = mismatchNote({ childId, session: hello.session, ...(hello.paneId ? { paneId: hello.paneId } : {}), ...(recorded ? { recorded } : {}), inPane });
      if (note) log(`hello: ${note}`);
    }
    return undefined;
  };

  /**
   * Judge the claimants of a child again, after each hello for it that the
   * nested check accepted (issue #849). `displacedBy` gives the rule. The pane
   * comes from the child's record and its shell from this machine's own herdr,
   * never from a hello. With either missing, every claim holds, so a child
   * whose parent runs on another machine is left out.
   *
   * This only takes a claim away. It never gives anyone the child id, and it
   * never remembers an adapter, so the nested check, which runs before it and
   * is unaware of it, never accepts more because of it. It forgets a
   * remembered adapter only when it refuses that very adapter.
   */
  const judgeAgain = async (childId: string): Promise<void> => {
    const held = localParentOf(childId)?.child;
    const file = mcpConfigPath(childId);
    const claimants = (named: boolean): { socket: net.Socket; entry: Attached; claimant: Claimant }[] =>
      [...attached].flatMap(([socket, entry]) => {
        const { childId: claimed, session, argv, harness } = entry.parent;
        if (claimed !== childId || namesChildFile(argv, file) !== named || (named && !socket.writable)) return [];
        // An adapter older than the field names no process, and its harness's own files may still name it.
        const harnessPid = entry.parent.harnessPid ?? harnessNamed(harness)?.processes?.pidOf(session);
        return harnessPid === undefined ? [] : [{ socket, entry, claimant: { session, harnessPid } }];
      });
    if (!held?.paneId || hostOf(held) !== LOCAL_HOST || !claimants(true).length || !claimants(false).length) return;
    let shell: number | undefined;
    try {
      shell = processInfoOf(await herdrOfThisMachine().request('pane.process_info', { pane_id: held.paneId }, { timeoutMs: CLAIM_HERDR_MS }))?.shellPid;
    } catch (error) {
      log(`could not read the shell of pane ${held.paneId}, so every claim on child ${childId} holds until its next hello: ${(error as Error).message}`);
      return;
    }
    if (shell === undefined) return log(`herdr named no shell in pane ${held.paneId}, so every claim on child ${childId} holds until its next hello`);
    const parents = processParents();
    const rivals = claimants(true).map((entry) => entry.claimant);
    for (const { socket, entry, claimant } of claimants(false)) {
      const refusal = displacedBy(childId, claimant, rivals, shell, parents);
      if (!refusal) continue;
      refusedClaims.set(socket, refusal);
      if (entry.parent.instance && claimInstances.get(childId) === entry.parent.instance) claimInstances.delete(childId);
      entry.parent = withoutClaim(entry.parent);
      const holder = childSockets(childId).find(([, other]) => other.parentId !== entry.parentId && sameHarnessSession(other.parent.session, refusal.holder))?.[1].parentId;
      if (holder) reclaimStranded(childId, holder, () => new Date(now()), entry.parentId);
      mutateParent(entry.parentId, (parentRecord) => {
        delete parentRecord.childId;
        delete parentRecord.paneId;
        delete parentRecord.workspaceId;
      });
      log(`refused a claim on a child id that held until now: ${refusal.reason}`);
      if (entry.parent.accepts?.includes('message') && socket.writable) {
        socket.write(formatReply({ type: 'message', message: { id: `ci_${crypto.randomBytes(4).toString('hex')}`, from: 'Bellwether', text: refusalNotice(refusal), at: new Date().toISOString() } }));
      }
      pushTools();
      topologyChanged();
    }
  };

  /** A refused session's identity: its own session, with neither the child id nor the pane its environment inherited. */
  const withoutClaim = (hello: ParentHello): ParentHello => {
    const { childId: _childId, paneId: _paneId, workspaceId: _workspaceId, reportsTo: _reportsTo, ...rest } = hello;
    return rest;
  };

  const childAtPane = (paneId: string | undefined, session: string | undefined): string | undefined => {
    if (!paneId) return undefined;
    for (const record of listParents()) {
      const child = record.children.find((entry) => !entry.exitedAt && entry.paneId === paneId && hostOf(entry) === LOCAL_HOST && (!session || !entry.session || entry.session.value === session || entry.session.value.includes(session)));
      if (child) return child.id;
    }
    return undefined;
  };
  /** The child a hello this daemon could not parse names, read from the line as it came. */
  const refusedHelloChild = (line: string): string | undefined => {
    try {
      const value = JSON.parse(line) as { type?: unknown; parent?: { childId?: unknown; paneId?: unknown; session?: unknown } };
      if (value.type !== 'hello' || typeof value.parent !== 'object' || value.parent === null) return undefined;
      const { childId, paneId, session } = value.parent;
      if (typeof childId === 'string' && childId) return childId;
      return childAtPane(typeof paneId === 'string' ? paneId : undefined, typeof session === 'string' ? session : undefined);
    } catch {
      return undefined;
    }
  };

  /** Whether a child is a session a parent adopted, by this machine's registry or by a claim a parent on another machine left here. */
  const isAdopted = (childId: string): boolean => {
    const found = localParentOf(childId);
    return found ? heldByAdoption(found.child) : readRelayRecord(childId)?.adopted === true;
  };

  /** Why no session of a child takes a message, naming an adopted session's own case rather than a child's. */
  const noInboxReason = (child: { id: string; name: string; kind: string }, waitMs = 0): string => {
    if (isAdopted(child.id)) {
      const held = childSockets(child.id).at(-1)?.[1];
      if (!held) return `${child.name} is an adopted session with no Bellwether server or extension connected to this machine's daemon, so nothing in it can take a message`;
      const gap = adoptedInboxGap(held.parent.harness, { client: held.client, ...(held.build ? { build: held.build } : {}), ...(held.parent.channel === undefined ? {} : { channel: held.parent.channel }) });
      return `${child.name} is an adopted session whose Bellwether ${gap.adapter} ${gap.why}`;
    }
    const connected = waitMs > 0 ? `connected to this machine's Bellwether daemon within ${Math.round(waitMs / 100) / 10} s of the start` : "is connected to this machine's Bellwether daemon";
    return `no session of ${child.name} that takes messages ${connected}: its harness has not started its Bellwether ${harnessFor(child.kind)?.inbox.via === 'claude-channel' ? 'channel server' : 'extension'} yet, or that copy predates messages`;
  };

  /**
   * Send each connected session that takes a tool list the tools it has now,
   * when they changed: an adoption gave a session a parent, or a stop took
   * its parent away. A session whose adapter predates the push gets the same
   * list in the hello of its next connection.
   */
  const pushTools = (): void => {
    for (const [socket, entry] of attached) {
      if (!entry.parent.accepts?.includes('tools') || !socket.writable) continue;
      const tools = sessionTools(entry.parent);
      const json = JSON.stringify(tools);
      if (json === entry.tools) continue;
      entry.tools = json;
      socket.write(formatReply({ type: 'tools', tools }));
    }
  };

  /** Whether the adapter connected from an adopted pane takes a parent's message, or undefined when none from that pane is connected. */
  const sessionMessages = (paneId: string): boolean | undefined => {
    let found: boolean | undefined;
    for (const [socket, entry] of attached) {
      if (entry.parent.paneId !== paneId || !socket.writable || !adoptedParentOf(entry.parent)) continue;
      if (entry.parent.accepts?.includes('message')) return true;
      found = false;
    }
    return found;
  };

  /** The gateway the adapters connected from a pane, or for a child, report, newest first (issue #813). */
  const paneGateway = (paneId: string): GatewayReport | undefined =>
    [...attached].filter(([socket, entry]) => socket.writable && entry.parent.paneId === paneId).map(([, entry]) => entry.parent.gateway).filter((report) => report !== undefined).at(-1);
  const childGateway = (childId: string): GatewayReport | undefined =>
    childSockets(childId).map(([, entry]) => entry.parent.gateway).filter((report) => report !== undefined).at(-1);

  /** Whether the session in an adopted pane holds a Bellwether adapter connected here, and whether it takes a new tool list. */
  const sessionReach = (paneId: string): SessionReach => {
    let older = false;
    for (const [socket, entry] of attached) {
      if (entry.parent.paneId !== paneId || !socket.writable || !adoptedParentOf(entry.parent)) continue;
      if (entry.parent.accepts?.includes('tools')) return 'tools';
      older = true;
    }
    return older ? 'older' : 'none';
  };

  /**
   * Wait until a session of this child that takes messages is connected, or
   * the bound runs out. A hello wakes the wait, so nothing polls.
   */
  const awaitSession = (childId: string, ms: number): Promise<boolean> => {
    if (inboxSocket(childId)) return Promise.resolve(true);
    if (ms <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const set = arrivals.get(childId) ?? new Set<() => void>();
      arrivals.set(childId, set);
      const finish = (connected: boolean): void => {
        clearTimeout(timer);
        set.delete(arrive);
        if (set.size === 0) arrivals.delete(childId);
        resolve(connected);
      };
      const arrive = (): void => finish(true);
      const timer = setTimeout(() => finish(false), ms);
      timer.unref?.();
      set.add(arrive);
    });
  };

  /**
   * Put a message in the session of a child whose Bellwether adapter is
   * connected to this daemon. A caller that asked to hold a message gets it
   * kept for the session instead of a reason to type it: on this machine the
   * parent's record, which the session's hello replays, and on a child's
   * machine its relay record (issue #459).
   */
  const sessionInbox = async (child: { id: string; name: string; kind: string }, message: InboxMessage, waitMs = 0, hold = false): Promise<InboxAnswer> => {
    await awaitSession(child.id, waitMs);
    return pushToSession(child, message, waitMs, hold);
  };

  /** Put a message in the session of a child connected now. `waitedMs` is how long the caller waited for it, for the reason of a miss. */
  const pushToSession = async (child: { id: string; name: string; kind: string }, message: InboxMessage, waitedMs: number, hold: boolean): Promise<InboxAnswer> => {
    const socket = inboxSocket(child.id);
    if (!socket) return { delivered: false, reason: noInboxReason(child, waitedMs), ...(hold ? { held: true as const } : {}) };
    return new Promise<InboxAnswer>((resolve) => {
      const timer = setTimeout(() => {
        inboxWaits.delete(message.id);
        lapsed.add(message.id);
        // The push left on a live connection, so the session may still take
        // it. A typed copy now would enter the child a second time when its
        // late answer comes, so the message stays on the session path.
        resolve({ delivered: true, via: 'session', unanswered: `its session had not answered within ${Math.round(messageAckMs / 100) / 10} s` });
      }, messageAckMs);
      timer.unref?.();
      inboxWaits.set(message.id, {
        socket,
        settle: (answer) => {
          clearTimeout(timer);
          inboxWaits.delete(message.id);
          resolve(answer);
        },
      });
      socket.write(formatReply({ type: 'message', message }));
    });
  };

  /**
   * A parent's message: to the session of a child on this machine, or over
   * the relay to the daemon on the child's machine, which answers whether
   * that session took it. A far daemon that predates relay-message, or a
   * machine out of reach, gives the reason the caller records for typing.
   */
  /**
   * What a scheduled tick needs of this daemon: the registry, the sessions
   * connected here, the herdr of the machine a child runs on, the spawn and
   * message paths, and the owner's spool (issue #629).
   */
  let scheduleClients: ReturnType<typeof machineClients> | undefined;
  function scheduleTickDeps(): TickDeps {
    // One client per host for every tick, so a job on another machine dials through the same map each time.
    scheduleClients ??= machineClients(herdrOfThisMachine());
    return scheduleDeps({
      store: homeStore(),
      log,
      now,
      clientFor: scheduleClients,
      connections,
      inbox,
      remote,
      liveness: () => ({
        connected: [...attached.values()].map((entry) => ({ parentId: entry.parentId, connectedAt: entry.connectedAt, ...(entry.parent.childId ? { childId: entry.parent.childId } : {}) })),
        watched: [...services.keys()],
      }),
      archived: (owner, childId) => archivedRecord(owner, childId),
      adopted: (owner, childId) => services.get(owner)?.adopted?.(childId),
      // Only a job's own record needs a service started here; a session's own service starts at its hello or with the spawn.
      holding: (record) => {
        if (record.holder === 'schedule') watchScheduleHolder(record);
      },
      // The scheduled stop reads agent_stop's refusal as the check that left the agent running.
      stopChild: async (owner, childId) => {
        const text = await stopForOwner(owner, childId);
        if (/so agent_stop refused to close it/.test(text)) throw new Error(text.split('\n')[0]?.replace(/\. Pass force to close it anyway\.?$/, '') ?? text);
        return text;
      },
    });
  }

  /**
   * Stop a child of an owner as the owner's agent_stop would, through the
   * owner's service. An owner that has not connected since this daemon started
   * gets its service from its registry record, as its hello would make it, so
   * a job's stop never waits for its owner to come back (issue #631). It never
   * forces, so agent_stop's refusal of a busy agent comes back as its text.
   */
  async function stopForOwner(owner: string, childId: string): Promise<string> {
    const record = readParent(owner);
    if (!record) throw new Error(`this machine holds no registry for ${owner}, so nothing can stop ${childId} on its behalf`);
    const service = services.get(owner) ?? (record.holder === 'schedule' ? watchScheduleHolder(record) : serviceFor(helloOf(record)).service);
    // Never forced: a busy agent keeps running, and agent_stop says why (bw-design, #630 and #631).
    return service.tool('agent_stop', { child: childId }, {});
  }

  /**
   * The hello a session would send, from its registry record, on the herdr
   * herdr-link.ts chooses for its children here. A workflow's record and a
   * session with nowhere to find its children throw, and the stop leaves the
   * agent running with that reason.
   */
  function helloOf(record: ParentRecord): ParentHello {
    const holder = requireSession(record, "a scheduled job's stop");
    const link = localChildrenHerdr(record);
    if ('none' in link) throw new Error(`the owner ${record.id} has no herdr to stop its agent in: ${link.none}`);
    return {
      harness: holder.harness,
      session: holder.session,
      cwd: record.cwd,
      host: record.host,
      depth: record.depth,
      ...ownPaneFields(link.socket),
      ...(record.paneId ? { paneId: record.paneId } : {}),
      ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      ...(record.childId ? { childId: record.childId } : {}),
      ...(record.maxDepth === undefined ? {} : { maxDepth: record.maxDepth }),
    };
  }
  const inbox: Inbox = async (parentId, child, message, options = {}) => {
    const host = hostOf(child);
    if (host === LOCAL_HOST) return sessionInbox(child, message, options.awaitSession ? sessionWaitMs : 0, options.hold === true);
    return relayInbox(links, parentId, child, message, options);
  };
  inbox.turnWaitMs = options.briefTurnWaitMs ?? BRIEF_TURN_WAIT_MS;
  if (options.briefDeadline) inbox.deadline = options.briefDeadline;
  /**
   * What a freeing needs of this daemon, whoever asked: the relay for a far
   * child's book and notice, the inbox for a local one, and the watcher of the
   * parent whose registry changes, so its state and unread events go.
   */
  const freeHooksFor = (parentId: string): FreeHooks => ({
    inbox,
    relayFree: (host, ask) => links.free(host, ask),
    relayPeer: (host, pid, childId, message, peer) => links.message(host, pid, childId, message, { peer }),
    relayHosts: () => links.connectedHosts(),
    sameHost: (a, b) => links.sameMachine(a, b),
    forget: (owner, childId) => services.get(owner)?.forget?.(childId),
    ownRecords: (child) => ownRecordIds(child.id),
    log,
  });

  inbox.read = (parentId, childId, messageId, signal) =>
    new Promise<string>((resolve) => {
      // The check and the wait run in one tick, so a read that lands between them cannot slip past.
      const already = readParent(parentId)?.children.find((entry) => entry.id === childId)?.messages?.find((entry) => entry.id === messageId)?.readAt;
      if (already) return resolve(already);
      const waiting = readWaits.get(messageId) ?? new Set();
      const settle = (at: string): void => resolve(at);
      waiting.add(settle);
      readWaits.set(messageId, waiting);
      signal.addEventListener(
        'abort',
        () => {
          waiting.delete(settle);
          if (!waiting.size && readWaits.get(messageId) === waiting) readWaits.delete(messageId);
        },
        { once: true },
      );
    });

  /** The compact acks this daemon waits on, by the id of the push it sent. */
  const compactWaits = new Map<string, (ack: CompactAck) => void>();

  /**
   * The door into a pi session's adapter for agent_compact: the adapter that
   * said hello accepting `compact`, newest first, for a parent session's own
   * connection or a child's. A session whose adapter predates the push is
   * refused by name, and one with no adapter connected is refused for that.
   */
  const compactDoor: CompactDoor = {
    reach(session) {
      const mine = (): [net.Socket, Attached][] =>
        session.childId
          ? childSockets(session.childId)
          : [...attached].filter(([socket, entry]) => socket.writable && parentIdOf(entry.parent) === session.parentId && childIdOf(entry) === undefined);
      const takers = mine().filter(([, entry]) => entry.parent.accepts?.includes('compact'));
      if (takers.length) return undefined;
      return mine().length > 0
        ? 'its Bellwether adapter predates the compact push, so it cannot compact the session; update Bellwether in the install that started this session\'s adapter, then start a new session'
        : 'its Bellwether adapter is not connected to this daemon now';
    },
    ask(session, instructions) {
      const socket = (session.childId
        ? childSockets(session.childId)
        : [...attached].filter(([s, entry]) => s.writable && parentIdOf(entry.parent) === session.parentId && childIdOf(entry) === undefined)
      )
        .filter(([, entry]) => entry.parent.accepts?.includes('compact'))
        .at(-1)?.[0];
      if (!socket) return Promise.reject(new Error('this session\'s Bellwether adapter is not connected to this daemon now'));
      const id = `c_${crypto.randomBytes(4).toString('hex')}`;
      return new Promise<CompactAck>((resolve) => {
        // The adapter answers when pi finishes the compaction, which the act's own bound covers; this timer only keeps the map from growing.
        const timer = setTimeout(() => {
          compactWaits.delete(id);
          resolve({ compacted: false, reason: 'its Bellwether extension did not answer in time' });
        }, COMPACT_ACT_BOUND_MS + 10_000);
        timer.unref?.();
        compactWaits.set(id, (ack) => {
          clearTimeout(timer);
          resolve(ack);
        });
        socket.write(formatReply({ type: 'compact', id, ...(instructions ? { instructions } : {}) }));
      });
    },
  };

  /** Keep a message that crossed from the parent's machine on the child's relay record until its model reads it, or drop it. */
  const keepRelayMessage = (childId: string, message: InboxMessage | undefined, drop?: string): void => {    updateRelayRecord(childId, (record) => {
      const kept = (record.messages ?? []).filter((entry) => entry.id !== (message?.id ?? drop));
      if (message) kept.push({ id: message.id, text: message.text, from: message.from, at: message.at });
      if (kept.length) record.messages = kept.slice(-20);
      else delete record.messages;
    });
  };

  /** Note on the child's relay record that its session was pushed a message, through which adapter, or take the note back after a refusal. */
  const notePushed = (childId: string, id: string, via: string | undefined): void => {
    updateRelayRecord(childId, (record) => {
      const kept = (record.pushed ?? []).filter((entry) => entry.id !== id);
      if (via) kept.push({ id, via });
      if (kept.length) record.pushed = kept.slice(-50);
      else delete record.pushed;
    });
  };

  /**
   * This machine types a parent's message into the child's pane, after the
   * pane gate agent_send runs here, for a message its session path did not
   * take (issue #828). One machine owns a pane: this one reads it with its own
   * herdr, and the parent never types into it in this machine's place.
   */
  const typeForRelay = async (request: RelayMessageRequest, record: ReturnType<typeof readRelayRecord>, sessionReason: string): Promise<RelayMessageAnswer> => {
    const name = record?.name ?? request.childId;
    const id = request.message.id;
    const undelivered = `Message ${id} is on the record as undelivered.`;
    const paneId = request.paneId;
    if (!paneId) return { delivered: false, paneRefused: true, reason: `${name} has no pane this machine can type into, because the parent's record named none, so nothing was typed. ${undelivered}` };
    // herdr reuses a pane's id, and a claim on it names the one pane this
    // machine holds for the child. A parent naming another pane has a stale
    // record, and two sources that disagree type nothing (issue #279).
    if (record?.paneId && record.paneId !== paneId) {
      return { delivered: false, paneRefused: true, reason: `this machine holds ${name} in pane ${record.paneId}, and the parent's record names pane ${paneId}, so nothing was typed. ${undelivered}` };
    }
    // A machine with no herdr file and no session still holds the pane, and it
    // answers a refusal rather than failing the request that carries it.
    let client: HerdrClient;
    try {
      client = new HerdrClient({ socketPath: resolveSocketPath(request.herdrSession ? { session: request.herdrSession } : {}) });
    } catch (error) {
      return { delivered: false, paneRefused: true, reason: `${name} cannot be typed into on this machine, because no herdr answers for its pane: ${(error as Error).message}. ${undelivered}` };
    }
    try {
      const gate = await paneGate({ herdr: client, paneId, expectIdle: true, now: now() });
      if (!gate.atRest) return { delivered: false, paneRefused: true, reason: paneRefusalText(gate.refusal, { name, paneId, messageId: id }) };
      // TODO(api): a harness inbound path retires this for the harnesses that
      // have none yet: a message request in a harness's own MCP client, or its
      // session message API reached from the daemon.
      // Pane feature: the parent sent a message for a child at rest, and this
      // machine types it into the pane its own herdr just read.
      await client.agentPrompt(paneId, typedMessage(request.message));
      return { delivered: true, via: 'keystrokes', typed: true, reason: sessionReason };
    } catch (error) {
      // The gate passed, so herdr may have typed the text before this failed.
      return { delivered: false, typedInDoubt: true, reason: `${name} could not be typed into in pane ${paneId}: ${(error as Error).message}. ${undelivered}` };
    }
  };

  /** relay-message requests this daemon is still answering, by message id, so a second ask waits for the first. */
  const relayMessagesInFlight = new Map<string, Promise<RelayMessageAnswer>>();

  /**
   * A parent's message from a parent's daemon on another machine, for a child
   * this machine holds a relay record for. A `relay-message-again` for a
   * message already pushed here is answered from the record, and a second ask
   * while the first is still out waits for it, so the message enters the
   * session once (issue #218).
   */
  const relayMessage = (request: RelayMessageRequest): Promise<RelayMessageAnswer> => {
    const id = request.message.id;
    const running = relayMessagesInFlight.get(id);
    if (running) return running;
    // A session this machine runs that a session on another machine linked with agent_peer: no relay record names it, and its book checks the token (issue #686).
    let linkedRefusal: string | undefined;
    if (request.peer && request.type === 'relay-message') {
      const linked = deliverLinked(request.childId, request.peer, request.message);
      if (linked?.delivered) return Promise.resolve(linked);
      // A refused linked peer keeps its own reason, which names the link rather than a child's record.
      linkedRefusal = linked?.reason;
    }
    const record = readRelayRecord(request.childId);
    // A second ask about a message this machine already pushed is answered
    // from the record, even after the child retired here: its session took
    // the message, and "never took it" would be false (issue #278).
    if (request.type === 'relay-message-again' && record && record.parentId === request.parentId) {
      const pushed = record.pushed?.find((entry) => entry.id === id);
      if (pushed) return Promise.resolve({ delivered: true, via: pushed.via });
    }
    // A record the parent's own list no longer names may be pruned away while
    // the pair keeps messaging (issue #823). The child's own peer book stays,
    // and its token decides the message the way the record's does. A record a
    // freeing left behind, or one that names another parent, is no better
    // proof that this machine holds the child for the caller (issue #829), so
    // the book decides there too.
    const held = !!record && record.parentId === request.parentId && !record.retiredAt;
    const freed = !!record?.freed;
    const foreign = !!record && record.parentId !== request.parentId;
    const book = !record || freed || foreign ? readPeerBook(request.childId) : undefined;
    if (!held && !book) return Promise.resolve({ delivered: false, unheld: true, reason: linkedRefusal ?? `this machine holds no running child ${request.childId} for parent ${request.parentId}` });
    // A freed child takes a message only from a peer whose token its record keeps (issue #262).
    if (!held || freed || request.peer) {
      if (!request.peer) {
        // A record that names another parent without a freeing is no evidence
        // that the child was freed, so the answer is the unheld one (issue #829).
        if (!freed) return Promise.resolve({ delivered: false, unheld: true, reason: linkedRefusal ?? `this machine holds no running child ${request.childId} for parent ${request.parentId}` });
        return Promise.resolve({ delivered: false, reason: `${record?.name ?? request.childId} was freed at ${record?.freed?.at}, so a message to it needs the token of a pair it belongs to` });
      }
      try {
        verifyPeer(request.childId, request.peer.from, request.peer.token);
      } catch (error) {
        return Promise.resolve({ delivered: false, reason: `child ${request.childId}: ${(error as Error).message}` });
      }
    }
    // The book's own name stands in for a record the prune took.
    const recipient = record ? { id: record.childId, name: record.name, kind: record.kind } : { id: request.childId, name: book?.freed?.name ?? request.childId, kind: book?.freed?.kind ?? 'agent' };
    const handOver = async (waitMs: number): Promise<RelayMessageAnswer> => {
      const answer = await pushToSession(recipient, request.message, waitMs, request.hold === true);
      if (answer.delivered) notePushed(request.childId, id, answer.via);
      // A held message stays on the record above, for the session's next hello.
      else if (!answer.held && !request.peer) keepRelayMessage(request.childId, undefined, id);
      // A person's message whose session path did not take it is typed here,
      // after the pane gate, and the session is never offered it afterwards
      // (issue #828).
      if (!answer.delivered && !answer.held && !request.peer && request.expectIdle) {
        const typed = await typeForRelay(request, record, answer.reason);
        if (typed.delivered) notePushed(request.childId, id, typed.via);
        return typed;
      }
      return answer;
    };
    const answering = (async (): Promise<RelayMessageAnswer> => {
      // A start's brief waits for the child's session first. It is kept on
      // the relay record only once that session is here, so the hello's
      // replay cannot hand the session a second copy.
      if (request.awaitSession) await awaitSession(request.childId, sessionWaitMs);
      // Kept before the push, so a read that comes back at once finds it. A
      // peer's message is not kept: its read has no parent's record to land on.
      if (!request.peer) keepRelayMessage(request.childId, request.message);
      const waitMs = request.awaitSession ? sessionWaitMs : 0;
      await awaitSession(request.childId, waitMs);
      // Only the hand-over counts as an act. No session can connect to a daemon
      // that drains, so a drain that sat through the waits above would run out
      // its grace for nothing. A drain in the first wait leaves nothing here,
      // and one in the second leaves the message on the relay record.
      return acts.acting(() => handOver(waitMs));
    })();
    relayMessagesInFlight.set(id, answering);
    void answering.finally(() => relayMessagesInFlight.delete(id)).catch(() => {});
    return answering;
  };

  /** The restarts this daemon runs for parents on other machines, by request id, so a question about one waits for its answer (issue #366). */
  const relayRestartsInFlight = new Map<string, Promise<RelayRestartAnswer>>();

  /** Messages to children on a machine whose relay answer was lost and that are asked about again now, by message id. */
  const askingAgain = new Set<string>();

  /** Restarts on another machine whose answer was lost and that are asked about again now, by request id. */
  const askingAgainRestart = new Set<string>();

  /**
   * The relay to a machine is up: ask its daemon again about each message to
   * a child there whose first answer was lost (issue #218), and about each
   * restart there whose answer was lost and whose daemon kept none of its own
   * (issue #366). Its answer settles the record. A lost answer leaves the
   * record in doubt for the next connection, and a far daemon that predates
   * the request leaves it in doubt for good, because asking it to act again
   * could push a second copy or start the session twice.
   */
  const askAgain = (host: string): void => {
    for (const parent of listParents()) {
      for (const child of parent.children) {
        if (!links.sameMachine(hostOf(child), host)) continue;
        // What the record calls this machine, so the doubt written here and the doubt this daemon asks about name it the same way (issue #396).
        const place = hostOf(child);
        const doubt = child.restartInDoubt;
        if (doubt && links.sameMachine(doubt.host, host) && !askingAgainRestart.has(doubt.requestId)) {
          askingAgainRestart.add(doubt.requestId);
          void settleRestartDoubt(parent.id, child.id, doubt.host, (where, ask) => links.restartAgain(where, ask), { log })
            .then(
              (line) => log(`relay-restart-again ${doubt.requestId} for child ${child.id}: ${line}`),
              (error: unknown) => log(`relay-restart-again ${doubt.requestId} for child ${child.id}: ${(error as Error).message}`),
            )
            .finally(() => askingAgainRestart.delete(doubt.requestId));
        }
        for (const message of inRelayDoubt(child)) {
          if (askingAgain.has(message.id)) continue;
          askingAgain.add(message.id);
          const ask: InboxMessage = { id: message.id, from: message.from ?? 'your parent', text: message.text ?? '', at: message.at };
          void links
            // The child's adapter may come back after the relay does, as when the daemon there restarted, so that machine waits for it.
            .message(place, parent.id, child.id, ask, { again: true, awaitSession: true })
            .then(
              (answer) => {
                updateChild(parent.id, child.id, (entry) => {
                  relayAnswered(entry, message.id, answer.delivered ? { delivered: true, via: answer.via } : answer.unheld ? { delivered: false, unknowable: true, why: `machine ${host} no longer holds child ${child.id}, so whether its session took the message will never be known: ${answer.reason}` } : { delivered: false, why: `machine ${host} answered, once the relay was back, that its session never took it: ${answer.reason}. Nothing was typed, because the parent's call had already returned` });
                });
                log(`relay-message-again ${message.id} for child ${child.id}: ${answer.delivered ? `machine ${host} holds it in its session (${answer.via})` : `machine ${host} never pushed it: ${answer.reason}`}`);
              },
              (error: unknown) => log(`relay-message-again ${message.id} for child ${child.id}: ${error instanceof RelayAnswerLost ? 'the answer was lost again; asked on the next connection' : (error as Error).message}`),
            )
            .finally(() => askingAgain.delete(message.id));
        }
      }
    }
  };
  links.onConnected(askAgain);

  /** Put each message a child's session has not read in front of that session again, after it connects. */
  const replayMessages = (socket: net.Socket, childId: string): void => {
    const found = localParentOf(childId);
    // A child of a parent on another machine keeps its unread messages on its relay record here.
    const unread: InboxMessage[] = found ? unreadSessionMessages(found.child).map((message) => ({ id: message.id, from: message.from ?? 'your parent', text: message.text ?? '', at: message.at })) : (readRelayRecord(childId)?.messages ?? []);
    for (const message of unread) if (socket.writable) socket.write(formatReply({ type: 'message', message, replay: true }));
  };

  /** A session's answer to a message whose wait ran out: the record takes the adapter, or the refusal. */
  const lateAnswer = (socket: net.Socket, ack: MessageAckRequest): void => {
    const entry = attached.get(socket);
    const childId = entry ? childIdOf(entry) : undefined;
    const found = childId ? localParentOf(childId) : undefined;
    if (ack.outcome === 'refused') {
      if (childId && !found) {
        keepRelayMessage(childId, undefined, ack.id);
        notePushed(childId, ack.id, undefined);
      }
      if (found && childId)
        updateChild(found.parent.id, childId, (child) => {
          messageRefused(child, ack.id, ack.reason ? `its session refused the message after its wait ran out: ${ack.reason}` : 'its session refused the message after its wait ran out');
        });
      log(`message ${ack.id} was refused by the child's session after its wait ran out`);
      return;
    }
    if (childId && !found && ack.via && readRelayRecord(childId)?.pushed?.some((entry) => entry.id === ack.id)) notePushed(childId, ack.id, ack.via);
    if (found && childId && ack.via)
      updateChild(found.parent.id, childId, (child) => {
        messagePushed(child, ack.id, ack.via);
      });
    log(`message ${ack.id} reached the child's session after its wait ran out; nothing was typed`);
  };

  /** An adapter's answer about one message. A read lands on the child's record, whichever daemon pushed it. */
  const messageAck = (socket: net.Socket, ack: MessageAckRequest): void => {
    const wait = inboxWaits.get(ack.id);
    if (ack.outcome === 'refused') {
      if (!wait && lapsed.delete(ack.id)) lateAnswer(socket, ack);
      wait?.settle({ delivered: false, reason: ack.reason ? `its session refused the message: ${ack.reason}` : 'its session refused the message' });
      return;
    }
    if (!wait && lapsed.delete(ack.id)) lateAnswer(socket, ack);
    wait?.settle({ delivered: true, via: ack.via ?? 'session' });
    if (ack.outcome !== 'read') return;
    const entry = attached.get(socket);
    const childId = entry ? childIdOf(entry) : undefined;
    if (!childId) return;
    const found = localParentOf(childId);
    if (!found) {
      // The parent runs on another machine: the read crosses back in the relay outbox, delivered once like a report.
      const record = readRelayRecord(childId);
      if (!record?.messages?.some((entry) => entry.id === ack.id)) return;
      keepRelayMessage(childId, undefined, ack.id);
      outbox.messageRead(record, ack.id);
      return;
    }
    let readAt: string | undefined;
    updateChild(found.parent.id, childId, (child) => {
      // A copy marked undelivered when the brief went again counts as read after all (issue #246).
      readAt = recordRead(child, ack.id, new Date(now()).toISOString(), ack.via);
    });
    if (readAt) messageRead(ack.id, readAt);
    log(`message ${ack.id} reached the model of child ${childId}`);
  };

  const forgetSocket = (socket: net.Socket): void => {
    // Each push waiting here was written to this socket, so the adapter may
    // have put it in the session before the connection closed (issue #218). A
    // typed copy could then enter the child a second time. The message stays
    // on the session path, and the hello's replay offers it to the session
    // that reconnects, which keeps one copy by its id.
    for (const [id, wait] of [...inboxWaits]) {
      if (wait.socket !== socket) continue;
      lapsed.add(id);
      wait.settle({ delivered: true, via: 'session', unanswered: "its session's connection to the daemon closed before it answered" });
    }
    sockets.delete(socket);
    // A child whose last connection that offered parent_report just closed is judged once the grace passes: its harness may be ending, or restarting, or gone mute (issue #552).
    const leaving = attached.get(socket);
    const leavingChild = leaving ? childIdOf(leaving) : undefined;
    // A closing socket is no longer writable, so the leaving connection's own tool list says whether it offered the tool.
    const offered = leaving !== undefined && leavingChild !== undefined && sessionTools(leaving.parent).some((tool) => tool.name === 'parent_report');
    const wasAttached = attached.delete(socket);
    refusedClaims.delete(socket);
    if (leavingChild && offered && !offersReport(leavingChild)) {
      refusedHellos.set(leavingChild, `its last connection to this machine's daemon that offered parent_report closed at ${new Date(now()).toISOString()}, and none came back within ${Math.round(muteGraceMs / 1000)} s`);
      judgeMuteLater(leavingChild);
    }
    if (wasAttached) topologyChanged();
    observers.delete(socket);
    childLeft(socket);
    judge.leave(socket);
    relaySockets.delete(socket);
    if (relayParents.delete(socket)) reconcileQuiet();
    for (const stop of paneWatches.get(socket) ?? []) stop();
    paneWatches.delete(socket);
    for (const [parentId, set] of subscribers) {
      if (!set.delete(socket)) continue;
      if (set.size === 0) {
        // The session's last adapter socket closed without a bye, as a harness
        // whose process ended leaves it. Its service and watcher must not
        // outlive it (issue #407): they would keep reconciling against herdr,
        // and keep a subscription open, for a session that no longer exists.
        // This mirrors what the last bye does, and what a restart act already
        // assumes when it closes the caller's own pane.
        services.get(parentId)?.stop();
        services.delete(parentId);
        subscribers.delete(parentId);
        leftDaemon(parentId);
        // No watcher is left to record the children's exits, so the quiet pass takes over (issue #428).
        reconcileQuiet();
      }
    }
  };

  /** The session's last connection closed: the record says when, so doctor can tell a session that left (issue #187). */
  const leftDaemon = (parentId: string): void => {
    try {
      mutateParent(parentId, (parentRecord) => {
        parentRecord.disconnectedAt = new Date(now()).toISOString();
      });
    } catch (error) {
      log(`could not record that session ${parentId} left: ${(error as Error).message}`);
    }
  };

  const push = (parentId: string, entries: OutboxEntry[], service: ParentService): void => {
    const set = subscribers.get(parentId);
    if (!set || entries.length === 0) return;
    // Asked only once a session listens, so a roster nobody reads does not count as sent.
    const line = formatReply({ type: 'events', entries, ...rosterFor(service, entries) });
    for (const socket of set) if (socket.writable) socket.write(line);
  };

  /**
   * A key requested for a parent that wants to seal a value to a child's
   * adapter on this machine. The wait is one request: the adapter answers
   * `secret_key` on the same connection, and anything else is a refusal.
   */
  const secretKeyWaits = new Map<string, { childId: string; socket: net.Socket; settle: (answer: { kid: string; publicKey: JsonWebKey; instance?: string } | Error) => void; finish: () => void }>();
  const askKeyHere = (childId: string, ask: { request: string; name: string }): Promise<{ kid: string; publicKey: JsonWebKey; instance?: string }> =>
    new Promise((resolve, reject) => {
      const asked = childSockets(childId).at(-1);
      const socket = asked?.[0];
      // The key belongs to the process that made it, so the record keeps its id (issue #320).
      const instance = asked?.[1].parent.instance;
      if (!socket) {
        reject(new Error(`no Bellwether adapter of child ${childId} is connected to this daemon, so nothing can hold a private key for the value. A child whose harness has no Bellwether adapter cannot be granted a secret.`));
        return;
      }
      const nonce = `sk_${crypto.randomBytes(8).toString('hex')}`;
      const timer = setTimeout(() => {
        secretKeyWaits.delete(nonce);
        reject(new Error(`child ${childId}'s adapter did not answer the key request within 10 s, so nothing was recorded.`));
      }, 10_000);
      timer.unref?.();
      secretKeyWaits.set(nonce, {
        childId,
        socket,
        settle: (answer) => {
          clearTimeout(timer);
          secretKeyWaits.delete(nonce);
          if (answer instanceof Error) reject(answer);
          else resolve(instance ? { ...answer, instance } : answer);
        },
        finish: () => clearTimeout(timer),
      });
      socket.write(formatReply({ type: 'secret-key', nonce, request: ask.request, name: ask.name }));
    });

  /** Hand a sealed grant to a child's adapter here. Nothing else is written: the adapter reports what it did. */
  const deliverHere = (childId: string, delivery: SecretDelivery): { delivered: boolean; reason?: string } => {
    const socket = childSockets(childId).at(-1)?.[0];
    if (!socket) return { delivered: false, reason: `no Bellwether adapter of child ${childId} is connected to this machine's daemon` };
    socket.write(formatReply({ type: 'secret-grant', delivery }));
    return { delivered: true };
  };

  /**
   * A revocation waits here for the child's adapter to say it deleted the
   * value, or that it could not. A machine that stays silent answers
   * `dropped: false`, which keeps the grant open instead of claiming a delete
   * that never happened (issue #321).
   */
  const dropWaits = new Map<string, { childId: string; settle: (answer: { dropped: boolean; reason?: string }) => void; finish: () => void }>();
  const dropWaitMs = options.dropWaitMs ?? 5_000;
  const revokeHere = (childId: string, request: string, name: string, reason: string): Promise<{ dropped: boolean; reason?: string }> =>
    new Promise((resolve) => {
      const socket = childSockets(childId).at(-1)?.[0];
      if (!socket) {
        resolve({ dropped: false, reason: `no Bellwether adapter of child ${childId} is connected to this machine's daemon` });
        return;
      }
      const timer = setTimeout(() => {
        dropWaits.delete(request);
        resolve({ dropped: false, reason: `the adapter of child ${childId} did not confirm the delete within ${Math.round(dropWaitMs / 1000)} s` });
      }, dropWaitMs);
      timer.unref?.();
      dropWaits.set(request, {
        childId,
        settle: (answer) => {
          clearTimeout(timer);
          dropWaits.delete(request);
          resolve(answer);
        },
        finish: () => clearTimeout(timer),
      });
      socket.write(formatReply({ type: 'secret-revoke', request, name, reason }));
    });

  const secretTransport: SecretTransport = {
    async askKey(host, parentId, childId, ask) {
      if (host === LOCAL_HOST) return askKeyHere(childId, ask);
      if (!links.secretOpen) throw new Error(`the relay to machine ${host} does not carry a key request, and a value sealed by this machine's adapter could not reach the child. Nothing was recorded.`);
      return links.secretOpen(host, parentId, childId, ask);
    },
    async deliver(host, parentId, childId, delivery) {
      if (host === LOCAL_HOST) return deliverHere(childId, delivery);
      if (!links.secretDeliver) return { delivered: false, reason: `the relay to machine ${host} does not carry a sealed grant` };
      try {
        return await links.secretDeliver(host, parentId, childId, delivery);
      } catch (error) {
        return { delivered: false, reason: (error as Error).message };
      }
    },
    async revoke(host, parentId, childId, request, name, reason) {
      if (host === LOCAL_HOST) return revokeHere(childId, request, name, reason);
      if (!links.secretRevoke) return { dropped: false, reason: `the relay to machine ${host} does not carry a revocation` };
      return links.secretRevoke(host, parentId, childId, request, name, reason);
    },
    answerKey(caller, answer) {
      const wait = secretKeyWaits.get(answer.nonce);
      if (!wait) return 'This daemon is no longer waiting for that key.';
      if (caller.childId && caller.childId !== wait.childId) return `The key answer came from child ${caller.childId}, and the request was for child ${wait.childId}. It was ignored.`;
      wait.settle({ kid: answer.kid, publicKey: answer.publicKey });
      return 'The key is recorded.';
    },
    answerDropped(caller, answer) {
      const wait = dropWaits.get(answer.request);
      if (!wait) return false;
      if (caller.childId && caller.childId !== wait.childId) return false;
      wait.settle(answer.outcome === 'dropped' ? { dropped: true } : { dropped: false, reason: answer.reason ?? 'the adapter could not delete the file' });
      return true;
    },
  };

  /**
   * The grants and refusals a child's adapter was never handed, replayed when
   * its session says hello. A grant waits for the next connection as before,
   * and a refusal the child never heard goes the same way (issue #319), so a
   * decline made while the adapter was away does not wait out its expiry.
   */
  const replaySecrets = (socket: net.Socket, childId: string): void => {
    const found = localParentOf(childId);
    const pending = found ? [...grantsToReplay(found.child), ...refusalsToReplay(found.child)] : (readRelayRecord(childId)?.secretGrants ?? []);
    for (const delivery of pending) {
      socket.write(formatReply({ type: 'secret-grant', delivery }));
    }
    // A revocation this machine never confirmed goes out again, so a file a
    // disconnected revoke left behind is deleted on the next connection.
    const unconfirmed = found ? secretLedger(found.child).grants.filter((grant) => grant.revokeRequestedAt && !grant.revokedAt) : [];
    for (const grant of unconfirmed) socket.write(formatReply({ type: 'secret-revoke', request: grant.request, name: grant.name, reason: grant.reason ?? 'revoked by the parent' }));
    if (pending.length || unconfirmed.length) log(`replayed ${pending.length} unopened secret grant(s) and refusal(s), and ${unconfirmed.length} unconfirmed revocation(s), to child ${childId}`);
  };

  /**
   * A new adapter process of a far child said hello on this machine, which
   * holds the child's relay record rather than its registry record. This
   * machine keeps only what it still has to hand the child, so the grants of
   * the earlier process go, the refusals the child has not heard stay, and the
   * news crosses to the machine that keeps the record, which ends them there
   * (issue #320).
   */
  const endAfar = (childId: string, instance: string): void => {
    const before = readRelayRecord(childId);
    if (!before || before.retiredAt || before.secretInstance === instance) return;
    const earlier = before.secretInstance;
    const kept = updateRelayRecord(childId, (record) => {
      const declined = (record.secretGrants ?? []).filter((delivery) => delivery.decline === true);
      if (declined.length) record.secretGrants = declined;
      else delete record.secretGrants;
      record.secretInstance = instance;
    });
    if (!kept) return;
    log(`adapter process ${instance} of child ${childId} said hello here, in place of ${earlier ?? 'one that never named itself'}`);
    if (earlier) outbox.secretEnded(kept, { earlier, now: instance });
  };

  /**
   * What a restart changed about how this session starts, said once in the
   * session's own channel and never typed: a message the adapter puts in the
   * session, which starts a turn on it. The record keeps it until a connection
   * takes it, so a session whose adapter cannot take one is offered it again.
   */
  const tellRestartNotice = (parentId: string, socket: net.Socket): void => {
    const record = readParent(parentId);
    const text = record ? restartNoticeFor(record) : undefined;
    if (!text || !socket.writable) return;
    const id = record?.restartNotice?.id ?? `rt_${crypto.randomBytes(4).toString('hex')}`;
    const message = { id, from: 'Bellwether', text, at: new Date().toISOString() };
    // A restart that waits for this session to take its nudge hears the
    // adapter's answer, as agent_send hears a child's.
    const waiting = noticeWaits.get(id);
    if (waiting) {
      const timer = setTimeout(() => {
        inboxWaits.delete(id);
        waiting({ delivered: true, via: 'session', unanswered: `its session had not answered within ${Math.round(messageAckMs / 100) / 10} s` });
      }, messageAckMs);
      timer.unref?.();
      inboxWaits.set(id, {
        socket,
        settle: (answer) => {
          clearTimeout(timer);
          inboxWaits.delete(id);
          waiting(answer);
        },
      });
    }
    socket.write(formatReply({ type: 'message', message }));
    restartNoticeTold(parentId);
    log(`told session ${parentId} what its restart changed${record?.restartNotice?.id ? ', with its nudge' : ''}`);
  };

  /**
   * Wait for a restarted session's hello to push the notice with this id, and
   * resolve with the adapter's answer, or with undefined once the signal ends
   * the wait. A restart starts the wait before the harness, so a hello that
   * comes at once is not missed.
   */
  const noticeTold = (noticeId: string, signal: AbortSignal): Promise<InboxAnswer | undefined> =>
    new Promise<InboxAnswer | undefined>((resolve) => {
      if (signal.aborted) return resolve(undefined);
      const ended = (): void => {
        noticeWaits.delete(noticeId);
        resolve(undefined);
      };
      noticeWaits.set(noticeId, (answer) => {
        noticeWaits.delete(noticeId);
        signal.removeEventListener('abort', ended);
        resolve(answer);
      });
      signal.addEventListener('abort', ended, { once: true });
    });

  /**
   * Resolve true once an adapter of this parent session says hello, or false
   * once the signal ends the wait. A restart starts the wait before the
   * harness, so a hello that comes at once still counts (issue #860).
   */
  const sessionHello = (parentId: string, signal: AbortSignal): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) return resolve(false);
      const waits = helloWaits.get(parentId) ?? new Set<() => void>();
      helloWaits.set(parentId, waits);
      const forget = (): void => {
        waits.delete(said);
        if (!waits.size) helloWaits.delete(parentId);
      };
      const said = (): void => {
        forget();
        signal.removeEventListener('abort', ended);
        resolve(true);
      };
      const ended = (): void => {
        forget();
        resolve(false);
      };
      waits.add(said);
      signal.addEventListener('abort', ended, { once: true });
    });

  /** Resolve true at the next hello of this child's adapter, never at one already connected, which may be the harness a restart is replacing. */
  const childHello = (childId: string, signal: AbortSignal): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) return resolve(false);
      const set = arrivals.get(childId) ?? new Set<() => void>();
      arrivals.set(childId, set);
      const finish = (said: boolean): void => {
        set.delete(arrive);
        if (!set.size) arrivals.delete(childId);
        signal.removeEventListener('abort', ended);
        resolve(said);
      };
      const arrive = (): void => finish(true);
      const ended = (): void => finish(false);
      set.add(arrive);
      signal.addEventListener('abort', ended, { once: true });
    });

  const serviceFor = (parent: ParentHello): Session => {
    const id = parentIdOf(parent);
    const existing = services.get(id);
    if (existing) return { parentId: id, service: existing };
    const service = serviceAt(parent, id);
    service.onEvents((entries) => {
      push(id, entries, service);
      // A child that started or exited changes which hosts need a connection.
      links.sync();
    });
    return { parentId: id, service };
  };

  /** The service for one parent record: a session's, or a workflow's, which no adapter connects for. */
  const serviceAt = (parent: ParentHello, id: string): ParentService => {
    const service = factory(parent, id, {
      links,
      log,
      inbox,
      activity,
      depthUpstream: (childId, ask) => {
        const record = readRelayRecord(childId);
        if (!record) throw new Error(`this machine holds no relay record for child ${childId}`);
        return outbox.depthRequest(record, ask);
      },
      notifySelf: (parentId: string, text: string): boolean => {
        const set = subscribers.get(parentId);
        if (!set || !set.size) return false;
        const message = { id: `mv_${crypto.randomBytes(4).toString('hex')}`, from: 'Bellwether', text, at: new Date().toISOString() };
        let wrote = false;
        for (const socket of set) {
          if (!socket.writable) continue;
          socket.write(formatReply({ type: 'message', message }));
          wrote = true;
        }
        return wrote;
      },
      sessionReach,
      sessionMessages,
      compactDoor,
      noticeTold,
      sessionWaitMs,
      sessionHello,
      childHello,
      liveActs,
      connections,
      // A target here answers a link request from another machine through this machine's relay outbox, which the asker's daemon collects (issue #836).
      peerAnswer: (answer) => outbox.peer({ childId: answer.from.address }, answer.registryId, { to: answer.peer.to, token: answer.peer.token, id: `m-${crypto.randomBytes(4).toString('hex')}`, name: answer.from.name, kind: answer.from.kind, answer: answer.peer.answer, at: answer.peer.at, askedAt: answer.peer.askedAt }, answer.text, answer.toName),
      sessionGateway: paneGateway,
      childGateway,
      holderCheck,
      secretTransport,
      watches: watchService,
      // Built after the services, so read at the call: workflow_start, workflow_list and workflow_stop.
      workflows: { start: (...args) => workflowTools.start(...args), list: (...args) => workflowTools.list(...args), stop: (...args) => workflowTools.stop(...args), stopOwned: (...args) => workflowTools.stopOwned(...args), depart: (...args) => workflowTools.depart(...args) },
      // The cron tools read and write jobs the clock ticks, and wake it for a new due time (issue #630).
      schedules: { deps: () => scheduleTickDeps(), wake: () => scheduleClock.wake() },
      // A retiring session's jobs end with it, under whichever registry record its session keeps (issue #631).
      endJobs: async (child: ChildRecord) => {
        for (const own of ownRecordsOf(child.session?.value, [child.id])) await endOwnedJobs(scheduleTickDeps(), own.id, now());
      },
      // A child whose harness reported no session is found by its own connection, which only the daemon holds (issue #394).
      ownRecords: (child) => ownRecordIds(child.id),
      // A freeing changes this registry, and the watcher that must forget the child is this parent's, even when the child asked (issue #262).
      freed: (owner: string, childId: string) => {
        services.get(owner)?.forget?.(childId);
        pushTools();
      },
      // A retirement's hand-over moves a child record between two registries: the one it left forgets it, and the one that took it watches its pane now.
      adopted: (owner: string, childId: string) => {
        services.get(owner)?.adopted?.(childId);
      },
      childrenLeft: (owner: string, childId: string) => {
        services.get(owner)?.forget?.(childId);
      },
    });
    services.set(id, service);
    return service;
  };

  /**
   * The workflows on this machine (docs/design/workflows.md). Each runs its
   * script in a runner the supervisor keeps, and its steps are children of
   * its own parent record, whose service the engine reads in place of an
   * adapter.
   */
  const workflowSupervisor = new WorkflowSupervisor({
    memoryWatch,
    handlers: { onCall: (...args) => workflowEngine.handlers.onCall(...args), onPhase: (...args) => workflowEngine.handlers.onPhase?.(...args), onLog: (...args) => workflowEngine.handlers.onLog?.(...args), onReturn: (...args) => workflowEngine.handlers.onReturn(...args), onCrash: (...args) => workflowEngine.handlers.onCrash(...args) },
    log,
    ...(options.workflowRunner ? { command: options.workflowRunner } : {}),
    ...(options.workflowStallMs === undefined ? {} : { stallMs: options.workflowStallMs }),
  });
  const holderService = (holder: ParentRecord): ParentService => {
    const existing = services.get(holder.id);
    if (existing) return existing;
    const ownerId = homeStore().workflow(holder.workflowId ?? '')?.ownerId;
    const owner = ownerId ? readParent(ownerId) : undefined;
    // A workflow's record already exists, so the service never reads the harness or session a hello would give.
    const hello: ParentHello = { harness: (owner && sessionIfWhole(owner)?.harness) ?? 'claude-code', session: holder.id, cwd: holder.cwd, host: holder.host ?? LOCAL_HOST, depth: holder.depth ?? 1, ...ownPaneFields(workflowHolderPane(holder, owner) ?? '') };
    return serviceAt(hello, holder.id);
  };
  /**
   * Watch the agents a scheduled job's own record holds (issue #809). No
   * session reads their events, so each is read once it has updated the record.
   */
  function watchScheduleHolder(holder: ParentRecord): ParentService {
    // A service already running has its reader, so a second call adds none.
    const running = services.get(holder.id);
    if (running) return running;
    const service = holderService(holder);
    service.onEvents((entries: OutboxEntry[]) => service.markRead(entries.map((entry) => entry.receipt)));
    return service;
  }
  const workflowEngine: WorkflowEngine = new WorkflowEngine({
    ...workflowHost({
      store: homeStore(),
      log,
      now,
      herdrAt: (socketPath) => (options.herdr ? options.herdr() : new HerdrClient({ socketPath })),
      inbox,
      holderService,
      closeHolderService: (holderId) => {
        services.get(holderId)?.stop();
        services.delete(holderId);
      },
      adopted: (holderId, childId) => services.get(holderId)?.adopted?.(childId),
      // A step on another machine goes through the same lookups agent_spawn uses (issue #717).
      far: {
        clientFor: (host, session) => machineClients(herdrOfThisMachine())(host, session),
        registerRemote: (holder, child, brief, settings, channels) => remote.register(holder, child, brief, settings, channels),
        resolveRemoteRoute: (host, request) => remote.route(host, request),
        cleanupRemote: (child) => remote.cleanup(child),
        worktree: (host, ask) => remote.worktree ? remote.worktree(host, ask) : Promise.reject(new Error(`this daemon holds no way to build a worktree on machine ${host}`)),
      },
    }),
    repoBase: repoBaseAt,
    runner: workflowSupervisor,
    ...(options.workflowRestartDelay ? { restartDelay: options.workflowRestartDelay } : {}),
  });
  const workflowTools = new WorkflowTools({ store: homeStore(), engine: workflowEngine });

  const close = async (): Promise<void> => {
    if (closing) return closing;
    closed = true;
    // A process that runs a daemon again, as a test does, must not read this one's machine file through a hook it left.
    if (machineResolver) {
      useMachineHerdr(undefined);
      forgetMachineBinaries();
      useMachineTools(undefined);
    }
    if (drainTimer) clearInterval(drainTimer);
    judge.stop();
    for (const timer of muteTimers.values()) clearTimeout(timer);
    muteTimers.clear();
    // Each plugin gets stop and finishes its frame in flight, and what it commits meanwhile is on disk
    // before this daemon lets go of the lock, so the next one starts each from its cursor and never
    // beside a plugin this one still runs.
    await supervisor.stopAll().catch((error: Error) => log(`could not stop every watch plugin: ${error.message}`));
    memoryWatch.stop();
    await scheduleClock.stop().catch((error: Error) => log(`could not stop the schedule clock: ${error.message}`));
    // A workflow stays running when its runner stops here: the next daemon replays its script from the journal.
    await workflowEngine.drain().catch((error: Error) => log(`could not stop every workflow runner: ${error.message}`));
    await workflowSupervisor.stopAll().catch((error: Error) => log(`could not stop every workflow runner: ${error.message}`));
    const serverClosed = new Promise<void>((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));
    for (const stops of paneWatches.values()) for (const stop of stops) stop();
    paneWatches.clear();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    subscribers.clear();
    for (const service of services.values()) service.stop();
    services.clear();
    links.stop();
    stopListening();
    stopLinkListening();
    stopReleased();
    stopMachines();
    fs.rmSync(options.socketPath, { force: true });
    release(home, pid);
    await serverClosed;
    closeResolve();
    closing = Promise.resolve();
    return closing;
  };

  const pruneEveryMs = options.pruneEveryMs ?? PRUNE_EVERY_MS;
  const pruneAfter = now() + (options.pruneDelayMs ?? PRUNE_DELAY_MS);
  let lastPrune: number | undefined;
  /**
   * Remove what no live session needs. A parent with a service here counts as
   * connected, which is why the first prune waits for the sessions of a
   * hand-over to say hello again.
   */
  const prune = (): void => {
    if (pruneEveryMs === false || closed || drainingSince !== undefined || now() < pruneAfter) return;
    if (lastPrune !== undefined && now() - lastPrune < pruneEveryMs) return;
    lastPrune = now();
    void (async (): Promise<void> => {
      try {
        await pruneState({ connected: new Set(services.keys()), now: now(), log, ...(links ? { drainedAt: (host: string) => links.drainedAt(host) } : {}) });
        // A far child that exits takes its relay record, and its consultation ends with it (issue #501).
        for (const key of endStaleConsultations(consultationHolds)) log(`knowledge: cleared a consultation marker on ${key}, whose child no record holds`);
        for (const id of pruneWatches(homeStore(), now())) log(`watch ${id}: its source ended a day ago and its last event was read, so the prune removed it`);
        for (const id of pruneEndedJobs(homeStore(), now())) log(`schedule: job ${id} ended a week ago, so the prune removed it`);
      } catch (error) {
        log(`prune failed: ${(error as Error).message}`);
      }
    })();
  };

  /** Close what the clock closed, and hand a far child what it never took (issue #209). */
  const sweepAndRetrySecrets = async (): Promise<void> => {
    for (const parentId of services.keys()) {
      const record = readParent(parentId);
      if (!record) continue;
      for (const child of record.children) {
        try {
          sweepSecrets(parentId, child.id, now());
        } catch (error) {
          log(`could not close an expired secret of child ${child.id}: ${(error as Error).message}`);
          continue;
        }
        if (hostOf(child) === LOCAL_HOST) continue;
        // A refusal the child's machine never took waits for it: its own
        // daemon keeps it for the child's next connection (issue #319).
        for (const request of secretLedger(child).requests) {
          if (request.refusalHandedAt || (request.state !== 'declined' && request.state !== 'ended')) continue;
          const delivery: SecretDelivery = { request: request.id, name: request.name, kid: request.kid, decline: true, ...(request.state === 'ended' ? { ended: true } : {}), ...(request.refusal ? { reason: request.refusal } : {}) };
          const answer = await secretTransport.deliver(hostOf(child), parentId, child.id, delivery).catch((error: Error) => ({ delivered: false, reason: error.message }));
          if (!answer.delivered) continue;
          refusalHanded(parentId, child.id, request.id, now());
          log(`the refusal of secret request ${request.id} for child ${child.id} on machine ${hostOf(child)} was handed over late`);
        }
        for (const grant of secretLedger(child).grants) {
          if (grant.sealed === undefined || grant.deliveredAt || grant.openedAt || grant.revokedAt || grant.failed) continue;
          if (Date.parse(grant.until) <= now()) continue;
          const answer = await secretTransport.deliver(hostOf(child), parentId, child.id, { request: grant.request, name: grant.name, kid: grant.kid, sealed: grant.sealed, until: grant.until }).catch((error: Error) => ({ delivered: false, reason: error.message }));
          if (answer.delivered) {
            markDelivered(parentId, child.id, grant.request, now());
            log(`secret ${grant.request} for child ${child.id} on machine ${hostOf(child)} handed over late`);
          }
        }
      }
    }
  };

  const idle = setInterval(() => {
    if (closed) return;
    void sweepAndRetrySecrets().catch((error: Error) => log(`secret sweep failed: ${error.message}`));
    prune();
    // A report for a parent on another machine waits on disk, and that parent's daemon starts this one to collect it.
    // A daemon that runs a watch stays up, as one with a relay bridge connected does: nothing else would run its plugins.
    // A job that still ticks keeps the daemon up, as an armed watch does: nothing else runs its clock.
    if (sockets.size === 0 && now() - lastActivity >= idleMs && !supervisor.holdsWatches() && !scheduleClock.holdsActiveJobs() && !workflowEngine.active()) {
      log('idle: closing the daemon');
      void close();
    }
  }, idleCheckMs);
  idle.unref?.();

  /**
   * Start a drain: stop taking connections at once, so the next daemon can
   * start as soon as this one lets go of the lock, and close once the acts
   * in flight have answered, a tool call or a relay act alike (acts.ts). A
   * connected session keeps its socket until then, so a spawn halfway through
   * still gets its reply.
   */
  const drain = (): void => {
    if (closed || drainingSince !== undefined) return;
    drainingSince = now();
    log(`drain: ${acts.running} call(s) in flight; closing once they answer, or after ${Math.round(drainGraceMs / 1000)} s`);
    server.close();
    const check = (): void => {
      if (drainDecision({ inFlight: acts.running, drainingSince: drainingSince ?? now(), now: now(), graceMs: drainGraceMs }) === 'close') void close();
    };
    drainTimer = setInterval(check, 20);
    drainTimer.unref?.();
    check();
  };

  const sessionInfo = (entry: Attached): SessionInfo => {
    const record = readParent(entry.parentId);
    const service = services.get(entry.parentId);
    const info: SessionInfo = {
      parentId: entry.parentId,
      harness: entry.parent.harness,
      session: entry.parent.session,
      client: entry.client,
      ...(entry.build ? { build: entry.build } : {}),
      protocol: entry.protocol,
      connectedAt: entry.connectedAt,
      ...ownPaneFields(entry.parent),
      liveChildren: record ? record.children.filter((child) => !child.exitedAt).length : 0,
      unread: service ? service.pending().length : 0,
      ...(service?.herdrConnections ? { herdrConnections: service.herdrConnections() } : {}),
    };
    if (entry.parent.childId) info.childId = entry.parent.childId;
    const refused = [...refusedClaims].find(([socket]) => attached.get(socket) === entry)?.[1];
    if (refused) info.refusedClaim = { childId: refused.childId, reason: refused.reason };
    if (entry.parent.paneId) info.paneId = entry.parent.paneId;
    return info;
  };

  /**
   * A report posted without a session, from `bellwether report`. A parent
   * this daemon holds takes it once per receipt; a relay child's report waits
   * in the relay outbox for its parent's daemon to collect.
   */
  const postReport = async (given: ReportInput): Promise<{ text: string; duplicate: boolean }> => {
    const route = routeReport(given);
    // Whether the shell stood in for a missing tool is this daemon's to say, from the sessions connected to it now (issue #193).
    const input: ReportInput = { ...given, ...(given.via === 'shell' ? { toolOffered: offersReport(route.kind === 'relay' ? route.record.childId : route.child.id) } : {}) };
    if (route.kind === 'relay') return { text: await outbox.report(route.record, input.status, input.text, { ...(input.via ? { via: input.via } : {}), ...(input.toolOffered !== undefined ? { toolOffered: input.toolOffered } : {}) }), duplicate: false };
    const { duplicate } = acceptLocalReport(route.parent, route.child, input);
    if (duplicate) log(`report ${input.receipt} for child ${route.child.id} was already accepted, so the copy was dropped`);
    else log(`report${input.receipt ? ` ${input.receipt}` : ''} from child ${route.child.id} accepted for parent ${route.parent.id}`);
    return { text: duplicate ? `Report ${input.receipt} was already received; this copy was dropped.` : `Reported ${input.status} to ${route.parent.id}, as ${route.child.name}.`, duplicate };
  };

  /**
   * parent_report from a child whose parent runs on another machine. A child
   * this daemon holds a parent record for is served locally, by the session's
   * own tool, so it never reaches the relay. A session with no child id
   * answers for the pane a parent on another machine adopted, by the claim
   * that parent left here, as long as it is the session that was adopted.
   */
  const relayCall = async (args: Record<string, unknown>, caller: CallerIdentity, session: string | undefined): Promise<string | undefined> => {
    const adopted = caller.childId ? undefined : adoptedParentOf({ paneId: caller.paneId, session });
    const childId = caller.childId ?? (adopted?.where === 'away' ? adopted.childId : undefined);
    if (!childId || !readRelayRecord(childId) || localParentOf(childId) || freeNow(childId)) return undefined;
    const status = typeof args['status'] === 'string' ? args['status'].trim() : undefined;
    const text = typeof args['text'] === 'string' ? args['text'].trim() : '';
    if (!status || !text) throw new Error('parent_report needs both status and text');
    if (!isReportStatus(status)) throw new Error('parent_report status must be done, needs-input or progress');
    const route = routeReport({ childId, paneId: caller.paneId });
    if (route.kind !== 'relay') return undefined;
    return outbox.report(route.record, status, text, { via: 'tool' });
  };

  /**
   * request_retirement from a child whose record belongs to a parent on
   * another machine, as a moved child's does (issue #227). This daemon holds
   * no registry for it, only the relay record, so the request waits in the
   * relay outbox for the daemon that holds the record, as a report does, and
   * the answer says whose child it is. A child this daemon holds a parent
   * record for is served locally, by the session's own tool.
   */
  const relayRetire = async (args: Record<string, unknown>, caller: CallerIdentity): Promise<string | undefined> => {
    const childId = caller.childId;
    if (!childId || localParentOf(childId) || freeNow(childId)) return undefined;
    const record = readRelayRecord(childId);
    if (!record || record.adopted || record.retiredAt) return undefined;
    // No workflow starts for this session from here until its retirement request is written, or one started in between would outlive it.
    const release = workflowTools.depart(ownerIdsOfSession(record.session, [childId]));
    try {
      const reason = typeof args['reason'] === 'string' && (args['reason'] as string).trim() ? (args['reason'] as string).trim() : undefined;
      const asked = typeof args['worktree'] === 'string' && (args['worktree'] as string).trim() ? (args['worktree'] as string).trim() : undefined;
      // Only this machine can tell that a path is another name for the worktree the child runs in, so it crosses as the directory the record holds (issue #939).
      const worktree = asked && record.cwd && path.isAbsolute(asked) && sameWorktree(asked, record.cwd) ? record.cwd : asked;
      // The child's own children live on this machine, in its own registry: a
      // retirement names what becomes of them here, before the request crosses
      // to the daemon that holds the child's record (the orphan rule). That
      // daemon keeps the record, so this machine reports the outcome with the
      // request and leaves the field for it to write.
      // The workflows it owns run here too, and stop only once every gate passed.
      const running = runningWorkflowsOfSession(homeStore(), record.session, [childId]);
      const workflowRefusal = workflowDepartureRefusal(record.name, running, typeof args['workflows'] === 'string' ? (args['workflows'] as string) : undefined, 'request_retirement');
      if (workflowRefusal) throw new Error(workflowRefusal);
      const own = ownRecordsOf(record.session, [childId]).filter((each) => each.children.length > 0);
      let disposed: { kind: 'freed' | 'adopted'; to?: string; toName?: string; ids: readonly string[] } | undefined;
      if (own.length) {
        const requested = typeof args['children'] === 'string' ? (args['children'] as string) : undefined;
        const ask: DispositionAsk = { retiring: { id: record.childId, name: record.name, ...(record.session ? { session: { kind: 'id' as const, value: record.session } } : {}) }, ...(requested === undefined ? {} : { requested }), own, asker: 'child' };
        const applied = await disposeNow(ask, { log }, log);
        if (applied) {
          const { disposition } = applied;
          disposed = { kind: disposition.kind, ...(disposition.kind === 'adopted' ? { to: disposition.to, toName: disposition.toName } : {}), ids: disposition.childIds };
        }
      }
      await workflowTools.stopOwned(running.map((workflow) => workflow.id), reason ? `its owner retired: ${reason}` : 'its owner retired');
      const answer = [await outbox.retire(record, reason, worktree, disposed), stoppedLine(running), respawnLine(homeStore(), { childId, ...(record.session ? { session: record.session } : {}) })].filter(Boolean).join('\n');
      return answer;
    } finally {
      release();
    }
  };

  /**
   * agent_free from a child whose record belongs to a parent on another
   * machine (protocol 5). This daemon holds only the relay record, so the
   * request waits in the relay outbox for the daemon that holds the record,
   * which runs the freeing. A child naming one of its own children is the
   * tool's to answer.
   */
  const relayFreeSelf = async (args: Record<string, unknown>, caller: CallerIdentity): Promise<string | undefined> => {
    const childId = caller.childId;
    if (!childId || localParentOf(childId) || freeNow(childId)) return undefined;
    const record = readRelayRecord(childId);
    if (!record || record.retiredAt) return undefined;
    const target = typeof args['child'] === 'string' ? (args['child'] as string).trim() : '';
    if (!target) return undefined;
    if (target !== record.parentId && target !== record.childId && target !== record.name) return undefined;
    if (record.adopted && !record.session) throw new FreeRefused(`${record.name} is an adopted session whose harness session herdr has not reported, so nothing would find its peer address after the freeing.`);
    if (record.freed) throw new FreeRefused(`freed: no parent holds ${record.name}, so freeing has no parent to act for. Reach it with peer_send at its address ${record.childId}.`);
    const reason = typeof args['reason'] === 'string' && (args['reason'] as string).trim() ? (args['reason'] as string).trim() : undefined;
    return outbox.free(record, reason);
  };

  /**
   * agent_teleport with no child, from a child whose record belongs to a
   * parent on another machine (issue #226). As with a retirement, this daemon
   * holds only the relay record, so the request waits in the relay outbox for
   * the daemon that holds the record, which answers it. A child this daemon
   * holds a parent record for teleports itself through its own session's tool.
   */
  const relayTeleport = async (args: Record<string, unknown>, caller: CallerIdentity): Promise<string | undefined> => {
    const childId = caller.childId;
    if (!childId || localParentOf(childId) || freeNow(childId)) return undefined;
    if (typeof args['child'] === 'string' && args['child'].trim()) return undefined;
    const record = readRelayRecord(childId);
    if (!record || record.retiredAt) return undefined;
    // An adopted session asks for its own teleport as any child does. Its
    // parent's daemon closes the pane Bellwether did not open only behind the
    // checks in adopted-pane.ts, or stalls the request with the reason
    // (issue #858).
    const field = (name: string): string | undefined => (typeof args[name] === 'string' && (args[name] as string).trim() ? (args[name] as string).trim() : undefined);
    const machine = field('machine');
    const cwd = field('cwd');
    const reason = field('reason');
    return outbox.teleport(record, { ...(machine ? { machine } : {}), ...(cwd ? { cwd } : {}), ...(reason ? { reason } : {}) });
  };

  /**
   * agent_restart with no target, from a child whose record belongs to a
   * parent on another machine (issue #880). This daemon holds only the relay
   * record, so the request waits in the relay outbox for the daemon that holds
   * the record, which answers it. A child this daemon holds a parent record
   * for, or a call that names a target, restarts through its own session's tool.
   */
  const relayRestart = async (args: Record<string, unknown>, caller: CallerIdentity, hello?: ParentHello): Promise<string | undefined> => {
    const childId = caller.childId;
    if (!childId || localParentOf(childId) || freeNow(childId)) return undefined;
    if (restartNamed(args).target) return undefined;
    const record = readRelayRecord(childId);
    if (!record || record.retiredAt) return undefined;
    // The same checks the tool makes, so a bad argument is refused before anything is kept.
    const channels = checkChannelChange(args['add_channels'], args['remove_channels']);
    const argChange = checkArgChange(args['add_args'], args['remove_args']);
    // The child's own command line, as its adapter reported it here, so the
    // parent's daemon finds a flag to remove on what it runs with now
    // (issue #884). Its own record on this machine keeps what its hello wrote.
    const ownRecord = hello ? readParent(parentIdOf(hello)) : undefined;
    const argv = ownRecord?.argv;
    const chosen = args['nudge'] !== undefined || args['nudge_text'] !== undefined;
    const nudge = checkNudge(args['nudge'], args['nudge_text']);
    if (args['reads'] !== undefined) throw new RestartRefused('reads changes what a child reads, which a child on another machine cannot ask for itself: ask its parent to run agent_restart with reads. Nothing was restarted.');
    const field = (name: string): string | undefined => (typeof args[name] === 'string' && (args[name] as string).trim() ? (args[name] as string).trim() : undefined);
    const via = field('via');
    const model = field('model');
    const keyFile = field('key_file');
    const provider = field('provider');
    const ask: SelfRestartAsk = {
      ...(via ? { via } : {}),
      ...(model ? { model } : {}),
      ...(keyFile ? { keyFile } : {}),
      ...(provider ? { provider } : {}),
      ...(channels?.add ? { addChannels: channels.add } : {}),
      ...(channels?.remove ? { removeChannels: channels.remove } : {}),
      ...(argChange?.add ? { addArgs: argChange.add } : {}),
      ...(argChange?.remove ? { removeArgs: argChange.remove } : {}),
      ...(argv?.length ? { argv } : {}),
      ...(chosen ? { nudge } : {}),
    };
    return outbox.restart(record, ask);
  };

  /**
   * agent_compact with no target, from a child whose record belongs to a
   * parent on another machine: the request waits in the relay outbox for the
   * daemon that holds the record, as a self-restart does.
   */
  const relayCompact = async (args: Record<string, unknown>, caller: CallerIdentity): Promise<string | undefined> => {
    const childId = caller.childId;
    if (!childId || localParentOf(childId) || freeNow(childId)) return undefined;
    if (typeof args['target'] === 'string' && (args['target'] as string).trim()) return undefined;
    if (typeof args['child'] === 'string' && (args['child'] as string).trim()) return undefined;
    const record = readRelayRecord(childId);
    if (!record || record.retiredAt) return undefined;
    const instructions = checkInstructions(args['instructions']);
    const nudge = checkCompactNudge(args['nudge'], args['nudge_text']);
    requireTypedFits(record.kind, instructions);
    return outbox.compact(record, { ...(instructions ? { instructions } : {}), nudge });
  };

  /**
   * peer_send from a freed child on this machine to a former parent on
   * another (issue #262). This machine never dials that one, so the message
   * waits in the relay outbox under the parent's registry id, as a report
   * did, with the pair's token. A message to anyone else is the tool's.
   *
   * `agent_send` takes the same route for the same reason: a message is not
   * an act of a parent, so a freed child names its former parent with the
   * tool it knows. A live child of that name takes the call instead, because
   * a caller who names its child means the child.
   */
  const relayPeerSend = async (args: Record<string, unknown>, caller: CallerIdentity, hello: ParentHello | undefined, tool: string = PEER_SEND_TOOL): Promise<string | undefined> => {
    // The adapter can name this session by an adoption's child id, while its book is kept under its own child id (issue #337).
    const own = hello ? readParent(parentIdOf(hello)) : undefined;
    const held = ownedPeerBook(sessionAddresses(own, caller.childId, own?.id));
    const book = held?.book.freed ? held.book : undefined;
    const to = typeof args[tool === 'agent_send' ? 'child' : 'to'] === 'string' ? (args[tool === 'agent_send' ? 'child' : 'to'] as string).trim() : '';
    if (tool === 'agent_send' && own && childNamedLive(own, to)) return undefined;
    // A session on another machine linked with this one, and that machine dials this one, so the message waits in this machine's relay outbox for its daemon (issue #686).
    const linked = tool === PEER_SEND_TOOL ? peerBookHolding(sessionAddresses(own, caller.childId, own?.id), to) : undefined;
    if (linked && linked.entry.relation === 'peer' && !linked.entry.host && linked.entry.registryId) {
      const text = typeof args['text'] === 'string' ? args['text'].trim() : '';
      if (!text) throw new Error('peer_send needs both to and text');
      const id = `m-${crypto.randomBytes(4).toString('hex')}`;
      return outbox.peer({ childId: linked.address }, linked.entry.registryId, { to: linked.entry.address, token: linked.entry.token, id, name: linked.book.name, kind: (own ? sessionOf(own)?.harness : undefined) ?? 'agent' }, text, linked.entry.name);
    }
    const entry = findPeer(book, to);
    if (!book || !entry || entry.relation !== 'former-parent' || entry.host || !entry.registryId) return undefined;
    const record = readRelayRecord(book.address);
    if (!record) return undefined;
    const body = typeof args['text'] === 'string' ? args['text'].trim() : '';
    if (!body) throw new Error(`${tool === 'agent_send' ? 'agent_send' : 'peer_send'} needs both ${tool === 'agent_send' ? 'child' : 'to'} and text`);
    const id = `m-${crypto.randomBytes(4).toString('hex')}`;
    const sent = await outbox.peer(record, entry.registryId, { to: entry.address, token: entry.token, id, name: book.name, kind: book.freed?.kind ?? record.kind }, body, entry.name);
    // The reply opens by saying what the target is, so nobody reads a peer's message as a child's (issue #262).
    return tool === 'agent_send' ? `${peerNotChild(entry)} Sent as a peer message: ${sent}` : sent;
  };

  /**
   * secret_request from a child whose record belongs to a parent on another
   * machine (issue #209). This daemon holds only the relay record, so the
   * request waits in the relay outbox for the daemon that holds the record, as
   * a retirement does, and only names, purposes and public keys cross.
   */
  /**
   * agent_request_depth from a child whose record belongs to another machine
   * (issue #610): the request waits in the outbox for that machine's daemon,
   * which writes it on the child's record and puts it in the parent's spool.
   */
  const relayDepthRequest = (args: Record<string, unknown>, caller: CallerIdentity): string | undefined => {
    const childId = caller.childId;
    if (!childId || localParentOf(childId) || freeNow(childId)) return undefined;
    const record = readRelayRecord(childId);
    if (!record || record.adopted || record.retiredAt) return undefined;
    const session = recordOfChild(childId);
    const levels = typeof args['levels'] === 'number' ? args['levels'] : Number.NaN;
    const asked = farDepthRequest(session, levels, typeof args['reason'] === 'string' ? args['reason'] : '');
    if ('answer' in asked) return asked.answer;
    return farDepthAsked(asked.ask, session?.maxDepth ?? asked.ask.ceiling - asked.ask.levels, outbox.depthRequest(record, asked.ask));
  };

  const relaySecretRequest = async (args: Record<string, unknown>, caller: CallerIdentity): Promise<string | undefined> => {
    const childId = caller.childId;
    if (!childId || localParentOf(childId) || freeNow(childId)) return undefined;
    const record = readRelayRecord(childId);
    if (!record || record.adopted || record.retiredAt) return undefined;
    const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
    const purpose = typeof args['purpose'] === 'string' ? args['purpose'] : '';
    const refused = nameRefusal(name) ?? purposeRefusal(purpose) ?? ttlRefusal(args['ttl_minutes']);
    if (refused) throw new Error(refused);
    const publicKey = args['publicKey'];
    const problem = checkPublicKey(publicKey);
    if (problem) throw new Error(`the recipient key this adapter sent cannot be used: ${problem}. Nothing was recorded.`);
    const jwk = publicKey as JsonWebKey;
    const kid = typeof args['kid'] === 'string' ? args['kid'].trim() : '';
    if (!kid || (await keyId(jwk)) !== kid) throw new Error(`the request's kid ${kid || '(none)'} is not the thumbprint of the key it carries. Nothing was recorded.`);
    const request = newSecretRequestId();
    return outbox.secretRequest(record, { request, name, purpose, kid, publicKey: jwk, ...(caller.instance ? { instance: caller.instance } : {}), ...(typeof args['ttl_minutes'] === 'number' ? { ttlMinutes: args['ttl_minutes'] as number } : {}) });
  };

  /** secret_taken from a child whose record belongs to another machine: the outcome waits in the outbox for that machine's daemon. */
  const relaySecretTaken = (args: Record<string, unknown>, caller: CallerIdentity): string | undefined => {
    const childId = caller.childId;
    if (!childId || localParentOf(childId) || freeNow(childId)) return undefined;
    const record = readRelayRecord(childId);
    if (!record || record.retiredAt) return undefined;
    const request = typeof args['request'] === 'string' ? args['request'].trim() : '';
    if (!request) return undefined;
    const field = (key: string): string | undefined => (typeof args[key] === 'string' && (args[key] as string).trim() ? (args[key] as string).trim() : undefined);
    const taken = { request, ...(field('kid') ? { kid: field('kid') as string } : {}), ...(field('path') ? { path: field('path') as string } : {}), ...(field('failed') ? { failed: field('failed') as string } : {}) };
    updateRelayRecord(childId, (kept) => {
      kept.secretGrants = (kept.secretGrants ?? []).filter((entry) => entry.request !== request);
    });
    outbox.secretTaken(record, taken);
    return taken.failed ? `Recorded that request ${request} could not be opened: ${taken.failed}` : `Recorded that request ${request} was opened${taken.path ? ` at ${taken.path}` : ''}.`;
  };

  /**
   * secret_dropped from a child whose record belongs to another machine: the
   * answer waits in the relay outbox for the daemon that keeps the record,
   * which closes the grant only on `dropped` (issue #321).
   */
  const relaySecretDropped = (args: Record<string, unknown>, caller: CallerIdentity): string | undefined => {
    const childId = caller.childId;
    if (!childId || localParentOf(childId) || freeNow(childId)) return undefined;
    const record = readRelayRecord(childId);
    if (!record || record.retiredAt) return undefined;
    const request = typeof args['request'] === 'string' ? args['request'].trim() : '';
    if (!request) return undefined;
    const outcome = args['outcome'] === 'failed' ? 'failed' : 'dropped';
    const reason = typeof args['reason'] === 'string' && args['reason'].trim() ? (args['reason'] as string).trim() : undefined;
    // A revocation this machine is answering right now takes it directly; the
    // relay reply carries the outcome, so the parent's record closes on it.
    if (secretTransport.answerDropped(caller, { request, outcome, ...(reason ? { reason } : {}) })) return 'The waiting revocation takes that answer.';
    outbox.secretDropped(record, { request, outcome, ...(reason ? { reason } : {}) });
    return 'The answer goes to the machine that keeps your record, which closes the grant there.';
  };

  /**
   * A freed child's message that crossed from its machine (issue #262). The
   * record this daemon keeps for the pair must hold the token it carries, and
   * name that machine, before the message reaches the session's spool once.
   */
  const acceptPeer = (host: string, report: RelayReport, peer: NonNullable<RelayReport['peer']>): { refused?: string } => {
    const parent = readParent(report.parentId);
    if (!parent || !sessionAddresses(parent).includes(peer.to)) return { refused: `this machine holds no session ${peer.to} under registry ${report.parentId}` };
    // A target there answered a link request a session here made of it (issue #836).
    if (peer.answer) return acceptPeerAnswer(host, report, { ...peer, answer: peer.answer });
    let entry;
    try {
      entry = verifyPeer(peer.to, report.childId, peer.token);
    } catch (error) {
      return { refused: (error as Error).message };
    }
    // A freed child there, or a session there this one linked with agent_peer (issue #686): either way this machine dials that one.
    if ((entry.relation !== 'freed-child' && entry.relation !== 'peer') || !links.sameMachine(entry.host ?? LOCAL_HOST, host)) return { refused: `${peer.to} holds ${report.childId} as a peer on ${links.nameConflict(entry.host ?? LOCAL_HOST, host)}` };
    if (spoolHasReceipt(report.parentId, report.receipt)) return {};
    writeReport({ parentId: report.parentId, childId: report.childId, childName: peer.name, status: 'progress', text: report.text, receipt: report.receipt, peer: { from: report.childId, name: peer.name, kind: peer.kind, id: peer.id } });
    log(`peer message ${peer.id} from ${entry.relation === 'peer' ? 'linked peer' : 'freed child'} ${report.childId} on machine ${host} accepted for ${report.parentId}`);
    return {};
  };

  /**
   * A target's answer to a link request that a session here made of it on
   * another machine (issue #836). The session's book must keep that request,
   * and the answer reaches the session's spool once, as a notice with no
   * address to reply to when the target declined.
   */
  const acceptPeerAnswer = (host: string, report: RelayReport, peer: NonNullable<RelayReport['peer']> & { answer: 'accepted' | 'declined' }): { refused?: string } => {
    const checked = checkFarAnswer(peer.to, { address: report.childId, name: peer.name, kind: peer.kind }, { token: peer.token, answer: peer.answer, at: peer.at ?? report.at, ...(peer.askedAt ? { askedAt: peer.askedAt } : {}) }, (named) => links.sameMachine(named, host));
    if ('refused' in checked) return { refused: checked.refused };
    if ('taken' in checked) return {};
    // The notice goes first, under its receipt, so a crash before the write leaves a second delivery to apply it, and none to tell twice.
    if (!spoolHasReceipt(report.parentId, report.receipt)) writeReport({ parentId: report.parentId, childId: report.childId, childName: peer.name, status: 'progress', text: report.text, receipt: report.receipt, peer: { from: report.childId, name: peer.name, kind: peer.kind, id: peer.id, about: 'link-answer' } });
    checked.apply();
    log(`peer: ${peer.name} (${report.childId}) on machine ${host} ${peer.answer} the link request of ${peer.to}`);
    links.sync();
    return {};
  };

  /**
   * A teleport request that crossed from the machine a child runs on. It goes
   * on the child's record here, and the parent's connected service waits for
   * the child's turn to end on that machine and teleports it. With no service
   * of that parent connected, the next one that starts arms it. A refusal
   * writes nothing and goes back as the answer.
   */
  const acceptTeleport = async (host: string, parentId: string, childId: string, request: { machine?: string; cwd?: string; reason?: string }): Promise<{ answer: string }> => {
    try {
      // The route the child runs on resolves on the machine it will cross to, as a spawn's does.
      const answer = await acceptTeleportFromAfar(parentId, childId, request, () => knownHosts(), undefined, (destination, ask) => remote.route(destination, ask));
      log(`teleport of child ${childId} requested from machine ${host} for parent ${parentId}`);
      services.get(parentId)?.teleport?.(childId);
      return { answer };
    } catch (error) {
      if (!(error instanceof TeleportRefusedError) && !(error instanceof Error)) throw error;
      log(`teleport of child ${childId} from machine ${host} refused: ${(error as Error).message}`);
      return { answer: (error as Error).message };
    }
  };

  /**
   * A restart request that crossed from the machine a child runs on (issue
   * #880). It goes on the child's record here, and the parent's connected
   * service waits for the child's turn to end on that machine and restarts it
   * there. With no service of that parent connected, the next one that starts
   * arms it. A refusal writes nothing and goes back as the answer.
   */
  const acceptRestart = async (host: string, parentId: string, childId: string, request: SelfRestartAsk, receipt: string): Promise<{ answer: string }> => {
    try {
      const answer = await acceptRestartFromAfar(parentId, childId, request, receipt, { log, ...(services.get(parentId)?.restartHooks?.() ?? {}) });
      log(`restart of child ${childId} requested from machine ${host} for parent ${parentId}`);
      services.get(parentId)?.restart?.(childId);
      return { answer };
    } catch (error) {
      log(`restart of child ${childId} from machine ${host} refused: ${(error as Error).message}`);
      return { answer: (error as Error).message };
    }
  };

  /**
   * A compaction request that crossed from the machine a child runs on. It
   * goes on the child's record here, and the parent's connected service waits
   * for the child's turn to end on that machine and then asks that machine to
   * compact it. With no service of that parent connected, the next one that
   * starts arms it. A refusal writes nothing and goes back as the answer.
   */
  const acceptCompact = async (host: string, parentId: string, childId: string, request: SelfCompactAsk, receipt: string): Promise<{ answer: string }> => {
    try {
      const answer = acceptCompactFromAfar(parentId, childId, request, receipt, { log });
      log(`compaction of child ${childId} requested from machine ${host} for parent ${parentId}`);
      services.get(parentId)?.compact?.(childId);
      return { answer };
    } catch (error) {
      log(`compaction of child ${childId} from machine ${host} refused: ${(error as Error).message}`);
      return { answer: (error as Error).message };
    }
  };

  /**
   * A retirement request that crossed from the machine a child runs on. The
   * request settles on the child's record here, and a child that has already
   * exited is cleaned up at once by its parent's service, or by the next
   * service start when no session of that parent is connected. A refusal
   * writes nothing and goes back as the answer, so the far end drops it.
   */
  /**
   * The far side of relay-retire (issue #242). A repeat of a request still
   * waiting in the relay outbox gets its kept answer, and a repeat that
   * arrives while the first runs joins it, so the checks and the removal run
   * once per request.
   */
  const retiring = new Map<string, Promise<RelayRetireAnswer>>();
  const retireHere = (request: { parentId: string; childId: string; dir: string; requestId: string }): Promise<RelayRetireAnswer> => {
    const kept = outbox.keptRetireAnswer(request.requestId);
    if (kept) return Promise.resolve(kept);
    const running = retiring.get(request.requestId);
    if (running) return running;
    const job = retireForRelay(request, { ops: retireOps })
      .catch((error: unknown): RelayRetireAnswer => ({ outcome: 'refused', reason: `the retirement there failed before it removed anything: ${(error as Error).message}` }))
      .then((answer) => {
        log(`relay-retire of ${request.dir} for child ${request.childId} of ${request.parentId}: ${answer.outcome}${answer.outcome === 'refused' ? `: ${answer.reason}` : ''}`);
        outbox.retireAnswer(request.parentId, request.childId, request.requestId, answer);
        return answer;
      })
      .finally(() => retiring.delete(request.requestId));
    retiring.set(request.requestId, job);
    return job;
  };

  /**
   * A child on another machine asked to be freed, at its own request (protocol
   * 5). This daemon holds the record, so it runs the same freeing the child
   * would have reached on its own machine: both books, the history, and the
   * one notice each side gets.
   */
  const acceptFree = async (host: string, parentId: string, childId: string, reason: string | undefined): Promise<{ answer: string }> => {
    try {
      const answer = await freeSelfFromParent(freeHooksFor(parentId), childId, reason ? { reason } : {});
      log(`freeing of child ${childId} from machine ${host} recorded for parent ${parentId}, at the child's own request`);
      links.sync();
      pushTools();
      return { answer };
    } catch (error) {
      if (!(error instanceof FreeRefused)) throw error;
      log(`freeing of child ${childId} from machine ${host} refused: ${error.message}`);
      return { answer: `The daemon that holds your record refused the freeing: ${error.message}` };
    }
  };

  const acceptRetire = async (host: string, parentId: string, childId: string, reason: string | undefined, worktree: string | undefined, children: { kind: 'freed' | 'adopted'; to?: string; toName?: string; ids: readonly string[] } | undefined): Promise<{ answer: string }> => {
    try {
      const answer = await requestRetirementFromAfar(parentId, childId, host, retireOps, reason, worktree, children);
      log(`retirement of child ${childId} requested from machine ${host} for parent ${parentId}`);
      const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
      if (child?.exitedAt && retirementPending(child)) void acts.acting(() => services.get(parentId)?.retire?.(childId)).catch((error: Error) => log(`retirement of child ${childId} failed: ${error.message}`));
      return { answer };
    } catch (error) {
      if (!(error instanceof RetireRefused)) throw error;
      log(`retirement of child ${childId} from machine ${host} refused: ${error.message}`);
      return { answer: error.message };
    }
  };

  /**
   * A report a child's machine handed over a relay connection. It must name a
   * parent this daemon holds and a child of that parent on that very machine;
   * anything else is refused, which the far end keeps and does not resend. A
   * machine is compared by identity, never by spelling: the link names it by
   * one of herdr's names and the record by another (issue #396). A report for
   * a session this machine only keeps as a tombstone gets no answer at all:
   * the machine that serves the session now answers it (issue #819).
   */
  const acceptRelayed = (host: string, report: RelayReport): { refused?: string; answer?: string; ignored?: string; owner?: boolean } | Promise<{ answer: string }> => {
    // Whether this machine serves the parent: a live record here, which is what lets its refusal end the child's call (issue #819).
    const serves = ((): boolean => {
      const record = readParent(report.parentId);
      return record !== undefined && record.releasedAt === undefined;
    })();
    // Not a report: a freed child's message to its former parent.
    if (report.peer) {
      const peerAnswer = acceptPeer(host, report, report.peer);
      return peerAnswer.refused ? { ...peerAnswer, owner: serves } : peerAnswer;
    }
    let route: ReportRoute;
    try {
      route = routeReport({ parentId: report.parentId, childId: report.childId });
    } catch (error) {
      if (!(error instanceof ParentMovedAway)) throw error;
      log(`relay: report ${report.receipt} from child ${report.childId} was left for the daemon that serves parent ${report.parentId}: ${error.message}`);
      return { ignored: error.message };
    }
    if (route.kind !== 'local') {
      // A relay record here for the parent's tombstone sends nothing either: the machine that serves the session takes it (issue #819).
      const named = readParent(report.parentId);
      if (named?.releasedAt) return { ignored: `the session ${report.parentId} moved to machine ${named.releasedTo ?? 'another machine'}, and this machine keeps only the record it left` };
      return { refused: `this machine holds no parent ${report.parentId} with child ${report.childId}`, owner: serves };
    }
    // A report the child left on any machine it moved away from still counts (issue #241).
    const current = hostOf(route.child);
    const away = departuresOf(route.child).find((left) => links.sameMachine(left.host, host));
    if (!links.sameMachine(current, host) && !away) return { refused: `child ${report.childId} runs on ${links.nameConflict(current, host)}`, owner: serves };
    // The spelling the record keeps, so that what this daemon writes back names the machine as the rest of the record does.
    const place = links.sameMachine(current, host) ? current : (away?.host ?? host);
    // Not a report: the child asks from that machine to be freed, at its own request.
    if (report.free) return acceptFree(place, route.parent.id, route.child.id, report.free.reason);
    // Not a report: the child asks from that machine to be retired.
    if (report.retire) return acceptRetire(place, route.parent.id, route.child.id, report.retire.reason, report.retire.worktree, report.retire.children);
    // Not a report: the child asks from that machine to be teleported.
    if (report.teleport) return acceptTeleport(place, route.parent.id, route.child.id, report.teleport);
    // Not a report: the child asks from that machine to be restarted.
    if (report.restart) return acceptRestart(place, route.parent.id, route.child.id, report.restart, report.receipt);
    // Not a report: the child asks from that machine to be compacted.
    if (report.compact) return acceptCompact(place, route.parent.id, route.child.id, report.compact, report.receipt);
    if (report.retireAnswer) {
      // Not a report: the answer of a far retirement this daemon asked for there, kept after a lost connection (issue #242).
      log(learnRelayRetire(route.parent.id, route.child.id, place, report.retireAnswer.requestId, report.retireAnswer.answer, log));
      return {};
    }
    if (report.restartAnswer) {
      // Not a report: the answer of a restart this daemon asked for there, kept after a lost connection.
      log(learnRelayRestart(route.parent.id, route.child.id, place, report.restartAnswer.requestId, report.restartAnswer.answer, { log }));
      return {};
    }
    if (report.messageRead) {
      // Not a report: the child's model read a message this daemon sent over the relay.
      let readAt: string | undefined;
      updateChild(route.parent.id, route.child.id, (child) => {
        readAt = recordRead(child, report.messageRead!, report.at);
      });
      if (readAt) messageRead(report.messageRead, readAt);
      log(`message ${report.messageRead} reached the model of child ${report.childId} on machine ${host}`);
      return {};
    }
    if (report.secretRequest) {
      // Not a report: a child on that machine asks for a value, and this daemon holds its record (issue #209).
      const outcome = acceptSecretRequestFromAfar(route.parent.id, route.child.id, place, report.secretRequest);
      if (outcome.refused) return { refused: outcome.refused, owner: serves };
      log(`secret request ${report.secretRequest.request} from child ${report.childId} on machine ${host} recorded for parent ${route.parent.id}`);
      return { answer: outcome.answer };
    }
    if (report.depthRequest) {
      // Not a report: a child on that machine asks for more depth, and this daemon holds its record (issue #610).
      acceptDepthRequestFromAfar(route.parent.id, route.child.id, report.depthRequest, host);
      log(`depth request ${report.depthRequest.request} from child ${report.childId} on machine ${host} recorded for parent ${route.parent.id}`);
      return {};
    }
    if (report.secretDropped) {
      // Not a report: whether the child's adapter deleted a revoked value (issue #321).
      if (report.secretDropped.outcome === 'dropped') {
        confirmRevoke(route.parent.id, route.child.id, report.secretDropped.request, now());
      } else {
        const grant = secretLedger(route.child).grants.find((entry) => entry.request === report.secretDropped?.request);
        requestRevoke(route.parent.id, route.child.id, report.secretDropped.request, grant?.reason ?? 'revoked by the parent', report.secretDropped.reason ?? 'the adapter could not delete the file', now());
      }
      log(`secret ${report.secretDropped.request} of child ${report.childId} on machine ${host}: ${report.secretDropped.outcome}${report.secretDropped.reason ? `: ${report.secretDropped.reason}` : ''}`);
      return {};
    }
    if (report.secretEnded) {
      // Not a report: a new adapter process of the child said hello on its
      // machine, so the keys and files of the earlier one are gone (issue #320).
      const ended = endHeldByEarlierInstance(route.parent.id, route.child.id, report.secretEnded.now, now());
      if (ended) log(`secret requests and grants of child ${route.child.id} on machine ${host} ended: the process ${report.secretEnded.earlier ?? '(unnamed)'} went away, and ${report.secretEnded.now} said hello`);
      return {};
    }
    if (report.secretTaken) {
      // Not a report: what the child's adapter did with a grant this daemon sent.
      learnSecretTaken(route.parent.id, route.child.id, report.secretTaken, now());
      log(`secret ${report.secretTaken.request} of child ${report.childId} on machine ${host}: ${report.secretTaken.failed ? `failed: ${report.secretTaken.failed}` : `opened at ${report.secretTaken.path ?? 'an unstated path'}`}`);
      return {};
    }
    const { duplicate } = acceptLocalReport(route.parent, route.child, { parentId: report.parentId, childId: report.childId, receipt: report.receipt, status: report.status, text: report.text, ...(report.via ? { via: report.via } : {}), ...(report.toolOffered !== undefined ? { toolOffered: report.toolOffered } : {}), ...(report.verdict ? { verdict: report.verdict } : {}) });
    if (duplicate) log(`report ${report.receipt} for child ${report.childId} from machine ${host} was already accepted, so the copy was dropped`);
    else log(`report ${report.receipt} from child ${report.childId} on machine ${host} accepted for parent ${report.parentId}`);
    return {};
  };

  /**
   * A report another machine's daemon handed over a link it holds here,
   * because the parent's daemon never dials that machine (issue #310). The
   * sending daemon's outbox holds only reports of children that run on it, and
   * SSH authenticated the link, so this daemon routes the report as one from
   * the machine the child's record names. A parent or child this daemon does
   * not hold is not its to take, and the sender keeps the report.
   */
  const acceptForwarded = async (origin: string | undefined, report: RelayReport): Promise<RelayForwardAnswer> => {
    let route: ReportRoute;
    try {
      route = routeReport({ parentId: report.parentId, childId: report.childId });
    } catch (error) {
      // A tombstone is not this machine's to take, and `unknown` lets another link of the sender carry it (issue #819).
      if (error instanceof ParentMovedAway) return { unknown: true };
      throw error;
    }
    if (route.kind !== 'local' || route.child.retiredAt) return { unknown: true };
    const answer = await acceptRelayed(hostOf(route.child), report);
    if ('refused' in answer && answer.refused) return { refused: answer.refused };
    log(`relay: report ${report.receipt} from child ${report.childId} for parent ${report.parentId} forwarded by ${origin ?? 'another machine'}`);
    return { accepted: true, ...('answer' in answer && answer.answer ? { answer: answer.answer } : {}) };
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    let session: Session | undefined;
    let relaySubscription: (() => void) | undefined;
    /** How many requests this connection sent, so observing is first or not at all. */
    let requests = 0;

    const reply = (value: DaemonReply): void => {
      if (socket.writable) socket.write(formatReply(value));
    };

    socket.on('data', (chunk: string) => {
      if (closed) return;
      lastActivity = now();
      buffer += chunk;
      if (buffer.length > MAX_DAEMON_FRAME_BYTES) {
        reply({ type: 'error', code: 'frame_too_large', message: 'the frame exceeds the daemon limit' });
        socket.destroy();
        return;
      }
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        void handle(line);
        index = buffer.indexOf('\n');
      }
    });

    const handle = async (line: string): Promise<void> => {
      if (!line.trim()) return;
      requests += 1;
      let request;
      try {
        request = parseRequest(line);
      } catch (error) {
        const fault = error as ProtocolError;
        // A request this daemon cannot parse is that request's refusal, not the
        // connection's end. The line's own id, when it carries one, settles the
        // one request, so the peer keeps the link that every report rides (issue #318).
        const id = namedRequestId(line);
        // A hello this daemon refuses comes from an adapter older than it: the
        // refusal says what restores the channel, and the child's parent hears
        // of it once the grace passes with no other connection that offers
        // parent_report (issue #552).
        const refused = fault.code === 'invalid_hello' ? refusedHelloChild(line) : undefined;
        const message = fault.code === 'invalid_hello' ? `${fault.message}${refusedHelloRemedy(BELLWETHER_VERSION, refused)}` : fault.message;
        if (refused) {
          refusedHellos.set(refused, `its adapter's hello was refused at ${new Date(now()).toISOString()} (${fault.message}), because that adapter predates this daemon, Bellwether ${BELLWETHER_VERSION}`);
          judgeMuteLater(refused);
        }
        reply({ type: 'error', ...(id ? { id } : {}), code: fault.code, message, ...(fault.code === 'protocol_mismatch' ? servedRange : {}) });
        return;
      }
      const parsed = request;
      if (REQUEST_DUTY[parsed.type] === 'act') await acts.acting(() => serve(parsed));
      else await serve(parsed);
    };

    /** Answer one request. An act is counted until this returns, so a branch awaits the work it starts and writes its answer before it returns. */
    const serve = async (request: DaemonRequest): Promise<void> => {
      // An observer reads the fleet and never drives it (issue #332). The
      // refusal comes before every branch below, so no request that acts can
      // reach a tool, a relay, a report or a resume from this connection. The
      // connection ends here, and only `bye` is answered.
      const observing = observers.get(socket);
      if (observing) {
        if (request.type === 'bye') {
          observers.delete(socket);
          log(`observer ${observing.name}: left`);
          socket.end();
          return;
        }
        const id = 'id' in request && typeof request.id === 'string' ? request.id : undefined;
        reply({ type: 'error', ...(id ? { id } : {}), code: 'observer_cannot_act', message: `observer ${observing.name} watches the fleet and cannot act on it: this connection takes only the topology, and every other request is refused. Run the tool in a session instead.` });
        return;
      }
      // An attached plugin speaks its own frames and nothing else: it cannot call a
      // tool, say hello as a session or reach the relay (docs/design/watch-plugins.md).
      const attachedHere = pluginSockets.get(socket);
      if (attachedHere) {
        if (request.type === 'bye') {
          socket.end();
          return;
        }
        if (request.type === 'heartbeat') return;
        if (request.type === 'tool-result') {
          bus?.result(attachedHere.name, request);
          return;
        }
        if (request.type === 'plugin-tools') {
          try {
            const names = (bus as PluginBus).declare(attachedHere.name, request.tools);
            reply({ type: 'plugin-ready', name: attachedHere.name, tools: names });
          } catch (error) {
            reply({ type: 'error', code: 'plugin_tools_refused', message: (error as Error).message });
          }
          return;
        }
        if (request.type === 'resume-request') {
          // A granted attached plugin may ask, for a session its grant's visibility includes.
          const grant = homeStore().plugin(attachedHere.name);
          const requester: Requester = { plugin: attachedHere.name, mayResume: Boolean(grant), sees: (owner) => Boolean(grant && visibleTo(grant, owner)) };
          const answer = (result: ResumeAnswer): void => reply({ type: 'resume-result', key: request.key, ...result });
          answer(await (resumeService as ResumeService).request(request, requester, answer));
          return;
        }
        if (request.type === 'message') {
          const answer = (bus as PluginBus).message(attachedHere.name, request);
          reply({ type: 'message-result', id: request.id, ...answer });
          return;
        }
        const id = 'id' in request && typeof request.id === 'string' ? request.id : undefined;
        reply({ type: 'error', ...(id ? { id } : {}), code: 'plugin_cannot_act', message: `plugin ${attachedHere.name} speaks only its own frames on this connection: plugin-tools, message, resume-request, tool-result, heartbeat and bye` });
        return;
      }
      if (request.type === 'plugin-hello') {
        // Only the first request on a connection says hello as a plugin, as an observer's must.
        if (requests > 1 || session || relaySockets.has(socket)) {
          reply({ type: 'error', code: 'plugin_hello_first', message: 'a plugin-hello must be the first request on its connection' });
          socket.end();
          return;
        }
        const connection: PluginConnection = {
          send: (frame) => {
            if (socket.writable) socket.write(`${JSON.stringify(frame)}\n`);
          },
          close: () => socket.end(),
        };
        const answer = (bus as PluginBus).hello(connection, request);
        if (!answer.ok) {
          log(`plugin ${request.name}: refused: ${answer.reason}`);
          reply({ type: 'error', code: 'plugin_refused', message: answer.reason });
          socket.end();
          return;
        }
        pluginSockets.set(socket, { name: request.name, connection });
        reply({ type: 'plugin-ready', name: request.name, protocol: 'plugin/1', tools: Object.keys(answer.record.declaredTools).map((tool) => pluginToolName(answer.record, tool)) });
        return;
      }
      if (request.type === 'plugin-tools' || request.type === 'tool-result' || request.type === 'message' || request.type === 'heartbeat' || request.type === 'resume-request') {
        reply({ type: 'error', code: 'not_a_plugin', message: `${request.type} comes from an attached plugin, after its plugin-hello` });
        return;
      }
      if (request.type === 'plugin-grant') {
        // `bellwether plugin grant`: a person's grant, with the token's hash only.
        try {
          const taken = new Set([...attachedNamespaces(homeStore(), request.name), ...(bus as PluginBus).supervisedNamespaces()]);
          const record = grantPlugin(homeStore(), { name: request.name, visibility: request.visibility, tokenSha256: request.tokenSha256, ...(request.alias ? { alias: request.alias } : {}), ...(request.owner ? { owner: request.owner } : {}), ...(request.sessions ? { sessions: request.sessions } : {}), ...(request.feedback ? { feedback: true } : {}) }, taken, now());
          // A grant that replaced another ends the connection the old token opened.
          bus?.revoked(record.name);
          log(`plugin ${record.name}: granted, visibility ${record.visibility}`);
          reply({ type: 'result', id: request.id, text: JSON.stringify({ name: record.name, visibility: record.visibility }) });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'plugin-revoke') {
        const existed = removePluginGrant(homeStore(), request.name);
        if (existed) bus?.revoked(request.name);
        log(`plugin ${request.name}: ${existed ? 'revoked' : 'no grant to revoke'}`);
        reply({ type: 'result', ...(existed ? { text: 'revoked' } : { error: `this machine has no grant for plugin ${request.name}; \`bellwether plugin list\` names them` }), id: request.id });
        return;
      }
      if (request.type === 'observe') {
        // Only the first request on a connection observes, so a session that
        // said hello, a relay bridge or a report cannot turn into one later.
        if (requests > 1 || session || relaySockets.has(socket)) {
          reply({ type: 'error', code: 'observe_first', message: 'an observe request must be the first request on its connection' });
          socket.end();
          return;
        }
        const record = verifyObserver(request.observer, request.token);
        if (!record) {
          log(`observer ${request.observer}: refused, because no observer record of that name holds that token`);
          reply({ type: 'error', code: 'observer_refused', message: `no observer named ${request.observer} holds that token; \`bellwether observer list\` names the ones this machine knows, and \`bellwether observer add <name>\` makes one` });
          socket.end();
          return;
        }
        // A viewer reads the pane herdr reports for a session, not the one its
        // hello named when its harness started (issue #479).
        await followPanes(listParents());
        // A change that is still waiting lands before the snapshot, so the
        // observer sees it there rather than as a delta it already had.
        settleTopology();
        const input = currentTopologyInput();
        lastTopologyInput = input;
        const snapshot: Topology = topologyOf(input);
        observers.set(socket, { name: record.name, token: request.token, ...(request.machines?.length ? { machines: request.machines } : {}), connectedAt: new Date(now()).toISOString() });
        log(`observer ${record.name}: watching ${request.machines?.length ? `machines ${request.machines.join(', ')}` : 'every machine'}`);
        reply({ type: 'observing', protocol: ownProtocol, version: BELLWETHER_VERSION, ...(BELLWETHER_BUILD_ID ? { build: BELLWETHER_BUILD_ID } : {}), minProtocol: MIN_CLIENT_PROTOCOL, observer: record.name, ...(request.machines?.length ? { machines: request.machines } : {}), snapshot });
        return;
      }
      if (request.type === 'sessions') {
        // Whether this process can run herdr, which its environment decides and doctor's own process cannot see (issue #186).
        const herdr = await locateHerdr();
        reply({
          type: 'sessions',
          id: request.id,
          daemon: { pid, version: BELLWETHER_VERSION, build: BELLWETHER_BUILD_ID, protocol: ownProtocol, minClientProtocol: MIN_CLIENT_PROTOCOL, startedAt, draining: drainingSince !== undefined, features: SERVED, herdr, herdrConnections: openHerdrConnections() },
          sessions: [...attached.values()].map(sessionInfo),
          relaySubscribers: relaySockets.size,
          observers: [...observers].map(([, observer]): ObserverConnection => ({ name: observer.name, connectedAt: observer.connectedAt, ...(observer.machines?.length ? { machines: observer.machines } : {}) })),
        });
        return;
      }
      if (request.type === 'ancestry') {
        // A query over the registry this daemon writes, the sessions connected now and the parents it watches.
        const connected = [...attached.values()].map((entry) => ({ parentId: entry.parentId, connectedAt: entry.connectedAt, ...(entry.parent.childId ? { childId: entry.parent.childId } : {}) }));
        reply({ type: 'ancestry', id: request.id, answer: ancestry(request.agent, listParents(), { connected, watched: [...services.keys()] }) });
        return;
      }
      if (request.type === 'relay-register') {
        // `bellwether relay-register`, run here by a parent's daemon over SSH: the record, written by its one writer (issue #486).
        const { type: _type, id, ...run } = request;
        const record = registerRelayChild(run);
        log(`relay: registered child ${record.childId} of parent ${record.parentId}${record.unforwarded ? `, with ${record.unforwarded} report(s) of an earlier run still waiting` : ''}`);
        reply({ type: 'result', id, text: JSON.stringify(record) });
        return;
      }
      if (request.type === 'relay-cleanup') {
        // `bellwether relay-cleanup`: the count of waiting entries and the record's write in one step, so no acknowledgement lands between them (issue #486).
        const answer = cleanupRelayChild(request.childId);
        log(`relay: cleaned up child ${request.childId}${answer.waiting ? `, whose record stays retired while ${answer.waiting} entr${answer.waiting === 1 ? 'y waits' : 'ies wait'}` : ''}`);
        reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        return;
      }
      if (request.type === 'watch-remove') {
        // `bellwether watch remove`: a person ends a watch, whoever owns it.
        const record = homeStore().watch(request.watch);
        if (!record) {
          reply({ type: 'result', id: request.id, error: `this machine has no watch ${request.watch}; \`bellwether watch list\` names them` });
          return;
        }
        try {
          reply({ type: 'result', id: request.id, text: await (watchService as WatchService).removeRecord(record, 'bellwether watch remove') });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'cron') {
        // `bellwether cron`: a person lists, ends or resumes a job, whoever owns it (issue #630).
        try {
          const text = await cronForOperator({
            deps: scheduleTickDeps(),
            wake: () => scheduleClock.wake(),
            // The owner's own agent_stop without force: a busy agent keeps running (bw-design, #630).
            stop: (owner, childId) => stopForOwner(owner, childId),
          }, request);
          reply({ type: 'result', id: request.id, text });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'resume') {
        // `bellwether resume`: a session whose pane is gone, brought back from its record.
        if (drainingSince !== undefined) {
          reply({ type: 'result', id: request.id, error: 'the daemon is handing over to a newer one; run the resume again in a moment', retry: true });
          return;
        }
        try {
          const text = await resumeSession(new HerdrClient({ socketPath: ownPaneHerdr(request) }), request.target, { log, connections }, { commandPid: request.commandPid, ...(request.label ? { label: request.label } : {}), ...(request.cwd ? { cwd: request.cwd } : {}) });
          log(`resume ${request.target}: ${text.split('\n')[0]}`);
          reply({ type: 'result', id: request.id, text });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'crossing-copy') {
        // A parent on another machine sends the list its crossing hands over, and this machine writes and verifies it (issue #383).
        try {
          const answer = writeCrossList(request.list);
          log(`crossing-copy: ${request.list.parentId} from machine ${request.list.record.host} staged and verified, ${answer.bytes} bytes`);
          reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        } catch (error) {
          log(`crossing-copy of ${request.list.parentId} refused: ${(error as Error).message}`);
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'crossing-take') {
        // A parent's crossing asks this machine to take the tree, start the session, tell every child machine and commit.
        if (drainingSince !== undefined) {
          reply({ type: 'result', id: request.id, error: 'the daemon is handing over to a newer one; ask again in a moment', retry: true });
          return;
        }
        try {
          const answer = await takeParentCross({ connections, clientFor: machineClients(machineHerdrClient()), endpointFor: moveEndpoints(), knownHosts: () => knownHosts(), far: crossingFar(), log }, request.parentId);
          log(`crossing-take: ${request.parentId} taken, pane ${answer.paneId}, told ${answer.told.length}, untold ${answer.untold.length}`);
          reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        } catch (error) {
          log(`crossing-take of ${request.parentId} failed: ${(error as Error).message}`);
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'crossing-tree') {
        // A child that crosses machines brings its own child list (issue #817).
        try {
          const answer = await serveTreeOp({ far: crossingFar(), log }, request.request);
          if (request.request.op === 'join' && answer.parentId) {
            // The session may be connected already, so its watcher takes up the children that run here now.
            for (const childId of answer.local ?? []) services.get(answer.parentId)?.adopted?.(childId);
          }
          if (request.request.op !== 'inspect') links.sync();
          log(`crossing-tree ${request.request.op}${answer.parentId ? ` for parent ${answer.parentId}` : ''}`);
          reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        } catch (error) {
          log(`crossing-tree ${request.request.op} failed: ${(error as Error).message}`);
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'crossing-tell') {
        // The machine that serves a parent's tree tells this one, which records it on the relay records of the children that run here.
        let told = 0;
        for (const childId of request.ids) {
          const changed = updateRelayRecord(childId, (record) => {
            if (record.parentId !== request.parentId) return;
            record.servedFrom = { host: request.servedFrom.host, ...(request.servedFrom.machineId ? { machineId: request.servedFrom.machineId } : {}), at: new Date().toISOString() };
          });
          if (changed) told += 1;
        }
        log(`crossing-tell: parent ${request.parentId} is served from machine ${request.servedFrom.host}, recorded on ${told} child record(s)`);
        reply({ type: 'result', id: request.id, text: JSON.stringify({ told }) });
        return;
      }
      if (request.type === 'knowledge') {
        // A shell writes its session's entry. The record decides which session it is, as a report's route does.
        if (drainingSince !== undefined) {
          reply({ type: 'result', id: request.id, error: 'the daemon is handing over to a newer one; write the knowledge entry again in a moment', retry: true });
          return;
        }
        try {
          const { childId, workedOn, canAnswer, wouldReread, doNotResume } = request.knowledge;
          reply({ type: 'result', id: request.id, text: writeKnowledgeByChildId(childId, { workedOn, canAnswer, wouldReread, doNotResume }) });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'knowledge-put') {
        // A pusher writes entries from outside. Bellwether stores only what a line gives it.
        if (drainingSince !== undefined) {
          reply({ type: 'result', id: request.id, error: 'the daemon is handing over to a newer one; push the knowledge entries again in a moment', retry: true });
          return;
        }
        try {
          const outcomes = request.entries.map((entry) => {
            const parsed = parseKnowledgePut(entry);
            if (!parsed.ok) return [{ result: 'refused' as const, ...(parsed.key ? { key: parsed.key } : {}), findings: parsed.findings }];
            return applyKnowledgePut(parsed.put, request.ifAbsent);
          });
          reply({ type: 'result', id: request.id, text: JSON.stringify(outcomes.flat()) });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'knowledge-consult') {
        // `bellwether knowledge consult`: a retired agent comes back to answer questions, not as work.
        if (drainingSince !== undefined) {
          reply({ type: 'result', id: request.id, error: 'the daemon is handing over to a newer one; run the consultation again in a moment', retry: true });
          return;
        }
        try {
          const answer = await consultKnowledge(new HerdrClient({ socketPath: ownPaneHerdr(request) }), request, { log, connections });
          log(`knowledge-consult ${request.target}: ${answer.text.split('\n')[0]}`);
          reply({ type: 'result', id: request.id, text: answer.text });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'report') {
        if (drainingSince !== undefined) {
          reply({ type: 'result', id: request.id, error: 'the daemon is handing over to a newer one; send the report again in a moment', retry: true });
          return;
        }
        try {
          const outcome = await postReport(request.report);
          reply({ type: 'result', id: request.id, text: outcome.text, duplicate: outcome.duplicate });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'adopt') {
        // `bellwether adopt`: a session whose adapter never loaded adopts a pane from its own shell, under its own registry (issue #575).
        if (drainingSince !== undefined) {
          reply({ type: 'result', id: request.id, error: 'the daemon is handing over to a newer one; run the adopt again in a moment', retry: true });
          return;
        }
        try {
          const text = await adoptFromShell(new HerdrClient({ socketPath: ownPaneHerdr(request.adopt) }), request.adopt, {
            sessionReach,
            sessionGateway: paneGateway,
            watched: (registryId) => services.has(registryId),
            claim: (host, claim) => links.adopt(host, claim),
            adopted: (registryId, childId) => services.get(registryId)?.adopted?.(childId),
            log,
          });
          log(`adopt from child ${request.adopt.childId}: ${text.split('\n')[0]}`);
          reply({ type: 'result', id: request.id, text });
        } catch (error) {
          log(`adopt from child ${request.adopt.childId} refused: ${(error as Error).message}`);
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'relay-ping') {
        // A parent's daemon checks that this daemon still answers, not only that ssh and its socket stay open (issue #762).
        reply({ type: 'result', id: request.id, text: 'pong' });
        return;
      }
      if (request.type === 'relay-subscribe') {
        // A parent's daemon on another machine, through a bridge. A second subscribe replaces the first.
        relaySubscription?.();
        relaySockets.add(socket);
        const parentIds = new Set(request.parentIds);
        relayParents.set(socket, [...parentIds]);
        // The child ids that parent's registry holds here, so a record for a child
        // it dropped is provably stale one hello later (issue #428). A hello replaces
        // what this machine held for each parent it names: a parent with no list is
        // one whose children are no longer here, which is no longer the list that
        // was saved for it (issue #445). A subscribe with no `children` at all is
        // from a daemon before the field and says nothing (issue #439).
        // Whether that parent's daemon takes the verdicts this machine reaches about its children (issue #693).
        const verdicts = request.takes?.includes(RELAY_VERDICT) === true;
        // And whether it also takes the dialog and the end of a pane as verdicts, so it watches no herdr here (issue #762).
        const ends = verdicts && request.takes?.includes(RELAY_VERDICT_ENDS) === true;
        // And whether it answers a depth request a child here forwards for its own child (issue #843).
        const depthForwards = request.takes?.includes(RELAY_DEPTH_FORWARD) === true;
        // Only the daemon that owns a parent says whether that parent answers a forward, so a stranger's word keeps the last owner's (issue #819).
        const owned = (parentId: string): boolean => !request.owner || request.owner.includes(parentId);
        for (const list of request.children ?? []) saveRelayParentList({ parentId: list.parentId, childIds: list.childIds, at: new Date(now()).toISOString(), ...(verdicts ? { verdicts } : {}), ...(ends ? { ends } : {}), depthForwards: owned(list.parentId) ? depthForwards : readRelayParentList(list.parentId)?.depthForwards !== false });
        if (request.children) {
          const listed = new Set(request.children.map((list) => list.parentId));
          for (const parentId of parentIds) if (!listed.has(parentId)) removeRelayParentList(parentId);
        }
        // The pair speaks the lower of the two protocols (issue #414). The subscribe's protocol gates what
        // this machine hands that daemon, and the relay-hello states this daemon's own.
        const spoken = Math.min(request.protocol, ownProtocol);
        if (request.protocol > ownProtocol) log(`relay: a parent's daemon offered protocol ${request.protocol}; this daemon serves ${MIN_CLIENT_PROTOCOL} to ${ownProtocol}, so the pair speaks ${spoken}`);
        const waiting = outbox.waiting(parentIds).length;
        // The feature list answers what this daemon serves once, at the connect, so a peer a build apart asks only
        // for what is here (issue #318).
        reply({ type: 'relay-hello', protocol: ownProtocol, pid, waiting, version: BELLWETHER_VERSION, build: BELLWETHER_BUILD_ID, features: SERVED });
        const subscribed = outbox.subscribe({ parentIds, ...(request.owner ? { owns: new Set(request.owner) } : {}), ...(request.takes ? { takes: new Set(request.takes) } : {}), protocol: spoken, ...(request.drain === false ? { drain: false } : {}), send: (report) => reply({ type: 'relay-report', report }) });
        relaySubscription = subscribed.stop;
        relaySubscribers.set(socket, subscribed.subscriber);
        reply({ type: 'relay-drained', sent: subscribed.sent });
        // A parent's daemon just spoke, and the pass reads that as proof about its children (issue #428).
        reconcileQuiet();
        return;
      }
      if (request.type === 'relay-forward') {
        try {
          reply({ type: 'result', id: request.id, text: JSON.stringify(await acceptForwarded(request.origin, request.report)) });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'relay-ack') {
        outbox.ack(request.receipt, request.refused, request.answer, request.owner, relaySubscribers.get(socket));
        return;
      }
      if (request.type === 'relay-read') {
        // A freeing ends supervision, so this machine answers no read for the child it freed (issue #322).
        const freed = freeingRefusal({ session: request.session }, 'a transcript read');
        if (freed) {
          log(`relay-read for session ${request.session}: ${freed}`);
          reply({ type: 'result', id: request.id, error: freed });
          return;
        }
        try {
          const transcript = resolveTranscript(request.harness, request.session, request.cwd);
          reply({ type: 'result', id: request.id, text: (transcript && lastAssistantMessage(transcript)) || '' });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'gateway') {
        const entry = attached.get(socket);
        if (entry) entry.parent = { ...entry.parent, gateway: request.gateway };
        return;
      }
      if (request.type === 'relay-gateways') {
        // A parent on another machine lists its children here; only the sessions connected now can say (issue #813).
        const gateways = Object.fromEntries(request.childIds.flatMap((childId) => {
          const report = childGateway(childId);
          return report ? [[childId, report]] : [];
        }));
        reply({ type: 'result', id: request.id, text: JSON.stringify(gateways) });
        return;
      }
      if (request.type === 'relay-search-handles') {
        // A parent's search_agent on another machine: the handles of this machine's own sessions, read from their transcripts here (issue #838).
        reply({ type: 'result', id: request.id, text: JSON.stringify(handlesHere(request.asks)) });
        return;
      }
      if (request.type === 'relay-adopt') {
        // A parent on another machine adopts a pane here. This machine holds both its own parents and the claims of parents elsewhere, so it answers who watches the pane.
        try {
          // A session another parent freed keeps the address its adapter already names, so a report it sends under
          // that id reaches the adopter from the instant of the adoption (issue #600).
          const freedBook = request.session ? freedBookOfSession(request.session) : undefined;
          // The former parent, before the claim overwrites the record: the
          // record's own parent, or, once the record is gone, the registry id
          // its former-parent entry keeps (issue #829). The entry's address can
          // be a child id of a nested parent, and the record names the registry
          // id, so the entry is what tells the two apart.
          const before = request.session ? readRelayRecord(request.childId) : undefined;
          const formerEntry = freedBook?.peers.find((peer) => peer.relation === 'former-parent' && peer.registryId === request.parentId);
          const former = before?.parentId ?? formerEntry?.registryId;
          const freed = request.session && !localParentOf(request.childId) ? freedBook?.address : undefined;
          const claimFor = (childId: string, deadHolder = false) => claimPane({ parentId: request.parentId, childId, name: request.name, kind: request.kind, paneId: request.paneId, ...(request.session ? { session: request.session } : {}) }, new Date(), deadHolder ? { deadLocalHolder: true } : {});
          // A parent here that ended without retiring keeps the child alive to a session nobody can reach. This
          // machine is the one that knows whether it still runs, so it answers for the pane: a dead holder's child
          // goes to the adopting parent under its own id, and a live holder keeps the refusal word for word.
          let takenFrom: { parentId: string; childId: string; why: string } | undefined;
          let answer: { childId: string; held: boolean } | undefined;
          const holder = registryHolderOf(LOCAL_HOST, request.paneId);
          if (holder && holder.parent.id !== request.parentId) {
            const life = await holderCheck.life(holder.parent);
            log(`relay-adopt: pane ${request.paneId}: the session that holds it, ${holder.parent.id}, ${life.alive ? 'still runs' : 'no longer runs'}: ${life.why}`);
            if (!life.alive) {
              const released = await releaseToFarAdopter(holder, request.parentId, request.session, life, holderCheck.connected, (childId) => claimFor(childId, true), log);
              if (released) {
                answer = released.answer;
                takenFrom = released.taken;
              }
            }
          }
          answer ??= claimFor(freed ?? request.childId);
          // A former parent that adopts its freed child back ends the pair, so
          // its former-parent entry leaves the child's book, while the peer
          // links and the freeing itself stay. Any other adopter keeps the
          // pair, and the book still carries its messages (issue #829).
          if (freedBook && former === request.parentId) {
            forgetFormerParent(freedBook.address, request.parentId);
            log(`relay-adopt: pane ${request.paneId}: ${request.parentId} adopts back child ${answer.childId}, so its former-parent entry leaves ${freedBook.address}'s book`);
          }
          log(`relay-adopt: pane ${request.paneId} ${answer.held ? 'was already' : 'is now'} a child of ${request.parentId} on another machine, as ${answer.childId}`);
          // The adopted session's adapter, when one is connected here, now answers to that parent.
          pushTools();
          const messages = sessionMessages(request.paneId);
          // A session with no adapter gains one at its next start, and the line that gives it one names this machine's files (issue #149).
          const reach = sessionReach(request.paneId);
          const gateway = paneGateway(request.paneId);
          const next = reach === 'none' ? nextStart(request.kind, request.session ? { kind: request.session.includes('/') ? 'path' : 'id', value: request.session } : undefined, request.paneId) : undefined;
          reply({ type: 'result', id: request.id, text: JSON.stringify({ ...answer, session: reach, ...(messages === undefined ? {} : { messages }), ...(next ? { nextStart: next } : {}), ...(takenFrom ? { takenFrom } : {}), ...(gateway ? { gateway } : {}) }) });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message, code: 'pane_watched' });
        }
        return;
      }
      if (request.type === 'relay-confirm') {
        // A parent on another machine asks, once its relay is back, whether the child it started here still holds its pane (issue #298).
        // A freed child belongs to no parent, so the answer is that this machine holds no such child (issue #322).
        const freed = freeingRefusal({ childId: request.childId }, 'a question about its pane');
        if (freed) {
          log(`relay-confirm: child ${request.childId} of ${request.parentId}: unheld: ${freed}`);
          reply({ type: 'result', id: request.id, text: JSON.stringify({ state: 'unheld', reason: freed }) });
          return;
        }
        const missing = request.register;
        const register = missing && (() => {
          registerRelayChild({ childId: request.childId, parentId: request.parentId, ...missing, registeredAt: new Date().toISOString() });
          // The adapter may have said hello while the record was gone, when the judge had no child to follow.
          for (const [connection, entry] of attached) {
            if (entry.parent.childId === request.childId && entry.parent.paneId === request.paneId) judge.follow(connection, request.childId, request.paneId, { session: entry.parent.session, herdr: ownPaneHerdr(entry.parent) });
          }
          log(`relay-confirm: registered child ${request.childId} of parent ${request.parentId} again, which its parent found alive in pane ${request.paneId}`);
        });
        const answer = await startedHold(request, async (socketPath, paneId) => {
          try {
            const result = await new HerdrClient({ socketPath }).request('agent.get', { target: paneId });
            const agent = typeof result === 'object' && result !== null && 'agent' in result ? (result as { agent: unknown }).agent : result;
            const pane = parsePane(agent);
            return pane?.agentSessionId ? { session: pane.agentSessionId } : {};
          } catch (error) {
            if (error instanceof HerdrApiError && (error.code === 'agent_not_found' || error.code === 'pane_not_found')) return 'gone';
            throw error;
          }
        }, register);
        log(`relay-confirm: child ${request.childId} of ${request.parentId} in pane ${request.paneId}: ${answer.state}${'reason' in answer ? `, ${answer.reason}` : ''}`);
        reply({ type: 'result', id: request.id, text: JSON.stringify({ ...answer, ...(missing ? { judged: judge.follows(request.childId, request.paneId) } : {}) }) });
        return;
      }
      if (request.type === 'relay-message' || request.type === 'relay-message-again') {
        // A parent's daemon on another machine, for a child this machine holds a relay record for.
        const answer = await relayMessage(request);
        log(`${request.type} ${request.message.id} for child ${request.childId}: ${answer.delivered ? (answer.unanswered ? `pushed to its session, which ${answer.unanswered.replace(/^its session /, '')}` : `taken by its session (${answer.via})`) : answer.reason}`);
        reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        return;
      }
      if (request.type === 'relay-knowledge-resume') {
        // A parent's daemon on another machine asks this one to resume a knowledge entry it holds as a consultation (issue #501).
        // The notice goes into the child's session through the same path a parent's message takes, never into its pane.
        const answer = await knowledgeResumeForRelay(
          {
            log,
            send: async (message) => {
              const id = `consult-${message.childId}-${Date.now().toString(36)}`;
              const ask = { type: 'relay-message' as const, id, parentId: message.parentId, childId: message.childId, message: { id, from: 'Bellwether', text: message.text, at: new Date().toISOString() } };
              // A session already connected takes the notice now, and its adapter answers.
              // One still connecting gets it kept on the relay record, which its hello
              // replays, so a notice is never typed into a pane and never lost.
              return relayMessage({ ...ask, ...(inboxSocket(message.childId) ? { awaitSession: true } : { hold: true }) });
            },
            hooks: { connections },
            ...(request.herdrSession ? { herdrSession: request.herdrSession } : {}),
          },
          {
            parentId: request.parentId,
            childId: request.childId,
            key: request.key,
            name: request.name,
            ...(request.cwd ? { cwd: request.cwd } : {}),
            ...(request.acceptUndescribed ? { acceptUndescribed: true } : {}),
            caller: request.caller,
            depth: request.depth,
            ...(request.prompt ? { prompt: request.prompt } : {}),
          },
        );
        log(`relay-knowledge-resume of ${request.key} for ${request.parentId}: ${answer.resumed ? `started it in pane ${answer.paneId}` : answer.reason.split('\n')[0]}`);
        reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        return;
      }
      if (request.type === 'relay-retire') {
        // A parent's daemon on another machine asks this one to retire a worktree its record names (issue #242).
        // A child it freed keeps its worktree here: freeing ends supervision, not the worktree's owner (issue #322).
        const freed = freeingRefusal({ childId: request.childId }, 'a retirement');
        if (freed) {
          log(`relay-retire of ${request.dir} for child ${request.childId}: refused: ${freed}`);
          reply({ type: 'result', id: request.id, text: JSON.stringify({ outcome: 'refused', reason: freed }) });
          return;
        }
        const answer = await retireHere(request);
        reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        return;
      }
      if (request.type === 'relay-restart') {
        // A parent's daemon on another machine restarts its child here (issue #190), as a restart here would.
        // A freed child has no parent to restart it (issue #322).
        let answer: RelayRestartAnswer;
        const freed = freeingRefusal({ childId: request.childId }, 'a restart');
        if (freed) {
          answer = { restarted: false, reason: freed };
        } else {
          const acting = (async (): Promise<RelayRestartAnswer> => {
            try {
              return await restartForRelay(request.parentId, request.childId, request.child, { ...(request.machine ? { machine: request.machine } : {}), ...(request.herdrSession ? { herdrSession: request.herdrSession } : {}), ...(request.waitTimeoutMs === undefined ? {} : { waitTimeoutMs: request.waitTimeoutMs }), hooks: { log, connections } });
            } catch (error) {
              return { restarted: false, reason: `the restart there failed before it closed anything: ${(error as Error).message}` };
            }
          })();
          // A parent's daemon that lost the answer may ask about this very request before it is answered (issue #366).
          const requestId = request.requestId;
          if (requestId) relayRestartsInFlight.set(requestId, acting);
          answer = await acting.finally(() => {
            if (requestId && relayRestartsInFlight.get(requestId) === acting) relayRestartsInFlight.delete(requestId);
          });
        }
        log(`relay-restart of child ${request.childId} for ${request.parentId}: ${answer.restarted ? `closed ${answer.outcome.oldPane}, opened ${answer.outcome.newPane}` : answer.reason}`);
        // Kept as well, for a parent's daemon whose connection ends before this reply reaches it (issue #211).
        const kept = request.requestId ? readRelayRecord(request.childId) : undefined;
        if (request.requestId && kept && kept.parentId === request.parentId) outbox.restartAnswer(kept, request.requestId, answer);
        reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        return;
      }
      if (request.type === 'relay-restart-again') {
        // A parent's daemon on another machine asks what became of a restart whose answer it lost (issue #366).
        // The answer kept here settles it, and so does this machine's own panes when the act stopped before it kept one.
        const answer = await restartAgainForRelay(
          { parentId: request.parentId, childId: request.childId, requestId: request.requestId, name: request.name, kind: request.kind, harness: request.harness, session: request.session, oldPane: request.oldPane, ...(request.oldTab ? { oldTab: request.oldTab } : {}), ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}), ...(request.workspaceLabel ? { workspaceLabel: request.workspaceLabel } : {}), ...(request.ownsWorkspace ? { ownsWorkspace: true } : {}), ...(request.machine ? { machine: request.machine } : {}) },
          { ...(request.herdrSession ? { herdrSession: request.herdrSession } : {}), running: (id) => relayRestartsInFlight.get(id), kept: (id) => outbox.keptRestartAnswer(id) },
        );
        log(`relay-restart-again ${request.requestId} of child ${request.childId} for ${request.parentId}: ${answer.restarted ? `the session runs in ${answer.outcome.newPane}` : answer.reason}`);
        reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        return;
      }
      if (request.type === 'relay-compact') {
        // A parent's daemon on another machine asks this daemon to compact its child here.
        let answer: RelayCompactAnswer;
        const freed = freeingRefusal({ childId: request.childId }, 'a compaction');
        if (freed) answer = { compacted: false, outcome: 'not-run', reason: freed };
        else {
          try {
            answer = await compactForRelay({ parentId: request.parentId, childId: request.childId, name: request.name, kind: request.kind, paneId: request.paneId, ...(request.cwd ? { cwd: request.cwd } : {}), ...(request.session ? { session: request.session } : {}), ...(request.instructions ? { instructions: request.instructions } : {}) }, { door: compactDoor, log });
          } catch (error) {
            // The act answers for its own throws, and nothing here says how far this one got.
            answer = { compacted: false, outcome: 'unknown', reason: `the compaction there failed: ${(error as Error).message}` };
          }
        }
        log(`relay-compact of child ${request.childId} for ${request.parentId}: ${answer.compacted ? `compacted at ${answer.at}` : answer.reason}`);
        reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        return;
      }
      if (request.type === 'relay-give') {
        // A parent's daemon on another machine gives its child to another parent (issue #600). This machine's
        // relay record is what routes the child's reports, so it names the recipient once this returns.
        try {
          const answer = acceptRelayGive(request, log);
          // The child's own session, when one is connected here, now answers to a parent that may differ, so its tools are read again.
          pushTools();
          reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        } catch (error) {
          log(`relay-give of child ${request.childId} from parent ${request.from} for parent ${request.to}: refused: ${(error as Error).message}`);
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'relay-thresholds') {
        // A parent's daemon on another machine changed a child's thresholds with the watch field of agent_patch, so the far judge here reads them (issue #693).
        const relay = readRelayRecord(request.childId);
        if (!relay || relay.parentId !== request.parentId || relay.retiredAt) {
          reply({ type: 'result', id: request.id, error: `this machine holds no running child ${request.childId} for parent ${request.parentId}` });
          return;
        }
        updateRelayRecord(request.childId, (farRecord) => {
          if (request.stuckMs === undefined) delete farRecord.stuckMs;
          else farRecord.stuckMs = request.stuckMs;
          if (request.inactiveMs === undefined) delete farRecord.inactiveMs;
          else farRecord.inactiveMs = request.inactiveMs;
        });
        reply({ type: 'result', id: request.id, text: 'thresholds kept' });
        return;
      }
      if (request.type === 'relay-answer') {
        // A parent's daemon on another machine answers the startup question a child here is on (issue #762). Only this machine's own herdr is typed into, and only for a pane its far judge announced for that parent.
        try {
          const relay = readRelayRecord(request.childId);
          if (!relay || relay.parentId !== request.parentId || relay.retiredAt || relay.freed) throw new Error(`this machine holds no running child ${request.childId} for parent ${request.parentId}`);
          const dialogs = harnessFor(relay.kind)?.startup;
          if (!relay.judging || !relay.judgedIn) throw new Error(`this machine does not judge child ${request.childId} in a pane, so it types into none`);
          if (!dialogs) throw new Error(`the harness of child ${request.childId} shows no startup question this machine answers`);
          const decisions: DialogDecision[] = [];
          const watch = await watchStartup(new HerdrClient({ socketPath: relay.judgedIn.herdr }), relay.judging, undefined, { dialogs, by: 'watcher', onDecision: (decision) => void decisions.push(decision) });
          try {
            await watch.answer();
          } finally {
            watch.close();
          }
          log(`relay-answer for child ${request.childId} of ${request.parentId}: answered in pane ${relay.judging}`);
          reply({ type: 'result', id: request.id, text: JSON.stringify(decisions) });
        } catch (error) {
          log(`relay-answer for child ${request.childId} of ${request.parentId}: refused: ${(error as Error).message}`);
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'relay-depth') {
        // A parent's daemon on another machine grants depth to a child here (issue #610): the ceiling this machine's spawns check.
        const answer = acceptFarDepth({ parentId: request.parentId, childId: request.childId, requestId: request.requestId, ceiling: request.ceiling, by: request.by, ...(request.reason ? { reason: request.reason } : {}), ...(request.refusal ? { refusal: request.refusal } : {}) });
        log(`relay-depth ${request.requestId} from ${request.parentId} for child ${request.childId}: ${'refused' in answer ? `refused: ${answer.refused}` : request.refusal ? 'a refusal, kept' : `ceiling ${answer.ceiling}`}`);
        reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        // A request the child forwarded for its own child here settles from that answer (issue #843).
        if (!('refused' in answer)) depthAnsweredFor(request.childId);
        return;
      }
      if (request.type === 'relay-departure') {
        // A parent's agent_stop of a child here asks first whether the workflows it owns allow the stop (issue #717).
        const answer = await answerDeparture({ store: homeStore(), relayRecord: readRelayRecord, stopOwned: (ids, why) => workflowTools.stopOwned(ids, why), hold: (owners, ms) => workflowTools.hold(owners, ms), held: (owner) => workflowTools.held(owner), release: (owners) => workflowTools.release(owners) }, { parentId: request.parentId, childId: request.childId, phase: request.phase, ...(request.holdMs === undefined ? {} : { holdMs: request.holdMs }), ...(request.workflows ? { workflows: request.workflows } : {}) });
        log(`relay-departure ${request.phase} for child ${request.childId} of ${request.parentId}: ${'refused' in answer ? 'refused' : 'clear'}`);
        reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        return;
      }
      if (request.type === 'relay-peer') {
        // A session on another machine links with a session this machine runs, as peers (issue #686): the target's side of the pair goes here.
        try {
          const answer = await acceptPeerLink(request, { fromAfar: true, log });
          reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        } catch (error) {
          log(`relay-peer from ${request.parentId} for pane ${request.paneId}: refused: ${(error as Error).message}`);
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'relay-free') {
        // A parent's daemon on another machine frees a child here (issue #262): the child's own record of it goes on this machine.
        try {
          const record = readRelayRecord(request.childId);
          if (!record || record.parentId !== request.parentId || record.retiredAt) throw new Error(`this machine holds no running child ${request.childId} for parent ${request.parentId}`);
          // An adopted session said hello without a child id, so its own record takes the one it now has, and the claim it held here ends: it is nobody's child now. A spawned child's relay record holds no harness session, so the freeing's own word names the session it must find (issue #347).
          const session = request.session ?? record.session;
          for (const self of ownRecordsOf(session, [request.childId], ownRecordIds(request.childId))) mutateParent(self.id, (kept) => { kept.childId = request.childId; kept.peerAddress = request.childId; });
          // The freed session's own record may hold the session that freed it as a child of its own, and that mirror would keep delivering the party's turns as a child's, here and in the retirement path that takes a child's name (issue #394). One session can carry an adoption's child id and a registry id, so the party is matched on every address its peer book uses, plus its harness session.
          const party: FreeingParty = { by: request.by, addresses: [...new Set([request.by, request.parentId, ...(request.byAddresses ?? [])])], ...(request.bySession ? { session: request.bySession } : {}) };
          const dropped = dropMirrors(session, [request.childId], party, (ownerId, mirrorId) => services.get(ownerId)?.forget?.(mirrorId), log, ownRecordIds(request.childId));
          const briefs = record.brief ? [{ n: 1, file: record.brief, at: record.registeredAt }] : undefined;
          const asked = request.askedBy === 'child' ? { askedBy: 'child' as const } : {};
          addPeer({ address: record.childId, name: record.name }, { address: request.by, name: request.byName, token: request.token, since: request.at, relation: 'former-parent', registryId: request.parentId, ...asked }, { at: request.at, by: request.by, byName: request.byName, ...(request.reason ? { reason: request.reason } : {}), ...asked, name: record.name, kind: record.kind, ...(record.cwd ? { cwd: record.cwd } : {}), ...(request.session ? { session: request.session } : {}), ...(briefs ? { briefs } : {}) });
          // A freeing succeeds here only when this machine's book names the pair, so the child can reach its former parent (issue #337).
          const paired = readPeerBook(record.childId)?.peers.find((peer) => peer.address === request.by);
          if (!paired || !tokensMatch(request.token, paired.token)) throw new Error(`Freeing ${record.name} stopped before the pair could be armed: the peer record this machine wrote for it does not name ${request.byName} (${request.by}).`);
          updateRelayRecord(request.childId, (kept) => {
            kept.freed = { at: request.at, by: request.by, ...asked };
            delete kept.adopted;
          });
          // The entry here keeps the stage too, when the session had one written (issue #501).
          if (session) learnFreed({ kind: record.kind, session, host: os.hostname(), machineId: localMachineId(), cwd: record.cwd ?? '' }, { peer: { address: record.childId, name: record.name }, by: { address: request.by, name: request.byName, host: record.servedFrom?.host ?? 'a parent on another machine' }, at: request.at });
          log(`relay-free: ${request.parentId} on another machine freed child ${request.childId}${dropped.length ? `, and dropped ${dropped.length} mirror record${dropped.length === 1 ? '' : 's'} here` : ''}`);
          // The freed child's session, when connected here, loses the child's tools.
          pushTools();
          // The ids of the mirror records just dropped name the claims the freed session left on that machine (issue #397). A daemon that predates the field answers `freed` alone, as before.
          const answer: RelayFreeAnswer = { freed: true, mirrors: dropped.map(({ ownerId, childId }) => ({ ownerId, childId })) };
          reply({ type: 'result', id: request.id, text: request.mirrors ? JSON.stringify(answer) : 'freed' });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'message-ack') {
        messageAck(socket, request);
        return;
      }
      if (request.type === 'compact-ack') {
        const wait = compactWaits.get(request.id);
        compactWaits.delete(request.id);
        wait?.(
          request.outcome === 'compacted'
            ? { compacted: true, ...(request.tokensBefore === undefined ? {} : { tokensBefore: request.tokensBefore }), ...(request.tokensAfter === undefined ? {} : { tokensAfter: request.tokensAfter }) }
            : { compacted: false, reason: request.reason ?? 'pi could not compact the session' },
        );
        return;
      }
      if (request.type === 'watch-ack') {
        const entry = attached.get(socket);
        if (!entry) return;
        const childId = childIdOf(entry);
        watchService?.ack({ ownerId: parentIdOf(entry.parent), ...(childId ? { childId } : {}) }, request.watchId, request.eventId, request.outcome);
        return;
      }
      if (request.type === 'relay-watch') {
        // A parent's daemon on another machine adds a watch for a child it started here. This daemon runs the plugin and delivers to the child's session.
        const freed = freeingRefusal({ childId: request.childId }, 'a watch');
        const record = readRelayRecord(request.childId);
        const refused = freed ?? (!record || record.parentId !== request.parentId || record.retiredAt ? `this machine holds no running child ${request.childId} for parent ${request.parentId}` : record.adopted ? `child ${request.childId} was adopted here, so its session started under someone else's settings, and a watch would put outside text in a conversation its parent did not start` : undefined);
        if (refused) {
          log(`relay-watch for child ${request.childId}: refused: ${refused}`);
          reply({ type: 'result', id: request.id, error: refused });
          return;
        }
        try {
          const text = await (watchService as WatchService).add({ ownerId: `child:${request.childId}`, ownerChildId: request.childId, registeredBy: request.parentId }, request.args);
          reply({ type: 'result', id: request.id, text });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'relay-secret-open') {
        // A parent's daemon on another machine wants the recipient key this child's adapter makes (issue #209).
        // A freed child's adapter makes no key for the session that freed it (issue #322).
        const freed = freeingRefusal({ childId: request.childId }, 'a key request');
        if (freed) {
          log(`relay-secret-open ${request.request} for child ${request.childId}: refused: ${freed}`);
          reply({ type: 'result', id: request.id, error: freed });
          return;
        }
        const record = readRelayRecord(request.childId);
        if (!record || record.parentId !== request.parentId || record.retiredAt || record.adopted) {
          reply({ type: 'result', id: request.id, error: `this machine holds no running child ${request.childId} for parent ${request.parentId}` });
          return;
        }
        try {
          const key = await askKeyHere(request.childId, { request: request.request, name: request.name });
          log(`relay-secret-open: child ${request.childId} made key ${key.kid} for request ${request.request}`);
          reply({ type: 'result', id: request.id, text: JSON.stringify(key) });
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message });
        }
        return;
      }
      if (request.type === 'relay-secret') {
        // A parent's daemon hands a sealed grant here (issue #209). It stays on this machine's relay record until the adapter reports what it did.
        // A freed child's machine writes nothing for the session that freed it (issue #322).
        const freed = freeingRefusal({ childId: request.childId }, 'a sealed grant');
        if (freed) {
          log(`relay-secret ${request.delivery.request} for child ${request.childId}: refused: ${freed}`);
          reply({ type: 'result', id: request.id, text: JSON.stringify({ delivered: false, reason: freed }) });
          return;
        }
        const record = readRelayRecord(request.childId);
        if (!record || record.parentId !== request.parentId || record.retiredAt) {
          reply({ type: 'result', id: request.id, text: JSON.stringify({ delivered: false, reason: `this machine holds no running child ${request.childId} for parent ${request.parentId}` }) });
          return;
        }
        const answer = deliverHere(request.childId, request.delivery);
        // A refusal is kept here whether or not the adapter is connected: it
        // carries no value, and the child reads it on its next hello instead of
        // waiting out the request's expiry (issue #319).
        if (answer.delivered || request.delivery.decline === true) {
          updateRelayRecord(request.childId, (kept) => {
            kept.secretGrants = [...(kept.secretGrants ?? []).filter((entry) => entry.request !== request.delivery.request), request.delivery];
          });
        }
        log(`relay-secret ${request.delivery.request} for child ${request.childId}: ${answer.delivered ? 'handed to its adapter' : request.delivery.decline === true ? 'a refusal, kept for its next connection' : answer.reason}`);
        reply({ type: 'result', id: request.id, text: JSON.stringify(request.delivery.decline === true && !answer.delivered ? { ...answer, kept: true } : answer) });
        return;
      }
      if (request.type === 'relay-secret-revoke') {
        // A freed child's former parent revokes nothing here: the value it could delete came from a relationship that ended (issue #322).
        const freed = freeingRefusal({ childId: request.childId }, 'a revoke');
        if (freed) {
          log(`relay-secret-revoke ${request.request} for child ${request.childId}: refused: ${freed}`);
          reply({ type: 'result', id: request.id, text: JSON.stringify({ dropped: false, reason: freed }) });
          return;
        }
        const record = readRelayRecord(request.childId);
        if (!record || record.parentId !== request.parentId || record.retiredAt) {
          reply({ type: 'result', id: request.id, text: JSON.stringify({ dropped: false, reason: `this machine holds no running child ${request.childId} for parent ${request.parentId}` }) });
          return;
        }
        const answer = await revokeHere(request.childId, request.request, request.name, request.reason);
        if (answer.dropped) {
          updateRelayRecord(request.childId, (kept) => {
            kept.secretGrants = (kept.secretGrants ?? []).filter((entry) => entry.request !== request.request);
          });
        }
        log(`relay-secret-revoke ${request.request} for child ${request.childId}: ${answer.dropped ? 'deleted' : answer.reason}`);
        reply({ type: 'result', id: request.id, text: JSON.stringify(answer) });
        return;
      }
      if (request.type === 'relay-status') {
        reply({ type: 'relay-status', id: request.id, hosts: links.states({ closed: request.closed === true }) });
        return;
      }
      if (request.type === 'hello') {
        // Every protocol back to the last breaking bump is served, so a session that predates a hand-over keeps working.
        if (!acceptsClientProtocol(request.protocol)) {
          // A child's adapter that speaks a protocol below the floor predates this daemon, so its parent hears of it as of a refused hello (issue #552).
          const refused = request.protocol < MIN_CLIENT_PROTOCOL ? (request.parent.childId ?? childAtPane(request.parent.paneId, request.parent.session)) : undefined;
          if (refused) {
            refusedHellos.set(refused, `its adapter's hello was refused at ${new Date(now()).toISOString()}, because that adapter speaks protocol ${request.protocol} and this daemon, Bellwether ${BELLWETHER_VERSION}, serves ${MIN_CLIENT_PROTOCOL} to ${ownProtocol}`);
            judgeMuteLater(refused);
          }
          const remedy = refused ? refusedHelloRemedy(BELLWETHER_VERSION, refused) : '';
          reply({ type: 'error', code: 'protocol_mismatch', message: `the client spoke protocol ${request.protocol}, and this daemon serves ${MIN_CLIENT_PROTOCOL} to ${ownProtocol}${remedy}`, ...servedRange });
          socket.end();
          return;
        }
        // A process a child started from its own shell inherits the child's id and pane, and says hello as that child (issues #849 and #877).
        const refusal = await refusedClaim(request.parent);
        if (refusal) {
          refusedClaims.set(socket, refusal);
          request.parent = withoutClaim(request.parent);
          log(`hello: refused a claim on a child id: ${refusal.reason}`);
        } else if (request.parent.childId && request.parent.instance) claimInstances.set(request.parent.childId, request.parent.instance);
        session = serviceFor(request.parent);
        // The pane a session says hello from is where it runs now, even after a resume by hand (issue #187).
        // A session herdr moved keeps the old pane in its environment, so a hello that names the pane the
        // record has already left keeps the pane herdr reported instead (issue #479).
        const hello = request.parent;
        mutateParent(session.parentId, (parentRecord) => {
          const stale = helloKeepsFollowed(parentRecord, hello);
          if (hello.paneId && !stale) parentRecord.paneId = hello.paneId;
          if (hello.paneId && hello.workspaceId && !stale) parentRecord.workspaceId = hello.workspaceId;
          if (!stale) delete parentRecord.paneFollowed;
          // A hello always names its pane's herdr, so this writes it on every hello.
          Object.assign(parentRecord, ownPaneFields(hello));
          delete parentRecord.paneEnd;
          delete parentRecord.disconnectedAt;
          // A shell's `bellwether` command says hello as the session too, and offers no tools.
          if (hello.accepts?.includes('tools')) failureSettles(parentRecord, 'hello');
          // A record an older daemon wrote for a refused session may claim the child and its pane.
          if (refusal) {
            delete parentRecord.childId;
            delete parentRecord.paneId;
            delete parentRecord.workspaceId;
          }
        });
        // The session that holds a child id takes the peer messages a stale claimant's spool kept unread, and the stale claimant loses the id (issue #877).
        // Only the session the child record names takes them, so a claim the daemon could not disprove never does (issue #893).
        const recordedHere = hello.childId ? localParentOf(hello.childId)?.child.session?.value : undefined;
        if (hello.childId && sameHarnessSession(hello.session, recordedHere)) {
          const reclaimed = reclaimStranded(hello.childId, session.parentId);
          if (reclaimed.from.length) log(`hello: child ${hello.childId} is session ${session.parentId}: took child id ${hello.childId} off ${reclaimed.from.join(', ')}, and moved ${reclaimed.moved} unread peer message(s) from their spools`);
        }
        // Every channel the session's command line loaded, which its own
        // restarts rebuild, so no channel is lost (issue #517).
        // A child's record sits in its parent's registry, so it takes the list there too (issue #910).
        if (hello.channels) {
          const channels = [...hello.channels];
          mutateParent(session.parentId, (parentRecord) => { parentRecord.channels = channels; });
          const held = hello.childId ? localParentOf(hello.childId) : undefined;
          if (hello.childId && held) updateChild(held.parent.id, hello.childId, (child) => { child.channels = channels; });
        }
        // The harness's command line, as its adapter read it, which says which
        // arguments the session runs with now (issue #884).
        // The session's own record keeps it, which limits what it may give a child, and a child's record in its parent's registry keeps it too.
        if (hello.argv?.length) {
          const argv = [...hello.argv];
          mutateParent(session.parentId, (parentRecord) => { parentRecord.argv = argv; });
          const held = hello.childId ? localParentOf(hello.childId) : undefined;
          if (hello.childId && held) updateChild(held.parent.id, hello.childId, (child) => { child.argv = argv; });
        }
        // The hello's pane is where the adapter started, not necessarily where herdr reports the session now.
        void session.service.followPane?.();
        // A child a parent on another machine started holds the pane it says hello from while it stays connected (issue #244).
        if (hello.childId && hello.paneId) childSaidHello(socket, hello.childId, hello.paneId, { session: hello.session, herdr: ownPaneHerdr(hello) });
        // The same child is judged here, where its turn is, when its parent runs on another machine (issue #693).
        if (hello.childId && hello.paneId) judge.follow(socket, hello.childId, hello.paneId, { session: hello.session, herdr: ownPaneHerdr(hello) });
        // A brew upgrade with no hand-over leaves the daemon running, so each child's hello checks its own files again.
        if (hello.childId) repairTools(hello.childId);
        // A session this machine serves keeps the address a freeing gave it, even when the record its daemon holds was written again since: its peer book names it, so its own daemon serves its connection by that address (issue #347).
        if (!hello.childId) restorePeerAddress(session.parentId, hello.session);
        const set = subscribers.get(session.parentId) ?? new Set<net.Socket>();
        set.add(socket);
        subscribers.set(session.parentId, set);
        // Only a harness's adapter offers the session tools; a shell's `bellwether` command says hello too, and offers none.
        if (request.parent.accepts?.includes('tools')) for (const said of [...(helloWaits.get(session.parentId) ?? [])]) said();
        const tools = sessionTools(request.parent);
        const harnessStart = request.parent.harnessPid === undefined ? undefined : processStartTime(request.parent.harnessPid);
        attached.set(socket, { ...(harnessStart ? { harnessStart } : {}), parentId: session.parentId, parent: request.parent, client: request.client, ...(request.build ? { build: request.build } : {}), protocol: request.protocol, connectedAt: new Date(now()).toISOString(), tools: JSON.stringify(tools) });
        // The session that just said hello is part of the topology an observer sees (issue #332).
        topologyChanged();
        // An adapter from an adopted pane is there now, so the record no longer says the child has none (issue #149).
        const adoptedHere = adoptedParentOf(request.parent);
        if (adoptedHere?.where === 'here' && localParentOf(adoptedHere.childId)?.child.noAdapter) {
          updateChild(adoptedHere.parentId, adoptedHere.childId, (child) => {
            delete child.noAdapter;
          });
        }
        // A session a person resumed by hand in its own pane says hello from that
        // pane and names its session. herdr reported the agent before the harness
        // reported the session, so the event that named the agent carried none to
        // compare, and the record stayed exited with the adapter that ended. The
        // hello is what brings it back, with no second adoption (issue #529).
        const resumedHere = resumedChildFor(request.parent);
        if (resumedHere && hello.paneId && hello.session) await services.get(resumedHere.parentId)?.sessionSaidHello?.(hello.paneId, hello.session);
        const pending = session.service.pending();
        reply({ type: 'hello', protocol: ownProtocol, parentId: session.parentId, pid, pending, ...rosterFor(session.service, pending), version: BELLWETHER_VERSION, build: BELLWETHER_BUILD_ID, minProtocol: MIN_CLIENT_PROTOCOL, features: SERVED, tools });
        // A session restarted on another route or model, or whose restart failed,
        // reads what changed once, in its session. A session that is also a child
        // says hello from its own child server with its child id, and the notice
        // sits on its own record all the same, so that hello tells it too: without
        // it, the failure line doctor prints for the session never clears.
        if (readParent(session.parentId)?.restartStalled?.unconnected) mutateParent(session.parentId, (parentRecord) => void restartConnected(parentRecord));
        if (request.parent.accepts?.includes('message')) tellRestartNotice(session.parentId, socket);
        // A refused session hears once why it is not the child its environment names.
        if (refusal && request.parent.accepts?.includes('message') && socket.writable) {
          socket.write(formatReply({ type: 'message', message: { id: `ci_${crypto.randomBytes(4).toString('hex')}`, from: 'Bellwether', text: refusalNotice(refusal), at: new Date().toISOString() } }));
        }
        if (request.parent.childId) void judgeAgain(request.parent.childId).catch((error: unknown) => log(`could not judge the claims on a child again: ${(error as Error).message}`));
        // A hello from another herdr session while this session's children live elsewhere here: said once, at this hello (issue #504).
        const split = request.parent.accepts?.includes('message') ? splitNotice(readParent(session.parentId) ?? { children: [] }, ownPaneHerdr(hello)) : undefined;
        if (split && socket.writable) {
          socket.write(formatReply({ type: 'message', message: { id: `hs_${crypto.randomBytes(4).toString('hex')}`, from: 'Bellwether', text: split, at: new Date().toISOString() } }));
          log(`told session ${session.parentId} that its children here stay in another herdr session`);
        }
        // A child's session that reconnects, after a hand-over or a restart of its server, takes again what it has not read.
        // An adopted session's adapter, which says hello without a child id, takes them by the adoption of its pane.
        const replayTo = childIdOf(attached.get(socket) as Attached);
        // A child's session whose connection offers parent_report is heard again; one from a child's pane that offers none is judged once the grace passes (issue #552).
        const paneChild = replayTo ?? childAtPane(hello.paneId, hello.session);
        if (paneChild) {
          if (offersReport(paneChild)) muteHeard(paneChild);
          else judgeMuteLater(paneChild);
        }
        if (replayTo && request.parent.accepts?.includes('message')) {
          replayMessages(socket, replayTo);
          // A restart that gave up on this session's hello is done now that it came.
          const owner = localParentOf(replayTo);
          if (owner) updateChild(owner.parent.id, replayTo, (entry) => void restartConnected(entry));
          // A start that waits to hand this child its brief goes on now.
          for (const arrive of [...(arrivals.get(replayTo) ?? [])]) arrive();
        }
        // A new adapter process of a child ends what the earlier one held: its
        // keys went with it, so nothing can answer its requests, and the value
        // it opened has no one to delete the file (issue #320). On the machine
        // that runs a far child, the news goes to the machine that keeps its
        // record instead, and that one ends it there.
        if (replayTo && hello.instance) {
          const local = localParentOf(replayTo);
          if (local) endHeldByEarlierInstance(local.parent.id, local.child.id, hello.instance, now());
          else endAfar(replayTo, hello.instance);
        }
        // A sealed grant whose adapter was not connected when it was recorded goes out on the hello, so no value waits forever.
        if (replayTo) replaySecrets(socket, replayTo);
        // What the owner's watches committed while no adapter that takes them was here, oldest first (docs/design/watch-plugins.md).
        const helloEntry = attached.get(socket);
        if (helloEntry && request.parent.accepts?.includes('watch')) watchService?.replay({ ownerId: session.parentId, ...(replayTo ? { ownerChildId: replayTo } : {}) }, watchConnection(socket, helloEntry));
        return;
      }
      if (request.type === 'bye') {
        if (session) {
          subscribers.get(session.parentId)?.delete(socket);
          const remaining = subscribers.get(session.parentId);
          if (!remaining || remaining.size === 0) {
            session.service.stop();
            services.delete(session.parentId);
            if (remaining) leftDaemon(session.parentId);
            subscribers.delete(session.parentId);
            // A bye leaves the children with no watcher, so the quiet pass records their exits (issue #428).
            reconcileQuiet();
          }
        }
        socket.end();
        return;
      }
      if (request.type === 'drain') {
        reply({ type: 'closed' });
        socket.end();
        drain();
        return;
      }
      if (!session) {
        if (request.type === 'call') reply({ type: 'error', id: request.id, code: 'no_hello', message: 'say hello before calling a tool' });
        return;
      }
      if (request.type === 'receipt') {
        session.service.markRead(request.receipts);
        return;
      }
      if (request.type === 'watch') {
        const stop = session.service.watchPane(request.paneId, (status) => reply({ type: 'status', paneId: request.paneId, status }));
        const stops = paneWatches.get(socket) ?? [];
        stops.push(stop);
        paneWatches.set(socket, stops);
        return;
      }
      if (request.type === 'call') {
        if (drainingSince !== undefined) {
          reply({ type: 'result', id: request.id, error: 'the daemon is handing over to a newer one; call the tool again in a moment', retry: true });
          return;
        }
        try {
          // The daemon resolves the child id, so an adopted session that was freed still answers to its peer address.
          const hello = attached.get(socket)?.parent;
          // A refused claim's calls carry the inherited child id and pane too, and the daemon drops both (issue #877).
          const claimed = request.caller ?? {};
          const own = refusedClaims.has(socket) ? (({ childId: _childId, paneId: _paneId, ...rest }) => rest)(claimed) : claimed;
          const caller = effectiveCaller(own, hello);
          // An adapter older than agent_patch still calls the three names it
          // replaced, and keeps their old meaning for as long as this daemon
          // serves that adapter (issue #593). A newer adapter's call to one is refused by name.
          ({ tool: request.tool, args: request.args } = translateCall(request.tool, request.args, attached.get(socket)?.client));
          // A plugin's tool goes to the plugin that declared it, never to Bellwether's own tools.
          if (bus?.isPluginTool(request.tool) && hello) {
            const text = await bus.call(sessionKeyOf(hello), request.tool, request.args);
            reply({ type: 'result', id: request.id, text });
            return;
          }
          const relayed = request.tool === 'parent_report' ? await relayCall(request.args, caller, hello?.session) : request.tool === RETIRE_TOOL ? await relayRetire(request.args, caller) : request.tool === 'agent_teleport' ? await relayTeleport(request.args, caller) : request.tool === RESTART_TOOL ? await relayRestart(request.args, caller, hello) : request.tool === COMPACT_TOOL ? await relayCompact(request.args, caller) : request.tool === FREE_TOOL ? await relayFreeSelf(request.args, caller) : request.tool === PEER_SEND_TOOL || request.tool === 'agent_send' ? await relayPeerSend(request.args, caller, hello, request.tool) : request.tool === SECRET_REQUEST_TOOL ? await relaySecretRequest(request.args, caller) : request.tool === REQUEST_DEPTH_TOOL ? relayDepthRequest(request.args, caller) : request.tool === SECRET_TAKEN_NOTICE ? relaySecretTaken(request.args, caller) : request.tool === SECRET_DROPPED_NOTICE ? relaySecretDropped(request.args, caller) : undefined;
          const text = relayed ?? (await session.service.tool(request.tool, request.args, caller));
          reply({ type: 'result', id: request.id, text });
          // A spawn or a stop may have added or removed the last child on a host.
          links.sync();
          // An adoption gives a session here a parent, and a stop takes it away.
          if (request.tool === 'agent_adopt' || request.tool === 'agent_stop' || request.tool === FREE_TOOL || request.tool.startsWith('watch_')) pushTools();
        } catch (error) {
          reply({ type: 'result', id: request.id, error: (error as Error).message, ...(error instanceof UnknownTool ? { code: 'unknown_tool' } : {}) });
        }
      }
    };

    const forget = (): void => {
      relaySubscription?.();
      relaySubscription = undefined;
      relaySubscribers.delete(socket);
      const attachedGone = pluginSockets.get(socket);
      if (attachedGone) {
        pluginSockets.delete(socket);
        bus?.disconnected(attachedGone.name, attachedGone.connection);
      }
      forgetSocket(socket);
    };
    socket.on('error', forget);
    socket.on('close', forget);
  });

  // This daemon is the one process that sees a record a drain left honoured, so
  // it removes that record for its own socket, and it does so before the socket
  // answers. A client connects the moment the socket accepts, and one that
  // arrives in between reads a drain this daemon has already honoured
  // (issue #431). A record naming another socket stays.
  const drained = readDrain(home);
  clearDrain(home, options.socketPath);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  }).catch((error: Error) => {
    // This daemon never took the socket, so the record it cleared goes back for
    // the next client.
    if (drained && path.resolve(drained.socket) === path.resolve(options.socketPath)) writeDrain(drained, home);
    throw error;
  });
  fs.chmodSync(options.socketPath, 0o600);
  links.start(acceptRelayed);
  // Each write this daemon makes to the registry, and each relay link it opens, drops or brings up, is a topology change (issue #332).
  const stopListening = onStoreChanged(topologyChanged);
  const stopLinkListening = links.onStatus(topologyChanged);
  // A record another machine took stops this daemon collecting for that session at once, not at the end of the crossing (issue #819).
  const stopReleased = onParentReleased(() => links.sync());
  // Every upgrade ends in a hand-over, so a new daemon checks every child's files once.
  repairTools();
  // A child whose session is not connected has no watcher, so this daemon reads the panes once at its start (issue #428).
  reconcileQuiet();
  // A daemon that starts judges each live child on this machine once the grace passes, so a child whose adapter never says hello again is told to its parent (issue #552).
  for (const record of listParents()) for (const child of record.children) if (!child.exitedAt && hostOf(child) === LOCAL_HOST) judgeMuteLater(child.id);
  // And each child here whose parent runs on another machine, which hears the finding as a verdict.
  for (const relay of listRelayRecords()) if (!relay.retiredAt && !relay.freed) judgeMuteLater(relay.childId);
  // The watches the daemon owns come from their presets first (issue #595), then every watch on this machine starts from its committed cursor, whoever connects first (docs/design/watch-plugins.md).
  await watchService.armDaemonWatches();
  supervisor.armAll();
  for (const record of listParents()) if (record.holder === 'schedule' && record.children.some((child) => !child.exitedAt)) watchScheduleHolder(record);
  // The clock reads every job at its first pass, which is the catch-up tick for each job that came due while no daemon ran (docs/design/scheduled-spawns.md).
  void scheduleClock.start().catch((error: Error) => log(`the schedule clock stopped: ${error.message}`));
  // Each workflow a daemon left running replays in a new runner, and an end whose notice never went out sends it now.
  workflowEngine.resumeAll();
  // A watch the daemon owns hears of each machine that gains or loses child records.
  const stopMachines = onStoreChanged(() => supervisor.tellMachines());

  return {
    socketPath: options.socketPath,
    pid,
    get closed() {
      return closed;
    },
    close,
    parents: () => [...services.keys()],
    connections: () => sockets.size,
    whenClosed: () => closedPromise,
    relay: () => links.states(),
    get draining() {
      return drainingSince !== undefined;
    },
  };
}

/** How long herdr has to name a pane's shell when a child's claimants are judged again. Until then, and without an answer, each claim holds. */
const CLAIM_HERDR_MS = 2_000;

/** How long a child's session has to take a parent's message, before the daemon types it into the pane instead. */
export const MESSAGE_ACK_MS = 5_000;

import { canConnect } from './connect.ts';
export { canConnect };

/** Whether a lock names a daemon that still runs. */
export function daemonIsLive(home: string): boolean {
  const record = readLock(home);
  return Boolean(record && isAlive(record.pid));
}
