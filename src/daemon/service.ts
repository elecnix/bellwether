// A parent service: everything the daemon keeps for one parent session. The
// herdr-backed service wraps the same tool list, watcher and outbox the
// adapters used to run in-process; the daemon now runs it once for every
// client of the session, and tests pass a fake in its place.
import type { SessionConnections } from '../core/running-session.ts';
import type { PeerAnswerOut } from '../core/peer-link.ts';
import type { DepthUpstream } from '../core/depth.ts';
import type { GatewayReport } from '../core/gateway.ts';
import { childrenClient, ownPaneFields, ownPaneHerdr } from '../core/herdr-link.ts';
import type { ActivityBook } from '../core/turn-clock.ts';
import { HerdrClient } from '../core/herdr-client.ts';
import { localMachineId } from '../core/machine-identity.ts';
import { LOCAL_HOST, hostOf, knownHosts, machineClients } from '../core/machine.ts';
import type { ChildRecord } from '../core/types.ts';
import { askStartedHold, reclaimRemote, remoteOps } from '../core/remote.ts';
import { followParentPane } from '../core/parent-pane.ts';
import { armPendingRestarts, armRestartFromAfar, type RestartHooks } from '../core/restart.ts';
import { armCompactFromAfar, armPendingCompacts, type CompactDoor, type CompactHooks } from '../core/compact.ts';
import { recoverCrossings } from '../core/recover-crossing.ts';
import { armPendingTeleports, armTeleportFor } from '../core/teleport.ts';
import { moveEndpoints } from '../core/move-endpoint.ts';
import { armParentTeleport, abandonParentCrossing, finishParentCrossing, movedNotice } from '../core/parent-crossing.ts';
import { crossingFar } from '../core/parent-crossing-far.ts';
import { emptyParent, mutateParent, parentId, readParent, saveParent } from '../core/registry.ts';
import { Watcher } from '../core/watcher.ts';
import { resendDepthGrants, runBellwetherTool, settleForwardedDepth, type ToolContext, type WorkflowToolsPort } from '../integrations/tools.ts';
import { grantedCeiling } from '../core/depth.ts';
import type { ScheduleHooks } from '../integrations/cron-tools.ts';
import { rosterDue, rosterOf, type RosterChild } from '../core/roster.ts';
import type { CallerIdentity, OutboxEntry } from '../core/types.ts';
import type { ParentHello } from './protocol.ts';
import type { RelayLinks } from './relay-links.ts';
import type { Inbox, InboxAnswer } from '../core/send.ts';
import type { SessionReach } from '../core/adopted-session.ts';
import type { HolderCheck } from '../core/dead-holder.ts';
import type { RelayRetireAsk } from '../core/retire.ts';
import type { SecretTransport } from '../core/secrets.ts';
import type { WatchService } from './watch-service.ts';

export interface ParentService {
  /** Run one Bellwether tool for a client, and return its text. `caller` says who asked. */
  tool(name: string, args: Record<string, unknown>, caller: CallerIdentity): Promise<string>;
  /** Mark receipts read, which settles their outbox entries. */
  markRead(receipts: string[]): void;
  /** Subscribe to new events. One handler per service, set by the daemon. */
  onEvents(handler: (entries: OutboxEntry[]) => void): void;
  /** Unread entries, ready to send again after a reconnect. */
  pending(): OutboxEntry[];
  /**
   * The parent's live children for the roster line of an alert about to go
   * out, which names the children in `named`. Undefined when no line is due:
   * nothing to say, the same line as the last one, or too soon after it.
   * A roster this returns counts as sent.
   */
  roster?(named: string[]): RosterChild[] | undefined;
  /** Clean up after a child that asked to be retired and has exited, as its exit would (issue #227). It settles once the cleanup ends. */
  retire?(childId: string): Promise<void>;
  /** Start the wait for a teleport a child on another machine asked for, which the record now holds (issue #226). */
  teleport?(childId: string): void;
  /** Start the wait for a restart a child on another machine asked for, which the record now holds (issue #880). */
  restart?(childId: string): void;
  /** The hooks this service restarts with, which a request a far child relayed asks its card and its wait of (issue #884). */
  restartHooks?(): RestartHooks;
  /** Start the wait for a compaction a child on another machine asked for, which the record now holds. */
  compact?(childId: string): void;
  /** Drop what this service's watcher holds for a child that left the registry, such as one it freed. */
  forget?(childId: string): void;
  /**
   * Settle each depth request this session forwarded to its parent on another
   * machine whose answer the relay record here holds now (issue #843).
   */
  depthAnswered?(): Promise<void>;
  /**
   * A connected adapter said hello from a pane and named its session, so a child
   * this session holds by adoption that waits there for that session may come
   * back to it, even though herdr named the agent before the session (issue #529).
   */
  sessionSaidHello?(paneId: string, session: string): Promise<void>;
  /** Take up a child another parent handed to this session's registry, and watch its pane now. */
  adopted?(childId: string): void;
  /**
   * Read this session's pane back from its own herdr and write it on the record
   * (issue #479). The daemon calls it after a hello, and the watcher when herdr
   * reports an agent or a closed pane that belongs to no child.
   */
  followPane?(): Promise<void>;
  /** Report one pane's status changes, and stop when the returned function runs. */
  watchPane(paneId: string, handler: (status: string) => void): () => void;
  /**
   * The herdr connections this service's watcher and tools hold open now, for
   * doctor's leak check (issue #407). Undefined when a fake service holds none.
   */
  herdrConnections?(): number;
  stop(): void;
}

