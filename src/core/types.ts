import type { GatewayReport } from './gateway.ts';
import type { ToolSource } from './tool-source.ts';
import type { SecretLedger } from './secrets.ts';
import type { ModelSubstitution, TeleportEntry } from './teleport-plan.ts';
import type { TurnError } from './transcript.ts';
/** The lifecycle states herdr reports for an agent in a pane. */
export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

/**
 * Where Bellwether learned of a dialog: the harness whose adapter named it,
 * such as `pi` for a pi child's extension or `claude-code` for a Claude Code
 * child's Notification hook, or `screen` for the screen check before an idle
 * event.
 */
export type PromptSource = string;

/** A dialog a child waits on, named in one line, and where Bellwether learned of it. */
export interface ChildPrompt {
  line: string;
  source: PromptSource;
  /**
   * pi's prompt kind: select, confirm, input, editor or custom. For Claude
   * Code, the hook's notification type: permission_prompt,
   * elicitation_dialog or elicitation_url_dialog.
   */
  kind?: string;
  since: string;
}

/**
 * A dialog Bellwether answered for a child, and what the answer decided. The
 * spawn, a resume, a restart or the watcher writes one for each answer whose
 * dialog says what it decides (`KnownDialog.decides` in
 * src/core/startup-dialogs.ts). The parent hears of each one once: in the
 * spawn's reply, or in its next event about the child.
 */
export interface DialogDecision {
  /** The dialog's id in its harness's set, such as `outside-read`. */
  dialog: string;
  /** The dialog's name in a message. */
  name: string;
  /** The question as the screen asked it. */
  question: string;
  /** The option chosen. */
  answer: string;
  /** What the answer decided, in one clause. */
  decided: string;
  /** Every key sent to the pane for this answer, in order. */
  keys: string[];
  /** When the answer went in. */
  at: string;
  /** Which part of Bellwether answered. */
  by: 'spawn' | 'resume' | 'restart' | 'watcher';
  /**
   * `declined` when the answer refused what the child asked to do, such as a
   * read beyond its read set, and `accepted` otherwise. A parent that reads a
   * declined read widens the child's set with `reads`, rather than send the
   * same instruction again.
   */
  outcome: 'accepted' | 'declined';
  /** For a declined read, the path the child asked to read, as the dialog showed it. */
  path?: string;
  /** Set once the parent has been told. */
  told?: boolean;
}

/**
 * How an agent's last pane ended, as herdr told the watcher (issue #187):
 * - `exited`: herdr reported the pane's process exit, with its code when it gave one.
 * - `closed`: herdr closed the pane or its tab.
 * - `missing`: a reconcile found the pane no longer listed, so no event said how it went.
 * - `harness-ended`: the harness ended and the pane stayed open on its shell.
 * - `restart`: a restart closed the pane and then failed to start the session again.
 * - `session-changed`: herdr reported another session in an adopted child's pane, which `session` names (issue #211).
 * - `adopt-refused`: the far machine refused an adoption whose first answer was lost, for `reason` (issue #211).
 * - `claim-lost`: the pane's machine no longer holds the child's pane for this parent, for `reason`.
 * - `taken-over`: a parent session that no longer ran held the pane, and a new adoption took its child; the reason names the adopter and the proof that the old session was gone.
 */
export interface PaneEnd {
  pane: string;
  /** The workspace the pane was in, which herdr may have removed with it. */
  workspaceId?: string;
  how: 'exited' | 'closed' | 'missing' | 'harness-ended' | 'restart' | 'session-changed' | 'adopt-refused' | 'claim-lost' | 'taken-over';
  at: string;
  code?: number;
  /** For `session-changed`: the session herdr reported in the pane instead. */
  session?: string;
  /** For `adopt-refused`, `claim-lost` and `taken-over`: why, in the words the reader needs. */
  reason?: string;
}

/** A parent record following its session from the pane it named to the one herdr reports (issue #479). */
export interface PaneFollowed {
  /** The pane the record named, when it named one. */
  from?: string;
  to: string;
  at: string;
}

/**
 * A restart that closed the old pane and then failed to start the session
 * again, so the session is gone. It stays on the record until the session
 * returns, for `bellwether doctor` and, for a child, for its parent's event.
 */
/** A restart on another machine whose answer was lost with its connection (issue #211). */
/**
 * Channels a restart adds to a session's launch line, and channels it takes
 * off, in the entry form the harness loads: `server:<name>` or
 * `plugin:<name>@<marketplace>` for Claude Code, `extension:<source>` for pi.
 */
export interface ChannelChange {
  add?: string[];
  remove?: string[];
}

/**
 * What Bellwether decided about a session's channels, kept on its record so
 * every later launch decides the same way (issue #561).
 */
export interface ChannelPlan {
  /** Entries a restart added, which every later launch keeps. */
  added?: string[];
  /** Entries a restart removed, which no later launch loads, whoever names them. */
  removed?: string[];
  /**
   * Entries of the user's channel list that the last launch carried only
   * because the list named them. The session reports them back as its own, so
   * a later launch takes them out of what it reported before it reads the
   * list again, and an entry the list no longer names goes away.
   */
  listed?: string[];
}

/**
 * What a restart asked to add to a session's launch line and what it asked to
 * take off. `add` holds arguments as the harness reads them: a flag that takes
 * a value comes as two entries, the flag and its value, or as one entry in the
 * `--flag=value` form. `remove` holds flags alone, or a flag and its value in
 * one entry, such as `--effort high`.
 */
export interface ArgChange {
  add?: string[];
  remove?: string[];
}

/** One change a restart made to a session's launch arguments, with who asked and when, as each model change is kept. */
export interface ArgChangeRecord {
  at: string;
  /** How the caller stood to the session: the session itself, the parent that holds it, or another session or a person at a command line. */
  by: 'self' | 'parent' | 'other';
  /** Who asked, as a reply and doctor name it. */
  who: string;
  add?: string[];
  remove?: string[];
}

/**
 * What Bellwether keeps about a session's own launch arguments, so every
 * later restart and resume launches the same line (issue #884). Written only
 * by `src/core/launch-args.ts`.
 */
export interface ArgPlan {
  /** The arguments the spawn or the resume was given, less each one another field of the record carries and the words a restart took off by name. */
  spawn?: string[];
  /** What restarts added. A flag appears once. */
  added?: string[];
  /** What restarts removed. A flag alone also hides that flag in `spawn`, and a flag with its value is already off `spawn` and `added`. */
  removed?: string[];
  /** Each change a restart made, oldest first. */
  changes?: ArgChangeRecord[];
}

export interface RestartInDoubt {
  host: string;
  /** The id the request carried, which the far side's kept answer names. */
  requestId: string;
  at: string;
  /** The pane and tab the child ran in there before the restart. */
  oldPane: string;
  oldTab?: string;
  /** How the connection ended. */
  error: string;
  /**
   * What the restart starts the child on, which the record takes once the
   * answer says it came back. `channels` is the channel plan this machine
   * decided for that launch, absent from a doubt an older daemon wrote.
   */
  launch: { route?: ChildRoute; harnessModel?: string; provider?: string; channels?: { plan?: ChannelPlan } };
  /** The launch arguments this machine decided for that launch, which cross as one line. Absent from a doubt an older daemon wrote. */
  argPlan?: ArgPlan;
}

/**
 * A move or a teleport under way, on the child record. Besides the window
 * that keeps the watcher, a restart and a resume off the child, it carries
 * what a daemon that starts after the crossing daemon stopped needs to finish
 * or undo it: which daemon runs it, how far it got, the files it wrote at the
 * destination, and where the child ran before.
 */
export interface Crossing {
  from: string;
  to: string;
  since: string;
  until: string;
  /** `move` or `teleport`. Absent on a mark written before 0.1.10. */
  verb?: 'move' | 'teleport';
  /** The daemon process that runs the crossing. Another daemon that finds the mark knows the crossing stopped with it. */
  daemon?: string;
  /** The last step the crossing finished. */
  stage?: 'checked' | 'copied' | 'verified' | 'stopped' | 'recopied' | 'launching' | 'started';
  /** Whether the child ran when the crossing began. */
  state?: 'live' | 'stopped';
  /** The files the copy wrote at the destination, and whether each was new there. */
  files?: { path: string; created: boolean }[];
  /** Where the child ran before, as its record said. */
  source?: { cwd?: string; paneId: string; tabId?: string; workspaceId?: string; session?: { kind: string; value: string }; transcript?: string; exitedAt?: string };
  /**
   * Where it resumes, and the session it resumes there once the copy names it.
   * From the step `launching` on, it also names the tab the crossing opened at
   * the destination, before the launch line goes into it, so a daemon that
   * finds the crossing interrupted can close a harness herdr has yet to report.
   */
  target?: { cwd: string; session?: { kind: string; value: string }; paneId?: string; tabId?: string };
  /** The session file on the source, which the crossing never changes. */
  sourceFile?: string;
  /** What becomes of the child's worktree claim, so a daemon that finishes or undoes the crossing asks no machine again. Absent on a mark from a daemon that predates the check. */
  claim?: CrossingClaim;
  reason?: string;
  by?: string;
}

/**
 * What a crossing decided about a child's `ownsWorktree` before it changed
 * anything (issue #939): whether the record claimed the place the child leaves,
 * whether it claims the destination, and why a claim did not cross.
 */
export interface CrossingClaim {
  left: boolean;
  kept: boolean;
  dropped?: string;
}

/** The stages a parent crossing passes, in order (issue #383). */
export type CrossStage = 'checked' | 'copied' | 'relayed' | 'stopped' | 'released' | 'taken' | 'started' | 'told' | 'committed';

/**
 * One file the list carries beside the parent record: the spool of reports the
 * children appended, the outbox of events with its read flags, or the peer
 * book of a child this parent freed. The bytes and the checksum travel with
 * it, so the destination can prove the copy it wrote.
 */
export interface CrossFile {
  /** Where it lives under the source's Bellwether home, relative to that home. */
  rel: string;
  role: 'spool' | 'outbox' | 'peer' | 'archive';
  /** Its mode, so a peer book stays 0600 on the destination. */
  mode: number;
  data: string;
  bytes: number;
  sha256: string;
}

