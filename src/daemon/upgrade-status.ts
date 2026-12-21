// What `bellwether doctor` says about an upgrade on this machine: one line for
// the installed build and the running daemon's build, the sockets
// under the home, anything a crash left behind, and the sessions still on
// older code with what each would lose by ending. `describeUpgrade` is a pure
// function of what `gatherUpgrade` read, so a test can hand it any machine.
import { sessionOf } from '../core/holder.ts';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildId, claudePluginsFile, readPluginInstalls, BELLWETHER_BUILD, BELLWETHER_BUILD_ID, BELLWETHER_VERSION, describeBuild, type PluginInstall } from '../core/version.ts';
import { drainLeftover, drainNotice, readDrain, type DrainRecord } from '../core/daemon-record.ts';
import { isBellwetherPlugin } from '../core/tool-source.ts';
import { harnesses } from '../core/harnesses/index.ts';
import { listParents } from '../core/registry.ts';
import { muteDoctorLine } from '../core/mute.ts';
import { deafDoctorLine } from '../core/deaf.ts';
import type { ChildDeaf, ChildMute } from '../core/types.ts';
import { daemonSessions, startingMarker } from './client.ts';
import { compareVersions, decideHandOver, type HandOverDecision } from './handover.ts';
import { FEATURES, missingFrom, unknownTo, type DaemonOffer, type Feature } from './features.ts';
import { DAEMON_ENTRY, isAlive, readLock, type LockRecord } from './lock.ts';
import { serviceJobOf, type ServiceJob } from './service-unit.ts';
import { DAEMON_PROTOCOL, MIN_CLIENT_PROTOCOL, type RelayHostState, type SessionInfo, type SessionsReply } from './protocol.ts';
import { canConnect } from './server.ts';

export interface UpgradeInput {
  /** This install: its version, protocol, build id, the line that describes its build, and the daemon entry point it would start, canonical. */
  installed: { version: string; protocol: number; minClientProtocol: number; build?: string; buildLine?: string; entry?: string };
  lock?: LockRecord;
  lockAlive: boolean;
  /** Every `*.sock` under the home, and whether something answers on it. */
  sockets: { name: string; answers: boolean }[];
  /** The socket the daemon uses, by file name under the home. */
  daemonSocket: string;
  /** The starting marker, when one exists: its writer, whether that writer lives, and its age. */
  marker?: { pid: number; alive: boolean; ageMs: number };
  /** The daemon's answer to a sessions request, or why there is none. */
  sessions?: SessionsReply | { error: string };
  /**
   * Whether the entry point the lock names still exists. A Homebrew upgrade
   * deletes the Cellar directory a running daemon started from, and the
   * daemon keeps running from memory (issue #309).
   */
  entryPresent?: boolean;
  /** The record a drain left, when it names this socket: what the next client starts (issue #427). */
  drained?: DrainRecord;
  /**
   * The daemon's parent process, from the process table: pid 1 when it has
   * none. A detached daemon has no parent once the client that started it
   * exits, so this is pid 1 unless that client still runs. It names a daemon
   * whose lock predates the starter field, and it confirms the starter a lock
   * does name still runs (issue #131).
   */
  daemonParent?: { pid: number; command?: string };
  /**
   * The systemd user unit or launchd job that runs the daemon's pid, when the
   * lock records no starter, because a service manager started it rather than a
   * client (issue #505).
   */
  daemonJob?: ServiceJob;
  /**
   * The connected sessions whose command line carries no inbox channel, when
   * this machine has that plugin enabled: each one is online and mute, because
   * its connection keeps it present while every answer pushed to it is
   * discarded (issue #635). Read here, from the record each session's hello
   * wrote, and printed in the shape of the older-adapter line.
   */
  inboxGap?: { parentId: string; childId?: string; channel: string }[];
  /**
   * The Bellwether plugins Claude Code has installed on this machine, with the
   * version each records. Claude Code starts every session of a plugin from
   * the copy it installed, so an older plugin keeps starting older adapters
   * however many times its sessions restart (issue #449).
   */
  claudePlugins?: readonly PluginInstall[];
  /**
   * The live children on this machine that hold no connection offering
   * parent_report, as the daemon found them and told their parents (issue
   * #552): a child whose adapter predates the daemon, or whose server never
   * said hello again after the daemon started.
   */
  muteChildren?: { parentId: string; childId: string; name: string; mute: ChildMute }[];
  /** Live children whose Bellwether channel drops their messages (issue #837). */
  deafChildren?: { parentId: string; childId: string; name: string; deaf: ChildDeaf }[];
  /**
   * When a record on this machine says a session last restarted (issue #881).
   * A parent record answers for the session whose id it is, and a child record
   * answers for the child whose id it holds. A child whose parent runs on
   * another machine has its child record there, so this machine says nothing
   * about its restart.
   */
  restarts?: { parentId: string; childId?: string; restartedAt: string }[];
}

/**
 * finished: see describeUpgrade, which defines it; in-progress: a hand-over, a
 * leftover or a session on another build remains; unknown: the builds cannot
 * be compared; behind: this install is older than the daemon; idle: no daemon.
 */
export type UpgradeState = 'finished' | 'in-progress' | 'unknown' | 'behind' | 'idle';

export interface UpgradeReport {
  lines: string[];
  state: UpgradeState;
  /** A daemon's entry point is gone, or the entry a drain recorded is: the machine cannot start the code it expects (issues #309, #427). */
  entryGone: boolean;
  /** This install and the daemon share no protocol, so the daemon refuses every call this install makes (issue #131). */
  refused: boolean;
  /** Leftovers a crash or a killed process left: none after a clean convergence. */
  leftovers: string[];
  /** Sessions whose adapter runs an older release than the daemon, which the daemon still serves. */
  olderSessions: string[];
}

const ok = (text: string): string => `ok    ${text}`;
const info = (text: string): string => `info  ${text}`;
const warn = (text: string): string => `warn  ${text}`;
const fail = (text: string): string => `fail  ${text}`;

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Features grouped by the release that brought them: "agent_restart and agent_move (protocol 4, Bellwether 0.1.5)". */
export function namedFeatures(features: readonly Feature[]): string {
  const groups = new Map<string, string[]>();
  for (const feature of features) {
    const key = `protocol ${feature.protocol}, Bellwether ${feature.version}`;
    groups.set(key, [...(groups.get(key) ?? []), feature.name]);
  }
  return [...groups].map(([since, names]) => `${names.join(', ')} (${since})`).join('; ');
}

/**
 * Whether the two ends share a protocol at all. Both floors bind: this install
 * serves no protocol below its own floor, and a daemon from a newer release
 * serves only back to the one its release kept.
 */