/** What the daemon lends every parent service: the connections to remote hosts it holds. */
export interface ServiceDeps {
  links?: RelayLinks;
  /**
   * Push a message into this session's own adapter, as agent_send does for a
   * child. Answers whether a connected adapter took it (issue #383).
   */
  notifySelf?: (parentId: string, text: string) => boolean;
  /** The daemon's log, for what a tool does that a person may need to trace, such as a move. */
  log?: (message: string) => void;
  /** The daemon's way into a child's own session, for a parent's message. */
  inbox?: Inbox;
  /** Whether a Bellwether adapter from a pane on this machine is connected, so an adoption can say whether the session can report. */
  sessionReach?: (paneId: string) => SessionReach;
  /** The gateway the adapters connected from a pane report, and a child's (issue #813). */
  sessionGateway?: (paneId: string) => GatewayReport | undefined;
  childGateway?: (childId: string) => GatewayReport | undefined;
  /** Whether the adapter connected from an adopted pane on this machine takes a parent's message, or undefined when none is. */
  sessionMessages?: (paneId: string) => boolean | undefined;
  /** The way to a child's adapter for a secret, on this machine or through the relay. */
  secretTransport?: SecretTransport;
  /** Leave the answer to a link request from another machine in this machine's relay outbox (issue #836). */
  peerAnswer?: (answer: PeerAnswerOut) => Promise<string>;
  /**
   * Drop a freed child from the watcher of the parent whose registry changed,
   * whoever asked for the freeing: a child that frees itself runs the call
   * from its own service, and the watcher that must forget is its parent's.
   */
  freed?: (parentId: string, childId: string) => void;
  /**
   * The registry ids on this machine that a child's own session is connected
   * under: a child record herdr reported no session for has only its child
   * id and its pane to be found by, and only the daemon holds those
   * (issue #394).
   */
  ownRecords?: (child: ChildRecord) => readonly string[];
  /** The daemon's watches, for the watch tools and a retiring child's watches (docs/design/watch-plugins.md). */
  watches?: WatchService;
  /** The daemon's workflow tools. */
  workflows?: WorkflowToolsPort;
  /** End the scheduled jobs a retiring child owns (issue #631). */
  endJobs?: (child: ChildRecord) => Promise<void>;
  /** The job store and the clock, for the cron tools (issue #630). */
  schedules?: ScheduleHooks;
  /** Tell the session whose registry an adopted child arrived in to watch it now (a retirement's hand-over). */
  adopted?: (parentId: string, childId: string) => void;
  /** Tell the session whose registry a child left to forget it (a retirement's hand-over). */
  childrenLeft?: (parentId: string, childId: string) => void;
  /** Whether the parent a record names as a pane's holder still runs, so an adoption can take the pane of one that no longer does. */
  holderCheck?: HolderCheck;
  /**
   * The daemon's turn clocks (issue #693). A child's adapter writes its
   * events through its own session's tool call, and the parent's watcher reads
   * them, so every service of one daemon gets the same book.
   */
  activity?: ActivityBook;
  /** This machine's relay outbox, for a depth request this session forwards to its parent on another machine (issue #843). */
  depthUpstream?: DepthUpstream;
  /** Wait for a restarted session's hello to push the notice that carries its nudge, and hear the session's answer. */
  noticeTold?: (noticeId: string, signal: AbortSignal) => Promise<InboxAnswer | undefined>;
  /** The daemon's door into a pi session's adapter, for agent_compact. */
  compactDoor?: CompactDoor;
  /** How long the daemon waits for a just-started session to connect, which a restart's nudge waits as well. */
  sessionWaitMs?: number;
  /** Wait for an adapter of a restarted session to say hello, which tells a restart the session's channel came back (issue #860). */
  sessionHello?: (parentId: string, signal: AbortSignal) => Promise<boolean>;
  /** The deferred acts the daemon runs, shared by every service. */
  liveActs?: Set<string>;
  /** The sessions connected to this daemon, for the check before a start (issue #1023). */
  connections?: SessionConnections;
  /** The same for a child's adapter, which a child's restart waits for. */
  childHello?: (childId: string, signal: AbortSignal) => Promise<boolean>;
}

