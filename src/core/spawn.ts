// Starting a child. The order follows the design: write the registry record
// first, then create the tab with the Bellwether environment, then ask herdr
// to start the harness in the tab's root pane, then watch the new pane.
import { socketOfClient } from './herdr-link.ts';
import { briefDelivered, briefOnLaunch, firstBriefs } from './delivery.ts';
import { launchEnvRefusalIn, refuseLaunchEnv } from './channel-env.ts';
import { acquired } from './authority.ts';
import { HerdrApiError, type HerdrClient } from './herdr-client.ts';
import { BLANK_SCREEN } from './screen.ts';
import { LOCAL_HOST, farSessionOf } from './machine.ts';
import { missingIntegration, noSessionWarning } from './herdr-integration.ts';
import { newChildId } from './outbox.ts';
import { PI_EXTENSION_ENV } from './pi-extension.ts';
import { writeBrief, writeBriefIn } from './brief.ts';
import { forgetUnranSession, learnChild } from './knowledge-lineage.ts';
import { store } from './store/index.ts';
import { CONSULT_DELIVER_ENV, KNOWLEDGE_BRIEF_LINE, consultEnvironment, knowledgeKey } from './knowledge.ts';
import { briefHoldMs, deliverBrief, deliveryNote } from './brief-delivery.ts';
import type { Inbox } from './send.ts';
import { promptPath } from './paths.ts';
import { DEFAULT_MAX_DEPTH, ownChildRecord, tooDeep } from './depth.ts';
import { droppedNote, farEnvironment, type DroppedVariable } from './relay-env.ts';
import { resolveInactiveMs } from './inactivity.ts';
import { removeChildFiles } from './mcp-config.ts';
import { argValue } from './args.ts';
import { serversRefusal } from './tool-source.ts';
import { joinArgs, asksLate, auditArgs, harnessWords, spawnArgsRefusal, spawnPlan } from './launch-args.ts';
import { writeDaemonLog } from './daemon-record.ts';
import { launchList } from './channel-config.ts';
import { fallbackChannels, launchChannels } from './channels.ts';
import { harnessFor, requireHarness, spawnRefusal, type ChildFiles, type HarnessEntry, type HarnessHooks, type RouteSettings } from './harnesses/index.ts';
import { recordDecisions, removeChild, updateChild, upsertChild } from './registry.ts';
import { detectRefused, StartupDialogRefused, watchStartup, type StartupDialog, type StartupWatch } from './startup-dialogs.ts';
import { agentNameOf, sessionFrom } from './transcript.ts';
import { fatalLine, ForegroundTracker, HarnessStartFailed, processInfoOf, startupQuote, type StartOutcome } from './start-check.ts';
import type { RemoteRegistration } from './remote.ts';
import { FarChannelRefused, undecidedFlagsNote, type FarChannelAsk } from './far-channels.ts';
import { callerSettings, withCallerSettings } from './caller-settings.ts';
import { BARE, bareLaunch, inPlaceLine, launchLine, pairNeedsRoute, placedConfig, resolveRouteHere, resolveRouteOn, routeEnvironment, routeHere, routeLabel, routeLaunch, routedArgsRefusal, routeSettings, routesFor, sessionRoute, ROUTE_ENV, ROUTE_KEY_FILE_ENV, ROUTE_TIER_ENV, type FarRoute, type InPlaceStart, type PlacedRoute, type RouteChange, type RouteConfig, type RouteLaunch } from './routes.ts';
import { chooseLaunchSession, exitedOnFlag, FlagRefused, launchIdOf, observedNote } from './launch-session.ts';
import { openChildTab, parseWorkspaces, placeChild, undoChildTab, type ChildTab, type WorkspaceEntry } from './workspace.ts';
import { declaredWorktree, refuseMainClaim, type FarMainWorktree } from './retire.ts';
import type { ChannelChange, ChannelPlan, ChildRecord, ChildRoute, DialogDecision, ModelPair, ParentRecord } from './types.ts';
import { firstRun, harnessSeen, holdEvents, paneOpened, releaseEvents, sessionSeen, statusSeen } from './incarnation.ts';
import { agentNamed, firstPlacement, tabLanded } from './placement.ts';
import { busyAt, firstTurn, statusChanged, toolsChosen, transcriptFound } from './turn.ts';

/** How deep a Bellwether child may spawn. The design starts at 2. */
export { DEFAULT_MAX_DEPTH } from './depth.ts';

export { harnessOf } from './harnesses/index.ts';
export { argValue } from './args.ts';

export interface SpawnOptions {
  kind: string;
  name: string;
  cwd?: string;
  prompt?: string;
  model?: string;
  /**
   * The route to launch through: a name from this machine's routes file, or
   * `none` for a bare start. On a route, model names the route's tier.
   */
  via?: string;
  /** A file holding the key the route's launcher runs under. Its path travels, never its contents. */
  keyFile?: string;
  /** The pi provider for the model. pi needs both, so one without the other is refused. */
  provider?: string;
  /** The provider and model the parent runs on, which a pi child inherits when the caller names neither. */
  parentModel?: ModelPair;
  /**
   * The route the calling session reports about itself, for a session whose
   * child record this daemon does not hold, such as one on another machine.
   * A bare pi child inherits it with the pair, so the launcher supplies the
   * key that pair's provider reads (#401).
   */
  callerRoute?: ChildRoute;
  args?: string[];
  focus?: boolean;
  /** Minutes of quiet before the child counts as stuck. */
  stuckMinutes?: number;
  /** Paths the child reads beside its working directory and the Bellwether home, checked by `checkReads`. */
  reads?: string[];
  /**
   * Channel entries this launch adds to the child's line beside the list its
   * machine holds (issue #574). A child on this machine takes them as they
   * are; a child on another machine sends the names, and that machine checks
   * that each one can load there before the tab opens. The record keeps them,
   * so every later restart keeps them on the line.
   */
  addChannels?: string[];
  /**
   * Minutes of no observable activity before the parent is told. Defaults to
   * five and is clamped to one minute through twenty-four hours. It cannot
   * switch the notification off.
   */
  inactiveMinutes?: number;
  /**
   * The workspace to open the tab in: "new" for one of the child's own, or an
   * existing workspace's id or label on the child's machine. Omitted, a child
   * on this machine opens in the parent's workspace, as before.
   */
  workspace?: string;
  /** The label of a new workspace. Defaults to the child's name. Only with workspace "new". */
  workspaceLabel?: string;
  /**
   * The spawn's claim that the worktree holding `cwd` is the child's, made for
   * it, so retirement removes it with the branch once the child is gone
   * (issues #341, #328). Without it, retirement leaves that directory alone.
   */
  ownsWorktree?: boolean;
  /** Bellwether built the claimed worktree itself, linked and on a branch of its own, as a workflow does for a step, so there is no claim of a parent's to check. */
  builtWorktree?: boolean;
  /** The new child's ceiling: the deepest generation its own descendants may reach. */
  maxDepth?: number;
  /** The spawning session's own ceiling, which the new child's depth may not pass. Defaults to maxDepth. */
  spawnerCeiling?: number;
  /** How long the startup dialogs may take. Tests shorten it. */
  startupTimeoutMs?: number;
  /** How long a screen takes to redraw after a key. Tests shorten it. */
  redrawMs?: number;
  /** How long the start waits for the first status of a harness that can stop on a fatal error. Tests shorten it. */
  confirmMs?: number;
  /**
   * The herdr host to start the child on: `local`, or a saved herdr machine.
   * The caller passes the client for that host.
   */
  host?: string;
}

export interface SpawnResult {
  child: ChildRecord;
  /** Which provider and model a pi child runs on, and why, for the spawn reply. */
  modelNote?: string;
  /** What the child's harness entry says about how it was started, for the spawn reply. */
  harnessNote?: string;
  /** The variables the child's machine left out of its tab, by name and reason, for the spawn reply. */
  envNote?: string;
  link: string;
  /** The startup dialogs the spawn answered, in order. */
  answered?: StartupDialog[];
  /** The answers that decided something, which the reply gives the parent. They are on the record, marked told. */
  decisions?: DialogDecision[];
  /** Why the spawn could not confirm the child took its brief, for the spawn reply. */
  startNote?: string;
  /** Which path carried the brief, for the spawn reply. */
  briefNote?: string;
  /** That the child's session id was observed after the launch rather than chosen before it, and why, for the spawn reply. */
  sessionNote?: string;
  /** A warning that herdr on the child's machine lacks the integration that reports its session, for the spawn reply. */
  integrationNote?: string;
  /** Which machine's routes file defined the route the child runs on, for the spawn reply. */
  routeNote?: string;
  /** That the child inherited its parent's route, and why, for the spawn reply. */
  inheritNote?: string;
  /** Every line of the machine's channel config this launch skipped, for the spawn reply (issue #572). */
  channelNote?: string;
}

/** How long the watcher holds the events of a new child that shows startup dialogs. Longer than the dialog wait. */
export const STARTUP_HOLD_MS = 45_000;

/** How long the spawn waits for a child to get past its startup dialogs. */
export const STARTUP_TIMEOUT_MS = 30_000;

/**
 * The arguments a child harness starts with, from its registry entry. The
 * brief text is never one of them. A harness whose entry has a launch prompt
 * gets one line that points at the brief file; any other gets no brief on its
 * launch line, and the start sends the brief as a message once it runs.
 */