export function pairingServes(installed: { protocol: number; minClientProtocol: number }, daemon: DaemonOffer): boolean {
  const spoken = Math.min(installed.protocol, daemon.protocol);
  return spoken >= installed.minClientProtocol && (daemon.minClientProtocol === undefined || spoken >= daemon.minClientProtocol);
}

/**
 * How this install and a daemon pair up: the protocol they speak, what the
 * pairing loses, and which side would gain by updating. A pure function, so
 * doctor's line for this machine and for each relay machine read the same.
 */
export function describePairing(installed: { version: string; protocol: number; minClientProtocol: number }, daemon: DaemonOffer, where = 'this machine'): string[] {
  const lines: string[] = [];
  const spoken = Math.min(installed.protocol, daemon.protocol);
  const served = pairingServes(installed, daemon);
  if (!served) {
    const range = daemon.minClientProtocol !== undefined ? `the daemon serves protocols ${daemon.minClientProtocol} to ${daemon.protocol}, so it refuses this install` : 'they speak no common protocol, so the daemon refuses this install';
    const fix = daemon.protocol < installed.protocol
      ? 'The daemon predates the drain request a hand-over sends, so end or restart the session named on the starter line, or stop that daemon, and the next Bellwether command from this install starts its own'
      : 'Update this install to the daemon\'s release';
    lines.push(fail(`pairing on ${where}: this install speaks protocol ${installed.protocol}, the daemon ${daemon.protocol}${daemon.version ? ` (Bellwether ${daemon.version})` : ''}; ${range}. ${fix}.`));
    return lines;
  }
  lines.push(info(`pairing on ${where}: this install speaks protocol ${installed.protocol}, the daemon ${daemon.protocol}${daemon.version ? ` (Bellwether ${daemon.version})` : ''}; they speak protocol ${spoken}`));
  const tools = missingFrom(daemon, 'tool');
  const requests = missingFrom(daemon).filter((feature) => feature.kind !== 'tool' && feature.kind !== 'argument');
  const args = missingFrom(daemon, 'argument');
  if (tools.length) lines.push(info(`degraded on ${where}: the daemon refuses ${namedFeatures(tools)} by name; every other tool works. Upgrading the daemon there gains them, when convenient.`));
  if (requests.length) lines.push(info(`degraded on ${where}: the daemon lacks the ${namedFeatures(requests)} request${requests.length === 1 ? '' : 's'}.`));
  if (args.length) lines.push(info(`degraded on ${where}: the daemon does not read ${namedFeatures(args)}, so this install refuses a call that passes ${args.length === 1 ? 'it' : 'one'} rather than let the daemon ignore it.`));
  const extra = unknownTo(daemon);
  if (extra.length) lines.push(info(`behind on ${where}: the daemon serves ${extra.join(', ')}, which this install does not offer. Updating this install gains ${extra.length === 1 ? 'it' : 'them'}, when convenient.`));
  if (!tools.length && !requests.length && !args.length && !extra.length) lines.push(ok(`pairing on ${where}: nothing is degraded, and neither side gains anything by updating`));
  return lines;
}

/** Read what the report needs from a home and its daemon socket. */
export async function gatherUpgrade(home: string, socketPath = path.join(home, 'daemon.sock')): Promise<UpgradeInput> {
  const lock = readLock(home);
  const sockets: { name: string; answers: boolean }[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(home).filter((name) => name.endsWith('.sock')).sort();
  } catch {
    names = [];
  }
  for (const name of names) sockets.push({ name, answers: await canConnect(path.join(home, name)) });
  const input: UpgradeInput = {
    installed: { version: BELLWETHER_VERSION, protocol: DAEMON_PROTOCOL, minClientProtocol: MIN_CLIENT_PROTOCOL, build: BELLWETHER_BUILD_ID, buildLine: describeBuild(BELLWETHER_VERSION, BELLWETHER_BUILD), entry: DAEMON_ENTRY },
    lockAlive: Boolean(lock && isAlive(lock.pid)),
    sockets,
    daemonSocket: path.relative(home, socketPath),
  };
  if (lockAlive(lock)) input.daemonParent = await readDaemonParent(lock.pid);
  if (lock) {
    input.lock = lock;
    // A unit or a job runs the daemon entry itself, so its lock doesn't record a
    // client, and the manager's own answer is the one name that fills the gap
    // (issue #505). Asked only when doctor prints the starter line, which needs
    // a daemon that answers.
    if (lockAlive(lock) && !lock.starter && sockets.some((socket) => socket.name === input.daemonSocket && socket.answers)) {
      const job = await serviceJobOf(lock.pid);
      if (job) input.daemonJob = job;
    }
    // A brew upgrade deletes the Cellar directory a running daemon started
    // from, and the daemon keeps serving from memory (issue #309).
    if (lock.entry) input.entryPresent = fs.existsSync(lock.entry);
  }
  // What the next client starts, when a drain left a record for this socket (issue #427).
  const drained = readDrain(home);
  if (drained && path.resolve(drained.socket) === path.resolve(socketPath)) input.drained = drained;
  try {
    const marker = JSON.parse(fs.readFileSync(startingMarker(home), 'utf8')) as { pid?: number; at?: number };
    if (typeof marker.pid === 'number') input.marker = { pid: marker.pid, alive: isAlive(marker.pid), ageMs: Date.now() - (marker.at ?? 0) };
  } catch {
    // No marker: nobody is starting or handing over the daemon.
  }
  if (await canConnect(socketPath)) {
    try {
      input.sessions = await daemonSessions(socketPath);
    } catch (error) {
      input.sessions = { error: (error as Error).message };
    }
  }
  // Claude Code's record of what it installed: an older plugin keeps starting
  // older adapters, whatever its sessions do, and the record names the version
  // and the command that updates it (issue #449).
  const claudePlugins = readPluginInstalls(claudePluginsFile()).filter((plugin) => isBellwetherPlugin(plugin.id));
  if (claudePlugins.length) input.claudePlugins = claudePlugins;
  // A session that carries no inbox channel is online and mute (issue #635).
  const gap = inboxGap(input.sessions);
  if (gap.length) input.inboxGap = gap;
  // A live child the daemon found unable to report, by name (issue #552).
  const muteChildren = listParents().flatMap((record) => record.children.filter((child) => child.mute && !child.exitedAt).map((child) => ({ parentId: record.id, childId: child.id, name: child.name, mute: child.mute as ChildMute })));
  if (muteChildren.length) input.muteChildren = muteChildren;
  // A live child whose channel drops its messages, by name (issue #837).
  const deafChildren = listParents().flatMap((record) => record.children.filter((child) => child.deaf && !child.exitedAt).map((child) => ({ parentId: record.id, childId: child.id, name: child.name, deaf: child.deaf as ChildDeaf })));
  if (deafChildren.length) input.deafChildren = deafChildren;
  // When a session on this machine last restarted, from its parent record or, for a child, its child record (issue #881).
  const restarts: NonNullable<UpgradeInput['restarts']> = [];
  for (const record of listParents()) {
    if (record.restartedAt) restarts.push({ parentId: record.id, restartedAt: record.restartedAt });
    for (const child of record.children) {
      if (child.restartedAt) restarts.push({ parentId: record.id, childId: child.id, restartedAt: child.restartedAt });
    }
  }
  if (restarts.length) input.restarts = restarts;
  return input;
}

