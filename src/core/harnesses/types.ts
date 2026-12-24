// What Bellwether knows about one harness, as data. The spawn, the resume and
// restart, the watcher, agent_read and the remote registration read a
// harness's entry instead of branching on its kind, so adding a harness means
// writing its entry and naming it in the registry (`index.ts`).
import type { StartupDialogSet } from '../startup-dialogs.ts';
import type { ToolSource } from '../tool-source.ts';
import type { FoundTranscript, TranscriptLookup } from '../transcript.ts';
import type { ChildRecord, ChildSession, ModelPair } from '../types.ts';
import type { SessionWork, TurnError } from '../transcript.ts';
import type { HarnessDescriptor } from './kinds.ts';

/** A harness session, as herdr names it: an id, or the path of its file. */
export interface HarnessSession {
  value: string;
  kind: 'id' | 'path';
}

/** What a version check found for a harness's executable on this machine. */
export type VersionProbe =
  | { version: string; binary: string; missing?: undefined; unreadable?: undefined }
  | { missing: string; version?: undefined; unreadable?: undefined }
  | { unreadable: string; binary: string; version?: undefined; missing?: undefined };

/**
 * What a test or a lab swaps in for a harness that keeps its session in a
 * store of its own: the version check, the store's path, and how long the
 * spawn waits for the store to show the session.
 */
export interface HarnessHooks {
  probe?: () => Promise<VersionProbe>;
  store?: string;
  waitMs?: number;
  intervalMs?: number;
}

/** The files and settings a child starts with, written before its tab opens. */
export interface ChildFiles {
  /** The brief's path on the child's machine. */
  briefFile?: string;
  /** A per-child MCP configuration the harness takes on its command line. */
  mcpConfigFile?: string;
  /** A Claude Code child's own settings file. */
  claudeSettingsFile?: string;
  /** Which server gives the child its Bellwether tools, for its record. */
  toolSource?: ToolSource;
  /** The Bellwether extension a pi-style child loads, on its own machine. */
  piExtension?: string;
  /** Variables the child's tab carries beyond Bellwether's own. */
  env?: Record<string, string>;
  /**
   * Arguments that give the child its tools through the harness's own
   * configuration overrides, for a harness that takes them on its launch
   * line rather than from a file.
   */
  launchArgs?: string[];
}

/** What a harness's launch line is built from. */
export interface LaunchInput {
  /** The model the harness itself takes, on a bare start. On a route the tier goes to the launcher instead. */
  model?: string;
  /** The provider, for a harness that takes the model as a pair. */
  provider?: string;
  /** The caller's own extra arguments, which go last. */
  extra?: string[];
  /** The session the spawn chose before the launch. A resume and a restart pass `resume` and never this. */
  session?: ChildSession;
  /** The arguments that reopen a session, on a resume or restart. */
  resume?: string[];
  /**
   * How the child came under its parent, when its record already says: a
   * spawn, a resume or an adoption. A harness that asks the folder's trust
   * question is answered for a child Bellwether spawned itself, and never for
   * one it adopted, whose session and pane are the person's (issue #508).
   */
  origin?: ChildRecord['origin'];
  files: ChildFiles;
  /**
   * The channel entries this session loads, for a harness that takes channels.
   * Absent leaves the child's own server, or none for a session with no
   * Bellwether server of its own; an empty list loads no channel at all.
   */
  channels?: readonly string[];
  /**
   * The entries of `channels` that the machine running the session loads
   * without a dialog, as that machine decided (issue #714). A far child's
   * launch always passes it, empty when that machine could not say, so every
   * entry goes on the flag that loads under any policy. Absent for a session
   * on this machine, whose own policy decides.
   */
  admitted?: readonly string[];
}

