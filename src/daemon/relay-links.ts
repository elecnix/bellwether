// The parent's side of the relay. For each machine that runs a child of a
// parent this daemon holds, the daemon keeps one SSH connection open to that
// machine, through the operator's SSH configuration, the same way a spawn
// reaches it. The far end runs `bellwether relay-bridge`, which joins the
// connection to that machine's daemon socket, so the two daemons speak the
// daemon protocol to each other. This daemon subscribes to the reports that
// wait there for its parents, writes each into the parent's spool once per
// receipt, and acknowledges it, so the child's machine never connects out.
//
// A connection that fails or drops is retried with backoff, and its state is
// kept per host: connected or reconnecting, the last error, and when the
// parent last held every report that waited there. `bellwether doctor` and
// the daemon log both show it, and a parent's reads of a remote child's
// transcript go over the same connection.
import { cutStart } from '../core/cut-text.ts';
import { parseHandles, type HandleAsk } from '../core/handle-ask.ts';
import { parseGatewayReport, type GatewayReport } from '../core/gateway.ts';
import { RELAY_DEPTH_FORWARD, RELAY_SELF_COMPACT, RELAY_SELF_RESTART, RELAY_VERDICT, RELAY_VERDICT_ENDS } from '../core/tool-names.ts';
import type { RelayCompactAnswer, RelayCompactAsk } from '../core/compact.ts';
import { COMPACT_ACT_BOUND_MS } from '../core/requests.ts';
import { toolPath } from '../core/tool-path.ts';
import { contestedRefusal, farRecordHeld as heldAgain, farRecordLost, reclaimsFarRecord } from '../core/authority.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import { departuresOf } from '../core/departures.ts';
import { LOCAL_HOST, MachineNames, hostOf, resolveMachine, type MachineResolver } from '../core/machine.ts';
import { store } from '../core/store/index.ts';
import { listParents, readParent, updateChild } from '../core/registry.ts';
import { adoptionClaim } from '../core/adopt.ts';
import { EXIT_255_NOTE, ONLY_A_WARNING, farErrorLine, relayBridgeArgv, releaseAdvice } from '../core/ssh.ts';
import { hasAgent } from '../core/ssh-agent.ts';
import { endingOf } from '../core/link-ending.ts';
import type { ChildRecord, DialogDecision } from '../core/types.ts';
import { DAEMON_PROTOCOL, MAX_DAEMON_FRAME_BYTES, MIN_RELAY_PROTOCOL, formatRequest, type DaemonReply, type DaemonRequest, type InboxMessage, type RelayMessageAnswer, type RelayAdoptAnswer, type RelayHostState, type RelayReport, type RelayForwardAnswer, nextStartOf } from './protocol.ts';
import { featureNamed } from './features.ts';
import { BRIEF_SESSION_WAIT_MS, type InboxAnswer, type InboxOptions } from '../core/send.ts';
import { ClaimRefused, FarPredates, type PaneClaim, type StartedAsk, type StartedHold } from '../core/pane-claims.ts';
import { STARTUP_TIMEOUT_MS } from '../core/spawn.ts';
import { RelayAnswerLost } from '../core/relay-answer.ts';
import type { RelayRetireAnswer, RelayRetireAsk } from '../core/retire.ts';
import type { RelayGiveAnswer, RelayGiveAsk } from '../core/give.ts';
import { retireAnswerReceipt, unheldAnswer } from '../core/relay-records.ts';
import type { RelayConsultAnswer, RelayConsultAsk } from '../core/knowledge-resume.ts';
import type { RelayRestartAgainAsk, RelayRestartAnswer, RelayRestartAsk, RelayRestartChild } from '../core/restart.ts';
import type { SecretDelivery } from '../core/secrets.ts';
import type { DroppedMirror, RelayFreeAsk } from '../core/free.ts';
import type { FarDepthAnswer, FarDepthAsk } from '../core/depth.ts';
import type { DepartureAnswer, DepartureAsk, OwnedWorkflow } from '../core/workflow-departure.ts';
import type { RelayPeerAnswer, RelayPeerAsk } from '../core/peer-link.ts';
import { askKept, listPeerBooks, sessionAddresses } from '../core/peers.ts';

export interface RelayLinksOptions {
  /** Turns a child's herdr machine into its SSH target. Defaults to herdr's saved machines. */
  resolve?: MachineResolver;
  /** The ssh binary. Defaults to `ssh` on PATH, which is what tests replace. */
  ssh?: string;
  log?: (message: string) => void;
  now?: () => number;
  /** The first reconnect delay. Each failure doubles it, up to maxDelayMs. */
  initialDelayMs?: number;
  maxDelayMs?: number;
  /** How long a read waits for a connection and its answer. */
  readTimeoutMs?: number;
  /**
   * How often the parent writes a heartbeat line on each connection. The
   * bridge on the child's machine exits after three intervals without a
   * line, so a connection that died without closing ends there too.
   */
  heartbeatMs?: number;
  /** The environment each ssh inherits. Defaults to the daemon's own, whose SSH_AUTH_SOCK decides whether ssh has an agent. */
  env?: NodeJS.ProcessEnv;
  /**
   * The machines herdr has named to this daemon. Defaults to a table of this
   * relay's own, which learns every machine it resolves, so that a machine a
   * record names by herdr id and another names by its label is one machine
   * with one connection (issue #396).
   */
  names?: MachineNames;
  /**
   * The daemon protocol this relay offers on each subscribe, and steps down
   * from when a far daemon refuses a newer one (issue #414). Defaults to this
   * install's own; a mixed-fleet drill passes the protocol its daemon claims.
   */
  protocol?: number;
}

/** What the daemon does with a report that arrived: take it, or refuse it for good. */
/** What the parent's daemon makes of a relayed entry. A retirement request takes git's answers, so it settles later. */
/** How long a link closed gracefully gives ssh to exit on its own before it is killed. */
export const CLOSE_GRACE_MS = 2_000;

export type AcceptRelayed = (host: string, report: RelayReport) => RelayOutcome | Promise<RelayOutcome>;
export type RelayOutcome = {
  refused?: string;
  answer?: string;
  /**
   * The session this entry names moved away, and this machine holds only the
   * tombstone: no answer goes back, so the daemon that serves the session now,
   * connected through a relay record of its own, answers it (issue #819).
   */
  ignored?: string;
  /**
   * Whether this machine holds the parent's live registry, so its refusal
   * counts for the child. The far daemon holds a refusal from any other
   * machine until one that serves the parent answers (issue #819).
   */
  owner?: boolean;
};

interface PendingRead {
  /** The request type, so a far daemon that does not know it can be answered for the requests it refused. */
  type: 'relay-read' | 'relay-adopt' | 'relay-confirm' | 'relay-message' | 'relay-message-again' | 'relay-restart' | 'relay-restart-again' | 'relay-compact' | 'relay-knowledge-resume' | 'relay-retire' | 'relay-free' | 'relay-peer' | 'relay-thresholds' | 'relay-answer' | 'relay-give' | 'relay-forward' | 'relay-secret-open' | 'relay-secret' | 'relay-secret-revoke' | 'relay-watch' | 'relay-depth' | 'relay-departure' | 'relay-gateways' | 'relay-search-handles';
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** How one connection ended, in the terms the relay record keeps. */
interface Ended {
  /**
   * Why the newest connection ended, in one of two kinds: a failure to keep
   * as an error, or a close that was meant, which is a stop (issue #432).
   */
  readonly kind: 'error' | 'stop';
  readonly reason: string;
}

interface Link {
  /** The machine id every spelling of it answers to, which keys this link (issue #396). */
  key: string;
  host: string;
  state: RelayHostState;
  process?: ChildProcess;
  buffer: string;
  stderr: string;
  /** The protocol error the far end sent, which explains the close that follows. */
  farError?: string;
  timer?: NodeJS.Timeout;
  /** Writes the heartbeat, or the ping, while the connection is up. */
  heartbeat?: NodeJS.Timeout;
  /** The ping this build sent and the far daemon has not answered yet (issue #762). */
  pingAwaiting?: string;
  /** Pings in a row this connection went unanswered, which ends it when they reach three. */
  pingMissed: number;
  /** Whether the far end answered the relay on this attempt, so a failure before it can say what to update. */
  answered: boolean;
  /**
   * The protocol this daemon offers on the next relay-subscribe here. A far
   * daemon from before the negotiation refuses a newer one, so the offer steps
   * down to what it serves and the pair is never asked twice (issue #414).
   */
  offer: number;
  /** What the last subscribe asked for, so one sent again at a lower protocol repeats it (issue #414). */
  drain: boolean;
  /** The parents the last subscribe named. */
  parentIds: string[];
  /** The child ids each of those parents' registries holds on this machine, which the subscribe names (issue #428). */
  childrenByParent: { parentId: string; childIds: string[] }[];
  /**
   * What the last subscribe actually put on the wire, which is not what this
   * link holds whenever the far end has not taken one yet: a change made while
   * the connection was still connecting went out with no subscribe at all, and
   * the link that is asked to reconcile at its hello must send it (issue #465).
   */
  sent: { parentIds: string[]; childrenByParent: { parentId: string; childIds: string[] }[] };
  /**
   * The parents the last drain asked for. A subscribe that only carries a new
   * child list still records the parents it named, so a parent that changed
   * without a drain is asked for on the next one (issue #600): the child that
   * left one registry for another needs the reports that waited for it.
   */
  drainedFor: string[];
  subscribed: boolean;
  /** When this daemon last asked the far end to send everything again. */
  drainAskedAt: number;
  closing: boolean;
  reads: Map<string, PendingRead>;
  /**
   * The refusals this far end gave by name, so a machine that answers each
   * request of a type it does not serve is logged once rather than once per
   * request (issue #318). Cleared when a connection opens.
   */
  refusedTypes: Set<string>;
  waiters: Set<() => void>;
  /**
   * Acknowledgements still being worked out, such as a retirement request's,
   * which waits on git. A drain counts only once each of them went out, so a
   * link closed after the drain never leaves the far copy behind (issue #227).
   */
  acking?: Set<Promise<void>>;
}

interface Wanted {
  /** The machine id this entry is kept under, however its records spell it. */
  key: string;
  /** The name to show a person: the machine's newest label when herdr has named it. */
  host: string;
  parentIds: Set<string>;
  /** Children whose reports this daemon is still waiting for. */
  children: string[];
  /** The live child ids each parent's registry holds on that machine, as the parent last told this daemon (issues #428, #436). */
  byParent: Map<string, string[]>;
  /** The newest exit among them that came after the last drain. */
  exitedSinceDrain: number;
  /** Freed children there that a parent here still exchanges messages with (issue #262). They keep the link, and are no child it waits for. */
  peers?: string[];
}

export class RelayLinks {
  /** Each machine and reply type already logged as unknown, so a chatty far daemon is logged once. */
  private readonly unknownReplies = new Set<string>();
  private readonly resolve: MachineResolver;
  private readonly ssh: string;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly readTimeoutMs: number;
  private readonly heartbeatMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly links = new Map<string, Link>();
  /**
   * Each link this daemon closed because no live work needed it, keyed as
   * `links` is, until a spawn opens it again or the daemon stops. Only memory
   * holds it: a daemon that restarted closed nothing yet (issue #699).
   */
  private readonly closed = new Map<string, RelayHostState>();
  /** Hosts a read holds open, though no child there needs a connection. */
  private readonly pins = new Map<string, number>();
  /** The names herdr has given this daemon's machines, so every spelling of one compares as one machine (issue #396). */
  private readonly names: MachineNames;
  /** The protocol this relay offers on a new link, before any far daemon steps it down (issue #414). */
  private readonly offerProtocol: number;
  /** The machine names being looked up now, so one spelling is asked for once. */
  private readonly learning = new Map<string, Promise<string>>();
  /** The spellings herdr could not name, which are then dialed under the spelling itself. */
  private readonly unnamed = new Set<string>();
  /** What earlier daemons learnt about each host, kept across a restart. */
  private memory: Record<string, RelayMemory> = {};
  private accept: AcceptRelayed = () => ({ refused: 'this daemon takes no reports' });
  private readonly connectedHandlers = new Set<(host: string, fresh: boolean) => void>();
  private readonly statusHandlers = new Set<() => void>();
  private sequence = 0;
  private stopped = true;

