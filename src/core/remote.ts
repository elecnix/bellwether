// The parent's side of a child on another machine. Registering it and
// cleaning up after it are each one SSH command that runs `bellwether` on the
// child's machine, through the target herdr's saved machine profile, so the
// operator's SSH configuration is the only credential. Registration sends the
// brief on standard input, so that machine holds the file the harness is
// pointed at, and tells its daemon which parent the child's reports wait for.
// The child gets no address to call back on, because the parent's daemon
// connects to it. Reading the child's last message goes over that same
// connection, which the daemon's relay links hold.
import type { HandleAsk } from './handle-ask.ts';
import type { GatewayReport } from './gateway.ts';
import { DEFAULT_INACTIVE_MS } from './inactivity.ts';
import { heldByAdoption, reclaimsFarRecord } from './authority.ts';
import { harnessFor } from './harnesses/index.ts';
import type { DroppedVariable } from './relay-env.ts';
import { resolveMachine, type MachineResolver } from './machine.ts';
import { describeFailure, runRemoteBellwether, type SshOptions } from './ssh.ts';
import type { ChildRecord, ParentRecord } from './types.ts';
import type { ToolSource } from './tool-source.ts';
import { FarPredates, type PaneClaim, type StartedAsk, type StartedHold } from './pane-claims.ts';
import type { SessionReach } from './adopted-session.ts';
import { adoptionClaim } from './adopt.ts';
import { hostOf } from './machine.ts';
import type { FarMainWorktree, MainWorktree } from './retire.ts';
import type { RelayRestartAnswer, RelayRestartAsk } from './restart.ts';
import type { RelayCompactAnswer, RelayCompactAsk } from './compact.ts';
import type { RelayConsultAnswer, RelayConsultAsk } from './knowledge-resume.ts';
import type { DroppedMirror, RelayFreeAsk } from './free.ts';
import type { FarDepthAnswer, FarDepthAsk } from './depth.ts';
import type { DepartureAnswer, DepartureAsk } from './workflow-departure.ts';
import type { EnsuredWorktree } from './repo-base.ts';
import type { RelayPeerAnswer, RelayPeerAsk } from './peer-link.ts';
import type { InboxMessage, RelayMessageAnswer } from '../daemon/protocol.ts';
import type { RouteSettings } from './harnesses/types.ts';
import type { PlacedRoute, RouteConfig, RouteRequest } from './routes.ts';
import type { ChildRoute } from './types.ts';
import { channelsFlag, FarChannelRefused, predatesChannels, readFarChannelAnswer, refuseFarChannels, requiredFarChannels, type FarChannelAnswer, type FarChannelAsk } from './far-channels.ts';
import type { ChannelPlan } from './types.ts';

/** What the child's machine wrote when it registered the child. */
export interface RemoteRegistration {
  /** The MCP config path there, for a Claude Code child. */
  mcpConfig?: string;
  /** The Claude Code settings path there, when the child needs any to keep a second Bellwether server out. */
  claudeSettings?: string;
  /** Which server gives a Claude Code child its tools there. An install from before the check leaves it out. */
  toolSource?: ToolSource;
  /** The brief's path there, when the spawn sent one. */
  brief?: string;
  /** The pi extension of the package there, for a pi child. */
  piExtension?: string;
  /**
   * The variables the harness entry gave the child's tab there, less those
   * that belong to one machine. An install from before it handed them back
   * leaves it out, which differs from an empty set.
   */
  env?: Record<string, string>;
  /** The variables the registration left out, by name and reason, never by value. */
  envDropped?: DroppedVariable[];
  /** The Bellwether version there. An install from before it said leaves it out. */
  version?: string;
  /** The build there, its commit. An install from before builds were named leaves it out. */
  build?: string;
  /**
   * What that machine's launch line decided about channels (issue #574): its
   * own list, each name the caller gave, and the install check for each. An
   * install from before it answers leaves it out, and `channelNote` says why.
   */
  channelPlan?: ChannelPlan;
  /** Every entry that machine's launch line names, which is what the child loads. */
  launchChannels?: string[];
  /** The entries of `launchChannels` that machine loads without a dialog, from its own policy (issue #714). An install from before it answers leaves it out. */
  admitted?: string[];
  /** Why that machine could not decide them, for the reply, when it is older than the question. */
  channelNote?: string;
}

