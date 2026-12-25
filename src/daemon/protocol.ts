// The daemon protocol: one request per line, JSON, on a local socket. The
// version travels in every hello, so a client newer than a running daemon can
// ask it to drain and start the new one.
import { parseHandleAsks, type HandleAsk } from '../core/handle-ask.ts';
import type { TreeRequest } from '../core/child-tree.ts';
import { parseGatewayReport, type GatewayReport } from '../core/gateway.ts';
import type { HerdrLocation } from '../core/herdr-bin.ts';
import type { CallerIdentity, ChildRoute, CrossList, FarDepthRequest, Harness, OutboxEntry, RelayHostState, RelayVerdict, ReportStatus, ReportVia } from '../core/types.ts';
import type { AncestryAnswer } from '../core/ancestry.ts';
import type { RosterChild } from '../core/roster.ts';
import type { SessionReach } from '../core/adopted-session.ts';
import type { RelayRestartAnswer, RelayRestartChild, SelfRestartAsk } from '../core/restart.ts';
import type { RelayRetireAnswer } from '../core/retire.ts';
import type { SecretDelivery } from '../core/secrets.ts';
import type { Topology, TopologyEvent } from '../core/topology.ts';
import type { ObserverConnection } from '../core/observers.ts';
import { isSealed } from '../core/sealed.ts';
import type { WatchPushEvent } from '../core/watch-fence.ts';
import { isoTime } from '../core/cut-text.ts';

export type { RelayHostState, RelayLinkStatus } from '../core/types.ts';

// 2: a call carries the caller identity, and parent_report routes by it.
// 3: a report request, which needs no hello, so `bellwether report` can post
//    a report from a shell.
// 4: the relay turns round. A parent's daemon connects to a child machine's
//    daemon over SSH, through `bellwether relay-bridge`, and subscribes to the
//    reports that wait there for its parents (relay-subscribe). It
//    acknowledges each one (relay-ack), reads a transcript over the same
//    connection (relay-read), and `bellwether doctor` asks it for the state of
//    every connection (relay-status). A child's machine never connects out.
//    Later, without a bump: a parent's daemon adopts a pane there and asks
//    that machine who watches it (relay-adopt).
//    Later, without a bump: a session that names `accepts: ["message"]` in its
//    hello takes a parent's message as a `message` push and answers it with
//    message-ack, so the message enters the child's session rather than its
//    pane. A daemon that predates it never pushes one, and an adapter that
//    predates it never names it, so either side falls back to typing.
//    Later, without a bump: a parent's daemon hands a message for a child on
//    another machine to that machine's daemon (relay-message), and the read
//    crosses back in the relay outbox as a relay report that names
//    `messageRead`. A far daemon that predates it answers unknown_type, and
//    the parent types the message instead.
//    Later, without a bump: a parent's daemon asks the daemon on a child's
//    machine to restart that child there (relay-restart), which closes the
//    child's pane, opens a new tab and resumes the same session under the same
//    child id. A far daemon that predates it answers unknown_type, and the
//    parent refuses the restart by name, with the release that brings it.
//    Later, without a bump: a relay-restart that names a requestId has its
//    answer kept in the relay outbox too, as a relay report that names
//    `restartAnswer`, so a parent's daemon whose connection ended before the
//    answer learns the outcome when it reconnects. A parent's daemon that
//    sends no requestId gets no such report.
//    Later, without a bump: a child on another machine asks to be retired,
//    and its request waits in that machine's relay outbox as a relay report
//    that names `retire`, for the parent's daemon that holds the record. That
//    daemon's relay-ack carries its `answer` for the child. A parent's daemon
//    that predates it takes the entry as a needs-input report, whose text
//    says so, and acknowledges it without an answer.
//    Later still, without a bump: a child on another machine asks to be
//    teleported, and its request travels the same way as a relay report that
//    names `teleport` (issue #226). The parent's daemon writes the request on
//    the child's record and answers it in the relay-ack; one that predates the
//    field takes it as a needs-input report.
//    Later still, without a bump: a child on another machine asks to restart
//    itself, and its request travels the same way as a relay report that names
//    `restart` (issue #880). The request goes only to a parent's daemon whose
//    relay-subscribe lists `relay-report.restart`: one that predates the field
//    takes it as a needs-input report, so the child's machine refuses by name
//    instead of sending it.
//    Later still, without a bump: a session that names `accepts: ["compact"]`
//    in its hello takes a `compact` push from the daemon and answers it with
//    compact-ack, for a pi session's self-compaction (agent_compact). A daemon
//    that predates it never pushes one, so the daemon refuses that session's
//    compaction by name. A parent's daemon asks the daemon on a child's machine
//    to compact it there (relay-compact), and a child on another machine asks
//    to be compacted through a relay report that names `compact`, which goes
//    only to a parent's daemon whose relay-subscribe lists
//    `relay-report.compact`.
//    Later still, without a bump: a parent's daemon asks the daemon on a
//    child's far machine to retire a worktree there (relay-retire, issue
//    #242), and that daemon keeps its answer in the relay outbox as a relay
//    report that names `retireAnswer`. A far daemon that predates it answers
//    unknown_type, and the parent leaves that worktree in place by name.
//    Later still, without a bump: a person's observer connection says
//    `observe` first and then hears the fleet's topology change (issue #332).
//    It is a local connection with a request of its own, and the daemon
//    refuses every other request on it. A daemon that predates it answers
//    unknown_type, and `bellwether observe` names the release that brings it.
//
//    Later still, without a bump: a request type this daemon does not parse is
//    refused for that request alone, and the error names the request's own
//    `id` so the peer settles the one request and keeps the connection.
//    The relay hello also lists the features this daemon serves, so a peer
//    learns what this machine lacks once, at the connect, instead of by a
//    request that fails (issue #318).
//
// Between daemons, the relay speaks the lower of the two protocols (issue
// #414). A relay-subscribe carries the protocol its sender speaks, and the
// relay-hello answers with the serving daemon's own; the pair then speaks the
// lower. A subscribe that states a protocol above the serving daemon's is
// served at that daemon's own, never refused, because a subscriber cannot
// replace the daemon it dials the way a session's client can. A refusal there
// would be a partition triggered by a partial rollout, which is the opposite
// of additive. Only a subscribe below the relay's floor is refused, by name.
// A message the lower protocol cannot carry is refused by name too, and never
// the connection.
//
// Change the wire additively: a new request type, or a new optional field,
// needs no bump, because a daemon answers a request it does not know with
// unknown_type and a client ignores a field it does not read. List a new
// request or tool in src/daemon/features.ts with the release that brings it,
// so a client can name it when an older daemon refuses it. Bump only for a
// change an older peer would misread, and record in PROTOCOL_HISTORY whether
// the bump breaks the protocol before it. Each bump costs a hand-over on every
// machine (docs/upgrading.md), and the daemon still serves every protocol back
// to the last breaking bump, so the sessions already running keep working.
export const DAEMON_PROTOCOL = 6;

/**
 * Each protocol bump, and whether it breaks a peer on the protocol before it.
 * A bump breaks when it removes a request or changes what one means, so that
 * a daemon could not serve a client that still sends it. A bump that only adds
 * breaks nothing: an older client never sends what it does not know.
 */
export const PROTOCOL_HISTORY: readonly { protocol: number; breaks: boolean; change: string }[] = [
  // A protocol 1 call carries no caller identity, and from 2 on the daemon
  // routes parent_report by that identity alone, so a protocol 1 child's
  // report would reach no parent.
  { protocol: 2, breaks: true, change: 'a call carries the caller identity' },
  { protocol: 3, breaks: false, change: 'the report request' },
  // The relay requests between daemons are new; nothing a session sends changed.
  { protocol: 4, breaks: false, change: 'the relay turns round' },
  // Added on protocol 4 without a bump, because each is additive: an adapter
  // that accepts `tools` gets a `tools` push when an adoption gives its
  // session parent_report, a session with no child id that calls
  // parent_report from a pane a parent on another machine adopted is routed
  // to that parent's relay outbox, and a relay-adopt answer says whether the
  // adopted session can report. An older peer never asks for the first, and
  // leaves out or ignores the others. A relay-message may also carry
  // `awaitSession`, which asks the daemon on the child's machine to wait for
  // the child's session before it answers (issue #162). A far daemon that
  // predates the field answers at once that no session is connected, and the
  // parent types the brief into the far pane, as for any message it refuses.
  // A relay-message may also carry `hold`, which asks that machine to keep the
  // message for the session's next hello and answer `held` when no session has
  // connected by the end of the wait (issue #459). A daemon that predates it
  // answers without `held`, and the parent types, then requires a turn from
  // herdr after the typing.
  // A relay-restart asks the daemon on a child's machine to restart that
  // child there (issue #190). A far daemon that predates it answers
  // unknown_type, and the parent refuses the restart by name and changes
  // nothing.
  //
  // Protocol 5 adds one field to a relay-forward entry, so a child on another
  // machine can ask the daemon that holds its record to free it. No request
  // type is new: a daemon that serves protocol 4 takes the entry as the report
  // its text describes, so the child's machine sends it only to a subscriber
  // that stated protocol 5 in its relay-subscribe, and leaves it refused, with
  // the release named, for one that did not.
  { protocol: 5, breaks: false, change: 'a child asks to be freed from another machine' },
  // Protocol 6 adds one field to a retirement request that crosses from a
  // child's machine, so a child can name the worktree it made itself (issues
  // #341, #328). A daemon that serves protocol 5 takes the entry as the
  // request it describes and retires the directory the record holds instead,
  // so the child's machine sends it only to a subscriber that stated protocol
  // 6 in its relay-subscribe, and leaves it refused, with the release named,
  // for one that did not.
  { protocol: 6, breaks: false, change: 'a far child names the worktree its retirement removes' },
];

/**
 * The oldest client protocol a daemon serves: the newest bump that breaks.
 *
 * The floor is not zero, because a bump that removes or redefines a request
 * cannot be served to a client that still sends it. It is not simply the
 * protocol before DAEMON_PROTOCOL either: a client that never calls anything a
 * bump removed loses nothing by talking to a newer daemon. So a daemon serves
 * every protocol back to the last breaking bump, and a bump marked
 * `breaks: false` leaves the floor where it is.
 */
/** The most lines one `knowledge-put` request carries, so one push stays one short read and write. */
export const KNOWLEDGE_PUT_BATCH_MAX = 200;

export const MIN_CLIENT_PROTOCOL = Math.max(1, ...PROTOCOL_HISTORY.filter((entry) => entry.breaks).map((entry) => entry.protocol));

/**
 * The oldest daemon protocol a client speaks down to, when it finds an older
 * daemon it does not replace. The same rule binds both ends: below the last
 * breaking bump, the two would read the same request differently.
 */
export const MIN_DAEMON_PROTOCOL = MIN_CLIENT_PROTOCOL;

/**
 * The oldest protocol that speaks the relay. The relay was new at protocol 4
 * (PROTOCOL_HISTORY), so a subscribe that states less has no relay to speak,
 * and the parse refuses it by name. Above this floor a subscribe is never
 * refused for being newer than the daemon that serves it: the pair speaks the
 * lower of the two, the way a session's client speaks down to an older daemon
 * (issue #414). A refusal at the socket would be a partition triggered by a
 * partial rollout, which is the opposite of an additive bump.
 */
export const MIN_RELAY_PROTOCOL = 4;

/** Whether this daemon serves a client that speaks `protocol`. */
export function acceptsClientProtocol(protocol: unknown): protocol is number {
  return typeof protocol === 'number' && Number.isInteger(protocol) && protocol >= MIN_CLIENT_PROTOCOL && protocol <= DAEMON_PROTOCOL;
}

/** The largest line a daemon or client will read, matching the herdr client. */
export const MAX_DAEMON_FRAME_BYTES = 4 * 1024 * 1024;

export class ProtocolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

/** What a client tells the daemon about the session it speaks for. */
export interface ParentHello {
  harness: Harness;
  session: string;
  cwd: string;
  host: string;
  paneId?: string;
  workspaceId?: string;
  depth: number;
  /** The herdr socket this session watches, so a daemon can serve several. */
  herdrSocket: string;
  /** The child id a spawn handed this session, when it is a Bellwether child. */
  childId?: string;
  /**
   * The process of the harness this adapter serves: Claude Code's pid for its
   * MCP server, pi's own pid for its extension. The daemon walks its ancestry to
   * tell a run nested in a child's pane from the child (issue #893). Added
   * without a protocol bump: a daemon that predates it ignores it.
   */
  harnessPid?: number;
  /** The gateway this session's process sends its model requests through (issue #813). Added without a protocol bump. */
  gateway?: GatewayReport | undefined;
  /** The ceiling the spawn put in the session's environment. Added without a protocol bump. */
  maxDepth?: number;
  /** The parent id the session's environment names, BELLWETHER_PARENT, which gives it parent_report. Added without a protocol bump. */
  reportsTo?: string;
  /**
   * What the adapter takes from the daemon beyond events: `message`, a
   * parent's message to put in this session, and `tools`, a new tool list
   * for a session whose tools changed while it stayed connected, such as a
   * session a parent adopted. Each was added without a protocol bump; a
   * daemon that predates one ignores it and never pushes it.
   */
  accepts?: string[];
  /**
   * For a Claude Code session, the channel entry its command line carried
   * that loaded Bellwether, such as `plugin:bellwether@owner` or
   * `server:bellwether`. Null when the command line named none. Absent when
   * its adapter is too old to read its command line for one. Added without a
   * protocol bump, so a daemon names the fact it has and reports the rest as
   * unreported (issue #308).
   */
  channel?: string | null;
  /**
   * For a Claude Code session, every channel entry its command line loaded,
   * in order and once each, such as `plugin:bellwether@owner` and
   * `plugin:example-inbox@owner`. A restart rebuilds the launch line from this
   * list, so a session that loaded more than Bellwether comes back with all of
   * them (issue #517). Absent from an adapter that does not report it, and a
   * daemon that predates the field ignores it.
   */
  channels?: string[];
  /**
   * The harness process's own command line as its adapter read it, which says
   * which arguments the session runs with now (issue #884). Added without a
   * protocol bump, like `channels`.
   */
  argv?: string[];
  /**
   * The adapter process behind this connection, an id it makes once. The
   * daemon keeps it with each secret request and grant, because the private
   * key that opens a grant lives in one process alone: a new instance ends
   * what the earlier one held (issue #320). Added without a protocol bump, so
   * a daemon that predates it ends nothing and says nothing.
   */
  instance?: string;
}

/** One tool as a session offers it to its model: the daemon's definition, which the adapter passes on unchanged. */
export interface ServedTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}

/** A session's gateway changed, as when its model did (issue #813). No gateway means it cannot be confirmed. */
export interface GatewayRequest {
  type: 'gateway';
  gateway?: GatewayReport | undefined;
}

/** From a parent's daemon on another machine: the gateway each of these children's sessions here reports (issue #813). */
export interface RelayGatewaysRequest {
  type: 'relay-gateways';
  id: string;
  childIds: string[];
}

/**
 * From a parent's daemon on another machine: the signing handle each listed
 * session's transcript here starts with, for search_agent (issue #838). The
 * answer holds handles alone, never other transcript text.
 */
export interface RelaySearchHandlesRequest {
  type: 'relay-search-handles';
  id: string;
  asks: HandleAsk[];
}

export interface HelloRequest {
  type: 'hello';
  protocol: number;
  client: string;
  /** The client's build, its commit, because one version number covers many builds. Added without a protocol bump. */
  build?: string;
  parent: ParentHello;
}