  constructor(options: RelayLinksOptions = {}) {
    this.resolve = options.resolve ?? resolveMachine;
    this.ssh = options.ssh ?? toolPath('ssh');
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
    this.initialDelayMs = options.initialDelayMs ?? 1_000;
    this.maxDelayMs = options.maxDelayMs ?? RELAY_MAX_DELAY_MS;
    this.readTimeoutMs = options.readTimeoutMs ?? 15_000;
    this.heartbeatMs = options.heartbeatMs ?? 15_000;
    this.env = options.env ?? process.env;
    this.names = options.names ?? new MachineNames();
    this.offerProtocol = options.protocol ?? DAEMON_PROTOCOL;
  }

  /** Start connecting to every host a child of this machine's parents runs on. */
  start(accept: AcceptRelayed): void {
    this.accept = accept;
    this.stopped = false;
    this.memory = readMemory();
    this.sync();
  }

  /**
   * Run each time the far daemon on a machine answers the relay. `fresh` is
   * true for the answer that brings the link up, after a first connection or a
   * reconnect, and false for one that answers a new subscription on a link
   * already up.
   */
  onConnected(handler: (host: string, fresh: boolean) => void): () => void {
    this.connectedHandlers.add(handler);
    return () => this.connectedHandlers.delete(handler);
  }

  /**
   * Run whenever a link appears, changes status, or goes: the daemon's
   * topology stream reads the change from `states()` (issue #332).
   */
  onStatus(handler: () => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  private statusChanged(): void {
    for (const handler of this.statusHandlers) handler();
  }

  stop(): void {
    this.stopped = true;
    for (const link of this.links.values()) this.close(link, 'the daemon is stopping');
    this.links.clear();
    this.closed.clear();
  }

  /** The machines this daemon holds a connection to now (issue #310). */
  connectedHosts(): string[] {
    return [...this.links.values()].filter((link) => link.state.status === 'connected' && Boolean(link.process)).map((link) => link.host).sort();
  }

  /**
   * Hand a report from this machine's outbox to the daemon on a machine this
   * one already reaches, for a parent whose daemon never dials in (issue
   * #310). The answer says whether that daemon took it for a parent it holds,
   * refused it for good, or holds no such child, which the caller answers by
   * trying another link and keeping the report.
   */
  async forward(host: string, report: RelayReport): Promise<RelayForwardAnswer> {
    const text = await this.ask(host, 'relay-forward', (id) => ({ type: 'relay-forward', id, origin: os.hostname(), report }));
    const answer = JSON.parse(text) as Partial<RelayForwardAnswer>;
    return {
      ...(answer.accepted === true ? { accepted: true } : {}),
      ...(typeof answer.refused === 'string' && answer.refused ? { refused: answer.refused } : {}),
      ...(answer.unknown === true ? { unknown: true } : {}),
      ...(typeof answer.answer === 'string' && answer.answer ? { answer: answer.answer } : {}),
    };
  }

  /** The state of every connection, for doctor and the log. */
  /**
   * Every open link's state. With `closed`, each link this daemon closed for no
   * live work follows, so a reader that asks hears why a machine has no
   * connection; a watcher and an observer read the open ones (issue #699).
   */
  states(options: { closed?: boolean } = {}): RelayHostState[] {
    const open = [...this.links.values()].map((link) => ({ ...link.state, children: [...link.state.children] }));
    const closed = options.closed ? [...this.closed.values()].map((entry) => ({ ...entry, children: [] })) : [];
    return [...open, ...closed].sort((a, b) => a.host.localeCompare(b.host));
  }

  /**
   * When this machine last drained the far machine a child ran on, for the
   * child rule: an exited child there stays in its record until the drain that
   * follows its exit has collected the report it wrote last (issue #447).
   */
  drainedAt(host: string): number {
    const direct = Date.parse(this.links.get(this.names.identity(host))?.state.lastDrainAt ?? '') || 0;
    const known = Date.parse(this.memoryFor(this.names.identity(host), host).lastDrainAt ?? '') || 0;
    return Math.max(direct, known);
  }

  /** Whether two spellings name one machine, as herdr's own names do (issue #396). */
  sameMachine(a: string, b: string): boolean {
    return this.names.same(a, b);
  }

  /** Two machines a record must not confuse, each named with the id that proves which one it is (issue #396). */
  nameConflict(a: string, b: string): string {
    return this.names.contrast(a, b);
  }

  state(host: string): RelayHostState | undefined {
    const link = this.links.get(this.names.identity(host));
    return link ? { ...link.state, children: [...link.state.children] } : undefined;
  }

  /**
   * Open a connection to every machine that needs one and close the rest, one
   * connection per machine however its records spell it (issue #396). A
   * machine needs one while a child there runs, and after a child there exits
   * until the parent has drained that machine once since the exit, so a report
   * the child wrote last is collected.
   */
  sync(): void {
    if (this.stopped) return;
    const wanted = this.wanted();
    for (const [key, want] of wanted) {
      // A machine is named before it is dialed, so that two spellings of it never open two connections.
      if (!this.names.knows(key) && !this.unnamed.has(key)) {
        void this.learn(want.host).then(() => this.sync());
        continue;
      }
      const needed = want.children.length > 0 || (want.peers?.length ?? 0) > 0 || this.pinned(key);
      if (!needed) continue;
      const parentIds = [...want.parentIds].sort();
      const childrenByParent = childLists(want.byParent);
      let link = this.links.get(key);
      if (!link) {
        link = this.open(want.host, parentIds, childrenByParent);
        this.links.set(key, link);
      }
      link.state.children = want.children;
      const parentsChanged = parentIds.join('\n') !== link.drainedFor.join('\n');
      // The child list is part of what the far machine keeps, since it tells a record
      // for a child its parent dropped from one it still runs (issue #428).
      const childrenChanged = childListsKey(childrenByParent) !== childListsKey(link.sent.childrenByParent);
      link.parentIds = parentIds;
      link.childrenByParent = childrenByParent;
      if (!link.subscribed) continue;
      // A new parent, or a child that exited after the last drain: ask for everything that waits.
      if (parentsChanged || want.exitedSinceDrain > link.drainAskedAt) this.subscribe(link, true);
      // A child list that changed alone sends the list and nothing else, so a
      // request the far machine already took is never handed over twice.
      else if (childrenChanged) this.subscribe(link, false);
    }
    for (const [key, link] of this.links) {
      const want = wanted.get(key);
      if ((want && (want.children.length > 0 || (want.peers?.length ?? 0) > 0)) || this.pinned(key)) continue;
      // Ended rather than killed: an acknowledgement written just before, such as the last one a drain waited for, still reaches the far daemon.
      this.close(link, 'no child there needs it', true);
      this.links.delete(key);
      this.closed.set(key, closedState(link.state, this.iso()));
      this.statusChanged();
      this.log(`relay: closed the connection to machine ${link.host}, which runs no child this daemon waits for`);
    }
  }

  /** Whether a read holds this machine open, under any spelling it was named by. */
  private pinned(key: string): boolean {
    if ((this.pins.get(key) ?? 0) > 0) return true;
    for (const [spelling, count] of this.pins) if (count > 0 && this.names.identity(spelling) === key) return true;
    return false;
  }

  /**
   * Name a machine through herdr, so that every spelling of it compares as one
   * machine (issue #396). It answers with the id the table now holds for it, or
   * with the spelling itself when herdr cannot name it, which is then dialed as
   * it stands and whose connection says why it failed.
   */
  private async learn(host: string): Promise<string> {
    if (this.names.knows(host)) return this.names.identity(host);
    const running = this.learning.get(host);
    if (running) return running;
    const job = this.resolve(host)
      .then((profile) => {
        this.names.learn(profile);
        return this.names.identity(host);
      })
      .catch(() => {
        this.unnamed.add(this.names.identity(host));
        return this.names.identity(host);
      })
      .finally(() => this.learning.delete(host));
    this.learning.set(host, job);
    return job;
  }

  /**
   * A remote child's last assistant message, read from the transcript on its
   * own machine over the open connection. It fails at once, saying so, when
   * the host is known to be unreachable.
   */
  async lastMessage(child: Pick<ChildRecord, 'host' | 'harness' | 'session' | 'cwd'>): Promise<string | undefined> {
    if (!child.session?.value) return undefined;
    const host = hostOf(child);
    if (host === LOCAL_HOST) throw new Error('a local child is read on this machine');
    const session = child.session.value;
    const text = await this.ask(host, 'relay-read', (id) => ({ type: 'relay-read', id, harness: child.harness, session, ...(child.cwd ? { cwd: child.cwd } : {}) }));
    return text.trim() ? text : undefined;
  }

  /** The gateway each of these children's sessions on that machine reports (issue #813). */
  async gateways(host: string, childIds: string[], timeoutMs: number): Promise<Record<string, GatewayReport>> {
    const answer = JSON.parse(await this.ask(host, 'relay-gateways', (id) => ({ type: 'relay-gateways', id, childIds }), timeoutMs)) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(answer).flatMap(([childId, value]) => {
      const report = parseGatewayReport(value);
      return report ? [[childId, report]] : [];
    }));
  }

  /**
   * The signing handle each listed session's transcript on that machine starts
   * with, for search_agent (issue #838). The connection opens for the question
   * when none is open, and a daemon there that predates the request is refused
   * by name.
   */
  async searchHandles(host: string, asks: HandleAsk[], timeoutMs: number): Promise<Record<string, string>> {
    if (host === LOCAL_HOST) throw new Error('a session on this machine is read here');
    if (!asks.length) return {};
    return parseHandles(await this.ask(host, 'relay-search-handles', (id) => ({ type: 'relay-search-handles', id, asks }), timeoutMs), host);
  }

  /**
   * Ask the daemon on the pane's machine to record this parent's adoption of
   * the pane, over the open connection. That daemon answers who watches the
   * pane there, for its own parents and for parents on other machines, so the
   * refusal comes from the one place that knows. A daemon there that predates
   * the request is refused by name, with the release that brings it.
   */
  async adopt(host: string, claim: PaneClaim): Promise<RelayAdoptAnswer> {
    if (host === LOCAL_HOST) throw new Error('a pane on this machine is adopted here');
    const text = await this.ask(host, 'relay-adopt', (id) => ({ type: 'relay-adopt', id, ...claim }));
    const answer = JSON.parse(text) as Partial<RelayAdoptAnswer>;
    if (typeof answer.childId !== 'string' || !answer.childId) throw new Error(`machine ${host} answered the adoption without a child id`);
    const nextStart = nextStartOf(answer.nextStart);
    const taken = answer.takenFrom;
    const gateway = parseGatewayReport(answer.gateway);
    const takenFrom = taken && typeof taken.parentId === 'string' && typeof taken.childId === 'string' && typeof taken.why === 'string' ? { parentId: taken.parentId, childId: taken.childId, why: taken.why } : undefined;
    return { childId: answer.childId, held: answer.held === true, ...(answer.session === 'tools' || answer.session === 'older' || answer.session === 'none' ? { session: answer.session } : {}), ...(typeof answer.messages === 'boolean' ? { messages: answer.messages } : {}), ...(nextStart ? { nextStart } : {}), ...(takenFrom ? { takenFrom } : {}), ...(gateway ? { gateway } : {}) };
  }

