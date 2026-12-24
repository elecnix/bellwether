// The daemon client: one connection per session, started on demand. A tool
// call, a receipt and an event all cross the same socket, and a reconnect
// replays the events the session missed while it was away.
import type { GatewayReport } from '../core/gateway.ts';
import fs from 'node:fs';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { bellwetherHome } from '../core/paths.ts';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BELLWETHER_BUILD_ID, BELLWETHER_PACKAGE_DIR, BELLWETHER_VERSION } from '../core/version.ts';
import { missingFeatureMessage, featureNamed, serves, unservedArgument, unservedSessionRestart, type DaemonOffer } from './features.ts';
import { DAEMON_PROTOCOL, MAX_DAEMON_FRAME_BYTES, MIN_DAEMON_PROTOCOL, formatRequest, type CompactAckRequest, type CompactPush, type DaemonReply, type DaemonRequest, type InboxMessage, type MessageAckRequest, type ObserveRequest, type ObservingReply, type ParentHello, type AdoptRequest, type KnowledgeRequest, type RelayHostState, type ReportRequest, type ServedTool, type SessionsReply, type TopologyPush, type WatchEventPush } from './protocol.ts';
import type { SecretDelivery } from '../core/secrets.ts';
import { fallbackTools } from '../integrations/tool-definitions.ts';
import { isAlive, readLock, type DaemonStarter } from './lock.ts';
import { clearDrain, daemonEntry, missingDrainEntry, openDaemonLog, recordDrain, startEntry, writeDaemonLog } from '../core/daemon-record.ts';
import { STARTER_VARIABLE, describeSelf, type StarterDescription } from './starter.ts';
import { HANDOVER_TIMEOUT_MS, decideHandOver, type DaemonIdentity } from './handover.ts';
import { canConnect } from './connect.ts';
import type { ModelPair, OutboxEntry } from '../core/types.ts';
import type { AncestryAnswer } from '../core/ancestry.ts';
import type { Topology, TopologyEvent } from '../core/topology.ts';
import { rosterFrom, type RosterChild } from '../core/roster.ts';
import { reportedRoute } from '../core/route-env.ts';
import type { RelayRecord } from '../core/relay-records.ts';
import type { RelayCleanupAnswer } from '../core/relay-register.ts';

const DEFAULT_TIMEOUT_MS = 60_000;
const START_TIMEOUT_MS = 10_000;
const RECONNECT_DELAY_MS = 200;
/**
 * How many receipts the client keeps settled. A publish crossing a receipt
 * reaches the adapter within one socket write, so a receipt older than a few
 * hundred events cannot be the one a replay carries (issue #77).
 */
const SETTLED_KEPT = 512;

/**
 * How a client that keeps trying reaches a daemon that is not up yet. A
 * harness can start its Bellwether adapter before the daemon that serves it,
 * and a session whose daemon is slow to start would otherwise answer
 * "connection refused" for the rest of its life.
 *
 * The first delay is short, because the daemon a session started usually
 * answers within a second, and each later one doubles to a cap so a machine
 * that cannot run a daemon is not hammered. After the bound the client stops
 * the timer and makes one attempt per call, so a daemon that starts later is
 * still reached without the session being restarted.
 */
export const REACH_BASE_MS = 250;
export const REACH_CAP_MS = 10_000;
export const REACH_FOR_MS = 5 * 60_000;
/** How long a tool call waits for a connection while the client still retries. */
export const CALL_WAIT_MS = 5_000;

/** The delay before the next attempt, from the number of attempts already made. */
export function reachDelay(attempt: number): number {
  const grown = REACH_BASE_MS * 2 ** Math.max(0, attempt - 1);
  return Math.min(REACH_CAP_MS, grown);
}

export interface ConnectOptions {
  home?: string;
  socketPath?: string;
  /** Start the daemon when nothing answers on the socket. Default true. */
  spawn?: boolean;
  timeoutMs?: number;
  /**
   * How long to wait for an older daemon to let go of its socket and its lock
   * during a hand-over. Defaults to the product's 90 s, which a real daemon is
   * given; a test sets it low so a hang fails fast instead of at the limit.
   */
  handoverTimeoutMs?: number;
  log?: (message: string) => void;
  /** The daemon entry point, overridable so a test can point at its own. */
  entry?: string;
  /** How long a started client keeps retrying in the background. Defaults to `REACH_FOR_MS`; a test sets it low. */
  retryForMs?: number;
  /** The first retry delay. Defaults to `REACH_BASE_MS`; a test sets it low. */
  retryBaseMs?: number;
  /** How long a tool call waits for a connection while the client retries. Defaults to `CALL_WAIT_MS`. */
  callWaitMs?: number;
  /**
   * The version and protocol this client presents, which a test lowers to
   * play a session from an older release. A session never sets them.
   */
  identity?: DaemonIdentity;
}

interface Connection {
  socket: net.Socket;
  buffer: string;
  /** Left on purpose for a hand-over, so its close starts no reconnect. */
  abandoned?: boolean;
}

/** What a handshake learned: the session's parent id, which daemon answered, and the protocol the two speak. */
interface Hello {
  parentId: string;
  pid: number;
  daemon: DaemonIdentity;
  offer: DaemonOffer;
  spoken: number;
  /** The tools the daemon serves this session, when its hello listed them. */
  served?: ServedTool[];
}

/** How many times a client hands over or restarts before it gives up on one connect. */
const ESTABLISH_ATTEMPTS = 4;

/**
 * The variables that name one session. The daemon serves every session on the
 * machine, so it starts without the identity of whichever session started it.
 */
export const SESSION_IDENTITY = ['BELLWETHER_PARENT', 'BELLWETHER_CHILD', 'BELLWETHER_CHILD_NAME', 'BELLWETHER_DEPTH', 'BELLWETHER_HARNESS', 'BELLWETHER_ROUTE', 'BELLWETHER_ROUTE_TIER', 'BELLWETHER_ROUTE_KEY_FILE', 'HERDR_PANE_ID', 'CLAUDE_CODE_SESSION_ID'] as const;

/**
 * The environment a daemon starts with: the caller's, less any session
 * identity, with the home and the socket the client connects through. Both
 * come from the client's one pair, never one from the client and the other
 * from whatever the environment names when the client starts the daemon, so a
 * process the daemon starts reads one Bellwether (issue #583).
 */
export function daemonEnv(env: NodeJS.ProcessEnv, home: string, socketPath: string): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env, BELLWETHER_HOME: home, BELLWETHER_DAEMON_SOCKET: socketPath };
  for (const key of SESSION_IDENTITY) delete next[key];
  return next;
}

/** A directory's device and inode, which a directory made again at the same path does not keep, or undefined when it is gone. */
function directoryIdentity(dir: string): string | undefined {
  try {
    const stat = fs.statSync(dir);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return undefined;
  }
}

/** A client that was connected found its home removed, so it starts no daemon there (issue #728). */
export class HomeRemoved extends Error {
  constructor(home: string) {
    super(`Bellwether's home ${home} was removed after this session connected to it, so this session starts no daemon there; restart the session to start Bellwether with a new home.`);
    this.name = 'HomeRemoved';
  }
}

/** A daemon that refused this client's hello, with the range it said it serves. */
class ProtocolMismatch extends Error {
  readonly daemonProtocol: number | undefined;
  readonly minProtocol: number | undefined;
  readonly version: string | undefined;
  readonly reason: string;

  constructor(reply: { message: string; protocol?: number; minProtocol?: number; version?: string }) {
    super(`protocol_mismatch: ${reply.message}`);
    this.reason = reply.message;
    this.daemonProtocol = typeof reply.protocol === 'number' ? reply.protocol : undefined;
    this.minProtocol = typeof reply.minProtocol === 'number' ? reply.minProtocol : undefined;
    this.version = typeof reply.version === 'string' ? reply.version : undefined;
    this.name = 'ProtocolMismatch';
  }
}

/**
 * The error for a daemon that refused this session outright. It quotes the
 * range the daemon serves, as the daemon gave it, and names the install that
 * has to change. Which one depends on the direction: a session too old for the
 * daemon updates its own install, and a daemon too old for the session is
 * upgraded on its machine.
 */
export function refusalMessage(socketPath: string, mismatch: { daemonProtocol?: number; minProtocol?: number; version?: string; reason: string }, own: DaemonIdentity, installDir = BELLWETHER_PACKAGE_DIR): string {
  const daemon = `the daemon on ${socketPath}${mismatch.version ? ` (Bellwether ${mismatch.version})` : ''}`;
  const range = mismatch.daemonProtocol === undefined ? 'did not say which protocols it serves' : mismatch.minProtocol !== undefined && mismatch.minProtocol !== mismatch.daemonProtocol ? `serves protocols ${mismatch.minProtocol} to ${mismatch.daemonProtocol}` : `serves protocol ${mismatch.daemonProtocol}`;
  const session = `this session speaks protocols ${MIN_DAEMON_PROTOCOL} to ${own.protocol} (Bellwether ${own.version ?? 'unknown'})`;
  const tooOldDaemon = mismatch.daemonProtocol !== undefined && mismatch.daemonProtocol < MIN_DAEMON_PROTOCOL;
  const fix = tooOldDaemon
    ? 'Upgrade the Bellwether install that started that daemon, or run bellwether drain so the next session starts one from its own install.'
    : `Update the Bellwether install at ${installDir}, then start this session again.`;
  return `${daemon} ${range}, and ${session}. It answered: ${mismatch.reason}. ${fix}`;
}

/** The daemon socket a client uses when none is given: the one under its home. */
export function defaultDaemonSocket(home: string): string {
  return path.join(home, 'daemon.sock');
}

/** A daemon's request for one recipient key, and the request the key answers. */
export interface SecretKeyAsk {
  nonce: string;
  request: string;
  name: string;
}

/** A grant this session holds, dropped: the value is gone from the record, and the file must go too. */
export interface SecretRevoke {
  request: string;
  name: string;
  reason: string;
}