/**
 * The connected sessions whose hello reported their channels and named no
 * inbox channel, when this machine's harness has that plugin enabled (issue
 * #635). A session whose adapter reported no entries says nothing, and is left
 * alone: only an entry missing from a list the session did send is evidence of
 * a mute session. One line per session, whichever of its connections asked.
 */
function inboxGap(sessions: UpgradeInput['sessions']): NonNullable<UpgradeInput['inboxGap']> {
  if (!sessions || 'error' in sessions) return [];
  const records = new Map(listParents().map((record) => [record.id, record]));
  const gap: NonNullable<UpgradeInput['inboxGap']> = [];
  const seen = new Set<string>();
  for (const session of sessions.sessions) {
    if (seen.has(session.parentId)) continue;
    const record = records.get(session.parentId);
    if (!record || !Array.isArray(record.channels)) continue;
    const harness = sessionOf(record)?.harness;
    // A workflow's record loads no channel, so it has no inbox to miss.
    if (!harness) continue;
    const entry = harnesses().find((one) => one.harness === harness);
    if (!entry?.inboxChannel || !entry.inboxEnabled?.({ cwd: record.cwd, env: process.env })) continue;
    if (record.channels.includes(entry.inboxChannel)) continue;
    seen.add(session.parentId);
    gap.push({ parentId: session.parentId, ...(session.childId ? { childId: session.childId } : {}), channel: entry.inboxChannel });
  }
  return gap;
}

/** Whether a lock names a daemon process that runs. */
function lockAlive(lock: LockRecord | undefined): lock is LockRecord {
  return lock !== undefined && isAlive(lock.pid);
}

/** One `ps` answer, or nothing when ps cannot read that process. */
function ps(argv: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('ps', argv, { timeout: 5_000, encoding: 'utf8' }, (error, stdout) => resolve(error ? undefined : String(stdout).trim()));
  });
}

/**
 * The daemon's parent from the process table. A detached daemon has pid 1
 * once the client that started it exits, and keeps the client's pid while that
 * client runs, which names the session that would start the daemon again
 * (issue #131). A lock that records the starter itself needs this only to
 * check that starter still runs.
 */
async function readDaemonParent(pid: number): Promise<{ pid: number; command?: string } | undefined> {
  const parent = await ps(['-o', 'ppid=', '-p', String(pid)]);
  const ppid = Number.parseInt(parent ?? '', 10);
  if (!Number.isInteger(ppid) || ppid <= 0) return undefined;
  if (ppid === 1) return { pid: 1 };
  const command = await ps(['-ww', '-o', 'command=', '-p', String(ppid)]);
  return { pid: ppid, ...(command ? { command } : {}) };
}

/** Whether a build id names a commit: `unknown` and an absent one do not. */
function namesCommit(build: string | undefined): build is string {
  return build !== undefined && build !== '' && build !== 'unknown';
}

/** How one session's adapter stands against the running daemon. */
export type SessionStanding = 'same-build' | 'older-served' | 'other-build' | 'unknown-build' | 'newer';

/**
 * Where a session's adapter stands against the daemon. An older release on a
 * protocol the daemon serves is `older-served`. The daemon's version and
 * protocol on another commit is `other-build`, and `unknown-build` when either
 * side names no commit, so a difference is never rounded away.
 */
export function sessionStanding(session: Pick<SessionInfo, 'client' | 'build' | 'protocol'>, daemon: Pick<SessionsReply['daemon'], 'version' | 'build' | 'protocol' | 'minClientProtocol'>): SessionStanding {
  const order = compareVersions(session.client, daemon.version);
  if (order === undefined) return 'unknown-build';
  if (order < 0 || (order === 0 && session.protocol < daemon.protocol)) return session.protocol >= daemon.minClientProtocol ? 'older-served' : 'other-build';
  if (order > 0 || session.protocol > daemon.protocol) return 'newer';
  if (!namesCommit(session.build) || !namesCommit(daemon.build)) return 'unknown-build';
  return session.build === daemon.build ? 'same-build' : 'other-build';
}

/** One session, with every connection the daemon holds for it. */
export interface DistinctSession {
  key: string;
  connections: SessionInfo[];
}

/**
 * The daemon's connections, one entry per session. A session is its harness
 * session id, so a Claude Code session whose plugin and per-child server both
 * connect counts once. A connection that names no harness session counts by
 * its parent id.
 */
export function distinctSessions(connections: readonly SessionInfo[]): DistinctSession[] {
  const groups = new Map<string, SessionInfo[]>();
  for (const connection of connections) {
    const key = connection.session ? `${connection.harness}:${connection.session}` : `parent:${connection.parentId}`;
    groups.set(key, [...(groups.get(key) ?? []), connection]);
  }
  return [...groups].map(([key, list]) => ({ key, connections: list }));
}

/**
 * The trailing clause a session line carries: when the daemon saw the session
 * connect, and when a record here says it last restarted (issue #881). A
 * daemon older than the field leaves the time out, and a session with no
 * record here that holds a restart gets no restart clause.
 */
export function sessionTimeClause(connection: Pick<SessionInfo, 'parentId' | 'childId' | 'connectedAt'>, restarts: UpgradeInput['restarts'] = []): string {
  const own = restarts.find((entry) => entry.childId === undefined && entry.parentId === connection.parentId);
  const restart = (connection.childId ? restarts.find((entry) => entry.childId === connection.childId) : undefined) ?? own;
  const facts = [
    ...(typeof connection.connectedAt === 'string' && connection.connectedAt ? [`connected since ${connection.connectedAt}`] : []),
    ...(restart ? [`restarted at ${restart.restartedAt}`] : []),
  ];
  if (!facts.length) return '';
  const words = facts.join(', ');
  return ` ${words[0]?.toUpperCase()}${words.slice(1)}.`;
}