  /**
   * Ask the daemon on a started child's machine whether the child still holds
   * its pane there (issue #298), over the open connection. A daemon there
   * that predates the request is refused by name, as `FarPredates`, and so is
   * one that predates `register`, which it would drop in silence.
   */
  async confirm(host: string, ask: StartedAsk): Promise<StartedHold> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine is watched here');
    const text = await this.ask(host, 'relay-confirm', (id) => ({ type: 'relay-confirm', id, ...ask }), undefined, ask.register ? 'relay-confirm.register' : undefined);
    const answer = JSON.parse(text) as { state?: unknown; reason?: unknown; judged?: unknown };
    const judged = typeof answer.judged === 'boolean' ? { judged: answer.judged } : {};
    if (answer.state === 'running') return { state: 'running', ...judged };
    if ((answer.state === 'held' || answer.state === 'ended' || answer.state === 'unheld' || answer.state === 'absent') && typeof answer.reason === 'string' && answer.reason) return { state: answer.state, reason: answer.reason, ...judged };
    throw new Error(`machine ${host} answered the confirmation without a state`);
  }

  /**
   * Hand a parent's message to the daemon on the child's machine, which puts
   * it in the child's session there, over the open connection. The answer
   * says whether that session took it. A daemon there that predates the
   * request is refused by name, and the caller types the message instead.
   * With `again`, it asks about a message whose first answer was lost: the
   * daemon there answers from its record and pushes it only if it never did.
   */
  async message(host: string, parentId: string, childId: string, message: InboxMessage, options: { awaitSession?: boolean; again?: boolean; peer?: { from: string; token: string }; hold?: boolean; expectIdle?: boolean; paneId?: string; herdrSession?: string } = {}): Promise<RelayMessageAnswer> {
    if (host === LOCAL_HOST) throw new Error('a message to a child on this machine goes to its session here');
    const type = options.again ? 'relay-message-again' : 'relay-message';
    const awaitSession = options.awaitSession === true;
    // A held message waits on the record there, so that machine must not
    // answer before the wait for its session runs out (issue #459).
    const hold = awaitSession && options.hold === true && !options.again;
    // A brief waits on that machine for the child's session to connect, so the answer may take that long too.
    const text = await this.ask(host, type, (id) => ({
      type,
      id,
      parentId,
      childId,
      message,
      ...(awaitSession ? { awaitSession: true } : {}),
      ...(hold ? { hold: true } : {}),
      // A message that must reach a pane at rest is gated and typed on that
      // machine, so the pane and the herdr session cross with it (issue #828).
      ...(options.expectIdle ? { expectIdle: true } : {}),
      ...(options.paneId ? { paneId: options.paneId } : {}),
      ...(options.herdrSession ? { herdrSession: options.herdrSession } : {}),
      ...(options.peer ? { peer: options.peer } : {}),
    }), awaitSession ? this.readTimeoutMs + BRIEF_SESSION_WAIT_MS : undefined);
    const answer = JSON.parse(text) as Partial<{ delivered: boolean; via: string; reason: string; unanswered: string; unheld: boolean; held: boolean; typed: boolean; paneRefused: boolean; typedInDoubt: boolean }>;
    if (answer.delivered === true && typeof answer.via === 'string') {
      return {
        delivered: true,
        via: answer.via,
        ...(typeof answer.unanswered === 'string' && answer.unanswered ? { unanswered: answer.unanswered } : {}),
        ...(answer.typed === true ? { typed: true as const, ...(typeof answer.reason === 'string' && answer.reason ? { reason: answer.reason } : {}) } : {}),
      };
    }
    const reason = typeof answer.reason === 'string' && answer.reason ? answer.reason : 'its session did not take the message';
    // A daemon there from before the flag says the same in its reason (issue #219).
    const unheld = answer.unheld === true || unheldAnswer(reason);
    return {
      delivered: false,
      reason,
      ...(unheld ? { unheld: true as const } : {}),
      ...(answer.held === true ? { held: true as const } : {}),
      ...(answer.paneRefused === true ? { paneRefused: true as const } : {}),
      ...(answer.typedInDoubt === true ? { typedInDoubt: true as const } : {}),
    };
  }