export class DaemonClient {
  private connection: Connection | undefined;
  private readonly waiting = new Map<string, { tool: string; resolve: (text: string) => void; reject: (error: Error) => void; retry: () => void }>();
  /** Panes whose watch went out on the current connection, so a reconnect sends each again once. */
  private sentWatches = new Set<string>();
  private readonly handlers = new Set<(entries: OutboxEntry[]) => void>();
  private readonly toolHandlers = new Set<(tools: ServedTool[]) => void>();
  /** The tools the daemon last served this session, when it listed them. */
  private served: ServedTool[] | undefined;
  private readonly paneHandlers = new Map<string, Set<(status: string) => void>>();
  private readonly received = new Map<string, OutboxEntry>();
  /**
   * Entries this session settled, by receipt, so a copy that crosses its
   * receipt never puts one back in the unread view (issue #77). A publish
   * hands the adapter every entry the outbox still calls unread, and one
   * written before the daemon read a receipt reaches the adapter after it, so
   * that publish carries an entry the adapter has already dropped. Held as
   * the last SETTLED_KEPT receipts, because only a crossing that short can
   * bring one back.
   */
  private readonly settled = new Set<string>();
  private readonly unsentReceipts: string[] = [];
  private readonly messageHandlers = new Set<(message: InboxMessage, replay: boolean) => void>();
  private readonly secretKeyHandlers = new Set<(ask: SecretKeyAsk) => void>();
  private readonly secretGrantHandlers = new Set<(delivery: SecretDelivery) => void>();
  private readonly secretRevokeHandlers = new Set<(revoke: SecretRevoke) => void>();
  /** Key requests that arrived before the adapter set its handler. */
  private readonly heldSecretKeys: SecretKeyAsk[] = [];
  /** A grant or a refusal that arrived before the adapter set its handler, which the hello replay sends with its answer. */
  private readonly heldSecretGrants: { delivery: SecretDelivery }[] = [];
  private readonly heldSecretRevokes: SecretRevoke[] = [];
  /** Messages that arrived before the adapter set its handler, which a session that accepts messages holds for it. */
  private readonly heldMessages: { message: InboxMessage; replay: boolean }[] = [];
  /** Acknowledgements written while no connection was open, sent on the next one. */
  private readonly unsentAcks: string[] = [];
  private readonly watchHandlers = new Set<(push: WatchEventPush) => void>();
  /** Watch events that arrived before the adapter set its handler, as the hello's replay does. */
  private readonly heldWatchEvents: WatchEventPush[] = [];
  private readonly compactHandlers = new Set<(push: CompactPush) => void>();
  /** Compact pushes that arrived before the adapter set its handler. */
  private readonly heldCompact: CompactPush[] = [];
  private sequence = 0;
  private stopped = false;
  private reconnecting = false;
  /**
   * The home's device and inode when a daemon first answered this client's
   * hello. From then on the client starts a daemon only in that same
   * directory, and never makes the home again (issue #728).
   */
  private connectedHome: string | undefined;
  private lastEvents: OutboxEntry[] = [];
  /** The parent's live children, as the daemon sent them with its newest push or hello. */
  private lastRoster: RosterChild[] | undefined;
  private closedReply: (() => void) | undefined;
  /** What was logged once already, so a daemon that repeats something this client does not know is not logged each time. */
  private readonly warned = new Set<string>();

  parentId: string;
  pid: number;
  readonly socketPath: string;
  readonly home: string;

  private constructor(parent: ParentHello, home: string, socketPath: string, options: ConnectOptions) {
    this.parent = parent;
    this.parentId = '';
    this.pid = 0;
    this.home = home;
    this.socketPath = socketPath;
    this.log = options.log ?? (() => {});
    this.entry = options.entry;
    this.spawnAllowed = options.spawn !== false;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.handoverTimeoutMs = options.handoverTimeoutMs;
    this.retryForMs = options.retryForMs ?? REACH_FOR_MS;
    this.retryBaseMs = options.retryBaseMs ?? REACH_BASE_MS;
    this.callWaitMs = options.callWaitMs ?? CALL_WAIT_MS;
    this.identity = options.identity ?? { version: BELLWETHER_VERSION, protocol: DAEMON_PROTOCOL };
    // A test that presents another release's identity presents no build.
    this.build = options.identity ? undefined : BELLWETHER_BUILD_ID;
  }

  private readonly identity: DaemonIdentity;
  private readonly build: string | undefined;
  /** The build of the daemon this client spoke to last, when its hello named one. */
  daemonBuild: string | undefined;
  /** The daemon this client spoke to last, as its hello described it. */
  daemon: DaemonIdentity | undefined;
  /** What that daemon serves, for naming a missing feature. */
  offer: DaemonOffer | undefined;
  /** The protocol this session speaks with that daemon: its own, or the daemon's when the daemon is older. */
  spoken: number | undefined;

  private readonly parent: ParentHello;
  private readonly log: (message: string) => void;
  private readonly entry: string | undefined;
  private readonly spawnAllowed: boolean;
  private readonly timeoutMs: number;
  /** The hand-over wait this client passes on, or undefined for the product's default. */
  private readonly handoverTimeoutMs: number | undefined;
  /** Set by `start()`, whose client keeps reaching a daemon that is not up yet. */
  private reaching: { since: string; until: number; attempts: number; nextAt: number; lastError: string; timer?: NodeJS.Timeout } | undefined;
  private readonly retryForMs: number;
  private readonly retryBaseMs: number;
  private readonly callWaitMs: number;

  static async connect(parent: ParentHello, options: ConnectOptions = {}): Promise<DaemonClient> {
    const home = options.home ?? bellwetherHome();
    const socketPath = options.socketPath ?? defaultDaemonSocket(home);
    const client = new DaemonClient(parent, home, socketPath, options);
    client.adopt(await client.establish());
    return client;
  }

  /**
   * A client an adapter starts with, which may reach its daemon after the
   * harness has started it. The first attempt runs at once, and a failure
   * leaves a client whose calls wait for the retries rather than answering
   * "connection refused" for the session's whole life. The retries stop at
   * the bound, and each call then makes one attempt of its own.
   */
  static async start(parent: ParentHello, options: ConnectOptions = {}): Promise<DaemonClient> {
    const home = options.home ?? bellwetherHome();
    const socketPath = options.socketPath ?? defaultDaemonSocket(home);
    const client = new DaemonClient(parent, home, socketPath, options);
    // The first attempt is awaited, so an adapter that starts with a daemon
    // already up has its hello before it wires anything, exactly as `connect`
    // gave it. A failure leaves the retries running in the background.
    await client.beginReaching();
    return client;
  }

  /**
   * Start the retries, from now and for the bound. A dropped connection calls
   * this again, because a daemon that restarts is a new outage rather than
   * the end of the one this client already gave up on.
   */
  private async beginReaching(): Promise<void> {
    if (this.stopped) return;
    if (this.reaching?.timer) clearTimeout(this.reaching.timer);
    this.reaching = { since: new Date().toISOString(), until: Date.now() + this.retryForMs, attempts: 0, nextAt: 0, lastError: '' };
    await this.attempt();
    this.schedule();
  }

  /** Arm the next attempt, unless a connection exists, the loop gave up, or the client stopped. */
  private schedule(): void {
    const reaching = this.reaching;
    if (!reaching || this.stopped || this.connection) return;
    if (Date.now() >= reaching.until) return;
    const wait = Math.max(0, reaching.nextAt - Date.now());
    reaching.timer = setTimeout(() => {
      if (this.reaching !== reaching || this.stopped || this.connection) return;
      void this.attempt().then(() => this.schedule());
    }, wait);
    reaching.timer.unref?.();
  }

  /** What the client can say about a daemon it cannot reach, or undefined when it is connected. */
  state(): { connected: boolean; since?: string; until?: number; attempts?: number; lastError?: string } {
    if (this.connection) return { connected: true };
    if (!this.reaching) return { connected: false };
    return { connected: false, since: this.reaching.since, until: this.reaching.until, attempts: this.reaching.attempts, lastError: this.reaching.lastError };
  }

  /**
   * One attempt, then the next one after the backoff the attempt count gives,
   * for as long as the bound allows. The timer is unref'd, so a session that
   * ends takes it with it.
   */
  private async attempt(): Promise<void> {
    const reaching = this.reaching;
    if (!reaching || this.stopped || this.connection) return;
    reaching.attempts += 1;
    try {
      this.adopt(await this.establish());
      this.log(`reached the daemon on ${this.socketPath} after ${reaching.attempts} attempt(s)`);
      if (reaching.timer) clearTimeout(reaching.timer);
      this.reaching = undefined;
      return;
    } catch (error) {
      if (error instanceof HomeRemoved) {
        // Retries would only meet the same answer. A call still tries once, in case a session started Bellwether there again.
        if (reaching.timer) clearTimeout(reaching.timer);
        this.reaching = undefined;
        this.log(error.message);
        return;
      }
      reaching.lastError = (error as Error).message;
      reaching.nextAt = Date.now() + Math.min(this.retryBaseMs * 2 ** Math.max(0, reaching.attempts - 1), REACH_CAP_MS);
      if (Date.now() >= reaching.until) {
        this.log(`gave up reaching the daemon on ${this.socketPath} after ${reaching.attempts} attempt(s) within ${Math.round((reaching.until - Date.parse(reaching.since)) / 1000)} s, and tries once per call from now on: ${reaching.lastError}`);
      }
    }
  }

  /** The refusal a call gives while no daemon answers, naming what a person needs to act on. */
  private outageText(): string {
    const reaching = this.reaching;
    const doctor = 'Run `bellwether doctor` for what the daemon and this machine show.';
    if (!reaching) return `Bellwether could not reach its daemon on ${this.socketPath}. ${doctor}`;
    const attempts = `${reaching.attempts} attempt${reaching.attempts === 1 ? '' : 's'}`;
    if (Date.now() >= reaching.until) return `Bellwether has not reached its daemon on ${this.socketPath} since ${reaching.since} (${attempts}, last: ${reaching.lastError}), and it now tries once per call. ${doctor}`;
    return `Bellwether has not reached its daemon on ${this.socketPath} since ${reaching.since} (${attempts}, last: ${reaching.lastError}); it keeps trying until ${new Date(reaching.until).toISOString()}. ${doctor}`;
  }

  /**
   * Wait for a connection, for a client that keeps reaching its daemon: a
   * call made while the daemon is starting waits rather than failing, and one
   * made after the bound makes a single attempt of its own.
   */
  private async reach(ms: number): Promise<void> {
    if (this.connection) return;
    const deadline = Date.now() + ms;
    for (;;) {
      if (this.connection) return;
      if (this.stopped) throw new Error('the daemon client is closed');
      if (!this.reconnecting) await this.ensure().catch(() => undefined);
      if (this.connection) return;
      if (Date.now() >= deadline) throw new Error(this.outageText());
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** Take what a hello said, and tell the adapter when the tools it offers changed. */
  private adopt(hello: Hello): void {
    this.connectedHome ??= directoryIdentity(this.home);
    const before = this.offer ? this.tools() : undefined;
    Object.assign(this, { parentId: hello.parentId, pid: hello.pid, daemon: hello.daemon, offer: hello.offer, spoken: hello.spoken, served: hello.served });
    if (!before) return;
    const after = this.tools();
    if (JSON.stringify(after) === JSON.stringify(before)) return;
    for (const handler of this.toolHandlers) handler(after);
  }

  /**
   * The tools this session offers its model. The daemon's list decides, from
   * its feature table. A daemon from before the list leaves it to this
   * client's own list, less each tool the daemon does not serve.
   */
  tools(): ServedTool[] {
    if (this.served) return this.served.map((tool) => ({ ...tool }));
    return fallbackTools({ reportsTo: this.parent.reportsTo, childId: this.parent.childId }, this.offer);
  }

  /** Hear when a reconnect, such as a hand-over to a newer daemon, changes the tools this session offers. */
  onTools(handler: (tools: ServedTool[]) => void): () => void {
    this.toolHandlers.add(handler);
    return () => this.toolHandlers.delete(handler);
  }

  /** Unread entries the daemon sent with the last hello. */
  pending(): Promise<OutboxEntry[]> {
    return Promise.resolve([...this.lastEvents]);
  }

  /**
   * The roster the daemon sent with its newest alert, once: the daemon sends
   * one only when a line is due, so a message composed later never repeats it.
   * A daemon from before issue #146 sends none, and the adapter adds no line.
   */
  takeRoster(): RosterChild[] | undefined {
    const roster = this.lastRoster;
    this.lastRoster = undefined;
    return roster;
  }

  /** Unread entries this client has seen, newest state per child. */
  unread(): OutboxEntry[] {
    return [...this.received.values()];
  }

  /** Ask the daemon to report one pane's status, until the returned function runs. */
  watchPane(paneId: string, handler: (status: string) => void): () => void {
    const set = this.paneHandlers.get(paneId) ?? new Set<(status: string) => void>();
    set.add(handler);
    this.paneHandlers.set(paneId, set);
    void this.ensure()
      .then(() => this.sendWatch(paneId))
      .catch((error: Error) => this.log(`watch failed: ${error.message}`));
    return () => {
      const current = this.paneHandlers.get(paneId);
      current?.delete(handler);
      if (current && current.size === 0) this.paneHandlers.delete(paneId);
    };
  }

  onEvents(handler: (entries: OutboxEntry[]) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** Run a tool. `model` is the provider and model the session runs on now, when its harness says. */
  async tool(name: string, args: Record<string, unknown>, model?: ModelPair): Promise<string> {
    if (this.stopped) throw new Error('the daemon client is closed');
    // A client an adapter started waits for its daemon, and one a caller
    // connected with says at once why it cannot answer.
    if (this.reaching) await this.reach(this.callWaitMs);
    else await this.ensure();
    // An older daemon ignores an argument it does not know, so the call would
    // run without it. Refuse it here, by name, instead.
    const offer = this.offer ?? (this.daemon ? { ...this.daemon } : undefined);
    const unserved = offer ? (unservedArgument(offer, name, args) ?? unservedSessionRestart(offer, name, args, this.parent.childId)) : undefined;
    if (unserved && offer) throw new Error(missingFeatureMessage(unserved, offer));
    const id = `c${++this.sequence}`;
    // The caller identity travels with every call, so the daemon routes by its
    // own records whichever client process asked.
    // A session reports the route its own tab was opened with. The daemon that
    // holds its child record reads the route there; this fills the gap for a
    // session whose record lives on another machine (#401).
    const route = reportedRoute(process.env);
    const caller = { ...(this.parent.paneId ? { paneId: this.parent.paneId } : {}), ...(this.parent.childId ? { childId: this.parent.childId } : {}), ...(model ? { model } : {}), ...(route ? { route } : {}) };
    const line = formatRequest({ type: 'call', id, tool: name, args, caller });
    return new Promise<string>((resolve, reject) => {
      // A hand-over can outlast the usual timeout, because the old daemon finishes its calls first.
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`the daemon did not answer ${name} within ${this.timeoutMs} ms`));
      }, this.timeoutMs + HANDOVER_TIMEOUT_MS);
      timer.unref?.();
      let retried = false;
      this.waiting.set(id, {
        tool: name,
        resolve: (text) => {
          clearTimeout(timer);
          resolve(text);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        // The daemon refused the call unrun because it is handing over: send it once more on the next connection.
        retry: () => {
          if (retried) return;
          retried = true;
          void this.reconnected()
            .then(() => this.write(line))
            .catch((error: Error) => {
              this.waiting.delete(id);
              clearTimeout(timer);
              reject(error);
            });
        },
      });
      this.write(line);
    });
  }