export function childArgs(kind: string, options: Pick<SpawnOptions, 'model' | 'provider' | 'args'>, files: ChildFiles = {}, extra: { session?: ChildRecord['session']; resume?: string[]; origin?: ChildRecord['origin']; channels?: readonly string[]; admitted?: readonly string[] } = {}): string[] {
  const entry = requireHarness(kind);
  const { briefFile: _brief, ...withoutBrief } = files;
  return entry.launchArgs({ model: options.model, provider: options.provider, extra: options.args && harnessWords(kind, options.args), files: entry.brief.launch ? files : withoutBrief, ...extra });
}

/**
 * The provider and model a pi child starts with. A caller that names both
 * wins, in the spawn's fields or in its extra arguments. Half a pair is
 * refused, because pi would pair it with whatever provider it defaults to.
 * With neither named, the child inherits the parent's pair. With the parent's
 * pair unknown too, a child on this machine gets the harness's saved default,
 * read from its settings, rather than whatever else the harness would take on
 * its own, such as the first entry of pi's enabledModels (issue #189). With no
 * saved default, or on another machine, no flag is passed and pi picks.
 */
export function chooseChildModel(options: Pick<SpawnOptions, 'kind' | 'name' | 'model' | 'provider' | 'args' | 'parentModel' | 'cwd' | 'host'>): NonNullable<ChildRecord['model']> | undefined {
  if (requireHarness(options.kind).chosenBy !== 'pair') {
    if (options.provider) throw new Error(`${options.name} was not started: provider applies to a pi child, and this is a ${options.kind} child. Put the provider in model if the harness takes one.`);
    return undefined;
  }
  const provider = options.provider ?? argValue(options.args, '--provider');
  const model = options.model ?? argValue(options.args, '--model');
  const parent = options.parentModel;
  const instead = parent ? `or neither to run on this session's ${parent.provider} / ${parent.id}` : `or neither to run on pi's own default`;
  if (provider && model) return { provider, id: model, source: 'caller' };
  if (model) throw new Error(`${options.name} was not started: pi needs a provider with the model ${model}, and Bellwether does not guess one. Pass provider too, ${instead}.`);
  if (provider) throw new Error(`${options.name} was not started: pi needs a model with the provider ${provider}, and Bellwether does not guess one. Pass model too, ${instead}.`);
  if (parent) return { ...parent, source: 'parent' };
  if ((options.host ?? LOCAL_HOST) !== LOCAL_HOST) return undefined;
  const saved = requireHarness(options.kind).savedPair?.(options.cwd);
  return saved ? { provider: saved.provider, id: saved.id, source: 'saved', setting: saved.setting, ...(saved.over ? { over: saved.over } : {}) } : undefined;
}

/**
 * The route a bare child of this session starts on, and the tier and key file
 * it carries, or undefined when it starts bare as before. Only a harness the
 * caller's pair decides, pi, is inherited: a claude or codex child takes no
 * pair from its parent, so it takes no route either. The route runs the child's
 * kind, or this file would refuse it anyway.
 */
export function inheritable(
  parent: ParentRecord,
  options: Pick<SpawnOptions, 'kind' | 'callerRoute' | 'parentModel'>,
  host: string,
): ChildRoute | undefined {
  if (requireHarness(options.kind).chosenBy !== 'pair') return undefined;
  const own = parent.depth === 0 ? undefined : ownChildRecord(parent, {});
  const route = sessionRoute(own?.child, options.callerRoute);
  if (!route) return undefined;
  // The child's own machine answers for a route there when it starts, and only
  // this machine's file can say whether the route runs pi here.
  const config = host === LOCAL_HOST ? routeHere(route.name) : undefined;
  if (config && !(config.harnesses ?? ['claude', 'pi', 'codex']).includes(options.kind)) return undefined;
  // A session that switched model within its route runs on a tier the record
  // does not name, and that tier is the one its child should keep.
  const moved = options.parentModel?.id && config?.tiers?.includes(options.parentModel.id) ? options.parentModel.id : undefined;
  const tier = moved ?? route.tier;
  // A key file's path belongs to the machine the session runs on, so it
  // crosses only to a child on that same machine.
  const keyFile = host === LOCAL_HOST ? route.keyFile : undefined;
  return { name: route.name, ...(tier ? { tier } : {}), ...(keyFile ? { keyFile } : {}) };
}

/** Whether the caller named any of what decides how its child starts, which keeps the child bare. */
export function namedStart(options: Pick<SpawnOptions, 'via' | 'model' | 'provider'>): boolean {
  return Boolean(options.via?.trim() || options.model || options.provider);
}

/** The line of a spawn reply that says which model the child runs on, when its harness has one to say. */
export function modelNote(child: Pick<ChildRecord, 'name' | 'kind' | 'model' | 'host' | 'cwd'>): string | undefined {
  return requireHarness(child.kind).modelNote?.(child);
}

/**
 * Record a child on the machine it runs on, so that machine's daemon carries
 * its reports back here, and copy its brief there when it has one.
 */
export type RegisterRemote = (child: ChildRecord, brief?: string, settings?: RouteSettings, channels?: FarChannelAsk) => Promise<RemoteRegistration>;

export interface SpawnHooks {
  /** Drop whatever the watcher holds for a child whose spawn failed. */
  forget?: (childId: string) => void;
  /** Register a child on another machine. Without it, such a child cannot report or get a brief. */
  registerRemote?: RegisterRemote;
  /** Ask another machine what its routes file says, for a child that starts there. Without it, such a route cannot resolve. */
  resolveRemoteRoute?: FarRoute;
  /** Ask another machine whether a directory there sits in a main worktree. Without it, a claim on one there is refused as unchecked. */
  remoteMainWorktree?: FarMainWorktree;
  /** Remove what the registration wrote on the child's machine, for a spawn that failed after it. */
  cleanupRemote?: (child: ChildRecord) => Promise<void>;
  /** Where this package's pi extension is. Tests point it at a missing file. */
  piExtension?: () => string;
  /** The workspaces on the parent's machine, so a local id passed for a remote child is refused by name. */
  localWorkspaces?: () => Promise<WorkspaceEntry[]>;
  /** How a harness with a store of its own is checked and found. Tests point it at a fixture store and a scripted version. */
  harness?: HarnessHooks;
  /** The daemon's way into the child's session, which carries its brief. Without it, the brief is typed into the pane. */
  inbox?: Inbox;
  /** Who sends the brief, as the child reads it. */
  from?: string;
  /**
   * A check that runs right before the child record lands, with nothing
   * awaited between the two, so a check of a count that record changes is
   * atomic with its write. A workflow checks its budget and its owner's
   * standing here (docs/design/workflows.md, "The budget"). A throw refuses
   * the spawn, with no record and no tab.
   */
  beforeRecord?: (child: ChildRecord) => void;
}

/** The files a child starts with, wherever it runs. */
/** What a launch knows about the channels a child on another machine will load (issue #574). */
export interface ChannelStart {
  /** What this launch asks to change, which only a spawn does. */
  change?: ChannelChange;
  /** What the child's record says an earlier launch decided. */
  plan?: ChannelPlan;
  /** Every entry the child's own command line reported. */
  reported?: string[];
}

export interface ChildStartFiles extends ChildFiles {
  /** Whether the child's machine holds files that must go with the child. */
  registered: boolean;
  /** The variables of the harness entry that the child's machine left out of its tab. */
  envDropped?: DroppedVariable[];
  /**
   * What the child's machine decided about its channels (issue #574), when it
   * decided there. Undefined for a child on this machine, whose launch the
   * caller builds, and for a machine that predates the question.
   */
  channelPlan?: ChannelPlan;
  /** Why that machine could not decide them, for the spawn reply. */
  channelNote?: string;
  /** Every entry that machine's launch line names, which is what the child loads. */
  launchChannels?: string[];
  /**
   * The entries that machine loads without a dialog, decided there from its
   * own policy (issue #714). Undefined for a child on this machine, and for a
   * machine that did not say, whose launch then loads each entry on the
   * development flag.
   */
  admitted?: string[];
}

/**
 * Write the files a child starts with, on the machine it runs on, as its
 * harness's entry says. A child on this machine gets them here: its tool
 * files first, so a missing pi extension writes nothing, then its brief. A
 * child on another machine is registered there first, and that machine
 * writes them: its brief arrives over the SSH transport, on standard input,
 * so the harness is pointed at a file that exists where it runs. The
 * environment the entry gives the tab comes back from that machine in the same
 * registration, computed there. A child
 * whose brief or tools cannot be set up is not started, because it would run
 * with no task or no way to report: this throws.
 *
 * Every brief also lands in this machine's prompts directory under its number
 * (`promptPath(child.id, briefNumber)`), wherever the harness reads it, so a
 * person and a later resume find each one the child was given.
 */