export interface CallRequest {
  type: 'call';
  id: string;
  tool: string;
  args: Record<string, unknown>;
  /** Who is calling, so the daemon routes by its own records, whichever client asked. */
  caller?: CallerIdentity;
}

export interface ReceiptRequest {
  type: 'receipt';
  receipts: string[];
}

export interface ByeRequest {
  type: 'bye';
}

export interface DrainRequest {
  type: 'drain';
}

/** Ask the daemon to report one pane's status, used for the parent's own pane. */
export interface WatchRequest {
  type: 'watch';
  paneId: string;
}

/**
 * Post one report without a session. The daemon routes it by its own records:
 * into a parent it holds, or into the relay outbox for a parent on another
 * machine, whose daemon collects it.
 */
export interface ReportRequest {
  type: 'report';
  id: string;
  protocol: number;
  report: {
    parentId?: string;
    childId: string;
    receipt?: string;
    status: ReportStatus;
    text: string;
    /** The path that sent it: the child's tool, or the shell command. Added without a protocol bump. */
    via?: ReportVia;
  };
}

/**
 * A session writes its knowledge entry from its shell (issue #501): the
 * command names the child id its record goes by, and this machine's registry
 * or relay record names the session. It is how a session with no Bellwether
 * adapter leaves a paragraph before it is retired. A daemon that predates it
 * answers unknown_type, and the command names the release that brought it.
 */
export interface KnowledgeRequest {
  type: 'knowledge';
  id: string;
  knowledge: {
    childId: string;
    workedOn: string;
    canAnswer: string;
    wouldReread: string;
    doNotResume: string;
  };
}

/**
 * `bellwether knowledge put`: push one or more sessions' entries from outside
 * (issue #501). Each entry is one JSON line as the command read it, and the
 * daemon stores what a line gives it: it opens no transcript and knows no
 * tool. Needs no hello. A daemon that predates it answers unknown_type, and
 * the command names the release that brought it.
 */
export interface KnowledgePutRequest {
  type: 'knowledge-put';
  id: string;
  /** Leave every paragraph an entry already holds, whoever pushed it. */
  ifAbsent: boolean;
  /** The lines as read from standard input, each checked by the daemon. */
  entries: Record<string, unknown>[];
}

/**
 * Resume a retired agent as a consultation, from its knowledge entry (issue
 * #501). The entry outlives every record about the agent, so the card holds
 * what a resume needs. Needs no hello. A daemon that predates it answers
 * unknown_type, and the command names the release that brought it.
 */
export interface KnowledgeConsultRequest {
  type: 'knowledge-consult';
  id: string;
  /** The entry, by key, session, a name the agent went by or a child id it answered to. */
  target: string;
  /** The session that consults it: a registry id, a session id, a child id or a pane. */
  from?: string;
  /** The herdr pane this shell runs in, when it has one. */
  paneId?: string;
  /** The child id this shell's tab carries, when it has one. */
  childId?: string;
  /** The herdr socket of the caller's server. The daemon's default when left out. */
  herdrSocket?: string;
  /** The tab label, when the card's folder names none. */
  label?: string;
  /** The process of the command that asks. A daemon that predates the field ignores it, and refuses the command in the session's own old pane. */
  commandPid?: number;
}

/**
 * A session whose Bellwether adapter never loaded adopts a pane from its own
 * shell (issue #575). The child id it reports under is the proof of which
 * session asks, as it is for `bellwether report --child`, and the new child
 * lands in that session's own registry rather than in its parent's. Needs no
 * hello. A daemon that predates it answers unknown_type, and the command
 * names the release that brought it.
 */
export interface AdoptRequest {
  type: 'adopt';
  id: string;
  adopt: {
    /** The child id this session reports under, which proves which session ran the command. */
    childId: string;
    /** A pane id, or the name of a live agent, on the machine it names. */
    target: string;
    /** The herdr pane this shell runs in, so a child id of another session's is refused. */
    paneId?: string;
    /** The herdr workspace this shell runs in. */
    workspaceId?: string;
    /** The handle to give the child. Defaults to the agent's herdr name. */
    name?: string;
    /** A saved herdr machine, when the pane runs there. */
    machine?: string;
    /** The herdr socket of the caller's server. The daemon's default when left out. */
    herdrSocket?: string;
  };
}

/**
 * From a parent's daemon on another machine: send every report that waits
 * here for these parents, then each new one as it is written. A second
 * subscribe on the same connection replaces the list and sends the waiting
 * reports again, which is how the parent asks for a fresh drain.
 */
export interface RelaySubscribeRequest {
  type: 'relay-subscribe';
  protocol: number;
  parentIds: string[];
  /**
   * The child ids each parent's registry holds on this machine, sent so the
   * machine that keeps a relay record can tell a child its parent dropped from
   * one it still runs. A daemon from before this release leaves it out, and the
   * records then go by their age (issue #428).
   */
  children?: { parentId: string; childIds: string[] }[];
  /**
   * Whether this subscribe asks for the waiting reports again, which is what
   * every daemon before this release meant. A subscribe that only says which
   * children the parent's registry holds says false, and the machine sends
   * nothing it already handed over (issue #428).
   */
  drain?: boolean;
  /**
   * The parents this daemon serves here: the ids whose registry on this
   * machine is live, not the tombstone a crossing leaves. A refusal from a
   * daemon that serves no parent leaves a report waiting for the daemon that
   * does (issue #819). A daemon from before the field leaves it out, and the
   * machine takes its refusals as it always did, which is the one pairing the
   * owner rule cannot settle.
   */
  owner?: string[];
  /**
   * What this parent's daemon takes from the machine beyond reports, by
   * feature name. `relay-report.verdict` says it takes the verdicts that
   * machine reaches about its children (issue #693). A daemon from before
   * the field leaves it out, and the machine sends it no verdict, so it goes
   * on judging its children itself.
   */
  takes?: string[];
}

/**
 * One report this machine's daemon hands to a daemon on another machine, over
 * the link it already holds there (issue #310). A report waits in this
 * machine's outbox when the parent's daemon never dials in, as it does not when
 * its record marks the child exited; the link this machine holds for a child of
 * its own can carry the report instead. `origin` names the sending machine, for
 * the receiving daemon's log.
 */
export interface RelayForwardRequest {
  type: 'relay-forward';
  id: string;
  origin?: string;
  report: RelayReport;
}

/** What the daemon that took a relay-forward answered: taken, refused for good, or not for a parent it holds. */
export interface RelayForwardAnswer {
  accepted?: boolean;
  refused?: string;
  /** No parent here holds that child, so the sender tries another link and keeps the report. */
  unknown?: boolean;
  /** What this daemon answered a request it took, such as a retirement, for the child that asked. */
  answer?: string;
}

/** The parent's daemon took a report, or refused it for good. Either way it is not sent again. */
export interface RelayAckRequest {
  type: 'relay-ack';
  receipt: string;
  refused?: string;
  /** What the parent's daemon answered a request it took, such as a retirement (issue #227), for the child that asked. */
  answer?: string;
  /**
   * Whether the daemon giving this answer holds the parent's live registry
   * now, so its refusal counts (issue #819). A daemon that answers without the
   * field serves a release from before the rule, and its refusal counts as it
   * always did.
   */
  owner?: boolean;
}

/** Read a harness session's last assistant message from this machine's transcript. */
export interface RelayReadRequest {
  type: 'relay-read';
  id: string;
  harness: string;
  session: string;
  cwd?: string;
}

/**
 * From a parent's daemon on another machine that adopts a pane here: record
 * the claim, or answer who already watches the pane. The answer is a result
 * whose text is the JSON of `RelayAdoptAnswer`, or whose error names the
 * holder. Added without a protocol bump: a daemon that predates it answers
 * unknown_type, and the parent names the release that brings it.
 */
export interface RelayAdoptRequest {
  type: 'relay-adopt';
  id: string;
  parentId: string;
  childId: string;
  name: string;
  kind: string;
  paneId: string;
  session?: string;
}

/**
 * From a parent's daemon on another machine, each time its relay comes up:
 * does the child it started here still hold its pane (issue #298)? The
 * answer is a result whose text is the JSON of `StartedHold`. Added without a
 * protocol bump: a daemon that predates it answers unknown_type, and the
 * parent leaves the child as it is.
 *
 * With `register`, from a resume that found the child alive in its pane, the
 * daemon first writes the child's relay record when it has none and nobody
 * else holds the pane (issue #1045). A daemon that predates the field would
 * write nothing, so the parent's daemon refuses to send it there.
 */
export interface RelayConfirmRequest {
  type: 'relay-confirm';
  id: string;
  parentId: string;
  childId: string;
  paneId: string;
  register?: { name: string; kind: string; cwd?: string; stuckMs?: number; inactiveMs?: number; judgeEpoch?: number };
}

/**
 * From a parent's daemon on another machine: put a parent's message in the
 * session of a child this machine holds a relay record for. The answer is a
 * result whose text is the JSON of `RelayMessageAnswer`. Added without a
 * protocol bump: a daemon that predates it answers unknown_type, and the
 * parent types the message into the pane instead.
 */
export interface RelayMessageRequest {
  /**
   * `relay-message-again` asks about a message whose first answer the parent's
   * daemon lost to a dropped connection or a timeout (issue #218). The daemon
   * here answers from its own record when it already pushed that message id,
   * and pushes it only when it never did, so a message enters the session
   * once. A daemon that predates it answers unknown_type, and the parent keeps
   * the message in doubt rather than type a second copy.
   */
  type: 'relay-message' | 'relay-message-again';
  id: string;
  parentId: string;
  childId: string;
  message: InboxMessage;
  /**
   * Set for a start's brief (issue #162): the daemon on the child's machine
   * waits for the child's session to connect before it pushes the message,
   * because the harness has only just started. A daemon that predates the
   * field answers at once that no session is connected, and the brief is typed.
   */
  awaitSession?: boolean;
  /**
   * Set for a start's brief, and for a notice that must never be typed
   * (issue #459): when no session is connected at the end of the wait, the
   * daemon here keeps the message on the child's relay record for the
   * session's next hello, and answers `held`, rather than answering a reason
   * the parent would type into a pane that may still draw its startup screen.
   * A daemon that predates the field answers without it, and the parent types,
   * then requires a turn from herdr after the typing.
   */
  hold?: boolean;
  /**
   * Set for a message to a freed child (issue #262): the sender's address and
   * the pair's token. The daemon here takes a message for a freed child only
   * when the token matches the one that child's record keeps for the sender.
   */
  peer?: { from: string; token: string };
  /**
   * Set for a person's message from agent_send (issue #828): the caller wants
   * it typed only into a pane at rest. The daemon here runs the pane gate
   * against its own herdr before it types, and answers a refusal rather than
   * leaving the parent to type into a pane this machine owns. A daemon that
   * predates the field answers without `gated` or `typed`, and the parent
   * types nothing: it may not type into another machine's pane.
   */
  expectIdle?: boolean;
  /** The pane the parent's record names for the child, which is the one pane the daemon here may type into. */
  paneId?: string;
  /** The herdr session that pane lives in on this machine, from the parent's record. */
  herdrSession?: string;
}

/**
 * From a parent's daemon on another machine, at a freeing (issue #262):
 * write the freed child's own record here, with its former parent as a peer
 * and the pair's token, and mark its relay record freed, so its reports go
 * nowhere. The answer is a result whose text is `freed`, or, when the request
 * asks for `mirrors`, the JSON of `RelayFreeAnswer`. Added without a protocol
 * bump: a daemon that predates it answers unknown_type, and the parent refuses
 * the freeing by name, with nothing changed.
 */
export interface RelayFreeRequest {
  type: 'relay-free';
  id: string;
  parentId: string;
  childId: string;
  token: string;
  by: string;
  byName: string;
  at: string;
  reason?: string;
  /** Set when the child asked for its own freeing, so the freed child's book there says so. */
  askedBy?: 'child';
  /**
   * The harness session the child ran in. The freeing keeps it in the child's
   * own record, so a transcript read, which names only a session, is refused
   * once the child is freed (issue #322). Added without a protocol bump: a
   * daemon that predates it records no session and refuses nothing it did not
   * refuse before.
   */
  session?: string;
  /**
   * Every address the session that frees answers to, so the freed child's own
   * registry drops it as a child under whichever one names it: an adoption's
   * child id and a registry id can stand for one session (issue #394). Added
   * without a protocol bump: a daemon that predates it matches only the
   * address the request already carries.
   */
  byAddresses?: readonly string[];
  /** The freeing session's harness session, for a mirror record that names no address the request carries (issue #394). */
  bySession?: string;
  /**
   * Ask the answer to name the mirror records the freeing dropped here, as
   * the JSON of `RelayFreeAnswer` (issue #397). The machine that ran the
   * freeing removes the adoption claims those ids name. Without the field
   * the text is `freed`, as it always was, and a daemon that predates it
   * reads what it expects.
   */
  mirrors?: true;
}

/**
 * From a parent's daemon on another machine: move a child this machine holds a
 * relay record for to another parent's registry (issue #600). The record here
 * names the recipient from then on, which is what routes the child's reports,
 * and the reports it already holds for the child move to the recipient's
 * queue. The answer is a result whose text is the JSON of `RelayGiveAnswer`.
 * Added without a protocol bump: a daemon that predates it answers
 * unknown_type, and the give is refused by name, with nothing changed.
 */
export interface RelayGiveRequest {
  type: 'relay-give';
  id: string;
  /** The giver's registry id, which the record here names now. */
  from: string;
  /** The registry that takes the child. */
  to: string;
  toName: string;
  childId: string;
  at: string;
  reason?: string;
  /** The giver's harness session, so the child's own registry here, when it has one, is found by that session. */
  fromSession?: string;
  /** The child's depth under the recipient, and the ceiling its descendants may reach. */
  depth: number;
  maxDepth: number;
}

/** The answer to a `relay-give`: the record moved here, and how many reports were re-addressed. */
export interface RelayGiveAnswer {
  moved: true;
  readdressed: number;
}

/**
 * From a session's daemon on another machine: link that session with a
 * session this machine runs as peers (issue #686). The daemon here finds the
 * target's record by the session herdr reports in the pane, writes the
 * target's side of the pair, and tells the target once. The answer is a
 * result whose text is the JSON of `RelayPeerAnswer` in `src/core/peer-link.ts`.
 * Added without a protocol bump: a daemon that predates it answers
 * unknown_type, and the link is refused by name, with nothing written.
 */
export interface RelayPeerRequest {
  type: 'relay-peer';
  id: string;
  /** The caller's registry id, which its daemon subscribes to in this machine's relay outbox. */
  parentId: string;
  by: string;
  byName: string;
  byKind: string;
  /** Absent on a probe, which writes nothing and answers the address and the token the target's book keeps. */
  token?: string;
  at: string;
  reason?: string;
  paneId: string;
  session: string;
  paneName?: string;
  /** Set when the caller holds the target, or keeps a link with it, so the target's consent is not asked (issue #836). */
  held?: boolean;
}

/**
 * A parent's daemon changes the thresholds of a child it holds on this machine
 * with the watch field of agent_patch (issue #693): the relay record keeps them, and the far
 * judge reads them on its next pass. A threshold left out goes back to the
 * default. Added without a protocol bump: a daemon that predates it answers
 * unknown_type, and the parent keeps judging the child by its own record.
 */
export interface RelayThresholdsRequest {
  type: 'relay-thresholds';
  id: string;
  parentId: string;
  childId: string;
  stuckMs?: number;
  inactiveMs?: number;
}