  /**
   * Hear a parent's message for this session. The daemon pushes one only to
   * a session whose hello accepts `message`, so the adapter names it there.
   */
  onMessage(handler: (message: InboxMessage, replay: boolean) => void): () => void {
    this.messageHandlers.add(handler);
    for (const held of this.heldMessages.splice(0)) handler(held.message, held.replay);
    return () => this.messageHandlers.delete(handler);
  }

  /**
   * Hear a daemon's request for a recipient key: a parent wants to seal a
   * value to this session. The adapter makes a pair, keeps the private half,
   * and answers with `secret_key`. A session that is no child never gets one.
   */
  onSecretKey(handler: (ask: SecretKeyAsk) => void): () => void {
    this.secretKeyHandlers.add(handler);
    for (const held of this.heldSecretKeys.splice(0)) handler(held);
    return () => this.secretKeyHandlers.delete(handler);
  }

  /** Hear a sealed grant, or a refusal, for a request this session made. */
  onSecretGrant(handler: (delivery: SecretDelivery) => void): () => void {
    this.secretGrantHandlers.add(handler);
    for (const held of this.heldSecretGrants.splice(0)) handler(held.delivery);
    return () => this.secretGrantHandlers.delete(handler);
  }

  /** Hear that a grant this session holds was revoked. */
  onSecretRevoke(handler: (revoke: SecretRevoke) => void): () => void {
    this.secretRevokeHandlers.add(handler);
    for (const held of this.heldSecretRevokes.splice(0)) handler(held);
    return () => this.secretRevokeHandlers.delete(handler);
  }

  /**
   * Hear watch events for this session (docs/design/watch-plugins.md). The
   * daemon pushes them only to a session whose hello accepts `watch`.
   */
  onWatchEvents(handler: (push: WatchEventPush) => void): () => void {
    this.watchHandlers.add(handler);
    for (const held of this.heldWatchEvents.splice(0)) handler(held);
    return () => this.watchHandlers.delete(handler);
  }

  /** Tell the daemon the harness holds a watch event, or the model has it. */
  watchAck(watchId: string, eventId: string, outcome: 'queued' | 'read'): void {
    const line = formatRequest({ type: 'watch-ack', watchId, eventId, outcome });
    if (!this.connection) {
      this.unsentAcks.push(line);
      return;
    }
    this.write(line);
  }

  /**
   * Hear the daemon ask this session to compact itself (agent_compact). The
   * daemon pushes one only to a session whose hello accepts `compact`.
   */
  onCompact(handler: (push: CompactPush) => void): () => void {
    this.compactHandlers.add(handler);
    for (const held of this.heldCompact.splice(0)) handler(held);
    return () => this.compactHandlers.delete(handler);
  }

  /** Tell the daemon what became of a compact push: pi finished the compaction, or could not run one. */
  compactAck(id: string, outcome: CompactAckRequest['outcome'], detail: { reason?: string; tokensBefore?: number; tokensAfter?: number } = {}): void {
    const line = formatRequest({ type: 'compact-ack', id, outcome, ...detail });
    if (!this.connection) {
      this.unsentAcks.push(line);
      return;
    }
    this.write(line);
  }

  /** Tell the daemon what became of a parent's message: queued in the harness, read by the model, or refused. */
  messageAck(id: string, outcome: MessageAckRequest['outcome'], detail: { via?: string; reason?: string } = {}): void {
    const line = formatRequest({ type: 'message-ack', id, outcome, ...detail });
    if (!this.connection) {
      this.unsentAcks.push(line);
      return;
    }
    this.write(line);
  }

  /** Tell the daemon where this session's model requests go now (issue #813). A later hello says the same. */
  setGateway(gateway: GatewayReport | undefined): void {
    if (JSON.stringify(gateway) === JSON.stringify(this.parent.gateway)) return;
    (this.parent as { gateway?: GatewayReport }).gateway = gateway;
    const feature = featureNamed('gateway');
    if (this.connection && this.offer && feature && serves(this.offer, feature)) this.write(formatRequest({ type: 'gateway', ...(gateway ? { gateway } : {}) }));
  }

  receipts(receipts: string[]): void {
    if (!receipts.length) return;
    for (const receipt of receipts) this.settle(receipt);
    if (!this.connection) {
      this.unsentReceipts.push(...receipts);
      return;
    }
    this.write(formatRequest({ type: 'receipt', receipts }));
  }

  /**
   * Drop one entry from the unread view and keep its receipt settled, so no
   * publish or hello that still carries the entry shows it again. Only a
   * crossing as short as one socket write can bring a settled entry back, so
   * the oldest are dropped past SETTLED_KEPT.
   */
  private settle(receipt: string): void {
    this.settled.add(receipt);
    while (this.settled.size > SETTLED_KEPT) {
      const oldest = this.settled.values().next().value as string;
      this.settled.delete(oldest);
    }
    this.received.delete(receipt);
  }

  /** Forget every settled receipt, which the session a resume moves to has none of. */
  private forgetSettled(): void {
    this.settled.clear();
  }

  /** Ask the daemon to close, which it does once the calls in flight finish. */
  drain(): Promise<void> {
    if (!this.connection) return Promise.resolve();
    const socket = this.connection.socket;
    return new Promise<void>((resolve) => {
      this.closedReply = resolve;
      this.write(formatRequest({ type: 'drain' }));
      socket.once('close', () => resolve());
      setTimeout(() => resolve(), 2_000).unref?.();
    });
  }

  async close(): Promise<void> {
    this.stopped = true;
    const connection = this.connection;
    this.connection = undefined;
    if (!connection) return;
    // The daemon may have closed first, after a drain: a bye to a closed socket is not an error.
    connection.socket.on('error', () => {});
    if (connection.socket.writable) connection.socket.write(formatRequest({ type: 'bye' }));
    await new Promise<void>((resolve) => {
      connection.socket.once('close', () => resolve());
      connection.socket.end();
      setTimeout(() => resolve(), 1_000).unref?.();
    });
    connection.socket.destroy();
    for (const waiting of this.waiting.values()) waiting.reject(new Error('the daemon client closed'));
    this.waiting.clear();
  }

  /**
   * Say hello again as another harness session, as a Claude Code server does
   * when a resume moves its process to another session (issue #184). The
   * daemon serves a connection by its hello: the session decides its parent
   * id, its tools, and the adoption it answers to. So the client leaves its
   * connection with a bye, once no call waits on it, and connects again under
   * the new session. The tool handlers hear a changed list as they do after a
   * hand-over, and the daemon replays the unread messages of the child this
   * session now is.
   */
  async reidentify(session: string): Promise<void> {
    if (this.stopped || this.parent.session === session) return;
    (this.parent as { session: string }).session = session;
    // A call in flight answers on the connection that carried it.
    const deadline = Date.now() + this.timeoutMs;
    while (this.waiting.size && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    const connection = this.connection;
    if (connection) {
      this.connection = undefined;
      connection.abandoned = true;
      connection.socket.on('error', () => {});
      if (connection.socket.writable) connection.socket.write(formatRequest({ type: 'bye' }));
      connection.socket.end();
    }
    // Events and receipts belong to the parent id the old session had.
    this.received.clear();
    this.forgetSettled();
    this.lastEvents = [];
    await this.reconnected();
  }

  /**
   * Connect, starting a daemon when nothing answers and spawning is allowed.
   * The client always says hello first and never refuses a daemon on its own:
   * only the daemon's answer decides. A daemon from an older release is handed
   * over: this client drains it and starts its own, and the sessions already
   * connected reconnect to the new one. An older daemon this client does not
   * replace, because it may not start daemons or cannot order the two
   * releases, is spoken to on the daemon's protocol, and the operations it
   * lacks are refused by name when called. A daemon that refuses the session
   * outright gets an error that quotes the range it serves.
   */
  private async establish(): Promise<Hello> {
    let lastError: Error | undefined;
    let offer = this.identity.protocol;
    for (let attempt = 0; attempt < ESTABLISH_ATTEMPTS; attempt += 1) {
      let hello: Hello;
      try {
        hello = await this.handshake(offer);
      } catch (error) {
        lastError = error as Error;
        if (error instanceof ProtocolMismatch) {
          const theirs = error.daemonProtocol;
          const daemon: DaemonIdentity = { protocol: theirs ?? 0, ...(error.version ? { version: error.version } : versionOf(readLock(this.home))) };
          const older = theirs !== undefined && theirs < offer;
          const decision = older ? decideHandOver(daemon, this.identity) : { kind: 'keep' as const };
          if (decision.kind === 'replace' && this.spawnAllowed) {
            this.log(`handing over: ${decision.reason}`);
            await handOverDaemon(this.home, this.socketPath, { entry: this.entry, log: this.log, starter: describeSelf(this.selfDescription()), reason: decision.reason, ...this.handoverWait });
            offer = this.identity.protocol;
            continue;
          }
          if (older && theirs >= MIN_DAEMON_PROTOCOL) {
            this.warnOnce(`speak-${theirs}`, `the daemon on ${this.socketPath} serves protocol ${theirs}${daemon.version ? ` (Bellwether ${daemon.version})` : ''}, older than this session's ${this.identity.protocol}; speaking ${theirs}, and naming any operation it lacks when it is called`);
            offer = theirs;
            continue;
          }
          throw new Error(refusalMessage(this.socketPath, error, this.identity));
        }
        if (!this.spawnAllowed) throw error;
        await this.startDaemon();
        continue;
      }
      const decision = decideHandOver(hello.daemon, this.identity);
      if (decision.kind === 'keep' || !this.spawnAllowed) return hello;
      this.log(`handing over: ${decision.reason}`);
      this.abandon();
      await handOverDaemon(this.home, this.socketPath, { entry: this.entry, log: this.log, starter: describeSelf(this.selfDescription()), reason: decision.reason, ...this.handoverWait });
      offer = this.identity.protocol;
    }
    throw lastError ?? new Error(`the daemon on ${this.socketPath} was replaced ${ESTABLISH_ATTEMPTS} times while this client connected; another install keeps starting an older daemon`);
  }

  /** The hand-over timeout to pass on, or nothing for the product's own 90 s. */
  private get handoverWait(): { timeoutMs?: number } {
    return this.handoverTimeoutMs === undefined ? {} : { timeoutMs: this.handoverTimeoutMs };
  }

  /** Log a message the first time its key comes up on this client, and never again. */
  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.log(message);
  }