export async function childStartFiles(parent: ParentRecord, child: ChildRecord, prompt: string | undefined, register?: RegisterRemote, piExtension?: () => string, model?: string, settings?: RouteSettings, briefNumber = 1, channels?: ChannelStart): Promise<ChildStartFiles> {
  const entry = requireHarness(child.kind);
  const reports = entry.reports;
  if (reports.via === 'none') throw new Error(spawnRefusal(entry, child.name));
  if ((child.host ?? LOCAL_HOST) === LOCAL_HOST) {
    const tools = reports.local(child, { env: childEnv(parent, child), model, piExtension, ...(settings ? { settings } : {}) });
    // A harness whose channels a variable would silence is refused here, on the
    // machine that runs it, before its brief is written (channel-env.ts).
    refuseLaunchEnv(entry, child.name, { ...(child.cwd ? { cwd: child.cwd } : {}), env: { ...process.env, ...tools.env }, ...(tools.claudeSettingsFile ? { settingsFiles: [tools.claudeSettingsFile] } : {}) });
    const history = prompt === undefined ? undefined : writeBrief(child.id, prompt, briefNumber);
    const briefFile = prompt === undefined ? undefined : entry.brief.where === 'workdir' && child.cwd ? writeBriefIn(child.cwd, child.id, prompt, briefNumber) : history;
    return { ...tools, ...(briefFile ? { briefFile } : {}), registered: false };
  }
  if (!reports.remote) throw new Error(`${child.name} was not started on machine ${child.host}: ${reports.remoteRefusal ?? `Bellwether cannot give a ${entry.kind} child on another machine its tools`}. Omit machine.`);
  const needsExtension = reports.remote === 'piExtension';
  if (!register) {
    if (needsExtension) throw new Error(`${child.name} was not started on machine ${child.host}: this session cannot register children there, so Bellwether cannot name the ${entry.label} extension it would load.`);
    if (prompt !== undefined) throw new Error(`${child.name} was not started on machine ${child.host}: this session cannot register children there, so its brief cannot reach that machine.`);
    throw new Error(withoutIdentity(child, 'this session cannot register children there'));
  }
  // The channels this launch names, decided on the machine that will load
  // them (issue #574). Only names cross, and that machine checks each one can
  // load there, so a name it cannot load fails here, before the tab opens.
  const ask: FarChannelAsk = {
    kind: child.kind,
    machine: child.host ?? LOCAL_HOST,
    ...(child.cwd ? { cwd: child.cwd } : {}),
    ...(channels?.change ? { change: channels.change } : {}),
    ...(channels?.plan ? { plan: channels.plan } : {}),
    ...(channels?.reported?.length ? { reported: channels.reported } : {}),
  };
  let registration: RemoteRegistration;
  try {
    registration = await register(child, prompt, settings, ask);
  } catch (error) {
    // The machine that would run the child refused an entry it cannot load, and
    // worded why. It leads, because the caller can drop that entry or install it
    // there (issue #574).
    if (error instanceof FarChannelRefused) throw new Error(`${child.name} was not started on machine ${child.host}: ${error.message}`);
    // That machine refuses a launch whose environment would silence its
    // channels, and that refusal leads over the wrapper of a failed command.
    const refused = launchEnvRefusalIn((error as Error).message);
    if (refused) throw new Error(`${child.name} was not started on machine ${child.host}: ${refused}`);
    if (needsExtension) throw new Error(`${child.name} was not started on machine ${child.host}, because Bellwether could not register it there to name the ${entry.label} extension it would load: ${(error as Error).message}`);
    if (prompt !== undefined) throw new Error(`${child.name} was not started on machine ${child.host}, because its brief could not be copied there: ${(error as Error).message}`);
    throw new Error(withoutIdentity(child, `Bellwether could not register it there: ${(error as Error).message}`));
  }
  if (prompt !== undefined) writeBrief(child.id, prompt, briefNumber);
  return {
    ...(registration.brief ? { briefFile: registration.brief } : {}),
    ...(reports.remote === 'mcpConfig'
      ? {
          mcpConfigFile: registration.mcpConfig,
          ...(registration.claudeSettings ? { claudeSettingsFile: registration.claudeSettings } : {}),
          toolSource: registration.toolSource ?? { server: 'per-child' as const, suppressed: [], unchecked: `the Bellwether on machine ${child.host} predates this check, so a Bellwether plugin or server there may still add a second set of tools` },
        }
      : {}),
    ...(needsExtension && registration.piExtension ? { piExtension: registration.piExtension } : {}),
    ...(registration.env && Object.keys(registration.env).length ? { env: registration.env } : {}),
    ...(registration.envDropped?.length ? { envDropped: registration.envDropped } : {}),
    ...(registration.channelPlan ? { channelPlan: registration.channelPlan } : {}),
    ...(registration.launchChannels ? { launchChannels: registration.launchChannels } : {}),
    ...(registration.admitted ? { admitted: registration.admitted } : {}),
    ...(registration.channelNote ? { channelNote: registration.channelNote } : {}),
    registered: true,
  };
}

/**
 * The files a child of a parent on another machine starts with on this
 * machine, as its harness's entry says: a Claude Code child's own server, with
 * whatever keeps this machine's other Bellwether servers from adding a second
 * set, or the extension a pi child loads. The variables the entry gives the
 * tab come back less those that belong to one machine, which `dropped` names.
 * `bellwether relay-register` writes them at a spawn, and the daemon here
 * writes them again for a restart the parent asks for over the relay.
 */
export function farChildFiles(child: Pick<ChildRecord, 'id' | 'kind' | 'cwd' | 'reads'> & { name?: string }, settings?: RouteSettings): ChildFiles & { env: Record<string, string>; dropped: DroppedVariable[] } {
  const reports = harnessFor(child.kind)?.reports;
  const tools = reports && reports.via !== 'none' && reports.remote ? reports.local({ id: child.id, cwd: child.cwd, host: LOCAL_HOST, ...(child.reads?.length ? { reads: child.reads } : {}) }, { env: {}, farEnd: true, ...(settings ? { settings } : {}) }) : undefined;
  // This machine runs the child, so its own settings and environment decide
  // whether the harness can take a channel message here.
  const entry = harnessFor(child.kind);
  if (entry) refuseLaunchEnv(entry, child.name ?? child.id, { ...(child.cwd ? { cwd: child.cwd } : {}), env: { ...process.env, ...tools?.env }, ...(tools?.claudeSettingsFile ? { settingsFiles: [tools.claudeSettingsFile] } : {}) });
  const { env, dropped } = farEnvironment(tools?.env);
  return { ...tools, env, dropped };
}

/** Why a child of this harness cannot take `reads`. */
export function readsRefusal(entry: Pick<HarnessEntry, 'label'>, name: string): string {
  return `${name} was not started: reads lists paths for the child's launch settings, and a ${entry.label} child's launch takes no read set. Drop reads, or name the paths in the brief.`;
}

/**
 * Refuse a spawn of a kind whose child could not report, or whose harness
 * says it cannot work here, before anything is written.
 */
async function checkHarness(entry: HarnessEntry, options: SpawnOptions, model: string | undefined, hooks: HarnessHooks, herdr: HerdrClient): Promise<void> {
  const refused = spawnRefusal(entry, options.name);
  if (refused) throw new Error(refused);
  if (options.reads?.length && !entry.launchReads) throw new Error(readsRefusal(entry, options.name));
  await entry.preflight?.({ name: options.name, cwd: options.cwd, model, host: options.host ?? LOCAL_HOST, herdr, args: options.args ?? [] }, hooks);
}

/**
 * What `agent_spawn` checks before it writes a record, and what it decided:
 * the depth, the harness, the route the child starts on, its model, and the
 * workspace it lands in. Nothing is written and nothing is created, so
 * `cron_add` runs the same checks at the time it takes a job (issue #630),
 * and a spawn and a scheduled job refuse the same call in the same words.
 */