/**
 * A parent's daemon answers the startup question a far child is on (issue
 * #762): the daemon on the child's machine types the answer into the pane it
 * judges the child in, and replies with the decisions it made. The parent's
 * daemon decided that the question is Bellwether's to answer and keeps what
 * it types on its own record. A daemon that predates the request answers
 * unknown_type, and the parent leaves the dialog as a blocked event.
 */
/** A parent's daemon asks the daemon on a child's machine whether it still answers (issue #762). */
export interface RelayPingRequest {
  type: 'relay-ping';
  id: string;
}

export interface RelayAnswerRequest {
  type: 'relay-answer';
  id: string;
  parentId: string;
  childId: string;
}

/**
 * The answer to a `relay-free` that asks for `mirrors`: `freed`, with the
 * mirror records the freeing dropped here. Each names the session's own
 * registry id on this machine and the child id it dropped there (issue #397).
 */
export interface RelayFreeAnswer {
  freed: true;
  mirrors: { ownerId: string; childId: string }[];
}

/**
 * From a parent's daemon on another machine: restart a child this machine
 * holds a relay record for, as a restart on its own machine would. The daemon
 * here closes the child's pane, opens a new tab and resumes the same session
 * under the same child id. The answer is a result whose text is the JSON of
 * `RelayRestartAnswer`. Added without a protocol bump: a daemon that predates
 * it answers unknown_type, and the parent refuses the restart by name.
 */
/**
 * From a parent's daemon on another machine: say what became of a restart it
 * asked for and never heard the outcome of (issue #366). The daemon here
 * answers from the answer it kept in its relay outbox, from the act while it
 * still runs here, or, when it stopped in the middle of that act and kept
 * nothing, from the panes its herdr shows. It changes nothing here. The answer
 * is a result whose text is the JSON of `RelayRestartAnswer`, with `unknown`
 * when this machine cannot say. Added without a protocol bump: a daemon that
 * predates it answers unknown_type, and the doubt stays on the parent's
 * record, because asking that machine to act again could start the session
 * twice.
 */
export interface RelayRestartAgainRequest {
  type: 'relay-restart-again';
  id: string;
  parentId: string;
  childId: string;
  requestId: string;
  name: string;
  kind: string;
  harness: string;
  session: { kind: string; value: string };
  oldPane: string;
  oldTab?: string;
  workspaceId?: string;
  workspaceLabel?: string;
  ownsWorkspace?: boolean;
  machine?: string;
  /** The herdr session the parent reaches this machine through, from its saved machine profile. */
  herdrSession?: string;
}
/**
 * From a parent's daemon on another machine: retire the worktree at `dir`, a
 * directory the parent's record names for a child that ran on this machine
 * (issue #242). The daemon here runs retirement's conditions against its own
 * git, process table, registry and relay records, and removes the worktree
 * only when they pass. The answer is a result whose text is the JSON of
 * `RelayRetireAnswer`, and it also waits in the relay outbox, as a relay
 * report that names `retireAnswer`, until the parent's daemon takes it. A
 * repeat of the same `requestId` gets the answer kept for it. Added without a
 * protocol bump: a daemon that predates it answers unknown_type, and the
 * parent leaves the worktree in place, refused by name.
 */
export interface RelayRetireRequest {
  type: 'relay-retire';
  id: string;
  parentId: string;
  childId: string;
  dir: string;
  requestId: string;
}

export interface RelayRestartRequest {
  type: 'relay-restart';
  id: string;
  parentId: string;
  childId: string;
  /** What the parent's registry holds about the child, which the restart here needs. */
  child: RelayRestartChild;
  /** This machine's label, as the parent names it, so a refusal here says whose routes file answered. */
  machine?: string;
  /** The herdr session the parent reaches this machine through, from its saved machine profile. */
  herdrSession?: string;
  /** How long to wait for a turn under way to end before refusing, in milliseconds. */
  waitTimeoutMs?: number;
  /**
   * Names the request, so the daemon here also keeps its answer in the relay
   * outbox, where the parent's daemon collects it after a lost connection
   * (issue #211). Without it, the answer goes only to the request.
   */
  requestId?: string;
}

/**
 * A parent's daemon asks the daemon on a child's machine to compact the child
 * there (agent_compact), once the parent's daemon has seen its turn end. The
 * daemon there types `/compact` into a Claude Code child's pane, or asks a pi
 * child's extension, and proves the compaction by the new boundary in the
 * transcript, which is its answer.
 */
export interface RelayCompactRequest {
  type: 'relay-compact';
  id: string;
  parentId: string;
  childId: string;
  name: string;
  kind: string;
  paneId: string;
  cwd?: string;
  session?: { kind: string; value: string };
  instructions?: string;
}

/** A far child's self-compaction request inside a relay report: what it asked the compaction to keep, and its nudge. */
export interface SelfCompactAsk {
  instructions?: string;
  nudge?: string | false;
}

/**
 * A parent's daemon asks a machine that holds a knowledge entry to resume that
 * entry as a consultation there (issue #501), one reply with the pane. That
 * machine reads its own entry, sets its `consulting` marker, copies the session
 * when the caller named another directory, starts the child, and puts the
 * notice into its session. A daemon that predates the request answers
 * unknown_type, and the parent refuses by machine, version and the release that
 * serves it.
 */
export interface RelayKnowledgeResumeRequest {
  type: 'relay-knowledge-resume';
  id: string;
  /** The session that asked, and whose child the consultation becomes. */
  parentId: string;
  /** The child id the consultation runs under, which the asking machine chose. */
  childId: string;
  /** The entry, by key. */
  key: string;
  /** The child's name, which that machine's tab takes. */
  name: string;
  /** Another directory to start in, on that machine, when the card's folder has gone. */
  cwd?: string;
  /** Resume even though the entry holds no paragraph. */
  acceptUndescribed?: boolean;
  /** Who asked, as the entry's `consulted` stage records it. */
  caller: { address: string; name: string; host: string };
  /** The depth the consultation stands at: one below the session that asked. */
  depth: number;
  /** The prompt the child reads after the notice. */
  prompt?: string;
  /** The herdr session the parent reaches this machine through, from its saved machine profile. */
  herdrSession?: string;
}

/**
 * The text of a relay-message result: the child's session took it, through
 * which adapter, or why not. `unanswered` marks a push the session had not
 * answered in time, which the parent's daemon must not type a second time.
 * `unheld` says this machine holds no record of the child (issue #219).
 * `held` says the message waits on the child's relay record for a session
 * that had not connected, so nothing may be typed (issue #459). `typed` says
 * this machine typed it into the child's pane after the pane gate, and its
 * `reason` gives why the session path did not take it (issue #828).
 * `paneRefused` says the gate refused and nothing was typed; `typedInDoubt`
 * says herdr failed after the gate, so the text may have reached the pane.
 */
export type RelayMessageAnswer =
  /**
   * `waits` says why a message the daemon spooled reaches no running session
   * yet, such as a session that left (issue #877). Added without a protocol
   * bump: a daemon that predates it leaves it out, and its sender says Sent.
   */
  | { delivered: true; via: string; unanswered?: string; typed?: true; reason?: string; waits?: string }
  | { delivered: false; reason: string; unheld?: true; held?: true; paneRefused?: true; typedInDoubt?: true };

/** The text of a relay-adopt result: the child id the claim stands under, and whether this parent already held it. */
export interface RelayAdoptAnswer {
  childId: string;
  held: boolean;
  /**
   * Whether the adopted session can report, from the sessions connected to
   * the daemon that answers: `tools` when one from that pane takes a new
   * tool list and now offers parent_report, `older` when one is connected
   * whose adapter predates the tool push and gains parent_report at its next
   * hello, `none` when no Bellwether adapter from that pane is connected.
   * Added without a protocol bump: a daemon that predates it leaves it out.
   */
  session?: SessionReach;
  /**
   * Whether the adapter connected from that pane takes a parent's message,
   * absent when none is connected. Added in 0.1.8 without a protocol bump: a
   * daemon that predates it leaves it out, and the parent then promises
   * nothing about messages.
   */
  messages?: boolean;
  /** The gateway the adapter connected from that pane reports (issue #813). */
  gateway?: GatewayReport;
  /**
   * For a session with no adapter: how that machine says its next start gives
   * the session one, as the line the person starts it with, or why there is
   * none (issue #149). Added in 0.1.15 without a protocol bump: a daemon that
   * predates it leaves it out, and the parent then names only the resume.
   */
  nextStart?: { line?: string; gap?: string };
  /**
   * Set when the pane's recorded holder no longer ran, so that machine let
   * the adoption take its child: the session that held it, the child under
   * which it held it, and the evidence that it was gone. Added without a
   * protocol bump: a daemon that predates it leaves it out.
   */
  takenFrom?: { parentId: string; childId: string; why: string };
}

/** The next-start answer a daemon gave, read from an answer whose daemon may predate it. */
export function nextStartOf(value: unknown): { line?: string; gap?: string } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const answer = value as { line?: unknown; gap?: unknown };
  const line = typeof answer.line === 'string' && answer.line ? answer.line : undefined;
  const gap = typeof answer.gap === 'string' && answer.gap ? answer.gap : undefined;
  return line || gap ? { ...(line ? { line } : {}), ...(gap ? { gap } : {}) } : undefined;
}

export type { SessionReach };

/**
 * The tools a session offers now, pushed when they change while the session
 * stays connected: a parent adopted the session's pane, so it gains
 * parent_report. Sent only to a session whose hello accepts `tools`. Added
 * without a protocol bump: an older adapter never asks for it, and gets the
 * same list in the hello of its next connection.
 */
export interface ToolsPush {
  type: 'tools';
  tools: ServedTool[];
}

/**
 * From a child's adapter, about one `message` push: `queued` once the harness
 * holds it, `read` once its model received it, `refused` when the adapter
 * could not hand it over. Added without a protocol bump: only a daemon that
 * pushes messages receives it.
 */
export interface MessageAckRequest {
  type: 'message-ack';
  id: string;
  outcome: 'queued' | 'read' | 'refused';
  /** For queued: the adapter's path, `claude-channel` or `pi-message`. */
  via?: string;
  /** For refused: why. */
  reason?: string;
}

/**
 * The daemon asks a pi session's adapter to compact the session with pi's
 * `ctx.compact()` (agent_compact). Sent only to a session whose hello accepts
 * `compact`. Added without a protocol bump: an adapter that predates it never
 * names `compact`, so the daemon refuses that session's compaction by name.
 */
export interface CompactPush {
  type: 'compact';
  /** The request id the adapter answers in a compact-ack. */
  id: string;
  /** The text pi's compaction keeps, as `/compact <instructions>` takes it. */
  instructions?: string;
}

/**
 * An adapter's answer to a `compact` push: `compacted` when pi finished the
 * compaction, `failed` with the reason when it could not. Needs no hello.
 */
export interface CompactAckRequest {
  type: 'compact-ack';
  id: string;
  outcome: 'compacted' | 'failed';
  reason?: string;
  tokensBefore?: number;
  tokensAfter?: number;
}

/**
 * From an adapter, about one `watch-event` push (docs/design/watch-plugins.md):
 * `queued` once the harness holds the event, `read` once its model has it, by
 * the same proofs a message uses. Added without a protocol bump: only a daemon
 * that pushes watch events receives it.
 */
export interface WatchAckRequest {
  type: 'watch-ack';
  watchId: string;
  eventId: string;
  outcome: 'queued' | 'read';
}

/**
 * From a parent's daemon on another machine: write a depth grant for a child
 * this machine runs (issue #610). The daemon here keeps the largest ceiling
 * it was sent, by request id, and raises the child's session record to it. The
 * answer is a result whose text is the JSON of `FarDepthAnswer` in
 * `src/core/depth.ts`. Added without a protocol bump: a daemon that predates
 * it answers unknown_type, and the grant is refused by name.
 */
export interface RelayDepthRequest {
  type: 'relay-depth';
  id: string;
  /** The parent's registry id, which the child's relay record names. */
  parentId: string;
  childId: string;
  /** The grant's id, which makes the write there happen once however often it arrives. */
  requestId: string;
  /** The ceiling granted: the child's depth plus the levels. */
  ceiling: number;
  by: string;
  reason?: string;
  /**
   * The refusal of a request the child forwarded for its own child (issue
   * #843), which that machine records once by the request id. The ceiling is
   * then the one the child has, so a daemon that ignores the field raises
   * nothing. Only a daemon that forwards sends one such a request.
   */
  refusal?: string;
}

/**
 * From a parent's daemon on another machine, before its agent_stop closes a
 * child that runs here (issue #717): the departure check. The daemon here runs
 * the checks a local agent_stop runs on the workflows the child owns, which
 * live in this machine's store. The answer is a result whose text is the JSON
 * of `DepartureAnswer` in `src/core/workflow-departure.ts`. Added without a
 * protocol bump: a daemon that predates it answers unknown_type, and the
 * parent's own FEATURES check skips it, because such a daemon has no workflows.
 */
export interface RelayDepartureRequest {
  type: 'relay-departure';
  id: string;
  /** The parent's registry id, which the child's relay record names. */
  parentId: string;
  childId: string;
  /** The caller's `workflows` argument to agent_stop. */
  workflows?: string;
  /** check runs the refusal and marks the owner; stop stops what it lists again; release clears the mark. */
  phase: 'check' | 'stop' | 'release';
  /** On check, how long the mark stands. */
  holdMs?: number;
}

/**
 * From a parent's daemon on another machine: register a watch for a child it
 * started there, which this machine's daemon runs and delivers to the child's
 * session here. The answer is a result whose text is the `watch_add` reply.
 * Added without a protocol bump: a daemon that predates it answers
 * unknown_type, and the parent refuses the watch by name.
 */
export interface RelayWatchRequest {
  type: 'relay-watch';
  id: string;
  parentId: string;
  childId: string;
  /** The arguments of the parent's `watch_add`, less `child`. */
  args: Record<string, unknown>;
}

/**
 * Record a child of a parent on another machine, from `bellwether
 * relay-register`, which a parent's daemon runs here over SSH (issue #486).
 * The daemon is the relay record's only writer, so the verb writes the files a
 * harness opens and sends the record here. Needs no hello. Added without a
 * protocol bump: a daemon that predates it answers unknown_type, and the verb
 * names the release.
 */
export interface RelayRegisterRequest {
  type: 'relay-register';
  id: string;
  childId: string;
  name: string;
  kind: string;
  parentId: string;
  cwd?: string;
  brief?: string;
  registeredAt: string;
  /** The thresholds the parent set for the child (issue #693). A verb from before the field leaves both out. */
  stuckMs?: number;
  inactiveMs?: number;
}

/**
 * Remove what `relay-register` wrote for a child that is gone, from `bellwether
 * relay-cleanup` (issue #486). The answer is a result whose text is the JSON of
 * `RelayCleanupAnswer`. Needs no hello, and was added without a protocol bump,
 * as `relay-register` was.
 */
export interface RelayCleanupRequest {
  type: 'relay-cleanup';
  id: string;
  childId: string;
}

/**
 * Remove a watch for a person, from `bellwether watch remove`. Needs no hello,
 * because the person is not a session. Added without a protocol bump: a daemon
 * that predates it answers unknown_type, and the command names the release.
 */
export interface WatchRemoveRequest {
  type: 'watch-remove';
  id: string;
  /** The watch's id. */
  watch: string;
}

/**
 * A person's view of the scheduled jobs on this machine, from `bellwether
 * cron` (issue #630): list every job, end one, or resume a paused one. Needs
 * no hello, because the person is not a session, and `by` gives the command
 * line that acted, which the owner's notice quotes. Added without a protocol
 * bump: a daemon that predates it answers unknown_type, and the command names
 * the release.
 */