  /**
   * Ask the daemon on a child's machine for the recipient key that child's
   * adapter makes, so this machine's parent adapter can seal a value to it
   * (issue #209). Over the same open connection. A daemon there that predates
   * the request is refused by name, with the release that brings it.
   */
  async secretOpen(host: string, parentId: string, childId: string, ask: { request: string; name: string }): Promise<{ kid: string; publicKey: JsonWebKey; instance?: string }> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine makes its key here');
    const text = await this.ask(host, 'relay-secret-open', (id) => ({ type: 'relay-secret-open', id, parentId, childId, request: ask.request, name: ask.name }));
    const answer = JSON.parse(text) as Partial<{ kid: string; publicKey: JsonWebKey; instance: string }>;
    if (typeof answer.kid === 'string' && answer.kid && answer.publicKey && typeof answer.publicKey === 'object') return { kid: answer.kid, publicKey: answer.publicKey, ...(typeof answer.instance === 'string' && answer.instance ? { instance: answer.instance } : {}) };
    throw new Error(`machine ${host} answered the key request without a key`);
  }

  /** Hand a sealed grant to the child's adapter on its machine (issue #209). The ciphertext crosses; the value does not. */
  async secretDeliver(host: string, parentId: string, childId: string, delivery: SecretDelivery): Promise<{ delivered: boolean; reason?: string }> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine takes its grant here');
    const text = await this.ask(host, 'relay-secret', (id) => ({ type: 'relay-secret', id, parentId, childId, delivery }));
    const answer = JSON.parse(text) as Partial<{ delivered: boolean; kept: boolean; reason: string }>;
    if (answer.delivered === true) return { delivered: true };
    // A machine that kept a refusal holds it for the child's next connection,
    // so the record stops handing it over (issue #319).
    if (answer.kept === true) return { delivered: true };
    return { delivered: false, reason: typeof answer.reason === 'string' && answer.reason ? answer.reason : `machine ${host} did not hand it to the child's adapter` };
  }

  /**
   * Tell the child's adapter on its machine to drop a value (issue #209), and
   * take that machine's answer: a daemon there that cannot reach the adapter,
   * or a link that fails, reports `dropped: false` rather than a silent success
   * (issue #321).
   */
  async secretRevoke(host: string, parentId: string, childId: string, request: string, name: string, reason: string): Promise<{ dropped: boolean; reason?: string }> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine drops its value here');
    const text = await this.ask(host, 'relay-secret-revoke', (id) => ({ type: 'relay-secret-revoke', id, parentId, childId, request, name, reason }));
    const answer = JSON.parse(text) as Partial<{ dropped: boolean; reason: string }>;
    if (answer.dropped === true) return { dropped: true };
    return { dropped: false, reason: typeof answer.reason === 'string' && answer.reason ? answer.reason : `machine ${host} did not confirm the delete` };
  }

  /**
   * Ask the daemon on a child's machine to restart that child there, over the
   * open connection (issue #190). That daemon closes the child's pane, opens a
   * new tab and resumes the same session, and answers with the new pane. A
   * daemon there that predates the request is refused by name, with the
   * release that brings it.
   */
  async restart(host: string, ask: RelayRestartAsk): Promise<RelayRestartAnswer> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine is restarted here');
    // A daemon there that predates the channel field would start the child
    // with none of them, and answer as if it had: refused here, by name,
    // before anything closes (issue #561).
    const herdrSession = (await this.resolve(host).catch(() => undefined))?.session;
    // The act there waits for a turn under way, answers the startup dialogs and starts the harness.
    const timeoutMs = this.readTimeoutMs + (ask.waitTimeoutMs ?? 0) + 2 * STARTUP_TIMEOUT_MS;
    // A change the caller asked for cannot happen on a daemon that predates the
    // field, so this refuses it by name. A restart that asks for none goes on,
    // as it always did, and that machine carries what it can (issue #561).
    const feature = channelAsk(ask.child) ? 'relay-restart.channel-change' : argsAsk(ask.child) ? 'relay-restart.args' : undefined;
    // A daemon there that predates the bare model would start the child without it: the field stays off the request,
    // the record keeps the model, and the answer says the restart ran without it (issue #883).
    const sent: RelayRestartAsk = { ...ask, child: { ...ask.child } };
    let omittedModel: string | undefined;
    // Only a restart that replays the recorded model needs the field: one that names another model, or moves the child
    // onto a route, replaces it, and the parent's record takes what the restart named (issue #883).
    const replaysModel = sent.child.bareModel !== undefined && sent.child.route === undefined && sent.child.change?.model === undefined && (sent.child.change?.via === undefined || sent.child.change.via.trim() === 'none');
    const text = await this.ask(host, 'relay-restart', (id) => ({ type: 'relay-restart', id, ...sent, ...(herdrSession ? { herdrSession } : {}) }), timeoutMs, feature, (farFeatures) => {
      if (sent.child.bareModel !== undefined && (farFeatures === undefined || !farFeatures.includes('relay-restart.bareModel'))) {
        // A field that daemon cannot read stays off the request; only a replay of the model is reported as left out.
        if (replaysModel) omittedModel = sent.child.bareModel;
        delete sent.child.bareModel;
      }
    });
    const answer = JSON.parse(text) as Partial<RelayRestartAnswer>;
    if (answer.restarted === true && typeof answer.record?.paneId === 'string' && answer.record.paneId && answer.outcome) return { ...answer, ...(omittedModel ? { omittedModel } : {}) } as RelayRestartAnswer;
    if (answer.restarted === false && typeof answer.reason === 'string' && answer.reason) return answer as RelayRestartAnswer;
    throw new Error(`machine ${host} answered the restart without a new pane or a reason`);
  }

  /**
   * Ask the daemon on a child's machine to compact that child there, once its
   * turn has ended: for a Claude Code child it types /compact into the pane
   * behind the pane gate, and for a pi child it asks the session's extension.
   * The answer says whether the new boundary appeared in the transcript. A
   * daemon there that predates the request is refused by name.
   */
  async compact(host: string, ask: RelayCompactAsk): Promise<RelayCompactAnswer> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine is compacted here');
    // The act there types or asks the extension, and waits for the proof in the transcript.
    const timeoutMs = COMPACT_ACT_BOUND_MS + this.readTimeoutMs;
    const text = await this.ask(host, 'relay-compact', (id) => ({ type: 'relay-compact', id, parentId: ask.parentId, childId: ask.childId, name: ask.name, kind: ask.kind, paneId: ask.paneId, ...(ask.cwd ? { cwd: ask.cwd } : {}), ...(ask.session ? { session: ask.session } : {}), ...(ask.instructions ? { instructions: ask.instructions } : {}) }), timeoutMs);
    let answer: Partial<RelayCompactAnswer> = {};
    try {
      answer = (JSON.parse(text) ?? {}) as Partial<RelayCompactAnswer>;
    } catch {
      // An answer nobody can read says as little as none, so it takes the throw below.
    }
    if (answer.compacted === true && typeof answer.at === 'string' && answer.at) return { compacted: true, at: answer.at };
    if (answer.compacted === false && typeof answer.reason === 'string' && answer.reason) {
      // An outcome this release does not know proves nothing either way.
      const outcome = answer.outcome === undefined ? undefined : answer.outcome === 'not-run' ? 'not-run' : 'unknown';
      return { compacted: false, reason: answer.reason, ...(outcome ? { outcome } : {}) };
    }
    // The act there ran to some end that this answer does not name.
    throw new RelayAnswerLost(`machine ${host} answered the compaction without a boundary or a reason`);
  }

  /**
   * Ask the daemon on a child's machine what became of a restart whose answer
   * this daemon lost and that machine never kept (issue #366). The answer is
   * the same shape the restart's own answer takes, and carries `unknown` when
   * that machine cannot say. A daemon there that predates the request is
   * refused by name, with the release that brings it.
   */
  async restartAgain(host: string, ask: RelayRestartAgainAsk): Promise<RelayRestartAnswer> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine is restarted here');
    const herdrSession = (await this.resolve(host).catch(() => undefined))?.session;
    const text = await this.ask(host, 'relay-restart-again', (id) => ({ type: 'relay-restart-again', id, ...ask, ...(herdrSession ? { herdrSession } : {}) }));
    const answer = JSON.parse(text) as Partial<RelayRestartAnswer>;
    if (answer.restarted === true && typeof answer.record?.paneId === 'string' && answer.record.paneId && answer.outcome) return answer as RelayRestartAnswer;
    if (answer.restarted === false && typeof answer.reason === 'string' && answer.reason) return answer as RelayRestartAnswer;
    throw new Error(`machine ${host} answered the question about a restart without a pane or a reason`);
  }

  /**
   * Ask the daemon on the machine that holds a knowledge entry to resume it as
   * a consultation there (issue #501), over the open connection. That daemon
   * reads its own entry, refuses in the same order a local resume does, sets
   * the entry's marker, starts the child and puts the notice into its session,
   * and answers with the pane. A daemon there that predates the request is
   * refused by name, with the version it runs and the release that serves it.
   */
  async knowledgeResume(host: string, ask: RelayConsultAsk): Promise<RelayConsultAnswer> {
    if (host === LOCAL_HOST) throw new Error('a session on this machine is consulted here');
    const herdrSession = (await this.resolve(host).catch(() => undefined))?.session;
    const text = await this.ask(host, 'relay-knowledge-resume', (id) => ({ type: 'relay-knowledge-resume', id, ...ask, ...(herdrSession ? { herdrSession } : {}) }));
    let answer: Partial<RelayConsultAnswer>;
    try {
      answer = JSON.parse(text) as Partial<RelayConsultAnswer>;
    } catch {
      throw new Error(`machine ${host} answered the consultation with ${JSON.stringify(text.slice(0, 120))}`);
    }
    if (answer.resumed === true && typeof answer.paneId === 'string' && answer.paneId && answer.record && typeof answer.record.paneId === 'string') return answer as RelayConsultAnswer;
    if (answer.resumed === false && typeof answer.reason === 'string' && answer.reason) return answer as RelayConsultAnswer;
    throw new Error(`machine ${host} answered the consultation with neither a pane nor a reason`);
  }

  /**
   * Ask the daemon on a child's machine to retire the worktree at a directory
   * the parent's record names, over the open connection (issue #242). That
   * daemon takes every proof against its own git and process table, and
   * answers with what it found. A daemon there that predates the request is
   * refused by name, with the release that brings it.
   */
  async retire(host: string, ask: RelayRetireAsk): Promise<RelayRetireAnswer> {
    if (host === LOCAL_HOST) throw new Error('a worktree on this machine is retired here');
    const key = await this.learn(host);
    // Held open past the answer, for the acknowledgement of the copy the far machine keeps.
    this.pin(key);
    let text: string;
    try {
      text = await this.ask(host, 'relay-retire', (id) => ({ type: 'relay-retire', id, ...ask }));
      // The answer came directly, so the copy kept in that machine's relay outbox has nothing left to carry.
      const link = this.links.get(this.names.identity(host));
      if (link?.state.status === 'connected') this.write(link, formatRequest({ type: 'relay-ack', receipt: retireAnswerReceipt(ask.requestId) }));
    } finally {
      this.unpin(key);
      this.sync();
    }
    const answer = JSON.parse(text) as Partial<RelayRetireAnswer> & { reason?: unknown; worktree?: unknown; branch?: unknown };
    if (answer.outcome === 'gone') return { outcome: 'gone' };
    if (answer.outcome === 'removed' && typeof answer.worktree === 'string' && typeof answer.branch === 'string') return answer as RelayRetireAnswer;
    if (answer.outcome === 'refused' && typeof answer.reason === 'string' && answer.reason) return answer as RelayRetireAnswer;
    throw new Error(`machine ${host} answered the retirement without an outcome`);
  }

  /**
   * Ask the daemon on a freed child's machine to write the child's record of
   * the freeing there (issue #262), and to name the mirror records it dropped
   * (issue #397). A daemon there that predates the request is refused by name,
   * with the release that brings it, and nothing changes. A daemon that
   * predates `mirrors` answers `freed` alone, and this machine learns of no
   * mirror, so the claims the freed session left here stay as they were.
   */
  async free(host: string, ask: RelayFreeAsk): Promise<readonly DroppedMirror[]> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine is freed here');
    const text = await this.ask(host, 'relay-free', (id) => ({ type: 'relay-free', id, ...ask, mirrors: true }));
    if (text === 'freed') return [];
    let answer: { freed?: unknown; mirrors?: unknown };
    try {
      answer = JSON.parse(text) as { freed?: unknown; mirrors?: unknown };
    } catch {
      throw new Error(`machine ${host} answered the freeing with ${JSON.stringify(text.slice(0, 120))}`);
    }
    if (answer.freed !== true) throw new Error(`machine ${host} answered the freeing with ${JSON.stringify(text.slice(0, 120))}`);
    return Array.isArray(answer.mirrors)
      ? answer.mirrors.filter((each): each is DroppedMirror => typeof (each as Partial<DroppedMirror>)?.ownerId === 'string' && typeof (each as Partial<DroppedMirror>)?.childId === 'string')
      : [];
  }

  /**
   * Hand a child's thresholds to the daemon on its machine, which judges it
   * there (issue #693). A daemon there that predates the request is refused
   * by name, and the parent keeps judging the child by its own record.
   */
  async thresholds(host: string, ask: { parentId: string; childId: string; stuckMs?: number; inactiveMs?: number }): Promise<void> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine is judged here');
    await this.ask(host, 'relay-thresholds', (id) => ({ type: 'relay-thresholds', id, ...ask }));
  }

  /**
   * Ask the daemon on a far child's machine to answer the startup question the
   * child is on, in the pane it judges the child in (issue #762). The reply
   * carries the decisions it made, which the parent records. A daemon there
   * that predates the request is refused by name, and the dialog reaches the
   * parent as a blocked event.
   */
  async answer(host: string, ask: { parentId: string; childId: string }): Promise<DialogDecision[]> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine is answered from here');
    const text = await this.ask(host, 'relay-answer', (id) => ({ type: 'relay-answer', id, ...ask }));
    const parsed: unknown = text ? JSON.parse(text) : [];
    return Array.isArray(parsed) ? (parsed as DialogDecision[]) : [];
  }

  /**
   * Ask the daemon on a running session's machine to write that session's side
   * of a peer link (issue #686). A daemon there that predates the request is
   * refused by name, with the release that brings it, and nothing changes.
   */
  async peerLink(host: string, ask: RelayPeerAsk): Promise<RelayPeerAnswer> {
    if (host === LOCAL_HOST) throw new Error('a session on this machine is linked here');
    const text = await this.ask(host, 'relay-peer', (id) => ({ type: 'relay-peer', id, ...ask }));
    let answer: Partial<RelayPeerAnswer>;
    try {
      answer = JSON.parse(text) as Partial<RelayPeerAnswer>;
    } catch {
      throw new Error(`machine ${host} answered the peer link with ${JSON.stringify(text.slice(0, 120))}`);
    }
    if (typeof answer.address !== 'string' || typeof answer.token !== 'string' || typeof answer.name !== 'string') throw new Error(`machine ${host} answered the peer link with ${JSON.stringify(text.slice(0, 120))}`);
    const relation = answer.relation === 'peer' || answer.relation === 'freed-child' || answer.relation === 'former-parent' ? answer.relation : undefined;
    const asked = answer.asked && typeof answer.asked.at === 'string' ? { asked: { at: answer.asked.at, ...(answer.asked.again === true ? { again: true } : {}) } } : {};
    return { address: answer.address, name: answer.name, kind: typeof answer.kind === 'string' ? answer.kind : 'agent', token: answer.token, already: answer.already === true, ...(relation ? { relation } : {}), ...(typeof answer.since === 'string' ? { since: answer.since } : {}), ...(answer.consent === true ? { consent: true } : {}), ...asked, ...(answer.accepted === true ? { accepted: true } : {}) };
  }

  /**
   * Ask the daemon on a child's machine to move the child's relay record there
   * to another parent (issue #600), so the reports it writes from now on wait
   * for the recipient, and the ones it already holds move to that queue. A
   * daemon there that predates the request is refused by name, and nothing
   * changes here or there.
   */
  async give(host: string, ask: RelayGiveAsk): Promise<RelayGiveAnswer> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine is given here');
    const text = await this.ask(host, 'relay-give', (id) => ({ type: 'relay-give', id, ...ask }));
    const answer = JSON.parse(text) as Partial<RelayGiveAnswer>;
    if (answer.moved !== true) throw new Error(`machine ${host} answered the give without moving the child: ${text.slice(0, 120)}`);
    return { moved: true, readdressed: typeof answer.readdressed === 'number' ? answer.readdressed : 0 };
  }

  /**
   * Register a watch for a child on that machine, which its daemon runs and
   * delivers to the child's session there (docs/design/watch-plugins.md). A
   * daemon there that predates the request is refused by name.
   */
  async watchAdd(host: string, parentId: string, childId: string, args: Record<string, unknown>): Promise<string> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine takes its watch here');
    return this.ask(host, 'relay-watch', (id) => ({ type: 'relay-watch', id, parentId, childId, args }));
  }

  /**
   * Send a depth grant to the machine a child runs on (issue #610). A daemon
   * there that predates the request is refused by name, and a refusal there
   * comes back as an answer, so only a lost answer throws anything else.
   */
  async depth(host: string, ask: FarDepthAsk): Promise<FarDepthAnswer> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine takes its grant here');
    const text = await this.ask(host, 'relay-depth', (id) => ({ type: 'relay-depth', id, ...ask }));
    let answer: Partial<{ ceiling: unknown; refused: unknown }>;
    try {
      answer = JSON.parse(text) as typeof answer;
    } catch {
      throw new Error(`machine ${host} answered the depth grant with ${JSON.stringify(text.slice(0, 120))}`);
    }
    if (typeof answer.refused === 'string') return { refused: answer.refused };
    if (typeof answer.ceiling !== 'number') throw new Error(`machine ${host} answered the depth grant with ${JSON.stringify(text.slice(0, 120))}`);
    return { ceiling: answer.ceiling };
  }

  /**
   * Ask the daemon on a far child's machine whether the child may depart: it
   * refuses while the child owns running workflows and the caller named no
   * disposition, and it stops them when the caller named one (issue #717). A
   * daemon there that predates the request throws FarPredates, and the caller
   * skips the check, because that daemon has no workflows.
   */
  async departure(host: string, ask: DepartureAsk): Promise<DepartureAnswer> {
    if (host === LOCAL_HOST) throw new Error('a child on this machine departs here');
    const text = await this.ask(host, 'relay-departure', (id) => ({ type: 'relay-departure', id, ...ask }));
    let answer: Partial<{ clear: unknown; phase: unknown; wouldStop: unknown; stopped: unknown; refused: unknown }>;
    try {
      answer = JSON.parse(text) as typeof answer;
    } catch {
      throw new Error(`machine ${host} answered the departure check with ${JSON.stringify(text.slice(0, 120))}`);
    }
    if (typeof answer.refused === 'string') return { refused: answer.refused };
    if (answer.clear === true && (answer.phase === 'check' || answer.phase === 'stop' || answer.phase === 'release')) {
      const list = answer.phase === 'check' ? answer.wouldStop : answer.phase === 'stop' ? answer.stopped : [];
      if (Array.isArray(list)) return answer.phase === 'check' ? { clear: true, phase: 'check', wouldStop: list as OwnedWorkflow[] } : answer.phase === 'stop' ? { clear: true, phase: 'stop', stopped: list as OwnedWorkflow[] } : { clear: true, phase: 'release' };
    }
    throw new Error(`machine ${host} answered the departure check with ${JSON.stringify(text.slice(0, 120))}`);
  }

  /** Send one request over a machine's connection, opening it for the call when no child holds it open, and wait for its result. */
  private async ask(host: string, type: PendingRead['type'], build: (id: string) => DaemonRequest, timeoutMs = this.readTimeoutMs, feature?: string, beforeBuild?: (farFeatures: string[] | undefined) => void): Promise<string> {
    // The machine is named before its connection is asked for, so a record's spelling and herdr's own reach the same link (issue #396).
    const key = await this.learn(host);
    const known = this.links.get(key);
    if (known && known.state.status === 'reconnecting') throw new Error(unreachable(known.state));
    this.pin(key);
    try {
      this.sync();
      const link = this.links.get(key) ?? this.ensure(host);
      await this.connected(link);
      this.requireServed(link, type);
      // A field this build sends that the daemon there does not serve: refused
      // here, by name, before the request goes out (issue #561).
      if (feature && link.state.farFeatures && !link.state.farFeatures.includes(feature)) throw new FarPredates(predates(link.state, feature));
      beforeBuild?.(link.state.farFeatures);
      const id = `r${++this.sequence}`;
      return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          link.reads.delete(id);
          reject(new RelayAnswerLost(`machine ${host} did not answer ${type === 'relay-read' ? 'a read' : type === 'relay-adopt' ? 'an adoption' : type === 'relay-confirm' ? 'a confirmation' : type === 'relay-restart' ? 'a restart' : type === 'relay-restart-again' ? 'a question about a restart' : type === 'relay-compact' ? 'a compaction' :type === 'relay-knowledge-resume' ? 'a consultation' : type === 'relay-retire' ? 'a retirement' : type === 'relay-free' ? 'a freeing' : type === 'relay-peer' ? 'a peer link' : type === 'relay-thresholds' ? 'a change of thresholds' : type === 'relay-answer' ? 'an answer to a dialog' : type === 'relay-give' ? 'a give' : type === 'relay-forward' ? 'a forwarded report' : type === 'relay-secret-open' ? 'a key request' : type === 'relay-secret' ? 'a sealed grant' : type === 'relay-secret-revoke' ? 'a revocation' : type === 'relay-watch' ? 'a watch' : type === 'relay-depth' ? 'a depth grant' : type === 'relay-departure' ? 'a departure check' : type === 'relay-gateways' ? 'a question about gateways' : type === 'relay-search-handles' ? 'a question about signing handles' : 'a message'} within ${timeoutMs} ms`));
        }, timeoutMs);
        timer.unref?.();
        link.reads.set(id, { type, resolve, reject, timer });
        this.write(link, formatRequest(build(id)));
      });
    } finally {
      // The one hold this read took, under the name it took it by. A caller that holds the machine open for something
      // after the answer, such as a retirement's acknowledgement, keeps its own.
      this.unpin(key);
      this.sync();
    }
  }

  /** Hold a machine's connection open for one read, counted by machine id. */
  private pin(key: string): string {
    const held = this.names.identity(key);
    this.pins.set(held, (this.pins.get(held) ?? 0) + 1);
    return held;
  }

  /** Lift one read's hold on a machine. */
  private unpin(key: string): void {
    const left = (this.pins.get(key) ?? 1) - 1;
    if (left > 0) this.pins.set(key, left);
    else this.pins.delete(key);
  }

  /** A link for a machine no child needs yet, for a read. */
  private ensure(host: string): Link {
    const link = this.open(host, [], []);
    this.links.set(link.key, link);
    return link;
  }

  /** Wait until a link is connected, or fail with what keeps it from connecting. */
  private connected(link: Link): Promise<void> {
    if (link.state.status === 'connected' && link.subscribed) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        link.waiters.delete(done);
        reject(new Error(unreachable(link.state)));
      }, this.readTimeoutMs);
      timer.unref?.();
      const done = (): void => {
        clearTimeout(timer);
        link.waiters.delete(done);
        if (link.state.status === 'connected') resolve();
        else reject(new Error(unreachable(link.state)));
      };
      link.waiters.add(done);
    });
  }

  /**
   * Which machines the registries on this machine have children on, and which
   * of them still matter, one entry per machine however its records spell it
   * (issue #396): a child named by herdr id and a peer named by that machine's
   * label are on one machine, and that machine gets one connection.
   */
  private wanted(): Map<string, Wanted> {
    const wanted = new Map<string, Wanted>();
    const want = (spelling: string): Wanted => {
      const key = this.names.identity(spelling);
      let entry = wanted.get(key);
      if (!entry) {
        entry = { key, host: this.names.label(key) ?? spelling, parentIds: new Set<string>(), children: [], byParent: new Map<string, string[]>(), exitedSinceDrain: 0 };
        wanted.set(key, entry);
      }
      return entry;
    };
    // A peer a session here linked on another machine keeps the link, which carries only the pair's messages, because that machine never dials this one (issue #686).
    const linked = new Map<string, { host: string; address: string }[]>();
    for (const book of listPeerBooks()) {
      const far = book.peers.filter((peer) => peer.relation === 'peer' && peer.host && peer.host !== LOCAL_HOST);
      // A request to a session there waits for its answer in that machine's relay outbox, so it keeps the link too, through the grace after it lapses, when a late acceptance can still arrive (issue #836).
      const asking = (book.asks ?? []).filter((ask) => ask.direction === 'out' && ask.host && ask.host !== LOCAL_HOST && ask.state === 'waiting' && askKept(ask));
      const hosts = [...far.map((peer) => ({ host: peer.host as string, address: peer.address })), ...asking.map((ask) => ({ host: ask.host as string, address: ask.address }))];
      if (hosts.length) linked.set(book.address, hosts);
    }
    const parents = listParents();
    for (const parent of parents) {
      for (const address of sessionAddresses(parent)) {
        for (const peer of linked.get(address) ?? []) {
          const entry = want(peer.host);
          entry.parentIds.add(parent.id);
          entry.peers = [...(entry.peers ?? []), peer.address];
        }
      }
    }
    for (const parent of parents) {
      // A freed child on another machine keeps the link, which now carries only the pair's messages (issue #262).
      for (const freed of parent.freed ?? []) {
        if (freed.host === LOCAL_HOST) continue;
        const entry = want(freed.host);
        entry.parentIds.add(parent.id);
        entry.peers = [...(entry.peers ?? []), freed.id];
      }
      for (const child of parent.children) {
        const here = hostOf(child);
        // A child that moved away left its old machine as an exited child leaves
        // its own: that machine is drained once more, for a report it left there.
        // Each machine it left counts, not only the last (issue #241): a quick
        // chain of moves must not strand a report on the first machine.
        const places: { host: string; left?: number }[] = [{ host: hostOf(child), left: child.exitedAt ? Date.parse(child.exitedAt) : undefined }];
        for (const departure of departuresOf(child)) {
          if (this.names.same(departure.host, places[0]?.host ?? LOCAL_HOST)) continue;
          const left = Date.parse(departure.at) || 0;
          const known = places.find((place) => this.names.same(place.host, departure.host));
          if (!known) places.push({ host: departure.host, left });
          else if (known.left !== undefined) known.left = Math.max(known.left, left);
        }
        for (const { host, left } of places) {
          if (host === LOCAL_HOST) continue;
          const entry = want(host);
          entry.parentIds.add(parent.id);
          // A parent speaks for a machine only through a child record it holds on
          // that machine: its list for a host it never wrote a record on could
          // empty that machine's records the first time it connected from
          // somewhere new (issue #439). The list goes even when empty, which
          // reads as "none of my children run there", so a record for an exited
          // child goes on proof rather than on the age. Only a child that has not
          // exited belongs on it, since an exited id would keep that record
          // forever (issue #436).
          //
          // A place the child left speaks the same way, and its list is empty
          // when the child is the only one there: the record a move left behind
          // is one its parent no longer runs, and the hello that omits it is the
          // proof its machine needs (issue #445). A child caught mid-crossing
          // still runs at the place its record names until the crossing ends,
          // so it stays on that place's list and its record there is kept.
          const there = this.names.same(host, here);
          const crossing = child.moving !== undefined && !there;
          if (there || left !== undefined) {
            const list = entry.byParent.get(parent.id) ?? [];
            entry.byParent.set(parent.id, list);
            if (there && left === undefined) list.push(child.id);
            else if (crossing && left !== undefined) list.push(child.id);
          }
          const drained = Date.parse(this.links.get(entry.key)?.state.lastDrainAt ?? this.memoryFor(entry.key, entry.host).lastDrainAt ?? '') || 0;
          if (left === undefined) entry.children.push(child.id);
          else if (left >= drained) {
            entry.children.push(child.id);
            entry.exitedSinceDrain = Math.max(entry.exitedSinceDrain, left);
          }
        }
      }
    }
    return wanted;
  }

  /**
   * What earlier daemons learnt about a machine, under any spelling it was
   * kept under: the machine's name at that time, which is the label herdr
   * shows for it.
   */
  private memoryFor(key: string, host: string): RelayMemory {
    const direct = this.memory[host] ?? this.memory[key];
    if (direct) return direct;
    for (const [spelling, entry] of Object.entries(this.memory)) if (this.names.identity(spelling) === key) return entry;
    return {};
  }

  private open(host: string, parentIds: string[], childrenByParent: { parentId: string; childIds: string[] }[]): Link {
    const key = this.names.identity(host);
    const shown = this.names.label(key) ?? host;
    const remembered = this.memoryFor(key, shown);
    // Live work opens the link again, and its close is no longer what holds there (issue #699).
    this.closed.delete(key);
    const link: Link = {
      key,
      host: shown,
      state: { host: shown, status: 'connecting', since: this.iso(), attempts: 0, children: [], ...(remembered.lastDrainAt ? { lastDrainAt: remembered.lastDrainAt } : {}), ...(remembered.lastConnectedAt ? { lastConnectedAt: remembered.lastConnectedAt } : {}) },
      buffer: '',
      stderr: '',
      parentIds,
      childrenByParent,
      sent: { parentIds: [], childrenByParent: [] },
      drainedFor: [],
      subscribed: false,
      answered: false,
      pingMissed: 0,
      offer: this.offerProtocol,
      drain: true,
      drainAskedAt: 0,
      closing: false,
      reads: new Map(),
      refusedTypes: new Set(),
      waiters: new Set(),
    };
    this.connect(link);
    this.statusChanged();
    return link;
  }

  private connect(link: Link): void {
    if (this.stopped || link.closing) return;
    link.timer = undefined;
    link.buffer = '';
    link.stderr = '';
    link.farError = undefined;
    link.subscribed = false;
    link.answered = false;
    link.pingAwaiting = undefined;
    link.pingMissed = 0;
    link.refusedTypes.clear();
    delete link.state.nextAttemptAt;
    this.resolve(link.host)
      .then((profile) => {
        if (this.stopped || link.closing) return;
        // Herdr names the machine, so a second spelling of it joins this connection rather than opening another (issue #396).
        this.names.learn(profile);
        if (this.names.identity(link.host) !== link.key && !this.rekey(link, this.names.identity(link.host))) return;
        link.state.target = profile.target;
        this.log(`relay: connecting to machine ${link.host} as ${profile.target}${link.state.attempts ? `, attempt ${link.state.attempts + 1}` : ''}`);
        link.state.sshAgent = hasAgent(this.env);
        const child = spawn(this.ssh, relayBridgeArgv(profile.target, this.heartbeatMs), { stdio: ['pipe', 'pipe', 'pipe'], env: this.env });
        link.process = child;
        child.stdin.on('error', () => {});
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => this.read(link, child, chunk));
        child.stderr.on('data', (chunk: Buffer) => {
          link.stderr = cutStart(`${link.stderr}${chunk.toString('utf8')}`, 2_000);
        });
        child.on('error', (error) => this.lost(link, child, { kind: 'error', reason: `ssh could not start: ${error.message}` }));
        child.on('close', (code, signal) => this.lost(link, child, this.why(link, profile.target, code, signal)));
        this.subscribe(link, true);
      })
      .catch((error: unknown) => this.lost(link, undefined, { kind: 'error', reason: `machine ${link.host} could not be resolved: ${(error as Error).message}` }));
  }

  /**
   * How a connection ended, from what ssh reported and the far end printed. A
   * bridge that leaves with status 0 and printed nothing left on its own,
   * because the far daemon closed the connection, as a drain does: that is a
   * stop, not a failure (issue #432). Everything else is a failure: a non-zero
   * exit, a signal, a refused connection or a failed handshake.
   */
  private why(link: Link, target: string, code: number | null, signal: NodeJS.Signals | null): Ended {
    // A Node program that throws prints its stack after the error line, so the far end's own error line leads, never the last frames.
    const detail = link.farError ?? farErrorLine(link.stderr);
    const advice = link.farError || code === 255 || code === null ? undefined : releaseAdvice(link.host, { code, stdout: '', stderr: link.stderr, command: ['relay-bridge'] });
    if (code === 0 && !detail) return { kind: 'stop', reason: `the far daemon closed the connection, and ssh ${target} exited with 0` };
    // The invocation ssh ran, so a reader knows which command answered, and, when the only thing it printed is a Node warning, what the tail was (issue #445).
    const warned = !link.farError && code === 255 && detail?.startsWith(ONLY_A_WARNING);
    const unknown = warned ? ` ${EXIT_255_NOTE}.` : '';
    return { kind: 'error', reason: `ssh ${target} bellwether relay-bridge ${code === null ? `ended on ${signal ?? 'a signal'}` : `exited with ${code}`}${detail ? `: ${detail}` : ''}${unknown}${advice ? ` ${advice}` : ''}` };
  }

  /**
   * Put a link under the machine id herdr just named, so another spelling of
   * that machine shares the connection rather than opening a second one to it
   * (issue #396). A link that finds one already open to that machine is a
   * duplicate: it closes, and its callers are told to ask again.
   */
  private rekey(link: Link, key: string): boolean {
    const other = this.links.get(key);
    this.links.delete(link.key);
    link.key = key;
    if (other) {
      this.close(link, `another connection to machine ${other.host} already carries it`, true);
      this.statusChanged();
      return false;
    }
    this.links.set(key, link);
    // The name it was opened under stays the one a person reads, and the id it answers to carries every other spelling.
    this.log(`relay: machine ${link.host} answers to herdr id ${key} as well, and one connection carries both names`);
    this.statusChanged();
    return true;
  }

  /** A connection ended or never started: say so, and try again after the backoff. */
  private lost(link: Link, child: ChildProcess | undefined, ended: Ended): void {
    if (child && link.process !== child) return;
    link.process = undefined;
    link.subscribed = false;
    this.stopHeartbeat(link);
    for (const read of link.reads.values()) {
      clearTimeout(read.timer);
      read.reject(new RelayAnswerLost(`the connection to machine ${link.host} ended: ${ended.reason}`));
    }
    link.reads.clear();
    if (link.closing || this.stopped) return;
    const was = link.state.status;
    link.state.attempts += 1;
    // The attempt's own time has a field of its own, in this link's memory only, and `lastConnectedAt` keeps the last hello (issue #514).
    link.state.lastAttemptAt = this.iso();
    // The two endings get a field each, so a stop is never read as a fault and a fault never hides behind a stop.
    if (ended.kind === 'error') link.state.lastError = ended.reason;
    else {
      delete link.state.lastError;
      link.state.lastStoppedAt = this.iso();
      link.state.lastStopReason = ended.reason;
    }
    if (was !== 'reconnecting') {
      link.state.status = 'reconnecting';
      link.state.since = this.iso();
    }
    const delay = reconnectDelay(link.state.attempts, this.initialDelayMs, this.maxDelayMs);
    link.state.nextAttemptAt = new Date(this.now() + delay).toISOString();
    this.log(`relay: ${was === 'connected' ? 'lost' : 'could not reach'} machine ${link.host}, retry in ${Math.max(1, Math.round(delay / 1000))} s: ${ended.reason}`);
    this.remember(link);
    this.statusChanged();
    for (const waiter of [...link.waiters]) waiter();
    link.timer = setTimeout(() => this.connect(link), delay);
    link.timer.unref?.();
  }

  private subscribe(link: Link, drain: boolean): void {
    // Only a draining subscribe has asked for everything that waits.
    if (drain) link.drainAskedAt = this.now();
    // A subscribe that an older daemon refuses is sent again at the lower protocol on the same connection (issue #414), so the next one repeats what this one asked for.
    link.drain = drain;
    // The parents this machine serves, whose records here are live: only their refusals may end a child's call (issue #819).
    const owner = link.parentIds.filter((parentId) => {
      const record = readParent(parentId);
      return record !== undefined && record.releasedAt === undefined;
    });
    this.write(link, formatRequest({ type: 'relay-subscribe', protocol: link.offer, parentIds: link.parentIds, owner, ...(link.childrenByParent.length ? { children: link.childrenByParent } : {}), ...(drain ? {} : { drain: false }), takes: [RELAY_VERDICT, RELAY_VERDICT_ENDS, RELAY_DEPTH_FORWARD, RELAY_SELF_RESTART, RELAY_SELF_COMPACT] }));
    // The lists this connection now holds are the ones this request names, and only those.
    link.sent = { parentIds: [...link.parentIds], childrenByParent: link.childrenByParent.map((list) => ({ parentId: list.parentId, childIds: [...list.childIds] })) };
    if (drain) link.drainedFor = [...link.parentIds];
  }

  private read(link: Link, child: ChildProcess, chunk: string): void {
    if (link.process !== child) return;
    link.buffer += chunk;
    let index = link.buffer.indexOf('\n');
    while (index >= 0) {
      const line = link.buffer.slice(0, index);
      link.buffer = link.buffer.slice(index + 1);
      index = link.buffer.indexOf('\n');
      if (!line.trim()) continue;
      let reply: DaemonReply;
      try {
        reply = JSON.parse(line) as DaemonReply;
      } catch {
        // An older bellwether there prints its usage for a command it does not know, and exits.
        link.farError ??= `the bellwether command on machine ${link.host} does not speak the relay protocol; it printed ${JSON.stringify(line.slice(0, 120))}. Update @elecnix/bellwether on machine ${link.host}.`;
        this.log(`relay: machine ${link.host} sent a line that is not the relay protocol`);
        continue;
      }
      this.dispatch(link, child, reply);
    }
    // Only the unfinished line counts against the limit, so two whole lines in one chunk never trip it.
    if (link.buffer.length > MAX_DAEMON_FRAME_BYTES) {
      link.farError = `machine ${link.host} sent a line over ${MAX_DAEMON_FRAME_BYTES} characters`;
      child.kill('SIGTERM');
    }
  }

  /**
   * Refuse a request the far daemon said it does not serve, in the words of the
   * build it runs, before the request goes out. A daemon from before 0.1.16
   * lists no features, and then only the request itself can answer
   * (issue #318).
   */
  private requireServed(link: Link, type: PendingRead['type']): void {
    const served = link.state.farFeatures;
    if (!served || served.includes(type) || !featureNamed(type)) return;
    throw new FarPredates(predates(link.state, type));
  }

  private dispatch(link: Link, child: ChildProcess, reply: DaemonReply): void {
    if (reply.type === 'relay-hello') {
      const was = link.state.status;
      const before = JSON.stringify(link.state);
      if (typeof reply.protocol === 'number') {
        // The pair speaks the lower of the two protocols (issue #414). A far daemon from this fix accepts the
        // newer offer and answers with its own, so say the choice once where an operator reads it.
        if (reply.protocol < link.offer) this.log(`relay: machine ${link.host} serves up to protocol ${reply.protocol}, below this daemon's ${link.offer}; the pair speaks ${reply.protocol}`);
      }
      link.subscribed = true;
      link.answered = true;
      // A hello replaces the record's relay state rather than merging into it (issue #445). An ending from
      // before this hello, a failure or a stop, is not something this link knows any more: the far end just
      // answered, and a reader that saw the old ending beside `connected` would read a machine that works as
      // one that is away. What is not a fact of this connection, the drain of the machine and the agent
      // socket and target this process holds, stays.
      const features = Array.isArray(reply.features) ? reply.features.filter((name): name is string => typeof name === 'string') : undefined;
      const protocol = typeof reply.protocol === 'number' ? reply.protocol : link.state.farProtocol;
      link.state = {
        host: link.host,
        ...(link.state.target ? { target: link.state.target } : {}),
        status: 'connected',
        since: was === 'connected' ? link.state.since : this.iso(),
        attempts: 0,
        children: link.state.children,
        ...(link.state.lastDrainAt ? { lastDrainAt: link.state.lastDrainAt } : {}),
        ...(link.state.sshAgent !== undefined ? { sshAgent: link.state.sshAgent } : {}),
        lastConnectedAt: this.iso(),
        // A hello that names no protocol is from a daemon that predates the field, which leaves the newest one known as it was.
        ...(protocol !== undefined ? { farProtocol: protocol } : {}),
        // An older daemon there names none of these, and then none is kept from an earlier connection.
        ...(reply.version ? { farVersion: reply.version } : {}),
        ...(reply.build ? { farBuild: reply.build } : {}),
        // What that daemon serves, so a request it lacks is refused here, by name, rather than at the far end (issue #318).
        ...(features?.length ? { farFeatures: features } : {}),
      };
      if (was !== 'connected') this.log(`relay: connected to machine ${link.host} as ${link.state.target}, which runs ${runsOn(reply)}, where ${reply.waiting} report(s) wait`);
      // The heartbeat needs what this hello named, so it starts after the state it replaces (issue #762).
      this.startHeartbeat(link);
      this.remember(link);
      // Any change a person can read is a topology change, so an observer's snapshot never presents a state older than this hello.
      if (before !== JSON.stringify(link.state)) this.statusChanged();
      for (const waiter of [...link.waiters]) waiter();
      for (const handler of this.connectedHandlers) handler(link.host, was !== 'connected');
      // The link can take a subscribe now, and what it holds may have changed while
      // it could not: a child list that a daemon read before this hello is the list
      // the far machine keeps, so the difference goes out here rather than never
      // (issue #465).
      this.sync();
      return;
    }
    if (reply.type === 'relay-report') {
      const report = reply.report;
      const acking = (link.acking ??= new Set());
      const ack = this.take(link.host, report).then((outcome) => {
        // A daemon that no longer serves the session answers nothing, so the child's call waits for the daemon that does (issue #819).
        if (outcome.ignored !== undefined) {
          this.log(`relay: left report ${report.receipt} from child ${report.childId} unanswered: ${outcome.ignored}`);
          return;
        }
        this.write(link, formatRequest({ type: 'relay-ack', receipt: report.receipt, ...(outcome.refused ? { refused: outcome.refused } : {}), ...(outcome.answer ? { answer: outcome.answer } : {}), ...(outcome.owner !== undefined ? { owner: outcome.owner } : {}) }));
      });
      acking.add(ack);
      void ack.finally(() => acking.delete(ack));
      return;
    }
    if (reply.type === 'relay-drained') {
      const sent = reply.sent;
      void Promise.all([...(link.acking ?? [])]).then(() => {
        link.state.lastDrainAt = this.iso();
        if (sent) this.log(`relay: drained machine ${link.host}, ${sent} report(s)`);
        this.remember(link);
        // The drain may have been the last thing an exited child's host was kept open for.
        this.sync();
      });
      return;
    }
    if (reply.type === 'result' && link.pingAwaiting !== undefined && reply.id === link.pingAwaiting) {
      // The far daemon answered the ping, so it is running and its socket carries requests.
      link.pingAwaiting = undefined;
      link.pingMissed = 0;
      return;
    }
    if (reply.type === 'result') {
      const read = link.reads.get(reply.id);
      if (!read) return;
      link.reads.delete(reply.id);
      clearTimeout(read.timer);
      if (reply.error !== undefined) read.reject(reply.code === 'pane_watched' ? new ClaimRefused(reply.error) : new Error(reply.error));
      else read.resolve(reply.text ?? '');
      return;
    }
    if (reply.type === 'error' && reply.code === 'unknown_type' && link.answered && !reply.message.includes(JSON.stringify('relay-subscribe'))) {
      // A daemon there that predates a request this one sends answers
      // unknown_type, without the request's id, once for each request of that
      // type it received, and keeps the connection. Each request of that type
      // waiting here is refused by name, with the release that brings it. The
      // requests of one type come many at a time, because a parent confirms
      // every child it started on a machine as soon as its relay comes back,
      // so a refusal for a request already answered changes nothing: a machine
      // one build behind costs its features, never the link that carries every
      // report (issue #318). A far end that refused the relay itself, before
      // answering it or on a later subscription, is the branch below instead.
      // The far daemon names the request's own id when its build echoes one, so exactly that request is settled.
      // A build from before that names only the type, and then each request of that type is refused.
      const named = reply.id ? [...link.reads].filter(([id]) => id === reply.id) : [];
      const refused = named.length ? named : [...link.reads].filter(([, read]) => reply.message.includes(JSON.stringify(read.type)));
      for (const [id, read] of refused) {
        link.reads.delete(id);
        clearTimeout(read.timer);
        read.reject(new FarPredates(predates(link.state, read.type)));
      }
      if (!link.refusedTypes.has(reply.message)) {
        link.refusedTypes.add(reply.message);
        this.log(`relay: the daemon on machine ${link.host} does not serve a request this one sends, and refused it by name: ${reply.message}`);
      }
      return;
    }
    if (reply.type === 'error') {
      // A far daemon from before this fix refuses a subscribe that states a protocol above its own, and
      // names the range it serves. Step the offer down to that and subscribe again on the same connection:
      // a refusal at the message is recoverable, where ending the socket is an outage (issue #414).
      if (reply.code === 'protocol_mismatch' && !link.subscribed && typeof reply.protocol === 'number') {
        const floor = Math.max(MIN_RELAY_PROTOCOL, reply.minProtocol ?? MIN_RELAY_PROTOCOL);
        const down = Math.min(link.offer - 1, reply.protocol);
        if (down >= floor) {
          this.log(`relay: the daemon on machine ${link.host} refused protocol ${link.offer} and serves up to ${reply.protocol}; stepping this daemon's subscribe down from ${link.offer} to ${down}, so the pair speaks ${down}`);
          link.offer = down;
          this.subscribe(link, link.drain);
          return;
        }
      }
      // The far end refused the subscribe, and no request of this link can be answered without it. End the connection with its reason: a far daemon from before the relay answers unknown_type, and one with no protocol in common names the range it serves.
      const far = reply.code === 'protocol_mismatch' && typeof reply.protocol === 'number' ? `, and it serves protocols ${reply.minProtocol ?? 'unknown'} to ${reply.protocol}, where this daemon's relay offers up to ${this.offerProtocol}` : '';
      // Only a daemon that stated the range it serves lets this one say which side to update; one from before the field keeps the older advice.
      const advice = reply.code === 'protocol_mismatch'
        ? typeof reply.protocol === 'number'
          ? `${far}. The two machines share no daemon protocol, so update whichever one runs the older release.`
          : '. Update @elecnix/bellwether on that machine.'
        : reply.code === 'unknown_type'
          ? '. Update @elecnix/bellwether on that machine.'
          : '';
      link.farError = `the daemon on machine ${link.host} answered ${reply.code}: ${reply.message}${advice}`;
      child.kill('SIGTERM');
      return;
    }
    // A newer far daemon may send what this one does not know: logged once per machine and type, and ignored.
    const key = `${link.host} ${String((reply as { type?: unknown }).type)}`;
    if (!this.unknownReplies.has(key)) {
      this.unknownReplies.add(key);
      this.log(`relay: machine ${link.host} sent ${JSON.stringify((reply as { type?: unknown }).type)}, which this daemon does not know; ignored`);
    }
  }

  /** Write a report into the parent it names, once per receipt, or refuse it. */
  private async take(host: string, report: RelayReport): Promise<RelayOutcome> {
    try {
      return await this.accept(host, report);
    } catch (error) {
      return { refused: (error as Error).message };
    }
  }

  private write(link: Link, line: string): void {
    const stdin = link.process?.stdin;
    if (stdin?.writable) stdin.write(line);
  }

  /**
   * Write a line at the heartbeat interval, and require an answer from the far
   * daemon once it serves ends (issue #762). A blank line is enough for an
   * older bridge, which counts it as a sign the parent is still there. A far
   * daemon that serves ends answers a `relay-ping`, and three in a row without
   * an answer end the connection: a daemon that is stopped leaves ssh and its
   * socket open, so only a request it answers proves it still runs.
   */
  private startHeartbeat(link: Link): void {
    this.stopHeartbeat(link);
    const pings = link.state.farFeatures?.includes(RELAY_VERDICT_ENDS) === true;
    link.heartbeat = setInterval(() => (pings ? this.ping(link) : this.write(link, '\n')), this.heartbeatMs);
    link.heartbeat.unref?.();
  }

  private ping(link: Link): void {
    if (link.pingAwaiting !== undefined) {
      link.pingMissed += 1;
      if (link.pingMissed >= 3) {
        const reason = `the daemon on machine ${link.host} stopped answering relay-ping: ${link.pingMissed} answers missed over ${link.pingMissed} heartbeats of ${this.heartbeatMs} ms`;
        this.log(`relay: ${reason}`);
        link.process?.kill('SIGTERM');
        this.lost(link, link.process, { kind: 'error', reason });
      }
      return;
    }
    const id = `ping${++this.sequence}`;
    link.pingAwaiting = id;
    this.write(link, formatRequest({ type: 'relay-ping', id }));
  }

  private stopHeartbeat(link: Link): void {
    if (link.heartbeat) clearInterval(link.heartbeat);
    link.heartbeat = undefined;
    link.pingAwaiting = undefined;
  }

  /**
   * Close a link. A graceful close ends the connection's input instead of
   * killing ssh, so each line already written, such as an acknowledgement,
   * reaches the far daemon before the bridge there exits (issue #227). ssh
   * gets `CLOSE_GRACE_MS` to leave on its own before it is killed.
   */
  private close(link: Link, reason: string, graceful = false): void {
    link.closing = true;
    this.stopHeartbeat(link);
    if (link.timer) clearTimeout(link.timer);
    link.timer = undefined;
    for (const read of link.reads.values()) {
      clearTimeout(read.timer);
      read.reject(new RelayAnswerLost(`the connection to machine ${link.host} closed: ${reason}`));
    }
    link.reads.clear();
    for (const waiter of [...link.waiters]) waiter();
    const child = link.process;
    link.process = undefined;
    if (!child || child.exitCode !== null) return;
    if (!graceful || !child.stdin?.writable) {
      child.kill('SIGTERM');
      return;
    }
    child.stdin.end();
    const kill = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGTERM');
    }, CLOSE_GRACE_MS);
    kill.unref?.();
    child.once('exit', () => clearTimeout(kill));
  }

  private remember(link: Link): void {
    // The attempt time stays out: it is what this daemon is doing now, and a later daemon has not tried until it does (issue #514).
    const { lastDrainAt, lastConnectedAt, lastError, lastStoppedAt, lastStopReason, target } = link.state;
    this.memory[link.host] = { ...(target ? { target } : {}), ...(lastDrainAt ? { lastDrainAt } : {}), ...(lastConnectedAt ? { lastConnectedAt } : {}), ...(lastError ? { lastError } : {}), ...(lastStoppedAt ? { lastStoppedAt } : {}), ...(lastStopReason ? { lastStopReason } : {}) };
    // One machine keeps one entry, under the name a person reads now (issue #445). An entry under a spelling
    // this process has since learnt, its herdr id or a name it no longer answers to, would go on holding the
    // older ending beside the new one, and a reader that joins records on the other spelling would take it.
    for (const [spelling, entry] of Object.entries(this.memory)) {
      if (spelling === link.host) continue;
      const same = this.names.identity(spelling) === link.key || (target !== undefined && entry.target === target);
      if (same) delete this.memory[spelling];
    }
    writeMemory(this.memory);
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }
}