export async function spawnPreflight(client: HerdrClient, parent: ParentRecord, options: SpawnOptions, signal?: AbortSignal, hooks: SpawnHooks = {}) {
  const depth = parent.depth + 1;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const spawnerCeiling = options.spawnerCeiling ?? maxDepth;
  if (depth > spawnerCeiling) throw new Error(tooDeep(parent, spawnerCeiling, options.name));

  // Refused before the record, so a wrong route or half a pair leaves nothing behind.
  const entry = requireHarness(options.kind);
  const host = options.host ?? LOCAL_HOST;
  // A child whose run lives on its harness's server has no tab, no launcher and
  // no provider of Bellwether's choosing: its harness's own configuration picks
  // the provider and supplies the key (docs/pest.md).
  if (entry.runs) {
    if (options.via?.trim() && options.via.trim() !== BARE) throw new Error(`${options.name} was not started: a ${entry.label} child runs on ${entry.label}'s own server, which no route's launcher starts, and ${entry.label}'s own configuration picks the provider. Drop via.`);
    if (options.provider) throw new Error(`${options.name} was not started: ${entry.label}'s own configuration picks the provider for a model, and Bellwether passes only model. Drop provider.`);
    if (options.keyFile) throw new Error(`${options.name} was not started: ${entry.label}'s own configuration supplies the key, and Bellwether never handles one for it. Drop key_file.`);
    if (options.workspace?.trim() || options.workspaceLabel !== undefined) throw new Error(`${options.name} was not started: a ${entry.label} child has no pane, so it opens in no workspace. Drop workspace.`);
  }
  // A bare pi child takes its parent's provider and model, so it takes the
  // route that pair runs on too, unless the caller names one of the three
  // (#401). The route is the session's own child record here, or what its tab
  // reports about itself when that record lives on another machine.
  const inherited = namedStart(options) ? undefined : inheritable(parent, options, host);
  const ask = inherited
    ? { via: inherited.name, ...(inherited.tier ? { model: inherited.tier } : {}), ...(inherited.keyFile ? { keyFile: inherited.keyFile } : {}) }
    : { via: options.via, model: options.model, keyFile: options.keyFile };
  // The route resolves on the machine the child will run on: this machine's
  // file for a child here, and that machine's own file for one there, asked
  // over SSH. A route name crosses, never a launcher's definition.
  let resolved: PlacedRoute;
  try {
    resolved = await resolveRouteOn(host, { name: options.name, kind: options.kind, ...ask }, hooks.resolveRemoteRoute);
  } catch (error) {
    // An inherited route the machine that runs the child does not define is a
    // refusal about this session's own route, and says so.
    if (!inherited) throw error;
    throw new Error(`${options.name} was not started: it would have inherited route ${routeLabel(inherited)} from this session, and ${(error as Error).message.replace(`${options.name} was not started: `, '')} Pass via, or pass via ${BARE} with a provider and model of its own, to start it another way.`);
  }
  const argsRefused = resolved.route ? routedArgsRefusal(`${options.name} was not started:`, resolved.route.name, options.kind, options.args) : undefined;
  if (argsRefused) throw new Error(argsRefused);
  if (resolved.route && options.provider) throw new Error(`${options.name} was not started: provider applies to a bare pi start, and on route ${resolved.route.name} the tier picks the model. Drop provider, or pass via ${BARE}.`);
  // On a route the tier goes to the launcher, so the harness gets no model of its own.
  const harnessOptions: SpawnOptions = { ...options, model: resolved.harnessModel };
  const chosen = resolved.route ? undefined : chooseChildModel(harnessOptions);
  // A bare pi child whose provider reads a variable that only a route's
  // launcher exports would fail every turn. Refuse it here, before the
  // record, and name the route (#401).
  // Only a pair Bellwether chose is refused: a caller that names both has made
  // a decision, and a turn that fails on it is reported like any other.
  if (!resolved.route && chosen && entry.chosenBy === 'pair' && chosen.source !== 'caller') {
    const refusal = pairNeedsRoute({
      name: options.name,
      host,
      provider: chosen.provider,
      ...(chosen.id ? { model: chosen.id } : {}),
      ...(inherited && chosen.source === 'parent' ? { inherited } : {}),
      source: chosen.source,
      routes: routesFor(undefined),
    });
    if (refusal) throw new Error(refusal);
  }
  const launchVia = resolved.route ? { route: resolved.route, config: placedConfig(resolved, options.name) } : undefined;
  const inheritNote = inherited ? `The route came from this session: a bare pi child takes this session's provider and model, and the launcher of route ${routeLabel(resolved.route ?? inherited)} supplies the key that pair reads.` : undefined;
  const harnessHooks = hooks.harness ?? {};
  // On a route the tier picks the model, so the check sees the model the harness itself gets.
  await checkHarness(entry, options, harnessOptions.model, harnessHooks, client);
  if (options.ownsWorktree && !options.builtWorktree) await refuseMainClaim({ name: options.name, verb: 'started', host, dir: options.cwd }, hooks.remoteMainWorktree);
  // A warning, not a refusal: the child runs and reports, but without the
  // integration herdr reports no session, so nothing can reopen it later.
  const unseen = entry.runs ? undefined : await missingIntegration(client, entry);
  // The workspace is settled before the record too, so a name that matches
  // nothing leaves nothing behind. Nothing is created yet. A child with no
  // pane takes no workspace, and herdr is not asked.
  const placement = entry.runs ? undefined : await placeChild({
    workspace: options.workspace,
    label: options.workspaceLabel,
    childName: options.name,
    host,
    parentWorkspaceId: parent.workspaceId,
    childWorkspaces: async () => parseWorkspaces(await client.workspaceList(signal)),
    localWorkspaces: hooks.localWorkspaces,
  });
  return { entry, host, depth, maxDepth, resolved, harnessOptions, chosen, launchVia, inheritNote, unseen, placement };
}

/** What `spawnPreflight` decided, which the spawn then acts on. */
export type SpawnPlan = Awaited<ReturnType<typeof spawnPreflight>>;

/**
 * Start a child. A harness in the tab that is older than the one the daemon
 * asked exits on the flag that names its session, and that spawn is undone
 * whole, its record, its tab and any event about it. The child is then started
 * once more without the flag, as a new record, so nothing of the first start
 * can speak for the second.
 */
export async function spawnChild(client: HerdrClient, parent: ParentRecord, given: SpawnOptions, signal?: AbortSignal, hooks: SpawnHooks = {}): Promise<SpawnResult> {
  try {
    return await spawnOnce(client, parent, given, signal, hooks);
  } catch (error) {
    if (!(error instanceof FlagRefused) || signal?.aborted) throw error;
    return spawnOnce(client, parent, given, signal, hooks, error.message);
  }
}