export interface CronRequest {
  type: 'cron';
  id: string;
  op: 'list' | 'remove' | 'resume';
  /** The job, by id or name, for remove and resume. */
  job?: string;
  /** For remove: stop the job's running agent too. */
  stopAgent?: boolean;
  /** The command that acted, as the owner's notice quotes it. */
  by: string;
}

/**
 * An attached plugin's first frame (docs/design/watch-plugins.md, "The
 * wire"): its name, the token a person granted, its protocol and pid, and the
 * tools it declares. The daemon answers `plugin-ready` with the whole names,
 * or an error, and refuses every other request on the connection but the
 * plugin's own frames. Added without a protocol bump: a daemon that predates
 * it answers unknown_type.
 */
export interface PluginHelloRequest {
  type: 'plugin-hello';
  name: string;
  token: string;
  protocol: string;
  pid?: number;
  tools?: unknown;
}

/** An attached plugin's whole tool list again, after a change. */
export interface PluginToolsRequest {
  type: 'plugin-tools';
  tools: unknown;
}

/** An attached plugin's answer to a `tool-call`. */
export interface ToolResultRequest {
  type: 'tool-result';
  id: string;
  ok: boolean;
  text?: string;
  error?: string;
}

/** An attached plugin's message to one session, which the daemon answers with `message-result`. */
export interface PluginMessageRequest {
  type: 'message';
  id: string;
  to: string;
  text: string;
  at?: string;
  meta?: Record<string, unknown>;
}

/**
 * An attached plugin asks the daemon to resume a retired agent with an
 * answer as its first message (docs/design/watch-plugins.md, "Resume on
 * request"). The daemon answers `resume-result`: `queued` at once when the
 * machine runs its cap, then `resumed` or `refused`.
 */
export interface PluginResumeRequest {
  type: 'resume-request';
  key: string;
  to: string;
  text: string;
  card?: string;
  /** `person` when a person's own act asked, such as an answer saved on a card (issue #596). */
  by?: 'person';
  /** The machine the request starts the session on, as the inbox names it (issue #861). */
  host?: string;
  /** When the request was made, for one that waited before it reached this daemon (issue #971). */
  asked?: string;
}

/** An attached plugin says it is alive, with nothing to say. */
export interface PluginHeartbeatRequest {
  type: 'heartbeat';
}

/**
 * A person's grant for an attached plugin, from `bellwether plugin grant`.
 * The command made the token and sends only its SHA-256, so the daemon never
 * holds the token. Needs no hello.
 */
export interface PluginGrantRequest {
  type: 'plugin-grant';
  id: string;
  name: string;
  alias?: string;
  visibility: 'machine' | 'owner' | 'sessions';
  owner?: string;
  sessions?: string[];
  tokenSha256: string;
  feedback?: boolean;
}

/** End a grant, from `bellwether plugin revoke` or `remove`: the record goes and the connection closes. Needs no hello. */
export interface PluginRevokeRequest {
  type: 'plugin-revoke';
  id: string;
  name: string;
}

/** The state of every connection this daemon holds to another machine. */
export interface RelayStatusRequest {
  type: 'relay-status';
  id: string;
  /**
   * Whether to list the links this daemon closed for no live work, as `closed`
   * entries. A doctor from before the feature never asks, so it reads the
   * open links it always did (issue #699).
   */
  closed?: true;
}

/** Who is connected and on which code, for `bellwether doctor`. Added without a protocol bump. */
export interface SessionsRequest {
  type: 'sessions';
  id: string;
}

/**
 * The agent tree above one agent, for `bellwether ancestry`. Needs no hello,
 * and changes nothing. Added without a protocol bump.
 */
export interface AncestryRequest {
  type: 'ancestry';
  id: string;
  /** The agent as another program holds it: `<harness>:<session>`, or a bare child id or session. */
  agent: string;
}

/**
 * Resume a session whose pane is gone, from its own record, for `bellwether
 * resume` (issue #187). Needs no hello. Added without a protocol bump: a daemon
 * that predates it answers unknown_type.
 */
export interface ResumeRequest {
  type: 'resume';
  id: string;
  /** A registry id, a session id or pi file, or the pane the session last ran in. */
  target: string;
  /** The herdr socket of the caller's server. The daemon's default when left out. */
  herdrSocket?: string;
  /** The tab label, when the record keeps none. */
  label?: string;
  /**
   * The folder the session runs in, when its record names a folder this
   * machine does not have. `bellwether resume` takes it as `--cwd`, and the
   * record keeps it.
   */
  cwd?: string;
  /** The process of the command that asks. A daemon that predates the field ignores it, and refuses the command in the session's own old pane. */
  commandPid?: number;
}

/**
 * From a parent's daemon on another machine: write the list a parent crossing
 * sends and verify every byte of it, so the destination can take the tree
 * without the source (issue #383, model/ParentCrossing.tla, CStart and CCopy).
 * Added without a protocol bump: a daemon that predates it answers
 * unknown_type, and the source refuses the crossing by name, changing nothing.
 */
export interface CrossingCopyRequest {
  type: 'crossing-copy';
  id: string;
  list: CrossList;
}

/**
 * From a parent's daemon on another machine: take the staged list, become the
 * tree's owner, start the session it resumes, tell every child machine and
 * commit (issue #383, the model's DTake, DTell and DCommit). Added without a
 * protocol bump.
 */
export interface CrossingTakeRequest {
  type: 'crossing-take';
  id: string;
  parentId: string;
}

/**
 * From the machine that now serves a parent's tree: record on this machine's
 * relay records for its children which machine serves it, so an answer about a
 * pane names the right one (issue #383, the model's DTell). Added without a
 * protocol bump.
 */
export interface CrossingTellRequest {
  type: 'crossing-tell';
  id: string;
  parentId: string;
  servedFrom: { host: string; machineId?: string };
  ids: string[];
}

/**
 * One step of moving the child list of a child that crosses machines (issue
 * #817, child-tree.ts). Added without a protocol bump: a daemon that predates
 * it answers unknown_type, and the carry is refused.
 */
export interface CrossingTreeRequest {
  type: 'crossing-tree';
  id: string;
  request: TreeRequest;
}

/**
 * From a parent's daemon on another machine: make (or find) a secret request
 * for a child here, and answer with the recipient key its adapter made. Added
 * without a protocol bump: a daemon that predates it answers unknown_type, and
 * the parent refuses the grant by name, changing nothing.
 */
export interface RelaySecretOpenRequest {
  type: 'relay-secret-open';
  id: string;
  parentId: string;
  childId: string;
  request: string;
  name: string;
}

/**
 * From a parent's daemon on another machine: hand a sealed value, or a
 * decline, to the child's adapter here. The answer is a result whose text is
 * the JSON of `RelaySecretAnswer`. Added without a protocol bump.
 */
export interface RelaySecretRequest {
  type: 'relay-secret';
  id: string;
  parentId: string;
  childId: string;
  delivery: SecretDelivery;
}

/** From a parent's daemon on another machine: tell the child's adapter here to drop a value. */
export interface RelaySecretRevokeRequest {
  type: 'relay-secret-revoke';
  id: string;
  parentId: string;
  childId: string;
  request: string;
  name: string;
  reason: string;
}

/**
 * Watch the fleet's topology without the power to change it (issue #332). It
 * is the first request on its connection, needs the name and token of an
 * observer record this machine holds, and names the machines it asks to see.
 * The answer is `observing`, with a snapshot, and each later change arrives as
 * a `topology` push. Every other request on the connection is refused: the
 * observer reads the fleet and never drives it. Added without a protocol
 * bump: a daemon that predates it answers unknown_type, and the client names
 * the release that brings it.
 */
export interface ObserveRequest {
  type: 'observe';
  /** The name of an observer record under this machine's Bellwether home. */
  observer: string;
  /** That record's token, which the daemon keeps only as a hash. */
  token: string;
  /** The machines to watch: a child's or a link's. Empty or absent keeps every machine. */
  machines?: string[];
}

/** The answer to an observe request: the topology as it stands, before any change. */
export interface ObservingReply {
  type: 'observing';
  protocol: number;
  version: string;
  build?: string;
  minProtocol: number;
  observer: string;
  machines?: string[];
  snapshot: Topology;
}

/** What changed since the snapshot, or since the last push. */
export interface TopologyPush {
  type: 'topology';
  observer: string;
  events: TopologyEvent[];
}

export type DaemonRequest = ObserveRequest | HelloRequest | GatewayRequest | RelayGatewaysRequest | RelaySearchHandlesRequest | CallRequest | ReceiptRequest | ByeRequest | DrainRequest | WatchRequest | ReportRequest | KnowledgeRequest | KnowledgePutRequest | KnowledgeConsultRequest | AdoptRequest | RelaySubscribeRequest | CronRequest | RelayAckRequest | RelayForwardRequest | RelayReadRequest | RelayAdoptRequest | RelayConfirmRequest | RelayStatusRequest | SessionsRequest | AncestryRequest | MessageAckRequest | CompactAckRequest | RelayMessageRequest | RelayRestartRequest | RelayRestartAgainRequest | RelayCompactRequest | RelayKnowledgeResumeRequest | RelayRetireRequest | ResumeRequest | RelayFreeRequest | RelayPeerRequest | RelayThresholdsRequest | RelayAnswerRequest | RelayPingRequest | RelayGiveRequest | RelaySecretOpenRequest | RelaySecretRequest | RelaySecretRevokeRequest | CrossingCopyRequest | CrossingTakeRequest | CrossingTellRequest | CrossingTreeRequest | WatchAckRequest | RelayWatchRequest | RelayDepthRequest | RelayDepartureRequest | WatchRemoveRequest | RelayRegisterRequest | RelayCleanupRequest | PluginHelloRequest | PluginToolsRequest | ToolResultRequest | PluginMessageRequest | PluginHeartbeatRequest | PluginGrantRequest | PluginRevokeRequest | PluginResumeRequest;

/**
 * Every request type this protocol serves, for a reader that must cover them
 * all, such as the observer's refusal of each act. The list is exhaustive by
 * the compiler's word: a new request type that nobody adds here fails the
 * typecheck.
 */
export const REQUEST_TYPES = [
  'observe',
  'hello',
  'gateway',
  'call',
  'receipt',
  'bye',
  'drain',
  'watch',
  'report',
  'knowledge',
  'knowledge-put',
  'knowledge-consult',
  'adopt',
  'relay-subscribe',
  'relay-ack',
  'relay-forward',
  'relay-read',
  'relay-adopt',
  'relay-confirm',
  'relay-status',
  'sessions',
  'ancestry',
  'message-ack',
  'compact-ack',
  'relay-message',
  'relay-message-again',
  'relay-restart',
  'relay-restart-again',
  'relay-compact',
  'relay-knowledge-resume',
  'relay-retire',
  'resume',
  'relay-free',
  'relay-peer',
  'relay-thresholds',
  'relay-answer',
  'relay-ping',
  'relay-give',
  'relay-secret-open',
  'relay-secret',
  'relay-secret-revoke',
  'crossing-copy',
  'crossing-take',
  'crossing-tell',
  'crossing-tree',
  'watch-ack',
  'relay-watch',
  'relay-depth',
  'relay-departure',
  'relay-gateways',
  'relay-search-handles',
  'watch-remove',
  'cron',
  'relay-register',
  'relay-cleanup',
  'plugin-hello',
  'plugin-tools',
  'tool-result',
  'message',
  'heartbeat',
  'plugin-grant',
  'plugin-revoke',
  'resume-request',
] as const;

type UnlistedRequest = Exclude<DaemonRequest['type'], (typeof REQUEST_TYPES)[number]>;
const _everyRequestIsListed: UnlistedRequest extends never ? true : never = true;

export interface HelloReply {
  type: 'hello';
  protocol: number;
  parentId: string;
  pid: number;
  pending: OutboxEntry[];
  /** The parent's live children, for the roster line on the pending entries. A daemon before issue #146 leaves it out. */
  roster?: RosterChild[];
  /** The daemon's package version. A daemon before 0.1.5 leaves it out, and the client reads the lock instead. */
  version?: string;
  /** The daemon's build, its commit. A daemon from before builds were named leaves it out. */
  build?: string;
  /** The oldest client protocol the daemon serves. A daemon before 0.1.5 leaves it out. */
  minProtocol?: number;
  /** The requests and tools the daemon serves, by name. A daemon before 0.1.5 leaves it out. */
  features?: string[];
  /**
   * The tools this session offers its model, with their definitions, from the
   * daemon's feature table, so a newer daemon gives an older adapter its new
   * tools. A daemon from before the list leaves it out, and the adapter falls
   * back on its own list, less what the daemon does not serve.
   */
  tools?: ServedTool[];
}

export interface ResultReply {
  type: 'result';
  id: string;
  text?: string;
  error?: string;
  /** For a report request: whether the receipt had already been accepted. */
  duplicate?: boolean;
  /** Why the call failed, when the daemon can name it: unknown_tool for a tool it does not serve. */
  code?: string;
  /**
   * The call never ran, because the daemon is handing over to a newer one.
   * A client that reads this field sends the call again once it reconnects.
   */
  retry?: boolean;
}

export interface EventsPush {
  type: 'events';
  entries: OutboxEntry[];
  /**
   * The parent's live children as the registry holds them at the push, for
   * the roster line an alert carries (issue #146). Additive: a daemon before
   * it leaves the field out, and the adapter then adds no line.
   */
  roster?: RosterChild[];
}

/** A parent's message, which the child's adapter puts in its session. */
export interface InboxMessage {
  id: string;
  /** Who sent it: the parent's child name, or its session. */
  from: string;
  text: string;
  at: string;
}

/** A parent's message for the session on this connection. Sent only to a session whose hello accepts `message`. */
export interface MessagePush {
  type: 'message';
  message: InboxMessage;
  /** Sent again after the session reconnected, so the adapter first checks whether the harness already has it. */
  replay?: boolean;
}

/**
 * Watch events for the session on this connection, oldest first within each
 * watch, with each watch's unread count so the adapter can say how many wait
 * beyond its per-flush cap. Sent only to a session whose hello accepts
 * `watch`. Added without a protocol bump: an adapter that predates it never
 * names `watch`, so the daemon keeps the events in the inbox.
 */
export interface WatchEventPush {
  type: 'watch-event';
  events: WatchPushEvent[];
  unread: Record<string, number>;
  /** Sent again after the session said hello, so the adapter first checks whether the harness already has each one. */
  replay?: boolean;
}

/** The answer to a `plugin-hello` or `plugin-tools`: the whole names the plugin's tools go by. */
export interface PluginReadyReply {
  type: 'plugin-ready';
  name: string;
  protocol?: string;
  tools: string[];
}

/** The answer to a `resume-request`, for its key: queued, then resumed or refused. */
export interface ResumeResultReply {
  type: 'resume-result';
  key: string;
  outcome: 'resumed' | 'queued' | 'refused';
  paneId?: string;
  session?: string;
  position?: number;
  reason?: string;
  text?: string;
}

/** The answer to a plugin's `message`: taken, or refused with the reason and, for a rate limit, when to try again. */
export interface MessageResultReply {
  type: 'message-result';
  id: string;
  ok: boolean;
  error?: string;
  retry_after_ms?: number;
}

export interface ErrorReply {
  type: 'error';
  id?: string;
  code: string;
  message: string;
  /** For protocol_mismatch: the newest protocol the daemon serves. */
  protocol?: number;
  /** For protocol_mismatch: the oldest protocol the daemon serves, from 0.1.5 on. */
  minProtocol?: number;
  /** For protocol_mismatch: the daemon's package version, from 0.1.5 on. */
  version?: string;
}