export interface RemoteOps {
  /**
   * Register a child on its machine, copy its brief there, and let that
   * machine decide the child's channels, when the launch has any to decide
   * (issue #574).
   */
  register(parent: Pick<ParentRecord, 'id'>, child: ChildRecord, brief?: string, settings?: RouteSettings, channels?: FarChannelAsk): Promise<RemoteRegistration>;
  /**
   * Ask a machine what its own routes file says, for a child that will run
   * there. Only the name, the kind, the tier and the key file's path cross;
   * that machine answers with its own launcher, so a parent can start no
   * launcher its operator did not install there.
   */
  route(host: string, request: RouteRequest): Promise<PlacedRoute>;
  /** Ask a machine whether a directory there sits in its repository's main worktree, which that machine's own git answers (issue #902). */
  mainWorktree?: FarMainWorktree;
  /** Remove the brief and MCP config the registration wrote on the child's machine. */
  cleanup(child: ChildRecord): Promise<void>;
  /** The child's last assistant message, read on its own machine, or undefined when it has none. */
  lastMessage(child: ChildRecord): Promise<string | undefined>;
  /** The signing handle each listed session's transcript starts with, read on that machine and keyed by session (issue #838). */
  handles?(host: string, asks: HandleAsk[], timeoutMs: number): Promise<Record<string, string>>;
  /** The gateway each of these children's sessions on a machine reports (issue #813). */
  gateways?(host: string, childIds: string[], timeoutMs: number): Promise<Record<string, GatewayReport>>;
  /** Ask the pane's machine to record an adoption, or say who already watches the pane there. Absent when the session holds no relay. */
  claim?(host: string, claim: PaneClaim): Promise<{ childId: string; held: boolean; session?: SessionReach; messages?: boolean; nextStart?: { line?: string; gap?: string }; gateway?: GatewayReport }>;
  /** Ask the child's machine to restart the child there. Absent when the session holds no relay. */
  restart?(host: string, ask: RelayRestartAsk): Promise<RelayRestartAnswer>;
  /** Ask the child's machine to compact the child there. Absent when the session holds no relay. */
  compact?(host: string, ask: RelayCompactAsk): Promise<RelayCompactAnswer>;
  /** Ask the machine that holds a knowledge entry to resume it as a consultation there (issue #501). Absent when the session holds no relay. */
  knowledgeResume?(host: string, ask: RelayConsultAsk): Promise<RelayConsultAnswer>;
  /** Ask a started child's machine whether the child still holds its pane there (issue #298). Absent when the session holds no relay. */
  confirm?(host: string, ask: StartedAsk): Promise<StartedHold>;
  /** Ask a freed child's machine to write its record of the freeing (issue #262). Absent when the session holds no relay. */
  free?(host: string, ask: RelayFreeAsk): Promise<readonly DroppedMirror[]>;
  /** Put a peer's message in a freed child's session on its machine, with the pair's token (issue #262). */
  peerMessage?(host: string, parentId: string, childId: string, message: InboxMessage, peer: { from: string; token: string }): Promise<RelayMessageAnswer>;
  /** The machines whose connection this session holds open now, asked when a peer's address names no session here (issue #347). */
  peerHosts?(): string[];
  /** Ask a running session's machine to write its side of a peer link (issue #686). Absent when the session holds no relay. */
  peerLink?(host: string, ask: RelayPeerAsk): Promise<RelayPeerAnswer>;
  /** Hand a child's thresholds to its machine, which judges it there (issue #693). Absent when the session holds no relay. */
  thresholds?(host: string, ask: FarThresholds): Promise<void>;
  /** Send a depth grant to the machine a child runs on (issue #610). Absent when the session holds no relay. */
  depth?(host: string, ask: FarDepthAsk): Promise<FarDepthAnswer>;
  /** Ask the machine a child runs on whether it may depart, before agent_stop closes it (issue #717). Absent when the session holds no relay. */
  departure?(host: string, ask: DepartureAsk): Promise<DepartureAnswer>;
  /** Build a workflow step's worktree on its machine, or return the one made for that place (issue #717). */
  worktree?(host: string, ask: { cwd: string; base: string; workflow: string; place: string }): Promise<EnsuredWorktree>;
}

/** The arguments `bellwether worktree ensure` takes on a step's machine (issue #717). */
export function worktreeFlags(ask: { cwd: string; base: string; workflow: string; place: string }): string[] {
  return ['worktree', 'ensure', '--cwd', ask.cwd, '--base', ask.base, '--workflow', ask.workflow, '--place', ask.place];
}