  /**
   * The error for a call the daemon refused. A tool the daemon does not serve
   * is named with the release that brought it. The daemon says so with
   * unknown_tool from 0.1.5 on, and with a fixed text before. For a daemon
   * whose protocol predates the tool, the feature table judges, but only
   * after the daemon has refused the call.
   */
  private callError(tool: string, message: string, code?: string): Error {
    const feature = featureNamed(tool);
    const offer = this.offer ?? (this.daemon ? { ...this.daemon } : undefined);
    // A daemon before 0.1.5 sends no code, only this fixed text, for a tool it does not have.
    const unknown = code === 'unknown_tool' || code === 'unknown_type' || message === `Bellwether has no tool named ${tool}`;
    if (offer && (unknown || (feature && !serves(offer, feature)))) return new Error(missingFeatureMessage(tool, offer));
    return new Error(message);
  }

  /** Leave the current connection for a hand-over, without the reconnect a dropped connection starts. */
  private abandon(): void {
    const connection = this.connection;
    this.connection = undefined;
    if (!connection) return;
    connection.abandoned = true;
    connection.socket.destroy();
  }

  /** Wait until the client holds a connection again, for a call the daemon asked to send again. */
  private async reconnected(): Promise<void> {
    const deadline = Date.now() + HANDOVER_TIMEOUT_MS;
    while (!this.connection) {
      if (this.stopped) throw new Error('the daemon client is closed');
      if (Date.now() > deadline) throw new Error(`the daemon did not come back within ${HANDOVER_TIMEOUT_MS} ms`);
      if (!this.reconnecting) await this.ensure().catch(() => undefined);
      if (!this.connection) await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  private sendWatch(paneId: string): void {
    if (!this.connection || this.sentWatches.has(paneId)) return;
    this.sentWatches.add(paneId);
    this.write(formatRequest({ type: 'watch', paneId }));
  }

  private async ensure(): Promise<void> {
    if (this.connection) return;
    if (this.stopped) throw new Error('the daemon client is closed');
    if (this.reconnecting) return;
    this.reconnecting = true;
    try {
      this.adopt(await this.establish());
      if (this.unsentReceipts.length) this.write(formatRequest({ type: 'receipt', receipts: this.unsentReceipts.splice(0) }));
      for (const line of this.unsentAcks.splice(0)) this.write(line);
    } finally {
      this.reconnecting = false;
    }
  }

  private async handshake(offer: number): Promise<Hello> {
    const connection = await this.open();
    const hello = { type: 'hello', protocol: offer, client: this.identity.version ?? 'unknown', ...(this.build ? { build: this.build } : {}), parent: this.parent } as const;
    const reply = await this.ask(connection, formatRequest(hello));
    if (reply.type === 'error') {
      connection.socket.destroy();
      if (reply.code === 'protocol_mismatch') throw new ProtocolMismatch(reply);
      throw new Error(`${reply.code}: ${reply.message}`);
    }
    // Strict: without a parent id the session has no outbox to read, so nothing else could work.
    if (reply.type !== 'hello' || typeof reply.parentId !== 'string') {
      connection.socket.destroy();
      throw new Error(`the daemon answered ${reply.type} to a hello`);
    }
    this.attach(connection);
    // A settled receipt stays out of the hello's replay, which can still carry its entry.
    const pending = (Array.isArray(reply.pending) ? reply.pending : []).filter((entry) => entry && typeof entry.receipt === 'string' && !this.settled.has(entry.receipt));
    this.lastEvents = pending;
    this.lastRoster = rosterFrom(reply.roster);
    for (const entry of pending) this.received.set(entry.receipt, entry);
    if (pending.length) for (const handler of this.handlers) handler(pending);
    // A daemon before 0.1.5 sends no version in its hello, and its lock is the only record of it.
    const daemon: DaemonIdentity = { protocol: reply.protocol, ...(reply.version ? { version: reply.version } : versionOf(readLock(this.home))) };
    this.daemonBuild = reply.build;
    const features = Array.isArray(reply.features) ? reply.features.filter((name): name is string => typeof name === 'string') : undefined;
    // Lines that arrived with the hello's answer, after the pending entries it carried.
    if (connection.buffer) this.read(connection, '');
    const served = Array.isArray(reply.tools) ? reply.tools.filter(isServedTool) : undefined;
    return { parentId: reply.parentId, pid: reply.pid, daemon, offer: { ...daemon, ...(features ? { features } : {}) }, spoken: offer, ...(served ? { served } : {}) };
  }

  private open(): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.socketPath);
      const fail = (error: Error): void => {
        socket.destroy();
        reject(error);
      };
      socket.once('error', fail);
      socket.once('connect', () => {
        socket.off('error', fail);
        // A daemon that exits or drains resets the socket. This listener stays for the
        // connection's whole life, so a reset that lands while the hello waits for its
        // answer is a logged failure to connect, not an uncaught event in the session's
        // process (issue #283).
        socket.on('error', (error: Error) => this.log(`daemon connection: ${error.message}`));
        socket.setEncoding('utf8');
        resolve({ socket, buffer: '' });
      });
    });
  }

  /**
   * Send a hello and wait for its answer: the first hello or error line. A
   * line of another type, which a newer daemon may send first, is logged once
   * and skipped, and what follows the answer stays in the buffer for attach.
   */
  private ask(connection: Connection, line: string): Promise<DaemonReply> {
    const socket = connection.socket;
    return new Promise((resolve, reject) => {
      // Every way the answer fails takes this connection's handshake listeners with it:
      // a reset or a close while the hello waits rejects now, rather than reaching no
      // listener (issue #283).
      const settle = (finish: () => void): void => {
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
        clearTimeout(timer);
        finish();
      };
      const timer = setTimeout(() => settle(() => {
        socket.destroy();
        reject(new Error('the daemon did not answer in time'));
      }), START_TIMEOUT_MS);
      timer.unref?.();
      const onError = (error: Error): void => settle(() => reject(error));
      const onClose = (): void => settle(() => reject(new Error('the daemon closed the connection before answering the hello')));
      const onData = (chunk: string): void => {
        connection.buffer += chunk;
        for (let index = connection.buffer.indexOf('\n'); index >= 0; index = connection.buffer.indexOf('\n')) {
          const first = connection.buffer.slice(0, index);
          connection.buffer = connection.buffer.slice(index + 1);
          if (!first.trim()) continue;
          let reply: DaemonReply;
          try {
            reply = JSON.parse(first) as DaemonReply;
          } catch {
            this.warnOnce('unparsed', 'the daemon sent a line that is not JSON; it was ignored');
            continue;
          }
          if (reply.type !== 'hello' && reply.type !== 'error') {
            this.warnOnce(`type-${String(reply.type)}`, `the daemon sent ${JSON.stringify(reply.type)} before answering the hello; this client does not know it and ignored it`);
            continue;
          }
          settle(() => resolve(reply));
          return;
        }
      };
      socket.on('data', onData);
      socket.on('error', onError);
      socket.on('close', onClose);
      socket.write(line);
    });
  }

  private attach(connection: Connection): void {
    this.connection = connection;
    this.sentWatches = new Set();
    connection.socket.on('data', (chunk: string) => this.read(connection, chunk));
    // open() keeps the error listener that logs a reset, and the close below reconnects.
    connection.socket.on('close', () => {
      if (this.connection === connection) this.connection = undefined;
      if (connection.abandoned) return;
      for (const waiting of this.waiting.values()) waiting.reject(new Error('the daemon connection closed'));
      this.waiting.clear();
      // An adapter's client keeps reaching its daemon through a restart of the
      // daemon or of the machine, rather than giving up after one attempt. A
      // caller that connected with `connect` keeps its single attempt.
      if (!this.stopped && this.reaching) void this.beginReaching();
      else if (!this.stopped) setTimeout(() => void this.ensure().catch((error: Error) => this.log(`reconnect failed: ${error.message}`)), RECONNECT_DELAY_MS).unref?.();
    });
    // The daemon that answers now may be a new one, which knows nothing of the panes this session watched.
    for (const paneId of this.paneHandlers.keys()) this.sendWatch(paneId);
  }

  private read(connection: Connection, chunk: string): void {
    connection.buffer += chunk;
    if (connection.buffer.length > MAX_DAEMON_FRAME_BYTES) {
      connection.socket.destroy();
      return;
    }
    let index = connection.buffer.indexOf('\n');
    while (index >= 0) {
      const line = connection.buffer.slice(0, index);
      connection.buffer = connection.buffer.slice(index + 1);
      index = connection.buffer.indexOf('\n');
      if (!line.trim()) continue;
      let reply: DaemonReply;
      try {
        reply = JSON.parse(line) as DaemonReply;
      } catch {
        this.warnOnce('unparsed', 'the daemon sent a line that is not JSON; it was ignored');
        continue;
      }
      if (!reply || typeof reply !== 'object') continue;
      this.dispatch(reply);
    }
  }

  /**
   * Act on one line from the daemon. Each reply is read for the fields this
   * client knows, and any other field is ignored. A reply type this client
   * does not know is logged once and ignored, never fatal: a newer daemon may
   * push things an older session has no use for.
   */
  private dispatch(reply: DaemonReply): void {
    if (reply.type === 'events') {
      if (!Array.isArray(reply.entries)) {
        this.warnOnce('events-shape', 'the daemon sent events without a list of entries; they were ignored');
        return;
      }
      // The roster comes before the handlers run, so the message they compose carries it. A push without one leaves a roster not yet taken.
      if (reply.roster !== undefined) this.lastRoster = rosterFrom(reply.roster);
      // An entry that arrives read was settled in the daemon, by a newer state
      // or a newer event for the same child. Drop it, so no resend repeats it.
      const unread: OutboxEntry[] = [];
      for (const entry of reply.entries) {
        if (!entry || typeof entry.receipt !== 'string') continue;
        // A publish written before the daemon read this receipt still carries the entry, and it changes nothing.
        if (entry.read || this.settled.has(entry.receipt)) {
          this.received.delete(entry.receipt);
          continue;
        }
        this.received.set(entry.receipt, entry);
        unread.push(entry);
      }
      if (unread.length) for (const handler of this.handlers) handler(unread);
      return;
    }
    if (reply.type === 'message') {
      const message = reply.message;
      if (!message || typeof message.id !== 'string' || typeof message.text !== 'string') {
        this.warnOnce('message-shape', 'the daemon sent a message without an id and text; it was ignored');
        return;
      }
      const replay = reply.replay === true;
      if (!this.messageHandlers.size) {
        // A replay arrives with the hello, before the adapter has set its handler.
        if (this.parent.accepts?.includes('message')) this.heldMessages.push({ message, replay });
        else this.messageAck(message.id, 'refused', { reason: 'this session has no handler for messages' });
        return;
      }
      for (const handler of this.messageHandlers) handler(message, replay);
      return;
    }
    if (reply.type === 'compact') {
      const push = reply as unknown as CompactPush;
      if (typeof push.id !== 'string' || !push.id) {
        this.warnOnce('compact-shape', 'the daemon sent a compact push without an id; it was ignored');
        return;
      }
      const normalized: CompactPush = { type: 'compact', id: push.id, ...(typeof push.instructions === 'string' && push.instructions ? { instructions: push.instructions } : {}) };
      if (!this.compactHandlers.size) {
        if (this.parent.accepts?.includes('compact')) this.heldCompact.push(normalized);
        else this.compactAck(normalized.id, 'failed', { reason: 'this session has no handler for compaction' });
        return;
      }
      for (const handler of this.compactHandlers) handler(normalized);
      return;
    }
    if (reply.type === 'watch-event') {
      if (!Array.isArray(reply.events) || !reply.events.every((event) => event && typeof event.id === 'string' && typeof event.watchId === 'string' && typeof event.text === 'string' && typeof event.marker === 'string')) {
        this.warnOnce('watch-shape', 'the daemon sent watch events without ids, text and markers; they were ignored');
        return;
      }
      const push: WatchEventPush = { type: 'watch-event', events: reply.events, unread: reply.unread && typeof reply.unread === 'object' ? reply.unread : {}, ...(reply.replay ? { replay: true } : {}) };
      if (!this.watchHandlers.size) {
        if (this.parent.accepts?.includes('watch')) this.heldWatchEvents.push(push);
        return;
      }
      for (const handler of this.watchHandlers) handler(push);
      return;
    }
    if (reply.type === 'secret-key') {
      const ask = reply as { nonce?: unknown; request?: unknown; name?: unknown };
      if (typeof ask.nonce !== 'string' || typeof ask.request !== 'string' || typeof ask.name !== 'string') {
        this.warnOnce('secret-key-shape', 'the daemon asked for a key without a nonce, a request and a name; it was ignored');
        return;
      }
      const wanted: SecretKeyAsk = { nonce: ask.nonce, request: ask.request, name: ask.name };
      if (!this.secretKeyHandlers.size) {
        this.heldSecretKeys.push(wanted);
        return;
      }
      for (const handler of this.secretKeyHandlers) handler(wanted);
      return;
    }
    if (reply.type === 'secret-grant') {
      const delivery = reply.delivery;
      if (!delivery || typeof delivery.request !== 'string' || typeof delivery.name !== 'string') {
        this.warnOnce('secret-grant-shape', 'the daemon sent a grant without a request and a name; it was ignored');
        return;
      }
      // A replay arrives with the hello, before the adapter has set its
      // handler: hold it rather than drop it, or the refusal never arrives (#319).
      if (!this.secretGrantHandlers.size) {
        this.heldSecretGrants.push({ delivery });
        return;
      }
      for (const handler of this.secretGrantHandlers) handler(delivery);
      return;
    }
    if (reply.type === 'secret-revoke') {
      if (typeof reply.request !== 'string' || typeof reply.name !== 'string') {
        this.warnOnce('secret-revoke-shape', 'the daemon sent a revocation without a request and a name; it was ignored');
        return;
      }
      const revoke: SecretRevoke = { request: reply.request, name: reply.name, reason: typeof reply.reason === 'string' ? reply.reason : 'revoked by the parent' };
      if (!this.secretRevokeHandlers.size) {
        this.heldSecretRevokes.push(revoke);
        return;
      }
      for (const handler of this.secretRevokeHandlers) handler(revoke);
      return;
    }
    if (reply.type === 'status') {
      for (const handler of this.paneHandlers.get(reply.paneId) ?? []) handler(reply.status);
      return;
    }
    if (reply.type === 'tools') {
      // The session's tools changed while it stayed connected, as when a parent adopts it.
      if (!Array.isArray(reply.tools) || !reply.tools.every((tool) => tool && typeof tool.name === 'string')) {
        this.warnOnce('tools-shape', 'the daemon sent a tool list without names; it was ignored');
        return;
      }
      const before = JSON.stringify(this.tools());
      this.served = reply.tools.map((tool) => ({ ...tool }));
      const after = this.tools();
      if (JSON.stringify(after) === before) return;
      for (const handler of this.toolHandlers) handler(after);
      return;
    }
    if (reply.type === 'result') {
      const waiting = this.waiting.get(reply.id);
      if (!waiting) return;
      if (reply.retry) {
        waiting.retry();
        return;
      }
      this.waiting.delete(reply.id);
      if (reply.error !== undefined) waiting.reject(this.callError(waiting.tool, reply.error, reply.code));
      else waiting.resolve(reply.text ?? '');
      return;
    }
    if (reply.type === 'error') {
      // An error that names a call answers it, so the call fails now rather than at its timeout.
      const waiting = reply.id ? this.waiting.get(reply.id) : undefined;
      if (waiting && reply.id) {
        this.waiting.delete(reply.id);
        waiting.reject(this.callError(waiting.tool, `${reply.code}: ${reply.message}`, reply.code));
        return;
      }
      this.warnOnce(`error-${reply.code}`, `the daemon answered ${reply.code}: ${reply.message}`);
      return;
    }
    if (reply.type === 'closed') {
      this.closedReply?.();
      this.closedReply = undefined;
      return;
    }
    this.warnOnce(`type-${String((reply as { type?: unknown }).type)}`, `the daemon sent ${JSON.stringify((reply as { type?: unknown }).type)}, which this client does not know; it was ignored`);
  }

  private write(line: string): void {
    if (!this.connection) throw new Error('the daemon connection is not open');
    this.connection.socket.write(line);
  }

  /** Start a daemon, with a marker so two clients do not start two. */
  private startDaemon(): Promise<void> {
    // A home is state that only its daemon writes. A client that was connected
    // and finds its home gone starts no daemon, which would make the home
    // again: a person or a test removed it on purpose (issue #728). A first
    // start, with no home yet, still makes one.
    if (this.connectedHome !== undefined && directoryIdentity(this.home) !== this.connectedHome) return Promise.reject(new HomeRemoved(this.home));
    // A record a drain left decides which entry starts, so a session that reconnects first cannot bring an older install back.
    return startDaemonProcess(this.home, this.socketPath, this.entry, describeSelf(this.selfDescription()), { identity: this.identity, log: this.log });
  }

  /** This session's own description, for the lock the daemon it starts writes (issue #131). */
  private selfDescription(): StarterDescription {
    return { command: this.parent.harness, harness: this.parent.harness, session: this.parent.session };
  }
}