const STANDING_ORDER: SessionStanding[] = ['same-build', 'older-served', 'unknown-build', 'newer', 'other-build'];

function worst(standings: SessionStanding[]): SessionStanding {
  return standings.reduce((a, b) => (STANDING_ORDER.indexOf(b) > STANDING_ORDER.indexOf(a) ? b : a), 'same-build');
}

function adapterOf(session: SessionInfo): string {
  return `${session.client}${namesCommit(session.build) ? ` build ${session.build}` : ', with no commit named,'} on protocol ${session.protocol}`;
}

/**
 * How a daemon that `bellwether daemon` runs stands as started: a person ran it
 * in a terminal, or a service manager ran it, which the manager's answer names
 * (issues #427, #505).
 */
function startedHow(job: ServiceJob | undefined): string {
  if (!job) return 'by hand';
  return job.manager === 'systemd' ? `by the systemd user unit ${job.name}` : `by the launchd job ${job.name}`;
}

/**
 * The versions line: this install's build, the running daemon's build and
 * entry point, whether they are one build, and what a session started from
 * this install would do about it. The hand-over clause comes from
 * decideHandOver, the rule the client itself follows, so the two cannot disagree.
 */
export function describeVersions(input: UpgradeInput, running: boolean, daemon?: SessionsReply['daemon'], refused = false): { line: string; decision?: HandOverDecision; newer: boolean; entryGone: boolean; drainGone: boolean } {
  const { installed } = input;
  const mine = `this install is ${installed.buildLine ?? installed.version} on protocol ${installed.protocol}, and a daemon from it serves sessions on protocols ${installed.minClientProtocol} to ${installed.protocol}`;
  if (!running) {
    // A drain leaves the entry the next client starts, so "from its own install" would be wrong until a daemon runs again.
    if (input.drained) {
      const notice = drainNotice(input.drained);
      return { line: (notice.missing ? fail : info)(`versions: ${mine}; no daemon runs. ${notice.text}.`), newer: false, entryGone: false, drainGone: notice.missing };
    }
    return { line: info(`versions: ${mine}; no daemon runs, so the next session starts one from its own install`), newer: false, entryGone: false, drainGone: false };
  }
  const version = daemon?.version ?? input.lock?.version;
  const protocol = daemon?.protocol ?? input.lock?.protocol ?? 0;
  // The daemon's own answer wins; without one, the lock names the build since 0.1.5.
  const build = daemon?.build ?? input.lock?.build;
  const buildText = namesCommit(build) ? `build ${build}` : daemon ? 'naming no commit, because it predates build ids' : input.lock?.build ? 'naming no commit in its lock' : 'with a build it cannot report';
  const entry = input.lock?.entry;
  const origin = input.lock?.origin === 'checkout' ? 'a git checkout' : 'an installed package';
  // Before this release, `bellwether daemon` wrote a lock with a version and no entry point. That stays true of a lock an older build wrote.
  const unnamed = input.lock?.version ? `started ${startedHow(input.daemonJob)} with bellwether daemon on ${input.lock.socket || 'a socket its lock does not name'}, so its lock names no entry point` : 'from an entry point its lock does not name, because the daemon that wrote it predates that field';
  const install = !entry ? '' : installed.entry && entry === installed.entry ? `this install's entry point, ${entry}` : `${entry} (${origin})`;
  // A brew upgrade deletes the Cellar directory the daemon started from, and the
  // daemon keeps running from code the kernel still holds in memory (issue #309).
  const entryGone = Boolean(entry) && input.entryPresent === false;
  const gone = entryGone ? ', which is gone: an upgrade removed the install the daemon ran from, and the daemon keeps running from memory. Run bellwether relay-bridge < /dev/null, or start a session, from the install that should run, and its hand-over replaces this daemon' : '';
  const entryText = !entry ? unnamed : input.lock?.foreground ? `started ${startedHow(input.daemonJob)} with bellwether daemon on ${input.lock.socket || 'a socket its lock does not name'}, from ${install}${gone}` : `from ${install}${gone}`;
  const theirs = `the running daemon, pid ${input.lock?.pid}, is ${version ?? 'a release older than 0.1.5'} on protocol ${protocol}, ${buildText}, ${entryText}`;
  const order = version ? compareVersions(version, installed.version) : -1;
  const newer = order !== undefined && (order > 0 || (order === 0 && protocol > installed.protocol));
  const sameRelease = order === 0 && protocol === installed.protocol;
  const comparable = namesCommit(installed.build) && namesCommit(build);
  const same = sameRelease && comparable && build === installed.build;
  const sameText = same ? 'They are the same build' : sameRelease && !comparable ? `It cannot be told whether they are the same build, because ${namesCommit(installed.build) ? 'the daemon' : 'this install'} names no commit` : 'They are not the same build';
  const decision = decideHandOver(version ? { version, protocol } : { protocol }, { version: installed.version, protocol: installed.protocol });
  let then: string;
  if (refused) then = 'This install cannot reach that daemon, and the pairing line says what changes that';
  else if (decision.kind === 'replace') then = `A session started from this install hands it over, because ${decision.reason}; the sessions on it reconnect and keep working, and none needs a restart`;
  else if (newer) then = 'A session started from this install keeps it, because it is newer; update this install to match';
  else if (same) then = 'A session started from this install keeps it';
  else then = 'A session started from this install keeps it, because only a newer version or protocol hands over; run bellwether drain from this install to have the next session start its daemon';
  return { line: (entryGone ? fail : same ? ok : info)(`versions: ${mine}; ${theirs}. ${sameText}. ${then}.`), decision, newer, entryGone, drainGone: false };
}

/**
 * The starter line for a daemon no client started: the service manager job that
 * runs it, which is what starts it again (issue #505).
 */
export function serviceJobLine(job: ServiceJob, pid: number): string {
  if (job.manager === 'systemd') return info(`starter: the systemd user unit ${job.name} runs the daemon on pid ${pid} as its main process, so a unit, and not a client, started it`);
  return info(`starter: the launchd job ${job.name} runs the daemon on pid ${pid}, so launchd, and not a client, started it`);
}

/** The release that gave the lock a `starter` field (issue #131). */
export const STARTER_SINCE = '0.1.15';

/**
 * The line that names the process behind the running daemon, so a person can
 * find the session that keeps starting an old one instead of searching `ps`
 * for parent pids (issue #131). It reads the starter the lock records. A lock
 * from before that field, which no release since 0.1.15 writes, falls back to
 * the daemon's parent in the process table, and a 0.1.15-or-later lock that
 * still names none says so rather than guessing from the table, unless a
 * service manager runs that pid, which doctor then names (issue #505). It says
 * whether that process still runs, because a session that still runs starts
 * the same daemon again after a drain.
 */