/**
 * The list a parent crossing sends: everything the destination needs to serve
 * the tree, as the source holds it (issues #235, #383). The destination writes
 * the record with its own host and machine id, and verifies each file against
 * the bytes and the checksum here before it answers.
 */
export interface CrossList {
  schema: 1;
  parentId: string;
  record: ParentRecord;
  files: CrossFile[];
  /** The machines that run this tree's children, with the child ids on each. */
  machines: { host: string; ids: string[] }[];
}

/**
 * A crossing of a parent session: the stage its daemon wrote on the record, on
 * the machine that will serve the tree. `copied` means the destination holds a
 * verified list; `taken` means its record is the live one and it has started to
 * tell every child machine. A record whose mark is still there was interrupted,
 * and the next daemon finishes it (issue #383).
 */
export interface ParentCrossingMark {
  /** How far the crossing got, by the names in CrossStage. */
  stage: CrossStage;
  /** The machine the parent came from, and the one it goes to. */
  from: string;
  to?: string;
  /** That machine's id, which a hostname cannot stand in for (issue #309). */
  fromMachineId?: string;
  at: string;
  /** The daemon process that wrote this mark, so a later one knows it stopped part of the way. */
  daemon?: string;
  /** The machines that run this tree's children, and the child ids on each, so it can be told. */
  machines?: { host: string; ids: string[] }[];
}

/** A parent crossing that left the session running nowhere. `bellwether doctor` prints it until it runs again. */
export interface ParentCrossingFailure {
  at: string;
  from: string;
  to: string;
  /** The last stage the crossing finished. */
  stage: string;
  error: string;
  /** The session file on the source, intact. */
  sourceFile?: string;
  /** How to bring the session back. */
  reopen: string;
  /** True when a daemon stopped in the middle, rather than the crossing failing on its own. */
  interrupted?: boolean;
}

/** A teleport a child asked for itself, as the record keeps it while the child's turn ends. */
export interface TeleportRequestRecord {
  readonly at: string;
  readonly machine: string;
  readonly cwd?: string;
  readonly reason?: string;
  /** Cross though the session would leave a job or an uncommitted worktree behind, which the reply names. */
  readonly acceptLoss?: boolean;
  /** Lift the unsent-text refusal on the source pane of an adopted child, where the caller passed close_adopted: true (issue #858). It lasts the wait, so the crossing that fires lifts only that check. */
  readonly closeAdopted?: boolean;
  /**
   * Who asked: the child itself (`self`), or its parent (`parent`, issue #398).
   * The child's own service arms a `self` request, and the parent's a `parent`
   * one, so one request has one waiter.
   */
  readonly by?: 'self' | 'parent';
  /** The harness the parent asked the child to resume as, which is the child's own unless it says otherwise. */
  readonly kind?: string;
  /** The pi pair the child runs on at the destination, from `provider/model` to `provider/model`, when the pair its session uses is not offered there. */
  readonly modelMap?: Record<string, string>;
  /** What the request waits for: the child's pane to end its turn, until a bound. Written only by `src/core/requests.ts`. */
  readonly wait?: RestartWait;
  /** When the turn ended and the crossing took the request, which is when no cancel reaches it any more. Written only by `src/core/requests.ts`. */
  readonly takenAt?: string;
}

/**
 * What a parent is told about a teleport it asked for on a working child
 * (issue #398): the child landed, the bound passed, or the preflight refused
 * it when it would run. Written only by `src/core/requests.ts`, and cleared
 * once the watcher handed it to the parent.
 */
export interface TeleportTell {
  readonly at: string;
  /** The request's time, which the text names, so the parent knows which ask this answers. */
  readonly requestedAt: string;
  readonly text: string;
}

/**
 * A compaction a session asked for itself, or its parent asked for it, as
 * the record keeps it while the session's turn ends (agent_compact). Written
 * only by `src/core/requests.ts`.
 */
export interface CompactRequestRecord {
  readonly at: string;
  /**
   * Who asked: the session itself (`self`), or the parent of a child
   * (`parent`). One request has one waiter: a session waits on its own ask,
   * and the parent's service on the child's, wherever the child runs.
   */
  readonly by?: 'self' | 'parent';
  /** What the caller asked the compaction to keep, as `/compact <instructions>` takes it, or pi's compaction. */
  readonly instructions?: string;
  /** The nudge the session reads once it is compacted: the words, or false for none. Absent, the act sends the default sentence. */
  readonly nudge?: string | false;
  /** What the request waits for: the session's pane to end its turn, until a bound. */
  readonly wait?: RestartWait;
  /** When the turn ended and the act took the request. From here nothing asks the session to compact again: the act waits for its proof. */
  readonly takenAt?: string;
}

/**
 * What Bellwether knows of a compaction that gave up. `not-run`: nothing asked
 * the session to compact, or its harness said it could not. `unknown`: the
 * session was asked, or the request to its machine went out, and no proof came
 * back either way, so the session may have compacted.
 */
export type CompactOutcome = 'not-run' | 'unknown';

/** Why a compaction gave up, as the record keeps it. Written only by `src/core/requests.ts`. */
export interface CompactStall extends RestartStall {
  /** Absent on a record an older daemon wrote, which told every one as not run. Read it through `compactEnding` in requests.ts. */
  outcome?: CompactOutcome;
}

/** How a compaction its parent asked for on a child ended, until the watcher told the parent. Written only by `src/core/requests.ts`. */
export interface CompactTell extends TeleportTell {}

/** A crossing that left the child running nowhere (issue #226). */
export interface CrossingFailure {
  at: string;
  verb: 'move' | 'teleport';
  from: string;
  to: string;
  /** The last step the crossing finished. */
  stage: string;
  error: string;
  /** The session file on the source, intact. */
  sourceFile?: string;
  /** How to bring the child back. */
  reopen: string;
  /** True when a daemon stopped in the middle of the crossing, rather than the crossing failing on its own. */
  interrupted?: boolean;
  /** Set once the parent has received the event about it. */
  told?: boolean;
}

/** A session a restart brought back without its Bellwether channel (issue #860). */
export interface ChannelMissing {
  at: string;
  /** The pane the restart started the session in. */
  pane: string;
  /** The server Claude Code lists as failed, or Bellwether's plugin server when the transcript lists none. */
  server: string;
  /** Why, from Claude Code's transcript, or the wait that ran out. */
  error: string;
  /** When Claude Code would try that server again at a start, for a skip its failure cache caused. */
  clearAt?: string;
}

export interface RestartFailure {
  at: string;
  /** The pane the session last ran in. */
  oldPane: string;
  /**
   * What became of that pane: closed with its harness, or still open with
   * something else in the foreground. A restart that left it open says so,
   * because a person can see that pane (issue #516).
   */
  pane?: 'open' | 'closed';
  /** The pane where the harness of a failed start may still run: the one the start kept, or the new one its undo left open (issue #1024). */
  readonly mayStillRun?: string;
  /** The workspace that pane was in. */
  workspaceId?: string;
  session: string;
  error: string;
  /** How to bring the session back: the command and its directory for a session, the agent_spawn resume for a child. */
  reopen: string;
  /** Set once the parent has received the event about it. */
  told?: boolean;
  /** Set when `agent_spawn` with `resume` failed, or a consultation that goes through it, so no reader calls it a restart. */
  start?: true;
}

/**
 * A self-restart waiting for its session's turn to end. A busy session may
 * never end one, so the wait gives up at `until` (issue #188).
 */
export interface RestartWait {
  /** When the wait gives up, or once the act took the request, when the act must have answered. Written only by `src/core/requests.ts`. */
  readonly until: string;
  /** The pane whose turn it waits on. */
  readonly paneId: string;
  /** The status herdr last reported for that pane, and since when. */
  readonly status?: string;
  readonly statusSince?: string;
  /** When the act took the request, once the turn ended. */
  readonly acting?: string;
}

/** A self-restart that gave up because its session never ended a turn in time. */
export interface RestartStall {
  at: string;
  /** When the request that gave up was made, and the pane it waited on (issue #220). */
  requestedAt?: string;
  paneId?: string;
  /** What held it: the live turn, the messages that reached the session, its working children. */
  reason: string;
  /** The harness started and its session has not said hello, so the restart is not done. A later hello completes it. */
  unconnected?: true;
  /** The parent has been told of an unconnected restart. */
  told?: true;
}
/** What the parent is told about a child. */
/**
 * What a `peer-message` line carries when it is no message between peers: a
 * request to link, or the answer to one (issue #836). Neither side is the
 * other's peer yet, so its notice gives no address to reply to.
 */
export type PeerAbout = 'link-request' | 'link-answer';

/** `peer-message` is no child's event: a message from a peer the session holds an address for (issue #262). */
/** `mute` says a live child holds no connection that offers parent_report, so its silence is not a child with nothing to say (issue #552). */
export type ChildEventKind = 'report' | 'idle' | 'blocked' | 'stuck' | 'inactive' | 'exited' | 'peer-message' | 'given' | 'resumed' | 'schedule' | 'mute' | 'workflow' | 'unreachable' | 'reachable';

/** The three things a child can report through parent_report. */
export type ReportStatus = 'done' | 'needs-input' | 'progress';

/**
 * Which path sent a report: the child's own `parent_report` tool, or the
 * `bellwether report` command from its shell. The two are separate
 * capabilities, so a parent can tell whether the tool reached the session.
 */
export type ReportVia = 'tool' | 'shell';

/**
 * The harnesses a session's adapter says hello as. A child's harness is any
 * name in the harness registry. A pest session says hello as itself, through
 * the child server its MCP client starts (docs/pest.md).
 */
export type Harness = 'pi' | 'claude-code' | 'opencode' | 'pest';

/**
 * The harness session herdr reports for a pane: `kind` is `id` for Claude Code,
 * whose value `claude --resume` takes, and `path` for Pi, whose value is the
 * session file.
 */
/** One brief a child was started on. See `src/core/brief-history.ts`. */
export interface ChildBrief {
  /** 1 for the spawn's brief, then one more for each resume that brought a prompt. */
  n: number;
  /** The file on this machine that holds what the child was given at that start. */
  file: string;
  /** When the file was written. A report after this proves the child read it. */
  at: string;
  /** The pane that started on it. A finished turn in that pane proves the child read it. */
  paneId?: string;
  /** The earlier briefs this one repeats, because the record could not prove the child read them. */
  carries?: number[];
  /** How the brief reached the harness, once the start handed it over. A start that failed leaves it out. Written only by `src/core/delivery.ts`. */
  readonly delivery?: BriefDelivery;
}