export type ServiceFactory = (parent: ParentHello, id: string, deps: ServiceDeps) => ParentService;

/** The herdr-backed service, one per parent session. */
export function createHerdrService(parent: ParentHello, id: string, deps: ServiceDeps = {}): ParentService {
  const existing = readParent(id);
  // The ceiling a hello brings is the one the spawn put in the environment. A grant from a parent on
  // another machine raised it later (issue #610), so the same child keeps the larger of the two.
  const kept = existing && existing.childId === parent.childId ? existing.maxDepth : undefined;
  const ceiling = parent.maxDepth === undefined || parent.depth === 0 ? undefined : Math.max(parent.maxDepth, kept ?? 0, grantedCeiling(parent.childId) ?? 0);
  const identity = { ...(parent.childId ? { childId: parent.childId } : {}), ...(ceiling === undefined ? {} : { maxDepth: ceiling }) };
  const record = existing ?? saveParent(emptyParent(parent.harness, parent.session, parent.cwd, { host: parent.host, machineId: localMachineId(), paneId: parent.paneId, workspaceId: parent.workspaceId, ...ownPaneFields(parent), depth: parent.depth, ...identity }));
  // A record an older release wrote carries no machine id, and this hello proves the session runs here (issue #309).
  if (record.machineId === undefined) mutateParent(record.id, (parentRecord) => { parentRecord.machineId = localMachineId(); });
  // A session resumed under a new spawn carries the child id and ceiling that spawn gave it.
  if (existing && Object.entries(identity).some(([key, value]) => existing[key as keyof typeof identity] !== value)) saveParent(Object.assign(existing, identity));
  // The session's own pane lives in the herdr its hello names. Its children live where src/core/herdr-link.ts
  // says, which is that herdr unless live children of this session already sit in another (issue #504).
  const ownPane = new HerdrClient({ socketPath: ownPaneHerdr(parent) });
  const client = childrenClient(record.id, ownPaneHerdr(parent));
  // A parent's own pane, followed by the session id herdr reports (issue #479).
  // The passes that call it arrive in bursts, so one runs at a time and a later
  // one asks for a single more pass once it ends.
  let following: Promise<void> | undefined;
  let followAgain = false;
  const followPane = (): Promise<void> => {
    if (following) {
      followAgain = true;
      return following;
    }
    const run = (async (): Promise<void> => {
      try {
        do {
          followAgain = false;
          const agents = await ownPane.agentList().catch((error: unknown) => {
            deps.log?.(`could not read the agents herdr lists for session ${record.id}: ${(error as Error).message}`);
            return undefined;
          });
          if (agents) followParentPane(record.id, agents, { connected: true, ...(deps.log ? { log: deps.log } : {}) });
        } while (followAgain);
      } finally {
        following = undefined;
      }
    })();
    following = run;
    return run;
  };
  let handler: ((entries: OutboxEntry[]) => void) | undefined;
  // One client per herdr host, shared by the tools and the watcher, so a
  // machine's bridge is dialled per request and its profile looked up once.
  const clientFor = machineClients(client);
  const remote = remoteOps(undefined, {}, deps.links);
  const relayState = deps.links ? (host: string) => deps.links?.state(host) : undefined;
  // While this session's own restart waits for a quiet turn end, its events
  // stay unread in the outbox: each one would start another turn (issue #188).
  let holding = false;
  const watcher = new Watcher({ client, clientFor, parentId: record.id, ...(deps.activity ? { activity: deps.activity } : {}), onEntries: (entries) => (holding ? undefined : handler?.(entries)), ownPaneEvent: () => void followPane(), cleanupRemote: (child) => remote.cleanup(child), reclaimRemote: (child) => reclaimRemote(remote, record.id, child), confirmRemote: (child) => askStartedHold(remote, record.id, child), childrenChanged: () => deps.links?.sync(), relayState, sameMachine: deps.links ? (a: string, b: string) => (deps.links as NonNullable<typeof deps.links>).sameMachine(a, b) : undefined, remoteLastMessage: (child) => remote.lastMessage(child), ...(deps.watches ? { removeWatches: async (child: ChildRecord) => void (await (deps.watches as WatchService).removeOwned({ childId: child.id }, `the retirement of ${child.name}`)) } : {}), ...(deps.endJobs ? { endJobs: deps.endJobs } : {}), ...(deps.links ? { retireFar: (host: string, ask: RelayRetireAsk) => (deps.links as NonNullable<typeof deps.links>).retire(host, ask), answerFar: (child: ChildRecord) => (deps.links as NonNullable<typeof deps.links>).answer(hostOf(child), { parentId: record.id, childId: child.id }) } : {}) });
  // A remote child's reports and reads both go over the connection the daemon holds to its machine.
  // A restart the caller asked for runs after the tool answered, and stops
  // with the service. One act per target, so a second request joins the first.
  const restartStop = new AbortController();
  const restartJobs = new Map<string, Promise<void>>();
  // A restart of a child on another machine goes over the relay connection this daemon holds to its machine.
  const relayRestart = remote.restart;
  const restart: RestartHooks = {
    signal: restartStop.signal,
    // A restarted session's nudge goes the way agent_send's message does, so an act armed again after a daemon stopped sends it too.
    ...(deps.inbox ? { inbox: deps.inbox } : {}),
    herdrFor: clientFor,
    ...(relayRestart ? { relay: (host, ask) => relayRestart(host, ask) } : {}),
    ...(deps.noticeTold ? { noticeTold: deps.noticeTold } : {}),
    ...(deps.notifySelf ? { notifySelf: deps.notifySelf } : {}),
    ...(deps.sessionWaitMs !== undefined ? { sessionWaitMs: deps.sessionWaitMs } : {}),
    ...(deps.sessionHello ? { sessionHello: deps.sessionHello } : {}),
    ...(deps.childHello ? { childHello: deps.childHello } : {}),
    ...(deps.liveActs ? { liveActs: deps.liveActs } : {}),
    connections: deps.connections,
    reset: (childId) => watcher.reset(childId),
    hold: (held) => {
      if (holding === held) return;
      holding = held;
      // A restart that gave up hands the session what waited.
      const waiting = held ? [] : watcher.pendingEntries();
      if (waiting.length) handler?.(waiting);
    },
    held: () => (holding ? watcher.pendingEntries().length : 0),
    defer: (key, job) => {
      if (restartJobs.has(key)) return;
      const running = job()
        .catch(() => undefined)
        .finally(() => restartJobs.delete(key));
      restartJobs.set(key, running);
    },
  };
  const relayCompact = remote.compact;
  const compact: CompactHooks = {
    ...restart,
    ...(deps.compactDoor ? { door: deps.compactDoor } : {}),
    ...(relayCompact ? { relayCompact: (host, ask) => relayCompact(host, ask) } : {}),
    ownClient: ownPane,
    ...(deps.notifySelf ? { notifySelf: deps.notifySelf } : {}),
  };
  const context: ToolContext = { client, clientFor, knownHosts: () => knownHosts(), parentId: record.id, watcher, ...(deps.activity ? { activity: deps.activity } : {}), remote, relayState, restart, compact, log: deps.log, inbox: deps.inbox, ...(deps.freed ? { freed: deps.freed } : {}), ...(deps.ownRecords ? { ownRecords: deps.ownRecords } : {}), ...(deps.adopted ? { adopted: deps.adopted } : {}), ...(deps.childrenLeft ? { childrenLeft: deps.childrenLeft } : {}), ...(deps.secretTransport ? { secretTransport: deps.secretTransport } : {}), ...(deps.peerAnswer ? { peerAnswer: deps.peerAnswer } : {}), ...(deps.sessionReach ? { sessionReach: deps.sessionReach } : {}), ...(deps.sessionGateway ? { sessionGateway: deps.sessionGateway } : {}), ...(deps.childGateway ? { childGateway: deps.childGateway } : {}), ...(deps.sessionMessages ? { sessionMessages: deps.sessionMessages } : {}), ...(deps.holderCheck ? { holderCheck: deps.holderCheck } : {}), ...(deps.watches ? { watches: deps.watches } : {}), ...(deps.schedules ? { schedules: deps.schedules } : {}), ...(deps.workflows ? { workflows: deps.workflows } : {}), ...(deps.depthUpstream ? { depthUpstream: deps.depthUpstream } : {}), ...(deps.links ? { relayWatch: (host: string, parentId: string, childId: string, args: Record<string, unknown>) => (deps.links as NonNullable<typeof deps.links>).watchAdd(host, parentId, childId, args), relayGive: (host: string, ask: RelayGiveAsk) => (deps.links as NonNullable<typeof deps.links>).give(host, ask), syncLinks: () => deps.links?.sync() } : {}) };
  const paneWatches = new Set<{ close: () => void }>();
  watcher.start();
  // Each time the relay to a machine comes up, confirm the claims this parent holds there by
  // adoption (issue #257). A link already up when the service starts counts as just connected.
  // And send again each depth grant whose answer that machine never gave (issue #610).
  const resend = (host: string): void => {
    void resendDepthGrants(context, (granted) => deps.links?.sameMachine(granted, host) ?? granted === host).catch((error: Error) => deps.log?.(`depth: resending grants to machine ${host} failed: ${error.message}`));
  };
  const stopConfirming = deps.links?.onConnected((host, fresh) => {
    if (!fresh) return;
    watcher.relayUp(host);
    resend(host);
  });
  for (const state of deps.links?.states() ?? []) {
    if (state.status !== 'connected') continue;
    watcher.relayUp(state.host);
    resend(state.host);
  }
  // A depth request this session forwarded, whose answer reached this machine while no service ran for it (issue #843).
  void settleForwardedDepth(context, { resend: true }).catch((error: Error) => deps.log?.(`depth: settling forwarded requests failed: ${error.message}`));
  // Finish a restart a daemon stopped part of the way through.
  armPendingRestarts(client, record, restart);
  // And a compaction: one waiting on a turn is armed again, and one the act took gives up as lost.
  armPendingCompacts(client, record, compact);
  // A teleport this session asked for itself, which a stopped daemon never ran (issue #226).
  const teleportDeps = { connections: deps.connections, clientFor, endpointFor: moveEndpoints(), knownHosts: () => knownHosts(), registerFor: (parentId: string) => (child: ChildRecord, brief?: string, settings?: Parameters<typeof remote.register>[3], channels?: Parameters<typeof remote.register>[4]) => remote.register({ id: parentId }, child, brief, settings, channels), resolveRemoteRoute: (host: string, request: Parameters<typeof remote.route>[1]) => remote.route(host, request), remoteMainWorktree: remote.mainWorktree, cleanupRemote: (child: ChildRecord) => remote.cleanup(child), tree: { far: crossingFar(), ...(deps.log ? { log: deps.log } : {}) }, log: deps.log, ...(deps.inbox ? { inbox: deps.inbox } : {}), from: 'Bellwether, at your own request' };
  // Every teleport this parent asked for on a child that works waits here, wherever the child runs (issue #398).
  // And one a child on another machine asked for itself over the relay: its own session is on that machine's daemon (issue #226).
  for (const child of readParent(record.id)?.children ?? []) {
    if (!child.teleportRequest) continue;
    if (child.teleportRequest.by === 'parent' || hostOf(child) !== LOCAL_HOST) armTeleportFor(teleportDeps, record.id, child.id, restart);
  }
  armPendingTeleports({ connections: deps.connections, clientFor, endpointFor: moveEndpoints(), knownHosts: () => knownHosts(), registerFor: (parentId) => (child, brief, settings, channels) => remote.register({ id: parentId }, child, brief, settings, channels), remoteMainWorktree: remote.mainWorktree, cleanupRemote: (child) => remote.cleanup(child), log: deps.log, ...(deps.inbox ? { inbox: deps.inbox } : {}), from: 'Bellwether, at your own request' }, record, restart);
  // The notice a session reads when it comes back on another machine (issue #383).
  const notice = movedNotice(record);
  if (notice && deps.notifySelf?.(record.id, notice)) {
    mutateParent(record.id, (current) => {
      current.movedNoticeAt = new Date().toISOString();
    });
  }
  // A parent teleport this session asked for itself, which a stopped daemon never ran (issue #383).
  const crossingDeps = { connections: deps.connections, clientFor, endpointFor: moveEndpoints(), knownHosts: () => knownHosts(), far: crossingFar(), log: deps.log };
  armParentTeleport({ ...crossingDeps, restart }, readParent(record.id) ?? record);
  // A crossing this record still marks: the destination finishes the tells and
  // the commit, and a source that still serves the tree undoes its own.
  const marked = readParent(record.id) ?? record;
  if (marked.crossing && !marked.releasedAt) {
    if (marked.crossing.stage === 'taken' || marked.crossing.stage === 'started') {
      void finishParentCrossing(crossingDeps, marked).catch((error: unknown) => deps.log?.(`parent crossing: finishing ${record.id} failed: ${(error as Error).message}`));
    } else {
      void abandonParentCrossing(crossingDeps, marked).catch((error: unknown) => deps.log?.(`parent crossing: undoing ${record.id} failed: ${(error as Error).message}`));
    }
  }
  // Finish or undo a move or a teleport a stopped daemon left half done (issue #226).
  void recoverCrossings({ connections: deps.connections, clientFor, endpointFor: moveEndpoints(), knownHosts: () => knownHosts(), registerRemote: (child, brief, settings, channels) => remote.register({ id: record.id }, child, brief, settings, channels), resolveRemoteRoute: (host, request) => remote.route(host, request), cleanupRemote: (child) => remote.cleanup(child), tree: { far: crossingFar(), ...(deps.log ? { log: deps.log } : {}) }, log: deps.log }, record.id).then((done) => {
    for (const recovery of done) if (recovery.outcome !== 'unknown') watcher.reset(recovery.childId);
  });
  // A session whose restart failed is connected again, so it came back by hand.
  // A failure that left the session a notice keeps its record until the session
  // reads that notice, which is what clears both (src/core/restart.ts).
  const cameBack = readParent(record.id);
  if (cameBack?.restartFailed && !cameBack.restartNotice) {
    mutateParent(record.id, (parentRecord) => {
      delete parentRecord.restartFailed;
    });
  }
  return {
    tool: (name, args, caller) => runBellwetherTool(context, name, args, caller),
    markRead: (receipts) => {
      for (const receipt of receipts) watcher.markRead(receipt);
    },
    onEvents: (next) => {
      handler = next;
    },
    pending: () => watcher.pendingEntries().map((entry) => ({ ...entry, deliveredAt: undefined })),
    // The registry file is the record of each child's newest state; the daemon is its only writer.
    roster: (named) => {
      let due: RosterChild[] | undefined;
      mutateParent(record.id, (current) => {
        const roster = rosterOf(current.children);
        const sent = rosterDue(roster, named, current.rosterSent, Date.now());
        if (!sent) return;
        current.rosterSent = sent;
        due = roster;
      });
      return due;
    },
    retire: (childId) => watcher.childStopped(childId),
    teleport: (childId) => {
      armTeleportFor(teleportDeps, record.id, childId, restart);
    },
    restart: (childId) => {
      armRestartFromAfar(record.id, childId, restart);
    },
    restartHooks: () => restart,
    compact: (childId) => {
      armCompactFromAfar(record.id, childId, compact);
    },
    depthAnswered: () => settleForwardedDepth(context),
    followPane,
    forget: (childId) => {
      watcher.forget(childId);
    },
    sessionSaidHello: (paneId, session) => watcher.helloInPane(paneId, session),
    adopted: (childId) => {
      watcher.adopted(childId);
    },
    herdrConnections: () => client.openConnections() + (clientFor.openConnections?.() ?? 0),
    watchPane: (paneId, handler) => {
      const controller = new AbortController();
      const watch = { close: () => controller.abort() };
      paneWatches.add(watch);
      void client
        .subscribe([{ type: 'pane.agent_status_changed', pane_id: paneId }], (event) => {
          const id = event.data['pane_id'];
          const status = event.data['agent_status'];
          if (id === paneId && typeof status === 'string') handler(status);
        }, controller.signal)
        .catch((error: unknown) => {
          paneWatches.delete(watch);
          handler(`unavailable: ${String(error)}`);
        });
      return () => {
        paneWatches.delete(watch);
        controller.abort();
      };
    },
    stop: () => {
      restartStop.abort();
      stopConfirming?.();
      for (const watch of paneWatches) watch.close();
      paneWatches.clear();
      watcher.stop();
    },
  };
}

export const defaultServiceFactory: ServiceFactory = createHerdrService;

import type { RelayGiveAsk } from '../core/give.ts';

/** The parent id a hello stands for, so a resumed session finds its children. */
export function parentIdOf(parent: ParentHello): string {
  return parentId(parent.harness, parent.session);
}