export function describeStarter(input: UpgradeInput, running: boolean): string | undefined {
  if (!running || !input.lock) return undefined;
  // A recorded starter keeps its line, and the unit only fills a gap.
  const job = input.lock.starter ? undefined : input.daemonJob;
  // A person started a foreground daemon, and no session would start it again.
  // A unit that runs `bellwether daemon` in the foreground is what starts it.
  if (input.lock.foreground) return job ? serviceJobLine(job, input.lock.pid) : undefined;
  const parent = input.daemonParent;
  const alive = (pid: number): boolean => parent?.pid === pid && pid > 1;
  const starter = input.lock.starter;
  if (!starter) {
    if (job) return serviceJobLine(job, input.lock.pid);
    // The lock records the starter from 0.1.15 on, so a later lock that names none was written by a start path that left it out.
    const version = input.lock.version;
    if (version && (compareVersions(version, STARTER_SINCE) ?? -1) >= 0) return info(`starter: this lock records none, though Bellwether ${STARTER_SINCE} and later write one, so the command that started the daemon on pid ${input.lock.pid} left it out. Nothing here can name that process`);
    if (!parent || parent.pid <= 1) return info('starter: the daemon that wrote this lock came before that field, and the process that started it has ended, so nothing would start that daemon again');
    const named = parent.command ? `: ${parent.command}` : '';
    return info(`starter: the daemon that wrote this lock came before that field; its parent process, pid ${parent.pid}, started it and still runs${named}`);
  }
  const who = starter.harness ? `the ${starter.harness} session ${starter.session ?? '(unnamed)'}` : starter.command;
  const still = alive(starter.pid);
  const head = `starter: pid ${starter.pid}, ${who}, in ${starter.cwd}, started the daemon, and ${still ? 'it still runs' : 'no longer runs'}`;
  if (!still) return info(`${head}, so nothing would start that daemon again`);
  // The daemon it started runs the starter's install. A drain hands over only until that session calls again.
  const entry = input.lock.entry;
  if (entry === undefined || entry === input.installed.entry) return info(head);
  return info(`${head}. That session runs the install that started this daemon, ${entry}, so after bellwether drain its next call starts a daemon from it again. End or restart that session to move it to this install's code`);
}

/** What a caller can ask describeUpgrade to say more of. */
export interface DescribeOptions {
  /**
   * List each session on an older adapter by name. Without it, doctor counts
   * them in one line: ninety-four such lines told a person that something was
   * old, and never that the installed plugin was the thing to update (#449).
   */
  sessionDetail?: boolean;
}

/** The command that updates one Claude Code plugin, and the marketplace list it comes from. */
function pluginUpdateCommand(id: string): string {
  const at = id.lastIndexOf('@');
  return at > 0 ? `claude plugin marketplace update ${id.slice(at + 1)} && claude plugin update ${id}` : `claude plugin update ${id}`;
}

/**
 * How each Bellwether plugin Claude Code installed stands against the running
 * daemon: one warning naming both versions and the command that updates the
 * plugin, or one line saying it matches (issue #449).
 */
export function describeClaudePlugins(plugins: readonly PluginInstall[], daemonVersion: string | undefined, daemonBuild: string | undefined): string[] {
  if (!daemonVersion) return [];
  const theirs = `${daemonVersion}${daemonBuild ? ` (commit ${daemonBuild})` : ''}`;
  const lines: string[] = [];
  for (const plugin of plugins) {
    const where = [plugin.scope ? `${plugin.scope} scope` : '', plugin.commit ? `commit ${buildId({ commit: plugin.commit })}` : ''].filter(Boolean).join(', ');
    const name = `${plugin.id} ${plugin.version ?? 'of unknown version'}${where ? ` (${where})` : ''}`;
    const order = plugin.version ? compareVersions(plugin.version, daemonVersion) : undefined;
    if (order === undefined) {
      lines.push(info(`claude plugin: ${name}; the daemon is ${theirs}, and whether the plugin is older cannot be told`));
    } else if (order < 0) {
      lines.push(warn(`claude plugin: ${name} is older than the daemon, ${theirs}. Run ${pluginUpdateCommand(plugin.id)}. Claude Code starts every session of this plugin from the copy it installed, so each one keeps that code until it ends and starts again from the updated plugin.`));
    } else if (order > 0) {
      lines.push(info(`claude plugin: ${name} is newer than the daemon, ${theirs}; a session it starts hands the daemon over`));
    } else if (plugin.commit && daemonBuild && buildId({ commit: plugin.commit }) !== daemonBuild) {
      lines.push(info(`claude plugin: ${name}, the daemon's version on another build; a session it starts keeps the daemon until bellwether drain replaces it`));
    } else {
      lines.push(ok(`claude plugin: ${name}, the daemon's version`));
    }
  }
  return lines;
}

/** One group of sessions on an older adapter the daemon still serves, for the count line. */
interface OlderServed {
  client: string;
  protocol: number;
  liveChildren: number;
  unread: number;
}

/** The one line that stands for every session on an older adapter (issue #449). */
function olderServedLine(groups: readonly OlderServed[], daemon: SessionsReply['daemon']): string {
  const byAdapter = new Map<string, number>();
  for (const group of groups) {
    const key = `${group.client} on protocol ${group.protocol}`;
    byAdapter.set(key, (byAdapter.get(key) ?? 0) + 1);
  }
  const adapters = [...byAdapter].map(([key, count]) => `${key} (${count})`).join(', ');
  const children = groups.reduce((sum, group) => sum + group.liveChildren, 0);
  const unread = groups.reduce((sum, group) => sum + group.unread, 0);
  const minProtocol = Math.min(...groups.map((group) => group.protocol));
  const oldest = minProtocol <= daemon.minClientProtocol ? ' They speak the oldest protocol the daemon serves, so only a protocol change that breaks them would refuse them.' : '';
  const lacking = FEATURES.filter((feature) => feature.kind === 'tool' && feature.protocol > minProtocol);
  const gains = lacking.length ? ` Their adapters do not offer ${namedFeatures(lacking)}; a session gains ${lacking.length === 1 ? 'it' : 'them'} when it next starts from a newer install.` : '';
  const ending = children ? ` Ending them leaves ${plural(children, 'live child', 'live children')} without their parent until their sessions resume` : ' Ending them leaves no live child behind';
  const waiting = unread ? `, and ${plural(unread, 'unread event')} ${unread === 1 ? 'waits' : 'wait'} for them` : '';
  const count = plural(groups.length, 'session');
  return info(`sessions: ${count} ${groups.length === 1 ? 'runs' : 'run'} an adapter older than the daemon, which still serves them: ${adapters}. Their tools run in the daemon's code; only the adapter stays on the older code until the session ends on its own.${ending}${waiting}.${oldest}${gains} bellwether doctor --debug lists each session.`);
}