/** The marker a client holds while it starts or hands over the daemon, so other clients wait for it. */
export function startingMarker(home: string): string {
  return path.join(home, 'daemon.starting');
}

/** How a start names itself, and hears what it decided. */
export interface StartOptions {
  /** The version and protocol the caller presents, which a test lowers to play an older release. Defaults to this install. */
  identity?: DaemonIdentity;
  /** Where the start's own sentences go, such as why no daemon started. */
  log?: (message: string) => void;
}

/**
 * Start a detached daemon on a socket, with a marker so two clients do not
 * start two. A record a drain left decides which entry starts (issue #427).
 */
export async function startDaemonProcess(home: string, socketPath: string, entry?: string, starter?: DaemonStarter, options: StartOptions = {}): Promise<void> {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const marker = startingMarker(home);
  const token = takeStartingMarker(marker);
  if (token !== undefined) {
    try {
      // Another client may have finished starting one between this client's failed connect and its marker.
      if (await canConnect(socketPath)) return;
      spawnDaemon(home, socketPath, entryForStart(home, socketPath, entry, options), starter);
      await waitForSocket(socketPath);
      // A daemon answered, so the record that named its entry has been honoured.
      clearDrain(home, socketPath);
    } finally {
      removeOwnMarker(marker, token);
    }
    return;
  }
  await waitForSocket(socketPath, marker);
}

/**
 * The entry a start runs: the one a drain recorded for this socket, unless
 * this install is newer or no record names this socket. A record whose entry
 * is gone starts nothing, and its refusal names the path and the command that
 * starts the install that should run.
 */
function entryForStart(home: string, socketPath: string, entry: string | undefined, options: StartOptions): string {
  const own = { ...(options.identity?.version ? { version: options.identity.version } : { version: BELLWETHER_VERSION }), entry: entry ?? daemonEntry() };
  const choice = startEntry(home, socketPath, own);
  if (choice.kind === 'missing') {
    const refusal = missingDrainEntry(choice.entry);
    options.log?.(refusal);
    throw new Error(refusal);
  }
  return choice.kind === 'recorded' ? choice.entry : own.entry;
}

/** Launch the daemon process from this install, detached. The caller holds the marker. */
function spawnDaemon(home: string, socketPath: string, entry?: string, starter?: DaemonStarter): void {
  // The entry is the path the lock records, which survives an upgrade (issue #427).
  const main = entry ?? daemonEntry();
  // A person reads what the daemon said about itself, so its stderr goes to the log beside the home.
  const log = openDaemonLog(home);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', main, '--socket', socketPath], {
      detached: true,
      stdio: ['ignore', log, log],
      // Never the caller's directory, which for a child is its worktree.
      cwd: home,
      env: { ...daemonEnv(process.env, home, socketPath), ...(starter ? { [STARTER_VARIABLE]: JSON.stringify(starter) } : {}) },
    });
  } finally {
    // The child holds its own copy of the handle.
    fs.closeSync(log);
  }
  child.unref();
}

export interface HandOverOptions {
  entry?: string;
  log?: (message: string) => void;
  timeoutMs?: number;
  /** The process handing the daemon over, which the new daemon's lock records (issue #131). Defaults to this process. */
  starter?: DaemonStarter;
  /** Why this client replaced the daemon, which its log records beside the lines the new one writes (issue #427). */
  reason?: string;
  /**
   * Take the marker even when another client holds it, by waiting for that
   * client to let go, rather than leaving that client's decision to the
   * caller's next handshake. A drain takes it, so the daemon it starts is the
   * one every client meets afterwards (issue #555).
   */
  insist?: boolean;
  /**
   * Record what this drain leaves, once the marker is this client's and before
   * the daemon stops, so a client that reads the record after this process dies
   * still starts the recorded entry (issue #427).
   */
  record?: () => void;
}

/** What a hand-over that started a daemon has to tell its caller. */
export interface HandOverResult {
  /**
   * One sentence when the new daemon starts without an SSH agent and a relay
   * depends on one, so the operator hears it before the relays fail (issue #245).
   */
  notice?: string;
}