/** One start of a child. With `observed`, the reason its session id is not chosen before the launch. */
async function spawnOnce(client: HerdrClient, parent: ParentRecord, given: SpawnOptions, signal: AbortSignal | undefined, hooks: SpawnHooks, observed?: string): Promise<SpawnResult> {
  // A --settings in the caller's args merges into the child's own settings
  // file rather than replacing it on the line (issue #837).
  const lifted = callerSettings(given.kind, given.args, `${given.name} was not started:`);
  const refused = spawnArgsRefusal(given.kind, lifted.args, `${given.name} was not started:`, (config) => serversRefusal(config, { host: given.host, cwd: given.cwd ?? parent.cwd }));
  if (refused) throw new Error(refused);
  const options: SpawnOptions = { ...given, args: lifted.args };
  const { entry, host, depth, maxDepth, resolved, harnessOptions, chosen, launchVia, inheritNote, unseen, placement } = await spawnPreflight(client, parent, options, signal, hooks);
  const harnessHooks = hooks.harness ?? {};
  const store = entry.session.from === 'store' ? entry.session : undefined;
  // The session id is chosen before the record when the harness that will run
  // takes one, so the record names the session however early herdr is asked.
  const launchSession = observed === undefined ? await chooseLaunchSession(entry, { host, routed: launchVia !== undefined, args: options.args }) : { observed };
  const refuses = launchSession && 'id' in launchSession ? launchIdOf(entry)?.unknown : undefined;
  const now = new Date().toISOString();
  const id = newChildId();
  const chosenSession = store?.mint?.({ id }) ?? (launchSession && 'id' in launchSession ? launchSession.id : undefined);
  // Every session Bellwether starts loads its harness's channel list beside
  // the channels its own line names (issues #561, #572). This comes first, so
  // the record keeps what the launch decided before anything is written. A
  // child on another machine has that machine decide instead (issue #574), and
  // its plan lands on the record before the tab opens.
  const far = host !== LOCAL_HOST;
  const channelChange: ChannelChange | undefined = options.addChannels?.length ? { add: options.addChannels } : undefined;
  const listed = far ? undefined : launchList(options.kind);
  const launched = listed ? launchChannels({ kind: options.kind, list: listed.list, config: listed.config, ...(options.cwd ? { cwd: options.cwd } : {}), ...(channelChange ? { change: channelChange } : {}) }) : undefined;
  let channels = launched?.channels ?? [];
  // The caller's own arguments, which every later restart and resume carries again (issue #884).
  const argPlan = spawnPlan(options.kind, joinArgs(options.args ?? [], lifted.documents.map((document) => `--settings=${document}`)));
  const child: ChildRecord = {
    ...(launched && Object.keys(launched.plan).length ? { channelPlan: launched.plan } : {}),
    ...(argPlan ? { argPlan } : {}),
    ...(chosen ? { model: chosen } : {}),
    ...(resolved.route ? { route: resolved.route } : {}),
    id,
    name: options.name,
    kind: options.kind,
    harness: entry.harness,
    ...firstRun({ paneId: '', host, paneHerdr: host === LOCAL_HOST ? socketOfClient(client) : farSessionOf(client)?.session, cwd: options.cwd, ...(chosenSession === undefined ? {} : { session: { kind: 'id' as const, value: chosenSession } }) }),
    ...acquired('spawn'),
    ...declaredWorktree(options.ownsWorktree === true),
    ...firstPlacement({ at: now }),
    ...firstTurn({ at: now }),
    depth,
    maxDepth,
    stuckMs: options.stuckMinutes === undefined ? undefined : Math.max(1_000, Math.round(options.stuckMinutes * 60_000)),
    ...(options.reads?.length ? { reads: options.reads } : {}),
    inactiveMs: resolveInactiveMs(options.inactiveMinutes),
    // The record names the brief's file, so a resume can tell whether the child read it.
    ...(options.prompt ? firstBriefs(promptPath(id), now) : {}),
    // herdr reports no session for a harness with a store of its own, so the spawn names it.
    ...(store ? { store: store.storePath(harnessHooks, { id }) } : {}),
  };
  // The child is asked for its knowledge entry in the brief itself, so most
  // entries exist without anyone remembering to write one (issue #501).
  const prompt = options.prompt === undefined ? undefined : spawnBrief(options.prompt);
  hooks.beforeRecord?.(child);
  // 1. The record lands before herdr is asked for anything.
  upsertChild(parent.id, child);
  // A run on the harness's own server takes no tab: the record stands, and the
  // server holds the session from here.
  if (entry.runs) return spawnOnServer({ entry, runs: entry.runs, parent, child, prompt, hooks, model: harnessOptions.model, at: now });

  let opened: ChildTab | undefined;
  let startup: StartupWatch | undefined;
  let registered = false;
  let keptBrief: string | undefined;
  // Undo this start whole, the knowledge entry a watcher may have made for its chosen session included.
  const undo = async (keepBrief?: string): Promise<void> => {
    await abandon(client, parent.id, child, opened, hooks, registered, keepBrief);
    if (launchSession && 'id' in launchSession) forgetUnranSession(child, launchSession.id);
  };
  let envNote: string | undefined;
  let started: StartOutcome = { confirmed: true };
  let briefNote: string | undefined;
  let farChannelNote: string | undefined;
  // The entries a far child's machine loads without a dialog, as that machine decided (issue #714).
  let admitted: string[] | undefined;
  try {
    const { registered: there, envDropped, ...files } = await childStartFiles(parent, child, prompt, hooks.registerRemote, hooks.piExtension, harnessOptions.model, withCallerSettings(routeSettings(launchVia?.config, launchVia?.route, options.kind), lifted.documents), 1, channelChange ? { change: channelChange } : {});
    const { briefFile } = files;
    registered = there;
    // What the machine that runs the child decided about its channels, kept on
    // the record before the tab opens: `agent_list`, a later restart and the
    // reply read that machine's decision, never this one's list (issue #574).
    if (far) {
      // A machine from before 0.1.27 cannot read its own list, so this launch
      // names the inbox channel beside Bellwether's own here, and the reply
      // says that machine could not confirm it (issue #635).
      const named = files.launchChannels ? undefined : fallbackChannels(options.kind, { ...(options.cwd ? { cwd: options.cwd } : {}) });
      channels = files.launchChannels ?? named ?? [];
      // That machine's policy decides each entry's flag, and one that did not
      // say gets the flag that loads under any policy (issue #714).
      admitted = files.admitted ?? [];
      const flags = files.admitted ? undefined : undecidedFlagsNote(options.kind, host, channels);
      farChannelNote = [files.channelNote, named?.length ? `The launch names ${named.join(', ')} beside Bellwether's own, which machine ${host} could not confirm it can load.` : undefined, flags].filter(Boolean).join(' ') || undefined;
      updateChild(parent.id, child.id, (entry) => {
        if (files.channelPlan && Object.keys(files.channelPlan).length) entry.channelPlan = files.channelPlan;
        else delete entry.channelPlan;
      });
      if (files.channelPlan && Object.keys(files.channelPlan).length) child.channelPlan = files.channelPlan;
      else delete child.channelPlan;
    }
    envNote = droppedNote(child.name, host, envDropped);
    toolsChosen(child, files.toolSource);
    keptBrief = store ? briefFile : undefined;

    // 2. The tab carries the environment the child needs to find its parent,
    // and whatever its harness's tool files add.
    const env = { ...childEnv(parent, child, files.piExtension), ...files.env };
    // A new workspace is made on the child's machine, through that machine's
    // herdr, and the child runs in its root pane, so it holds no empty shell.
    if (!placement) throw new Error(`${child.name} was not started: the spawn placed it in no workspace`);
    const tab = await openChildTab(client, placement, { cwd: options.cwd, label: child.name, env, focus: options.focus ?? false }, signal);
    opened = tab;
    if (!tab.paneId) throw new Error('herdr created no pane for the child tab');

    paneOpened(child, { paneId: tab.paneId, tabId: tab.tabId });
    tabLanded(child, tab);
    for (const brief of child.briefs ?? []) brief.paneId = tab.paneId;
    // A harness that opens on dialogs the spawn answers, such as Claude Code,
    // has its events held until then, and the status watch opens before the start.
    if (entry.startup) {
      const timeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
      holdEvents(child, new Date(Date.now() + Math.max(STARTUP_HOLD_MS, timeoutMs + 15_000)).toISOString());
      startup = await watchStartup(client, tab.paneId, signal, { timeoutMs, redrawMs: options.redrawMs, dialogs: entry.startup, asksLate: asksLate(options.args ?? []) });
    }
    // A harness that can stop on a fatal error is held the same way while the
    // start waits for its first status, so the parent hears no idle event
    // from a child whose spawn then fails.
    if (entry.startupFatal && !child.startingUntil) holdEvents(child, new Date(Date.now() + ROUTED_START_MS + START_CONFIRM_MS + 15_000).toISOString());
    upsertChild(parent.id, child);

    // 3. Start the harness in the tab's root pane. A tab answers tab.create
    // before its shell is at a prompt, so herdr refuses the start with
    // agent_pane_busy until the shell is ready.
    const args = childArgs(options.kind, { ...harnessOptions, ...(chosen ? { provider: chosen.provider, model: chosen.id } : {}) }, files, { session: child.session, ...(channels.length ? { channels } : {}), ...(admitted ? { admitted } : {}) });
    started = await startHarness(client, { name: child.name, kind: options.kind, paneId: tab.paneId, args, ...(refuses ? { refuses } : {}), ...(entry.startupFatal ? { fatal: entry.startupFatal, confirmMs: options.confirmMs } : {}), ...(launchVia ? { launch: routeLaunch(launchVia.config, launchVia.route, options.kind, args), start: tabStart(child.cwd, env) } : {}) }, signal);

    // The harness's store is the only proof the brief arrived when herdr
    // reports no session for it. A harness that takes a session id was given
    // the minted one; any other gets the id the store found. A session that
    // never shows fails the spawn, which keeps the brief so a person can see
    // what the child was given.
    if (store && child.store && briefFile && child.cwd) {
      try {
        const found = await store.confirm({ store: child.store, ...(child.session ? { session: child.session.value } : {}), cwd: child.cwd, briefFile, since: child.startedAt }, harnessHooks);
        sessionSeen(child, { kind: 'id', value: found });
        // The store showing the prompt is the acknowledgement for a harness
        // that takes no message in its session.
        const first = child.briefs?.find((brief) => brief.n === 1);
        if (first && entry.brief.launch) {
          const delivery = briefOnLaunch(first, `${entry.inbox.via === 'none' ? entry.inbox.reason : `${entry.label} takes its first prompt on its launch line`}, and its own store showed the session with that prompt`, new Date().toISOString());
          briefNote = deliveryNote(child, first, delivery);
        }
        upsertChild(parent.id, child);
      } catch (error) {
        // herdr can read a pane as idle while the harness waits on a dialog
        // its entry refuses, so no status says why the store stayed empty.
        // TODO(api): herdr's status does not name the dialog that holds a
        // pane, and a harness may record nothing of such a dialog. A status that
        // named the dialog, or a harness event for it, would retire this read.
        const screen = entry.startup?.refuse?.length ? (await client.paneRead({ paneId: tab.paneId, source: 'visible', lines: 40 }, signal).catch(() => BLANK_SCREEN)).plain : '';
        const refused = entry.startup && screen ? detectRefused(screen, entry.startup) : undefined;
        const tail = `The brief stays at ${briefFile} for inspection, and the pane is closed.`;
        if (refused) throw new StartupDialogRefused(`${child.name} was not started: ${entry.startup?.harness} stopped on ${refused.name}, which Bellwether never answers: ${refused.why} ${tail}`, refused.id);
        throw new Error(`${child.name} was not started: ${(error as Error).message} ${tail}`);
      }
    }
  } catch (error) {
    startup?.close();
    await undo(keptBrief);
    throw error;
  }

  // 4. Answer the startup dialogs, then let the watcher read the child. The
  // spawn answers yes to the folder-trust question for any folder, because
  // the operator approves every spawn by default. A child still on a dialog
  // when the wait runs out is undone, and the error names the dialog.
  let answered: StartupDialog[] | undefined;
  if (startup) {
    try {
      // herdr can detect a harness in the instant before it exits on the
      // flag. The dialogs then never come, or the release reads as idle, so
      // the exit is looked for whether or not the answers ended well.
      const answers = startup.answer();
      await answers.catch(() => undefined);
      if (refuses && (await exitedOnFlag(client, child.paneId, refuses, { signal, settleMs: EXIT_SETTLE_MS }))) throw new FlagRefused(options.kind);
      answered = await answers;
      recordDecisions(parent.id, child.id, startup.decisions, true);
    } catch (error) {
      startup.close();
      await undo();
      throw error;
    }
    startup.close();
  }

  // 4b. Hand over the brief, now that the harness runs and no startup dialog
  // stands between it and a message: through the child's session, or typed
  // into its pane when that path is not available. A harness that exits
  // before it takes the brief fails the spawn. The watcher holds the child's
  // events meanwhile, so a child idle at its prompt is not reported as done.
  const first = child.briefs?.find((brief) => brief.n === 1);
  if (prompt && first && !entry.brief.launch) {
    const held = new Date(Date.now() + briefHoldMs(hooks.inbox)).toISOString();
    holdEvents(child, held);
    updateChild(parent.id, child.id, (record) => {
      holdEvents(record, held);
    });
    try {
      const handed = await deliverBrief({ herdr: client, parentId: parent.id, child, brief: first, text: prompt, from: hooks.from ?? parent.id, inbox: hooks.inbox, fatal: entry.startupFatal, signal, detectWithinMs: options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS });
      briefDelivered(first, handed.delivery);
      briefNote = handed.note;
    } catch (error) {
      await undo();
      throw error;
    }
  }

  // 5. Record the session and transcript, then hand back the child and its
  // herdr link. The registry is re-read rather than written from the caller's
  // copy, which would erase the child record that upsertChild just added.
  if (!startup) await new Promise((resolve) => setTimeout(resolve, 750));
  try {
    const result = await client.request('agent.get', { target: child.paneId }, { signal });
    const agent = typeof result === 'object' && result !== null ? (result as Record<string, unknown>)['agent'] : undefined;
    const pane = typeof agent === 'object' && agent !== null ? (agent as Record<string, unknown>) : {};
    // A session the spawn chose, or the harness's store showed, stays: the
    // pane may name another agent's. Its transcript is looked up the same way
    // as a session herdr reports.
    const session = child.session ?? sessionFrom(pane['agent_session']);
    if (session) {
      sessionSeen(child, session);
      // A remote child's transcript sits on its own machine's disk.
      if (child.host === LOCAL_HOST) {
        // Claude Code writes its file at the first turn, which can come after
        // this look. The watcher looks again until the file appears.
        const found = entry.conversation.locate(session.value, child.cwd);
        transcriptFound(child, found);
        // With no pair passed, the session file says which default the harness chose.
        const fromSession = !child.model && found.path ? entry.conversation.modelOf?.(found.path) : undefined;
        if (fromSession) child.model = { ...fromSession, source: 'session' };
      }
    }
    const status = pane['agent_status'];
    if (typeof status === 'string' && status) statusSeen(child, status as ChildRecord['lastStatus']);
    agentNamed(child, agentNameOf(pane, child.name));
  } catch {
    // A missed session id only costs the transcript-based summary until the
    // watcher reads it.
  }
  releaseEvents(child);
  updateChild(parent.id, child.id, (entry) => {
    if (child.session) sessionSeen(entry, child.session);
    agentNamed(entry, child.agentName);
    if (child.model && !entry.model) entry.model = child.model;
    transcriptFound(entry, { path: child.transcript, missing: child.transcriptMissing });
    if (statusSeen(entry, child.lastStatus)) statusChanged(entry, new Date().toISOString());
    // The hold ends with the answers, which are activity. The inactivity clock
    // starts here, not at spawn time, so a long dialog does not eat the window.
    if (startup) busyAt(entry, new Date().toISOString());
    releaseEvents(entry);
  });

  // The child's entry exists from the session herdr reports, so a reader finds
  // it months after this parent, its archive and its worktree have gone
  // (issue #501). A far child's entry is its own machine's to write.
  if (child.session) learnChild(parent, child);
  const note = modelNote(child);
  const harnessNote = entry.spawnNote?.(child, options.args ?? []);
  const decisions = startup?.decisions.length ? startup.decisions : undefined;
  const startNote = started.confirmed ? undefined : unconfirmedNote(child, entry.label, started.waitedMs);
  const integrationNote = unseen ? noSessionWarning(unseen, host, child.name) : undefined;
  const routeNote = routeSource(child.route, resolved);
  const sessionNote = launchSession && 'observed' in launchSession ? observedNote(child.name, launchSession.observed, child.session?.value) : undefined;
  return { child, link: herdrLink('pane', child.paneId), answered, ...(sessionNote ? { sessionNote } : {}), ...(decisions ? { decisions } : {}), ...(note ? { modelNote: note } : {}), ...(harnessNote ? { harnessNote } : {}), ...(envNote ? { envNote } : {}), ...(startNote ? { startNote } : {}), ...(briefNote ? { briefNote } : {}), ...(integrationNote ? { integrationNote } : {}), ...(routeNote ? { routeNote } : {}), ...(inheritNote ? { inheritNote } : {}), ...(launched?.note ?? farChannelNote ? { channelNote: launched?.note ?? farChannelNote } : {}) };
}