/**
 * How a brief reached its child (issue #162). `session` is a message the
 * child's own Bellwether adapter received, the same path agent_send takes,
 * and that its model then took (issue #176): the adapter's receipt proves the
 * transport, and the reader is proven by the adapter's read receipt together
 * with a turn herdr reports.
 * `keystrokes` is the fallback, typed into the pane, with the reason the
 * session path was not taken. `launch` is the first prompt on the launch line
 * of a harness that takes no message in its session and whose own store
 * confirmed that prompt.
 */
export interface BriefDelivery {
  readonly path: 'session' | 'keystrokes' | 'launch';
  /** For the session path: the adapter that received it, `claude-channel` or `pi-message`. */
  readonly via?: string;
  /** For the session path: when the adapter received the message that carried it. Transport, not reading. */
  readonly receivedAt?: string;
  /** For the session path: why the adapter's receipt is missing, when its session had not answered within the bound. Nothing was typed. */
  readonly unanswered?: string;
  /**
   * For the session path: why the brief waited on the record instead of being
   * typed, when its harness has a session path and no session had connected
   * yet (issue #459). The session is offered the brief when it connects.
   */
  readonly held?: string;
  /** For the session path: when the adapter reported the model read it. */
  readonly readAt?: string;
  /** For the session path: when the model took it, the later of its read receipt and its first turn. */
  readonly takenAt?: string;
  /** For the session path: `turn` once the adapter's read receipt and a `working` status both came for one copy. Before 0.1.10, either fact alone settled it: `turn` for the status, `read` for the receipt. A read with no turn leaves it out and keeps `readAt` (issue #246). */
  readonly takenBy?: 'turn' | 'read';
  /** The message that carried the first copy, when no read came for it and the brief went again. */
  readonly resentFrom?: string;
  /** The message whose read settled the brief, when it is not `message`: the first copy's read arrived after the second copy went out (issue #246). */
  readonly readFrom?: string;
  /** For keystrokes and launch: why the brief did not go into the session. */
  readonly reason?: string;
  /** The message under `messages` that carried it, for the session path and keystrokes. */
  readonly message?: string;
  readonly at: string;
}

export interface ChildSession {
  kind: string;
  value: string;
}

/**
 * How a child was launched through a route: a launcher wrapper from this
 * machine's routes file. A child with no route started bare. The key file is
 * kept by path only, never by contents, so a person debugging routing can see
 * that two children ran under different keys.
 */
export interface ChildRoute {
  /** The route's name in the routes file. */
  name: string;
  /** The tier the launcher got. */
  tier?: string;
  /** The absolute path of the key file the launcher ran under. */
  keyFile?: string;
  /** The launcher's program name, kept when a gateway plugin claims it (issue #813). */
  launcher?: string;
}

/**
 * One child of a parent session. The record is written before herdr creates
 * anything, so a crash still leaves a trace of what was asked for.
 */