/**
 * Replace the daemon on a socket with one from this install. The client takes
 * the starting marker first, which a client of 0.1.4 or later respects: the
 * sessions the old daemon served wait for the new one instead of starting
 * another old one. It keeps the marker fresh while the old daemon finishes
 * its calls, waits until that daemon has let go of its socket and its lock,
 * which is what keeps two daemons from ever owning the same children, then
 * starts its own. When another client already holds the marker, this one
 * waits for that hand-over to finish and leaves the decision to its caller's
 * next handshake, unless its caller insists, as a drain does (issue #555).
 *
 * A crash on either side leaves nothing that blocks the next attempt: an old
 * daemon that dies drops its lock with its pid, and a marker whose writer
 * died, or that has not been refreshed for 30 s, is taken over.
 */
export async function handOverDaemon(home: string, socketPath: string, options: HandOverOptions = {}): Promise<HandOverResult> {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const marker = startingMarker(home);
  const timeoutMs = options.timeoutMs ?? HANDOVER_TIMEOUT_MS;
  let token = takeStartingMarker(marker);
  if (token === undefined) {
    if (!options.insist) {
      await waitWhileMarkerHeld(marker, Date.now() + timeoutMs);
      return {};
    }
    // Another client is starting or handing over a daemon. Wait for it, then take the marker and replace what it started.
    await waitWhileMarkerHeld(marker, Date.now() + timeoutMs);
    token = takeStartingMarker(marker);
    if (token === undefined) throw new Error(`${marker} is held after ${Math.round(timeoutMs / 1000)} s, and another client is still starting a daemon on ${socketPath}`);
  }
  const refresh = setInterval(() => refreshMarker(marker, token), 5_000);
  refresh.unref?.();
  try {
    // A drain records the entry it starts before the daemon stops, so a record a reader finds names it even if this process ends now.
    options.record?.();
    const old = readLock(home);
    // What this client says about itself, and what the new daemon says, are the lines a reader follows the hand-over by.
    if (options.reason) writeDaemonLog(`handing over: ${options.reason}`, home);
    // The next daemon watches the herdr session this one watched, when no machine file names one yet (issue #504).
    // Loaded on demand, so an adapter that never hands a daemon over never pays for the machine file's writer.
    (await import('../core/machine-seed.ts')).seedFromRunningDaemon(old, { home, log: (message) => writeDaemonLog(message, home) });
    await askOnce(socketPath, formatRequest({ type: 'drain' }), START_TIMEOUT_MS).catch(() => undefined);
    await waitForRelease(home, socketPath, timeoutMs);
    const note = (message: string): void => {
      options.log?.(message);
      writeDaemonLog(message, home);
    };
    note(`the old daemon${old ? ` (pid ${old.pid})` : ''} has let go of ${socketPath}; starting this install's daemon`);
    // The new daemon inherits this process's environment: say now what that costs the relays, not a retry later.
    // The notice reads the registry for the machines a relay reaches. Only a hand-over needs it, so an adapter loads it then (issue #712).
    const { handOverAgentNotice } = await import('../core/ssh-agent.ts');
    const notice = await handOverAgentNotice(old?.sshAgent);
    if (notice) note(notice);
    spawnDaemon(home, socketPath, options.entry, options.starter ?? describeSelf());
    await waitForSocket(socketPath);
    // A hand-over answers every record an earlier drain left.
    clearDrain(home, socketPath);
    return notice ? { notice } : {};
  } finally {
    clearInterval(refresh);
    removeOwnMarker(marker, token);
  }
}

/**
 * Wait until no daemon answers on the socket and none holds the lock for it.
 * A lock that names another socket belongs to another daemon and is ignored.
 */
async function waitForRelease(home: string, socketPath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lock = readLock(home);
    const held = lock !== undefined && (!lock.socket || lock.socket === socketPath) && isAlive(lock.pid);
    if (!held && !(await canConnect(socketPath))) return;
    if (Date.now() > deadline) {
      throw new Error(`the daemon${held ? ` with pid ${lock.pid}` : ''} on ${socketPath} did not let go within ${Math.round(timeoutMs / 1000)} s. Run bellwether doctor to see what holds it, then bellwether drain.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitWhileMarkerHeld(marker: string, deadline: number): Promise<void> {
  while (markerHeldByOther(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
}

/**
 * Whether the marker names a start or hand-over that this client must wait
 * for. A token names the one client that took the marker, so two clients in
 * one process still wait for each other: a pid alone cannot tell them apart,
 * and a client that mistook another hand-over for its own started an older
 * daemon while the newer one was on its way (issue #283). A marker from a
 * release before the token falls back to the pid rule.
 */
function markerHeldByOther(marker: string): boolean {
  const holder = readMarker(marker);
  if (!holder || !alive(holder.pid) || Date.now() - holder.at >= 30_000) return false;
  return holder.token !== undefined || holder.pid !== process.pid;
}

function refreshMarker(marker: string, token: string): void {
  const holder = readMarker(marker);
  if (holder?.token !== token) return;
  try {
    fs.writeFileSync(marker, `${JSON.stringify({ pid: process.pid, at: Date.now(), token })}\n`, { mode: 0o600 });
  } catch {
    // A marker that cannot be refreshed goes stale, and another client takes it over.
  }
}

function removeOwnMarker(marker: string, token: string): void {
  const holder = readMarker(marker);
  if (!holder || holder.token === token) fs.rmSync(marker, { force: true });
}

/**
 * Take the marker, and return the token that names this client's hold on it,
 * or undefined when another start or hand-over holds it. The token, not the
 * pid, decides whose marker it is.
 */
function takeStartingMarker(marker: string): string | undefined {
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(marker, 'wx', 0o600);
      fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, at: Date.now(), token })}\n`);
      fs.closeSync(fd);
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (markerHeldByOther(marker)) return undefined;
      fs.rmSync(marker, { force: true });
    }
  }
  return undefined;
}

function readMarker(marker: string): { pid: number; at: number; token?: string } | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, 'utf8')) as { pid?: number; at?: number; token?: string };
    return typeof parsed.pid === 'number' ? { pid: parsed.pid, at: parsed.at ?? 0, ...(typeof parsed.token === 'string' ? { token: parsed.token } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Wait until a daemon answers on the socket. While another client holds the
 * marker, which it refreshes through a hand-over, the wait lasts as long as
 * that hand-over may.
 */
async function waitForSocket(socketPath: string, marker?: string): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (await canConnect(socketPath)) return;
    const elapsed = Date.now() - started;
    const handingOver = marker !== undefined && markerHeldByOther(marker) && elapsed < HANDOVER_TIMEOUT_MS;
    if (elapsed >= START_TIMEOUT_MS && !handingOver) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the daemon did not answer on ${socketPath}`);
}

function versionOf(lock: { version?: string } | undefined): { version?: string } {
  return lock?.version ? { version: lock.version } : {};
}

/** The exit code `bellwether report` uses for a report its daemon refused, which a retry cannot fix. */
export const REFUSED_EXIT = 65;

/** The daemon took the report and refused it, which no retry changes. */
export class ReportRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportRefused';
  }
}

export interface PostedReport {
  text: string;
  duplicate: boolean;
}

/**
 * Post one report to this machine's daemon, starting it when nothing answers.
 * It needs no session, which is what lets `bellwether report` run as the far
 * end of an SSH hop. A daemon from an older release is drained first, as a
 * session's client does.
 */
export async function postReport(report: ReportRequest['report'], options: ConnectOptions = {}): Promise<PostedReport> {
  const home = options.home ?? bellwetherHome();
  const socketPath = options.socketPath ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? defaultDaemonSocket(home);
  let offer = DAEMON_PROTOCOL;
  if (options.spawn !== false) await ensureDaemon(home, socketPath, options.entry, options.log);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const line = formatRequest({ type: 'report', id: 'r1', protocol: offer, report });
    if (!(await canConnect(socketPath))) {
      if (options.spawn === false) throw new Error(`no daemon answers on ${socketPath}`);
      await startDaemonProcess(home, socketPath, options.entry, describeSelf());
    }
    const reply = await askOnce(socketPath, line, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (reply.type === 'result' && reply.retry) {
      await waitWhileMarkerHeld(startingMarker(home), Date.now() + HANDOVER_TIMEOUT_MS);
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    if (reply.type === 'result') {
      if (reply.error !== undefined) throw new ReportRefused(reply.error);
      return { text: reply.text ?? '', duplicate: reply.duplicate === true };
    }
    if (reply.type === 'error' && (reply.code === 'unknown_type' || (reply.code === 'protocol_mismatch' && (reply.protocol ?? 0) < DAEMON_PROTOCOL)) && attempt === 0 && options.spawn !== false) {
      options.log?.(`handing over the daemon on ${socketPath}, which predates the report request`);
      await handOverDaemon(home, socketPath, { entry: options.entry, log: options.log, reason: `the daemon on ${socketPath} predates the report request, and this install is ${BELLWETHER_VERSION} on protocol ${DAEMON_PROTOCOL}` });
      continue;
    }
    const reportFeature = featureNamed('report');
    // An older daemon that has the report request but not this protocol: post on its protocol.
    if (reply.type === 'error' && reply.code === 'protocol_mismatch' && typeof reply.protocol === 'number' && reply.protocol < offer && reportFeature && reply.protocol >= reportFeature.protocol) {
      options.log?.(`the daemon on ${socketPath} serves protocol ${reply.protocol}; posting the report on it`);
      offer = reply.protocol;
      continue;
    }
    if (reply.type === 'error' && reply.code === 'unknown_type') {
      const lock = readLock(home);
      throw new Error(missingFeatureMessage('report', { protocol: lock?.protocol ?? 0, ...versionOf(lock) }));
    }
    if (reply.type === 'error') throw new Error(`${reply.code}: ${reply.message}`);
    throw new Error(`the daemon answered ${reply.type} to a report`);
  }
  throw new Error(`the daemon on ${socketPath} did not take the report`);
}

/**
 * One of the crossing's requests, which a parent's daemon on another machine
 * runs here over SSH (issue #383). The answer is the result's text, which the
 * caller reads as the JSON the daemon wrote. Its bound is the crossing's own:
 * a take copies nothing, but it can start a session and tell several machines.
 */
export async function daemonCrossing(request: Record<string, unknown>, options: ConnectOptions = {}): Promise<string> {
  const home = options.home ?? bellwetherHome();
  const socketPath = options.socketPath ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? defaultDaemonSocket(home);
  if (options.spawn !== false) await ensureDaemon(home, socketPath, options.entry, options.log);
  const line = formatRequest({ ...request, id: (request['id'] as string | undefined) ?? 'crossing1' } as never);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const reply = await askOnce(socketPath, line, options.timeoutMs ?? 10 * 60_000);
    if (reply.type === 'result' && reply.retry) {
      await waitWhileMarkerHeld(startingMarker(home), Date.now() + HANDOVER_TIMEOUT_MS);
      continue;
    }
    if (reply.type === 'result') {
      if (reply.error !== undefined) throw new Error(reply.error);
      return reply.text ?? '';
    }
    if (reply.type === 'error' && reply.code === 'unknown_type') {
      const lock = readLock(home);
      throw new Error(missingFeatureMessage('agent_teleport', { protocol: lock?.protocol ?? 0, ...versionOf(lock) }));
    }
    if (reply.type === 'error') throw new Error(`${reply.code}: ${reply.message}`);
    throw new Error(`the daemon answered ${reply.type} to a crossing request`);
  }
  throw new Error(`the daemon on ${socketPath} did not take the crossing request`);
}

/** Send one line on a fresh connection and resolve with the first reply. */
function askOnce(socketPath: string, line: string, timeoutMs: number): Promise<DaemonReply> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`the daemon did not answer within ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();
    socket.setEncoding('utf8');
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const index = buffer.indexOf('\n');
      if (index < 0) return;
      clearTimeout(timer);
      socket.end();
      try {
        resolve(JSON.parse(buffer.slice(0, index)) as DaemonReply);
      } catch (error) {
        reject(error as Error);
      }
    });
    socket.once('connect', () => socket.write(line));
  });
}