/**
 * Whether a restart asks that machine to decide the child's channels: a change
 * the caller named, or a plan an earlier launch kept, both of which a daemon
 * from before 0.1.27 would drop without saying so (issue #574).
 */
function channelAsk(child: RelayRestartChild): boolean {
  return Boolean(child.channelChange?.add?.length || child.channelChange?.remove?.length || child.channelPlan?.added?.length || child.channelPlan?.removed?.length);
}

/** Whether a restart carries launch arguments, which a daemon from before issue #884 would drop without saying so. */
function argsAsk(child: RelayRestartChild): boolean {
  return Boolean(child.argPlan && Object.keys(child.argPlan).length);
}

/** Why a link with no live work closed, as relay-status says it (issue #699). */
export const NO_LIVE_WORK = 'no live work: no child of a parent here runs there, every report there was drained since the last exit, no freed or linked peer is there, and no read waits on it';

/**
 * What relay-status gives for a link this daemon closed for no live work: when
 * it closed, why, and the last connection and drain, which stay true after the
 * close. An attempt, an error or a far build belongs to the connection that
 * ended, so none of them carries over.
 */
function closedState(state: RelayHostState, at: string): RelayHostState {
  return {
    host: state.host,
    ...(state.target ? { target: state.target } : {}),
    status: 'closed',
    since: at,
    closedAt: at,
    closedReason: NO_LIVE_WORK,
    attempts: 0,
    children: [],
    ...(state.lastConnectedAt ? { lastConnectedAt: state.lastConnectedAt } : {}),
    ...(state.lastDrainAt ? { lastDrainAt: state.lastDrainAt } : {}),
  };
}