/**
 * Start a child whose run lives on its harness's own server, after its record
 * landed: its tool files and brief first, as any child's, then the session,
 * created on the server with the brief as its first prompt. No tab opens and
 * herdr is not asked. A start that fails removes the record and the files, so
 * the parent hears nothing about a child that never ran. The session id was
 * chosen before the record, so a retried spawn finds the same session.
 */
async function spawnOnServer(input: { entry: HarnessEntry; runs: NonNullable<HarnessEntry['runs']>; parent: ParentRecord; child: ChildRecord; prompt: string | undefined; hooks: SpawnHooks; model: string | undefined; at: string }): Promise<SpawnResult> {
  const { entry, runs, parent, child, prompt, hooks } = input;
  let briefNote: string | undefined;
  try {
    if (prompt === undefined) throw new Error(`${child.name} was not started: a ${entry.label} session takes its brief as its first prompt, and this spawn has no prompt.`);
    const files = await childStartFiles(parent, child, prompt, undefined, hooks.piExtension, input.model);
    toolsChosen(child, files.toolSource);
    if (!files.briefFile) throw new Error(`${child.name} was not started: its brief was not written`);
    await runs.start({ child, briefFile: files.briefFile, ...(input.model ? { model: input.model } : {}), ...(files.mcpConfigFile ? { mcpConfigFile: files.mcpConfigFile } : {}) });
  } catch (error) {
    removeChild(parent.id, child.id);
    hooks.forget?.(child.id);
    removeChildFiles(child.id, child.cwd);
    const message = (error as Error).message;
    throw new Error(message.startsWith(`${child.name} was not started`) ? message : `${child.name} was not started: ${message}`);
  }
  const started = new Date().toISOString();
  // The server took the brief file as the session's first prompt, and its own
  // status confirmed the session, which is the acknowledgement for a session
  // that no pane shows.
  const first = child.briefs?.find((brief) => brief.n === 1);
  if (first) {
    const delivery = briefOnLaunch(first, `${entry.label} takes the brief file as the session's first prompt, and its server holds the session`, started);
    briefNote = deliveryNote(child, first, delivery);
  }
  updateChild(parent.id, child.id, (record) => {
    harnessSeen(record, started);
    toolsChosen(record, child.toolSource);
    const brief = record.briefs?.find((entry) => entry.n === 1);
    if (brief && first?.delivery) briefDelivered(brief, first.delivery);
    if (child.model && !record.model) record.model = child.model;
  });
  harnessSeen(child, started);
  if (child.session) learnChild(parent, child);
  const harnessNote = entry.spawnNote?.(child, []);
  return { child, link: '', ...(harnessNote ? { harnessNote } : {}), ...(briefNote ? { briefNote } : {}) };
}

/**
 * A spawn's prompt as the child receives it: the task, then the one line that
 * asks for its knowledge entry. A test that compares a brief compares this.
 */
export function spawnBrief(prompt: string): string {
  return `${prompt.trimEnd()}\n\n${KNOWLEDGE_BRIEF_LINE}`;
}

/**
 * The line that says which machine's routes file started a child, for the one
 * that ran on a route another machine defines. Undefined for a child here, and
 * for a bare one, whose start no routes file describes.
 */
export function routeSource(route: ChildRecord['route'], from: { machine: string; file: string } | undefined): string | undefined {
  if (!route || !from || from.machine === LOCAL_HOST) return undefined;
  return `Route ${route.name} is the one machine ${from.machine} defines in ${from.file}, and not one from this machine's routes file, so the launcher that runs there is the launcher an operator installed on ${from.machine}.`;
}

/** What a spawn says of a child that was running but had not shown herdr a status when the wait ended. */
export function unconfirmedNote(child: Pick<ChildRecord, 'name'>, label: string, waitedMs: number): string {
  return `${child.name}'s ${label} was running but had not started a turn or reached its prompt ${Math.round(waitedMs / 1000)} s after the start, so Bellwether could not confirm that it took its brief. It may be slow rather than stuck: an exit or an idle event reaches this session as soon as herdr reports one.`;
}

/**
 * Undo a spawn that never produced a running child. The record goes first, so
 * the watcher finds no child when the tab-closed event arrives and the parent
 * hears nothing about a child that never ran.
 */
async function abandon(client: HerdrClient, parentId: string, child: ChildRecord, opened: ChildTab | undefined, hooks: SpawnHooks, registered: boolean, keepBrief?: string): Promise<void> {
  removeChild(parentId, child.id);
  hooks.forget?.(child.id);
  // A brief kept for inspection stays, and everything else goes.
  removeChildFiles(child.id, keepBrief ? undefined : child.cwd);
  // A workspace the spawn created goes with the tab; any other keeps its tabs.
  await undoChildTab(client, opened);
  // The brief and config on the child's machine go too. A failed hop leaves
  // them for that machine's week-old prune, as nothing else can reach them.
  if (registered) await hooks.cleanupRemote?.(child).catch(() => {});
}

/**
 * Why a child on another machine is not started without its own server.
 * Only that server carries the child id. A Bellwether plugin or server
 * that the machine loads on its own has no id, so the child's parent_report
 * would reach no parent, and a child that cannot report is not started.
 */
function withoutIdentity(child: Pick<ChildRecord, 'name' | 'host'>, cause: string): string {
  return `${child.name} was not started on machine ${child.host}: ${cause}, so it would have no Bellwether server that carries its child id. Any other Bellwether server there lacks that id, and the child's parent_report would reach no parent. Fix the registration (\`bellwether doctor\` on that machine) and spawn again.`;
}

/**
 * The environment a child's tab carries, so the child can find its parent. A
 * pi child's tab also names the extension it starts with, so another copy of
 * the extension in the same session stands down.
 */
export function childEnv(parent: ParentRecord, child: ChildRecord, piExtension?: string): Record<string, string> {
  return {
    BELLWETHER_PARENT: parent.id,
    BELLWETHER_CHILD: child.id,
    BELLWETHER_CHILD_NAME: child.name,
    BELLWETHER_DEPTH: String(child.depth),
    ...(child.maxDepth === undefined ? {} : { BELLWETHER_MAX_DEPTH: String(child.maxDepth) }),
    BELLWETHER_HARNESS: child.harness,
    ...(piExtension ? { [PI_EXTENSION_ENV]: piExtension } : {}),
    // The route travels with the tab, so a session on any machine reports the
    // route it runs on and a child of its own can inherit it (#401).
    ...routeEnvironment(child.route),
    // A child that runs a consultation takes no card answer (issue #596): the marker goes on before its harness starts.
    ...consultEnvironment(consultedBy(child)),
  };
}