export interface ClosedReply {
  type: 'closed';
}

export interface StatusPush {
  type: 'status';
  paneId: string;
  status: string;
}

/** The answer to a relay-subscribe: the waiting reports follow, then relay-drained. */
export interface RelayHelloReply {
  type: 'relay-hello';
  protocol: number;
  pid: number;
  /** How many reports wait for the subscribed parents. */
  waiting: number;
  /** The package version of the child machine's daemon. An older one leaves it out. */
  version?: string;
  /** The build of the child machine's daemon, its commit. An older one leaves it out. */
  build?: string;
  /**
   * What that daemon serves, the names its `sessions` answer lists. A daemon
   * from before 0.1.16 leaves it out, and the parent then learns what the
   * machine lacks only from a request that answers unknown_type
   * (issue #318).
   */
  features?: string[];
}

/** One report for a subscribed parent. */
export interface RelayReportPush {
  type: 'relay-report';
  report: RelayReport;
}

/** Every report that waited when the subscribe arrived has been sent. */
export interface RelayDrainedPush {
  type: 'relay-drained';
  sent: number;
}

/** The answer to relay-status. */
export interface RelayStatusReply {
  type: 'relay-status';
  id: string;
  hosts: RelayHostState[];
}

/** One session connected to the daemon, and the code its adapter runs. */
export interface SessionInfo {
  parentId: string;
  harness: Harness;
  session: string;
  /** The package version the session's adapter runs, as its hello said. */
  client: string;
  /** The build the session's adapter runs, as its hello said, when it said. */
  build?: string;
  protocol: number;
  connectedAt: string;
  childId?: string;
  paneId?: string;
  /**
   * The herdr socket of the session's own pane, as its hello said, which its
   * children open in. Added without a protocol bump: a daemon that predates
   * it leaves it out (#751).
   */
  herdrSocket?: string;
  /**
   * The claim on a child id this session's hello made and the daemon refused.
   * Added without a protocol bump: a daemon that predates it leaves it out (issue #849).
   */
  refusedClaim?: { childId: string; reason: string };
  /** Children of this parent that have not exited. */
  liveChildren: number;
  /** Events that wait for this parent to read them. */
  unread: number;
  /**
   * The herdr connections this session's service holds open now. Added without
   * a protocol bump: a daemon that predates it leaves it out (issue #407).
   */
  herdrConnections?: number;
}

/** The answer to a sessions request. */
export interface SessionsReply {
  type: 'sessions';
  id: string;
  daemon: {
    pid: number;
    version: string;
    /** The daemon's build, its commit. A daemon from before builds were named leaves it out. */
    build?: string;
    protocol: number;
    minClientProtocol: number;
    startedAt: string;
    draining: boolean;
    /** The requests and tools it serves, by name. */
    features?: string[];
    /** The herdr binary the daemon runs, and where it found it, or why it found none. A daemon from before 0.1.9 leaves it out. */
    herdr?: HerdrLocation;
    /**
     * Every herdr connection this daemon holds open now. Added without a
     * protocol bump: a daemon that predates it leaves it out (issue #407).
     */
    herdrConnections?: number;
  };
  sessions: SessionInfo[];
  /** Connections from parents' daemons on other machines, through relay-bridge. */
  relaySubscribers: number;
  /** The observers connected now, for doctor. Added without a protocol bump: a daemon that predates it leaves it out. */
  observers?: ObserverConnection[];
}

/** The answer to an ancestry request, computed by the daemon from what it holds. */
export interface AncestryReply {
  type: 'ancestry';
  id: string;
  answer: AncestryAnswer;
}

/**
 * Ask a child's adapter for a fresh recipient key, for a parent that wants to
 * seal a value to that child. The adapter answers with a `secret_key` call,
 * carrying the nonce. Added without a protocol bump: an adapter that predates
 * it ignores the line, and the parent's request then waits out its bound.
 */
export interface SecretKeyPush {
  type: 'secret-key';
  nonce: string;
  /** The request the key answers. */
  request: string;
  name: string;
}

/**
 * Hand a child's adapter a sealed value, or a parent's refusal. Only the
 * connection whose child id made the request receives it, or else the
 * adapter's next hello carries it again. Added without a protocol bump.
 */
export interface SecretGrantPush {
  type: 'secret-grant';
  delivery: SecretDelivery;
}

/** Tell a child's adapter to drop a value: revoke its grant, delete its file. Added without a protocol bump. */
export interface SecretRevokePush {
  type: 'secret-revoke';
  request: string;
  name: string;
  reason: string;
}

export type DaemonReply = HelloReply | ResultReply | EventsPush | ErrorReply | ClosedReply | StatusPush | RelayHelloReply | RelayReportPush | RelayDrainedPush | RelayStatusReply | SessionsReply | AncestryReply | MessagePush | CompactPush | ToolsPush | SecretKeyPush | SecretGrantPush | SecretRevokePush | ObservingReply | TopologyPush | WatchEventPush | PluginReadyReply | MessageResultReply | ResumeResultReply;

/** A report as it crosses from a child's machine to its parent's. The receipt makes it unique. */
export interface RelayReport {
  receipt: string;
  childId: string;
  parentId: string;
  status: ReportStatus;
  text: string;
  at: string;
  /** The path that sent the report: the child's tool, or the shell command. Added without a protocol bump. */
  via?: ReportVia;
  /** For a shell report: whether a connected session of the child was offered parent_report. Added without a protocol bump. */
  toolOffered?: boolean;
  /**
   * Set on an entry that carries no report but the read of a parent's
   * message: its id. Only a parent's daemon that sent relay-message gets one.
   */
  messageRead?: string;
  /**
   * Set on an entry that carries no report but the answer of a relay restart
   * whose request named a `requestId`. The parent's daemon takes it when the
   * answer to the request itself was lost with the connection (issue #211).
   */
  restartAnswer?: { requestId: string; answer: RelayRestartAnswer };
  /**
   * Set on an entry that asks the parent's daemon to retire the child, which
   * runs on the machine the entry comes from (issue #227). Its status and
   * text read as a request for input, so a parent's daemon that predates the
   * field shows the parent what the child asked for.
   */
  retire?: { reason?: string; worktree?: string; children?: { kind: 'freed' | 'adopted'; to?: string; toName?: string; ids: readonly string[] } };
  /**
   * Set on an entry that asks the parent's daemon to teleport the child, which
   * runs on the machine the entry comes from, once its turn ends (issue #226).
   * Its status and text read as a request for input, for a parent's daemon
   * that predates the field.
   */
  teleport?: { machine?: string; cwd?: string; reason?: string };
  /**
   * Set on an entry that asks the parent's daemon to restart the child, which
   * runs on the machine the entry comes from, once its turn ends (issue #880).
   * Its status and text read as a request for input, for a parent's daemon
   * that predates the field.
   */
  restart?: SelfRestartAsk;
  /**
   * Set on an entry that asks the parent's daemon to compact the child, which
   * the machine that runs the child does once its turn ends. Its status and
   * text read as a request for input, for a parent's daemon that predates the
   * field.
   */
  compact?: SelfCompactAsk;
  /**
   * Set on an entry that carries no report but the answer of a relay-retire,
   * kept until the parent's daemon takes it (issue #242).
   */
  retireAnswer?: { requestId: string; answer: RelayRetireAnswer };
  /**
   * Set on an entry that asks the parent's daemon to record a secret request
   * from a child on this machine, whose record that daemon holds (issue #209).
   * Its status and text read as a request for input, so a parent's daemon that
   * predates the field still shows the parent what the child asked for.
   */
  secretRequest?: { request: string; name: string; purpose: string; ttlMinutes?: number; kid: string; publicKey: JsonWebKey; instance?: string };
  /**
   * Set on an entry that asks the parent's daemon to record a depth request
   * from a child on this machine, whose record that daemon holds (issue #610).
   * Its status and text read as a request for input, for a parent's daemon
   * that predates the field.
   */
  depthRequest?: FarDepthRequest;
  /** Set on an entry that carries no report but what a child's adapter did with a grant, which the parent's record keeps (issue #209). */
  secretTaken?: { request: string; kid?: string; path?: string; failed?: string };
  /** Set on an entry that carries no report but whether a child's adapter deleted a revoked value (issue #321). */
  secretDropped?: { request: string; outcome: 'dropped' | 'failed'; reason?: string };
  /**
   * Set on an entry that carries no report but the news that a child's
   * adapter process ended, with the id of the one that said hello in its
   * place, so the machine that keeps the child's record ends what the earlier
   * process held (issue #320).
   */
  secretEnded?: { earlier?: string; now: string };
  /**
   * Set on an entry that carries no report but a verdict the child's own
   * machine reached about it (issue #693). Its status and text read as a
   * progress report, for a parent's daemon that predates the field.
   */
  verdict?: RelayVerdict;
  /**
   * Set on an entry that carries no report but a freed child's message to its
   * former parent (issue #262): the parent's address, the pair's token, and
   * the message id. The parent's daemon checks the token against the record
   * it keeps for the child before the message reaches the session. With
   * `answer`, it is a target's answer to a link request from a session on
   * that daemon's machine (issue #836): the token on acceptance, when, and
   * `askedAt`, the time of the request it answers, so only that request takes it.
   */
  peer?: { to: string; token: string; id: string; name: string; kind: string; answer?: 'accepted' | 'declined'; at?: string; askedAt?: string };
  /**
   * Set on an entry that asks the daemon holding the child's record to free it,
   * at the child's own request. Added on protocol 5: a daemon on 4 or older
   * takes the entry as the report its text describes, so a child's machine
   * sends it only to a subscriber that stated protocol 5.
   */
  free?: { reason?: string };
}


/**
 * A report a message carries, as a child's machine built it. Everything but the
 * receipt and the two ids is optional, because an older entry may carry only
 * the fields of its release.
 */
export function parseRelayReport(value: unknown): RelayReport | undefined {
  if (!isRecord(value)) return undefined;
  const receipt = text(value['receipt']);
  const childId = text(value['childId']);
  const parentId = text(value['parentId']);
  const status = value['status'];
  const at = text(value['at']);
  if (!receipt || !childId || !parentId || !at) return undefined;
  if (status !== 'done' && status !== 'needs-input' && status !== 'progress') return undefined;
  const via = value['via'];
  return {
    receipt,
    childId,
    parentId,
    status,
    text: text(value['text']),
    at,
    ...(via === 'tool' || via === 'shell' ? { via } : {}),
    ...(typeof value['toolOffered'] === 'boolean' ? { toolOffered: value['toolOffered'] } : {}),
    ...(text(value['messageRead']) ? { messageRead: text(value['messageRead']) } : {}),
    ...(isRecord(value['restartAnswer']) ? { restartAnswer: value['restartAnswer'] as RelayReport['restartAnswer'] } : {}),
    ...(isRecord(value['retire']) ? { retire: value['retire'] as RelayReport['retire'] } : {}),
    ...(isRecord(value['teleport']) ? { teleport: value['teleport'] as RelayReport['teleport'] } : {}),
    ...(selfRestartOf(value['restart']) ? { restart: selfRestartOf(value['restart']) as SelfRestartAsk } : {}),
    ...(selfCompactOf(value['compact']) ? { compact: selfCompactOf(value['compact']) } : {}),
    ...(isRecord(value['retireAnswer']) ? { retireAnswer: value['retireAnswer'] as RelayReport['retireAnswer'] } : {}),
    ...(isRecord(value['peer']) ? { peer: value['peer'] as RelayReport['peer'] } : {}),
    ...(isRecord(value['verdict']) ? { verdict: value['verdict'] as unknown as RelayReport['verdict'] } : {}),
    ...(depthRequestOf(value['depthRequest']) ? { depthRequest: depthRequestOf(value['depthRequest']) } : {}),
  };
}

/** A far child's restart request inside a relay report, with only the fields the tool takes (issue #880). */
function selfRestartOf(value: unknown): SelfRestartAsk | undefined {
  if (!isRecord(value)) return undefined;
  const list = (raw: unknown): string[] | undefined => (Array.isArray(raw) && raw.length > 0 && raw.every((entry) => typeof entry === 'string' && entry.trim().length > 0) ? (raw as string[]) : undefined);
  const via = text(value['via']);
  const model = text(value['model']);
  const keyFile = text(value['keyFile']);
  const provider = text(value['provider']);
  const addChannels = list(value['addChannels']);
  const removeChannels = list(value['removeChannels']);
  const addArgs = list(value['addArgs']);
  const removeArgs = list(value['removeArgs']);
  const argv = Array.isArray(value['argv']) ? (value['argv'] as unknown[]).filter((entry): entry is string => typeof entry === 'string') : undefined;
  const nudge = typeof value['nudge'] === 'string' && value['nudge'].trim() ? value['nudge'] : value['nudge'] === false ? false : undefined;
  return {
    ...(via ? { via } : {}),
    ...(model ? { model } : {}),
    ...(keyFile ? { keyFile } : {}),
    ...(provider ? { provider } : {}),
    ...(addChannels ? { addChannels } : {}),
    ...(removeChannels ? { removeChannels } : {}),
    ...(addArgs ? { addArgs } : {}),
    ...(removeArgs ? { removeArgs } : {}),
    ...(argv?.length ? { argv } : {}),
    ...(nudge !== undefined ? { nudge } : {}),
  };
}

/** A far child's compaction request inside a relay report, with only the fields the tool takes. */
function selfCompactOf(value: unknown): SelfCompactAsk | undefined {
  if (!isRecord(value)) return undefined;
  const instructions = text(value['instructions']);
  const nudge = typeof value['nudge'] === 'string' && value['nudge'].trim() ? value['nudge'] : value['nudge'] === false ? false : undefined;
  return { ...(instructions ? { instructions } : {}), ...(nudge !== undefined ? { nudge } : {}) };
}

/** A far child's depth request inside a forwarded report, when it carries every field (issue #610). */
function depthRequestOf(value: unknown): FarDepthRequest | undefined {
  if (!isRecord(value)) return undefined;
  const request = text(value['request']);
  const { levels, ceiling } = value;
  if (!request || typeof levels !== 'number' || typeof ceiling !== 'number') return undefined;
  const behalf = value['onBehalfOf'];
  const onBehalfOf = isRecord(behalf) && text(behalf['name']) && typeof behalf['depth'] === 'number' ? { name: text(behalf['name']), depth: behalf['depth'], reason: text(behalf['reason']) } : undefined;
  return { request, levels, ceiling, reason: text(value['reason']), ...(onBehalfOf ? { onBehalfOf } : {}) };
}