/** A request to herdr on the child's machine, for a check that herdr's API answers. */
export interface HerdrRequester {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

/** What a spawn knows when it checks a harness before writing anything. */
export interface PreflightInput {
  name: string;
  cwd?: string;
  /** The model the harness itself gets. */
  model?: string;
  host: string;
  /** herdr on the child's machine, for a harness that herdr watches only through an integration of its own. */
  herdr?: HerdrRequester;
  /** The caller's own extra arguments, which go last on the launch line, so a harness can require or refuse one by name. */
  args: string[];
}

/** What a harness's tool files are written from. */
export interface LocalContext {
  /** The Bellwether variables the child's tab carries, which a harness-run server needs too. */
  env: Record<string, string>;
  /** The model the harness itself gets. */
  model?: string;
  /** Where this package's pi extension is. Tests point it at a missing file. */
  piExtension?: () => string;
  /**
   * Set by `bellwether relay-register`, which writes the files on the child's
   * machine for a parent on another one. A hook that talks to this machine's
   * daemon is left out there, because the child's record lives in the
   * parent's daemon.
   */
  farEnd?: boolean;
  /** The settings documents the child's route hands its harness, which fold into the child's own file. */
  settings?: RouteSettings;
}

/**
 * A planned launch, as a harness reads the environment it would start with:
 * its directory, the environment the launch gives it, and the settings file
 * Bellwether writes for it. A harness that refuses an environment it cannot
 * work in asks this before anything is written or closed.
 */
export interface LaunchEnvAsk {
  /** Where the session runs, whose project settings the harness also reads. */
  cwd?: string;
  /** What the launch gives the harness: this machine's environment, plus whatever a route adds. */
  env: NodeJS.ProcessEnv;
  /** The settings files Bellwether writes for this launch, where a route's document can add one. */
  settingsFiles?: readonly string[];
}

/**
 * The settings documents a child's route hands its harness, folded into the
 * child's own settings file. Claude Code keeps the last `--settings` on its
 * line and no other, so a route's document never arrives as a second flag
 * beside Bellwether's own (issue #330).
 */
export interface RouteSettings {
  /** The route's name, for a message about a document it names. */
  route: string;
  /** The documents in the order the route names them: inline JSON, or a path on the child's own machine. */
  values: readonly string[];
}

/**
 * How a child of this harness calls parent_report: through a per-child
 * server or extension that carries its child id, or not at all. A harness
 * that cannot take one is declared here with the reason, and the spawn
 * refuses it, because nobody would hear the child.
 */
export type ReportPath =
  | {
      via: 'mcp-config' | 'extension' | 'harness-config';
      /** Write the files that give a child on this machine its tools. */
      local(child: Pick<ChildRecord, 'id' | 'cwd' | 'host' | 'store' | 'reads'>, context: LocalContext): ChildFiles;
      /**
       * What `bellwether relay-register` on another machine must hand back for
       * the child to report from there. Without it, a child on another machine
       * is refused before anything is written.
       */
      remote?: 'mcpConfig' | 'piExtension';
      /** Why a child on another machine is refused, when `remote` is absent. */
      remoteRefusal?: string;
      /**
       * Variables from `local` that a child on another machine cannot start
       * without. relay-register there runs `local` and hands its environment
       * back, and a registration that hands back none of these, from a release
       * before it did, is refused by name.
       */
      remoteEnv?: readonly string[];
    }
  | { via: 'none'; reason: string };

/**
 * How a parent's message reaches a child of this harness without typing into
 * its pane. `claude-channel` is the child's own Bellwether MCP server, which
 * puts the message in the session as a channel notification. `pi-message` is
 * the child's Bellwether pi extension, which hands it to pi's sendMessage. A
 * harness with neither says why, and its messages are typed into the pane
 * through herdr's agent.prompt. `command` is a harness whose sessions live on a
 * server of its own: the daemon runs the harness's deliver command, and the
 * harness's receipt says when the message entered the conversation. Nothing
 * is ever typed for it, because it has no pane.
 */
export type InboxPath = { via: 'claude-channel' | 'pi-message' | 'command'; adopted: AdoptedInboxGap } | { via: 'none'; reason: string };

/**
 * What a session's hello said about the Bellwether adapter it loads, which is
 * what explains why that adapter takes no message (issue #308).
 */
export interface AdapterFacts {
  /** The package version the adapter runs, as its hello said. */
  client?: string;
  /** The build it runs, as its hello said, when it said. */
  build?: string;
  /**
   * For Claude Code, the channel entry on the session's command line that
   * loaded Bellwether, as that adapter read it: `plugin:bellwether@owner` or
   * `server:bellwether`. Null when the command line named none, and absent
   * when the adapter is too old to report one.
   */
  channel?: string | null;
}

/**
 * Why the Bellwether adapter in a session of this harness that a parent
 * adopted can take no message, for the case where it takes none (issue #168).
 * `adapter` and `why` finish the reason a typed message gives, as in "<name>
 * is an adopted session whose Bellwether <adapter> <why>". `why` takes what
 * the session's hello reported, so it names the fact that produced it
 * (issue #308). `reply` is the sentence the adoption's reply ends with, which
 * carries no cause because the adoption's answer does not carry the facts.
 */
export interface AdoptedInboxGap {
  adapter: 'server' | 'extension';
  why(facts: AdapterFacts): string;
  reply: string;
}

/** Where a child's session id comes from. */
export type SessionSource =
  /**
   * herdr's agent_session for the pane, as an id or a path. `integration`
   * names herdr's integration that reports it, the target `herdr integration
   * install` takes. Without it on the child's machine, herdr reports no
   * session, so a move, a restart or a resume by session cannot work.
   */
  | { from: 'herdr'; kind: 'id' | 'path'; integration?: string; launchId?: LaunchId }
  /**
   * The harness's own store. herdr reports no agent_session for such a
   * harness. When the harness takes a session id on its launch line, the
   * spawn mints one and the store confirms it. Otherwise the store finds the
   * session the harness picked, by the child's directory, its start time and
   * the brief line, and hands back its id.
   */
  | {
      from: 'store';
      /** The store's path on this machine, as the harness itself resolves it, for the child about to start. */
      storePath(hooks: HarnessHooks, child: Pick<ChildRecord, 'id'>): string;
      /**
       * A new session id in the harness's own form, for a harness that takes
       * one on its launch line. A harness whose id comes from the child's own
       * id reads it, so a retried spawn of the same record finds one session.
       */
      mint?(child: Pick<ChildRecord, 'id'>): string;
      /**
       * Wait until the store shows the session with the brief line, and
       * return its id, or throw naming the store. `session` is the minted id,
       * when the entry mints one. `since` is when the child's record was
       * written, before its harness started.
       */
      confirm(input: { store: string; session?: string; cwd: string; briefFile: string; since: string }, hooks: HarnessHooks): Promise<string>;
    };

/**
 * How a harness whose session herdr reports takes an id on its launch line, so
 * a spawn can write the session on the record before the harness starts
 * (src/core/launch-session.ts).
 */
export interface LaunchId {
  /** The flag that names the id of a new session, as `--help` lists it. */
  flag: string;
  /** Every other flag that names or chooses a session. A spawn whose args carry one chooses no id. */
  rivals: readonly string[];
  /** A new id in the harness's own form. */
  mint(): string;
  /** The line a harness from before the flag prints as it exits. */
  unknown: RegExp;
}

/** How Bellwether reads what a child said, and whether it moved. */
export interface Conversation {
  /** Where the transcript of a session is, or why there is none. */
  locate(session: string | undefined, cwd: string | undefined): TranscriptLookup;
  /**
   * The transcript of a session this machine holds no record of, found among
   * the harness's transcript roots on this machine, with the folder the
   * transcript records it ran in. Undefined when the harness keeps no folder
   * to read, or no transcript on this machine names the session (issue #861).
   */
  foundTranscript?(sessionId: string): FoundTranscript | undefined;
  /** The child's last answer, read from its store, for a harness whose conversation is not a transcript file. */
  lastMessage?(child: ChildRecord): string | undefined;
  /** What agent_read says when the store holds no answer yet: a note, and whether the screen should follow it. */
  pending?(child: ChildRecord): { note: string; withScreen: boolean };
  /** A stamp that grows each time the child takes a step, read from its store, or undefined when the store has no such session. */
  activity?(child: ChildRecord): number | undefined;
  /** The provider and model a session file says the child runs on. */
  modelOf?(file: string): ModelPair | undefined;
  /**
   * The signing handle a harness injects at the start of a session's
   * transcript, or undefined when it injects none (issue #798). Only a
   * harness that declares this read gets a handle on its child record.
   */
  signingHandle?(file: string): string | undefined;
  /**
   * The model a session file says its last turn ran on, as the harness names
   * it, for the notice a restart leaves. Undefined when the file does not say.
   */
  lastModel?(file: string): string | undefined;
  /**
   * The error the last turn of a transcript ended on, or undefined when that
   * turn finished. The watcher reads it before an idle event, so a child whose
   * turns fail on its provider is never reported as healthy (#401).
   */
  turnError?(file: string): TurnError | undefined;
  /**
   * The work a session started in the background that its harness has not
   * reported finished, read from a transcript file: its ids for each task.
   * Undefined when the file cannot be read. A restart refuses to quit a
   * harness that names any, because that harness asks a question which can
   * stop or detach the work (issue #573).
   */
  backgroundWork?(file: string): string[] | undefined;
  /**
   * The same read, split by whether a process backs each background task: a
   * shell task leaves one, and a task whose process is gone left its start
   * marker behind when it was killed (issue #573).
   */
  sessionWork?(file: string): SessionWork | undefined;
}

/**
 * What a harness itself sets up for a process its model started, and for one
 * it runs for its own use. Each is a fact about how the harness starts a
 * process, never the name of the command it runs.
 */
export interface TaskEvidence {
  /** Matches the command line of the shell the harness runs a model's command in. */
  shell: RegExp;
  /** Matches the file the harness sends a task's output to. */
  output: RegExp;
  /** A variable in the environment of the model's commands alone. */
  taskVariable: string;
  /** A variable in the environment of the harness's own children alone. It outranks `taskVariable`. */
  ownVariable: string;
}

/**
 * Which of a child's states Bellwether reads from an API, and which from its
 * screen. herdr's status covers working, idle, blocked and done for every
 * kind herdr detects. A dialog that herdr reports as idle is named by the
 * harness itself when it can, and otherwise read off the screen by
 * `detectModal`, whose marker is a selection list or a y/n question.
 */
export interface Classification {
  /**
   * Who reports the child's status: herdr, for a child in a pane, or the
   * harness's own server, for a child whose run lives there (`runs`).
   */
  status: 'herdr' | 'server';
  dialogs: { from: 'extension' | 'hook' } | { from: 'screen'; marker: string };
  /**
   * Where the turn clock reads a turn's activity (issue #693). `events`: the
   * harness's own adapter sends each turn start, call, result and turn end to
   * the daemon, and its transcript stands in until it does. `transcript`: the
   * watcher reads the same facts from the transcript, from a byte cursor.
   * `store`: a stamp the harness's store moves at each step. `screen`: none of
   * these, so a changed screen is the only sign, under a `TODO(api)`.
   */
  activity: 'events' | 'transcript' | 'store' | 'screen';
}

/**
 * How a harness loads a channel beside Bellwether's own: which entries its
 * launch line can name, how one reads there, and what Bellwether itself puts
 * on every line (issue #561).
 */
export interface ChannelForm {
  /** One entry in the form the list file and the record keep, for a refusal that teaches it. */
  syntax: string;
  /** Whether the entry reads as one this harness loads at all. */
  accepts(entry: string): boolean;
  /**
   * The entry as the launch line names it, from what a session reported or a
   * person typed. Throws with the sentence a caller reads when it cannot be.
   */
  canonical(entry: string, cwd: string | undefined): string;
  /** The entries Bellwether itself puts on a child's launch line, which a person can neither add nor remove. */
  own: readonly string[];
  /** Whether the entry names Bellwether's own adapter, in any form this harness loads it. */
  namesOwn(entry: string): boolean;
  /** What a second copy of Bellwether's own adapter would do, for the refusal that keeps one out. */
  secondCopy: string;
  /**
   * Why this machine cannot load the entry at all, or undefined when it can:
   * the server its settings do not define, the plugin it has not installed,
   * the extension file its disk does not hold (issue #574). A spawn on another
   * machine asks this there, so a name that machine cannot load stops the
   * spawn before the tab opens, rather than failing later in the pane. Absent
   * for a harness whose entries this machine cannot judge, and never asked for
   * a child on the machine the caller runs on, which keeps the rule it had.
   * The answer is the whole sentence a caller reads, naming the machine.
   */
  installed?(entry: string, where: { cwd?: string; env: NodeJS.ProcessEnv; machine: string }): string | undefined;
  /**
   * The settings file through which the harness already loads the entry in
   * every session started in `cwd`, or undefined. A launch leaves such an
   * entry off its line, because a second copy of an extension the harness
   * loads on its own makes it exit, and the reply names the file.
   */
  loadedBySettings?(entry: string, where: { cwd?: string }): string | undefined;
  /**
   * The arguments a launch line carries for these entries. `admitted` names
   * the entries the machine that runs the session loads without a dialog, as
   * that machine decided; absent, this machine's own policy decides.
   */
  args(entries: readonly string[], admitted?: readonly string[]): string[];
  /**
   * Whether this machine's harness loads the entry without the dialog a
   * development channel shows, for a harness whose policy decides the flag
   * (issue #714). The machine that runs a far child answers it there, so the
   * parent never reads its own policy for another machine's launch line.
   */
  admits?(entry: string): boolean;
  /**
   * Why a removal cannot take an entry off this harness's launch for good, for
   * a harness that loads channels from somewhere beside its launch line.
   */
  removalLimit?: string;
}

/**
 * What a harness's launch line takes as arguments of its own, for a restart
 * that adds some or removes some (issue #884).
 */
export interface HarnessArguments {
  /**
   * Flags that take the next argument as their value, in the `--flag value`
   * form. This is a convenience, so a removal can name such a flag alone. A
   * flag it lacks comes off when the caller names it with its value.
   */
  values: readonly string[];
  /**
   * The flags among `values` that take every word up to the next flag, in the
   * `--flag one two` form. The `--flag=value` form holds one value.
   */
  lists?: readonly string[];
  /**
   * Whether the harness reads `--flag=value` as a flag with its value. Where
   * it doesn't, every launch line and record holds a flag from `values` and its
   * value as two words. Absent means nobody checked, and Bellwether keeps the form the
   * caller gave.
   */
  readsEquals?: boolean;
  /**
   * The flags among `values`, beyond `lists`, that a line can carry more than
   * once with each value in effect. A resume that names any other flag again
   * replaces the earlier value.
   */
  repeats?: readonly string[];
  /** What the harness itself does once a removal took this flag off, as a sentence for the reply. */
  removalNotes?: Readonly<Record<string, string>>;
  /**
   * Flags Bellwether puts on the line itself or reads by another parameter, in
   * every spelling the harness takes, each with the sentence a refusal ends
   * with: what to pass instead.
   */
  owned: Readonly<Record<string, string>>;
  /**
   * How a launch takes a flag from args: `servers`, a config of MCP servers,
   * goes on the line beside Bellwether's own unless a server in it would
   * replace that one, and `apply`, an owned flag, goes on a resume's line as it
   * is. A resume refuses any other owned flag.
   */
  resume?: Readonly<Record<string, 'servers' | 'apply'>>;
  /** Flags a spawn refuses, each with the sentence that says what to use. A spawn passes every other argument. */
  spawnRefused?: Readonly<Record<string, string>>;
}

/** One session's state, as a harness that runs its sessions on a server of its own reports it. */
export interface RunState {
  session: string;
  /** Whether a server process holds the state folder now. */
  served: boolean;
  /** `idle` with a turn number is a finished turn. `stopped` is for good. */
  state: 'working' | 'idle' | 'stopped';
  /** The newest turn's number. */
  turn: number;
  /** The messages that wait in the session's inbox. */
  inbox: number;
  /** What the last turn failed on, in the harness's words, or undefined when it finished. */
  failed?: string;
  /** When the session last moved, in milliseconds since the epoch. */
  activity?: number;
}

/** What a run on a server is addressed by: the state folder (`store`) and the session in it. */
export type ServerChild = Pick<ChildRecord, 'id' | 'name' | 'store' | 'session' | 'cwd'>;

/**
 * Where a child's run lives when no pane holds it: a server process of the
 * harness's own, which holds many sessions in one state folder. The spawn,
 * the watcher, agent_send, agent_read and agent_stop call these operations in
 * place of herdr. A harness without `runs` runs each child in a pane.
 */
export interface ServerRuns {
  where: 'server';
  /**
   * When the child's Bellwether server runs. `on-demand`: the harness starts
   * it for a tool call and stops it when idle, so a child with no connection
   * now is not mute. Its tools were listed when the session was created.
   */
  adapter: 'on-demand';
  /** The folder whose changes mean the session moved, which the watcher watches. */
  folder(child: ServerChild): string | undefined;
  /** Start the server when none holds the state folder, and wait until one does. */
  ensure(child: ServerChild): Promise<void>;
  /** Create the session with the brief as its first prompt. Creating it again finds the same session. */
  start(input: { child: ServerChild; briefFile: string; model?: string; mcpConfigFile?: string }): Promise<void>;
  /** Put a message in the session's inbox, and return the harness's name for it. Delivering the same id again replaces it. */
  deliver(child: ServerChild, message: { id: string; from: string; text: string }): Promise<string>;
  /** Whether the session's conversation holds the message delivered under this id: the harness's receipt. */
  received(child: ServerChild, messageId: string): Promise<boolean>;
  /** The session's state, or undefined when the harness holds no such session. */
  status(child: ServerChild): Promise<RunState | undefined>;
  /** The newest answer, or what the last turn failed on. */
  last(child: ServerChild): Promise<{ text?: string; failed?: string }>;
  /** Stop the session for good. */
  stop(child: ServerChild): Promise<void>;
}

export interface HarnessEntry extends HarnessDescriptor {
  /**
   * Where the brief file goes, and how the harness gets it. With `launch`,
   * the launch line carries a one-line first prompt that points at the file,
   * which only a harness whose own store confirms that prompt may use. Without
   * it, the launch line carries no brief: once herdr detects the harness and
   * its startup dialogs are answered, the spawn sends the brief as a message
   * through the child's session and waits for the adapter to acknowledge it,
   * and types it into the pane when the session path is not available.
   */
  brief: { where: 'prompts' | 'workdir'; launch?(file: string): string };
  /** The arguments after the executable. */
  launchArgs(input: LaunchInput): string[];
  /**
   * How the harness is told which model to run: `flag` passes `--model`, `pair` needs a
   * provider and a model together, `config` writes it into the harness's
   * configuration.
   */
  chosenBy: 'flag' | 'pair' | 'config';
  /**
   * The model a launch of this harness names when a caller leaves a route
   * without naming one. A harness that resumes a session on the model its own
   * file saved keeps that saved model unless its launch says otherwise, and a
   * route's tier may name a model only the route serves.
   */
  bareModel?: string;
  /** Refuse a spawn that cannot work, before the record is written. */
  preflight?(input: PreflightInput, hooks: HarnessHooks): Promise<void>;
  /**
   * Why this harness cannot work in the environment a launch would give it, or
   * undefined when it can. Every start and restart of the harness asks it
   * before anything is written or closed, because a session that starts in such
   * an environment looks healthy and silently does nothing a parent can hear.
   */
  envRefusal?(input: LaunchEnvAsk): string | undefined;
  /**
   * How this harness loads a channel beyond Bellwether's own (issue #561): the
   * forms its launch line takes, what Bellwether puts there itself, and what a
   * removal cannot reach. A harness whose launch line takes no channel names
   * none, and Bellwether refuses to add or remove one for it rather than
   * pretend.
   */
  channels?: ChannelForm;
  /**
   * The launch line's own arguments, for a restart that adds or removes them
   * (issue #884). Absent for a harness whose arguments Bellwether cannot add or
   * remove.
   */
  arguments?: HarnessArguments;
  /**
   * The channel entry that loads the server Bellwether writes for a child of
   * this harness. A restart adds it when the child's session reported none,
   * and keeps it beside the entries it did report (issue #517).
   */
  ownChannel?: string;
  /**
   * The channel entries a session of this harness loads when Bellwether
   * restarts it and does not know what its own command line carried, such as
   * the plugin that gives a parent session its tools. A harness whose launch
   * takes no channel names none, and a restart carries none.
   */
  parentChannels?: readonly string[];
  /**
   * The channel entry that carries the person's inbox into a session of this
   * harness (issue #635). Every launch Bellwether builds names it beside
   * Bellwether's own channel, so a caller never has to remember the flag and a
   * session cannot come back online and mute. A harness whose launch takes no
   * channel names none, and so does a machine that does not have the plugin.
   */
  inboxChannel?: string;
  /**
   * Whether this machine's harness has the inbox plugin enabled for a session
   * in `where`, read from the harness's own settings. A session the launcher
   * starts loads the plugin the person already turned on, without being told.
   */
  inboxEnabled?(where: { cwd?: string; env: NodeJS.ProcessEnv }): boolean;
  session: SessionSource;
  reports: ReportPath;
  /**
   * Whether a session of this harness that Bellwether did not start can hold a
   * Bellwether adapter, loaded by the operator's own settings, a plugin or a
   * user-level entry. Without one, `agent_adopt` refuses the pane before it
   * writes a record: nothing Bellwether does while that session runs gives it
   * an adapter, so the child could never call `parent_report` (issue #149).
   * A session of a harness that can hold one keeps the record's `noAdapter`,
   * which says when a start gives it one and how.
   */
  adoption:
    | {
        can: true;
        /**
         * The arguments that give a session of this harness Bellwether's
         * adapter at its next start, after the arguments that resume it. The
         * adoption of a session that holds no adapter gives the person the
         * line it starts with, so the session gains one without Bellwether
         * typing at its prompt (issue #149). A harness that cannot say throws
         * an error whose message is the reason, which the line's absence gives.
         */
        adapterArgs?(session: HarnessSession): string[];
      }
    | { can: false; reason: string };
  /** How a parent's message enters the child's session, or why it is typed instead. */
  inbox: InboxPath;
  conversation: Conversation;
  /**
   * The harness's own files that map a process to the session it runs, as
   * Claude Code's `sessions/<pid>.json` does. The daemon reads them to know a
   * harness process among a hello's ancestors, and to find the process of a
   * session whose adapter names none (issue #893). Absent for a harness whose
   * files name no process.
   */
  processes?: {
    /** The session the process runs, or undefined when it is no process of this harness. */
    sessionOf(pid: number): string | undefined;
    /** The process that runs the session now, or undefined when none does. */
    pidOf(session: string): number | undefined;
  };
  /** How the harness reopens a session. Absent for a harness Bellwether cannot resume. */
  resume?: {
    args(session: HarnessSession): string[];
    /** The session a transcript path names, for a record written before Bellwether kept the session. */
    fromTranscript?(file: string): HarnessSession;
  };
  /**
   * Whether Bellwether brings a session of this harness back as a session of
   * its own, which `bellwether resume` does and a consultation does. A parent
   * session runs in pi or Claude Code, so only those entries set it. A harness
   * without it still resumes as a child, through its `resume` flag.
   */
  resumesOwnSession?: true;
  /** The startup dialogs a spawn answers for the person, which no API reaches. */
  startup?: StartupDialogSet;
  /**
   * How the harness leaves its own prompt when somebody asks it to: the key
   * presses herdr sends, which take effect only with an empty input box. A
   * pair that must arrive together travels in one call, as Claude Code asks of
   * its two ctrl+d presses. A restart sends these only to start the same
   * session in the pane the harness already had, so a harness whose entry
   * names no keys is restarted in a new tab instead (issue #420).
   */
  quit?: {
    keys: readonly string[];
    /**
     * The question the harness asks instead of leaving while work it started
     * runs in the background, and the option that keeps that work (issue
     * #573). A restart answers it with `keep` and refuses with the count,
     * rather than wait out its bound with the question on screen. The option
     * that detaches that work is never chosen: the answer goes by label, so an
     * order the harness changes cannot select it.
     */
    background?: { asks: RegExp; keep: string };
  };
  /**
   * How the harness compacts its session (agent_compact), or absent when it
   * cannot. `typed` asks the harness with its own slash command in the
   * session's pane, for a harness with no compaction API; `adapter` asks the
   * session's Bellwether adapter, whose harness compacts for it. `boundary`
   * matches the transcript line one compaction leaves, which is the proof the
   * compaction ran.
   */
  compact?: {
    via: 'typed' | 'adapter';
    boundary: RegExp;
    /** The command a typed harness takes, with the caller's instructions after it. */
    command?(instructions?: string): string;
    /**
     * The longest line the harness takes as a command, `command` included, in
     * UTF-16 units as `String.length` counts. A longer one arrives as a paste,
     * which the model reads as a message, so Bellwether refuses it untyped
     * (issue #926). Measured, never guessed: the entry says how.
     */
    typedMax?: number;
  };
  /**
   * Set when the harness's launch takes the child's read set, as Claude Code's
   * settings file does. A spawn or restart that names `reads` for a harness
   * without it is refused, because nothing would carry the paths.
   */
  launchReads?: true;
  /**
   * Set when the harness's launch takes a settings document of its own, as
   * Claude Code's `--settings` file does. A route that names `--settings` in
   * its `harnessArgs` for this harness has that document folded into the
   * child's own, so one flag reaches the harness. A route that names one for
   * a harness without this is refused, because nothing would take it.
   */
  launchSettings?: true;
  /**
   * The line the harness prints when it stops at startup on an error it
   * cannot recover from, and then waits at its prompt. With it, a spawn waits
   * for the child's first status and fails on this line (issue #130).
   */
  startupFatal?: RegExp;
  classify: Classification;
  /**
   * Set for a harness whose runs live on a server of its own rather than in a
   * pane (docs/pest.md). Such a child has no pane id, herdr never hears of it,
   * and a verb that needs a pane, such as a restart or a move, refuses it.
   */
  runs?: ServerRuns;
  /**
   * How a task the model started differs from the harness's own children, such
   * as a status line, a hook or an MCP server. A harness that leaves this out
   * has each shell under it counted as the model's.
   */
  tasks?: TaskEvidence;
  /** Whether agent_move can copy and resume this harness's session on another machine. */
  movable: boolean;
  /**
   * A note for the spawn reply about how the child was started, given the
   * caller's own extra arguments, such as what an opt-in flag costs. The
   * reply prints it at the moment the caller turns the flag on.
   */
  spawnNote?(child: Pick<ChildRecord, 'name' | 'kind' | 'store'>, args: string[]): string | undefined;
  /**
   * The pair the harness's own settings save as its default for a new session
   * in `cwd` on this machine, which a spawn with no pair passes as flags
   * (issue #189). `over` is what the harness would take without the flags,
   * when that differs from the saved default.
   */
  savedPair?(cwd: string | undefined): { provider: string; id: string; setting: string; over?: string } | undefined;
  /** A line for the spawn reply about which model the child runs on. */
  modelNote?(child: Pick<ChildRecord, 'name' | 'kind' | 'model' | 'host' | 'cwd' | 'route'>): string | undefined;
}