/** The arguments `bellwether relay-register` takes on the child's machine. */
export function registerFlags(parent: Pick<ParentRecord, 'id'>, child: Pick<ChildRecord, 'id' | 'name' | 'kind' | 'cwd' | 'reads' | 'stuckMs' | 'inactiveMs'>, withBrief = false, settings?: RouteSettings, channels?: FarChannelAsk, withThresholds = true): string[] {
  // A far daemon that predates --reads, --settings or a threshold refuses the flag, so each goes only with a child that needs it.
  // A threshold goes only when the parent set one other than the default, which the far judge uses on its own (issue #693).
  const stuckMs = withThresholds ? child.stuckMs : undefined;
  const inactiveMs = withThresholds && child.inactiveMs !== DEFAULT_INACTIVE_MS ? child.inactiveMs : undefined;
  return ['relay-register', '--child', child.id, '--name', child.name, '--kind', child.kind, '--parent', parent.id, ...(child.cwd ? ['--cwd', child.cwd] : []), ...(child.reads?.length ? ['--reads', JSON.stringify(child.reads)] : []), ...(stuckMs === undefined ? [] : ['--stuck-ms', String(stuckMs)]), ...(inactiveMs === undefined ? [] : ['--inactive-ms', String(inactiveMs)]), ...(settings?.values.length ? ['--settings', JSON.stringify(settings)] : []), ...(channels ? channelsFlag(channels) : []), ...(withBrief ? ['--brief-stdin', 'yes'] : [])];
}

/**
 * What `bellwether relay-register` printed on the child's machine. A pi child
 * loads the extension that machine names, and a Bellwether there that predates
 * it names none, so the child would start with no tools: that is refused.
 */
export function parseRegistration(target: string, stdout: string, kind?: string, stale?: string): RemoteRegistration {
  const line = stdout.trim().split('\n').filter(Boolean).pop() ?? '';
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new Error(`bellwether relay-register on ${target} printed no record: ${line || '(nothing)'}`);
  }
  const text = (key: string): string | undefined => (typeof parsed[key] === 'string' && parsed[key] ? (parsed[key] as string) : undefined);
  const registration: RemoteRegistration = {};
  // The channels that machine decided, or why it could not (issue #574).
  const answer: FarChannelAnswer | undefined = readFarChannelAnswer(parsed['channels']);
  if (answer?.ok) {
    registration.channelPlan = answer.plan;
    registration.launchChannels = answer.channels;
    if (answer.admitted) registration.admitted = answer.admitted;
  }
  const why = answer && !answer.ok ? answer.why : stale;
  if (why) registration.channelNote = why;
  if (text('mcpConfig')) registration.mcpConfig = text('mcpConfig');
  if (text('claudeSettings')) registration.claudeSettings = text('claudeSettings');
  const source = parsed['toolSource'];
  if (typeof source === 'object' && source !== null && Array.isArray((source as ToolSource).suppressed)) registration.toolSource = source as ToolSource;
  if (text('brief')) registration.brief = text('brief');
  if (text('piExtension')) registration.piExtension = text('piExtension');
  if (text('version')) registration.version = text('version');
  if (text('build')) registration.build = text('build');
  const env = parsed['env'];
  if (typeof env === 'object' && env !== null && !Array.isArray(env)) registration.env = Object.fromEntries(Object.entries(env).filter((pair): pair is [string, string] => typeof pair[1] === 'string'));
  const dropped = parsed['envDropped'];
  if (Array.isArray(dropped)) registration.envDropped = dropped.filter((entry): entry is DroppedVariable => typeof entry?.name === 'string' && typeof entry?.why === 'string').map(({ name, why }) => ({ name, why }));
  // Only the per-child server carries the child id, so a child without what its harness needs could not report.
  const needs = harnessFor(kind)?.reports;
  const remote = needs && needs.via !== 'none' ? needs.remote : undefined;
  if (remote === 'mcpConfig' && !registration.mcpConfig) throw new Error(`bellwether relay-register on ${target}, ${installedThere(registration)}, wrote no MCP config for the child. Upgrade @elecnix/bellwether on ${target}.`);
  if (remote === 'piExtension' && !registration.piExtension) throw new Error(`bellwether relay-register on ${target}, ${installedThere(registration)}, named no ${harnessFor(kind)?.label} extension. Upgrade @elecnix/bellwether on ${target}.`);
  // A child whose tab lacks a variable its harness needs would half-start, as omp stops at its setup wizard without OMP_SKIP_SETUP.
  const needed = needs && needs.via !== 'none' ? (needs.remoteEnv ?? []) : [];
  const missing = needed.filter((name) => registration.env?.[name] === undefined);
  if (missing.length) {
    const label = harnessFor(kind)?.label;
    const article = /^[aeiou]/i.test(label ?? '') ? 'an' : 'a';
    const why = registration.env === undefined ? 'handed back no environment' : `left out ${missing.join(', ')}${registration.envDropped?.length ? ` (${registration.envDropped.filter((entry) => missing.includes(entry.name)).map((entry) => entry.why).join('; ')})` : ''}`;
    throw new Error(`bellwether relay-register on ${target}, ${installedThere(registration)}, ${why}, and ${article} ${label} child cannot start without ${missing.join(', ')}. ${registration.env === undefined ? `Upgrade @elecnix/bellwether on ${target}.` : `Fix the ${label} entry, which names a variable that machine cannot use.`}`);
  }
  return registration;
}