/** A threshold in milliseconds: a whole number above zero, else nothing. */
function positiveMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The pid a command gives of itself, left out unless it can be one. */
function commandPidOf(value: Record<string, unknown>): { commandPid?: number } {
  const pid = value['commandPid'];
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 1 ? { commandPid: pid } : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * The child ids a parent's relay subscribe carries, one entry per parent. An
 * entry whose parent or list is missing is dropped, so a peer that sends
 * something else costs only the age rule that stands in for its list
 * (issue #428).
 */
function relayChildren(value: unknown): { parentId: string; childIds: string[] }[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const lists: { parentId: string; childIds: string[] }[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const parentId = text(entry['parentId']);
    if (!parentId) continue;
    const childIds = Array.isArray(entry['childIds']) ? entry['childIds'].filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
    lists.push({ parentId, childIds });
  }
  return lists.length ? lists : undefined;
}

/** A delivery a far daemon hands a child's adapter: a sealed value, or a refusal. */
function parseSecretDelivery(value: unknown): SecretDelivery {
  if (!isRecord(value)) throw new ProtocolError('invalid_secret', 'a secret delivery must be an object');
  const request = text(value['request']);
  const name = text(value['name']);
  const kid = text(value['kid']);
  if (!request || !name || !kid) throw new ProtocolError('invalid_secret', 'a secret delivery needs a request, a name and a kid');
  const until = text(value['until']);
  const reason = text(value['reason']);
  // `ended` marks a refusal the record made rather than the parent: a new
  // adapter process of the same session took over (issue #320).
  if (value['decline'] === true) return { request, name, kid, decline: true, ...(value['ended'] === true ? { ended: true } : {}), ...(reason ? { reason } : {}) };
  if (!isSealed(value['sealed'])) throw new ProtocolError('invalid_secret', 'a secret delivery carries a sealed value in the RSA-OAEP-256+A256GCM format');
  return { request, name, kid, sealed: value['sealed'], ...(until ? { until } : {}) };
}

/** Parse one request line, or throw a ProtocolError that names the fault. */
/**
 * The route a relay restart names, which the machine that runs the child
 * resolves against its own file. A malformed one is refused rather than
 * dropped, because a restart that quietly started the child bare would hide
 * the caller's mistake.
 */
function parseRestartRoute(value: unknown): ChildRoute | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new ProtocolError('invalid_restart', 'a relay restart names the child\'s route as an object');
  const name = text(value['name']);
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name)) throw new ProtocolError('invalid_restart', 'a relay restart names a route without a route name');
  const tier = text(value['tier']);
  const keyFile = text(value['keyFile']);
  return { name, ...(tier ? { tier } : {}), ...(keyFile ? { keyFile } : {}) };
}

/** What a relay restart asks to change about the route: names and a path, never a launcher. */
/** A list of non-empty strings, or undefined when the value is anything else. */
function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim());
  return out.length ? [...new Set(out)] : undefined;
}

/** The words of a launch line, each as it is: an order, a repeat, an empty value and a leading space all count there. */
function wordList(value: unknown): string[] | undefined {
  const out = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  return out.length ? out : undefined;
}

/** What a launch decided about a session's channels, from the record that keeps it (issue #561). */
function parseChannelPlan(value: unknown): { added?: string[]; removed?: string[]; listed?: string[] } | undefined {
  if (!isRecord(value)) return undefined;
  const added = stringList(value['added']);
  const removed = stringList(value['removed']);
  const listed = stringList(value['listed']);
  if (!added && !removed && !listed) return undefined;
  return { ...(added ? { added } : {}), ...(removed ? { removed } : {}), ...(listed ? { listed } : {}) };
}

/** What a restart made of a session's launch arguments, from the record that keeps it (issue #884). */
function parseArgPlan(value: unknown): { spawn?: string[]; added?: string[]; removed?: string[]; changes?: { at: string; by: 'self' | 'parent' | 'other'; who: string; add?: string[]; remove?: string[] }[] } | undefined {
  if (!isRecord(value)) return undefined;
  const spawn = wordList(value['spawn']);
  const added = wordList(value['added']);
  const removed = stringList(value['removed']);
  const changes = Array.isArray(value['changes'])
    ? (value['changes'] as unknown[]).flatMap((raw) => {
        if (!isRecord(raw)) return [];
        const at = text(raw['at']);
        const who = text(raw['who']);
        const by: 'self' | 'parent' | 'other' | undefined = raw['by'] === 'self' || raw['by'] === 'parent' || raw['by'] === 'other' ? raw['by'] : undefined;
        if (!at || !who || !by) return [];
        const add = wordList(raw['add']);
        const drop = stringList(raw['remove']);
        return [{ at, by, who, ...(add ? { add } : {}), ...(drop ? { remove: drop } : {}) }];
      })
    : undefined;
  if (!spawn?.length && !added && !removed && !changes?.length) return undefined;
  return { ...(spawn?.length ? { spawn } : {}), ...(added ? { added } : {}), ...(removed ? { removed } : {}), ...(changes?.length ? { changes } : {}) };
}

/** The channel entries a restart asks to add or remove, each a name alone (issue #574). */
function parseChannelChange(value: unknown): { add?: string[]; remove?: string[] } | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new ProtocolError('invalid_restart', 'a relay restart names what it changes about the channels as an object');
  const add = stringList(value['add']);
  const remove = stringList(value['remove']);
  if (!add && !remove) return undefined;
  return { ...(add ? { add } : {}), ...(remove ? { remove } : {}) };
}

function parseRestartChange(value: unknown): { via?: string; model?: string; keyFile?: string; provider?: string } | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new ProtocolError('invalid_restart', 'a relay restart names what it changes about the route as an object');
  const change = { ...(text(value['via']) ? { via: text(value['via']) } : {}), ...(text(value['model']) ? { model: text(value['model']) } : {}), ...(text(value['keyFile']) ? { keyFile: text(value['keyFile']) } : {}), ...(text(value['provider']) ? { provider: text(value['provider']) } : {}) };
  return Object.keys(change).length ? change : undefined;
}

/**
 * The id a line names, for the reply about a request this daemon could not
 * parse. It reads the raw JSON, because the request's own parser refused it,
 * and the peer then settles that one request rather than the connection
 * (issue #318).
 */
export function namedRequestId(line: string): string | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    if (!isRecord(value)) return undefined;
    const id = value['id'];
    return typeof id === 'string' && id ? id : undefined;
  } catch {
    return undefined;
  }
}