/**
 * The doctor lines for an upgrade, and its state.
 *
 * "upgrade: finished" is defined here and nowhere else: a daemon runs and is
 * not draining, no hand-over is due from this install or under way, nothing a
 * crashed process left remains, the daemon listed its sessions, and every
 * session's adapter runs the daemon's build, or an older release on a
 * protocol the daemon still serves. A session on the daemon's version but
 * another commit keeps the upgrade from finishing, and so does one whose
 * commit cannot be compared: doctor names it instead of rounding it away.
 */
export function describeUpgrade(input: UpgradeInput, options: DescribeOptions = {}): UpgradeReport {
  const lines: string[] = [];
  const leftovers: string[] = [];
  const olderSessions: string[] = [];
  const pending: string[] = [];
  // What the upgrade waits for, one sentence per kind of reason, in the order the reasons arise.
  const waits = new Set<string>();
  const unknown: string[] = [];

  const sessions = input.sessions && 'sessions' in input.sessions ? input.sessions : undefined;
  const daemonVersion = sessions?.daemon.version ?? input.lock?.version;
  const daemonProtocol = sessions?.daemon.protocol ?? input.lock?.protocol;
  const daemonSocket = input.sockets.find((socket) => socket.name === input.daemonSocket);
  const running = input.lockAlive && Boolean(daemonSocket?.answers);
  const refusedNow = running && daemonProtocol !== undefined && !pairingServes(input.installed, { protocol: daemonProtocol, ...(sessions?.daemon.minClientProtocol !== undefined ? { minClientProtocol: sessions.daemon.minClientProtocol } : {}) });
  const versions = describeVersions(input, running, sessions?.daemon, refusedNow);
  lines.push(versions.line);
  const starter = describeStarter(input, running);
  if (starter) lines.push(starter);
  // A record a drain left that the running daemon does not run is a leftover of
  // a start that lost its socket race, so doctor names it while a daemon
  // answers rather than reading it as nothing (issue #431).
  const leftoverDrain = running && input.drained ? drainLeftover(input.drained, input.lock?.entry) : undefined;
  if (leftoverDrain) {
    lines.push(warn(`drain: ${leftoverDrain}`));
    pending.push('the drain record names an entry the running daemon does not run');
    waits.add('Run bellwether drain, and the daemon that starts next removes the record it finds.');
  }
  if (versions.entryGone) {
    pending.push("the running daemon's entry point is gone");
    waits.add('A hand-over starts the next daemon from this install.');
  }
  if (versions.drainGone) {
    pending.push('the entry the last drain recorded is gone');
    waits.add('Run bellwether drain from the install that should run, then bellwether relay-bridge < /dev/null from it.');
  }

  let refused = false;
  if (running) {
    // A refused daemon is older too, and a hand-over cannot reach it, so the pairing line carries what to do instead.
    if (versions.decision?.kind === 'replace' && !refusedNow) {
      pending.push('the daemon runs an older release');
      waits.add("A child that daemon starts runs the daemon's own adapter and never hands it over. Run bellwether relay-bridge < /dev/null from this install to hand it over now; it ends no session.");
    }
    if (daemonProtocol !== undefined) {
      const features = sessions?.daemon.features;
      const minClientProtocol = sessions?.daemon.minClientProtocol;
      const pairing = describePairing(input.installed, { protocol: daemonProtocol, ...(daemonVersion ? { version: daemonVersion } : {}), ...(features ? { features } : {}), ...(minClientProtocol !== undefined ? { minClientProtocol } : {}) });
      lines.push(...pairing);
      refused = pairing.some((line) => line.startsWith('fail'));
      if (refused) {
        pending.push('the daemon refuses this install');
        waits.add(daemonProtocol < input.installed.protocol ? 'End or restart the session named on the starter line, and the next Bellwether command from this install starts its own daemon.' : 'Update this install to the release of the daemon that runs.');
      }
    }
    if (sessions?.daemon.draining) {
      lines.push(info('daemon: handing over; it takes no new call and exits once its calls in flight answer'));
      pending.push('the daemon is draining');
      waits.add('A hand-over under way finishes within 90 s.');
    }
  }

  for (const socket of input.sockets) {
    if (socket.name === input.daemonSocket && socket.answers) {
      lines.push(ok(`socket ${socket.name}: answers`));
    } else if (socket.answers) {
      lines.push(info(`socket ${socket.name}: answers, but it is not the daemon socket this install uses`));
      leftovers.push(`${socket.name} answers beside the daemon socket`);
    } else {
      lines.push(info(`socket ${socket.name}: nothing answers; a stopped daemon left it, and the next daemon to start removes it`));
      leftovers.push(`${socket.name} with nothing answering`);
    }
  }
  if (input.lock && !input.lockAlive) {
    lines.push(info(`lock: names pid ${input.lock.pid}, which no longer runs; the next daemon to start takes it over`));
    leftovers.push(`a lock for pid ${input.lock.pid}, which no longer runs`);
  }
  if (input.marker) {
    if (input.marker.alive && input.marker.ageMs < 30_000) {
      lines.push(info(`hand-over: pid ${input.marker.pid} is starting or handing over the daemon now`));
      pending.push(`pid ${input.marker.pid} is starting the daemon`);
      waits.add('A hand-over under way finishes within 90 s.');
    } else {
      lines.push(info(`marker: daemon.starting from pid ${input.marker.pid}, which ${input.marker.alive ? 'stopped refreshing it' : 'no longer runs'}; the next client to start a daemon takes it over`));
      leftovers.push(`a daemon.starting marker from pid ${input.marker.pid}`);
    }
  }

  const otherBuild: string[] = [];
  const unknownBuild: string[] = [];
  const newerSessions: string[] = [];
  const olderServed: OlderServed[] = [];
  if (input.sessions && 'error' in input.sessions) {
    lines.push(info(`sessions: the daemon did not list them (${input.sessions.error}); a daemon older than 0.1.5 cannot`));
    unknown.push('the daemon did not list its sessions, so which build each runs is unknown');
  } else if (sessions) {
    const daemon = sessions.daemon;
    const distinct = distinctSessions(sessions.sessions);
    const doubled = sessions.sessions.length - distinct.length;
    const relays = sessions.relaySubscribers ? `, and ${plural(sessions.relaySubscribers, 'parent daemon')} from other machines` : '';
    if (!distinct.length) lines.push(info(`sessions: none connected${relays}`));
    else lines.push(info(`sessions: ${plural(distinct.length, 'session')} connected${relays}, each counted once by its harness session id, or by its parent id when a connection names no session${doubled ? `; the daemon holds ${plural(sessions.sessions.length, 'connection')}, because some sessions connect more than once` : ''}`));
    for (const group of distinct) {
      const first = group.connections[0] as SessionInfo;
      const who = `session ${first.parentId}${first.childId ? ` (child ${first.childId})` : ''}`;
      const standing = worst(group.connections.map((connection) => sessionStanding(connection, daemon)));
      const adapters = [...new Set(group.connections.map(adapterOf))];
      const adapter = `${adapters.length === 1 ? 'adapter' : 'adapters'} ${adapters.join(' and ')}${group.connections.length > 1 ? `, over ${plural(group.connections.length, 'connection')}` : ''}`;
      const liveChildren = Math.max(...group.connections.map((connection) => connection.liveChildren));
      const unreadCount = Math.max(...group.connections.map((connection) => connection.unread));
      const children = liveChildren ? `Ending it leaves ${plural(liveChildren, 'live child', 'live children')} without their parent until the session resumes` : 'Ending it leaves no live child behind';
      const unread = unreadCount ? `, and ${plural(unreadCount, 'unread event')} ${unreadCount === 1 ? 'waits' : 'wait'} for it` : '';
      const minProtocol = Math.min(...group.connections.map((connection) => connection.protocol));
      const since = sessionTimeClause(first, input.restarts);
      if (standing === 'same-build') {
        lines.push(ok(`${who}: ${adapter}, the daemon's build${since ? `.${since}` : ''}`));
      } else if (standing === 'older-served') {
        const oldest = minProtocol <= daemon.minClientProtocol ? ' It speaks the oldest protocol the daemon serves, so only a protocol change that breaks it would refuse it.' : '';
        const lacking = FEATURES.filter((feature) => feature.kind === 'tool' && feature.protocol > minProtocol);
        const gains = lacking.length ? ` Its adapter does not offer ${namedFeatures(lacking)}; the session gains ${lacking.length === 1 ? 'it' : 'them'} when it next starts from a newer install.` : '';
        if (options.sessionDetail) lines.push(info(`${who}: ${adapter}, older than the daemon, which still serves it. Its tools run in the daemon's code; only its adapter stays on the older code until the session ends on its own. ${children}${unread}.${since}${oldest}${gains}`));
        olderSessions.push(first.parentId);
        olderServed.push({ client: first.client, protocol: minProtocol, liveChildren, unread: unreadCount });
      } else if (standing === 'other-build') {
        lines.push(info(`${who}: ${adapter}, where the daemon runs ${daemonVersion} ${namesCommit(daemon.build) ? `build ${daemon.build}` : 'with no commit named'}: another build of the same release, which it keeps until the session ends on its own. ${children}${unread}.${since}`));
        otherBuild.push(first.parentId);
      } else if (standing === 'newer') {
        lines.push(info(`${who}: ${adapter}, newer than the daemon; a session started from that adapter's install hands the daemon over. ${children}${unread}.${since}`));
        newerSessions.push(first.parentId);
      } else {
        lines.push(info(`${who}: ${adapter}, the daemon's version, but whether it runs the daemon's commit cannot be told, because ${namesCommit(daemon.build) ? 'the adapter' : 'the daemon'} names none. ${children}${unread}.${since}`));
        unknownBuild.push(first.parentId);
      }
    }
    if (olderServed.length && !options.sessionDetail) lines.push(olderServedLine(olderServed, daemon));
    if (otherBuild.length) waits.add('A session keeps the adapter it started with until it ends, and a session a daemon started ends only when its parent stops or restarts it. When the daemon is the build to replace, run bellwether drain.');
    if (newerSessions.length) waits.add("A session started by hand from the newer adapter's install hands the daemon over, and so does bellwether relay-bridge < /dev/null from it.");
    if (otherBuild.length) pending.push(`${plural(otherBuild.length, 'session')} ${otherBuild.length === 1 ? 'runs' : 'run'} another build than the daemon's (${otherBuild.join(', ')})`);
    if (newerSessions.length) pending.push(`${plural(newerSessions.length, 'session')} ${newerSessions.length === 1 ? 'runs' : 'run'} a newer adapter than the daemon (${newerSessions.join(', ')})`);
    if (unknownBuild.length) unknown.push(`${plural(unknownBuild.length, 'session')} on the daemon's version cannot be compared by commit (${unknownBuild.join(', ')})`);
    // A session whose command line carries no inbox channel is connected and
    // mute: presence keeps it online while every answer pushed to it is
    // discarded (issue #635).
    const gap = input.inboxGap ?? [];
    if (gap.length) {
      if (options.sessionDetail) {
        for (const one of gap) lines.push(warn(`session ${one.parentId}${one.childId ? ` (child ${one.childId})` : ''}: its command line carries no ${one.channel}, so the session is online and mute, and an answer pushed to it never arrives. Restart it with --channels=${one.channel}.`));
      }
      const them = gap.length === 1 ? 'it' : 'them';
      lines.push(warn(`sessions: ${plural(gap.length, 'session')} connected ${gap.length === 1 ? 'carries' : 'carry'} no inbox channel, so ${gap.length === 1 ? 'it is' : 'they are'} online and mute: the connection keeps ${them} present while every answer pushed to ${them} is discarded. Restart ${gap.length === 1 ? 'it' : 'each'} with --channels=${gap[0]?.channel}${options.sessionDetail ? '' : '; bellwether doctor --debug lists each session'}.`));
    }
  } else if (running) {
    unknown.push('the daemon did not answer a request for its sessions');
  }

  // Claude Code's installed plugin, compared once with the daemon, rather than
  // once per session that runs it (issue #449).
  const daemonBuildId = sessions && namesCommit(sessions.daemon.build) ? sessions.daemon.build : undefined;
  // One line per live child that cannot report, which its parent was told once (issue #552).
  for (const entry of input.muteChildren ?? []) lines.push(warn(muteDoctorLine(entry)));
  for (const entry of input.deafChildren ?? []) lines.push(warn(deafDoctorLine(entry)));
  if (input.claudePlugins?.length) lines.push(...describeClaudePlugins(input.claudePlugins, daemonVersion, daemonBuildId));

  if (leftovers.length) {
    pending.push(`${plural(leftovers.length, 'leftover')} from a stopped process`);
    waits.add('The next daemon to start removes what a stopped process left.');
  }
  const state: UpgradeState = pending.length ? 'in-progress' : unknown.length ? 'unknown' : versions.newer ? 'behind' : running ? 'finished' : 'idle';
  const daemonBuild = namesCommit(sessions?.daemon.build) ? ` build ${sessions?.daemon.build}` : '';
  if (state === 'finished') lines.push(ok(`upgrade: finished; every connected session runs the daemon's build, ${daemonVersion}${daemonBuild}${olderSessions.length ? `, or an older release it serves (${olderSessions.length})` : ''}`));
  else if (state === 'behind') lines.push(info(`upgrade: this install, ${input.installed.version}, is older than the daemon, ${daemonVersion ?? 'unknown'}. Its sessions keep working on the daemon's code, without what the pairing line names. Update this install when convenient.`));
  else if (state === 'idle') lines.push(ok(`upgrade: nothing to finish; no daemon runs${input.drained ? `, and the next start runs ${input.drained.entry}, as the last drain recorded` : `, and the next session starts ${input.installed.version} or whichever install it runs`}`));
  else if (state === 'unknown') lines.push(info(`upgrade: not known to be finished, because ${unknown.join('; ')}.`));
  else lines.push(info(`upgrade: in progress, because ${pending.join('; ')}. ${[...waits].join(' ')}`));
  return { lines, state, leftovers, olderSessions, refused, entryGone: versions.entryGone || versions.drainGone };
}