/**
 * The longest a link waits between two attempts. A machine that is off costs
 * nothing to try, and one that has come back waits out the whole delay, so the
 * cap stays at a minute (issue #528).
 */
export const RELAY_MAX_DELAY_MS = 60_000;

/** How long a link waits before the attempt after `attempts` ended ones: doubling from the first delay, up to the cap. */
export function reconnectDelay(attempts: number, initialMs: number, maxMs: number = RELAY_MAX_DELAY_MS): number {
  return Math.min(maxMs, initialMs * 2 ** Math.min(Math.max(attempts, 1) - 1, 20));
}

/** One sentence that says a far daemon is too old for a request, and which release brings it. */
export function predates(state: Pick<RelayHostState, 'host' | 'farVersion' | 'farBuild'>, request: string): string {
  const since = featureNamed(request)?.version;
  const runs = runsOn({ ...(state.farVersion ? { version: state.farVersion } : {}), ...(state.farBuild ? { build: state.farBuild } : {}) });
  const what = request === 'relay-adopt' ? 'cannot adopt a pane for a parent on another machine' : `does not serve ${request}`;
  return `machine ${state.host} runs ${runs}, which ${what}: that takes the ${request} request${since ? `, which came with bellwether ${since}` : ''}. Update @elecnix/bellwether on machine ${state.host}.`;
}