export function parseRequest(line: string): DaemonRequest {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new ProtocolError('invalid_json', 'the line is not JSON');
  }
  if (!isRecord(value)) throw new ProtocolError('invalid_request', 'the line is not an object');
  switch (value['type']) {
    case 'hello':
      return parseHello(value);
    case 'call': {
      const id = text(value['id']);
      const tool = text(value['tool']);
      if (!id || !tool) throw new ProtocolError('invalid_call', 'a call needs an id and a tool');
      const args = isRecord(value['args']) ? value['args'] : {};
      const caller = parseCaller(value['caller']);
      return caller ? { type: 'call', id, tool, args, caller } : { type: 'call', id, tool, args };
    }
    case 'gateway': {
      const gateway = parseGatewayReport(value['gateway']);
      return { type: 'gateway', ...(gateway ? { gateway } : {}) };
    }
    case 'relay-gateways': {
      const id = text(value['id']);
      const childIds = Array.isArray(value['childIds']) ? value['childIds'].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : [];
      if (!id) throw new ProtocolError('invalid_relay_gateways', 'a relay-gateways request needs an id');
      return { type: 'relay-gateways', id, childIds };
    }
    case 'relay-search-handles': {
      const id = text(value['id']);
      if (!id) throw new ProtocolError('invalid_relay_search_handles', 'a relay-search-handles request needs an id');
      return { type: 'relay-search-handles', id, asks: parseHandleAsks(Array.isArray(value['asks']) ? value['asks'] : []) };
    }
    case 'receipt': {
      const receipts = Array.isArray(value['receipts']) ? value['receipts'].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : [];
      return { type: 'receipt', receipts };
    }
    case 'bye':
      return { type: 'bye' };
    case 'drain':
      return { type: 'drain' };
    case 'report': {
      const id = text(value['id']);
      const protocol = value['protocol'];
      const report = value['report'];
      if (!id) throw new ProtocolError('invalid_report', 'a report needs an id');
      if (!acceptsClientProtocol(protocol)) throw new ProtocolError('protocol_mismatch', `the report spoke protocol ${String(protocol)}`);
      if (!isRecord(report)) throw new ProtocolError('invalid_report', 'a report needs a report object');
      const childId = text(report['childId']);
      const status = report['status'];
      const body = typeof report['text'] === 'string' ? report['text'] : '';
      if (!childId) throw new ProtocolError('invalid_report', 'a report needs a child id');
      if (status !== 'done' && status !== 'needs-input' && status !== 'progress') throw new ProtocolError('invalid_report', 'a report status must be done, needs-input or progress');
      if (!body.trim()) throw new ProtocolError('invalid_report', 'a report needs text');
      const parentId = text(report['parentId']);
      const receipt = text(report['receipt']);
      const via = report['via'];
      return { type: 'report', id, protocol, report: { childId, status, text: body, ...(parentId ? { parentId } : {}), ...(receipt ? { receipt } : {}), ...(via === 'tool' || via === 'shell' ? { via } : {}) } };
    }
    case 'knowledge': {
      const id = text(value['id']);
      const knowledge = value['knowledge'];
      if (!id) throw new ProtocolError('invalid_knowledge', 'a knowledge write needs an id');
      if (!isRecord(knowledge)) throw new ProtocolError('invalid_knowledge', 'a knowledge write needs a knowledge object');
      const childId = text(knowledge['childId']);
      if (!childId) throw new ProtocolError('invalid_knowledge', 'a knowledge write needs a child id');
      const part = (name: string): string => (typeof knowledge[name] === 'string' ? (knowledge[name] as string) : '');
      return { type: 'knowledge', id, knowledge: { childId, workedOn: part('workedOn'), canAnswer: part('canAnswer'), wouldReread: part('wouldReread'), doNotResume: part('doNotResume') } };
    }
    case 'knowledge-put': {
      const id = text(value['id']);
      if (!id) throw new ProtocolError('invalid_knowledge', 'a knowledge push needs an id');
      const ifAbsent = value['ifAbsent'];
      if (typeof ifAbsent !== 'boolean') throw new ProtocolError('invalid_knowledge', 'a knowledge push needs ifAbsent, true or false');
      const entries = value['entries'];
      if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'object' || entry === null || Array.isArray(entry))) {
        throw new ProtocolError('invalid_knowledge', 'a knowledge push needs entries, an array of JSON objects');
      }
      if (entries.length > KNOWLEDGE_PUT_BATCH_MAX) throw new ProtocolError('invalid_knowledge', `a knowledge push takes at most ${KNOWLEDGE_PUT_BATCH_MAX} entries; send the rest in another request`);
      return { type: 'knowledge-put', id, ifAbsent, entries: entries as Record<string, unknown>[] };
    }
    case 'knowledge-consult': {
      const id = text(value['id']);
      const target = text(value['target']);
      if (!id || !target) throw new ProtocolError('invalid_knowledge', 'a knowledge consultation needs an id and a target');
      const from = text(value['from']);
      const paneId = text(value['paneId']);
      const childId = text(value['childId']);
      const herdrSocket = text(value['herdrSocket']);
      const label = text(value['label']);
      return { type: 'knowledge-consult', id, target, ...(from ? { from } : {}), ...(paneId ? { paneId } : {}), ...(childId ? { childId } : {}), ...(herdrSocket ? { herdrSocket } : {}), ...(label ? { label } : {}), ...commandPidOf(value) };
    }
    case 'adopt': {
      const id = text(value['id']);
      const adopt = value['adopt'];
      if (!id) throw new ProtocolError('invalid_adopt', 'an adopt needs an id');
      if (!isRecord(adopt)) throw new ProtocolError('invalid_adopt', 'an adopt needs an adopt object');
      const childId = text(adopt['childId']);
      const target = text(adopt['target']);
      if (!childId) throw new ProtocolError('invalid_adopt', 'an adopt needs the child id of the session it stands for');
      if (!target) throw new ProtocolError('invalid_adopt', 'an adopt needs a pane or a live agent to adopt');
      const paneId = text(adopt['paneId']);
      const workspaceId = text(adopt['workspaceId']);
      const name = text(adopt['name']);
      const machine = text(adopt['machine']);
      const herdrSocket = text(adopt['herdrSocket']);
      return { type: 'adopt', id, adopt: { childId, target, ...(paneId ? { paneId } : {}), ...(workspaceId ? { workspaceId } : {}), ...(name ? { name } : {}), ...(machine ? { machine } : {}), ...(herdrSocket ? { herdrSocket } : {}) } };
    }
    case 'relay-ping': {
      const id = text(value['id']);
      if (!id) throw new ProtocolError('invalid_ping', 'a relay ping needs an id');
      return { type: 'relay-ping', id };
    }
    case 'relay-subscribe': {
      const protocol = value['protocol'];
      // The pair speaks the lower of the two protocols, negotiated here (issue #414): a subscribe
      // that offers more than this daemon serves is served at this daemon's own, never refused,
      // because the subscriber cannot replace this daemon the way a session's client can. Below
      // the relay's floor there is no relay to speak, and the refusal names it.
      if (typeof protocol !== 'number' || !Number.isInteger(protocol) || protocol < MIN_RELAY_PROTOCOL) {
        throw new ProtocolError('protocol_mismatch', `the relay subscribe spoke protocol ${String(protocol)}, and the relay begins at protocol ${MIN_RELAY_PROTOCOL}`);
      }
      const parentIds = Array.isArray(value['parentIds']) ? value['parentIds'].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : [];
      const owner = Array.isArray(value['owner']) ? value['owner'].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : undefined;
      const children = relayChildren(value['children']);
      const takes = Array.isArray(value['takes']) ? value['takes'].filter((entry): entry is string => typeof entry === 'string') : undefined;
      return { type: 'relay-subscribe', protocol, parentIds, ...(owner ? { owner } : {}), ...(children ? { children } : {}), ...(value['drain'] === false ? { drain: false } : {}), ...(takes ? { takes } : {}) };
    }
    case 'relay-ack': {
      const receipt = text(value['receipt']);
      if (!receipt) throw new ProtocolError('invalid_ack', 'a relay acknowledgement needs a receipt');
      const refused = text(value['refused']);
      const answer = text(value['answer']);
      const owner = typeof value['owner'] === 'boolean' ? value['owner'] : undefined;
      return { type: 'relay-ack', receipt, ...(refused ? { refused } : {}), ...(answer ? { answer } : {}), ...(owner !== undefined ? { owner } : {}) };
    }
    case 'relay-forward': {
      const id = text(value['id']);
      const report = parseRelayReport(value['report']);
      if (!id || !report) throw new ProtocolError('invalid_forward', 'a relay forward needs an id and a report');
      const origin = text(value['origin']);
      return { type: 'relay-forward', id, report, ...(origin ? { origin } : {}) };
    }
    case 'relay-read': {
      const id = text(value['id']);
      const harness = text(value['harness']);
      const session = text(value['session']);
      if (!id || !harness || !session) throw new ProtocolError('invalid_read', 'a relay read needs an id, a harness and a session');
      const cwd = text(value['cwd']);
      return cwd ? { type: 'relay-read', id, harness, session, cwd } : { type: 'relay-read', id, harness, session };
    }
    case 'relay-adopt': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const paneId = text(value['paneId']);
      const kind = text(value['kind']);
      if (!id || !parentId || !childId || !paneId || !kind) throw new ProtocolError('invalid_adopt', 'a relay adopt needs an id, a parent id, a child id, a pane and a kind');
      const name = text(value['name']) || paneId;
      const session = text(value['session']);
      return { type: 'relay-adopt', id, parentId, childId, name, kind, paneId, ...(session ? { session } : {}) };
    }
    case 'relay-confirm': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const paneId = text(value['paneId']);
      if (!id || !parentId || !childId || !paneId) throw new ProtocolError('invalid_confirm', 'a relay confirm needs an id, a parent id, a child id and a pane');
      const missing = value['register'];
      if (typeof missing !== 'object' || missing === null) return { type: 'relay-confirm', id, parentId, childId, paneId };
      const fields = missing as Record<string, unknown>;
      const name = text(fields['name']);
      const kind = text(fields['kind']);
      if (!name || !kind) throw new ProtocolError('invalid_confirm', 'a relay confirm that registers a child needs its name and kind');
      const cwd = text(fields['cwd']);
      const stuckMs = positiveMs(fields['stuckMs']);
      const inactiveMs = positiveMs(fields['inactiveMs']);
      const judgeEpoch = positiveMs(fields['judgeEpoch']);
      return { type: 'relay-confirm', id, parentId, childId, paneId, register: { name, kind, ...(cwd ? { cwd } : {}), ...(judgeEpoch === undefined ? {} : { judgeEpoch }), ...(stuckMs === undefined ? {} : { stuckMs }), ...(inactiveMs === undefined ? {} : { inactiveMs }) } };
    }
    case 'relay-message':
    case 'relay-message-again': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const message = value['message'];
      if (!id || !parentId || !childId || !isRecord(message)) throw new ProtocolError('invalid_message', 'a relay message needs an id, a parent id, a child id and a message');
      const messageId = text(message['id']);
      const body = typeof message['text'] === 'string' ? message['text'] : '';
      if (!messageId || !body.trim()) throw new ProtocolError('invalid_message', 'a relay message needs a message id and text');
      const peer = isRecord(value['peer']) && text(value['peer']['from']) && text(value['peer']['token']) ? { peer: { from: text(value['peer']['from']), token: text(value['peer']['token']) } } : {};
      return {
        type: value['type'] === 'relay-message-again' ? 'relay-message-again' : 'relay-message',
        id,
        parentId,
        childId,
        message: { id: messageId, text: body, from: text(message['from']) || 'your parent', at: text(message['at']) || new Date().toISOString() },
        ...(value['awaitSession'] === true ? { awaitSession: true } : {}),
        ...(value['hold'] === true ? { hold: true } : {}),
        ...(value['expectIdle'] === true ? { expectIdle: true } : {}),
        ...(text(value['paneId']) ? { paneId: text(value['paneId']) } : {}),
        ...(text(value['herdrSession']) ? { herdrSession: text(value['herdrSession']) } : {}),
        ...peer,
      };
    }
    case 'relay-free': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const token = text(value['token']);
      const by = text(value['by']);
      const at = text(value['at']);
      if (!id || !parentId || !childId || !token || !by || !at) throw new ProtocolError('invalid_free', 'a relay free needs an id, a parent id, a child id, a token, the former parent and a time');
      const reason = text(value['reason']);
      const session = text(value['session']);
      const byAddresses = Array.isArray(value['byAddresses']) ? value['byAddresses'].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : [];
      const bySession = text(value['bySession']);
      return { type: 'relay-free', id, parentId, childId, token, by, byName: text(value['byName']) || by, at, ...(reason ? { reason } : {}), ...(value['askedBy'] === 'child' ? { askedBy: 'child' as const } : {}), ...(session ? { session } : {}), ...(byAddresses.length ? { byAddresses } : {}), ...(bySession ? { bySession } : {}), ...(value['mirrors'] === true ? { mirrors: true as const } : {}) };
    }
    case 'relay-thresholds': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      if (!id || !parentId || !childId) throw new ProtocolError('invalid_relay_thresholds', 'a relay-thresholds request needs an id, a parent id and a child id');
      const stuckMs = positiveMs(value['stuckMs']);
      const inactiveMs = positiveMs(value['inactiveMs']);
      return { type: 'relay-thresholds', id, parentId, childId, ...(stuckMs === undefined ? {} : { stuckMs }), ...(inactiveMs === undefined ? {} : { inactiveMs }) };
    }
    case 'relay-answer': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      if (!id || !parentId || !childId) throw new ProtocolError('invalid_relay_answer', 'a relay-answer request needs an id, a parent id and a child id');
      return { type: 'relay-answer', id, parentId, childId };
    }
    case 'relay-peer': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const by = text(value['by']);
      const token = text(value['token']);
      const at = text(value['at']);
      const paneId = text(value['paneId']);
      const session = text(value['session']);
      if (!id || !parentId || !by || !at || !paneId || !session) throw new ProtocolError('invalid_peer', 'a relay peer link needs an id, the caller\'s registry id and address, a time, and the pane and session of the target');
      const reason = text(value['reason']);
      const paneName = text(value['paneName']);
      return { type: 'relay-peer', id, parentId, by, byName: text(value['byName']) || by, byKind: text(value['byKind']) || 'agent', ...(token ? { token } : {}), at, paneId, session, ...(reason ? { reason } : {}), ...(paneName ? { paneName } : {}), ...(value['held'] === true ? { held: true } : {}) };
    }
    case 'relay-give': {
      const id = text(value['id']);
      const from = text(value['from']);
      const to = text(value['to']);
      const childId = text(value['childId']);
      const at = text(value['at']);
      if (!id || !from || !to || !childId || !at) throw new ProtocolError('invalid_give', 'a relay give needs an id, the giver, the recipient, the child and a time');
      const number = (raw: unknown): number | undefined => {
        const seen = typeof raw === 'number' ? raw : Number.parseInt(text(raw), 10);
        return Number.isFinite(seen) && seen >= 0 ? seen : undefined;
      };
      const depth = number(value['depth']);
      const maxDepth = number(value['maxDepth']);
      if (depth === undefined || maxDepth === undefined) throw new ProtocolError('invalid_give', 'a relay give needs the depth the child sits at and the ceiling it keeps');
      const reason = text(value['reason']);
      const fromSession = text(value['fromSession']);
      return { type: 'relay-give', id, from, to, toName: text(value['toName']) || to, childId, at, ...(reason ? { reason } : {}), ...(fromSession ? { fromSession } : {}), depth, maxDepth };
    }
    case 'relay-retire': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const dir = text(value['dir']);
      const requestId = text(value['requestId']);
      if (!id || !parentId || !childId || !dir.startsWith('/') || !/^[A-Za-z0-9._-]{1,120}$/.test(requestId)) throw new ProtocolError('invalid_retire', 'a relay retirement needs an id, a parent id, a child id, an absolute directory and a request id');
      return { type: 'relay-retire', id, parentId, childId, dir, requestId };
    }
    case 'relay-restart': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const child = value['child'];
      if (!id || !parentId || !childId || !isRecord(child)) throw new ProtocolError('invalid_restart', 'a relay restart needs an id, a parent id, a child id and the child');
      const session = child['session'];
      const name = text(child['name']);
      const kind = text(child['kind']);
      const harness = text(child['harness']);
      const paneId = typeof child['paneId'] === 'string' ? child['paneId'] : '';
      if (!name || !kind || !harness || !isRecord(session) || !text(session['value'])) throw new ProtocolError('invalid_restart', 'a relay restart needs the child\'s name, kind, harness and session');
      const sessionKind = text(session['kind']) || 'id';
      const optional = (key: string): Record<string, string> => (text(child[key]) ? { [key]: text(child[key]) } : {});
      const depth = typeof child['depth'] === 'number' && Number.isInteger(child['depth']) ? child['depth'] : 1;
      const maxDepth = typeof child['maxDepth'] === 'number' && Number.isInteger(child['maxDepth']) ? { maxDepth: child['maxDepth'] } : {};
      const reads = Array.isArray(child['reads']) && child['reads'].every((entry) => typeof entry === 'string') ? { reads: child['reads'] as string[] } : {};
      // The route the child runs on, by name: its launcher's definition stays on the machine that runs it.
      const route = parseRestartRoute(child['route']);
      // A parent from before a far child could run on a route sent only the pair a bare start takes.
      const launch = isRecord(child['launch']) ? text(child['launch']['harnessModel']) && text(child['launch']['provider']) ? { provider: text(child['launch']['provider']) as string, id: text(child['launch']['harnessModel']) as string } : undefined : undefined;
      const model = isRecord(child['model']) && text(child['model']['provider']) && text(child['model']['id']) ? { provider: text(child['model']['provider']) as string, id: text(child['model']['id']) as string } : launch;
      const change = parseRestartChange(child['change']);
      // The channel entries the parent's launch line names, and what it decided
      // about them, which that machine's launch line then carries (issue #561).
      const channels = stringList(child['channels']);
      const channelPlan = parseChannelPlan(child['channelPlan']);
      const argPlan = parseArgPlan(child['argPlan']);
      const channelsAsked = child['channelsAsked'] === true ? { channelsAsked: true } : {};
      // What the caller asked this restart to change about the child's
      // channels, which the machine that runs the child resolves there
      // (issue #574), and the entries the child's own line reported.
      const channelChange = parseChannelChange(child['channelChange']);
      const reported = stringList(child['reported']);
      const childMachine = text(child['machine']);
      const bareModel = text(child['bareModel']);
      const parsed: RelayRestartChild = { name, kind, harness, paneId, depth, session: { kind: sessionKind, value: text(session['value']) }, ...optional('tabId'), ...optional('workspaceId'), ...optional('workspaceLabel'), ...optional('cwd'), ...(child['ownsWorkspace'] === true ? { ownsWorkspace: true } : {}), ...maxDepth, ...reads, ...(route ? { route } : {}), ...(model ? { model } : {}), ...(bareModel ? { bareModel } : {}), ...(change ? { change } : {}), ...(channels ? { channels } : {}), ...(channelPlan ? { channelPlan } : {}), ...(argPlan ? { argPlan } : {}), ...(channelChange ? { channelChange } : {}), ...(reported ? { reported } : {}), ...(childMachine ? { machine: childMachine } : {}), ...channelsAsked };
      const herdrSession = text(value['herdrSession']);
      const waitTimeoutMs = typeof value['waitTimeoutMs'] === 'number' && value['waitTimeoutMs'] > 0 ? { waitTimeoutMs: value['waitTimeoutMs'] } : {};
      const requestId = text(value['requestId']);
      const machine = text(value['machine']);
      return { type: 'relay-restart', id, parentId, childId, child: parsed, ...(machine ? { machine } : {}), ...(herdrSession ? { herdrSession } : {}), ...waitTimeoutMs, ...(requestId ? { requestId } : {}) };
    }
    case 'relay-restart-again': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const requestId = text(value['requestId']);
      const name = text(value['name']);
      const kind = text(value['kind']);
      const harness = text(value['harness']);
      const session = isRecord(value['session']) ? { kind: text(value['session']['kind']) || 'id', value: text(value['session']['value']) } : undefined;
      const oldPane = text(value['oldPane']);
      if (!id || !parentId || !childId || !/^[A-Za-z0-9._-]{1,120}$/.test(requestId) || !name || !kind || !harness || !session?.value || !oldPane) throw new ProtocolError('invalid_restart', 'a relay restart question needs an id, a parent id, a child id, a request id, the child, its session and the pane the restart closed');
      const optional = (key: string): Record<string, string> => (text(value[key]) ? { [key]: text(value[key]) } : {});
      return { type: 'relay-restart-again', id, parentId, childId, requestId, name, kind, harness, session, oldPane, ...optional('oldTab'), ...optional('workspaceId'), ...optional('workspaceLabel'), ...(value['ownsWorkspace'] === true ? { ownsWorkspace: true } : {}), ...optional('machine'), ...optional('herdrSession') };
    }
    case 'relay-knowledge-resume': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const key = text(value['key']);
      const name = text(value['name']);
      const caller = value['caller'];
      if (!id || !parentId || !childId || !key || !name) throw new ProtocolError('invalid_knowledge_resume', 'a relay knowledge resume needs an id, a parent id, a child id, an entry key and a name');
      if (!isRecord(caller) || !text(caller['address'])) throw new ProtocolError('invalid_knowledge_resume', 'a relay knowledge resume needs the session that asked');
      const cwd = text(value['cwd']);
      const prompt = text(value['prompt']);
      const depth = typeof value['depth'] === 'number' && Number.isInteger(value['depth']) && value['depth'] >= 0 ? value['depth'] : 1;
      return {
        type: 'relay-knowledge-resume',
        id,
        parentId,
        childId,
        key,
        name,
        ...(cwd ? { cwd } : {}),
        ...(value['acceptUndescribed'] === true ? { acceptUndescribed: true } : {}),
        caller: { address: text(caller['address']), name: text(caller['name']) || text(caller['address']), host: text(caller['host']) || 'local' },
        depth,
        ...(prompt ? { prompt } : {}),
        ...(text(value['herdrSession']) ? { herdrSession: text(value['herdrSession']) } : {}),
      };
    }
    case 'relay-secret-open': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const request = text(value['request']);
      const name = text(value['name']);
      if (!id || !parentId || !childId || !request || !name) throw new ProtocolError('invalid_secret', 'a relay secret open needs an id, a parent id, a child id, a request and a name');
      return { type: 'relay-secret-open', id, parentId, childId, request, name };
    }
    case 'relay-secret': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const delivery = parseSecretDelivery(value['delivery']);
      if (!id || !parentId || !childId) throw new ProtocolError('invalid_secret', 'a relay secret needs an id, a parent id and a child id');
      return { type: 'relay-secret', id, parentId, childId, delivery };
    }
    case 'relay-secret-revoke': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const request = text(value['request']);
      const name = text(value['name']);
      if (!id || !parentId || !childId || !request || !name) throw new ProtocolError('invalid_secret', 'a relay secret revoke needs an id, a parent id, a child id, a request and a name');
      return { type: 'relay-secret-revoke', id, parentId, childId, request, name, reason: text(value['reason']) || 'revoked by the parent' };
    }
    case 'relay-status': {
      const id = text(value['id']);
      if (!id) throw new ProtocolError('invalid_status', 'a relay status request needs an id');
      return { type: 'relay-status', id, ...(value['closed'] === true ? { closed: true as const } : {}) };
    }
    case 'observe': {
      const observer = text(value['observer']);
      const token = text(value['token']);
      if (!observer || !token) throw new ProtocolError('invalid_observe', 'an observe request needs an observer name and its token');
      const machines = Array.isArray(value['machines']) ? value['machines'].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : [];
      return { type: 'observe', observer, token, ...(machines.length ? { machines } : {}) };
    }
    case 'sessions': {
      const id = text(value['id']);
      if (!id) throw new ProtocolError('invalid_sessions', 'a sessions request needs an id');
      return { type: 'sessions', id };
    }
    case 'ancestry': {
      const id = text(value['id']);
      const agent = text(value['agent']);
      if (!id || !agent) throw new ProtocolError('invalid_ancestry', 'an ancestry request needs an id and an agent');
      return { type: 'ancestry', id, agent };
    }
    case 'resume': {
      const id = text(value['id']);
      const target = text(value['target']);
      if (!id || !target) throw new ProtocolError('invalid_resume', 'a resume request needs an id and a target');
      const herdrSocket = text(value['herdrSocket']);
      const label = text(value['label']);
      const cwd = text(value['cwd']);
      return { type: 'resume', id, target, ...(herdrSocket ? { herdrSocket } : {}), ...(label ? { label } : {}), ...(cwd ? { cwd } : {}), ...commandPidOf(value) };
    }
    case 'crossing-copy': {
      const id = text(value['id']);
      const list = value['list'] as CrossList | undefined;
      if (!id || !list || typeof list !== 'object' || list.schema !== 1 || !Array.isArray(list.files)) throw new ProtocolError('invalid_crossing', 'a crossing-copy request needs an id and the list it sends');
      return { type: 'crossing-copy', id, list };
    }
    case 'crossing-take': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      if (!id || !parentId) throw new ProtocolError('invalid_crossing', 'a crossing-take request needs an id and a parentId');
      return { type: 'crossing-take', id, parentId };
    }
    case 'crossing-tree': {
      const id = text(value['id']);
      const request = value['request'] as TreeRequest | undefined;
      if (!id || !request || typeof request !== 'object' || !['inspect', 'hand', 'restore', 'join', 'drop'].includes(request.op)) throw new ProtocolError('invalid_crossing', 'a crossing-tree request needs an id and a step');
      return { type: 'crossing-tree', id, request };
    }
    case 'crossing-tell': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const servedFrom = value['servedFrom'] as { host?: unknown; machineId?: unknown } | undefined;
      const ids = Array.isArray(value['ids']) ? value['ids'].filter((entry): entry is string => typeof entry === 'string') : [];
      const host = typeof servedFrom?.host === 'string' ? servedFrom.host : '';
      if (!id || !parentId || !host) throw new ProtocolError('invalid_crossing', 'a crossing-tell request needs an id, a parentId and the machine that serves it');
      const machineId = typeof servedFrom?.machineId === 'string' ? servedFrom.machineId : undefined;
      return { type: 'crossing-tell', id, parentId, servedFrom: { host, ...(machineId ? { machineId } : {}) }, ids };
    }
    case 'watch-ack': {
      const watchId = text(value['watchId']);
      const eventId = text(value['eventId']);
      const outcome = value['outcome'];
      if (!watchId || !eventId || (outcome !== 'queued' && outcome !== 'read')) throw new ProtocolError('invalid_ack', 'a watch acknowledgement needs a watchId, an eventId and an outcome of queued or read');
      return { type: 'watch-ack', watchId, eventId, outcome };
    }
    case 'plugin-hello': {
      const name = text(value['name']);
      const token = text(value['token']);
      const protocol = text(value['protocol']);
      if (!name || !token || !protocol) throw new ProtocolError('invalid_plugin_hello', 'a plugin-hello needs a name, a token and a protocol');
      const pid = typeof value['pid'] === 'number' && Number.isInteger(value['pid']) ? value['pid'] : undefined;
      return { type: 'plugin-hello', name, token, protocol, ...(pid ? { pid } : {}), ...('tools' in value ? { tools: value['tools'] } : {}) };
    }
    case 'plugin-tools':
      return { type: 'plugin-tools', tools: value['tools'] ?? {} };
    case 'tool-result': {
      const id = text(value['id']);
      if (!id || typeof value['ok'] !== 'boolean') throw new ProtocolError('invalid_tool_result', 'a tool-result needs the call id and ok');
      return { type: 'tool-result', id, ok: value['ok'], ...(typeof value['text'] === 'string' ? { text: value['text'] } : {}), ...(typeof value['error'] === 'string' ? { error: value['error'] } : {}) };
    }
    case 'message': {
      const id = text(value['id']);
      const to = text(value['to']);
      if (!id || id.length > 200 || !to || typeof value['text'] !== 'string') throw new ProtocolError('invalid_message', 'a plugin message needs an id of at most 200 characters, a to and a text');
      const meta = value['meta'] && typeof value['meta'] === 'object' && !Array.isArray(value['meta']) ? (value['meta'] as Record<string, unknown>) : undefined;
      return { type: 'message', id, to, text: value['text'], ...(text(value['at']) ? { at: text(value['at']) as string } : {}), ...(meta ? { meta } : {}) };
    }
    case 'heartbeat':
      return { type: 'heartbeat' };
    case 'plugin-grant': {
      const id = text(value['id']);
      const name = text(value['name']);
      const tokenSha256 = text(value['tokenSha256']);
      const visibility = value['visibility'];
      if (!id || !name || !tokenSha256 || (visibility !== 'machine' && visibility !== 'owner' && visibility !== 'sessions')) throw new ProtocolError('invalid_plugin_grant', 'a plugin-grant needs an id, a name, a token hash and a visibility of machine, owner or sessions');
      const sessions = Array.isArray(value['sessions']) ? value['sessions'].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : undefined;
      return { type: 'plugin-grant', id, name, tokenSha256, visibility, ...(text(value['alias']) ? { alias: text(value['alias']) as string } : {}), ...(text(value['owner']) ? { owner: text(value['owner']) as string } : {}), ...(sessions?.length ? { sessions } : {}), ...(value['feedback'] === true ? { feedback: true } : {}) };
    }
    case 'resume-request': {
      const key = text(value['key']);
      const to = text(value['to']);
      if (!key || key.length > 500 || !to || typeof value['text'] !== 'string') throw new ProtocolError('invalid_resume_request', 'a resume-request needs a key of at most 500 characters, a to and a text');
      const card = text(value['card']);
      const host = text(value['host']);
      const asked = isoTime(value['asked']);
      if (value['by'] !== undefined && value['by'] !== 'person') throw new ProtocolError('invalid_resume_request', 'a resume-request: by is person or absent');
      return { type: 'resume-request', key, to, text: value['text'], ...(card ? { card } : {}), ...(value['by'] === 'person' ? { by: 'person' as const } : {}), ...(host ? { host } : {}), ...(asked ? { asked } : {}) };
    }
    case 'plugin-revoke': {
      const id = text(value['id']);
      const name = text(value['name']);
      if (!id || !name) throw new ProtocolError('invalid_plugin_revoke', 'a plugin-revoke needs an id and a name');
      return { type: 'plugin-revoke', id, name };
    }
    case 'relay-register': {
      const id = text(value['id']);
      const childId = text(value['childId']);
      const name = text(value['name']);
      const kind = text(value['kind']);
      const parentId = text(value['parentId']);
      const registeredAt = text(value['registeredAt']);
      if (!id || !childId || !name || !kind || !parentId || !registeredAt) throw new ProtocolError('invalid_relay_register', 'a relay-register request needs an id, a child id, a name, a kind, a parent id and a start time');
      const cwd = text(value['cwd']);
      const brief = text(value['brief']);
      const stuckMs = positiveMs(value['stuckMs']);
      const inactiveMs = positiveMs(value['inactiveMs']);
      return { type: 'relay-register', id, childId, name, kind, parentId, ...(cwd ? { cwd } : {}), ...(brief ? { brief } : {}), registeredAt, ...(stuckMs === undefined ? {} : { stuckMs }), ...(inactiveMs === undefined ? {} : { inactiveMs }) };
    }
    case 'relay-cleanup': {
      const id = text(value['id']);
      const childId = text(value['childId']);
      if (!id || !childId) throw new ProtocolError('invalid_relay_cleanup', 'a relay-cleanup request needs an id and a child id');
      return { type: 'relay-cleanup', id, childId };
    }
    case 'watch-remove': {
      const id = text(value['id']);
      const watch = text(value['watch']);
      if (!id || !watch) throw new ProtocolError('invalid_watch_remove', 'a watch-remove request needs an id and the watch');
      return { type: 'watch-remove', id, watch };
    }
    case 'cron': {
      const id = text(value['id']);
      const op = value['op'];
      const by = text(value['by']);
      const job = text(value['job']);
      if (!id || !by || (op !== 'list' && op !== 'remove' && op !== 'resume')) throw new ProtocolError('invalid_cron', 'a cron request needs an id, the command that acted, and op list, remove or resume');
      if (op !== 'list' && !job) throw new ProtocolError('invalid_cron', `a cron ${op} request needs the job`);
      return { type: 'cron', id, op, by, ...(job ? { job } : {}), ...(value['stopAgent'] === true ? { stopAgent: true } : {}) };
    }
    case 'relay-depth': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const requestId = text(value['requestId']);
      const by = text(value['by']);
      const ceiling = value['ceiling'];
      if (!id || !parentId || !childId || !requestId || !by || typeof ceiling !== 'number' || !Number.isInteger(ceiling) || ceiling < 1) throw new ProtocolError('invalid_relay_depth', 'a relay-depth request needs an id, a parentId, a childId, the grant\'s request id, who granted it and a whole ceiling of 1 or more');
      const reason = text(value['reason']);
      const refusal = text(value['refusal']);
      return { type: 'relay-depth', id, parentId, childId, requestId, ceiling, by, ...(reason ? { reason } : {}), ...(refusal ? { refusal } : {}) };
    }
    case 'relay-departure': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const phase = text(value['phase']);
      const holdMs = value['holdMs'];
      if (!id || !parentId || !childId || (phase !== 'check' && phase !== 'stop' && phase !== 'release')) throw new ProtocolError('invalid_relay_departure', 'a relay-departure request needs an id, a parentId, a childId and a phase of check, stop or release');
      if (phase === 'check' && (typeof holdMs !== 'number' || !Number.isInteger(holdMs) || holdMs < 1)) throw new ProtocolError('invalid_relay_departure', 'a relay-departure check needs holdMs, the whole number of milliseconds its mark stands');
      const workflows = text(value['workflows']);
      return { type: 'relay-departure', id, parentId, childId, phase, ...(phase === 'check' ? { holdMs: holdMs as number } : {}), ...(workflows ? { workflows } : {}) };
    }
    case 'relay-watch': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const args = value['args'];
      if (!id || !parentId || !childId || !args || typeof args !== 'object' || Array.isArray(args)) throw new ProtocolError('invalid_relay_watch', 'a relay-watch request needs an id, a parentId, a childId and the watch_add arguments');
      return { type: 'relay-watch', id, parentId, childId, args: args as Record<string, unknown> };
    }
    case 'message-ack': {
      const id = text(value['id']);
      const outcome = value['outcome'];
      if (!id || (outcome !== 'queued' && outcome !== 'read' && outcome !== 'refused')) throw new ProtocolError('invalid_ack', 'a message acknowledgement needs an id and an outcome of queued, read or refused');
      const via = text(value['via']);
      const reason = text(value['reason']);
      return { type: 'message-ack', id, outcome, ...(via ? { via } : {}), ...(reason ? { reason } : {}) };
    }
    case 'compact-ack': {
      const id = text(value['id']);
      const outcome = value['outcome'];
      if (!id || (outcome !== 'compacted' && outcome !== 'failed')) throw new ProtocolError('invalid_compact_ack', 'a compact acknowledgement needs an id and an outcome of compacted or failed');
      const reason = text(value['reason']);
      const tokensBefore = typeof value['tokensBefore'] === 'number' ? value['tokensBefore'] : undefined;
      const tokensAfter = typeof value['tokensAfter'] === 'number' ? value['tokensAfter'] : undefined;
      return { type: 'compact-ack', id, outcome, ...(reason ? { reason } : {}), ...(tokensBefore === undefined ? {} : { tokensBefore }), ...(tokensAfter === undefined ? {} : { tokensAfter }) };
    }
    case 'relay-compact': {
      const id = text(value['id']);
      const parentId = text(value['parentId']);
      const childId = text(value['childId']);
      const name = text(value['name']);
      const kind = text(value['kind']);
      const paneId = text(value['paneId']);
      if (!id || !parentId || !childId || !name || !kind || !paneId) throw new ProtocolError('invalid_relay_compact', 'a relay compact needs an id, a parent id, a child id, a name, a kind and a pane id');
      const optional = (key: string): string | undefined => text(value[key]);
      const cwd = optional('cwd');
      const instructions = optional('instructions');
      const rawSession = value['session'];
      const session = isRecord(rawSession) && text(rawSession['value']) ? { kind: rawSession['kind'] === 'path' ? ('path' as const) : ('id' as const), value: text(rawSession['value']) as string } : undefined;
      return { type: 'relay-compact', id, parentId, childId, name, kind, paneId, ...(cwd ? { cwd } : {}), ...(instructions ? { instructions } : {}), ...(session ? { session } : {}) };
    }
    case 'watch': {
      const paneId = text(value['paneId']);
      if (!paneId) throw new ProtocolError('invalid_watch', 'a watch needs a pane id');
      return { type: 'watch', paneId };
    }
    default:
      throw new ProtocolError('unknown_type', `unknown request type ${JSON.stringify(value['type'])}`);
  }
}