export interface ChildRecord {
  id: string;
  /** The name the parent gave the child. Tools address the child by it. */
  name: string;
  /**
   * The name herdr reports for the agent, when the harness chose another one,
   * as a pi naming extension does. A tool call may use it too, unless two
   * children answer to it.
   */
  readonly agentName?: string;
  /**
   * The provider and model a pi child runs on, and where the pair came from:
   * the spawn's caller, the parent session, or the child's own session file
   * when neither named one and pi chose its default.
   */
  /**
   * `saved` is pi's saved default, which the spawn passed as flags when the
   * parent's pair was unknown (issue #189). `setting` names the file it came
   * from, and `over` names what pi would have taken on its own, when that differs.
   */
  model?: ModelPair & { source: 'caller' | 'parent' | 'session' | 'saved'; setting?: string; over?: string };
  /** The route the child was launched through, or absent for a bare start. A restart or resume that changes route rewrites it. */
  route?: ChildRoute;
  /** The gateway its adapter reported when this session adopted it (issue #813). Written only by `src/core/incarnation.ts`. */
  readonly gateway?: GatewayReport;
  /**
   * The model this child's last bare restart or resume named, because a harness resumes a
   * session on the model its own file saved unless its launch says otherwise.
   * A restart or resume whose record names no route replays it. A local
   * child's restart that passes no `via` refuses when the model is one of a
   * route's tiers. Written by `recordLaunch` in
   * `src/core/spawn.ts`, and put back by a resume that fails.
   */
  bareModel?: string;
  /**
   * The channel entries a Claude Code child's own session reported at its
   * hello, in the loading form the restart rebuilds. They are the session's,
   * not Bellwether's, so an adopted child's restart carries them back. Written
   * by the daemon from the hello.
   */
  channels?: string[];
  /**
   * What Bellwether itself decided about this child's channels, beside what
   * its session reported: the entries a restart added or removed, and the
   * entries of the user's channel list the last launch carried only because
   * the list named them (issue #561). Written by the launch that started the
   * child, through `src/core/channels.ts`.
   */
  channelPlan?: ChannelPlan;
  /**
   * The arguments of the harness process as the session's adapter read them
   * at its hello, which say what the session runs with now. Written by the
   * daemon from the hello; an adapter that reports none leaves it unset.
   */
  argv?: string[];
  /** What the spawn gave and what restarts added or removed, so every later launch names the same arguments (issue #884). */
  argPlan?: ArgPlan;
  /**
   * The last turn that ended on a provider or authentication error, as the
   * child's transcript recorded it. A later turn that finished leaves the
   * record as it is: this says what went wrong last, not what runs now.
   */
  readonly turnFailed?: TurnError;
  /**
   * The id of the tool call the last stuck event named, so one call that stays
   * open is told once, across a daemon that starts again (issue #693). A call
   * id names one call of one run, so a later run's calls never match it.
   */
  readonly stuckCall?: string;
  /**
   * The pane in which the child's own machine judges its turns and sends each
   * verdict (issue #693). While it names the child's pane, the parent's
   * watcher offers no stuck, inactive or idle event of its own for the child.
   */
  readonly judgedFar?: { paneId: string; since: string; after?: number; epoch?: number; covers?: ('blocked' | 'exited')[] };
  /**
   * The highest epoch the child's own machine handed judging back in (issue
   * #693). An announcement from that epoch or an earlier one, which can cross
   * after the hand-back, takes nothing back.
   */
  readonly farReleased?: number;
  /** The herdr agent kind, which names the child's entry in the harness registry. */
  kind: string;
  /** The harness's name from its registry entry, such as `claude-code`. A record written before the registry knew its kind says `other`. */
  harness: string;
  /**
   * The OpenCode store an OpenCode child's session lives in. The spawn passes
   * the same path to the child as OPENCODE_DB, so both sides read one file.
   */
  store?: string;
  readonly paneId: string;
  readonly tabId?: string;
  /** The herdr workspace that holds the child's tab, on the child's machine. */
  readonly workspaceId?: string;
  /** That workspace's label, when the spawn knew it. */
  readonly workspaceLabel?: string;
  /**
   * Set when Bellwether created the workspace for this child, with
   * `workspace: "new"`. Only such a workspace is ever closed, and only once
   * it holds no tab.
   */
  readonly ownsWorkspace?: boolean;
  /**
   * The herdr server the child runs on: `local` for this machine's, or the
   * label of a saved herdr machine. Pane ids are scoped to one server, so
   * every herdr call for the child goes to this host, and a resume goes back
   * to it.
   */
  readonly host: string;
  /**
   * The herdr the child's pane lives in, recorded at its start and never
   * resolved again (issue #504): the socket on this machine, the session name
   * on a far one. A holder's live children on one machine all name the same
   * one (src/core/herdr-link.ts). A record from before 0.1.36 has none.
   */
  readonly paneHerdr?: string;
  /**
   * How the child first came under this parent. An older record means spawn.
   * It stays as provenance: how the parent holds the child now is
   * `heldByAdoption` in src/core/authority.ts, which also reads `launchedAt`.
   * Written only by src/core/authority.ts (issue #279).
   */
  readonly origin?: 'spawn' | 'adopt' | 'resume';
  /**
   * When Bellwether last started this child's harness in a tab it opened, as
   * a resume does. An adopted child with this set is held as one Bellwether
   * started, until its session comes back under an adoption (issue #256).
   */
  readonly launchedAt?: string;
  /** When the child was last brought back by a spawn with a resume target. */
  readonly resumedAt?: string;
  readonly cwd?: string;
  readonly startedAt: string;
  /** The last status herdr reported for the pane. */
  readonly lastStatus: AgentStatus;
  /** Set when the status last changed, for the settle time. */
  readonly statusChangedAt: string;
  /** herdr's completion_seq for the last finished turn. */
  readonly completionSeq?: number;
  /**
   * The pane whose herdr gave `completionSeq`. herdr numbers each pane's turns
   * on its own, so a number from an earlier pane says nothing about the pane
   * the child runs in after a restart, resume, move or teleport (issue #271).
   * A record without it holds a number from the pane its `turnNotified` names.
   */
  readonly completionPane?: string;
  /** The child's transcript file, when its harness keeps one. Kept after exit. */
  readonly transcript?: string;
  /**
   * The handle the session signs with, read only from the identity line its
   * harness injects at the start of its transcript (issue #798). Absent when
   * the transcript is missing, unreadable or carries no such line. Written
   * only by `src/core/turn.ts`.
   */
  readonly handle?: string;
  /**
   * Why a child on this machine has no transcript yet, such as a Claude Code
   * session that has not had its first turn. Cleared once the file is found.
   */
  readonly transcriptMissing?: string;
  /**
   * Which server gives a Claude Code child its Bellwether tools, and each
   * other Bellwether server its environment held that the spawn kept out.
   * Written at each start, so a resume or restart says what that start chose.
   */
  readonly toolSource?: ToolSource;
  /**
   * The harness session, recorded as soon as herdr reports it and kept after
   * the child exits, so a retired child can still be resumed.
   */
  readonly session?: ChildSession;
  /** herdr's state_change_seq for the newest status Bellwether has read. */
  readonly stateChangeSeq?: number;
  /** How many Bellwether generations deep this child is. */
  depth: number;
  /**
   * The child's ceiling: the deepest generation its own descendants may sit
   * at, so it spawns only while its depth plus one is at most this. Set by
   * the spawn and raised by a depth grant. A record from before ceilings
   * were kept has none, and counts as the default.
   */
  maxDepth?: number;
  /** Every depth request the child made, open or settled. */
  depthRequests?: DepthRequest[];
  /** Every raise of the ceiling: who granted it, when, how far and why. */
  depthGrants?: DepthGrant[];
  /**
   * Each grant to a child on another machine that its machine has not
   * confirmed yet (issue #610). The grant goes here before it is sent, the
   * relay link sends it again each time it comes up, and the answer moves it
   * to `depthGrants`. `src/core/requests.ts` writes it.
   */
  readonly depthFarGrants?: readonly FarDepthGrant[];
  /**
   * Each brief the child was started on, oldest first: the spawn's prompt,
   * then each resume's. Every one has its own file on this machine, so no
   * resume writes over a brief the child may not have read. A record written
   * before this field has none, and its spawn's brief, if still on disk, is
   * `prompts/<child id>.md`. Added without a protocol bump: only the daemon
   * reads it.
   */
  readonly briefs?: ChildBrief[];
  /** The newest messages a parent sent the child, with the path each took. Written only by `src/core/delivery.ts`. */
  readonly messages?: ChildMessage[];
  /**
   * The secrets this child asked for or a parent sealed for it, with the
   * ciphertext and the path the plaintext went to on the child's machine, and
   * never the value itself. Written only by `src/core/secrets.ts`.
   */
  readonly secrets?: SecretLedger;
  /** The last report the child sent, when, and the path it took. */
  lastReport?: { status: ReportStatus; text: string; at: string; seq: number; via?: ReportVia; toolOffered?: boolean };
  /**
   * Why an adopted child's session held no Bellwether adapter when the parent
   * took it, so the record says the child cannot call `parent_report` yet. It
   * goes when an adapter says hello from the pane, or when the child reports
   * (issue #149).
   */
  noAdapter?: {
    at: string;
    reason: string;
    /**
     * How the session gains an adapter at its next start (issue #149): the
     * line the person starts it with in its pane, which keeps the child and
     * its pane, or why Bellwether has no such line.
     */
    nextStart?: { line?: string; gap?: string };
  };
  /**
   * Set when a final report arrives while its turn still runs, and cleared
   * when that turn ends, so a child that reported does not also produce an
   * idle event for the same turn.
   */
  readonly reportPending?: boolean;
  /**
   * Set when this run of a live child holds no connection to its machine's
   * daemon that offers parent_report, and its parent was told (issue #552).
   * A hello that offers the tool clears it, and so does every start. Written
   * only by `src/core/incarnation.ts`.
   */
  readonly mute?: ChildMute;
  /**
   * Set when this run's Bellwether channel drops its messages: the adapter
   * received two copies of the brief, the model read neither, and a typed
   * copy started a turn (issue #837). A message to the child is then typed
   * through the pane gate with `why` as its reason, never pushed into a
   * channel that drops it. Every start clears it. Written only by
   * `src/core/incarnation.ts`.
   */
  readonly deaf?: ChildDeaf;
  /**
   * The newest turn the parent heard about, by a report or an idle event, and
   * the pane that ran it. The watcher compares each finished turn against it
   * rather than against herdr's current answer, so a status herdr repeats, a
   * snapshot that reads the same turn again, or a watcher that starts again
   * raises no second event. `seq` is herdr's completion_seq, or the watcher's
   * own count of turns ends for a pane herdr does not number.
   */
  readonly turnNotified?: { paneId: string; seq: number };
  /**
   * Set when the child runs in a pane where the parent has heard of no turn
   * yet, after a restart, resume, move or teleport gave it that pane (issue
   * #271). The parent heard every turn of the earlier panes, so the resumed
   * session's first settled screen is not a turn, and neither is a number
   * herdr shows there before the child works. `seq` is the number herdr showed
   * then, and `worked` says the child has since worked in this pane, so its
   * next ready status ends a turn. The field goes once a turn in this pane is
   * notified, which `turnNotified` then names. It never proves a brief read.
   */
  readonly turnBaseline?: { paneId: string; seq?: number; worked?: true };
  /** The last time the child's transcript or screen moved. */
  readonly lastBusyAt: string;
  /**
   * The dialog the child waits on while one is open, which herdr can report
   * as idle. `pi` comes from the child's own pi extension, on pi's
   * ui_prompt_start and ui_prompt_end events, `claude-code` from the
   * Notification hook in a Claude Code child's own settings, and `screen` from
   * the check the watcher makes before an idle event. A screen prompt clears on
   * herdr's next status, and a pi prompt clears when pi says it closed. Claude
   * Code sends no notice when a dialog closes, so a hook prompt clears when
   * herdr reports the child working, or leaving blocked.
   */
  prompt?: ChildPrompt;
  /**
   * Each dialog Bellwether answered for the child, oldest first. Only a child
   * Bellwether started gets an answer: an adopted child's dialogs reach the
   * parent as blocked.
   */
  decisions?: DialogDecision[];
  /**
   * The paths this child reads beside its working directory and the
   * Bellwether home, as its spawn or a restart named them in `reads`. Its
   * launch settings list them, and a resume or restart keeps them.
   */
  reads?: string[];
  /** This child's own stuck threshold, when its spawn set one. */
  stuckMs?: number;
  /**
   * Set while the spawn answers the harness's startup dialogs, so the watcher
   * does not report a blocked child the spawn is about to unblock. A time
   * rather than a flag, so a daemon that stops mid-spawn cannot silence the
   * child for good.
   */
  readonly startingUntil?: string;
  /**
   * Set while a restart closes the pane and tab the record still names, so the
   * watcher reads that close as part of the restart rather than as the child
   * exiting (issue #211). The record keeps naming the old pane until herdr
   * has closed it. A time rather than a flag: a daemon that stops mid-close
   * leaves a record the watcher checks against herdr once the time passes.
   */
  readonly closing?: { pane: string; tab?: string; until: string };
  /**
   * Set when a restart of a child on another machine sent its request and the
   * connection ended before the answer came back (issue #211). The far side
   * may have closed the old pane and started the session in a new one, so
   * the record claims neither. The far daemon keeps its answer in the relay
   * outbox, and this daemon takes it from there when the connection returns.
   */
  readonly restartInDoubt?: RestartInDoubt;
  /** This child's inactivity threshold in milliseconds. Set at spawn; the default when absent. */
  inactiveMs?: number;
  /** The quiet period whose inactive event already went out, as an ISO time. Survives a restart. */
  readonly inactiveNotifiedFor?: string;
  /**
   * How many inactivity notices the quiet period above has sent. Each notice
   * doubles the wait for the next, and a daemon that starts again goes on
   * from this count rather than sending the first notice over (issue #636).
   */
  readonly inactiveNotices?: number;
  /** The clock the notices of that quiet period count from: the last activity, or a command the child is inside. */
  readonly inactiveKind?: 'activity' | 'call';
  /**
   * Set when the child asked to be restarted, and cleared once the daemon has
   * restarted it. The deferral is on the record, not in a timer, so a daemon
   * that stops mid-wait finishes it on its next start.
   */
  readonly restartRequestedAt?: string;
  /**
   * What a requested restart changes about the route: `via` names a route, or
   * `none` to leave one, with the tier or model, key file and pi provider.
   * Absent, the restart keeps the route on the record. It sits on the record
   * with the request, so a daemon that stops mid-wait keeps it.
   */
  readonly restartRoute?: { via?: string; model?: string; keyFile?: string; provider?: string; reads?: string[]; channels?: ChannelChange; args?: ArgChange };
  /**
   * The nudge a requested restart sends the session once it comes back: the
   * words, or false when the caller turned the nudge off. Absent, the act
   * sends the default sentence. It sits on the record with the request, so a
   * daemon that arms the request again sends what the caller asked for.
   * Written only by `src/core/requests.ts`.
   */
  readonly restartNudge?: string | false;
  /** When the daemon last restarted the child in a new tab, on the same session. */
  readonly restartedAt?: string;
  /** Set when a restart closed the child's pane and could not start it again (issue #185). A later restart or resume clears it. */
  readonly restartFailed?: RestartFailure;
  /** What a pending self-restart waits for, while `restartRequestedAt` is set (issue #188). */
  readonly restartWait?: RestartWait;
  /** Why the last self-restart gave up without acting, until the next request (issue #188). */
  readonly restartStalled?: RestartStall;
  /**
   * The receipt of the last restart a child on another machine asked its
   * parent's daemon for (issue #880), kept after the request ends so a second
   * delivery of the same request is taken once. Written only by
   * `src/core/requests.ts`.
   */
  readonly restartReceipt?: string;
  /**
   * Set while agent_move carries the child to another machine. The watcher
   * ignores the close of the child's old pane while it is set, so the parent
   * hears no exit for a child that is only changing machines. A time rather
   * than a flag, so a daemon that stops mid-move cannot silence the child for
   * good.
   */
  readonly moving?: Crossing;
  /**
   * Set when a move or a teleport stopped the child and could not start it on
   * either machine, or when a crossing that a stopped daemon left half done
   * could not be undone. A later resume clears it.
   */
  readonly crossingFailed?: CrossingFailure;
  /**
   * A teleport that waits for the child's turn to end (issue #226): its own,
   * or one its parent asked for on a working child (issue #398).
   */
  readonly teleportRequest?: TeleportRequestRecord;
  /** Why the last teleport that waited for the child's turn did not run, until its next request. */
  readonly teleportStalled?: RestartStall & { machine?: string };
  /** How the last teleport its parent asked for ended, until the watcher told the parent (issue #398). */
  readonly teleportTell?: TeleportTell;
  /** A compaction that waits for this child's turn to end: its own, or its parent's. Written only by `src/core/requests.ts`. */
  readonly compactRequest?: CompactRequestRecord;
  /** Why the last compaction this child asked for, or its parent asked for it, did not run or has an unknown result, until the next request. Written only by `src/core/requests.ts`. */
  readonly compactStalled?: CompactStall;
  /** When the daemon last proved this child's session compacted. Written only by `src/core/requests.ts`. */
  readonly compactedAt?: string;
  /** The receipt of the last compaction this child asked for from another machine, kept after it ends so a second delivery is taken once. Written only by `src/core/requests.ts`. */
  readonly compactReceipt?: string;
  /** How the last compaction its parent asked for ended, until the watcher told the parent. Written only by `src/core/requests.ts`. */
  readonly compactTell?: CompactTell;
  /**
   * The place the child last moved away from: the newest entry of
   * `departures`. A daemon from before issue #241 reads only this field, so
   * every daemon that writes the list writes it too.
   */
  movedFrom?: Departure;
  /**
   * Every place the child left by a move or a teleport, oldest first, one
   * entry per place (issue #241). The parent's daemon drains each machine in
   * it once after the child left, and retires each worktree in it that sits on
   * its own machine. A retired worktree leaves the list, and so does a place
   * the child comes back to. Read it with `departuresOf`, which also counts a
   * `movedFrom` an older daemon wrote.
   */
  departures?: Departure[];
  /** Each teleport of this child, newest last (issue #226): where from and to, who asked, how the notice arrived, and the proof it runs. */
  teleports?: TeleportEntry[];
  /**
   * Each time a teleport ran this child on a model other than the one its
   * session used, oldest first: the pair it ran on, the pair it ran on there,
   * when and by whom. A record that keeps no entry says the child still runs
   * on the pair it started with. A later restart or resume of the mapped
   * child does not clear it, because the substitution is still what happened.
   */
  modelChanges?: ModelSubstitution[];
  /** Set once the child is gone, so its events stop. */
  readonly exitedAt?: string;
  readonly exitCode?: number;
  /** How the pane the child last ran in ended, for agent_list (issue #187). It counts only while `exitedAt` is set. */
  readonly paneEnd?: PaneEnd;
  /**
   * When herdr first saw the harness run in the child's pane: a detected
   * agent, or a status other than unknown. A child without it after its start
   * window is checked once, to tell a harness that died at once from one that
   * is still loading.
   */
  readonly harnessSeenAt?: string;
  /**
   * How the child's harness ended, when its pane outlived it: `before-start`
   * for one that ended before it reported anything, so it never ran its task,
   * and `in-pane` for one that ended later. Either way the tab stays open on
   * the shell that ran it.
   */
  readonly harnessEnded?: 'before-start' | 'in-pane';
  /**
   * Set when herdr closed the tab of a child whose harness had already ended
   * in it. herdr can name one close twice, as `pane_closed` and `tab_closed`,
   * so the watcher releases the workspace and starts retirement for the first
   * and ignores the second. Cleared with `harnessEnded` when the child comes
   * back.
   */
  readonly tabClosedAt?: string;
  /**
   * For an adopted child whose harness ended and left its pane open: when.
   * The watcher keeps watching that pane, and a harness that comes back there
   * under the same session is the same child again, under the same id (issue
   * #191). Cleared when it comes back, when the pane closes, or when another
   * session takes the pane.
   */
  readonly awaitsResume?: string;
  /**
   * The child's machine answered that it holds no record of this child, while
   * this registry still does, and the record could not be restored there
   * (issue #219). Messages to it are typed until then. Cleared once that
   * machine holds it again. `contested` says that machine holds the pane for
   * someone else, another parent or this parent under another child id, so
   * the two sources of authority disagree and every act on the child is
   * refused until they agree (issue #279). Written only by src/core/authority.ts.
   */
  readonly farRecordLost?: { at: string; host: string; reason: string; contested?: true };
  /**
   * An adoption on another machine whose answer the relay lost, so the parent
   * does not know whether that machine recorded the claim (issue #211, item 6).
   * The watcher holds the child's events and asks that machine again, and
   * clears this once it answers.
   */
  readonly adoptInDoubt?: { at: string; host: string; reason: string };
  /**
   * For a child held by adoption on another machine: the relay came back,
   * and the pane's machine could not confirm the claim this parent holds
   * there (issue #257). The watcher asks again, and doctor names it until
   * that machine answers.
   */
  readonly claimUnconfirmed?: { at: string; host: string; reason: string };
  /**
   * For a child that ran on another machine: its exit's `relay-cleanup`
   * failed there, so its claim or its files stay (issue #258). The watcher
   * tries again until `until`, and each time the relay to that machine comes
   * up. `expiredAt` says the tick stopped trying, and doctor names what stays.
   */
  cleanupPending?: { at: string; host: string; reason: string; until: string; expiredAt?: string };
  /**
   * For an adopted child that exited: the child id that now stands for its
   * session, because the machine that runs it holds the session under that id
   * rather than this one (issue #191). Written only by src/core/authority.ts.
   */
  readonly replacedBy?: string;
  /**
   * The spawn's claim that the worktree holding `cwd` is the child's: the
   * parent made it for this child, and retirement removes it with the branch
   * once the child is gone (issues #341, #328). A record without it, written
   * by a spawn that said nothing, keeps that directory: it existed before the
   * child did, so it may be another session's worktree or the shared main
   * checkout. Written only by src/core/retire.ts, from the spawn's
   * `owns_worktree`.
   */
  readonly ownsWorktree?: boolean;
  /**
   * Set when the child asked to be retired, or its parent stopped it. The daemon cleans up once herdr
   * reports the pane gone. Every retirement field is optional, so an older
   * record loads unchanged.
   */
  readonly retireRequestedAt?: string;
  /** What the child asked to have removed, as the daemon read it while the child was alive. */
  readonly retireIntent?: RetireIntent;
  /** How far the cleanup got, so a daemon restarted part of the way through skips what is done. */
  readonly retireStage?: 'worktree-removed' | 'branch-deleted';
  /** When the cleanup finished, whichever way. */
  readonly retiredAt?: string;
  /**
   * `removed` only when nothing the record knows of stays in place. `partial`
   * when a worktree was removed but another one stays: one the child left
   * here that failed its proofs, or one on another machine whose daemon
   * refused it or has not answered (issues #273, #242). `refused` when
   * nothing was removed.
   */
  readonly retireOutcome?: 'removed' | 'partial' | 'refused';
  /** For a refusal: the condition that failed, and what a person would do about it. For a partial retirement: what stays. */
  readonly retireReason?: string;
  /**
   * For a removal: the proof that the work exists elsewhere, such as the
   * default branch containing it. Optional and additive: an older record
   * loads unchanged, and an older daemon ignores it.
   */
  readonly retireProof?: string;
  /**
   * What the session's retirement did with the children it held: freed them,
   * or handed them to another parent. A retirement is refused without it when
   * there are children, so a record that retires with children always names
   * where they went. Written only by `src/core/disposition.ts`.
   */
  readonly childrenDisposition?: ChildrenDisposition;
  /**
   * The session this child was given to a moment ago, while the move runs
   * (issue #600). A report for the child that arrives in that window follows
   * the mark instead of staying with the record that is leaving, so the child
   * has a parent that takes its reports at every instant. A daemon that stops
   * mid-move leaves the mark, and the next give overwrites it. Written only by
   * `src/core/give.ts`.
   */
  readonly givingTo?: GivingTo;
  /**
   * Each give that moved this child to another session, newest last (issue
   * #600): which registry it left and which took it, who asked, when and why.
   * A return reads the newest entry to learn the session that gave it, and a
   * session that did not give it has nothing to return it by. Written only by
   * `src/core/give.ts`.
   */
  readonly gifts?: GiftEntry[];
  /**
   * The head a retirement removed with the worktree: its SHA, its branch and
   * the pull request whose head it was, when one was. A resume on request
   * rebuilds the worktree from it (docs/design/watch-plugins.md). Optional and
   * additive: a record without it resumes only where its directory remains.
   */
  readonly retireHead?: { readonly sha: string; readonly branch: string; readonly pr?: number };
}