/** One sentence that says a host cannot be reached, and what is known about why. */
export function unreachable(state: RelayHostState): string {
  const ending = endingOf(state);
  const why = ending ? (ending.stopped ? `the connection ${ending.text}` : ending.text) : 'no connection has been made yet';
  const parts = [`machine ${state.host} is unreachable: ${why}`];
  parts.push(`Bellwether is ${state.status === 'reconnecting' ? `reconnecting${state.nextAttemptAt ? `, next attempt at ${state.nextAttemptAt}` : ''}` : 'still connecting'}`);
  parts.push(state.lastConnectedAt ? `last connected at ${state.lastConnectedAt}` : 'never connected');
  return `${parts.join('; ')}.`;
}

/** What a daemon keeps about one remote host across a restart. */
export interface RelayMemory {
  /** The SSH target the host resolved to, which a hand-over reads ssh's configuration for (issue #245). */
  target?: string;
  lastDrainAt?: string;
  /** When a far daemon last answered the relay. A failed attempt never writes it, and it outlives the daemon (issue #514). */
  lastConnectedAt?: string;
  /** Why the newest connection failed, when it failed rather than stopped. */
  lastError?: string;
  /** When the newest connection stopped, rather than failed, and why. */
  lastStoppedAt?: string;
  lastStopReason?: string;
}