function parseCaller(value: unknown): CallerIdentity | undefined {
  if (!isRecord(value)) return undefined;
  const caller: CallerIdentity = {};
  const childId = text(value['childId']);
  const paneId = text(value['paneId']);
  if (childId) caller.childId = childId;
  if (paneId) caller.paneId = paneId;
  // Half a pair would launch a child on a mismatched provider, so it is dropped.
  const model = isRecord(value['model']) ? value['model'] : undefined;
  const provider = text(model?.['provider']);
  const id = text(model?.['id']);
  if (provider && id) caller.model = { provider, id };
  // The route a session reports about itself, which its tab's environment
  // named (#401). A daemon that holds the session's child record reads the
  // route there instead, so this only fills a gap, such as a far parent.
  const route = isRecord(value['route']) ? value['route'] : undefined;
  const routeName = text(route?.['name']);
  const routeTier = text(route?.['tier']);
  const routeKeyFile = text(route?.['keyFile']);
  if (routeName) caller.route = { name: routeName, ...(routeTier ? { tier: routeTier } : {}), ...(routeKeyFile ? { keyFile: routeKeyFile } : {}) };
  return caller;
}

function parseHello(value: Record<string, unknown>): HelloRequest {
  const protocol = value['protocol'];
  const parent = value['parent'];
  if (typeof protocol !== 'number' || !Number.isInteger(protocol)) throw new ProtocolError('invalid_hello', 'a hello needs an integer protocol');
  if (!isRecord(parent)) throw new ProtocolError('invalid_hello', 'a hello needs a parent');
  const harness = parent['harness'];
  const session = text(parent['session']);
  const cwd = text(parent['cwd']);
  const host = text(parent['host']);
  // A positive whole number, or nothing: a pid any other shape names no process (issue #893).
  const harnessPid = Number.isSafeInteger(parent['harnessPid']) && (parent['harnessPid'] as number) > 1 ? (parent['harnessPid'] as number) : undefined;
  const herdrSocket = text(parent['herdrSocket']);
  if (harness !== 'pi' && harness !== 'claude-code' && harness !== 'pest') throw new ProtocolError('invalid_hello', 'the parent harness must be pi, claude-code or pest');
  if (!session || !cwd || !host || !herdrSocket) throw new ProtocolError('invalid_hello', 'the parent needs a session, cwd, host and herdr socket');
  const depth = typeof parent['depth'] === 'number' && Number.isFinite(parent['depth']) ? parent['depth'] : 0;
  const optional = (key: string): string | undefined => (typeof parent[key] === 'string' && parent[key] ? (parent[key] as string) : undefined);
  const maxDepth = typeof parent['maxDepth'] === 'number' && Number.isInteger(parent['maxDepth']) ? parent['maxDepth'] : undefined;
  const accepts = Array.isArray(parent['accepts']) ? parent['accepts'].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : [];
  const gateway = parseGatewayReport(parent['gateway']);
  const channel = parent['channel'] === null ? null : optional('channel');
  const channels = Array.isArray(parent['channels']) ? [...new Set(parent['channels'].filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim()))] : undefined;
  const argv = Array.isArray(parent['argv']) ? parent['argv'].filter((entry): entry is string => typeof entry === 'string') : undefined;
  return {
    type: 'hello',
    protocol,
    client: text(value['client']) || 'unknown',
    ...(text(value['build']) ? { build: text(value['build']) } : {}),
    parent: { harness, session, cwd, host, depth, herdrSocket, paneId: optional('paneId'), workspaceId: optional('workspaceId'), childId: optional('childId'), ...(gateway ? { gateway } : {}), ...(maxDepth === undefined ? {} : { maxDepth }), ...(optional('reportsTo') ? { reportsTo: optional('reportsTo') } : {}), ...(accepts.length ? { accepts } : {}), ...(channel === undefined ? {} : { channel }), ...(channels ? { channels } : {}), ...(argv?.length ? { argv } : {}), ...(optional('instance') ? { instance: optional('instance') } : {}), ...(harnessPid === undefined ? {} : { harnessPid }) },
  };
}

/** One reply line, without its newline. */
export function formatReply(reply: DaemonReply): string {
  return `${JSON.stringify(reply)}\n`;
}

/** One request line, without its newline. */
export function formatRequest(request: DaemonRequest): string {
  return `${JSON.stringify(request)}\n`;
}