/** The session a child is being given to, while the move runs (issue #600). */
export interface GivingTo {
  /** The recipient's registry id on this machine. */
  to: string;
  /** The session that gives it, whose registry holds the child until the move finishes. */
  from: string;
  at: string;
  /** True when the child's machine had not answered the relay when this machine wrote the move. */
  inDoubt?: true;
}

/** One give that moved a child to another session (issue #600). */
export interface GiftEntry {
  /** The registry the child left. */
  from: string;
  /** The name that session goes by, for the words of a return. */
  fromName: string;
  /** The registry that took it. */
  to: string;
  toName: string;
  at: string;
  reason?: string;
  /** Set when the recipient handed it back, and who asked for that. */
  returnedAt?: string;
}

/**
 * What a retirement did with the children its session held. A retirement names
 * one of two: the children were freed, or they moved to another parent's
 * registry. Written only by `src/core/disposition.ts`.
 */
export type ChildrenDisposition =
  | { kind: 'freed'; at: string; childIds: readonly string[] }
  | { kind: 'adopted'; to: string; toName: string; at: string; childIds: readonly string[] };

/**
 * A child's request for a deeper ceiling, kept on its record in its parent's
 * registry. A request the parent could not grant from its own ceiling goes on
 * to the grandparent as a request of its own, which names this one in
 * `onBehalfOf`, so the answer settles both.
 */
export interface DepthRequest {
  id: string;
  /** How many generations below the child it asked for. */
  levels: number;
  /** The ceiling asked for: the child's depth plus levels. */
  ceiling: number;
  /** The child's sentence naming the work that needs the levels. */
  reason: string;
  at: string;
  state: 'pending' | 'forwarded' | 'granted' | 'refused';
  /** For a forwarded request, the id of the request it became upstream. */
  forwardedAs?: string;
  /** For a request made on a child's behalf: where that child's own request waits. */
  onBehalfOf?: { parentId: string; childId: string; requestId: string; name: string };
  /**
   * For a request a child on another machine forwarded for its own child
   * there (issue #843): the machine, and the child it speaks for. That
   * child's own request waits on that machine, so the answer crosses back.
   */
  forwardedFrom?: { host: string; name: string; depth: number };
  decidedAt?: string;
  decidedBy?: string;
  /** For a refusal, what the child was told. */
  refusal?: string;
}

/**
 * A depth grant to a child on another machine, saved on the child's record
 * before it is sent there (issue #610). It stays until that machine answers,
 * and the request id makes the write there happen once however often it goes.
 */