/** Which Bellwether a registration ran, in a few words, for an error that tells the operator to upgrade it. */
export function installedThere(registration: Pick<RemoteRegistration, 'version' | 'build'>): string {
  if (!registration.version) return 'an install too old to name its version and build';
  return `version ${registration.version} build ${registration.build ?? 'unknown'}`;
}

/** Reads a remote child's transcript over the connection its machine already has open. */
export interface RemoteReader {
  lastMessage(child: ChildRecord): Promise<string | undefined>;
  /** Ask a machine for the signing handles of its own sessions, over the same connection (issue #838). */
  searchHandles?(host: string, asks: HandleAsk[], timeoutMs: number): Promise<Record<string, string>>;
  /** Ask a machine which gateways its children's sessions report, over the same connection. */
  gateways?(host: string, childIds: string[], timeoutMs: number): Promise<Record<string, GatewayReport>>;
  /** Record an adoption on the pane's machine, over the same connection. */
  adopt?(host: string, claim: PaneClaim): Promise<{ childId: string; held: boolean; session?: SessionReach; messages?: boolean; nextStart?: { line?: string; gap?: string }; gateway?: GatewayReport }>;
  /** Restart a child on its own machine, over the same connection. */
  restart?(host: string, ask: RelayRestartAsk): Promise<RelayRestartAnswer>;
  /** Compact a child on its own machine, over the same connection. */
  compact?(host: string, ask: RelayCompactAsk): Promise<RelayCompactAnswer>;
  /** Resume a knowledge entry as a consultation on the machine that holds it (issue #501). */
  knowledgeResume?(host: string, ask: RelayConsultAsk): Promise<RelayConsultAnswer>;
  /** Ask whether a started child still holds its pane on its machine, over the same connection. */
  confirm?(host: string, ask: StartedAsk): Promise<StartedHold>;
  /** Record a freeing on the child's machine, over the same connection. */
  free?(host: string, ask: RelayFreeAsk): Promise<readonly DroppedMirror[]>;
  /** A peer's message to a freed child there, over the same connection. */
  message?(host: string, parentId: string, childId: string, message: InboxMessage, options?: { peer?: { from: string; token: string } }): Promise<RelayMessageAnswer>;
  /** The machines whose connection is up now, asked when a peer address names no session here (issue #347). */
  connectedHosts?(): string[];
  /** Write a session's side of a peer link on its machine, over the same connection (issue #686). */
  peerLink?(host: string, ask: RelayPeerAsk): Promise<RelayPeerAnswer>;
  /** Write a depth grant on a child's machine, over the same connection (issue #610). */
  depth?(host: string, ask: FarDepthAsk): Promise<FarDepthAnswer>;
  /** The departure check on a child's machine, over the same connection (issue #717). */
  departure?(host: string, ask: DepartureAsk): Promise<DepartureAnswer>;
  /** The `worktree ensure` verb on a child's machine (issue #717). */
  worktree?(host: string, ask: { cwd: string; base: string; workflow: string; place: string }): Promise<EnsuredWorktree>;
  /** Hand a child's thresholds to its machine, which judges it there (issue #693). */
  thresholds?(host: string, ask: FarThresholds): Promise<void>;
}