/** What earlier daemons on this machine learnt about each remote host. */
export function readMemory(): Record<string, RelayMemory> {
  const parsed = store().meta<unknown>('relay-hosts', 'hosts');
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, { lastDrainAt?: string }>) : {};
}

function writeMemory(memory: Record<string, unknown>): void {
  try {
    store().putMeta('relay-hosts', 'hosts', memory);
  } catch {
    // The state in memory still holds; a restart only forgets the last drain.
  }
}

/** The child ids each parent names on one machine, sorted so a second subscribe sends the same list as the first. */
function childLists(byParent: Map<string, string[]>): { parentId: string; childIds: string[] }[] {
  return [...byParent.entries()].map(([parentId, childIds]) => ({ parentId, childIds: [...childIds].sort() })).sort((a, b) => a.parentId.localeCompare(b.parentId));
}

/** One string for a whole child list, so a change is comparable in one step. */
function childListsKey(lists: readonly { parentId: string; childIds: string[] }[]): string {
  return lists.map((list) => `${list.parentId}:${list.childIds.join(',')}`).join('\n');
}

/** Which Bellwether a child machine's daemon runs, as its relay hello said, in a few words. */
export function runsOn(hello: { version?: string; build?: string }): string {
  if (!hello.version) return 'a Bellwether that predates naming its version and build';
  return `bellwether ${hello.version}${hello.build ? ` build ${hello.build}` : ', a build that names no commit'}`;
}

/** Why a parent will not type in place of a daemon that cannot gate a pane, and what to update. */
function paneGateAdvice(host: string, version: string | undefined): string {
  const feature = featureNamed('relay-message.expectIdle');
  const brings = feature ? ` ${feature.name} came with bellwether ${feature.version}.` : '';
  return `machine ${host} runs ${version ? `bellwether ${version}` : 'a Bellwether that names no version'}, which cannot prove its pane is at rest before typing, so this one typed nothing in its place.${brings} Update @elecnix/bellwether on machine ${host}, and send the message again.`;
}

/**
 * A parent's message to a child on another machine, over the relay to that
 * machine's daemon, which answers whether the child's session took it. A far
 * daemon that predates relay-message, or a machine out of reach, gives the
 * reason the caller records: a message from agent_send is never typed into
 * that machine's pane from here (issue #828).
 */
export async function relayInbox(links: Pick<RelayLinks, 'message' | 'adopt' | 'state'>, parentId: string, child: Pick<ChildRecord, 'id' | 'host' | 'origin' | 'launchedAt' | 'name' | 'kind' | 'paneId' | 'paneHerdr' | 'session' | 'farRecordLost'>, message: InboxMessage, options: InboxOptions = {}): Promise<InboxAnswer> {
  const host = hostOf(child);
  // The pane and its herdr session cross with the message, so the daemon there
  // types into the pane this parent holds and no other (issue #828).
  const send = (): Promise<RelayMessageAnswer> =>
    links.message(host, parentId, child.id, message, {
      ...options,
      ...(child.paneId ? { paneId: child.paneId } : {}),
      ...(child.paneHerdr ? { herdrSession: child.paneHerdr } : {}),
    });
  try {
    const answer = await send();
    if (answer.delivered) {
      farRecordHeld(parentId, child);
      // That machine typed it after its own pane gate, so its reason is why its
      // session path did not take the message (issue #828).
      if (answer.typed) return { delivered: true, via: answer.via, typed: true, typedReason: `machine ${host} answered: ${answer.reason ?? 'no session there took the message'}` };
      return answer;
    }
    if (!answer.unheld) {
      const said = `machine ${host} answered: ${answer.reason}`;
      // A daemon from before the pane gate cannot prove a pane is at rest, and
      // this parent no longer types into another machine's pane in its place
      // (issue #828). Its answer names the release that changes that.
      const advice = options.expectIdle && !answer.held && !answer.paneRefused ? paneGateAdvice(host, links.state(host)?.farVersion) : undefined;
      return {
        delivered: false,
        reason: advice ? `${said.replace(/[.\s]+$/, '')}. ${advice}` : said,
        ...(answer.held ? { held: true as const } : {}),
        ...(answer.paneRefused ? { paneRefused: true as const } : {}),
        ...(answer.typedInDoubt ? { typedInDoubt: true as const } : {}),
      };
    }
    // This registry and that machine disagree about the child (issue #219).
    // An adopted child's record there is a claim, which this daemon can make
    // again; a spawned child's needs the files only a spawn writes there.
    const lost = `machine ${host} holds no running child ${child.id} for parent ${parentId}`;
    if (!reclaimsFarRecord(child)) {
      farRecordGone(parentId, child, host, answer.reason);
      return { delivered: false, reason: `${lost}, so doctor names it until agent_spawn with resume registers it there again` };
    }
    let claimed: RelayAdoptAnswer;
    try {
      claimed = await links.adopt(host, adoptionClaim(parentId, child));
    } catch (error) {
      const why = (error as Error).message.replace(/\.$/, '');
      if (!(error instanceof ClaimRefused)) return { delivered: false, reason: `${lost}, and the claim could not be made again: ${why}` };
      // That machine holds the pane for someone else. This registry and that
      // machine's claims are two sources of authority that disagree, and a
      // typed copy would go into a pane another parent holds (issue #279).
      const reason = `${lost}, and refused to take the claim back: ${why}`;
      farRecordGone(parentId, child, host, reason, true);
      return { delivered: false, reason, refused: contestedRefusal(child, 'message', { host, reason }) };
    }
    if (claimed.childId !== child.id) {
      // One pane under two child ids of this parent: the two records disagree, and a typed copy could reach either (issue #279).
      const why = `it holds pane ${child.paneId} for this parent as child ${claimed.childId}`;
      farRecordGone(parentId, child, host, why, true);
      const reason = `${lost}: ${why}. Run agent_adopt on the pane to take that id`;
      return { delivered: false, reason, refused: contestedRefusal(child, 'message', { host, reason: why }) };
    }
    farRecordHeld(parentId, child);
    const note = `Machine ${host} had lost its record of child ${child.id}, so Bellwether claimed pane ${child.paneId} there again before sending.`;
    // The claim is written before this send, so the gate on that machine runs
    // against the pane it just took back (issue #828).
    const again = await send();
    if (again.delivered) return again.typed ? { delivered: true, via: again.via, typed: true, typedReason: `machine ${host} answered: ${again.reason ?? 'no session there took the message'}`, note } : { ...again, note };
    return {
      delivered: false,
      reason: `machine ${host} answered: ${again.reason}`,
      note,
      ...(again.held ? { held: true as const } : {}),
      ...(again.paneRefused ? { paneRefused: true as const } : {}),
      ...(again.typedInDoubt ? { typedInDoubt: true as const } : {}),
    };
  } catch (error) {
    // The request went out and its answer did not come back (issue #218). The
    // far daemon may have pushed the message to its session, so a typed copy
    // could enter the child twice. The parent's daemon asks again once the
    // relay is back, with relay-message-again.
    if (error instanceof RelayAnswerLost) return { delivered: true, via: '', inDoubt: true, unanswered: `the relay to machine ${host} lost its answer: ${error.message.trim()}` };
    return { delivered: false, reason: (error as Error).message, ...(links.state(host)?.status === 'connected' ? {} : { unreachable: true as const }) };
  }
}

/** Put on the record that the child's machine holds no record of it (issue #219). */
function farRecordGone(parentId: string, child: Pick<ChildRecord, 'id'>, host: string, reason: string, contested = false): void {
  updateChild(parentId, child.id, (entry) => farRecordLost(entry, { host, reason, contested }));
}

/** Clear the mark once the child's machine holds the child again. */
function farRecordHeld(parentId: string, child: Pick<ChildRecord, 'id' | 'farRecordLost'>): void {
  if (!child.farRecordLost) return;
  updateChild(parentId, child.id, heldAgain);
}