export interface FarDepthGrant {
  requestId: string;
  /** The machine the child runs on, as its record names it. */
  host: string;
  /** The ceiling granted: the child's depth plus the levels. */
  ceiling: number;
  levels: number;
  by: string;
  reason?: string;
  /**
   * Set when the answer is a refusal of a request the child forwarded for its
   * own child there (issue #843): the sentence that child reads. The ceiling
   * is then the one the child already has, so it raises nothing there.
   */
  refusal?: string;
  savedAt: string;
}

/** A depth request a child on another machine made there, on its way to the daemon that holds its record (issue #610). */
export interface FarDepthRequest {
  /** The id the child heard, which its record here keeps. */
  request: string;
  levels: number;
  /** The ceiling asked for: the child's depth plus levels. */
  ceiling: number;
  reason: string;
  /**
   * Set when the child forwards a request from its own child there, which it
   * cannot grant (issue #843): that child's name, depth and reason, for the
   * report the parent reads.
   */
  onBehalfOf?: { name: string; depth: number; reason: string };
}

/**
 * One message a parent sent a child, and how it got there. `src/core/delivery.ts`
 * writes every field that says what became of it, and names its phase. `session` means
 * the child's own Bellwether server or extension put it in the session as a
 * message; `keystrokes` means herdr typed it into the child's pane.
 */
export interface ChildMessage {
  id: string;
  at: string;
  path: 'session' | 'keystrokes';
  /** For the session path: the adapter that carried it, `claude-channel` or `pi-message`. */
  readonly via?: string;
  /** For keystrokes: why the session path was not taken. */
  reason?: string;
  /** For the session path: when the adapter reported that the message entered the model's conversation. */
  readonly readAt?: string;
  /** Why the message never reached the child's model. */
  readonly undelivered?: string;
  /** The start of the text, for agent_list and the exit event. */
  preview: string;
  /** The whole text, kept only while a session message waits to be read, so a reconnected session can take it again. */
  readonly text?: string;
  /** Who sent it, as the child reads it, kept with the text. */
  readonly from?: string;
  /** The number of the brief this message carried, for a start's brief rather than a parent's message. */
  brief?: number;
  /**
   * For a child on another machine: why the far daemon's answer is not known,
   * after the relay connection ended or timed out while the message was out
   * (issue #218). The far session may hold it, so nothing is typed. The
   * parent's daemon asks the far daemon again once the connection is back,
   * and the field goes when that answer arrives.
   */
  readonly relayInDoubt?: string;
  /**
   * For keystrokes: why it is not known whether herdr typed the message, after
   * herdr's agent.prompt failed once the request had left (issue #234). The
   * request may have typed the text before the failure, so the record keeps
   * the message and the caller's error says so.
   */
  readonly typedInDoubt?: string;
  /**
   * For the session path: why the session's answer is not known, when it did
   * not answer the push within the bound or its connection closed first. The
   * session may hold the message, so nothing is typed, and its next hello
   * offers it again. A late answer or a read clears it.
   */
  readonly unanswered?: string;
  /**
   * For a message that is never typed, such as a teleport's notice: why its
   * session did not take it. The session's next hello offers it (issue #278).
   */
  readonly held?: string;
}

/** One raise of a child's ceiling, for the audit trail agent_list shows. */
export interface DepthGrant {
  at: string;
  /** The session that granted it, by name. */
  by: string;
  requestId: string;
  /** Generations below the child that the new ceiling allows. */
  levels: number;
  from: number;
  to: number;
  /** The reason as given. */
  reason: string;
}

/** One place a child left by a move or a teleport (issues #227 and #241). */
export interface Departure {
  host: string;
  /** When the child finished leaving. */
  at: string;
  /** The directory the child ran in there, so a retirement can find the worktree it left. */
  cwd?: string;
  /** Which act took it away. A record from before issue #241 lacks it. */
  verb?: 'move' | 'teleport';
  /**
   * Whether the record that made this place said it was the child's to retire,
   * as `ownsWorktree` does (issues #341, #328). A departure from a place the
   * record did not claim is not the child's to remove.
   */
  owned?: boolean;
  /** Why, in the caller's words. */
  reason?: string;
}

/**
 * A worktree the child left on the parent's machine by an earlier move,
 * beside the one its retirement names first (issue #241). Each one goes
 * through the same checks, and keeps its own stage and outcome.
 */
export interface LeftWorktree {
  worktree: string;
  repo: string;
  branch: string;
  head: string;
  defaultBranch?: string;
  stage?: 'worktree-removed' | 'branch-deleted';
  outcome?: 'removed' | 'refused';
  /** Why the retirement left it in place. */
  refusal?: string;
  /** What showed its work safe, once removed. */
  proof?: string;
}

/**
 * A worktree a child has on another machine, which the daemon there retires
 * on the parent's request once the child's pane is gone (issue #242). The
 * parent's daemon names the directory its record holds; the daemon there
 * takes the proofs and answers with what it found.
 */
export interface FarWorktree {
  host: string;
  /** The directory the child ran in, or left by a move, on that machine. */
  worktree: string;
  /** Set for the worktree the child runs in there, rather than one it left. */
  runs?: true;
  /** The worktree root and branch the daemon there found, once it answered. */
  root?: string;
  branch?: string;
  /** `gone` when the directory no longer existed there, so nothing was left to retire. */
  outcome?: 'removed' | 'refused' | 'gone';
  /** Why the worktree stays, with its machine and directory. */
  refusal?: string;
  /** What showed its work safe, once removed. */
  proof?: string;
  /** The request sent to that machine whose answer has not come back. */
  requestId?: string;
}

/**
 * The worktree and branch a child asked to have removed once it is gone. The
 * worktree fields name one on the parent's machine; an intent for a child that
 * never ran there names none, and only `far` (issue #242).
 */
export interface RetireIntent {
  /** The worktree root. */
  worktree?: string;
  /** The repository's common git directory. */
  repo?: string;
  branch?: string;
  /** The commit the branch pointed at when the child asked. */
  head?: string;
  /** The default branch the work must be merged into, as `origin/main`. */
  defaultBranch?: string;
  /** Why the child asked, in its own words. */
  reason?: string;
  /**
   * Set when the child asked from the machine it moved to, with that
   * machine's name. The worktree is then the one the child left on the
   * parent's machine, the only one whose proofs the parent's daemon can take
   * (issue #227).
   */
  movedAway?: string;
  /** The other worktrees the child left on this machine by earlier moves, retired after this one (issue #241). */
  left?: LeftWorktree[];
  /** The worktrees the child has on other machines, which the daemon on each retires on this daemon's request (issue #242). */
  far?: FarWorktree[];
  /**
   * Why the request keeps a directory instead of removing it: a main
   * worktree, or one no spawn declared the child's. The request still counts,
   * so the parent reads that the child is done while the directory stays
   * (issues #328, #341).
   */
  kept?: string;
}

/** The registry layout this code writes. Version 2 added the child host. */
export const REGISTRY_SCHEMA = 2;