/** The thresholds a parent hands a child's machine with the watch field of agent_patch (issue #693). */
export interface FarThresholds {
  parentId: string;
  childId: string;
  stuckMs?: number;
  inactiveMs?: number;
}

/** The arguments `bellwether relay-route` takes on the child's machine. */
export function routeFlags(machine: string, request: RouteRequest): string[] {
  const via = request.via?.trim();
  if (!via) throw new Error(`${request.name} was not ${request.verb ?? 'started'}: a route on machine ${machine} needs a name to resolve there.`);
  return ['relay-route', '--machine', machine, '--child', request.name, '--kind', request.kind, '--route', via, ...(request.model ? ['--model', request.model] : []), ...(request.keyFile ? ['--key-file', request.keyFile] : []), ...(request.verb ? ['--verb', request.verb] : [])];
}

/** What `bellwether relay-route` printed, as one JSON line, or undefined when it printed none. */
export interface RouteAnswer {
  ok: boolean;
  why?: string;
  file?: string;
  names?: string[];
  route?: ChildRoute;
  config?: RouteConfig;
}

export function readRouteAnswer(stdout: string): RouteAnswer | undefined {
  const line = stdout.trim().split('\n').filter(Boolean).pop() ?? '';
  if (!line.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(line) as RouteAnswer;
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** What a machine's answer to a route question is, or the failure that stands in its place. */
export function routeFromAnswer(target: string, machine: string, answer: RouteAnswer | undefined, code: number, failure: string): PlacedRoute {
  // The far end worded its own refusal, and it names the routes that machine does have. It leads, as relay-register's errors do.
  if (answer?.ok === false && typeof answer.why === 'string') throw new Error(answer.why);
  if (code !== 0) throw new Error(failure);
  if (!answer) throw new Error(`bellwether relay-route on ${target} printed no answer, so Bellwether cannot tell how machine ${machine} starts a child on that route. Check \`bellwether version\` there.`);
  if (answer.ok !== true) throw new Error(`bellwether relay-route on ${target} answered without a result, so Bellwether cannot tell how machine ${machine} starts a child on that route. Check \`bellwether version\` there.`);
  if (!answer.route) throw new Error(`bellwether relay-route on ${target} found no route to start a child on, so machine ${machine} cannot start one there. Check \`bellwether version\` there.`);
  if (!answer.config) throw new Error(`bellwether relay-route on ${target} answered for route ${answer.route.name} without its launcher, so machine ${machine} cannot start a child behind it. Check \`bellwether version\` there.`);
  return { route: answer.route, config: answer.config, machine, file: answer.file ?? '', names: Array.isArray(answer.names) ? answer.names.filter((name): name is string => typeof name === 'string') : [] };
}

/** What `bellwether relay-worktree` printed: the main worktree the directory sits in, or none. Anything else is no answer. */
export function readMainWorktreeAnswer(target: string, stdout: string): MainWorktree | undefined {
  const line = stdout.trim().split('\n').filter(Boolean).pop() ?? '';
  let answer: { ok?: unknown; main?: Partial<MainWorktree> } | undefined;
  try {
    answer = JSON.parse(line) as typeof answer;
  } catch {
    answer = undefined;
  }
  const main = answer?.main;
  if (answer?.ok !== true || (main !== undefined && (typeof main?.worktree !== 'string' || typeof main.why !== 'string'))) throw new Error(`bellwether relay-worktree on ${target} printed no answer. Check \`bellwether version\` there.`);
  return main as MainWorktree | undefined;
}

export function remoteOps(resolve: MachineResolver = resolveMachine, options: SshOptions = {}, reader?: RemoteReader): RemoteOps {
  return {
    async route(host, request) {
      const profile = await resolve(host);
      const result = await runRemoteBellwether(profile.target, routeFlags(host, request), options);
      return routeFromAnswer(profile.target, host, readRouteAnswer(result.stdout), result.code, describeFailure(profile.target, result));
    },
    async mainWorktree(host, dir, shared = []) {
      const profile = await resolve(host);
      const result = await runRemoteBellwether(profile.target, ['relay-worktree', '--cwd', dir, ...(shared.length ? ['--shared', JSON.stringify(shared)] : [])], options);
      if (result.code !== 0) throw new Error(describeFailure(profile.target, result));
      return readMainWorktreeAnswer(profile.target, result.stdout);
    },
    async worktree(host, ask) {
      const profile = await resolve(host);
      const result = await runRemoteBellwether(profile.target, worktreeFlags(ask), options);
      if (result.code !== 0) throw new Error(`machine ${host} refused the worktree: ${(result.stderr || result.stdout).trim().split('\n').filter((line) => line.trim())[0] ?? `exit ${result.code}`}`);
      const line = result.stdout.trim().split('\n').filter((text) => text.trim().startsWith('{')).at(-1);
      if (!line) throw new Error(`machine ${host} answered the worktree with ${JSON.stringify(result.stdout.slice(0, 120))}`);
      return JSON.parse(line) as EnsuredWorktree;
    },
    async register(parent, child, brief, settings, channels) {
      const profile = await resolve(child.host);
      const withBrief = brief !== undefined;
      let result = await runRemoteBellwether(profile.target, registerFlags(parent, child, withBrief, settings, channels), { ...options, ...(withBrief ? { input: brief } : {}) });
      // A machine from before 0.1.27 does not know the channel flag (issue
      // #574). A launch that names an entry, or keeps one an earlier launch
      // added, cannot go on without that machine's decision: the failure below
      // refuses it by name, with the release that brings the flag. A launch
      // with nothing of its own starts as it always did, and the reply says
      // that machine's list could not be read.
      let stale: string | undefined;
      if (result.code !== 0 && predatesChannels(`${result.stderr}\n${result.stdout}`) && !(channels && requiredFarChannels(channels.change, channels.plan))) {
        stale = `machine ${child.host} runs a Bellwether from before 0.1.27, so it cannot say what its channel list holds, and the child loads only the channels its own launch line names beside Bellwether's own.`;
        result = await runRemoteBellwether(profile.target, registerFlags(parent, child, withBrief, settings), { ...options, ...(withBrief ? { input: brief } : {}) });
      }
      // A machine from before the far judge does not know the threshold flags.
      // It judges no child for a parent elsewhere either, so the parent's
      // daemon judges this one by the thresholds on its own record, and the
      // registration goes again without them (issue #693).
      if (result.code !== 0 && /unknown argument --(stuck|inactive)-ms\b/.test(`${result.stderr}\n${result.stdout}`)) {
        result = await runRemoteBellwether(profile.target, registerFlags(parent, child, withBrief, settings, stale ? undefined : channels, false), { ...options, ...(withBrief ? { input: brief } : {}) });
      }
      // A refusal that machine worded about a channel leads, so the spawn
      // fails with the name it cannot load rather than with a failed command
      // that buries it (issue #574).
      const refused = refuseFarChannels(result.stdout);
      if (refused) throw new FarChannelRefused(refused);
      // The far end's own error leads, with the release that brings what it lacked when that is the cause.
      if (result.code !== 0) throw new Error(describeFailure(profile.target, result));
      const registration = parseRegistration(profile.target, result.stdout, child.kind, stale);
      if (withBrief && !registration.brief) throw new Error(`bellwether relay-register on ${profile.target}, ${installedThere(registration)}, wrote no brief. Upgrade @elecnix/bellwether on that machine.`);
      return registration;
    },
    async cleanup(child) {
      const profile = await resolve(child.host);
      const result = await runRemoteBellwether(profile.target, ['relay-cleanup', '--child', child.id], options);
      if (result.code !== 0) throw new Error(describeFailure(profile.target, result));
    },
    async lastMessage(child) {
      if (!reader) throw new Error(`this session holds no connection to machine ${child.host}`);
      return reader.lastMessage(child);
    },
    async handles(host, asks, timeoutMs) {
      if (!reader?.searchHandles) throw new Error(`this session holds no connection to machine ${host}`);
      return reader.searchHandles(host, asks, timeoutMs);
    },
    async gateways(host, childIds, timeoutMs) {
      if (!reader?.gateways) throw new Error(`this session holds no connection to machine ${host}`);
      return reader.gateways(host, childIds, timeoutMs);
    },
    async claim(host, claim) {
      if (!reader?.adopt) throw new Error(`this session holds no connection to machine ${host}`);
      return reader.adopt(host, claim);
    },
    ...(reader?.restart ? { restart: (host: string, ask: RelayRestartAsk) => (reader.restart as NonNullable<RemoteReader['restart']>).call(reader, host, ask) } : {}),
    ...(reader?.compact ? { compact: (host: string, ask: RelayCompactAsk) => (reader.compact as NonNullable<RemoteReader['compact']>).call(reader, host, ask) } : {}),
    ...(reader?.knowledgeResume ? { knowledgeResume: (host: string, ask: RelayConsultAsk) => (reader.knowledgeResume as NonNullable<RemoteReader['knowledgeResume']>).call(reader, host, ask) } : {}),
    ...(reader?.confirm ? { confirm: (host: string, ask: StartedAsk) => (reader.confirm as NonNullable<RemoteReader['confirm']>).call(reader, host, ask) } : {}),
    ...(reader?.free ? { free: (host: string, ask: RelayFreeAsk) => (reader.free as NonNullable<RemoteReader['free']>).call(reader, host, ask) } : {}),
    ...(reader?.message ? { peerMessage: (host: string, parentId: string, childId: string, message: InboxMessage, peer: { from: string; token: string }) => (reader.message as NonNullable<RemoteReader['message']>).call(reader, host, parentId, childId, message, { peer }) } : {}),
    ...(reader?.connectedHosts ? { peerHosts: () => (reader.connectedHosts as NonNullable<RemoteReader['connectedHosts']>).call(reader) } : {}),
    ...(reader?.peerLink ? { peerLink: (host: string, ask: RelayPeerAsk) => (reader.peerLink as NonNullable<RemoteReader['peerLink']>).call(reader, host, ask) } : {}),
    ...(reader?.thresholds ? { thresholds: (host: string, ask: FarThresholds) => (reader.thresholds as NonNullable<RemoteReader['thresholds']>).call(reader, host, ask) } : {}),
    ...(reader?.worktree ? { worktree: (host: string, ask: { cwd: string; base: string; workflow: string; place: string }) => (reader.worktree as NonNullable<RemoteReader['worktree']>).call(reader, host, ask) } : {}),
    ...(reader?.departure ? { departure: (host: string, ask: DepartureAsk) => (reader.departure as NonNullable<RemoteReader['departure']>).call(reader, host, ask) } : {}),
    ...(reader?.depth ? { depth: (host: string, ask: FarDepthAsk) => (reader.depth as NonNullable<RemoteReader['depth']>).call(reader, host, ask) } : {}),
  };
}

/** The machine of an adopted child holds its session under another child id, so this one cannot stand for it (issue #191). */
export class ClaimHeldElsewhere extends Error {
  readonly host: string;
  readonly childId: string;
  readonly replaced: string;
  constructor(host: string, childId: string, replaced: string) {
    super(`machine ${host} holds that session as child ${childId}, not ${replaced}`);
    this.host = host;
    this.childId = childId;
    this.replaced = replaced;
  }
}

/**
 * Claim an adopted child's pane again on its machine, under the child id the
 * parent already holds, after its harness came back there under the same
 * session. That machine's daemon then offers the session its tools and takes
 * its messages under that id again.
 */
/**
 * The doctor lines for each live child whose machine holds no record of it
 * while this registry does (issue #219): the two disagree, and messages to it
 * are typed until they agree again.
 */
export function farRecordLines(parents: ParentRecord[]): string[] {
  const lines: string[] = [];
  for (const parent of parents) {
    for (const child of parent.children) {
      const lost = child.farRecordLost;
      // A contested record is refused, not typed to, and its authority line names both sources (issue #279).
      if (!lost || lost.contested || child.exitedAt) continue;
      const fix = reclaimsFarRecord(child) ? `Run agent_adopt ${lost.host}:${child.paneId} to claim it there again.` : 'Call agent_spawn with resume on it to register it there again.';
      lines.push(`warn  far record: ${child.name} (child ${child.id} of ${parent.id}) on machine ${lost.host}: that machine has held no record of it since ${lost.at}, so messages to it are typed into its pane (${lost.reason}). ${fix}`);
    }
  }
  return lines;
}

/**
 * The doctor lines for each live child whose machine could not confirm the
 * claim this parent holds there by adoption (issue #257), or that the child
 * this parent started there still holds its pane (issue #298), once the relay
 * came back. The watcher asks again, and the line goes once that machine answers.
 */
export function claimUnconfirmedLines(parents: ParentRecord[]): string[] {
  const lines: string[] = [];
  for (const parent of parents) {
    for (const child of parent.children) {
      const open = child.claimUnconfirmed;
      if (!open || child.exitedAt) continue;
      const next = heldByAdoption(child) ? `Bellwether asks again; run agent_adopt ${open.host}:${child.paneId} to ask again.` : "Bellwether asks again, and the line goes once the child's adapter connects from the pane there again.";
      lines.push(`warn  unconfirmed claim: ${child.name} (child ${child.id} of ${parent.id}) on machine ${open.host}: since ${open.at}, that machine has not confirmed it still holds pane ${child.paneId} for this child, so another parent may watch the pane (${open.reason}). ${next}`);
    }
  }
  return lines;
}

/**
 * The doctor lines for each exited child whose \`relay-cleanup\` failed on its
 * machine, so its claim or its files stay there (issue #258). The watcher
 * tries again until the deadline, and on each relay connection to that machine.
 */
export function cleanupPendingLines(parents: ParentRecord[]): string[] {
  const lines: string[] = [];
  for (const parent of parents) {
    for (const child of parent.children) {
      const left = child.cleanupPending;
      if (!left) continue;
      const what = heldByAdoption(child) ? `its claim on pane ${child.paneId}${child.session ? ` for session ${child.session.value}` : ''}` : 'its brief, MCP config and relay record';
      const when = left.expiredAt ? `Bellwether stopped trying at ${left.expiredAt}, and tries once more on the next relay connection.` : `Bellwether tries again until ${left.until}, and on each relay connection.`;
      lines.push(`warn  claim left behind: ${child.name} (child ${child.id} of ${parent.id}) exited, and machine ${left.host} still holds ${what} since ${left.at} (${left.reason}). ${when} Run \`bellwether relay-cleanup --child ${child.id}\` on ${left.host} to remove it.`);
    }
  }
  return lines;
}

export async function reclaimRemote(remote: RemoteOps, parentId: string, child: ChildRecord): Promise<void> {
  const host = hostOf(child);
  if (!remote.claim) throw new Error(`this session holds no connection to machine ${host}`);
  const answer = await remote.claim(host, adoptionClaim(parentId, child));
  if (answer.childId !== child.id) throw new ClaimHeldElsewhere(host, answer.childId, child.id);
}

/** Ask a started child's machine whether the child still holds its pane there (issue #298). */
export async function askStartedHold(remote: RemoteOps, parentId: string, child: ChildRecord): Promise<StartedHold> {
  const host = hostOf(child);
  if (!remote.confirm) throw new Error(`this session holds no connection to machine ${host}`);
  return remote.confirm(host, { parentId, childId: child.id, paneId: child.paneId });
}

/**
 * Make sure the machine a far child runs on has its relay record, for a
 * resume that found the child alive there (issue #1045). That machine removes
 * the record of a child the parent's list left out, as it does after a failed
 * restart, and refuses the child's reports and messages from then on. A record
 * that is there keeps what it says. An adopted child needs none of this, because
 * its machine keeps a claim whatever that list says (relay-prune.ts).
 */
export async function keepRegistered(remote: RemoteOps, parentId: string, child: ChildRecord): Promise<StartedHold> {
  const host = hostOf(child);
  const { confirm } = remote;
  if (!confirm) throw new Error(`this session holds no connection to machine ${host}`);
  // The parent ignores a judge whose epoch is not newer than one it was handed
  // back, and the removed record's hand-back can still be under way.
  const judgeEpoch = Math.max(child.farReleased ?? 0, child.judgedFar ? (child.judgedFar.epoch ?? 1) : 0) + 1;
  const register = { ...(judgeEpoch > 1 ? { judgeEpoch } : {}), name: child.name, kind: child.kind, ...(child.cwd ? { cwd: child.cwd } : {}), ...(child.stuckMs === undefined ? {} : { stuckMs: child.stuckMs }), ...(child.inactiveMs === undefined || child.inactiveMs === DEFAULT_INACTIVE_MS ? {} : { inactiveMs: child.inactiveMs }) };
  const ask = { parentId, childId: child.id, paneId: child.paneId };
  try {
    return await confirm(host, { ...ask, register });
  } catch (error) {
    if (!(error instanceof FarPredates)) throw error;
    // An older daemon there cannot write the record, and still says whether it has one.
    const hold = await confirm(host, ask);
    if (hold.state !== 'unheld') return hold;
    return { state: 'unheld', reason: `${hold.reason}. ${error.message.replace(/\.$/, '')}` };
  }
}