/**
 * Make sure a daemon at least as new as this install answers on a socket:
 * hand over one from an older release, and start one when none answers.
 * `bellwether relay-bridge` runs it before it joins a parent's connection to
 * the socket, which is how a parent's newer daemon brings the far machine's
 * daemon up to the far machine's own install.
 */
export async function ensureDaemon(home: string, socketPath: string, entry?: string, log?: (message: string) => void, starter?: DaemonStarter): Promise<HandOverResult> {
  if (await canConnect(socketPath)) {
    const lock = readLock(home);
    if (!lock) return {};
    const decision = decideHandOver({ protocol: lock.protocol, ...versionOf(lock) });
    if (decision.kind === 'keep') return {};
    log?.(`handing over: ${decision.reason}`);
    return handOverDaemon(home, socketPath, { entry, log, reason: decision.reason });
  }
  // The start records the command that ran it, as a hand-over does, so doctor names a process rather than a pid (issue #131).
  await startDaemonProcess(home, socketPath, entry, starter ?? describeSelf(), { log });
  return {};
}

/** Who is connected to the daemon on a socket and on which code. A daemon before 0.1.5 answers unknown_type. */
export async function daemonSessions(socketPath: string, timeoutMs = START_TIMEOUT_MS): Promise<SessionsReply> {
  const reply = await askOnce(socketPath, formatRequest({ type: 'sessions', id: 's1' }), timeoutMs);
  if (reply.type === 'sessions') return reply;
  if (reply.type === 'error') throw new Error(`${reply.code}: ${reply.message}`);
  throw new Error(`the daemon answered ${reply.type} to a sessions request`);
}

/**
 * The agent tree above one agent, as the daemon on a socket answers it. A
 * daemon before 0.1.6 answers unknown_type, which this throws with its code.
 */
export async function daemonAncestry(socketPath: string, agent: string, timeoutMs = START_TIMEOUT_MS): Promise<AncestryAnswer> {
  const reply = await askOnce(socketPath, formatRequest({ type: 'ancestry', id: 'a1', agent }), timeoutMs);
  if (reply.type === 'ancestry') return reply.answer;
  if (reply.type === 'error') throw new Error(`${reply.code}: ${reply.message}`);
  throw new Error(`the daemon answered ${reply.type} to an ancestry request`);
}

/**
 * Remove a watch through this machine's daemon, for `bellwether watch remove`,
 * starting the daemon first as a report does. A daemon that predates the
 * request is refused by name.
 */
export function daemonWatchRemove(watch: string, options: ConnectOptions = {}): Promise<string> {
  return askDaemonOnce({ type: 'watch-remove', id: 'wr1', watch }, 'watch-remove', options);
}

/**
 * List, end or resume the machine's scheduled jobs through this machine's
 * daemon, for `bellwether cron`, starting the daemon first as a report does.
 * A daemon that predates the request is refused by name.
 */
export function daemonCron(ask: { op: 'list' | 'remove' | 'resume'; job?: string; stopAgent?: boolean; by: string }, options: ConnectOptions = {}): Promise<string> {
  return askDaemonOnce({ type: 'cron', id: 'cr1', ...ask }, 'cron', options);
}

/**
 * Record a child of a parent on another machine through this machine's daemon,
 * the relay record's only writer, for `bellwether relay-register` (issue
 * #486). It starts the daemon first, and a daemon that predates the request is
 * refused by name. Answers the record the daemon wrote.
 */
export async function daemonRelayRegister(run: Omit<Extract<DaemonRequest, { type: 'relay-register' }>, 'type' | 'id'>, options: ConnectOptions = {}): Promise<RelayRecord> {
  return JSON.parse(await askDaemonOnce({ type: 'relay-register', id: 'rg1', ...run }, 'relay-register', options)) as RelayRecord;
}

/**
 * Refuse, before a verb writes anything, when this machine's daemon does not
 * serve a request the verb needs. It starts the daemon first, which hands
 * over an older one. A daemon that answers no list of what it serves, or
 * predates the sessions request, counts as not serving it, and the refusal
 * names the release that brings it. `relay-register` asks this before it
 * writes the files a harness opens, so a refusal leaves none behind with no
 * record to remove them by (issue #486).
 */
export async function requireDaemonFeature(feature: string, options: ConnectOptions = {}): Promise<void> {
  const home = options.home ?? bellwetherHome();
  const socketPath = options.socketPath ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? defaultDaemonSocket(home);
  await ensureDaemon(home, socketPath, options.entry, options.log);
  let served: string[] | undefined;
  try {
    served = (await daemonSessions(socketPath, options.timeoutMs ?? START_TIMEOUT_MS * 2)).daemon.features;
  } catch (error) {
    if (!/^unknown_type:/.test((error as Error).message)) throw error;
  }
  if (served?.includes(feature)) return;
  const lock = readLock(home);
  throw new Error(missingFeatureMessage(feature, { protocol: lock?.protocol ?? 0, ...versionOf(lock), ...(served ? { features: served } : {}) }));
}

/** Remove what relay-register wrote for a child that is gone, through this machine's daemon, for `bellwether relay-cleanup` (issue #486). */
export async function daemonRelayCleanup(childId: string, options: ConnectOptions = {}): Promise<RelayCleanupAnswer> {
  return JSON.parse(await askDaemonOnce({ type: 'relay-cleanup', id: 'rc1', childId }, 'relay-cleanup', options)) as RelayCleanupAnswer;
}

/** A request that needs no hello, sent to this machine's daemon, which it starts first. Answers the result text, or throws its error. */
async function askDaemonOnce(request: DaemonRequest, feature: string, options: ConnectOptions): Promise<string> {
  const home = options.home ?? bellwetherHome();
  const socketPath = options.socketPath ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? defaultDaemonSocket(home);
  await ensureDaemon(home, socketPath, options.entry, options.log);
  const reply = await askOnce(socketPath, formatRequest(request), options.timeoutMs ?? START_TIMEOUT_MS * 2);
  if (reply.type === 'result') {
    if (reply.error !== undefined) throw new Error(reply.error);
    return reply.text ?? '';
  }
  if (reply.type === 'error' && reply.code === 'unknown_type') {
    const lock = readLock(home);
    throw new Error(missingFeatureMessage(feature, { protocol: lock?.protocol ?? 0, ...versionOf(lock) }));
  }
  if (reply.type === 'error') throw new Error(`${reply.code}: ${reply.message}`);
  throw new Error(`the daemon answered ${reply.type} to ${feature}`);
}

/** Record a person's grant for an attached plugin, for `bellwether plugin grant`. Only the token's hash crosses. */
export function daemonPluginGrant(grant: Omit<Extract<DaemonRequest, { type: 'plugin-grant' }>, 'type' | 'id'>, options: ConnectOptions = {}): Promise<string> {
  return askDaemonOnce({ type: 'plugin-grant', id: 'pg1', ...grant }, 'plugin-grant', options);
}

/** End an attached plugin's grant and close its connection, for `bellwether plugin revoke` and `remove`. */
export function daemonPluginRevoke(name: string, options: ConnectOptions = {}): Promise<string> {
  return askDaemonOnce({ type: 'plugin-revoke', id: 'pr1', name }, 'plugin-revoke', options);
}

/** How long `bellwether resume` waits: a tab, the harness start and its startup dialog. */
export const RESUME_TIMEOUT_MS = 90_000;

/**
 * Resume a session whose pane is gone, through this machine's daemon, which
 * it starts or hands over first as a report does (issue #187). Resolves with
 * the daemon's answer, and throws its refusal as the error's message.
 */
export async function daemonResume(request: { target: string; herdrSocket?: string; label?: string; cwd?: string }, options: ConnectOptions = {}): Promise<string> {
  const home = options.home ?? bellwetherHome();
  const socketPath = options.socketPath ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? defaultDaemonSocket(home);
  await ensureDaemon(home, socketPath, options.entry, options.log);
  const line = formatRequest({ type: 'resume', id: 'resume1', target: request.target, ...(request.herdrSocket ? { herdrSocket: request.herdrSocket } : {}), ...(request.label ? { label: request.label } : {}), ...(request.cwd ? { cwd: request.cwd } : {}), commandPid: process.pid });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const reply = await askOnce(socketPath, line, options.timeoutMs ?? RESUME_TIMEOUT_MS);
    if (reply.type === 'result' && reply.retry) {
      await waitWhileMarkerHeld(startingMarker(home), Date.now() + HANDOVER_TIMEOUT_MS);
      continue;
    }
    if (reply.type === 'result') {
      if (reply.error !== undefined) throw new Error(reply.error);
      return reply.text ?? '';
    }
    if (reply.type === 'error' && reply.code === 'unknown_type') {
      const lock = readLock(home);
      throw new Error(missingFeatureMessage('resume', { protocol: lock?.protocol ?? 0, ...versionOf(lock) }));
    }
    if (reply.type === 'error') throw new Error(`${reply.code}: ${reply.message}`);
    throw new Error(`the daemon answered ${reply.type} to a resume`);
  }
  throw new Error(`the daemon on ${socketPath} did not take the resume`);
}

/**
 * Resume a retired agent as a consultation, through this machine's daemon
 * (issue #501). The entry outlives every record about the agent, so the card
 * is what a resume reads. Resolves with the daemon's answer, and throws its
 * refusal as the error's message.
 */