/** One parent session, and the children it started. */
export interface ParentRecord {
  /** The registry layout. A file without one predates version 2. */
  schema?: number;
  id: string;
  /**
   * Who holds the record: a session, or a workflow whose steps are its
   * children (docs/design/workflows.md). Absent means a session, as in every
   * record written before workflows. src/core/workflows.ts alone writes
   * `workflow`, and every reader asks src/core/holder.ts which it is.
   */
  readonly holder?: 'session' | 'workflow' | 'schedule';
  /** The job group, or the job, that holds the record, when `holder` is `schedule` (issue #809). */
  readonly scheduleId?: string;
  /** The workflow that holds the record, when `holder` is `workflow`. */
  readonly workflowId?: string;
  /** The harness of the session that holds the record. A workflow's record has none. Read it through holderOf. */
  harness?: Harness;
  /** The harness session that holds the record. A workflow's record has none. Read it through holderOf. */
  session?: string;
  host: string;
  /**
   * The id of the machine whose daemon wrote this record, from that machine's
   * Bellwether home. A hostname can follow a DHCP lease; this cannot, so a
   * restart or a resume tells a stale name from another machine by this id
   * (issue #309). A record an older release wrote has none.
   */
  machineId?: string;
  cwd: string;
  /**
   * The pane herdr reports for this session, when one does. The daemon follows
   * a session to the pane herdr lists for its session id (issue #479), because
   * the adapter's hello names the pane herdr gave it in the environment when
   * its harness started, and that pane can stop holding the session.
   */
  paneId?: string;
  workspaceId?: string;
  /**
   * The last time the record followed its session to another pane, with the
   * pane it left and the one herdr reported. A hello that still reports
   * `from` keeps the pane herdr gave the session instead of writing the old
   * one back. Cleared by a hello that reports a pane herdr still holds, and by
   * a restart that opens a new one.
   */
  paneFollowed?: PaneFollowed;
  /**
   * The pane this session last ran in, and how herdr came to list no pane for
   * it, when no connection is open for the session either. The pane stays in
   * `paneId` as the last place the session ran. Cleared by the next hello and
   * by a pane herdr reports again.
   */
  paneEnd?: PaneEnd;
  /**
   * The herdr socket this session said hello from, which answers for its
   * panes. A record an older release wrote has none, and nothing follows a
   * session whose socket the record does not name.
   */
  herdrSocket?: string;
  depth: number;
  /**
   * For the depth-0 session, the tree's ceiling, raised by max_depth on its
   * spawns. For any other session, the ceiling its spawn put in its
   * environment, which counts only when its parent's registry is on another
   * machine. A freed session's ceiling sits here too: the freeing copies the
   * one its child record had, and the session raises it itself (issue #796).
   */
  maxDepth?: number;
  /** The raises a freed session gave its own ceiling, for the audit line agent_patch shows (issue #796). */
  depthGrants?: DepthGrant[];
  /** The child id this session has in its parent's registry, from its hello. */
  childId?: string;
  /**
   * The address a freeing gave this session, which names its peer book on
   * this machine and the connection its daemon serves it from (issue #347).
   * It is the child id the session's start gave it, kept after the parent
   * that recorded it let the session go, so a session whose hello never
   * carried that id can still be found by the one name it now answers to.
   */
  peerAddress?: string;
  children: ChildRecord[];
  /** How far into the child spool this parent has read, so a restart resumes. Counted in UTF-16 code units; `spoolRead` gives the same place in bytes (issue #477). */
  spoolOffset?: number;
  /**
   * The place `spoolOffset` names, counted in bytes as well, because the prune
   * compares it with the spool's size on disk. Written with the offset; a
   * record from before issue #477 leaves it out, and `readPosition` recovers
   * the bytes behind the units it holds.
   */
  spoolRead?: { bytes: number; units: number };
  /** Set when the session asked to be restarted, and cleared once it was. */
  readonly restartRequestedAt?: string;
  /** When the daemon last started a new pane for this session. */
  readonly restartedAt?: string;
  /** Set when a restart closed this session's pane and could not start it again (issue #185). The session's return clears it. */
  restartFailed?: RestartFailure;
  /**
   * Set when a restart started this session and its Bellwether adapter never
   * said hello, with what Claude Code's transcript gave as the cause (issue
   * #860). The next restart that brings the adapter back clears it.
   */
  channelMissing?: ChannelMissing;
  /** What a pending self-restart waits for, while `restartRequestedAt` is set (issue #188). */
  readonly restartWait?: RestartWait;
  /** Why the last self-restart gave up without acting, until the next request (issue #188). */
  readonly restartStalled?: RestartStall;
  /**
   * The receipt of the last restart a child on another machine asked its
   * parent's daemon for (issue #880), kept after the request ends so a second
   * delivery of the same request is taken once. Written only by
   * `src/core/requests.ts`.
   */
  readonly restartReceipt?: string;
  /** A compaction this session asked for itself, which waits for its turn to end. Written only by `src/core/requests.ts`. */
  readonly compactRequest?: CompactRequestRecord;
  /** Why the last compaction this session asked for did not run or has an unknown result, until the next request. Written only by `src/core/requests.ts`. */
  readonly compactStalled?: CompactStall;
  /** When the daemon last proved this session compacted. Written only by `src/core/requests.ts`. */
  readonly compactedAt?: string;
  /**
   * How a restart of this session changes how it starts: a route, `none` for a
   * bare start, or a model. A self-restart records it before its turn ends, so
   * the act runs on the change the caller's reply already named, and a daemon
   * that stops mid-wait arms it again. Written only by `src/core/requests.ts`.
   */
  readonly restartRoute?: ChildRecord['restartRoute'];
  /** The nudge a requested restart of this session sends once it comes back, as a child's request keeps it. Written only by `src/core/requests.ts`. */
  readonly restartNudge?: ChildRecord['restartNudge'];
  /**
   * The route this session last started on, or absent for a bare start. A
   * restart writes it, and a resume that names no route keeps it. Written only
   * by `src/core/restart.ts`.
   */
  route?: ChildRoute;
  /**
   * The provider and model this session's last start named together, for a
   * harness that takes a pair. Written only by `src/core/restart.ts`.
   */
  model?: { provider: string; id: string; source: 'caller' | 'parent' | 'session' | 'saved' };
  /**
   * The model a bare start named, because a harness resumes a session on the
   * model its own file saved unless its launch says otherwise. Written only by
   * `src/core/restart.ts`.
   */
  bareModel?: string;
  /**
   * Every channel entry this session's command line loaded, as its adapter
   * reported at its hello. A restart rebuilds the launch line from this list,
   * so no channel the session loaded is lost (issue #517). Written by the
   * daemon from the hello; an adapter that reports none leaves it unset.
   */
  channels?: string[];
  /** What a restart added to or removed from this session's channels, and what the user's list gave it (issue #561). */
  channelPlan?: ChannelPlan;
  /** The arguments of the harness process as the session's adapter read them at its hello. Written by the daemon from the hello; an adapter that reports none leaves it unset. */
  argv?: string[];
  /** What the spawn or the resume gave and what restarts added or removed, so every later launch names the same arguments (issue #884). */
  argPlan?: ArgPlan;
  /**
   * What the last restart changed about how this session starts, and the
   * nudge it sends, as the words its session reads once and never in its pane,
   * and when that session read them. `id` is the message id the hello pushes
   * the notice under, which a restart that waits for the session to take its
   * nudge names. Written only by `src/core/restart.ts`.
   */
  restartNotice?: { at: string; text: string; toldAt?: string; id?: string };
  /** When the session's last connection to the daemon closed, cleared by its next hello (issue #187). */
  disconnectedAt?: string;
  /**
   * The herdr tab label the session last ran under, which a restart or a resume
   * gives its new tab. It is a snapshot of that restart, written only by
   * `src/core/restart.ts` from herdr's label for the pane at that moment, and
   * nothing follows herdr when it renames the tab later: it describes the tab
   * the session had at `restartedAt`, not the tab it has now. Never a name for
   * the agent itself, which is `agentName`.
   */
  label?: string;
  /**
   * The name the session's own harness gives the agent behind it, such as
   * `rusty-buffalo-56`, so a viewer of the fleet names a session rather than
   * reading a session id prefix. A record written before the field existed,
   * and a session whose harness named it nothing, carries none. Written only
   * by `src/core/placement.ts`, and never in place of `label`, which is a
   * herdr tab label on another path.
   */
  agentName?: string;
  /** The roster line this parent last received with an alert, without its age, and when (issue #146). */
  rosterSent?: { at: string; line: string };
  /**
   * The children this session freed (issue #262), out of `children` so that no
   * watcher, roster, relay link count or report route reads them as children.
   * Each keeps who it was and when it left, and nothing of its briefs, events
   * or reports. The pair's token sits in each side's peer book, not here.
   */
  freed?: FreedChild[];
  /**
   * Every child this session gave to another session, newest last (issue #600):
   * where it went, when and why. The child is no longer here, and a report that
   * still names this session as its parent follows the entry to the registry
   * that took it. An entry stays while a report could still arrive for it, and
   * `src/core/give.ts` drops the older ones.
   */
  given?: GivenChild[];
  /**
   * A teleport this session asked for itself, which waits for its turn to end
   * (issue #383). Written only by `src/core/requests.ts`.
   */
  readonly teleportRequest?: TeleportRequestRecord;
  /** Why the last teleport this session asked for did not run, until its next request. Written only by `src/core/requests.ts`. */
  readonly teleportStalled?: RestartStall & { machine?: string };
  /**
   * Set while a crossing to another machine is under way. Its stage says
   * whether the destination held a verified list only, or had already taken
   * the record (issue #383).
   */
  crossing?: ParentCrossingMark;
  /**
   * Set when another machine took this tree. The record stays on disk as a
   * tombstone: `listParents` leaves it out, so no reader serves it, and the
   * destination's record is the live one.
   */
  releasedAt?: string;
  releasedTo?: string;
  /**
   * Where this session ran before its crossing, on the record the destination
   * now serves (issue #383). Doctor and the notice read it.
   */
  movedFrom?: { host: string; machineId?: string; at: string };
  /** When the notice about the crossing entered this session, so it goes once. */
  movedNoticeAt?: string;
  /**
   * Set when a crossing of this session could not be finished. A released
   * record keeps it, so `bellwether doctor` on the machine the session left
   * names the machine it went to and the command that brings it back.
   */
  parentCrossingFailed?: ParentCrossingFailure;
  updatedAt: string;
}

/** A child this session gave to another session (issue #600), for the reports that still name this one as its parent. */
export interface GivenChild {
  /** The child id, which it keeps wherever it goes. */
  id: string;
  name: string;
  /** The registry that took it. */
  to: string;
  at: string;
  /** True when the child's machine had not answered the relay when this session wrote the entry. */
  inDoubt?: true;
}

/** A child its parent freed: who it was, and when and why it left the registry (issue #262). */
export interface FreedChild {
  /** The child id, which stays its address. */
  id: string;
  name: string;
  kind: string;
  harness: string;
  host: string;
  cwd?: string;
  startedAt: string;
  session?: ChildSession;
  /** The pane it ran in when it was freed. */
  paneId: string;
  freedAt: string;
  /** The address of the session that asked for the freeing: the parent's, or the child's own when it asked. */
  freedBy: string;
  reason?: string;
}

/** One pending message for the parent, keyed by child until it is delivered. */
export interface OutboxEntry {
  receipt: string;
  childId: string;
  name: string;
  kind: string;
  paneId: string;
  event: ChildEventKind;
  text: string;
  at: string;
  /** When a delivery reached the parent's model, set with `read`. */
  deliveredAt?: string;
  read: boolean;
  /** The herdr status this entry describes, for the state events. */
  status?: AgentStatus;
  /** herdr's state_change_seq for that status, when herdr reported one. */
  stateChangeSeq?: number;
  /** For a report: the path that sent it. Added without a protocol bump. */
  via?: ReportVia;
  /**
   * Set when a newer state made this entry stale before it was read. A
   * superseded entry counts as read and is never delivered again.
   */
  supersededBy?: string;
  /**
   * For an inactive notice, when the quiet spell began, so the alert says how
   * long the child has been quiet however late the notice arrives.
   */
  inactiveSince?: string;
  /** For an inactive notice, its place in the quiet spell: the first is 1. */
  notice?: number;
  /** For an inactive notice, the clock its spell counts from: the last activity, or a command the child is inside. */
  quietKind?: 'activity' | 'call';
  /**
   * Set on an inactive notice that waits for another event rather than
   * waking the parent alone, with the time its wait ends.
   */
  batchedUntil?: string;
  /**
   * For an idle event, the end of the turn it tells: the pane, and herdr's
   * completion number there or, for a pane herdr does not number, the
   * classifier's count from the record's turnNotified. The outbox takes one
   * idle event per turn, which is what tells a parent of a turn once across a
   * daemon that stops between the offer and the status write (issue #772).
   */
  turn?: { paneId: string; seq: number };
}

/** One report a child wrote to its parent's spool file. */
/**
 * What the child's own machine concluded about a turn of a child it runs, for
 * the parent's daemon on another machine (issue #693). That machine reads the
 * child's turn from the harness's own record, runs the classifier, and sends
 * the verdict through its relay outbox. The parent's watcher words the event
 * from these fields, as it words its own.
 */