/**
 * The protocol the daemon on a relay machine speaks, and what that machine
 * gains by updating: the tools its daemon would refuse to the sessions there.
 * The line before it already names that daemon's version and build.
 */
export function farPairing(state: RelayHostState): string {
  if (state.farProtocol === undefined) return '';
  const far = { protocol: state.farProtocol, ...(state.farVersion ? { version: state.farVersion } : {}) };
  const missing = missingFrom(far, 'tool');
  const gains = missing.length ? `; updating that machine gains ${namedFeatures(missing)}, when convenient` : '; nothing to gain by updating it';
  // The pair speaks the lower of the two protocols (issue #414), and the line says so whenever they differ.
  const negotiated =
    state.farProtocol < DAEMON_PROTOCOL
      ? `, below this daemon's ${DAEMON_PROTOCOL}, so the pair speaks ${state.farProtocol}`
      : state.farProtocol > DAEMON_PROTOCOL
        ? `, above this daemon's ${DAEMON_PROTOCOL}, so the pair speaks ${DAEMON_PROTOCOL}`
        : '';
  return `, on protocol ${state.farProtocol}${negotiated}${gains}`;
}

/** A session holding more open herdr connections than this probably leaks one per reconcile. */
export const SESSION_CONNECTION_WARN = 8;
/**
 * Open herdr connections a daemon holds past what its connected sessions
 * account for, past which no session owns them and nothing will return them.
 */