export async function daemonConsult(request: { target: string; from?: string; paneId?: string; childId?: string; herdrSocket?: string; label?: string }, options: ConnectOptions = {}): Promise<string> {
  const home = options.home ?? bellwetherHome();
  const socketPath = options.socketPath ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? defaultDaemonSocket(home);
  await ensureDaemon(home, socketPath, options.entry, options.log);
  const line = formatRequest({
    type: 'knowledge-consult',
    id: 'consult1',
    target: request.target,
    ...(request.from ? { from: request.from } : {}),
    ...(request.paneId ? { paneId: request.paneId } : {}),
    ...(request.childId ? { childId: request.childId } : {}),
    ...(request.herdrSocket ? { herdrSocket: request.herdrSocket } : {}),
    ...(request.label ? { label: request.label } : {}),
    commandPid: process.pid,
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const reply = await askOnce(socketPath, line, options.timeoutMs ?? RESUME_TIMEOUT_MS);
    if (reply.type === 'result' && reply.retry) {
      await waitWhileMarkerHeld(startingMarker(home), Date.now() + HANDOVER_TIMEOUT_MS);
      continue;
    }
    if (reply.type === 'result') {
      if (reply.error !== undefined) throw new Error(reply.error);
      return reply.text ?? '';
    }
    if (reply.type === 'error' && reply.code === 'unknown_type') {
      const lock = readLock(home);
      throw new Error(missingFeatureMessage('knowledge-consult', { protocol: lock?.protocol ?? 0, ...versionOf(lock) }));
    }
    if (reply.type === 'error') throw new Error(`${reply.code}: ${reply.message}`);
    throw new Error(`the daemon answered ${reply.type} to a knowledge consultation`);
  }
  throw new Error(`the daemon on ${socketPath} did not take the knowledge consultation`);
}

/**
 * Write a session's knowledge entry from its shell (issue #501). The command
 * names the child id the record goes by, and the daemon on this machine finds
 * the session in its registry or its relay records. Resolves with the daemon's
 * answer, which names the entry and what a reader sees beside it.
 */
/**
 * Push lines to the daemon: `bellwether knowledge put`. Each of at most
 * `KNOWLEDGE_PUT_BATCH_MAX` entries is one JSON line, and the daemon answers
 * one outcome per line, in order, as JSON text.
 */
export async function postKnowledgePuts(entries: Record<string, unknown>[], ifAbsent: boolean, options: ConnectOptions = {}): Promise<string> {
  const home = options.home ?? bellwetherHome();
  const socketPath = options.socketPath ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? defaultDaemonSocket(home);
  await ensureDaemon(home, socketPath, options.entry, options.log);
  const line = formatRequest({ type: 'knowledge-put', id: 'kp1', ifAbsent, entries });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const reply = await askOnce(socketPath, line, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (reply.type === 'result' && reply.retry) {
      await waitWhileMarkerHeld(startingMarker(home), Date.now() + HANDOVER_TIMEOUT_MS);
      continue;
    }
    if (reply.type === 'result') {
      if (reply.error !== undefined) throw new Error(reply.error);
      return reply.text ?? '';
    }
    if (reply.type === 'error' && reply.code === 'unknown_type') {
      const lock = readLock(home);
      throw new Error(missingFeatureMessage('knowledge-put', { protocol: lock?.protocol ?? 0, ...versionOf(lock) }));
    }
    if (reply.type === 'error') throw new Error(`${reply.code}: ${reply.message}`);
    throw new Error(`the daemon answered ${reply.type} to a knowledge push`);
  }
  throw new Error(`the daemon on ${socketPath} did not take the knowledge push`);
}

export async function postKnowledge(knowledge: KnowledgeRequest['knowledge'], options: ConnectOptions = {}): Promise<string> {
  const home = options.home ?? bellwetherHome();
  const socketPath = options.socketPath ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? defaultDaemonSocket(home);
  await ensureDaemon(home, socketPath, options.entry, options.log);
  const line = formatRequest({ type: 'knowledge', id: 'k1', knowledge });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const reply = await askOnce(socketPath, line, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (reply.type === 'result' && reply.retry) {
      await waitWhileMarkerHeld(startingMarker(home), Date.now() + HANDOVER_TIMEOUT_MS);
      continue;
    }
    if (reply.type === 'result') {
      if (reply.error !== undefined) throw new Error(reply.error);
      return reply.text ?? '';
    }
    if (reply.type === 'error' && reply.code === 'unknown_type') {
      const lock = readLock(home);
      throw new Error(missingFeatureMessage('knowledge', { protocol: lock?.protocol ?? 0, ...versionOf(lock) }));
    }
    if (reply.type === 'error') throw new Error(`${reply.code}: ${reply.message}`);
    throw new Error(`the daemon answered ${reply.type} to a knowledge write`);
  }
  throw new Error(`the daemon on ${socketPath} did not take the knowledge write`);
}

/**
 * Adopt a pane for the session a shell stands for (issue #575). The command
 * names the child id the session reports under, and the daemon on this
 * machine finds that session in its registry or its relay records, so the new
 * child lands in the session's own registry. Needs no session of its own, as
 * `bellwether report` does. Resolves with the daemon's answer, which names the
 * child and the registry it went into.
 */
export async function postAdopt(adopt: AdoptRequest['adopt'], options: ConnectOptions = {}): Promise<string> {
  const home = options.home ?? bellwetherHome();
  const socketPath = options.socketPath ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? defaultDaemonSocket(home);
  await ensureDaemon(home, socketPath, options.entry, options.log);
  const line = formatRequest({ type: 'adopt', id: 'a1', adopt });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const reply = await askOnce(socketPath, line, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (reply.type === 'result' && reply.retry) {
      await waitWhileMarkerHeld(startingMarker(home), Date.now() + HANDOVER_TIMEOUT_MS);
      continue;
    }
    if (reply.type === 'result') {
      if (reply.error !== undefined) throw new Error(reply.error);
      return reply.text ?? '';
    }
    if (reply.type === 'error' && reply.code === 'unknown_type') {
      const lock = readLock(home);
      throw new Error(missingFeatureMessage('adopt', { protocol: lock?.protocol ?? 0, ...versionOf(lock) }));
    }
    if (reply.type === 'error') throw new Error(`${reply.code}: ${reply.message}`);
    throw new Error(`the daemon answered ${reply.type} to an adopt`);
  }
  throw new Error(`the daemon on ${socketPath} did not take the adopt`);
}

/**
 * Watch the fleet's topology through the daemon on a socket (issue #332).
 * Resolves with the snapshot the daemon answered and a stream that calls
 * `onEvent` for each change. The connection observes and cannot act; a daemon
 * that predates the observe request names the release that brings it.
 */
export async function observeDaemon(options: ConnectOptions & Omit<ObserveRequest, 'type'> & { onEvent: (events: TopologyEvent[]) => void; onSnapshot?: (snapshot: Topology) => void }): Promise<{ snapshot: Topology; close: () => void; done: Promise<void> }> {
  const home = options.home ?? bellwetherHome();
  const socketPath = options.socketPath ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? defaultDaemonSocket(home);
  // An observer is a view, and starting a daemon is an act, so it connects to
  // the daemon that runs or to none (issue #728).
  const observer: ObserveRequest = { type: 'observe', observer: options.observer, token: options.token, ...(options.machines?.length ? { machines: options.machines } : {}) };
  let settled = false;
  const stream = await new Promise<{ snapshot: Topology; close: () => void; done: Promise<void> }>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = '';
    let snapshot: Topology | undefined;
    let finish: () => void = () => {};
    const done = new Promise<void>((end) => {
      finish = end;
    });
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(error);
      finish();
    };
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(formatRequest(observer)));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (!line.trim()) continue;
        let reply: DaemonReply;
        try {
          reply = JSON.parse(line) as DaemonReply;
        } catch {
          continue;
        }
        if (reply.type === 'observing') {
          const answer = reply as ObservingReply;
          snapshot = answer.snapshot;
          settled = true;
          options.onSnapshot?.(answer.snapshot);
          resolve({
            snapshot: answer.snapshot,
            close: () => {
              if (socket.writable) socket.write(formatRequest({ type: 'bye' }));
              socket.end();
            },
            done,
          });
          continue;
        }
        if (reply.type === 'topology') {
          options.onEvent((reply as TopologyPush).events);
          continue;
        }
        if (reply.type === 'error') {
          const fault = reply as { code: string; message: string };
          if (fault.code === 'unknown_type') {
            const lock = readLock(home);
            fail(new Error(missingFeatureMessage('observe', { protocol: lock?.protocol ?? 0, ...versionOf(lock) })));
          }
          else fail(new Error(fault.message));
          return;
        }
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => fail(error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? new NoDaemonToObserve(socketPath) : new Error(`the daemon on ${socketPath} did not answer: ${error.message}`)));
    socket.on('close', () => {
      if (!settled) fail(new Error(`the daemon on ${socketPath} closed the connection before it answered`));
      finish();
    });
  });
  return stream;
}

/** No daemon listens on the socket an observer names, which it never starts one on (issue #728). */
export class NoDaemonToObserve extends Error {
  readonly socketPath: string;
  constructor(socketPath: string) {
    super(`no daemon answers on ${socketPath}, so this observer waits for one, and attaches when one starts`);
    this.name = 'NoDaemonToObserve';
    this.socketPath = socketPath;
  }
}

/** The state of every connection the daemon on a socket holds to a remote host. */
export async function relayStatus(socketPath: string, timeoutMs = START_TIMEOUT_MS, options: { closed?: boolean } = {}): Promise<RelayHostState[]> {
  const reply = await askOnce(socketPath, formatRequest({ type: 'relay-status', id: 's1', ...(options.closed ? { closed: true as const } : {}) }), timeoutMs);
  if (reply.type === 'relay-status') return reply.hosts;
  if (reply.type === 'error') throw new Error(`${reply.code}: ${reply.message}`);
  throw new Error(`the daemon answered ${reply.type} to a relay status request`);
}

/** What `bellwether drain` found, and what it left running. */
export interface DrainResult {
  /** Whether a daemon was answering when the drain began. */
  drained: boolean;
}

/**
 * Drain the daemon on a socket, if one answers, and start this install's daemon
 * in its place while holding `daemon.starting`, as a hand-over does.
 *
 * A drain that only stopped the daemon left the next start to whichever
 * session reconnected first, and a session that had run for hours brought the
 * install it loaded at its start, so a home with several installs flapped back
 * to an older build (issue #555). Every client back to 0.1.4 waits while
 * `daemon.starting` is held, and clients before 0.1.21 never read the record a
 * drain leaves, so the drain holds the marker itself and starts the entry it
 * records. A client of a newer install still replaces that daemon by version,
 * as it does any other.
 */
export async function drainAndStart(home: string, socketPath: string, log?: (message: string) => void): Promise<DrainResult> {
  if (!(await canConnect(socketPath))) return { drained: false };
  const record = (): void => {
    const written = recordDrain(home, socketPath);
    log?.(`the drain records ${written.entry} as the entry this machine runs next`);
  };
  await handOverDaemon(home, socketPath, { entry: daemonEntry(), log, reason: 'bellwether drain stops this daemon and starts the entry it records (issue #555)', insist: true, record });
  return { drained: true };
}

/**
 * Drain the daemon on a socket, if one answers, and wait until it stops. Each
 * connected session reconnects and starts a daemon from its own install, so
 * the code that runs next is that of the first session to reconnect. A test
 * and a diagnostic use this; `bellwether drain` runs `drainAndStart`.
 */
export async function drainDaemon(socketPath: string): Promise<boolean> {
  if (!(await canConnect(socketPath))) return false;
  await drainSocket(socketPath);
  return true;
}

/**
 * Stop the daemon on a socket and leave the record that names this install's
 * entry for the next client, which is `bellwether drain --stop`. The daemon
 * stays stopped until a client starts one again, and that client starts the
 * entry the record names unless it runs a newer install (issue #427).
 */
export async function stopDaemon(socketPath: string): Promise<boolean> {
  if (!(await canConnect(socketPath))) return false;
  recordDrain(path.dirname(path.resolve(socketPath)), socketPath);
  await drainSocket(socketPath);
  return true;
}

/** Ask the daemon on a socket to drain, and wait until it stops answering and lets go of its lock. */
async function drainSocket(socketPath: string): Promise<void> {
  const home = path.dirname(socketPath);
  // The next daemon watches the herdr session this one watched, when no machine file names one yet (issue #504).
  (await import('../core/machine-seed.ts')).seedFromRunningDaemon(readLock(home), { home, log: (message) => writeDaemonLog(message, home) });
  await askOnce(socketPath, formatRequest({ type: 'drain' }), START_TIMEOUT_MS).catch(() => undefined);
  await waitForRelease(path.dirname(socketPath), socketPath, HANDOVER_TIMEOUT_MS);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether a tool from a hello has what an adapter needs to offer it. */
function isServedTool(value: unknown): value is ServedTool {
  if (typeof value !== 'object' || value === null) return false;
  const tool = value as Record<string, unknown>;
  return typeof tool['name'] === 'string' && typeof tool['description'] === 'string' && typeof tool['schema'] === 'object' && tool['schema'] !== null;
}