export interface RelayVerdict {
  /**
   * `judging` says that machine judges the child in `paneId` from now on, and
   * carries no event for the parent. `released` hands judging back: that
   * machine can no longer judge the child, and the parent judges it again
   * from its next turn. `mute` says the child cannot report (issue #552), and
   * `heard` that it can again.
   */
  event: 'judging' | 'released' | 'stuck' | 'inactive' | 'idle' | 'blocked' | 'exited' | 'mute' | 'heard';
  /**
   * The epoch that machine judged in, which each hand-back raises. The parent
   * takes a stuck, inactive or idle verdict only under the epoch it holds, so
   * a judge that goes on after a hand-back it sent is never heard twice
   * (model/FarJudge.tla, OneJudge). Absent from a daemon that predates it, which counts as 1.
   */
  epoch?: number;
  /** For a mute verdict: what that machine saw, and what the child lost. */
  mute?: ChildMute;
  /** herdr's status for the child on its own machine when the verdict was reached. */
  status?: string;
  /** When the quiet that a stuck or inactive verdict speaks for began. */
  quietSince?: string;
  /** The call a stuck or inactive verdict names: the one the harness recorded open. */
  call?: { id: string; tool: string; detail?: string; since: string };
  /** For an inactive verdict: how many notices this quiet spell has sent, this one included. */
  notices?: number;
  /**
   * For an idle verdict: the turn number herdr gave, and the pane that ran it.
   * For a judging verdict: the pane, and the turn number that machine counts
   * after, whose end and every earlier one stay the parent's to tell.
   */
  completionSeq?: number;
  paneId?: string;
  /** For an idle verdict: the provider or authentication error the turn ended on, with `firstTurn` when the pane had finished none. */
  turnFailed?: TurnError;
  /** For an idle verdict: the turn's last assistant message, as the transcript there holds it. */
  lastMessage?: string;
  /**
   * For a judging verdict: the verdicts beyond the turn's that this machine
   * tells for the pane (issue #762). A parent that reads `exited` here
   * watches no herdr on this machine for the pane, and one that reads
   * `blocked` takes the dialog from this machine's screen. Absent from a
   * daemon that predates them, whose parent keeps its own subscription.
   */
  covers?: ('blocked' | 'exited')[];
  /** For a blocked verdict: the dialog in one line, as the parent words it, when the screen shows one. */
  line?: string;
  /** For a blocked verdict: the pane's screen as text, the last lines, so the parent finds a startup question it answers. */
  screen?: string;
  /** For an exited verdict: how the pane ended, as the parent records it. */
  end?: FarEnd;
}

/** How a far child's pane ended, read by the machine that runs it (issue #762). */
export interface FarEnd {
  how: PaneEnd['how'];
  at: string;
  code?: number;
  /** Set when the harness ended and its pane stayed open on the shell. */
  harnessEnded?: boolean;
  session?: string;
  reason?: string;
}

export interface SpoolReport {
  parentId: string;
  parentPaneId?: string;
  childId?: string;
  childName: string;
  paneId?: string;
  status: ReportStatus;
  text: string;
  at: string;
  seq: number;
  /** The path that sent this report: the child's tool, or the command in its shell. */
  via?: ReportVia;
  /**
   * For a shell report: whether a connected session of the child was offered
   * parent_report when the report arrived. The daemon on the child's machine
   * decides it, never the command.
   */
  toolOffered?: boolean;
  /**
   * Names this one report. A report carried from another machine keeps the
   * receipt its child's daemon gave it, so a forward that is retried after it
   * already landed is accepted once.
   */
  receipt?: string;
  /**
   * Set on a line that carries no report but a message from a peer (issue
   * #262): the sender's address and name. The daemon that wrote the line
   * checked the pair's token first.
   */
  peer?: { from: string; name: string; kind: string; id: string; about?: PeerAbout };
  /**
   * Set on a line that carries no report but a verdict the child's own
   * machine reached about it (issue #693). The line keeps the receipt of the
   * relay outbox entry that carried it, so a retried hand-over applies once.
   */
  verdict?: RelayVerdict;
  /**
   * Set on a line that carries no report but a give's notice to the recipient
   * (issue #600): the session that gave the child, and why. The daemon that
   * wrote the line checked the give before the record moved.
   */
  gift?: GiftNotice;
  /**
   * Set on a line that carries no report but a resume a plugin asked for
   * (issue #596): the child came back under this parent without its asking,
   * and the parent hears who asked and for which card.
   */
  resumed?: ResumedNotice;
  /**
   * Set on a line that carries no report but a scheduled job's notice to its
   * owner (issue #629): the job that held, or paused, and how it is called.
   */
  schedule?: ScheduleNotice;
  /** The end of a workflow the session started. */
  workflow?: WorkflowNotice;
  /**
   * Set on a line that carries no report but the daemon's finding that a live
   * child cannot report (issue #552): what it saw, and what the child lost.
   */
  mute?: MuteNotice;
}

/** Why a live child's channel drops its messages, as its parent was told (issue #837). */
export interface ChildDeaf {
  /** When Bellwether found it. */
  at: string;
  /** What Bellwether saw, as a clause a reason can quote. */
  why: string;
}

/** Why a live child cannot report, as its parent was told (issue #552). */
export interface ChildMute {
  /** When the daemon found it. */
  at: string;
  /** What the daemon saw: a refused hello, a server connected without the child id, or no connection at all. */
  why: string;
  /** The tools the child's session no longer offers. */
  lost: string[];
}

/** What the daemon tells a parent about a child that cannot report (issue #552). */
export interface MuteNotice extends ChildMute {
  childId: string;
}

/** What a scheduled job's notice to its owner carries: which job, and what it did (issue #629). */
/** The end of a workflow, told once to the session that started it (docs/design/workflows.md). */
export interface WorkflowNotice {
  /** The workflow's id, which is no child's id, so the notice names it under `workflow:<id>`. */
  workflow: string;
  name: string;
  outcome: 'done' | 'failed' | 'stopped';
}

export interface ScheduleNotice {
  /** The job's id, which is no child's id, so the notice names it under `job:<id>`. */
  job: string;
  name: string;
  /** A tick of a job the session set for itself, held or paused by its ticks, or ended or resumed by a person at the shell (issues #630, #809). */
  kind: 'held' | 'paused' | 'ended' | 'resumed' | 'stopped' | 'tick';
}

/** What a resume on request tells the session that holds the child now (issue #596). */
export interface ResumedNotice {
  childId: string;
  /** `inbox` when a person's answer asked, otherwise `plugin <name>`. */
  by: string;
  plugin: string;
  card?: string;
  at: string;
}

/** What a give's notice to the recipient carries: who gave the child, and why (issue #600). */
export interface GiftNotice {
  childId: string;
  from: string;
  fromName: string;
  at: string;
  reason?: string;
}

/**
 * Who made a daemon call: the herdr pane the calling session runs in, and the
 * child id its spawn handed it. The daemon checks both against the child
 * records it holds, so a call is routed by those records and never by the
 * environment of whichever process started the daemon.
 */
export interface CallerIdentity {
  paneId?: string;
  childId?: string;
  /**
   * The adapter process behind the caller's connection, resolved by the daemon
   * from its hello rather than trusted from the call. A secret request and its
   * grant keep it, because the key that opens a grant lives in one process
   * (issue #320).
   */
  instance?: string;
  /** The provider and model the calling session runs on, when its harness says. */
  model?: ModelPair;
  /**
   * The route the calling session runs on, as its own tab reports it. A daemon
   * that holds the session's child record reads the route there instead; this
   * is what a session on another machine, whose record lives there, can say
   * about itself (#401).
   */
  route?: ChildRoute;
}

/** A pi provider and model. pi needs both, so Bellwether passes them as a pair. */
export interface ModelPair {
  provider: string;
  id: string;
}

/** How a parent's daemon stands with one remote host. `closed` is listed only to a reader that asks for closed links (issue #699). */
export type RelayLinkStatus = 'connecting' | 'connected' | 'reconnecting' | 'closed';

export interface RelayHostState {
  /** The herdr machine the children run on, as their records name it. */
  host: string;
  /** The SSH target that machine resolved to, once it has. */
  target?: string;
  status: RelayLinkStatus;
  /** When the link entered its status. */
  since: string;
  /** When this daemon closed the link because no live work needed it, on a `closed` entry only (issue #699). */
  closedAt?: string;
  /** Why it closed, in the daemon's own words. */
  closedReason?: string;
  /**
   * Why the newest connection failed. A close that was meant is a stop, and
   * goes in `lastStoppedAt` instead, so a machine that works never reads as
   * one that fails (issue #432).
   */
  lastError?: string;
  /** When the newest connection stopped, rather than failed, and why it stopped. */
  lastStoppedAt?: string;
  lastStopReason?: string;
  /** When a far daemon last answered the relay. Only a hello writes it, so a failed attempt never moves it (issue #514). */
  lastConnectedAt?: string;
  /**
   * When the newest attempt ended, failed or stopped, by this daemon's clock.
   * It answers when the relay last tried the machine, which `lastConnectedAt`
   * must not, and a hello clears it with the ending it belongs to. It lives in
   * the link's memory and never in `relay/hosts.json`, so a daemon that
   * restarted has none until its first attempt ends (issue #514).
   */
  lastAttemptAt?: string;
  /** When the parent last held every report that waited on that machine. */
  lastDrainAt?: string;
  /** Attempts that ended without a connection since the last one held, whether they failed or stopped. */
  attempts: number;
  /** When the next attempt starts, while reconnecting. */
  nextAttemptAt?: string;
  /** The children on that machine this daemon is waiting to hear from. */
  children: string[];
  /**
   * Whether the newest ssh attempt inherited an SSH agent: SSH_AUTH_SOCK set
   * to a path that exists in the daemon's environment. A daemon from before
   * 0.1.10 leaves it out (issue #245).
   */
  sshAgent?: boolean;
  /** That machine's daemon's package version, from its last relay-hello. */
  farVersion?: string;
  /** That daemon's build, its commit, from its last relay-hello. One version number covers many builds. */
  farBuild?: string;
  /** The newest protocol the daemon on that machine serves, from its last relay-hello. */
  farProtocol?: number;
  /** What that daemon serves, from its last relay-hello. A daemon from before 0.1.16 lists nothing (issue #318). */
  farFeatures?: string[];
}