export const UNACCOUNTED_CONNECTION_WARN = 8;

/**
 * The doctor lines that count the daemon's open herdr connections, per session
 * and in total. A watcher that opened one subscription per reconcile held
 * thousands of them before herdr ran out of file handles (issue #407), so a
 * per-session count past a small threshold warns.
 *
 * The total cannot warn on its own: a session holds one connection for each
 * pane it watches, so a healthy fleet holds one or two per session, and 70
 * sessions passed a flat threshold of 64 with nothing wrong (issue #407). What
 * warns instead is what no connected session accounts for, which is a service
 * or a watcher that outlived the session it belonged to.
 *
 * A daemon from before the counters leaves them out, and these lines stay away.
 */
export function herdrConnectionLines(sessions: UpgradeInput['sessions']): { line: string; failed: boolean }[] {
  if (!sessions || !('sessions' in sessions)) return [];
  const total = sessions.daemon.herdrConnections;
  if (total === undefined) return [];
  const lines: { line: string; failed: boolean }[] = [];
  // One session can hold two adapter connections, and each of its entries
  // reports the same service, so a session counts once.
  const held = new Map<string, number>();
  for (const session of sessions.sessions) {
    const count = session.herdrConnections ?? 0;
    if (count > (held.get(session.parentId) ?? 0)) held.set(session.parentId, count);
  }
  const holding = [...held].filter(([, count]) => count > 0);
  const accounted = holding.reduce((sum, [, count]) => sum + count, 0);
  const unaccounted = Math.max(0, total - accounted);
  const where = `across ${plural(holding.length, 'session')}`;
  if (total === 0) lines.push({ line: ok('herdr connections: none open'), failed: false });
  else if (unaccounted > UNACCOUNTED_CONNECTION_WARN) lines.push({ line: warn(`herdr connections: ${total} open, ${unaccounted} of them behind no connected session, past ${UNACCOUNTED_CONNECTION_WARN}: a watcher outlived its session (issue #407)`), failed: false });
  else if (unaccounted > 0) lines.push({ line: ok(`herdr connections: ${total} open ${where}, with ${unaccounted} behind no connected session`), failed: false });
  else lines.push({ line: ok(`herdr connections: ${total} open ${where}, every one held by a session that is connected`), failed: false });
  for (const [parentId, count] of holding) {
    const what = `session ${parentId} holds ${plural(count, 'open herdr connection')}`;
    lines.push(count > SESSION_CONNECTION_WARN ? { line: warn(`${what}, past ${SESSION_CONNECTION_WARN}: its watcher may be leaking (issue #407)`), failed: false } : { line: info(what), failed: false });
  }
  return lines;
}

/**
 * The doctor line for the herdr the daemon runs. The daemon's environment is
 * whatever started it, so a daemon started over SSH can lack herdr while
 * doctor, in a login shell, has it. The symptom would otherwise appear at the
 * first command that needs herdr, as `spawn herdr ENOENT` (issue #186).
 */
export function daemonHerdrLine(sessions: UpgradeInput['sessions']): { line: string; failed: boolean } | undefined {
  if (!sessions || !('sessions' in sessions)) return undefined;
  const { herdr, pid } = sessions.daemon;
  if (!herdr) return { line: info(`daemon herdr: the daemon (pid ${pid}) predates 0.1.9 and does not say whether it can run herdr`), failed: false };
  if ('error' in herdr) return { line: `fail  daemon herdr: the daemon (pid ${pid}) cannot run herdr, so every operation that needs it fails: ${herdr.error}. Then run bellwether drain, and the next session starts a daemon that finds it.`, failed: true };
  return { line: ok(`daemon herdr: ${herdr.path}, from ${herdr.via === 'PATH' ? 'the PATH the daemon inherited' : herdr.via === 'login shell' ? "the login shell's PATH" : herdr.via === 'install directory' ? 'an install directory' : 'HERDR_BIN_PATH'}`), failed: false };
}