/** Whether the child runs a consultation now: the entry of its session names it as the consulting child. */
function consultedBy(child: Pick<ChildRecord, 'id' | 'kind' | 'session'>): boolean {
  if (!child.session?.value) return false;
  return store().knowledge(knowledgeKey(child.kind, child.session.value))?.consulting?.childId === child.id;
}

/**
 * The variables a child's tab carries, and the ones a harness reads from its
 * tab. A start that keeps an existing pane has no tab to set them, so it
 * clears each one this child does not set: the shell there may have run an
 * earlier child, and its own variables would name that one.
 */
export const CHILD_ENV_NAMES: readonly string[] = [
  'BELLWETHER_PARENT',
  'BELLWETHER_CHILD',
  'BELLWETHER_CHILD_NAME',
  'BELLWETHER_DEPTH',
  'BELLWETHER_MAX_DEPTH',
  'BELLWETHER_HARNESS',
  PI_EXTENSION_ENV,
  ROUTE_ENV,
  ROUTE_TIER_ENV,
  ROUTE_KEY_FILE_ENV,
  CONSULT_DELIVER_ENV,
];

/** The variables an in-place start clears, which this child does not set itself. */
export function staleEnvNames(env: Record<string, string>): string[] {
  return CHILD_ENV_NAMES.filter((name) => env[name] === undefined);
}

/**
 * Where a child starts and what it starts with: its directory, the variables
 * its tab carries, and the ones it clears. A start in a new tab and one in a
 * kept pane both name it on a routed line, so the two lines match.
 */
export function tabStart(cwd: string | undefined, env: Record<string, string>): InPlaceStart {
  return { ...(cwd ? { cwd } : {}), env, unset: staleEnvNames(env) };
}

/** How a resumed or restarted child starts. */
export interface NextLaunch {
  /** The route it starts on, or undefined for a bare start. */
  route?: ChildRoute;
  config?: RouteConfig;
  /** The harness's own model on a bare start. */
  harnessModel?: string;
  /** The pi provider on a bare start. */
  provider?: string;
  /** The machine whose routes file decided this launch, and that file, for a reply that says which one ran. */
  from?: { machine: string; file: string };
}

/**
 * What a launch is decided from: a child's record, or a parent session's, which
 * carries the same route and model under its own id.
 */
export type LaunchSubject = { name: string; kind: string; route?: ChildRoute; model?: { provider?: string; id: string }; bareModel?: string };

/**
 * Whether this request leaves the route the session ran on, and so needs a
 * model of its own: `via: none` always does, and so does any route that is not
 * the one the record names. A harness resumes a session on the model its own
 * file saved, and that model may be a tier only the route serves.
 */
function leavesRoute(child: LaunchSubject, placed: PlacedRoute, change: RouteChange): boolean {
  if (change.via?.trim() === BARE) return true;
  return child.route !== undefined && placed.route === undefined;
}

/**
 * The launch a placement decides, with the pi provider rules applied: on a
 * route the tier picks the model, and a pi child that leaves a route needs a
 * pair, because its session names the provider the route gave it. A harness
 * that takes a model flag gets its entry's `bareModel` when it leaves a route
 * without one, so the resumed session cannot keep a model only that route
 * served.
 */
export function launchFor(child: LaunchSubject, change: RouteChange, verb: string, placed: PlacedRoute): NextLaunch {
  const from = { machine: placed.machine, file: placed.file };
  if (placed.route) {
    if (change.provider) throw new Error(`${child.name} was not ${verb}: provider applies to a bare pi start, and on route ${placed.route.name} the tier picks the model. Drop provider, or pass via ${BARE}.`);
    return { route: placed.route, config: placedConfig(placed, child.name), from };
  }
  const entry = requireHarness(child.kind);
  if (entry.chosenBy !== 'pair') {
    // The model the last start named outlives the restart that named it, so a
    // later restart or resume that names none keeps it. A session that leaves
    // a route takes its harness's own bare model when the record holds none.
    const harnessModel = placed.harnessModel ?? child.bareModel ?? (leavesRoute(child, placed, change) ? entry.bareModel : undefined);
    return { ...(harnessModel ? { harnessModel } : {}), from };
  }
  // A pi session records its provider, so a pi child that leaves a route needs
  // a provider the bare pi can reach, and Bellwether does not guess one.
  const provider = change.provider ?? (change.model ? undefined : child.model?.provider);
  const model = placed.harnessModel ?? (change.provider ? undefined : child.model?.id);
  if (child.route && !(provider && model)) {
    throw new Error(`${child.name} was not ${verb}: it ran on route ${child.route.name}, and its pi session names that route's provider, which a bare pi cannot reach. Pass model and provider for the bare start, or keep the route.`);
  }
  if (provider && !model) throw new Error(`${child.name} was not ${verb}: pi needs a model with the provider ${provider}. Pass model too.`);
  if (model && !provider) throw new Error(`${child.name} was not ${verb}: pi needs a provider with the model ${model}. Pass provider too.`);
  return { ...(model && provider ? { harnessModel: model, provider } : {}), from };
}

/** The fields a record keeps about how its last start began, which a restart or resume reads back. */
export interface LaunchRecord {
  route?: ChildRoute;
  model?: { provider: string; id: string; source: 'caller' | 'parent' | 'session' | 'saved' };
  /** The model a bare start names, for a harness whose entry gives one: kept because the harness would otherwise resume on the model its own file saved. */
  bareModel?: string;
}

/**
 * Put the launch on the record, so a later restart or resume replays it: the
 * route, the pair a harness takes together, or the single model a bare start
 * names. Clearing the route clears the model that belonged to it.
 */
export function recordLaunch(entry: LaunchRecord, launch: NextLaunch, change: RouteChange): void {
  if (launch.route) {
    entry.route = launch.route;
    delete entry.model;
    delete entry.bareModel;
    return;
  }
  delete entry.route;
  if (launch.provider && launch.harnessModel) {
    entry.model = { provider: launch.provider, id: launch.harnessModel, source: change.model || change.provider ? 'caller' : 'parent' };
    delete entry.bareModel;
    return;
  }
  delete entry.model;
  if (launch.harnessModel) entry.bareModel = launch.harnessModel;
  else delete entry.bareModel;
}

/** The request a resume or restart makes of the machine that runs the child. */
function changeAsk(child: Pick<LaunchSubject, 'name' | 'kind' | 'route'>, change: RouteChange, verb: string) {
  const via = change.via?.trim() || child.route?.name;
  const staying = via !== undefined && via === child.route?.name;
  return {
    name: child.name,
    kind: child.kind,
    via,
    model: change.model ?? (staying ? child.route?.tier : undefined),
    keyFile: change.keyFile ?? (staying ? child.route?.keyFile : undefined),
    verb,
  };
}

/**
 * Decide the route a resume or restart starts a child on. A call that names
 * no route keeps the child's, with its tier and key file, so a resume never
 * drops a route without being asked. `via: none` leaves the route, and a route
 * name moves the child onto that route. The session stays the same either way:
 * only the launcher in front of the harness changes.
 */
export function nextLaunch(child: LaunchSubject, change: RouteChange, verb: string, machine?: string): NextLaunch {
  return launchFor(child, change, verb, resolveRouteHere(changeAsk(child, change, verb), machine));
}

/**
 * The same decision for a child on another machine, whose route that machine
 * resolves: its own file says which launcher runs there, and its tiers and key
 * file are its own. A refusal names the routes that machine does have.
 */
export async function nextLaunchFor(host: string, child: LaunchSubject, change: RouteChange, verb: string, far?: FarRoute): Promise<NextLaunch> {
  return launchFor(child, change, verb, await resolveRouteOn(host, changeAsk(child, change, verb), far));
}

/** How long a start waits for herdr to detect the harness it typed. */
export const ROUTED_START_MS = 30_000;

export interface HarnessStart {
  name: string;
  kind: string;
  paneId: string;
  /** The harness's own arguments. */
  args: string[];
  /** The route's launch, when the child starts through one. Without it, the harness starts bare. */
  launch?: RouteLaunch;
  /** How long a start waits for herdr to detect the harness. Tests shorten it. */
  timeoutMs?: number;
  /**
   * The line a harness prints when it stops at startup on an error it cannot
   * recover from. With it, the start waits for the first status and fails on
   * this line. From the harness's entry.
   */
  fatal?: RegExp;
  /** The line a harness prints as it exits on a flag it does not know. With it, a start that finds this line fails with FlagRefused. */
  refuses?: RegExp;
  /** How long to wait for that first status. Tests shorten it. */
  confirmMs?: number;
  /**
   * Set when the start keeps the pane it finds, at that pane's own shell
   * prompt instead of a new tab: the child's directory and variables go on the
   * typed line, since there is no tab to carry them (issue #420).
   */
  inPlace?: InPlaceStart;
  /**
   * For a routed start in a tab it opened, the directory and variables that
   * tab carries. A routed line names them as a start in a kept pane does, so
   * every routed start, in a new tab or a kept pane, on this machine or
   * another, types one line for one record (issue #681).
   */
  start?: InPlaceStart;
}

/**
 * Start a child's harness in a pane that sits at its shell prompt, by typing
 * its launch line there: the route's launcher, or for a bare child the
 * harness's executable behind `command`. Either way the line, and not the
 * shell's startup files, decides the arguments the harness gets.
 */
export async function startHarness(client: HerdrClient, params: HarnessStart, signal?: AbortSignal): Promise<StartOutcome> {
  const launch = params.launch ?? bareLaunch(params.kind, params.args);
  // An in-place start runs the program through `env`, which takes it from the
  // path: the shell's own function of that name must not take the start. A
  // routed start always does, in a new tab too, so a spawn, a resume and a
  // restart type the same line and nothing in the shell stands between the
  // launcher and the harness it starts (issue #681).
  const line = params.launch
    ? inPlaceLine(params.launch, params.inPlace ?? params.start ?? { env: {}, unset: [] })
    : params.inPlace
      ? inPlaceLine({ envFromFile: {}, argv: [params.kind, ...params.args] }, params.inPlace)
      : launchLine(launch);
  const through = params.launch ? `through ${launch.argv[0]}` : `as \`command ${params.kind}\``;
  auditStart(params.name, params.kind, params.paneId, (params.inPlace ?? params.start)?.cwd, params.args, through);
  const timeoutMs = params.timeoutMs ?? ROUTED_START_MS;
  const controller = new AbortController();
  signal?.addEventListener('abort', () => controller.abort(), { once: true });
  let detected = false;
  let released = false;
  let status: string | undefined;
  let wake: (() => void) | undefined;
  // The watch opens before the line is typed, so neither the detection nor
  // the first status can slip past it.
  const subscription = await client.subscribe(
    [
      { type: 'pane.agent_detected', pane_id: params.paneId },
      { type: 'pane.agent_status_changed', pane_id: params.paneId },
    ],
    (event) => {
      if (event.data['pane_id'] !== params.paneId) return;
      const value = event.data['agent_status'];
      const agent = event.data['agent'];
      if (typeof value === 'string' && value) {
        status = value;
        // A status for the harness's own kind shows herdr has detected it.
        if (agent === params.kind) detected = true;
      } else if (event.data['released'] === true) released = true;
      else {
        if (agent === undefined || agent === null || agent === params.kind) detected = true;
      }
      wake?.();
    },
    controller.signal,
  );
  /** Wait for the next event, or `ms`, whichever comes first. */
  const next = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(done, Math.max(0, ms));
      function done(): void {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      }
      wake = done;
    });
  // Pane feature: a start that failed quotes the harness's own lines to the
  // parent that asked for the spawn, so it reads why without opening the pane.
  const quote = async (): Promise<string | undefined> => startupQuote((await client.paneRead({ paneId: params.paneId, source: 'visible', lines: 40 }, signal).catch(() => BLANK_SCREEN)).content, params.kind, params.fatal);
  const exited = async (when: string): Promise<HarnessStartFailed> => {
    const said = await quote();
    return new HarnessStartFailed(`${params.kind} in pane ${params.paneId} exited ${when}${said ? `, and printed: ${said}` : ', and printed nothing Bellwether could read'}`);
  };
  try {
    // TODO(api): herdr's agent.start types the kind's bare name at the shell
    // prompt, where a shell function or alias of that name runs in its place
    // (issue #133), and it takes no launcher. So the launch line is typed here,
    // at the prompt of the pane this spawn just created. An agent.start that
    // executed the harness itself, with a launcher argv prefix and environment
    // read from files, would retire this input.
    await client.sendInput(params.paneId, line, ['Enter'], signal);

    // 1. Until herdr detects the harness, the pane's foreground says whether
    // it runs. herdr sends no event for a program that ends inside a pane
    // whose shell stays, so the start asks pane.process_info every half
    // second, and only until detection or the deadline.
    const foreground = new ForegroundTracker();
    const deadline = Date.now() + timeoutMs;
    while (!detected && !controller.signal.aborted) {
      if (Date.now() >= deadline) {
        const info = processInfoOf(await client.request('pane.process_info', { pane_id: params.paneId }, { signal }).catch(() => undefined));
        if (foreground.exited(info) || (info && info.foregroundGroup === info.shellPid)) throw await exited(`before herdr detected it, within ${Math.round(timeoutMs / 1000)} s of starting it ${through}`);
        const check = params.launch ? `Check that the launcher runs ${params.kind} on this machine.` : `Check that ${params.kind} is on the PATH of this machine's login shell.`;
        throw new Error(`herdr detected no ${params.kind} in pane ${params.paneId} within ${Math.round(timeoutMs / 1000)} s of starting it ${through}. ${check}`);
      }
      await next(Math.min(PROCESS_CHECK_MS, deadline - Date.now()));
      if (detected) break;
      const info = processInfoOf(await client.request('pane.process_info', { pane_id: params.paneId }, { signal }).catch(() => undefined));
      // Asked first, because a harness that refuses a flag can be gone before any check sees it run.
      if (params.refuses && (await exitedOnFlag(client, params.paneId, params.refuses, { signal }))) throw new FlagRefused(params.kind);
      if (foreground.exited(info)) throw await exited(`at startup, before herdr detected it`);
    }
    if (controller.signal.aborted) throw new Error(`the spawn was cancelled while ${params.kind} in pane ${params.paneId} was starting`);

    // 2. A harness that can stay up on a fatal error is confirmed by its
    // first status: working means it took its prompt.
    let outcome: StartOutcome = { confirmed: true };
    if (params.fatal) {
      const waitMs = params.confirmMs ?? START_CONFIRM_MS;
      const until = Date.now() + waitMs;
      status ??= await agentStatus(client, params.paneId, signal);
      for (;;) {
        if (released) throw await exited('right after it started');
        if (status === 'working') break;
        if (status === 'idle' || status === 'done') {
          // TODO(api): pi reports no startup error through an API: it prints
          // the error, stays at its prompt, and herdr calls it idle. An
          // extension event for a model pi cannot authenticate, or an exit
          // status, would retire this read.
          const screen = (await client.paneRead({ paneId: params.paneId, source: 'visible', lines: 40 }, signal).catch(() => BLANK_SCREEN)).content;
          const line = fatalLine(screen, params.fatal);
          if (line) throw new HarnessStartFailed(`${params.kind} in pane ${params.paneId} stopped at startup without taking its prompt, and printed: ${line}`);
          break;
        }
        if (Date.now() >= until || controller.signal.aborted) {
          outcome = { confirmed: false, waitedMs: waitMs };
          break;
        }
        await next(until - Date.now());
      }
    }

    // herdr gives an agent it detected no name, so a typed start names it. A
    // harness that already named itself, as a pi naming extension does, keeps
    // its own name, and the record keeps both.
    const named = await client.request('agent.get', { target: params.paneId }, { signal }).then(
      (result) => {
        const agent = typeof result === 'object' && result !== null ? (result as Record<string, unknown>)['agent'] : undefined;
        const name = typeof agent === 'object' && agent !== null ? (agent as Record<string, unknown>)['name'] : undefined;
        return typeof name === 'string' && name !== '';
      },
      () => false,
    );
    if (!named) await client.agentRename(params.paneId, params.name, signal).catch(() => {});
    return outcome;
  } finally {
    subscription.close();
    controller.abort();
  }
}

/** How often a start checks the pane's foreground until herdr detects the harness. */
const PROCESS_CHECK_MS = 500;
/** How long a harness that printed its last line may still hold the pane before the spawn reads it as running. */
const EXIT_SETTLE_MS = 2_000;

/** How long a start waits for the first status of a harness that can stop on a fatal error. */
export const START_CONFIRM_MS = 20_000;

/** The status herdr reports for the agent in a pane, if any. */
async function agentStatus(client: HerdrClient, paneId: string, signal?: AbortSignal): Promise<string | undefined> {
  const result = await client.request('agent.get', { target: paneId }, { signal }).catch(() => undefined);
  const agent = typeof result === 'object' && result !== null ? (result as Record<string, unknown>)['agent'] : undefined;
  const value = typeof agent === 'object' && agent !== null ? (agent as Record<string, unknown>)['agent_status'] : undefined;
  return typeof value === 'string' && value && value !== 'unknown' ? value : undefined;
}

/** herdr refuses a start until the new tab's shell reaches its prompt. */
const PANE_NOT_READY = new Set(['agent_pane_busy', 'agent_pane_not_ready', 'pane_busy']);

/**
 * Start a harness with herdr's agent.start, which types its bare name at the
 * shell prompt. Only a parent session's restart uses it: that session is the
 * operator's own, so their shell function for the harness, and the flags it
 * adds, apply to it as they do when they start it by hand. A child starts
 * with startHarness.
 */
/**
 * One daemon log line for each harness Bellwether starts: what started, where,
 * and with which arguments. It is an audit line and decides nothing: the
 * record keeps no permission state of its own.
 */
function auditStart(name: string, kind: string, paneId: string, cwd: string | undefined, args: readonly string[], through: string): void {
  writeDaemonLog(`started ${name} (${kind}) in pane ${paneId}${cwd ? ` in ${cwd}` : ''} ${through}, with arguments: ${auditArgs(args)}`);
}

export async function startWithRetry(
  client: HerdrClient,
  params: { name: string; kind: string; paneId: string; args: string[]; timeoutMs?: number },
  signal?: AbortSignal,
  totalMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + totalMs;
  let delay = 400;
  auditStart(params.name, params.kind, params.paneId, undefined, params.args, 'through herdr');
  for (;;) {
    try {
      await client.agentStart(params, signal);
      return;
    } catch (error) {
      const code = error instanceof HerdrApiError ? error.code : undefined;
      if (!code || !PANE_NOT_READY.has(code) || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 4_000);
    }
  }
}

export function herdrLink(kind: 'pane' | 'tab' | 'workspace' | 'agent', id: string): string {
  const fingerprint = process.env['HERDR_ENV'] === '1' ? '' : '';
  return `https://herdr.invalid/v1/${fingerprint}${kind}/${id}`;
}

export { hostName } from './host-name.ts';
