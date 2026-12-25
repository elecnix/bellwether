#!/usr/bin/env node
// The bellwether command.
//
// `watch` is the dogfood driver: it runs the same core the Pi extension and the
// Claude channel run, and prints one line per child event, so a supervisor can
// read the stream instead of polling herdr.
import { binariesLines, locateTool } from './core/machine-binaries.ts';
import { useMachineTools } from './core/tool-path.ts';
import { ownPaneFields, placementLines } from './core/herdr-link.ts';
import { NotASession, requireSession, sessionOf, type SessionHolder } from './core/holder.ts';
import { num, parseArgs, compactToolInput, restartToolInput, spawnToolInput, str, type Flags } from './cli/flags.ts';
import { refusedClaimLines } from './core/child-identity.ts';
import { peerDoctorLines } from './core/peers.ts';
import { authorityLines } from './core/authority.ts';
import { listRelayRecords } from './core/relay-records.ts';
import { describeRoutes, readRoutes, resolveRouteHere, routedFirstTurnLines, routeSettingsFrom } from './core/routes.ts';
import { describeSecrets } from './core/secrets.ts';
import { checkReads } from './core/reads.ts';
import { addChannel, describeChannelConfig, listChannelConfig, migrateLegacyChannels, oneArgumentRefusal, removeChannel } from './core/channel-config.ts';
import { ChannelRefused } from './core/channels.ts';
import { channelEnvLines, type LiveSessionEnv } from './core/channel-env.ts';
import { decideFarChannels, parseChannelAsk } from './core/far-channels.ts';
import { workspaceColumn } from './core/workspace.ts';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { HerdrClient, resolveSocketPath } from './core/herdr-client.ts';
import { machineHerdrReport, machineHerdrSession, setMachineBinary, setMachineHerdr } from './core/machine-config.ts';
import { bellwetherHome, claudeSettingsPath, parentId as parentRecordId } from './core/paths.ts';
import { ensureWorktree } from './core/repo-base.ts';
import { emptyParent, listParents, readParent, saveParent } from './core/registry.ts';
import { restartFailureLines, restartWaitLines } from './core/restart.ts';
import { channelMissingLines } from './core/channel-missing.ts';
import { requestLines, requestsInFlight } from './core/requests.ts';
import { launchArgsDoctorLines } from './core/launch-args.ts';
import { mainWorktreeAt, retirementInFlight } from './core/retire.ts';
import { teleportLines } from './core/teleport.ts';
import { compactLines } from './core/compact.ts';
import { modelMapFlag } from './core/model-map.ts';
import { crossingLines } from './core/recover-crossing.ts';
import { claimUnconfirmedLines, cleanupPendingLines, farRecordLines } from './core/remote.ts';
import { goneSessionLines, herdrView } from './core/pane-fate.ts';
import { PROMPT_NOTICE, isReportStatus } from './core/report.ts';
import { HOOK_COMMAND, dialogFromHook } from './core/claude-hooks.ts';
import { farChildFiles, hostName } from './core/spawn.ts';
import { freeWaitLines, listForwards, restartSelfWaitLines, compactSelfWaitLines, retireWaitLines, teleportWaitLines } from './core/relay-records.ts';
import { relayChildPath, relayOutboxDir } from './core/paths.ts';
import { writeBrief, writeBriefIn } from './core/brief.ts';
import { harnessFor, harnessNamed } from './core/harnesses/index.ts';
import { daemonHerdrLine, describeUpgrade, farPairing, gatherUpgrade, herdrConnectionLines } from './daemon/upgrade-status.ts';
import { describeState } from './core/hygiene.ts';
import { outboxReportLines } from './core/outbox-report.ts';
import { quietParentNote } from './core/quiet-parent.ts';
import { daemonEntry, drainPath } from './core/daemon-record.ts';
import { relayForwardLines } from './core/relay-prune.ts';
import { HEARTBEAT_MISSES } from './core/ssh.ts';
import { attemptClause, machineReachDetail, sshNeverConnected, type MachineRecord } from './core/machine-reach.ts';
import { relayAgentLine } from './core/ssh-agent.ts';
import { drainAndStart, stopDaemon, DaemonClient, REFUSED_EXIT, ReportRefused, daemonAncestry, daemonCron, daemonConsult, daemonCrossing, daemonResume, daemonPluginGrant, daemonPluginRevoke, daemonRelayCleanup, daemonRelayRegister, daemonWatchRemove, ensureDaemon, requireDaemonFeature, NoDaemonToObserve, observeDaemon, postAdopt, postKnowledge, postKnowledgePuts, postReport, relayStatus } from './daemon/client.ts';
import { addObserver, listObservers, observerDoctorLines, removeObserver } from './core/observers.ts';
import type { Topology, TopologyEvent } from './core/topology.ts';
import { ancestry, type AncestryAnswer, type AncestryLevel } from './core/ancestry.ts';
import { readMemory, runsOn } from './daemon/relay-links.ts';
import { describeClosedLink, endingOf } from './core/link-ending.ts';
import { KNOWLEDGE_PUT_BATCH_MAX } from './daemon/protocol.ts';
import type { KnowledgePutOutcome } from './core/knowledge-put.ts';
import type { RelayHostState } from './daemon/protocol.ts';
import { describePiTools, guardlessPiCopies } from './core/pi-extension.ts';
import { describeClaudeTools, describeToolSource, findAmbientServers } from './core/tool-source.ts';
import { describeChannelPolicy, policyRefusal, readChannelPolicy, refusedOnCommandLine, type ChannelPolicy } from './core/channel-policy.ts';
import { toolFileLines } from './core/tool-files.ts';
import { DAEMON_ENTRY, lockPath, readLock } from './daemon/lock.ts';
import { BELLWETHER_BUILD, BELLWETHER_BUILD_ID, BELLWETHER_VERSION, claudeConfigDir, describeBuild } from './core/version.ts';
import { canConnect, daemonIsLive, startDaemon } from './daemon/server.ts';
import { DaemonRunning, reportAlreadyRunning } from './daemon/already-running.ts';
import type { ChildRecord, OutboxEntry } from './core/types.ts';
import { LOCAL_HOST, hostOf, knownHosts, listMachines, machineClients, machineNames, sshFarSessionProbe, type MachineLister, type MachineProfile } from './core/machine.ts';
import { sameMachine } from './core/machine-identity.ts';
import { describeIntegrations, integrationOf, listIntegrations } from './core/herdr-integration.ts';
import { MOVE_CHECK_BUDGET_MS, MOVE_CHECK_CALL_MS, MOVE_VERBS, RemoteTimeoutError, moveEndpoints, serveMoveVerb, type MoveVerb } from './core/move-endpoint.ts';
import { dropStagedCross, movedSessionLines } from './core/parent-crossing.ts';
import { runRemoteBellwether } from './core/ssh.ts';
import { NoMachineHerdr, resolveMachine, unsavedMachine } from './core/machine.ts';
import { describeUnsavedMachine } from './core/unsaved-machine.ts';
import { describePiModels, moveRefusals, pairLabel, type MovableHarness, type ModelPair } from './core/move-plan.ts';
import type { ProbeResult } from './core/session-state.ts';
import { knowledgePartsOfFlags } from './core/knowledge-write.ts';
import { backfillKnowledgeHandles } from './core/knowledge-lineage.ts';
import { checkKnowledgeShape, knowledgeFindings } from './core/knowledge-shape.ts';
import { knowledgeName, type KnowledgeEntry } from './core/knowledge.ts';
import { knowledgeResumable, knowledgeUnresumable, searchKnowledge } from './core/store/rules.ts';
import { store } from './core/store/index.ts';
import { runWatchHost } from './core/watch-host.ts';
import { serviceJobOf } from './daemon/service-unit.ts';
import { scheduleLines } from './core/schedule-report.ts';
import { pluginLines, watchLines } from './core/watch-report.ts';
import { newPluginToken, tokenHash } from './core/plugins.ts';
import { isWatch } from './core/watches.ts';
import { store as homeStore } from './core/store/index.ts';

/**
 * Parse flags that each take the next word verbatim, whatever it starts with.
 * A report's text arrives from another machine and may begin with dashes.
 */
function exactFlags(argv: string[], names: readonly string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    const name = token.startsWith('--') ? token.slice(2) : '';
    if (!names.includes(name)) throw new Error(`unknown argument ${token}; expected ${names.map((entry) => `--${entry}`).join(', ')}`);
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${token} needs a value`);
    values[name] = value;
    index += 1;
  }
  return values;
}

/** The registry this CLI run works against: an explicit id, the environment, or this folder's own. */
function parentFor(flags: Flags): { id: string; created: boolean } {
  const explicit = str(flags, 'parent') ?? process.env['BELLWETHER_PARENT'];
  if (explicit) return { id: explicit, created: false };
  const session = `cli-${path.basename(process.cwd())}`;
  // The daemon names a session's registry after its harness and its session, so this folder's takes the same name and every later command here finds what an earlier one wrote (issue #569).
  const name = parentRecordId('pi', session);
  if (readParent(name)) return { id: name, created: false };
  // os.hostname() answers where $HOSTNAME is empty, which it is in a non-interactive shell, and a hello whose parent has no host is refused (issue #569).
  saveParent({
    ...emptyParent('pi', session, process.cwd(), { host: hostName(), paneId: process.env['HERDR_PANE_ID'], workspaceId: process.env['HERDR_WORKSPACE_ID'] }),
    id: name,
  });
  return { id: name, created: true };
}

function clientFrom(flags: Flags): HerdrClient {
  return new HerdrClient({ socketPath: str(flags, 'socket'), session: str(flags, 'session') });
}

function ok(label: string, detail: string): void {
  console.log(`  ok    ${label}: ${detail}`);
}

function bad(label: string, detail: string): void {
  console.log(`  fail  ${label}: ${detail}`);
}

/** The package root, found by walking up from this file to its package.json. */
function packageRoot(): string | undefined {
  let dir = import.meta.dirname;
  for (let depth = 0; depth < 4; depth += 1) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

type PackageManifest = {
  bin?: Record<string, string>;
  pi?: { extensions?: string[] };
};

/** Harnesses load these two paths by name, so a missing one fails at load time.
 *  doctor names it here, before a user meets it inside a session. */
function checkPackaging(): number {
  const root = packageRoot();
  if (!root) {
    bad('package root', 'no package.json above the CLI');
    return 1;
  }
  let failures = 0;
  let manifest: PackageManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as PackageManifest;
  } catch (error) {
    bad('package.json', String(error));
    return 1;
  }

  const extensions = manifest.pi?.extensions ?? [];
  if (!extensions.length) {
    bad('pi extension', 'package.json declares none');
    failures += 1;
  }
  for (const entry of extensions) {
    const file = path.resolve(root, entry);
    if (fs.existsSync(file)) {
      ok('pi extension', path.relative(root, file));
    } else {
      bad('pi extension', `${entry} does not exist`);
      failures += 1;
    }
  }
  // A pi child starts with -e beside whatever pi's settings load, and pi exits on a duplicate tool.
  for (const copy of guardlessPiCopies()) {
    bad('pi settings', `${copy} predates the guard against a second copy, so a pi child would exit at startup. Run pi install npm:@elecnix/bellwether.`);
    failures += 1;
  }

  const declared = manifest.bin?.['bellwether-mcp'];
  if (!declared) {
    bad('mcp entry', 'package.json declares no bellwether-mcp bin');
    return failures + 1;
  }
  const mcpEntry = path.resolve(root, declared);
  const label = path.relative(root, mcpEntry);
  if (!fs.existsSync(mcpEntry)) {
    bad('mcp entry', `${label} does not exist`);
    failures += 1;
  } else if (!(fs.statSync(mcpEntry).mode & 0o111)) {
    bad('mcp entry', `${label} is not executable`);
    failures += 1;
  } else {
    ok('mcp entry', label);
  }
  return failures;
}

/** `bellwether observer add|list|remove`: the credentials that watch the fleet (issue #332). */
function observerCommand(sub: string | undefined, rest: string[], flags: Flags): number {
  if (sub === 'add') {
    const name = rest[0];
    if (!name) throw new Error('observer add needs a name, such as `bellwether observer add dash`');
    const { record, token } = addObserver(name);
    const out = str(flags, 'out');
    if (out) {
      fs.writeFileSync(out, `${token}\n`, { mode: 0o600 });
      fs.chmodSync(out, 0o600);
      console.log(`observer ${record.name} added; its token is in ${out}, which only you can read. Start ` + `\`bellwether observe --observer ${record.name} --token-file ${out}\`.`);
      return 0;
    }
    console.log(`observer ${record.name} added. This token is shown once and never stored:`);
    console.log(token);
    console.log(`Start \`bellwether observe --observer ${record.name} --token-env BELLWETHER_OBSERVER_TOKEN\` with it in that variable.`);
    return 0;
  }
  if (sub === 'list' || sub === undefined) {
    const records = listObservers();
    if (!records.length) {
      console.log('no observers; `bellwether observer add <name>` makes one');
      return 0;
    }
    for (const record of records) console.log(`${record.name}\tadded ${record.createdAt}`);
    return 0;
  }
  if (sub === 'remove') {
    const name = rest[0];
    if (!name) throw new Error('observer remove needs a name');
    if (!removeObserver(name)) throw new Error(`no observer named ${name}`);
    console.log(`observer ${name} removed; its stream ends before the next change reaches it`);
    return 0;
  }
  throw new Error(`observer ${sub} is not a subcommand; use add, list or remove`);
}

function describeTopology(topology: Topology): string[] {
  const lines = [`TOPOLOGY ${topology.sessions.length} session(s), ${topology.children.length} child(ren), ${topology.peers.length} peer(s), ${topology.links.length} machine(s)`];
  for (const session of topology.sessions) lines.push(`  session ${session.id}${session.agentName ? ` (${session.agentName})` : ''} on ${session.host}, ${session.connected ? 'connected' : 'known'}${session.childId ? `, child ${session.childId}` : ''}${session.peerAddress ? `, peer address ${session.peerAddress}` : ''}`);
  for (const child of topology.children) lines.push(`  child   ${child.name} (${child.id}) of ${child.parentId} on ${child.host}${child.paneId ? ` in pane ${child.paneId}` : ''}, ${child.state}, ${child.origin === 'adopt' ? 'adopted' : child.origin}`);
  for (const peer of topology.peers) lines.push(`  peer    ${peer.name} (${peer.id}) was a child of ${peer.formerParentId}, freed ${peer.freedAt}, on ${peer.host}`);
  for (const link of topology.links) {
    const ending = endingOf(link);
    lines.push(`  machine ${link.host} ${link.status} since ${link.since}${ending ? `: ${ending.text}` : ''}`);
  }
  return lines;
}

function printEvents(events: readonly TopologyEvent[], json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ type: 'topology', events }));
    return;
  }
  for (const event of events) console.log(`${event.at}  ${event.kind}  ${event.text}`);
}

/**
 * `bellwether observe`: a person's window on the fleet. It follows the daemon's
 * topology stream, reconnects after a hand-over, and prints what changed. The
 * connection observes and is refused every act, which the daemon enforces.
 */
async function observeCommand(flags: Flags): Promise<number> {
  const name = str(flags, 'observer') ?? process.env['BELLWETHER_OBSERVER'];
  if (!name) throw new Error('observe needs --observer NAME, or BELLWETHER_OBSERVER; `bellwether observer list` names the ones this machine knows');
  const tokenFile = str(flags, 'token-file') ?? process.env['BELLWETHER_OBSERVER_TOKEN_FILE'];
  const tokenEnv = str(flags, 'token-env') ?? 'BELLWETHER_OBSERVER_TOKEN';
  const token = tokenFile ? fs.readFileSync(tokenFile, 'utf8').trim() : (process.env[tokenEnv] ?? '').trim();
  if (!token) throw new Error(`no token for observer ${name}: pass --token-file FILE, or put it in ${tokenEnv}`);
  const machines = (str(flags, 'machines') ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  const json = flags['json'] === true;
  const home = bellwetherHome();
  const socketPath = process.env['BELLWETHER_DAEMON_SOCKET'] ?? path.join(home, 'daemon.sock');
  let interrupted = false;
  let current: { close: () => void } | undefined;
  let wake: () => void = () => {};
  process.on('SIGINT', () => {
    interrupted = true;
    current?.close();
    wake();
  });
  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  let snapshot: Topology | undefined;
  // An observer never starts a daemon (issue #728). With none to connect to,
  // it says so once and tries again after a wait that doubles up to a
  // ceiling, for as long as the home exists, so a collector run as a service
  // outlasts a restart of the daemon.
  let waitMs = OBSERVE_RETRY_FIRST_MS;
  let waiting = false;
  for (;;) {
    if (!fs.existsSync(home)) {
      console.error(`Bellwether's home ${home} was removed, so this observer has no daemon to wait for and stops.`);
      return 1;
    }
    let stream: Awaited<ReturnType<typeof observeDaemon>>;
    try {
      stream = await observeDaemon({
        home,
        socketPath,
        observer: name,
        token,
        ...(machines.length ? { machines } : {}),
        onSnapshot: (next) => {
          if (json) console.log(JSON.stringify({ type: 'snapshot', topology: next }));
          else for (const line of describeTopology(next)) console.log(line);
        },
        onEvent: (events) => printEvents(events, json),
      });
    } catch (error) {
      if (!(error instanceof NoDaemonToObserve)) throw error;
      if (!waiting) console.error(error.message);
      waiting = true;
      await pause(waitMs);
      if (interrupted) return 0;
      waitMs = Math.min(waitMs * 2, OBSERVE_RETRY_CEILING_MS);
      continue;
    }
    waiting = false;
    waitMs = OBSERVE_RETRY_FIRST_MS;
    current = stream;
    // A hand-over closed the stream: the same snapshot names what changed while the observer was away.
    const previous = snapshot;
    snapshot = stream.snapshot;
    await stream.done;
    if (interrupted) return 0;
    if (previous && !json) console.log('RECONNECTED the daemon handed over, or stopped; watching again');
    await pause(OBSERVE_RETRY_FIRST_MS);
    if (interrupted) return 0;
  }
}

/** The first wait of an observer with no daemon to connect to, and the ceiling its doubling stops at. */
export const OBSERVE_RETRY_FIRST_MS = 250;
export const OBSERVE_RETRY_CEILING_MS = 30_000;

/**
 * Which level a machine doctor cannot connect to takes (issue #511). A machine
 * that is off has no wrong answer to find, so it warns, and a machine the
 * fleet reads and finds wrong still fails. A caller that wants the older,
 * stricter answer passes `--unreachable fail`.
 */
type UnreachableLevel = 'warn' | 'fail';

async function doctor(options: { sessionDetail?: boolean; unreachable?: UnreachableLevel } = {}): Promise<number> {
  const unreachable: UnreachableLevel = options.unreachable ?? 'warn';
  let failures = 0;
  // The versions line in the upgrade report names this install's build, so the header does not repeat it.
  console.log(`bellwether home  ${bellwetherHome()}`);
  const daemonSocket = path.join(bellwetherHome(), 'daemon.sock');
  const daemonLive = daemonIsLive(bellwetherHome());
  // A machine doctor cannot connect to, by the name the relay and the move check both use.
  const warned = new Set<string>();
  // The upgrade report: which code the daemon and each session run, and whether a hand-over has finished.
  const upgrade = await gatherUpgrade(bellwetherHome(), daemonSocket);
  const upgradeReport = describeUpgrade(upgrade, options);
  for (const line of upgradeReport.lines) console.log(`  ${line}`);
  // An upgrade deleted the running daemon's install, so it serves from memory only (issue #309).
  if (upgradeReport.entryGone) failures += 1;
  // The daemon refuses every call this install makes, so nothing here works until one side changes (issue #131).
  if (upgradeReport.refused) failures += 1;
  const herdrLine = daemonHerdrLine(upgrade.sessions);
  if (herdrLine) {
    console.log(`  ${herdrLine.line}`);
    if (herdrLine.failed) failures += 1;
  }
  failures += checkPackaging();
  failures += checkToolSources();
  // Each tool file that names, or named, an install path an upgrade deleted (issue #266).
  for (const line of toolFileLines()) console.log(`  ${line}`);
  failures += await checkRelay(daemonLive, daemonSocket, unreachable, warned);
  // The daemon's open herdr connections, per session and in total: a watcher
  // that leaks one per reconcile held thousands before herdr ran out of file
  // handles (issue #407).
  for (const line of herdrConnectionLines(upgrade.sessions)) console.log(`  ${line.line}`);
  // The size of the home, and what the next prune would remove, before it becomes a problem.
  const connected = new Set(upgrade.sessions && 'sessions' in upgrade.sessions ? upgrade.sessions.sessions.map((session) => session.parentId) : []);
  const listed = Boolean(upgrade.sessions && 'sessions' in upgrade.sessions);
  for (const line of describeState({ connected, now: Date.now(), connectedUnknown: !listed })) console.log(`  ${line}`);
  // What waits in each outbox, split by what became of it and how old it is (issue #427, face 3).
  for (const line of outboxReportLines({ connected, now: Date.now(), connectedUnknown: !listed })) console.log(`  ${line}`);
  // The herdr session this machine's daemon watches, from the machine file (issue #504).
  const daemonHerdr = daemonLive ? readLock(bellwetherHome())?.herdr : undefined;
  const sessionHerdrs = upgrade.sessions && 'sessions' in upgrade.sessions ? upgrade.sessions.sessions : [];
  const machine = await machineHerdrReport({ daemonLive, ...(daemonHerdr === undefined ? {} : { daemonHerdr }), fallback: () => resolveSocketPath(), sessions: sessionHerdrs });
  for (const line of machine.lines) console.log(`  ${line}`);
  // gh, git and ssh as the daemon found them, which a service unit's PATH may lack (issue #551).
  for (const line of binariesLines(daemonLive ? readLock(bellwetherHome())?.binaries : undefined, daemonLive)) console.log(`  ${line}`);
  // The saved herdr machines, listed once for the move check and the placement lines below.
  let listing: Promise<MachineProfile[]> | undefined;
  const savedMachines: MachineLister = () => (listing ??= listMachines());
  failures += machine.failures;
  const socket = machine.socket;
  if (!fs.existsSync(socket)) {
    console.log(`  fail  herdr socket: ${socket} does not exist`);
    return 1;
  }
  console.log(`  ok    herdr socket: ${socket}`);
  const herdr = new HerdrClient({ socketPath: socket });
  let panes: Awaited<ReturnType<HerdrClient['paneList']>> | undefined;
  try {
    panes = await herdr.paneList();
    console.log(`  ok    herdr api: ${panes.length} panes`);
  } catch (error) {
    console.log(`  fail  herdr api: ${String(error)}`);
    failures += 1;
  }
  // A parent with no running child is counted in the state line, not listed. A
  // child of a session that is not connected has no watcher, and this daemon
  // records its exit only in a quiet pass, so the line says when (issues #131, #428).
  for (const parent of listParents()) {
    const live = parent.children.filter((child) => !child.exitedAt);
    if (!live.length) continue;
    const unwatched = listed && !connected.has(parent.id) ? quietParentNote() : '';
    console.log(`  ${parent.id}: ${live.length} live of ${parent.children.length} children, updated ${parent.updatedAt}${unwatched}`);
    for (const child of live) console.log(`    ${child.name} on ${machineLabel(hostOf(child))}, workspace ${workspaceColumn(child)}${child.toolSource ? `, tools from ${describeToolSource(child.toolSource)}` : ''}`);
  }
  // Every secret a child holds, with the path the plaintext went to and never the value.
  const secretLines = listParents().flatMap((parent) => parent.children.flatMap((child) => describeSecrets(child)));
  for (const line of secretLines) console.log(/^(fail|warn)\s/.test(line) ? `  ${line}` : `  ok    ${line}`);
  failures += secretLines.filter((line) => line.startsWith('fail')).length;
  // Each route a child can start on, and what a child on it sees that a bare one does not.
  const routeLines = describeRoutes(() => readRoutes(), listParents().flatMap((parent) => parent.children).filter((child) => !child.exitedAt).map((child) => ({ name: child.name, ...(child.host ? { host: child.host } : {}), ...(child.route ? { route: child.route } : {}) })));
  for (const line of routeLines) console.log(`  ${line}`);
  failures += routeLines.filter((line) => line.startsWith('fail')).length;
  // The channels every session loads, and the file a person edits to change them (issues #561, #572).
  const channelLines = describeChannelConfig();
  for (const line of channelLines) console.log(`  ${line}`);
  failures += channelLines.filter((line) => line.startsWith('fail')).length;
  // A live Claude Code session whose settings or launch environment turn off
  // its feature-flag client takes no channel message at all, so a restart of it
  // would be refused (channel-env.ts). One fail line per session names the
  // variable and the file that sets it, and the child on another machine is
  // that machine's to judge.
  const sessionEnv: LiveSessionEnv[] = [];
  for (const parent of listParents()) {
    // A workflow's record launches no harness, so no variable of its environment can mute it.
    const holder = sessionOf(parent);
    const sessionEntry = holder ? harnessNamed(holder.harness) : undefined;
    if (sessionEntry) sessionEnv.push({ label: `session ${parent.id} (${sessionEntry.label})`, entry: sessionEntry, ...(parent.cwd ? { cwd: parent.cwd } : {}) });
    for (const child of parent.children) {
      if (child.exitedAt || hostOf(child) !== LOCAL_HOST) continue;
      const childEntry = harnessNamed(child.harness) ?? harnessFor(child.kind);
      const settings = claudeSettingsPath(child.id);
      sessionEnv.push({ label: `${child.name} (${child.kind})`, ...(childEntry ? { entry: childEntry } : {}), ...(child.cwd ? { cwd: child.cwd } : {}), ...(fs.existsSync(settings) ? { settingsFiles: [settings] } : {}) });
    }
  }
  const sessionEnvLines = channelEnvLines(sessionEnv, process.env);
  for (const line of sessionEnvLines) console.log(`  ${line}`);
  failures += sessionEnvLines.filter((line) => line.startsWith('fail')).length;
  // A restart that closed a session's pane and never brought it back (issue #185).
  const lostRestarts = restartFailureLines(listParents());
  // A session this machine handed to another one (issue #383): an info line once it runs there, and a fail line while the crossing is unfinished.
  const moved = movedSessionLines();
  for (const line of moved) console.log(`  ${line.line}`);
  failures += moved.filter((line) => line.failed).length;
  for (const line of lostRestarts) console.log(`  ${line}`);
  failures += lostRestarts.length;
  // Every request in flight, with its bound and its owner. A request no session could end is information: the next prune gives it up (issue #338). A live daemon that lists its sessions says which are connected, and with no daemon at all none is, because a session holds a socket connection to it.
  const sessionsLive = listed ? connected : daemonLive ? undefined : new Set<string>();
  const requests = requestLines(requestsInFlight(listParents(), retirementInFlight, sessionsLive));
  for (const line of requests) console.log(`  ${line}`);
  failures += requests.filter((line) => line.startsWith('fail')).length;
  // Why a self-restart gave up without running (issue #188).
  for (const line of restartWaitLines(listParents())) console.log(`  ${line}`);
  // Launch arguments a restart changed from what a session was spawned with (issue #884).
  const launchArgs = launchArgsDoctorLines(listParents());
  for (const line of launchArgs) console.log(`  ${line}`);
  failures += launchArgs.filter((line) => line.startsWith('fail')).length;
  // Who holds each live child, on which machine and by what evidence, and each pane whose sources of authority disagree (issue #279).
  const authority = authorityLines(listParents(), listRelayRecords());
  for (const line of authority) console.log(`  ${line}`);
  failures += authority.filter((line) => line.startsWith('fail')).length;
  // Each child whose machine holds no record of it while this registry does (issue #219).
  for (const line of farRecordLines(listParents())) console.log(`  ${line}`);
  // Each child on a route whose first turn failed on its provider, with the restart that has fixed one (issue #681).
  for (const line of routedFirstTurnLines(listParents())) console.log(`  ${line}`);
  // Each adopted child whose machine could not confirm its claim once the relay came back (issue #257).
  for (const line of claimUnconfirmedLines(listParents())) console.log(`  ${line}`);
  // Each child a session here freed, and each freed agent whose record is here (issue #262).
  for (const line of peerDoctorLines()) console.log(`  ${line}`);
  // Each connection whose hello claimed a child id it does not hold (issue #849).
  for (const line of refusedClaimLines(upgrade.sessions && 'sessions' in upgrade.sessions ? upgrade.sessions.sessions : [])) console.log(`  ${line}`);
  // Each observer credential, and whether it watches the fleet now (issue #332).
  const observerRecords = listObservers();
  const observerConnections = upgrade.sessions && 'sessions' in upgrade.sessions ? upgrade.sessions.observers : undefined;
  if (!observerRecords.length) console.log('  info  observers: none; `bellwether observer add <name>` lets a person watch the topology without acting on it');
  for (const line of observerDoctorLines(observerRecords, observerConnections)) console.log(`  ${line}`);
  // Each watch, its state and its owner, and whether anything starts the daemon that runs them after a reboot (docs/watches.md).
  const watchRecords = homeStore().watches();
  if (watchRecords.length) {
    const lockRecord = readLock(bellwetherHome());
    const unit = lockRecord && daemonLive ? Boolean(await serviceJobOf(lockRecord.pid)) : undefined;
    const lines = watchLines({ watches: watchRecords.filter(isWatch).map((record) => ({ record, unread: homeStore().watchInboxSize(record.id).unread })), parents: listParents(), ...(listed ? { connected } : {}), ...(unit === undefined ? {} : { serviceUnit: unit }), now: Date.now() });
    for (const line of lines) console.log(`  ${line}`);
    failures += lines.filter((line) => line.startsWith('fail')).length;
  }
  // Each scheduled job, and whether the daemon that ticks it outlives this machine's reboot (docs/design/scheduled-spawns.md).
  const jobRecords = homeStore().jobs();
  if (jobRecords.length) {
    const lockRecord = readLock(bellwetherHome());
    const unit = lockRecord && daemonLive ? Boolean(await serviceJobOf(lockRecord.pid)) : undefined;
    const lines = scheduleLines({ jobs: jobRecords, parents: listParents(), daemonRunning: Boolean(lockRecord && daemonLive), ...(unit === undefined ? {} : { serviceUnit: unit }), now: Date.now() });
    for (const line of lines) console.log(`  ${line}`);
    failures += lines.filter((line) => line.startsWith('fail')).length;
  }
  // Each attached plugin a person granted, and whether it is connected (docs/plugins.md).
  for (const line of pluginLines(homeStore().plugins(), Date.now())) console.log(`  ${line}`);
  // Each exited child whose relay-cleanup failed on its machine, so its claim or files stay there (issue #258).
  for (const line of cleanupPendingLines(listParents())) console.log(`  ${line}`);
  // A recent teleport, and a teleported child that has not read its notice (issue #226).
  for (const line of teleportLines(listParents())) console.log(`  ${line}`);
  for (const line of compactLines(listParents())) console.log(`  ${line}`);
  // A crossing under way shows as one, not as an exit, and a child a crossing left on neither machine fails (issue #226).
  const crossings = crossingLines(listParents());
  for (const line of crossings) console.log(`  ${line}`);
  failures += crossings.filter((line) => line.startsWith('fail')).length;
  // Each session on this machine whose pane is gone, and the command that brings it back (issue #187).
  const view = panes ? await herdrView(herdr, panes) : undefined;
  if (view) {
    const here = hostName();
    const gone = goneSessionLines(listParents(), view, { connected, now: Date.now(), isLocal: (record) => sameMachine(record, here) });
    for (const line of gone) console.log(`  ${line}`);
  }
  // A session that runs in its pane without its Bellwether channel, which a restart saw or its transcript records (issue #860). Only a daemon that lists its sessions says which are connected.
  if (listed) {
    const here = hostName();
    const deafSessions = channelMissingLines(listParents(), view, { connected, isLocal: (record) => sameMachine(record, here) });
    for (const line of deafSessions) console.log(`  ${line}`);
    failures += deafSessions.length;
  }
  failures += await checkMoves(socket, unreachable, warned, savedMachines);
  // Where each session's children live, when that is not where a reader would look first (issue #504). The
  // profiles come from the listing the move check made within its bound; a listing still out leaves the far lines unsaid.
  let profiles: MachineProfile[] = [];
  await Promise.race([savedMachines().then((list) => (profiles = list), () => undefined), new Promise((resolve) => setImmediate(resolve))]);
  for (const line of placementLines(listParents(), (host) => {
    const profile = profiles.find((entry) => entry.label === host || entry.id === host);
    return profile ? { session: profile.session, named: profile.sessionNamed === true } : undefined;
  })) console.log(`  ${line}`);
  // One line for the whole run, so each warning above stays about its machine.
  if (warned.size && unreachable === 'warn') console.log(`  info  unreachable: a machine doctor cannot connect to is a warning, because the fleet cannot read it to find a fault; pass --unreachable fail to count it`);
  return failures;
}

/**
 * Which level an unreachable machine takes, from `--unreachable` (issue #511).
 * Doctor warns by default, so a machine that is off leaves the run at zero,
 * and `fail` keeps the answer a caller had before this release.
 */
function unreachableLevel(flags: Flags): UnreachableLevel {
  const level = str(flags, 'unreachable');
  if (level === undefined) return 'warn';
  if (level === 'warn' || level === 'fail') return level;
  throw new Error(`--unreachable takes warn or fail, not ${level}: warn leaves a machine doctor cannot connect to out of the exit code, and fail counts it`);
}

/**
 * One line per harness: which server gives a session on this machine its
 * Bellwether tools, and what a spawned child gets instead, with each duplicate
 * the spawn keeps out and how. Claude Code's project scope is read from the
 * directory doctor runs in.
 */
function checkToolSources(): number {
  const policy = readChannelPolicy();
  const lines = [
    describeClaudeTools(findAmbientServers(process.cwd())),
    describePiTools(),
    // Claude Code loads a plugin channel on --channels only when this machine's
    // managed settings allow it. Saying so once is what makes a session that a
    // launcher started with --channels=, and that came online mute, findable.
    { level: policy.present && policy.channelsEnabled && policy.plugins.length ? ('ok' as const) : ('info' as const), text: `channels claude-code: ${describeChannelPolicy(policy)}` },
    ...refusedChannelLines(policy),
  ];
  for (const line of lines) console.log(`  ${line.level.padEnd(5)} ${line.text}`);
  return lines.filter((line) => line.level === 'fail').length;
}

/**
 * The sessions this machine runs whose command line asks for a plugin on
 * --channels that the policy refuses. Claude Code drops such an entry without a
 * word, so the session is online and mute on that channel (issue #561).
 */
function refusedChannelLines(policy: ChannelPolicy): { level: 'warn' | 'info'; text: string }[] {
  let table = '';
  try {
    table = execFileSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8', timeout: 10_000 });
  } catch {
    return [];
  }
  const lines: { level: 'warn'; text: string }[] = [];
  for (const line of table.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const [, pid, args] = match;
    const refused = refusedOnCommandLine(args ?? '', policy);
    if (!refused.length) continue;
    let session: string | undefined;
    try {
      const file = path.join(claudeConfigDir(), 'sessions', `${pid}.json`);
      session = (JSON.parse(fs.readFileSync(file, 'utf8')) as { sessionId?: string }).sessionId;
    } catch {
      // Not a Claude Code session, or its record is gone.
    }
    const who = session ? `session ${session}` : `pid ${pid}`;
    lines.push({ level: 'warn', text: `channels: ${who} asks for ${refused.join(', ')} on --channels, and ${policyRefusal(refused[0] as string, policy)}. That channel never loads. Restart it with --dangerously-load-development-channels, or add the plugin to allowedChannelPlugins in ${policy.dir}.` });
  }
  return lines;
}

function machineLabel(host: string): string {
  return host === LOCAL_HOST ? 'this machine' : `machine ${host}`;
}

function harnessLine(probe: ProbeResult, harness: MovableHarness): string {
  const name = harness === 'pi' ? 'pi' : 'claude';
  const found = probe.harnesses[harness];
  if (!found?.path) return `${name} missing${found?.error ? ` (${found.error})` : ''}`;
  return found.version ? `${name} ${found.version}` : `${name} at ${found.path}, version unreadable${found.error ? ` (${found.error})` : ''}`;
}

/** Settle with `work`, or reject once `signal` aborts, with a message that names the bound. */
function within<T>(work: Promise<T>, signal: AbortSignal, budgetMs: number): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      const fail = (): void => reject(new RemoteTimeoutError(`no answer within ${budgetMs / 1000} s, the bound doctor sets on the whole move check`));
      if (signal.aborted) fail();
      else signal.addEventListener('abort', fail, { once: true });
    }),
  ]);
}

/** The herdr integrations doctor reports for each machine: the ones the movable harnesses need for their sessions. */
const INTEGRATION_TARGETS = ['claude', 'pi'].map((kind) => integrationOf(harnessFor(kind))).filter((target): target is string => Boolean(target));

/**
 * Why doctor could not read a machine for the move check. A timeout is only
 * that: the machine did not answer within doctor's bound, which agent_move,
 * with 120 s for each call, does not share. Any other failure is one that
 * agent_move would meet too.
 */
function unreadMachine(failure: Error | undefined): string {
  if (!failure || failure instanceof RemoteTimeoutError) {
    return `unknown, because it did not answer within ${MOVE_CHECK_CALL_MS / 1000} s, the bound doctor sets on each call of the move check (${failure?.message ?? 'no answer'}). That alone shows no fault there, so doctor cannot tell whether a child can move there or from there.`;
  }
  return `no child can move there or from there until this is fixed: ${failure.message}`;
}

/**
 * What agent_move would need on each known machine: the harness, its version,
 * and pi's models, then for each live claude or pi child, whether each other
 * machine could take it. These are information, not failures: a machine that
 * cannot take a child only refuses a move to it. The whole check runs within
 * MOVE_CHECK_BUDGET_MS. A machine ssh never reached warns, as the relay line
 * for it does, and the relay's own line carries the detail once it printed
 * one (issue #511).
 */
async function checkMoves(socket: string, unreachable: UnreachableLevel, warned: Set<string>, lister: MachineLister = listMachines): Promise<number> {
  let failures = 0;
  const budgetMs = MOVE_CHECK_BUDGET_MS;
  const signal = AbortSignal.timeout(budgetMs);
  let hosts: string[];
  try {
    hosts = await within(knownHosts(lister), signal, budgetMs);
  } catch (error) {
    // A machine file that names no herdr is a finding about this machine, not a failed listing (issue #775).
    if (error instanceof NoMachineHerdr) console.log(`  info  move: ${error.message} Until then only this machine is checked.`);
    else console.log(`  info  move: the saved herdr machines could not be listed (${(error as Error).message}), so only this machine is checked`);
    hosts = [LOCAL_HOST];
  }
  const children = listParents().flatMap((parent) => parent.children).filter((child): child is ChildRecord & { harness: MovableHarness } => !child.exitedAt && harnessNamed(child.harness)?.movable === true);
  const endpointFor = moveEndpoints(undefined, { timeoutMs: MOVE_CHECK_CALL_MS, signal });
  const probes = new Map<string, ProbeResult | Error>();
  // herdr's integrations on each machine, from the integration.list call a move makes there, beside the probe.
  const clientFor = machineClients(new HerdrClient({ socketPath: socket }), resolveMachine, { probe: sshFarSessionProbe(undefined, { timeoutMs: MOVE_CHECK_CALL_MS, signal }) });
  const integrations = new Map<string, Map<string, string> | Error>();
  const readIntegrations = async (host: string): Promise<void> => {
    try {
      const client = await within(clientFor(host), signal, budgetMs);
      const requester = { request: (method: string, params?: Record<string, unknown>) => client.request(method, params, { signal, timeoutMs: MOVE_CHECK_CALL_MS }) };
      integrations.set(host, await within(listIntegrations(requester), signal, budgetMs));
    } catch (error) {
      integrations.set(host, error instanceof Error ? error : new Error(String(error)));
    }
  };
  await Promise.all([
    ...hosts.map(async (host) => {
      const piSessions = children.filter((child) => hostOf(child) === host && child.harness === 'pi' && child.session?.value).map((child) => child.session?.value as string);
      try {
        probes.set(host, await within(endpointFor(host).probe({ piModels: true, piSessions }), signal, budgetMs));
      } catch (error) {
        probes.set(host, error instanceof Error ? error : new Error(String(error)));
      }
    }),
    ...hosts.map(readIntegrations),
  ]);
  for (const host of hosts) {
    const probe = probes.get(host);
    if (!probe || probe instanceof Error) {
      const failure = probe instanceof Error ? probe : undefined;
      if (failure && sshNeverConnected(failure.message)) {
        const record: MachineRecord | undefined = readMemory()[host];
        if ([...warned].some((name) => machineNames.same(name, host))) {
          console.log(`  info  move ${machineLabel(host)}: not checked, because it is unreachable, and the relay line above says when it was last seen and the last error`);
        } else {
          warned.add(host);
          const detail = `unreachable, ${machineReachDetail(record?.lastConnectedAt, failure.message, 'error')}`;
          if (unreachable === 'fail') {
            bad(`move ${machineLabel(host)}`, detail);
            failures += 1;
          } else console.log(`  warn  move ${machineLabel(host)}: ${detail}`);
        }
      } else {
        console.log(`  info  move ${machineLabel(host)}: ${unreadMachine(failure)}`);
      }
      continue;
    }
    const models = describePiModels(probe.piModels, probe.piModelsError);
    const herdrSays = describeIntegrations(integrations.get(host) ?? new Error('not read'), INTEGRATION_TARGETS, host);
    console.log(`  info  move ${machineLabel(host)} (${probe.hostname}): ${harnessLine(probe, 'claude-code')}, ${harnessLine(probe, 'pi')}, ${models}, ${herdrSays}, bellwether ${probe.bellwether}`);
  }
  for (const child of children) {
    const source = hostOf(child);
    const sourceProbe = probes.get(source);
    if (!sourceProbe || sourceProbe instanceof Error) {
      console.log(`  info  move ${child.name}: not checked, because its machine ${source === LOCAL_HOST ? 'here' : source} could not be read`);
      continue;
    }
    const pair: ModelPair | undefined = child.session?.value ? (sourceProbe.piSessionModels?.[child.session.value] ?? undefined) : undefined;
    for (const target of hosts) {
      if (target === source) continue;
      const targetProbe = probes.get(target);
      if (!targetProbe || targetProbe instanceof Error) continue;
      const reasons = moveRefusals({
        childName: child.name,
        harness: child.harness,
        status: 'idle',
        exited: false,
        source,
        target,
        hasSession: Boolean(child.session),
        sourceHarness: sourceProbe.harnesses[child.harness],
        targetHarness: targetProbe.harnesses[child.harness],
        piModel: pair,
        targetModels: targetProbe.piModels,
        targetModelsError: targetProbe.piModelsError,
        targetModelsFile: targetProbe.piModelsFile,
      });
      const about = `${child.name} (${child.harness === 'pi' ? `pi${pair ? `, ${pairLabel(pair)}` : ''}` : 'claude'}) from ${machineLabel(source)} to ${machineLabel(target)}`;
      if (reasons.length) console.log(`  info  move ${about} would be refused: ${reasons.join(' ')}`);
      else console.log(`  ok    move ${about}: the harness and its version${child.harness === 'pi' ? ', and the provider and model,' : ''} are there. The working directory is checked when the move runs.`);
    }
  }
  return failures;
}

/** `bellwether watch list` reads the store; `bellwether watch remove` asks the daemon, which alone stops a plugin. */
async function watchCommand(verb: 'list' | 'remove', target: string | undefined): Promise<number> {
  if (verb === 'list') {
    const lines = watchLines({ watches: homeStore().watches().filter(isWatch).map((record) => ({ record, unread: homeStore().watchInboxSize(record.id).unread })), parents: listParents(), now: Date.now() });
    if (!lines.length) console.log('no watch on this machine');
    for (const line of lines) console.log(line);
    return 0;
  }
  if (!target) throw new Error('watch remove needs the watch id, as `bellwether watch list` prints it');
  console.log(await daemonWatchRemove(target));
  return 0;
}

/**
 * `bellwether cron list`, `cron remove JOB [--stop-agent]` and `cron resume
 * JOB`: a person's view of every scheduled job on this machine, through the
 * daemon, which alone ticks them and tells each owner what a person did.
 */
async function cronCommand(verb: string | undefined, named: string | undefined, flags: Flags): Promise<number> {
  // `--stop-agent` takes no value, so a job written after it, as in `cron remove --stop-agent JOB`, is still the job.
  const swallowed = typeof flags['stop-agent'] === 'string' ? flags['stop-agent'] : undefined;
  const target = named ?? swallowed;
  if (verb !== 'list' && verb !== 'remove' && verb !== 'resume') throw new Error('cron takes list, remove JOB [--stop-agent] or resume JOB');
  if (verb !== 'list' && !target) throw new Error(`cron ${verb} needs the job, by name or id, as \`bellwether cron list\` prints it`);
  const stopAgent = verb === 'remove' && (flags['stop-agent'] === true || swallowed !== undefined);
  const by = ['bellwether cron', verb, ...(target ? [target] : []), ...(stopAgent ? ['--stop-agent'] : [])].join(' ');
  console.log(await daemonCron({ op: verb, ...(target ? { job: target } : {}), ...(stopAgent ? { stopAgent } : {}), by }));
  return 0;
}

/**
 * `bellwether channels [list [HARNESS]]`, `add HARNESS ENTRY` and
 * `remove HARNESS ENTRY`: the machine's channel list, one per harness, in the
 * JSON file every session Bellwether starts or restarts reads (issues #561,
 * #572). `list` prints the file it read, so a person can edit it by hand.
 */
/**
 * `bellwether machine herdr`: write the herdr session this machine's daemon
 * watches into the machine file (issue #504). A running daemon reads the file
 * at each call, so nothing restarts.
 */
/**
 * A workflow step's worktree on this machine (issue #717): `worktree ensure`
 * builds it from the workflow's base, or returns the one an earlier call made
 * for the same place. The caller prints the JSON, which a parent on another
 * machine reads over SSH.
 */
function worktreeCommand(verb: string | undefined, flags: Flags): number {
  if (verb !== 'ensure') throw new Error('worktree takes one verb, ensure: --cwd DIR --base COMMIT --workflow ID --place PLACE');
  const cwd = str(flags, 'cwd');
  const base = str(flags, 'base');
  const workflow = str(flags, 'workflow');
  const place = str(flags, 'place');
  if (!cwd || !base || !workflow || !place) throw new Error('worktree ensure needs --cwd, --base, --workflow and --place');
  console.log(JSON.stringify(ensureWorktree({ cwd, base, workflow, place })));
  return 0;
}

function machineCommand(verb: string | undefined, flags: Flags, name?: string): number {
  if (verb === 'binary') {
    // Where this machine's daemon runs gh, git or ssh, for a daemon whose service PATH lacks one (issue #551).
    if (!name) throw new Error('machine binary needs a program, as `bellwether machine binary gh --path /path/to/gh` or `--clear`');
    const program = str(flags, 'path');
    if (Boolean(program) === (flags['clear'] === true)) throw new Error('machine binary needs one of --path PATH or --clear');
    const file = setMachineBinary(name, program ? path.resolve(program) : undefined);
    console.log(program ? `${file} names ${name} as ${path.resolve(program)}; this machine's daemon runs it from its next call` : `${file} no longer names ${name}; this machine's daemon looks for it on its PATH at its next start`);
    return 0;
  }
  if (verb !== 'herdr') throw new Error(`unknown machine command ${verb ?? '(none)'}; expected \`bellwether machine herdr --session NAME\`, \`--socket PATH\` or \`bellwether machine binary NAME --path PATH\``);
  // A parent's daemon on another machine asks which session to bridge to: the one this file records, or none.
  if (flags['print'] === true) {
    console.log(JSON.stringify(machineHerdrSession() ?? {}));
    return 0;
  }
  const session = str(flags, 'session');
  const socket = str(flags, 'socket');
  if (Boolean(session) === Boolean(socket)) throw new Error('machine herdr needs one of --session NAME or --socket PATH');
  const file = setMachineHerdr(session ? { session } : { socket: path.resolve(socket as string) });
  console.log(`${file} names herdr ${session ? `session ${session}` : `socket ${path.resolve(socket as string)}`}; this machine's daemon watches it from its next call`);
  return 0;
}

async function channelsCommand(verb: string | undefined, args: string[], home: string): Promise<number> {
  if (!verb || verb === 'list') {
    const listed = listChannelConfig(args[0]);
    for (const line of listed.lines) console.log(line);
    return listed.marked ? 1 : 0;
  }
  if (verb !== 'add' && verb !== 'remove') throw new Error(`unknown channels command ${verb}; expected list, add or remove`);
  const [harness, entry] = args;
  if (!harness) throw new Error(`channels ${verb} needs a harness and an entry, such as \`bellwether channels ${verb} claude server:example-inbox\``);
  // The 0.1.25 form named the entry alone. Its refusal gives the command to
  // run, and the harness when the entry's form belongs to exactly one.
  if (entry === undefined) throw new Error(oneArgumentRefusal(verb, harness));
  await migrateBeforeWrite(home);
  if (verb === 'add') {
    const done = addChannel(harness, entry, { home });
    console.log(done.changed ? `${done.file} now lists ${entry.trim()} under ${harness}; every ${harnessLabel(harness)} session Bellwether starts or restarts loads it` : `${done.file} already lists ${entry.trim()} under ${harness}, which every ${harnessLabel(harness)} session Bellwether starts or restarts loads`);
    return 0;
  }
  const done = removeChannel(harness, entry, { home });
  console.log(`${done.file} now lists ${done.entries.length ? done.entries.join(', ') : 'no entry'} under ${harness}`);
  return 0;
}

/** A harness's name for a person, for a command's reply. */
function harnessLabel(kind: string): string {
  return harnessFor(kind)?.label ?? kind;
}

/**
 * Move the 0.1.25 text file before a command writes (issue #572). A daemon on
 * this machine is handed over first, because a 0.1.25 daemon still reads the
 * text file at every launch, and only the daemon may delete it while it runs.
 * With no daemon, nothing reads the old file, so the command moves it under the
 * lock the daemon would have held. Either way a refused move leaves the file
 * for doctor to name, and the command's own write goes on.
 */
async function migrateBeforeWrite(home: string): Promise<void> {
  const socketPath = process.env['BELLWETHER_DAEMON_SOCKET'] ?? path.join(home, 'daemon.sock');
  try {
    if (await canConnect(socketPath)) {
      const handed = await ensureDaemon(home, socketPath);
      if (handed.notice) console.error(`bellwether channels: ${handed.notice}`);
    }
  } catch (error) {
    console.error(`bellwether channels: could not reach the daemon first: ${(error as Error).message}`);
  }
  try {
    const moved = migrateLegacyChannels({ home });
    if (moved.status === 'moved') console.error(`bellwether channels: moved ${moved.legacy} into ${moved.file}`);
    else if (moved.status === 'refused' && moved.reason) console.error(`bellwether channels: ${moved.reason}`);
  } catch (error) {
    // The command's own write still goes on: doctor names what is still waiting.
    console.error(`bellwether channels: ${(error as Error).message}`);
  }
}

/** One line of `bellwether help`, with the verb it belongs to, so `bellwether <verb> --help` prints its own (issue #569). */
interface HelpLine {
  verb: string;
  text: string;
}

const HELP_USAGE: string[] = [
  'Usage: bellwether <daemon|drain|spawn|watch|watch-host|plugin|list|read|send|stop|restart|move|teleport|free|resume|report|adopt|channels|knowledge|parents|ancestry|observer|observe|doctor|version> [--debug]',
  '  --debug                                  print the stack trace of a failure, as BELLWETHER_DEBUG=1 does; for doctor, also list each session it would otherwise count',
  '  <verb> --help                            print that verb\'s own lines, without a parent registry or a daemon',
];

/** The verbs that answer from this machine and its files, whatever parent registry this folder has. */
const HELP_WITHOUT_REGISTRY = 'Without a parent registry, these answer from this machine and its files:';

/** The verbs that act for one registry, and the order they take it from (issue #569). */
const HELP_FOR_REGISTRY = 'For a parent registry, these act on one: --parent ID, else BELLWETHER_PARENT, else this folder\'s own registry, which the first of these commands here writes. `bellwether parents` lists this machine\'s:';

const HELP_MACHINE: HelpLine[] = [
  { verb: 'daemon', text: '  daemon [--socket PATH]                   run the local daemon in the foreground' },
  { verb: 'drain', text: '  drain  [--socket PATH] [--stop]          replace the running daemon with this install\'s once its calls finish; with --stop, leave the next client to start it' },
  { verb: 'version', text: '  version                                  print the installed version and the commit it was built from (also --version), without asking the daemon' },
  { verb: 'resume', text: '  resume SESSION [--label L] [--cwd DIR]    bring back a session whose pane is gone, from its record: a registry id, a session id or its last pane. --cwd points the record at the folder the session runs in, when the one it names is gone' },
  { verb: 'watch', text: '  watch list | remove ID                    the watches on this machine, and how to end one whichever session owns it' },
  { verb: 'cron', text: '  cron list | remove JOB [--stop-agent] | resume JOB   the scheduled jobs on this machine, and how to end or resume one' },
  { verb: 'watch-host', text: '  watch-host MODULE                         run a watch plugin written as a JavaScript module; a plugin manifest names it as its command' },
  { verb: 'plugin', text: '  plugin grant NAME [--visibility machine|owner|sessions] [--owner ID] [--sessions A,B] [--alias X] [--feedback] [--out FILE]  grant an attached plugin a token, printed once or written to FILE with mode 0600' },
  { verb: 'plugin', text: '  plugin revoke NAME | remove NAME | list   end a grant and close its connection, or list the grants on this machine' },
  { verb: 'machine', text: '  machine herdr --session NAME | --socket PATH  name the herdr session this machine\'s daemon watches, in ~/.config/bellwether/machine.json' },
  { verb: 'machine', text: '  machine herdr --print                        print that session as JSON, which a parent on another machine bridges to' },
  { verb: 'machine', text: '  machine binary gh|git|ssh --path PATH | --clear  name where this machine\'s daemon runs gh, git or ssh, in the same file' },
  { verb: 'channels', text: '  channels [list [HARNESS]]                 the channels every session Bellwether starts or restarts loads, from ~/.config/bellwether/config.json or BELLWETHER_CONFIG' },
  { verb: 'channels', text: '  channels add HARNESS ENTRY | remove HARNESS ENTRY  file ENTRY under one harness, such as add claude server:<name> or add pi extension:<source>' },
  { verb: 'parents', text: '  parents                                   this machine\'s parent registries, each with its children and its folder' },
  { verb: 'ancestry', text: '  ancestry AGENT [--json] [--socket PATH]  the agent\'s ancestors, nearest first, and which still run; AGENT is <harness>:<session>, such as claude:<id> or pi:<id>' },
  { verb: 'doctor', text: '  doctor [--unreachable warn|fail] [--debug]  what this machine and its machines look like; a machine ssh cannot reach warns, and --unreachable fail counts it' },
  { verb: 'observer', text: '  observer add NAME [--out FILE]           make an observer credential, printed once, or written to FILE with mode 0600' },
  { verb: 'observer', text: '  observer list | remove NAME              the observers this machine knows, and how to end one' },
  { verb: 'observe', text: '  observe --observer NAME [--machines A,B] [--token-file FILE | --token-env VAR] [--json]  watch the fleet\'s topology change, without the power to act on it' },
  { verb: 'report', text: '  report --child ID --status done|needs-input|progress --text TEXT [--parent ID] [--receipt ID]' },
  { verb: 'adopt', text: '  adopt PANE --child ID [--name NAME] [--machine M]  adopt a pane as a child of the session that runs this shell, whose child id is what proves it' },
  { verb: 'knowledge', text: '  knowledge <write|put|check|search|consult>    the paragraph an agent leaves, the entries another tool pushes in, the rule set over it, the entries a term finds, and a retired agent brought back to answer questions' },
  { verb: 'claude-hook', text: '  claude-hook --child ID                   a Claude Code child\'s Notification hook: the hook input on stdin, the dialog to the daemon, nothing on stdout' },
  { verb: 'relay-register', text: '  relay-register --child ID --name NAME --kind KIND --parent ID [--cwd DIR] [--reads JSON] [--settings JSON] [--channels JSON] [--stuck-ms MS] [--inactive-ms MS] [--brief-stdin yes]' },
  { verb: 'relay-cleanup', text: '  relay-cleanup --child ID                 remove the brief and MCP config relay-register wrote' },
  { verb: 'relay-route', text: '  relay-route --machine LABEL --child NAME --kind KIND --route NAME [--model TIER] [--key-file PATH] [--verb VERB]   resolve a route against this machine\'s routes file, as a parent\'s daemon asks over SSH' },
  { verb: 'relay-worktree', text: '  relay-worktree --cwd DIR [--shared JSON] whether DIR sits in its repository\'s main worktree, as one JSON line; a parent\'s daemon asks over SSH before it claims DIR for a child' },
  { verb: 'relay-bridge', text: '  relay-bridge [--heartbeat-ms N]          join stdin and stdout to this machine\'s daemon; a parent\'s daemon runs it over SSH' },
  { verb: 'move-probe', text: '  move-probe|move-export|move-import|move-discard|move-commit   the machine side of a move: a JSON request on stdin, one JSON line out; a parent\'s daemon runs them over SSH' },
  { verb: 'crossing-copy', text: '  crossing-copy|crossing-take|crossing-tell|crossing-reach|crossing-state|crossing-abandon|crossing-tree   the machine side of a parent session\'s crossing (issue #383) and of a child\'s own list (issue #817): a JSON request on stdin, one JSON line out; the source daemon runs them over SSH' },
];

const HELP_REGISTRY: HelpLine[] = [
  { verb: 'spawn', text: '  spawn  --kind KIND --name NAME [--cwd DIR] [--prompt TEXT] [--model M] [--provider P] [--machine M] [--stuck-minutes N] [--inactive-minutes N] [--max-depth N] [--workspace new|ID|LABEL [--workspace-label L]] [--args ARG]... [--parent ID] [--focus]' },
  { verb: 'spawn', text: '         --parent ID                        act for this registry; it must be one of this machine\'s parents, which `bellwether parents` prints. A parent on another machine starts its children there, so its id is not one to name here' },
  { verb: 'spawn', text: '         --workspace new                   start the child in a workspace of its own, on its machine, where its own children open too; Bellwether closes it once it is empty' },
  { verb: 'spawn', text: '         --args ARG                        one more argument for the child harness, appended after Bellwether\'s own in the order given; repeat the flag for an option that takes a value, as in `--args -e --args PATH`, because each --args is one argv token and a value holding a space stays one argument' },
  { verb: 'watch', text: '  watch  [--parent ID] [--tick-ms N]       one line per child event, then keeps reading' },
  { verb: 'list', text: '  list   [--parent ID]                     the children of the registry this command acts for; `bellwether parents` names the registries this machine has' },
  { verb: 'read', text: '  read   CHILD [--lines N]' },
  { verb: 'send', text: '  send   CHILD [--text TEXT | --keys KEY,...]' },
  { verb: 'stop', text: '  stop   CHILD [--force]' },
  { verb: 'move', text: '  move   CHILD [--machine M] [--cwd DIR] [--reason TEXT]  move a live claude or pi child to another machine, keeping its id and conversation' },
  { verb: 'teleport', text: '  teleport CHILD [--to MACHINE] [--cwd DIR] [--reason TEXT]  copy a child\'s session to another machine and resume it there, live or stopped, keeping its id' },
  { verb: 'free', text: '  free   CHILD [--reason TEXT]             make a child a peer: it stops reporting to you, and the two of you keep each other\'s address' },
  { verb: 'restart', text: '  restart TARGET [--add-channel E] [--remove-channel E] [--add-arg A] [--remove-arg A] [--no-nudge] [--nudge-text TEXT]  restart a child or session on the same session, which then reads "You were restarted. Please continue." unless --no-nudge turns it off or --nudge-text gives other words; --add-channel and --remove-channel change the channels its launch line names, and E reads as server:<name>, plugin:<name>@<marketplace> or extension:<source>; --add-arg adds one harness argument such as `--add-arg=--permission-mode --add-arg=bypassPermissions`, and --remove-arg takes off exactly the words it names, such as `--remove-arg="--effort high"`, or a flag alone with its values' },
  { verb: 'compact', text: '  compact [TARGET] [--instructions TEXT] [--no-nudge] [--nudge-text TEXT]  compact the context of a child, or of this session when no child is named, once the current turn ends; Claude Code takes /compact typed into its idle pane with an empty input box, pi uses its own compaction, and the reply says how it ended only once the new boundary is in the transcript' },
];

function printHelp(verb?: string): void {
  const lines = [...HELP_MACHINE, ...HELP_REGISTRY];
  if (verb) {
    const own = lines.filter((line) => line.verb === verb);
    if (!own.length) throw new Error(`no such command; \`bellwether help\` lists the ones this release has`);
    for (const line of own) console.log(line.text);
    return;
  }
  for (const line of HELP_USAGE) console.log(line);
  console.log(HELP_WITHOUT_REGISTRY);
  for (const line of HELP_MACHINE) console.log(line.text);
  console.log(HELP_FOR_REGISTRY);
  for (const line of HELP_REGISTRY) console.log(line.text);
}

/** A person's grants for attached plugins. The token is made here and printed once; the daemon keeps only its hash. */
async function pluginCommand(verb: string | undefined, name: string | undefined, flags: Flags): Promise<number> {
  if (verb === 'list') {
    const lines = pluginLines(homeStore().plugins(), Date.now());
    if (!lines.length) console.log('no attached plugin is granted on this machine');
    for (const line of lines) console.log(line);
    return 0;
  }
  if (!name) throw new Error('plugin grant, revoke and remove need the plugin name');
  if (verb === 'revoke' || verb === 'remove') {
    console.log(await daemonPluginRevoke(name));
    return 0;
  }
  if (verb !== 'grant') throw new Error('plugin takes grant, revoke, remove or list');
  const visibility = (str(flags, 'visibility') ?? 'machine') as 'machine' | 'owner' | 'sessions';
  if (!['machine', 'owner', 'sessions'].includes(visibility)) throw new Error('--visibility is machine, owner or sessions');
  const token = newPluginToken();
  const sessions = str(flags, 'sessions')?.split(',').map((entry) => entry.trim()).filter(Boolean);
  await daemonPluginGrant({ name, visibility, tokenSha256: tokenHash(token), ...(str(flags, 'alias') ? { alias: str(flags, 'alias') as string } : {}), ...(str(flags, 'owner') ? { owner: str(flags, 'owner') as string } : {}), ...(sessions?.length ? { sessions } : {}), ...(flags['feedback'] === true ? { feedback: true } : {}) });
  const out = str(flags, 'out');
  if (out) {
    fs.writeFileSync(out, `${token}\n`, { mode: 0o600 });
    console.log(`granted plugin ${name}, visibility ${visibility}; its token is in ${out}, mode 0600, and nowhere else`);
  } else console.log(`granted plugin ${name}, visibility ${visibility}. Its token, shown once, which the service keeps in its own configuration:\n${token}`);
  return 0;
}

async function main(argv: string[], options: { sessionDetail?: boolean } = {}): Promise<number> {
  const [command = 'help', ...rest] = argv;
  const { positional, flags } = parseArgs(rest);

  // From the build alone: no daemon, herdr or home is read, so a daemon of any protocol cannot make it fail.
  if (command === 'version' || command === '--version') {
    console.log(describeBuild(BELLWETHER_VERSION, BELLWETHER_BUILD));
    return 0;
  }

  if (command === 'help' || command === '--help') {
    printHelp(positional[0]);
    return 0;
  }

  // A verb's own help answers before any registry or daemon, because what the verb needs is what the person came for (issue #569).
  if (rest[0] === '--help') {
    printHelp(command);
    return 0;
  }

  if (command === 'doctor') return doctor({ ...options, unreachable: unreachableLevel(flags) });

  if (command === 'daemon') {
    const socketPath = str(flags, 'socket') ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? path.join(bellwetherHome(), 'daemon.sock');
    // The lock names this install's daemon entry point, so doctor can say which install a hand-started daemon runs.
    const home = bellwetherHome();
    let daemon: Awaited<ReturnType<typeof startDaemon>>;
    try {
      daemon = await startDaemon({ socketPath, home, entry: DAEMON_ENTRY, foreground: true, machineHerdr: true, log: (message) => console.error('[bellwether-daemon]', message) });
    } catch (error) {
      // A daemon a unit runs finds the holder that serves this machine as the normal case, and says so in one line whose reader is the journal (issue #556).
      if (!(error instanceof DaemonRunning)) throw error;
      await reportAlreadyRunning(error, { timeoutMs: 2_000 });
      return 0;
    }
    console.error(`[bellwether-daemon] listening on ${socketPath} with pid ${daemon.pid}`);
    const stop = (): void => void daemon.close().then(() => process.exit(0));
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    await daemon.whenClosed();
    return 0;
  }

  if (command === 'drain') {
    const socketPath = str(flags, 'socket') ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? path.join(bellwetherHome(), 'daemon.sock');
    // The daemon that answers on a socket keeps its lock beside it, whatever BELLWETHER_HOME says.
    const lockHome = path.dirname(path.resolve(socketPath));
    const lock = readLock(lockHome);
    const log = (message: string): void => console.error('[bellwether]', message);
    const described = lock ? `${lock.version ?? 'from a release before 0.1.5'} on protocol ${lock.protocol} (pid ${lock.pid}), as its lock ${lockPath(lockHome)} records` : `on ${socketPath}, whose version is unknown because no lock sits beside it at ${lockPath(lockHome)}`;
    if (flags['stop'] === true) {
      // The record names this install's entry for the next client, and nothing starts a daemon now.
      if (!(await stopDaemon(socketPath))) {
        console.log(`no daemon answers on ${socketPath}; the next session starts one from its own install`);
        return 0;
      }
      console.log(`drained the daemon ${described}; it stays stopped, and the next client starts ${daemonEntry()}, as ${drainPath(lockHome)} records`);
      return 0;
    }
    // The drain holds daemon.starting and starts this install's daemon, so the code that runs next is not the first session's own (issue #555).
    const { drained } = await drainAndStart(lockHome, socketPath, log);
    if (!drained) {
      console.log(`no daemon answers on ${socketPath}; the next session starts one from its own install`);
      return 0;
    }
    const started = readLock(lockHome);
    const running = started ? `Bellwether ${started.version ?? 'from a release before 0.1.5'} (pid ${started.pid}) from ${started.entry ?? 'an entry point its lock does not name'}` : `an unrecorded daemon from ${daemonEntry()}`;
    console.log(`drained the daemon ${described}; started ${running}, and a client of an older install that reconnects finds it instead of starting its own. The drain record ${drainPath(lockHome)} goes once a daemon answers`);
    return 0;
  }

  if (command === 'observer') return observerCommand(rest[0], rest.slice(1), flags);
  if (command === 'observe') return observeCommand(flags);

  if (command === 'parents') {
    for (const parent of listParents()) console.log(`${parent.id}\t${parent.children.length} children\t${parent.updatedAt}\t${parent.cwd}`);
    return 0;
  }

  // `bellwether watch-host MODULE`: the command a plugin written as a module runs under (docs/watches.md).
  if (command === 'watch-host') {
    if (!positional[0]) throw new Error('watch-host needs the module to run, relative to the plugin directory');
    await runWatchHost(positional[0]);
    return 0;
  }
  // `bellwether watch list|remove`: a person's view of this machine's watches, and the way to end one.
  if (command === 'watch' && (positional[0] === 'list' || positional[0] === 'remove')) return watchCommand(positional[0], positional[1]);
  // `bellwether cron list|remove|resume`: a person's view of this machine's scheduled jobs (issue #630).
  if (command === 'cron') return cronCommand(positional[0], positional[1], flags);
  // `bellwether plugin grant|revoke|remove|list`: a person's grants for attached plugins (docs/plugins.md).
  if (command === 'plugin') return pluginCommand(positional[0], positional[1], flags);
  if (command === 'ancestry') return ancestryCommand(positional[0], flags);
  if (command === 'resume') return resumeCommand(positional[0], flags);
  if (command === 'worktree') return worktreeCommand(positional[0], flags);
  if (command === 'machine') return machineCommand(positional[0], flags, positional[1]);
  if (command === 'channels') return await channelsCommand(positional[0], positional.slice(1), bellwetherHome());
  if (command === 'report') return report(rest);
  if (command === 'adopt') return adoptCommand(rest);
  if (command === 'knowledge') return knowledgeCommand(positional[0], rest);
  if (command === HOOK_COMMAND) return claudeHook(rest);
  if (command === 'relay-register') return farEnd(command, () => relayRegister(rest));
  if (command === 'relay-cleanup') return farEnd(command, () => relayCleanup(rest));
  if (command === 'relay-route') return relayRoute(rest);
  if (command === 'relay-worktree') return farEnd(command, () => relayWorktree(rest));
  if (command === 'relay-bridge') return relayBridge(rest);
  if ((MOVE_VERBS as readonly string[]).includes(command)) return moveVerb(command as MoveVerb);
  if ((CROSSING_VERBS as readonly string[]).includes(command)) return crossingVerb(command);

  // A word this release does not know used to reach the daemon as if it acted for a session, and start one. The help is where it belongs (issue #569).
  if (!HELP_REGISTRY.some((line) => line.verb === command)) throw new Error('no such command; `bellwether help` lists the ones this release has');
  const { id: parentId } = parentFor(flags);
  const parent = readParent(parentId);
  if (!parent) throw new Error(`no parent ${parentId} on this machine, whose registries sit in ${path.join(bellwetherHome(), 'parents')}; \`bellwether parents\` lists the ones here, and a parent on another machine starts its children there`);
  // The daemon's invalid_hello names no record, so the registry that lacks a field is named here, before the hello (issue #569).
  // A command speaks as a session; a workflow's record has none to speak as, and gets the refusal that says so.
  let holder: SessionHolder | undefined;
  try {
    holder = requireSession(parent, `bellwether ${command}`);
  } catch (error) {
    if (error instanceof NotASession) throw error;
  }
  const missing = [...(holder ? [] : ['session']), ...(parent.cwd ? [] : ['cwd'])];
  if (!holder || missing.length) throw new Error(`the parent registry ${parentId} has no ${missing.join(' and ')}, and a hello needs a session, cwd, host and herdr socket; \`bellwether parents\` lists the registries here, and a command run without --parent writes this folder's own with all four`);
  // A record an earlier release wrote holds that empty $HOSTNAME, and this command answers for it rather than refusing every command after it (issue #569).
  const host = parent.host && parent.host !== 'unknown' ? parent.host : hostName();
  const daemon = await DaemonClient.connect({
    harness: holder.harness,
    session: holder.session,
    cwd: parent.cwd,
    host,
    paneId: parent.paneId,
    workspaceId: parent.workspaceId,
    depth: parent.depth,
    ...ownPaneFields(resolveSocketPath({ socketPath: str(flags, 'socket'), session: str(flags, 'session') })),
  }, { log: (message) => console.error('[bellwether]', message) });

  if (command === 'watch') {
    const printed = new Set<string>();
    const emit = (entry: OutboxEntry): void => {
      if (printed.has(entry.receipt) || entry.read) return;
      printed.add(entry.receipt);
      console.log(`CHILD ${entry.event} ${entry.name} ${entry.paneId} unread=${entry.receipt} at=${entry.at}`);
      console.log(`  ${entry.text.split('\n').join('\n  ')}`);
    };
    daemon.onEvents((entries) => entries.forEach(emit));
    (await daemon.pending()).forEach(emit);
    console.log(`READY watch parent=${parentId} home=${bellwetherHome()}`);
    const keepAlive = setInterval(() => {}, 60_000);
    process.on('SIGINT', () => {
      clearInterval(keepAlive);
      void daemon.close().then(() => process.exit(0));
    });
    await new Promise(() => {});
    return 0;
  }

  try {
    if (command === 'spawn') {
      console.log(await daemon.tool('agent_spawn', spawnToolInput(flags)));
    } else if (command === 'list') {
      console.log(await daemon.tool('agent_list', {}));
    } else if (command === 'read') {
      const child = positional[0];
      if (!child) throw new Error('read needs a child');
      console.log(await daemon.tool('agent_read', { child, lines: num(flags, 'lines') }));
    } else if (command === 'send') {
      const child = positional[0];
      if (!child) throw new Error('send needs a child');
      const keys = str(flags, 'keys')?.split(',').map((key) => key.trim()).filter(Boolean);
      console.log(await daemon.tool('agent_send', { child, text: str(flags, 'text'), keys }));
    } else if (command === 'move') {
      const child = positional[0];
      if (!child) throw new Error('move needs a child');
      console.log(await daemon.tool('agent_move', { child, machine: str(flags, 'machine'), cwd: str(flags, 'cwd'), reason: str(flags, 'reason'), ...(flags['accept-loss'] === true ? { accept_loss: true } : {}) }));
    } else if (command === 'teleport') {
      const child = positional[0];
      if (!child) throw new Error('teleport needs a child');
      console.log(await daemon.tool('agent_teleport', { child, machine: str(flags, 'to') ?? str(flags, 'machine'), cwd: str(flags, 'cwd'), reason: str(flags, 'reason'), ...(modelMapFlag(str(flags, 'model-map')) ? { model_map: modelMapFlag(str(flags, 'model-map')) } : {}), ...(flags['accept-loss'] === true ? { accept_loss: true } : {}) }));
    } else if (command === 'free') {
      const child = positional[0];
      if (!child) throw new Error('free needs a child');
      console.log(await daemon.tool('agent_free', { child, reason: str(flags, 'reason') }));
    } else if (command === 'stop') {
      const child = positional[0];
      if (!child) throw new Error('stop needs a child');
      console.log(await daemon.tool('agent_stop', { child, force: flags['force'] === true }));
    } else if (command === 'restart') {
      console.log(await daemon.tool('agent_restart', restartToolInput(positional, flags)));
    } else if (command === 'compact') {
      console.log(await daemon.tool('agent_compact', compactToolInput(positional, flags)));
    } else {
      // Every verb the help lists has a branch above, so a word that reaches here was added to the table alone.
      throw new Error(`${command} has no handler in this release; \`bellwether help\` lists the ones it has`);
    }
  } finally {
    await daemon.close();
  }
  return 0;
}

/**
 * The agent tree above one agent, from the daemon. It never starts a daemon:
 * when none answers, or the one that answers predates the request, it reads
 * the registry files and marks the answer stale, so the caller decides.
 */
async function ancestryCommand(agent: string | undefined, flags: Flags): Promise<number> {
  if (!agent) throw new Error('ancestry needs an agent, such as claude:<session> or pi:<session>');
  const socketPath = str(flags, 'socket') ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? path.join(bellwetherHome(), 'daemon.sock');
  let answer: AncestryAnswer;
  if (!(await canConnect(socketPath))) {
    answer = ancestry(agent, listParents(), { stale: `no daemon answers on ${socketPath}` });
  } else {
    try {
      answer = await daemonAncestry(socketPath, agent, ANCESTRY_TIMEOUT_MS);
    } catch (error) {
      const message = (error as Error).message;
      const reason = message.startsWith('unknown_type') ? `the daemon on ${socketPath} predates the ancestry request, which needs Bellwether 0.1.6` : `the daemon on ${socketPath} did not answer: ${message}`;
      answer = ancestry(agent, listParents(), { stale: reason });
    }
  }
  if (flags['json'] === true) {
    console.log(JSON.stringify(answer, null, 2));
    return 0;
  }
  if (answer.stale) console.log(`stale: ${answer.staleReason ?? 'the daemon did not answer'}`);
  if (answer.status === 'unknown') {
    console.log(`unknown: no Bellwether record names ${agent}`);
    return 0;
  }
  const line = (level: AncestryLevel): string => `${level.agent ?? `child ${level.childId ?? '?'}`}${level.childName ? ` (${level.childName})` : ''} on ${level.host}: ${level.alive === null ? 'unknown' : level.alive ? 'alive' : 'not alive'}, ${level.evidence}${level.since ? ` since ${level.since}` : ''}`;
  if (answer.agent) console.log(`agent  ${line(answer.agent)}`);
  answer.chain.forEach((level, index) => console.log(`${index === answer.nearestAlive ? 'alive' : 'up   '}  ${line(level)}`));
  console.log(`top    ${answer.top}`);
  return 0;
}

/**
 * Bring back a session whose pane is gone, from its own record, through this
 * machine's daemon (issue #187). The daemon opens the tab and starts the
 * harness; this prints where the session landed, or why nothing opened.
 */
async function resumeCommand(target: string | undefined, flags: Flags): Promise<number> {
  if (!target) throw new Error('resume needs a session: its registry id, its session id or the pane it last ran in. `bellwether doctor` lists each session whose pane is gone.');
  try {
    // Without a flag, the daemon resumes in the session its machine file names (issue #504).
    const ownSocket = str(flags, 'herdr-socket') || str(flags, 'session') ? resolveSocketPath({ socketPath: str(flags, 'herdr-socket'), session: str(flags, 'session') }) : undefined;
    // The daemon runs in a folder of its own, so a relative one is resolved here.
    const folder = str(flags, 'cwd');
    console.log(await daemonResume({ target, ...ownPaneFields(ownSocket), label: str(flags, 'label'), ...(folder ? { cwd: path.resolve(folder) } : {}) }, { log: (message) => console.error('[bellwether]', message) }));
    return 0;
  } catch (error) {
    console.error(`bellwether resume: ${(error as Error).message}`);
    return REFUSED_EXIT;
  }
}

/** How long `bellwether ancestry` waits for the daemon before it reads the files. */
const ANCESTRY_TIMEOUT_MS = 3_000;

/**
 * Post one report to this machine's daemon. A child's own shell may leave out
 * --child, which then comes from the BELLWETHER_CHILD its tab carries. The
 * daemon checks the child, and the parent when given, against its own records.
 */
/**
 * The lines one search result prints: what the agent says about itself first,
 * then the facts a reader weighs beside it, then what finding it changes. An
 * entry no check has found a transcript for promises no resume: it says so,
 * and it prints no command that would try one.
 */
function knowledgeResultLines(entry: KnowledgeEntry): string[] {
  const resumable = knowledgeResumable(entry);
  const lines = [`${knowledgeName(entry)}  ${entry.key}  ${resumable ? 'resumable' : 'not resumable'}`];
  lines.push(`  ${entry.description ? entry.description.text : '(no description: a search finds it by its name, its repository, its folder, its machine and its lineage)'}`);
  const facts = [
    entry.knownAsOf ? `last working turn ${entry.knownAsOf}` : 'no working turn recorded',
    ...(entry.handle ? [`handle ${entry.handle}`] : []),
    ...(entry.description ? [`description written ${entry.description.writtenAt} by ${entry.description.writtenBy === 'parent' ? 'its parent' : entry.description.writtenBy === 'pushed' ? `a push from ${entry.description.pushedBy ?? 'outside'}` : 'the agent'}`] : []),
    ...(entry.contextTokens === undefined ? [] : [`a resume loads about ${Math.round(entry.contextTokens / 1000)}k tokens`]),
  ];
  lines.push(`  ${facts.join('; ')}`);
  const harness = `${entry.card.kind}${entry.card.route ? ` on route ${entry.card.route}${entry.card.routeTier ? ` at tier ${entry.card.routeTier}` : ''}` : ''}${entry.card.model ? `, ${entry.card.model.provider}/${entry.card.model.model}` : ''}`;
  const place = [harness, ...(entry.card.repo ? [`${entry.card.repo}${entry.card.branch ? ` on ${entry.card.branch}` : ''}`] : []), ...(entry.card.host ? [`machine ${entry.card.host}`] : []), entry.card.cwd].filter(Boolean);
  lines.push(`  ${place.join('; ')}`);
  const newest = entry.lineage[0];
  if (newest) {
    const who = newest.kind === 'freed'
      ? `answers as ${newest.address}${newest.by ? `, let go by ${newest.by}` : ''}`
      : `${newest.name ?? newest.address} (${newest.address})`;
    lines.push(`  ${newest.kind} at ${newest.at}${newest.host ? ` on ${newest.host}` : ''}: ${who}`);
  }
  lines.push(resumable ? `  consult: bellwether knowledge consult ${entry.key}` : `  not resumable: ${knowledgeUnresumable(entry)}; its paragraph still says what it knew`);
  return lines;
}

/**
 * `bellwether knowledge write` leaves the paragraph that tells a reader when to
 * resume this session (issue #501). It is the path for a session with no
 * Bellwether adapter, which cannot call the tool: the command names the child
 * id its record goes by, and the daemon finds the session there or in this
 * machine's relay records. `bellwether knowledge check` runs the rule set over
 * every stored entry, so a paragraph that passed an older rule comes back to
 * its author, and nothing rewrites it. `bellwether knowledge search` finds an
 * entry by what it says and by where the agent ran. `bellwether knowledge
 * consult` resumes a retired agent to answer questions, from the entry that
 * outlives every record about it.
 */
async function knowledgeCommand(verb: string | undefined, argv: string[]): Promise<number> {
  const rest = argv[0] === verb ? argv.slice(1) : argv;
  if (verb === 'check') {
    exactFlags(rest, []);
    const entries = store().knowledgeEntries().sort((a, b) => a.key.localeCompare(b.key));
    let findings = 0;
    for (const entry of entries) {
      if (!entry.description) continue;
      const found = knowledgeFindings(entry.key, entry.description);
      if (!found.length) continue;
      findings += found.length;
      for (const finding of found) console.log(`find  ${entry.key}  ${finding.message}`);
    }
    const described = entries.filter((entry) => entry.description).length;
    if (!findings) console.log(`ok    ${described} of ${entries.length} entries carry a description, and each passes every rule; nothing rewrites a paragraph on its own`);
    else console.log(`find  ${findings} finding${findings === 1 ? '' : 's'} in this machine's ${entries.length} entries. Write the paragraph again with agent_patch and its knowledge field, or with \`bellwether knowledge write\`, and nothing rewrites it for you.`);
    return findings ? 1 : 0;
  }
  if (verb === 'search') {
    const { positional, flags } = parseArgs(rest);
    const limitFlag = flags['limit'];
    const limit = limitFlag === undefined ? 10 : Number(limitFlag);
    if (!Number.isInteger(limit) || limit < 1) throw new Error(`knowledge search --limit needs a whole number of results, and ${String(limitFlag)} is not one`);
    backfillKnowledgeHandles();
    const found = searchKnowledge(store().knowledgeEntries(), positional);
    const shown = found.slice(0, limit);
    if (flags['json'] === true) {
      const entries = shown.map((entry) => ({
        ...entry,
        name: knowledgeName(entry),
        resumable: knowledgeResumable(entry),
        ...(knowledgeResumable(entry) ? { consult: `bellwether knowledge consult ${entry.key}` } : { unresumable: knowledgeUnresumable(entry) }),
      }));
      console.log(JSON.stringify({ query: positional, count: found.length, entries }, null, 2));
      return 0;
    }
    if (!found.length) {
      console.log(positional.length ? `no knowledge entry on this machine matches ${positional.map((term) => `"${term}"`).join(' ')}` : 'no knowledge entry on this machine');
      return 0;
    }
    for (const entry of shown) console.log(knowledgeResultLines(entry).join('\n'));
    if (found.length > shown.length) console.log(`${found.length - shown.length} more match; run it with --limit ${found.length}`);
    return 0;
  }
  if (verb === 'consult') {
    const { positional, flags } = parseArgs(rest);
    const target = positional[0];
    if (!target) throw new Error('knowledge consult needs the entry: its key, its session, a name it went by or a child id it answered to. `bellwether knowledge search` prints each key.');
    try {
      const from = str(flags, 'from');
      const paneId = process.env['HERDR_PANE_ID'];
      const childId = process.env['BELLWETHER_CHILD'];
      const label = str(flags, 'label');
      console.log(
        await daemonConsult(
          {
            target,
            ...(from ? { from } : {}),
            ...(paneId ? { paneId } : {}),
            ...(childId ? { childId } : {}),
            ...ownPaneFields(resolveSocketPath({ socketPath: str(flags, 'herdr-socket'), session: str(flags, 'session') })),
            ...(label ? { label } : {}),
          },
          { log: (message) => console.error('[bellwether]', message) },
        ),
      );
      return 0;
    } catch (error) {
      console.error(`bellwether knowledge consult: ${(error as Error).message}`);
      return REFUSED_EXIT;
    }
  }
  if (verb === 'write') {
    const values = exactFlags(rest, ['child', 'worked-on', 'can-answer', 'would-reread', 'do-not-resume']);
    const childId = values['child'] ?? process.env['BELLWETHER_CHILD'];
    if (!childId) throw new Error('knowledge write needs --child, or a BELLWETHER_CHILD in the environment');
    const parts = knowledgePartsOfFlags({ worked_on: values['worked-on'], can_answer: values['can-answer'], would_reread: values['would-reread'], do_not_resume: values['do-not-resume'] });
    const findings = checkKnowledgeShape(parts);
    if (findings.length) {
      for (const finding of findings) console.error(`bellwether knowledge write: ${finding.message}`);
      return REFUSED_EXIT;
    }
    console.log(await postKnowledge({ childId, workedOn: parts.workedOn, canAnswer: parts.canAnswer, wouldReread: parts.wouldReread, doNotResume: parts.doNotResume }));
    return 0;
  }
  if (verb === 'put') {
    // A pusher writes entries from outside: one JSON line per session on standard input, one outcome per line on standard output.
    const values = exactFlags(rest, ['if-absent']);
    const ifAbsentFlag = values['if-absent'] ?? 'no';
    if (ifAbsentFlag !== 'yes' && ifAbsentFlag !== 'no') throw new Error('--if-absent takes yes or no. With yes, every paragraph an entry already holds stands; with no, a push may replace a paragraph an earlier push wrote, and never one the agent or its parent wrote.');
    const ifAbsent = ifAbsentFlag === 'yes';
    const lines = fs.readFileSync(0, 'utf8').split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
    let refused = 0;
    for (let first = 0; first < lines.length; first += KNOWLEDGE_PUT_BATCH_MAX) {
      const chunk = lines.slice(first, first + KNOWLEDGE_PUT_BATCH_MAX);
      const unreadable = new Set<number>();
      const entries = chunk.map((line, index) => {
        try {
          const value: unknown = JSON.parse(line);
          if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
        } catch {
          // Reported below as a refused line, so one bad line does not stop the rest.
        }
        unreadable.add(index);
        return {};
      });
      const outcomes = JSON.parse(await postKnowledgePuts(entries, ifAbsent)) as KnowledgePutOutcome[];
      let next = 0;
      chunk.forEach((_line, index) => {
        const outcome: KnowledgePutOutcome = unreadable.has(index) ? { result: 'refused', findings: ['A line must be a JSON object.'] } : (outcomes[next++] as KnowledgePutOutcome);
        if (outcome.result === 'refused') refused += 1;
        console.log(JSON.stringify(outcome));
      });
    }
    return refused > 0 ? 1 : 0;
  }
  console.log('Usage: bellwether knowledge <write|put|check|search|consult>');
  console.log('  write --child ID --worked-on TEXT --can-answer TEXT --would-reread TEXT --do-not-resume TEXT');
  console.log('  put [--if-absent yes|no]                  store the entries one JSON line per session on stdin, and print one JSON outcome per line: written, kept, noted or refused');
  console.log('  check                                    run the rule set over every stored description');
  console.log('  search [TERM...] [--json] [--limit N]    the entries that match every term, a described one above one that says nothing');
  console.log('  consult ENTRY [--from ADDRESS] [--label L]  bring a retired agent back to answer questions, from the entry that outlives every record about it');
  return 1;
}

/**
 * `bellwether adopt PANE --child ID`: a session whose Bellwether adapter never
 * loaded adopts a pane from its own shell (issue #575). The child id it
 * reports under proves which session asks, as it does for `bellwether report`,
 * and the new child lands in that session's own registry, so the tree keeps
 * its shape and the session's parent reads the child beneath it.
 */
async function adoptCommand(argv: string[]): Promise<number> {
  const { positional, flags } = parseArgs(argv);
  const named = new Set(['child', 'name', 'machine', 'herdr-socket', 'session']);
  for (const key of Object.keys(flags)) if (!named.has(key)) throw new Error(`unknown argument --${key}; adopt takes ${[...named].map((entry) => `--${entry}`).join(', ')}`);
  const target = positional[0];
  if (!target) throw new Error('adopt needs a pane or a live agent, as `bellwether adopt w1:p5 --child <child id>`; --child defaults to BELLWETHER_CHILD');
  if (positional.length > 1) throw new Error(`adopt takes one pane, and ${positional.length} were named; --name gives the handle the child goes by`);
  const childId = str(flags, 'child') ?? process.env['BELLWETHER_CHILD'];
  if (!childId) throw new Error('adopt needs --child, or a BELLWETHER_CHILD in the environment');
  try {
    const text = await postAdopt({
      childId,
      target,
      ...(process.env['HERDR_PANE_ID'] ? { paneId: process.env['HERDR_PANE_ID'] } : {}),
      ...(process.env['HERDR_WORKSPACE_ID'] ? { workspaceId: process.env['HERDR_WORKSPACE_ID'] } : {}),
      ...(str(flags, 'name') ? { name: str(flags, 'name') as string } : {}),
      ...(str(flags, 'machine') ? { machine: str(flags, 'machine') as string } : {}),
      ...ownPaneFields(resolveSocketPath({ socketPath: str(flags, 'herdr-socket'), session: str(flags, 'session') })),
    });
    console.log(text);
    return 0;
  } catch (error) {
    // A refusal is final, and a caller that reads the reason changes what it does next.
    console.error(`bellwether adopt: ${(error as Error).message}`);
    return REFUSED_EXIT;
  }
}

async function report(argv: string[]): Promise<number> {
  const values = exactFlags(argv, ['parent', 'child', 'receipt', 'status', 'text']);
  const childId = values['child'] ?? process.env['BELLWETHER_CHILD'];
  const status = values['status'] ?? 'progress';
  const text = values['text'] ?? '';
  if (!childId) throw new Error('report needs --child, or a BELLWETHER_CHILD in the environment');
  if (!isReportStatus(status)) throw new Error('report --status must be done, needs-input or progress');
  if (!text.trim()) throw new Error('report needs --text');
  try {
    const posted = await postReport({ childId, status, text, via: 'shell', ...(values['parent'] ? { parentId: values['parent'] } : {}), ...(values['receipt'] ? { receipt: values['receipt'] } : {}) });
    console.log(posted.text);
    return 0;
  } catch (error) {
    console.error(`bellwether report: ${(error as Error).message}`);
    // A refusal is final; anything else is worth another try by the sender.
    return error instanceof ReportRefused ? REFUSED_EXIT : 1;
  }
}

/**
 * A Claude Code child's Notification hook, which its spawn wrote into the
 * child's own settings. It reads the hook input on standard input and, for a
 * notification that means a dialog waits on the person, tells this machine's
 * daemon, which records the dialog on the child's record as it does for a pi
 * child's ui_prompt_start. Claude Code ignores a Notification hook's exit
 * code, and a failure must never get in the child's way, so this always exits
 * 0 and says why on standard error.
 *
 * It writes nothing to standard output, ever. A decision hook reads its
 * decision from standard output, and approving a permission question is the
 * operator's decision, not Bellwether's: do not print one here.
 */
async function claudeHook(argv: string[]): Promise<number> {
  const quiet = (message: string): number => {
    console.error(`bellwether ${HOOK_COMMAND}: ${message}`);
    return 0;
  };
  let childId: string | undefined;
  try {
    childId = exactFlags(argv, ['child'])['child'] ?? process.env['BELLWETHER_CHILD'];
  } catch (error) {
    return quiet((error as Error).message);
  }
  if (!childId) return quiet('needs --child, or a BELLWETHER_CHILD in the environment');
  let input = '';
  try {
    input = fs.readFileSync(0, 'utf8');
  } catch (error) {
    return quiet(`could not read the hook input: ${(error as Error).message}`);
  }
  const dialog = dialogFromHook(input);
  if (!dialog) return 0;
  const payload = JSON.parse(input) as { session_id?: unknown; cwd?: unknown };
  let daemon: DaemonClient | undefined;
  try {
    // spawn: false, because a dialog is no reason to start a daemon: the
    // child's own MCP server already connected to the one it reports to.
    daemon = await DaemonClient.connect({
      harness: 'claude-code',
      session: typeof payload.session_id === 'string' ? payload.session_id : (process.env['CLAUDE_CODE_SESSION_ID'] ?? `pid-${process.ppid}`),
      cwd: typeof payload.cwd === 'string' ? payload.cwd : process.cwd(),
      host: hostName(),
      paneId: process.env['HERDR_PANE_ID'],
      workspaceId: process.env['HERDR_WORKSPACE_ID'],
      depth: Number.parseInt(process.env['BELLWETHER_DEPTH'] ?? '0', 10) || 0,
      ...ownPaneFields(resolveSocketPath()),
      childId,
    }, { spawn: false, timeoutMs: 5_000, ...(process.env['BELLWETHER_DAEMON_SOCKET'] ? { socketPath: process.env['BELLWETHER_DAEMON_SOCKET'] } : {}), log: (message) => console.error('[bellwether]', message) });
    await daemon.tool(PROMPT_NOTICE, { ...dialog, source: 'claude-code' });
    return 0;
  } catch (error) {
    // An older daemon refuses the source argument; the screen check stands in.
    return quiet((error as Error).message);
  } finally {
    await daemon?.close().catch(() => {});
  }
}

/**
 * Run a command a parent's daemon runs here over SSH. Its error goes to
 * standard error as one line, which the parent quotes, rather than as a stack
 * whose last lines say nothing about what went wrong.
 */
async function farEnd(command: string, run: () => number | Promise<number>): Promise<number> {
  try {
    return await run();
  } catch (error) {
    console.error(`bellwether ${command}: ${(error as Error).message}`);
    return 1;
  }
}

/**
 * Record, on this machine, a child whose parent runs on another machine. A
 * parent's daemon runs it here over SSH before it creates the child's tab.
 * With --brief-stdin it reads the child's brief from standard input and
 * writes it inside the child's working directory here, in a `.bellwether`
 * directory that git ignores, so the harness reads a file that exists where it
 * runs without asking to leave its working directory. A child with no working
 * directory gets the brief in this machine's prompts directory. The record
 * names the parent, and no address for it: this machine never connects to the
 * parent's, whose daemon connects here to collect reports. It prints the
 * record path, the brief, this install's version and build and, for a Claude
 * Code child, the MCP config the child starts with, or for a pi child, the
 * extension it loads, as one JSON line. The same line carries the variables
 * the harness entry gives the child's tab here, less any that belong to one
 * machine, which it names in `envDropped`. The record holds none of them.
 */
/** A threshold in milliseconds from a relay-register flag: a whole number above zero, or absent. */
function thresholdFlag(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const ms = Number(value);
  if (!Number.isInteger(ms) || ms <= 0) throw new Error(`relay-register --${flag} takes a whole number of milliseconds above zero, not ${value}`);
  return ms;
}

async function relayRegister(argv: string[]): Promise<number> {
  const values = exactFlags(argv, ['child', 'name', 'kind', 'parent', 'cwd', 'reads', 'settings', 'channels', 'stuck-ms', 'inactive-ms', 'brief-stdin']);
  const childId = values['child'];
  const parentId = values['parent'];
  if (!childId || !parentId) throw new Error('relay-register needs --child and --parent');
  const cwd = values['cwd'];
  // The channels this machine's launch line loads, decided here because this
  // is the machine that would load them (issue #574). A name that cannot load
  // here is refused before a record, a file or a tab is written, so the
  // parent's spawn fails with this sentence rather than the pane's later one.
  const asked = parseChannelAsk(values['channels'], values['kind'] ?? 'other');
  const channels = asked ? decideFarChannels(asked) : undefined;
  if (channels && channels.ok === false) {
    // The answer goes on standard output as its own JSON line, so the parent's
    // daemon reads the refusal as a decision rather than as a failed command,
    // and says that machine's sentence about the name it cannot load.
    console.log(JSON.stringify({ channels }));
    throw new ChannelRefused(channels.why);
  }
  // The child's tools, as its harness's entry says: a Claude Code child's own
  // server, with whatever keeps this machine's other Bellwether servers from
  // adding a second set, or the extension a pi child loads, which fails here,
  // before anything else is written, when it is missing.
  // The paths the parent named for the child, checked again here against this machine's home.
  const reads = values['reads'] === undefined ? undefined : checkReads(JSON.parse(values['reads']));
  // The settings documents the child's route hands its harness, read here, on the machine whose files they name.
  const settings = values['settings'] === undefined ? undefined : routeSettingsFrom(JSON.parse(values['settings']));
  // The daemon writes the record, so a daemon that cannot is refused before any file is written here (issue #486).
  const log = (message: string): void => console.error('[bellwether]', message);
  await requireDaemonFeature('relay-register', { log });
  const { env, dropped, ...tools } = farChildFiles({ id: childId, kind: values['kind'] ?? 'other', ...(cwd ? { cwd } : {}), ...(reads ? { reads } : {}) }, settings);
  let brief: string | undefined;
  if (values['brief-stdin'] === 'yes') {
    const text = fs.readFileSync(0, 'utf8');
    brief = cwd ? writeBriefIn(cwd, childId, text) : writeBrief(childId, text);
  }
  // The record goes through this machine's daemon, its only writer, which keeps what it holds for an earlier run of the same child (issue #486).
  // The thresholds the parent set, which this machine's daemon judges the child by (issue #693).
  const stuckMs = thresholdFlag(values['stuck-ms'], 'stuck-ms');
  const inactiveMs = thresholdFlag(values['inactive-ms'], 'inactive-ms');
  await daemonRelayRegister({ childId, name: values['name'] ?? childId, kind: values['kind'] ?? 'other', parentId, ...(cwd ? { cwd } : {}), ...(brief ? { brief } : {}), registeredAt: new Date().toISOString(), ...(stuckMs === undefined ? {} : { stuckMs }), ...(inactiveMs === undefined ? {} : { inactiveMs }) }, { log });
  console.log(JSON.stringify({ record: relayChildPath(childId), version: BELLWETHER_VERSION, build: BELLWETHER_BUILD_ID, ...(brief ? { brief } : {}), ...(tools?.mcpConfigFile ? { mcpConfig: tools.mcpConfigFile, ...(tools.claudeSettingsFile ? { claudeSettings: tools.claudeSettingsFile } : {}), toolSource: tools.toolSource } : {}), ...(tools.piExtension ? { piExtension: tools.piExtension } : {}), ...(channels ? { channels } : {}), env, ...(dropped.length ? { envDropped: dropped } : {}) }));
  return 0;
}

/**
 * Resolve a route against this machine's routes file, for a parent's daemon
 * that will start the child here. A parent sends the route's name and the
 * child's kind, tier and key file, never a launcher's definition, so what runs
 * here is what this machine's operator installed. One JSON line goes back on
 * standard output: the route, its launcher and this file, or the refusal with
 * the routes this machine does have. A refusal also prints the sentence on
 * standard error, for a person running the command by hand.
 */
function relayRoute(argv: string[]): number {
  const values = exactFlags(argv, ['machine', 'child', 'kind', 'route', 'model', 'key-file', 'verb']);
  const machine = values['machine'];
  const name = values['child'] ?? 'The child';
  const route = values['route'];
  if (!route) throw new Error('relay-route needs --route');
  try {
    const placed = resolveRouteHere({
      name,
      kind: values['kind'] ?? 'other',
      via: route,
      ...(values['model'] ? { model: values['model'] } : {}),
      ...(values['key-file'] ? { keyFile: values['key-file'] } : {}),
      ...(values['verb'] ? { verb: values['verb'] } : {}),
      ...(machine ? { machine } : {}),
    });
    console.log(JSON.stringify({ ok: true, file: placed.file, names: placed.names, ...(placed.route ? { route: placed.route } : {}), ...(placed.config ? { config: placed.config } : {}) }));
    return 0;
  } catch (error) {
    const why = (error as Error).message;
    console.log(JSON.stringify({ ok: false, why }));
    console.error(`bellwether relay-route: ${why}`);
    return 1;
  }
}

/**
 * Whether a directory here sits in its repository's main worktree, for a
 * parent's daemon that claims the directory for a child (issue #902). The
 * judgment is the one retirement makes on this machine.
 */
async function relayWorktree(argv: string[]): Promise<number> {
  const { cwd, shared } = exactFlags(argv, ['cwd', 'shared']);
  if (!cwd) throw new Error('relay-worktree needs --cwd');
  const known: unknown = shared === undefined ? [] : JSON.parse(shared);
  if (!Array.isArray(known) || !known.every((entry): entry is string => typeof entry === 'string')) throw new Error('relay-worktree takes --shared as a JSON list of directories');
  // The daemon here runs the git it found at its start, which ssh's short PATH may lack (issue #551).
  const git = await locateTool('git');
  useMachineTools((name) => (name === 'git' && 'path' in git ? git.path : name));
  const main = await mainWorktreeAt(cwd, known);
  console.log(JSON.stringify({ ok: true, ...(main ? { main } : {}) }));
  return 0;
}

/**
 * Remove everything relay-register wrote for a child that is gone: its brief,
 * wherever it went, its MCP config and its relay record. A record whose
 * reports still wait for the parent's daemon stays, marked retired, and goes
 * with the last of them.
 */
async function relayCleanup(argv: string[]): Promise<number> {
  const values = exactFlags(argv, ['child']);
  const childId = values['child'];
  if (!childId) throw new Error('relay-cleanup needs --child');
  // This machine's daemon removes the files and settles the record in one step, so no acknowledgement it takes lands between the count and the write (issue #486).
  const answer = await daemonRelayCleanup(childId, { log: (message) => console.error('[bellwether]', message) });
  console.log(JSON.stringify({ removed: answer.removed, ...(answer.waiting ? { recordKept: `${answer.waiting} report(s) still wait for the parent's daemon` } : {}) }));
  return 0;
}

/**
 * The far end of a parent's relay connection: join stdin and stdout to this
 * machine's daemon socket, starting the daemon when none runs, and exit when
 * either side closes. It writes nothing of its own to stdout, which belongs
 * to the protocol.
 *
 * With --heartbeat-ms, the parent promises a line at least that often. A
 * connection that dies without closing, as a network does, never ends this
 * process's standard input, so after three intervals with nothing from the
 * parent the bridge exits on its own. Its socket closes, and the daemon drops
 * the subscription, so it sends no more reports into a dead connection.
 */
async function relayBridge(argv: string[]): Promise<number> {
  const heartbeatMs = Number(exactFlags(argv, ['heartbeat-ms'])['heartbeat-ms'] ?? 0);
  const home = bellwetherHome();
  const socketPath = process.env['BELLWETHER_DAEMON_SOCKET'] ?? path.join(home, 'daemon.sock');
  const handedOver = await ensureDaemon(home, socketPath);
  // Run by hand, with no heartbeat, the bridge is the hand-over a person reads. Run by a parent's
  // daemon, its standard error explains a failed connection, so it stays clear of this sentence.
  if (handedOver.notice && !(heartbeatMs > 0)) console.error(`bellwether relay-bridge: ${handedOver.notice}`);
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const connection = net.createConnection(socketPath);
    connection.once('error', reject);
    connection.once('connect', () => {
      connection.off('error', reject);
      resolve(connection);
    });
  });
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  process.stdout.on('error', () => socket.destroy());
  process.stdin.on('end', () => socket.end());
  if (Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
    let heard = Date.now();
    process.stdin.on('data', () => {
      heard = Date.now();
    });
    const watchdog = setInterval(() => {
      if (Date.now() - heard <= heartbeatMs * HEARTBEAT_MISSES) return;
      console.error(`bellwether relay-bridge: nothing from the parent for ${Date.now() - heard} ms, over ${HEARTBEAT_MISSES} heartbeats of ${heartbeatMs} ms; the connection is dead, so the bridge exits`);
      clearInterval(watchdog);
      socket.destroy();
    }, heartbeatMs);
    watchdog.unref();
  }
  await new Promise<void>((resolve) => {
    socket.on('close', () => resolve());
    socket.on('error', (error) => {
      console.error(`bellwether relay-bridge: ${error.message}`);
      resolve();
    });
  });
  // stdin stays open until the far side hangs up, so leave without waiting for it.
  process.exit(0);
}

/**
 * The machine side of a move, which a parent's daemon on another machine runs
 * here over SSH. The request arrives as JSON on standard input, so a session
 * never sits on a command line, and one JSON line goes back on standard
 * output: the result, or the error.
 */
async function moveVerb(verb: MoveVerb): Promise<number> {
  try {
    const input = fs.readFileSync(0, 'utf8');
    const result = await serveMoveVerb(verb, input.trim() ? JSON.parse(input) : {});
    process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
    return 0;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: (error as Error).message })}\n`);
    return 1;
  }
}

/** The machine side of a parent session's crossing, which the source's daemon runs here over SSH (issue #383). */
const CROSSING_VERBS = ['crossing-copy', 'crossing-take', 'crossing-tell', 'crossing-reach', 'crossing-state', 'crossing-abandon', 'crossing-tree'] as const;
type CrossingVerb = (typeof CROSSING_VERBS)[number];

export async function serveCrossingVerb(verb: CrossingVerb, request: unknown): Promise<unknown> {
  const body = (request ?? {}) as Record<string, unknown>;
  switch (verb) {
    case 'crossing-copy':
      // The daemon writes and verifies the list, because the registry it will serve is the daemon's.
      return JSON.parse(await daemonCrossing({ type: 'crossing-copy', list: body['list'] }) || '{}');
    case 'crossing-take':
      return JSON.parse(await daemonCrossing({ type: 'crossing-take', parentId: body['parentId'] }) || '{}');
    case 'crossing-tell':
      return JSON.parse(await daemonCrossing({ type: 'crossing-tell', parentId: body['parentId'], servedFrom: body['servedFrom'], ids: body['ids'] }) || '{}');
    case 'crossing-reach': {
      // The machines this machine can contact over SSH with a bellwether on them, and whether the session already runs here (issue #383).
      const hosts = Array.isArray(body['hosts']) ? body['hosts'].filter((host): host is string => typeof host === 'string') : [];
      const unreachable: string[] = [];
      for (const host of hosts) {
        try {
          const profile = await resolveMachine(host);
          const result = await runRemoteBellwether(profile.target, ['help'], { timeoutMs: 15_000 });
          if (result.code !== 0 || !result.stdout.includes('Usage: bellwether')) unreachable.push(host);
        } catch {
          unreachable.push(host);
        }
      }
      const session = typeof body['session'] === 'string' ? body['session'] : undefined;
      let running: string | undefined;
      if (session) {
        try {
          const agents = await new HerdrClient().agentList();
          running = agents.find((pane) => pane.agentSessionId === session || (session.includes('/') && pane.agentSessionId?.endsWith(path.basename(session))))?.paneId;
        } catch {
          running = undefined;
        }
      }
      return { unreachable, ...(running ? { running } : {}) };
    }
    case 'crossing-state': {
      // Whether this machine still serves the tree, which decides whether the destination finishes the crossing or undoes it.
      const record = readParent(String(body['parentId'] ?? ''));
      return { state: record ? (record.releasedAt ? 'released' : 'live') : 'none' };
    }
    case 'crossing-tree':
      // The daemon runs the step, because the registry it changes is the daemon's.
      return JSON.parse(await daemonCrossing({ type: 'crossing-tree', request: body['request'] }) || '{}');
    case 'crossing-abandon':
      dropStagedCross(String(body['parentId'] ?? ''));
      return { dropped: true };
  }
}

/** Run one crossing verb: the request on standard input, one JSON line back. */
async function crossingVerb(verb: string): Promise<number> {
  try {
    const input = fs.readFileSync(0, 'utf8');
    const result = await serveCrossingVerb(verb as CrossingVerb, input.trim() ? JSON.parse(input) : {});
    process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
    return 0;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: (error as Error).message })}\n`);
    return 1;
  }
}

/** The doctor line for one remote host's connection. */
export function describeRelayHost(state: RelayHostState): { ok: boolean; label: string; detail: string; stopped: boolean } {
  const label = `relay ${state.host}`;
  const as = state.target && state.target !== state.host ? ` as ${state.target}` : '';
  const drain = state.lastDrainAt ? `, last drain ${state.lastDrainAt}` : ', not drained yet';
  const children = `${state.children.length} child(ren) there`;
  if (state.status === 'connected') return { ok: true, stopped: false, label, detail: `connected since ${state.since}${as}, running ${runsOn({ version: state.farVersion, build: state.farBuild }).replace(/^bellwether /, '')}${drain}, ${children}${farPairing(state)}` };
  const next = state.nextAttemptAt ? `, next attempt ${state.nextAttemptAt}` : '';
  // When the relay last tried comes from this daemon's link, and never from a record an earlier daemon wrote (issue #514).
  const heard = `${state.lastConnectedAt ? `last connected ${state.lastConnectedAt}` : 'never connected'}, ${attemptClause(state.lastAttemptAt)}`;
  // A close that was meant reads as a stop with its time, and `last error` stays for the field that means error (issue #432).
  const ending = endingOf(state);
  const why = ending ? (ending.stopped ? ending.text : `not hearing from them: ${ending.text}`) : 'not hearing from them: no attempt has finished yet';
  return { ok: false, stopped: ending?.stopped === true, label, detail: `${state.status} since ${state.since}${as}, ${state.attempts} attempt(s)${next}, ${heard}${drain}, ${children}, ${why}` };
}

/** Where the link to one machine stands, after the last-seen time and error that lead its warning. */
function relayProgress(state: RelayHostState): string {
  const next = state.nextAttemptAt ? `, next attempt ${state.nextAttemptAt}` : '';
  return `; ${state.status === 'reconnecting' ? 'reconnecting' : 'still connecting'} since ${state.since}${next}, ${state.attempts} attempt(s), ${state.children.length} child(ren) there`;
}

/**
 * The relay, from both ends: each remote host this machine's daemon connects
 * to, and the reports that wait on this machine for a parent elsewhere.
 *
 * A machine ssh never reached warns instead of failing, with when the relay
 * last saw it and the error this run judged, because the fleet cannot read such
 * a machine to find a fault (issue #511). The error is the ending the line
 * decided on, never the record read again, because the relay's own retry writes
 * that record while doctor runs (issues #550, #568). Every other failure keeps
 * the level it had.
 */
async function checkRelay(daemonLive: boolean, daemonSocket: string, unreachable: UnreachableLevel, warned: Set<string>): Promise<number> {
  let failures = 0;
  const known = readMemory();
  if (daemonLive) {
    try {
      for (const state of await relayStatus(daemonSocket, undefined, { closed: true })) {
        // A link the daemon closed for no live work is no fault: it says when and why, and a spawn there opens it again (issue #699).
        if (state.status === 'closed') {
          console.log(`  info  relay ${state.host}: ${describeClosedLink(state)}`);
          continue;
        }
        const line = describeRelayHost(state);
        if (line.ok) ok(line.label, line.detail);
        // A machine whose connection stopped is one that works: it answers again on its own, so this is no failure to fix (issue #432).
        else if (line.stopped) console.log(`  info  ${line.label}: ${line.detail}`);
        else if (unsavedMachine(endingOf(state)?.text ?? '')) {
          // A retry cannot reach a machine herdr never saved, so the line names the records that keep the link open (issue #850).
          // The move check reads only saved machines, so it never reaches this one, and the unreachable note stays out.
          console.log(`  warn  ${describeUnsavedMachine(state, listParents(), bellwetherHome())}`);
        } else if (sshNeverConnected(endingOf(state)?.text ?? '')) {
          // Both spellings a machine answers to, so the move check below knows it has said its piece about it (issue #396).
          for (const spelling of new Set([state.host, state.target ?? state.host])) warned.add(spelling);
          // The ending this line judged, not the record read again: a retry can write the record while doctor runs, and the
          // line must quote the error it decided on (issues #550, #568). The last-seen time has no live source, so it stays there.
          const why = endingOf(state)?.text;
          const record = known[state.host] ?? known[state.target ?? ''];
          const seen = state.lastConnectedAt ?? record?.lastConnectedAt;
          const detail = `unreachable, ${machineReachDetail(seen, why, 'last error', { at: state.lastAttemptAt })}${relayProgress(state)}`;
          if (unreachable === 'fail') {
            bad(line.label, detail);
            failures += 1;
          } else console.log(`  warn  ${line.label}: ${detail}`);
        } else {
          bad(line.label, line.detail);
          failures += 1;
          // A public-key refusal never says the daemon's ssh had no agent; this line does (issue #245).
          const agentLine = relayAgentLine(state);
          if (agentLine) console.log(`  info  ${agentLine}`);
        }
      }
    } catch (error) {
      console.log(`  info  relay: the running daemon did not report its connections (${(error as Error).message}); bellwether drain replaces it with this install's`);
    }
  } else {
    for (const [host, record] of Object.entries(known)) {
      const ending = endingOf(record);
      const last = ending ? (ending.stopped ? `, last ${ending.text}` : `, last error ${ending.text}`) : '';
      console.log(`  info  relay ${host}: no daemon runs, so no connection; last drain ${record.lastDrainAt ?? 'never'}${last}`);
    }
  }
  const waiting = listForwards();
  const refused = waiting.filter((entry) => entry.refused).length;
  if (refused) console.log(`  info  relay outbox: ${refused} report(s) refused, and not sent again (${relayOutboxDir()})`);
  // A parent whose record marks the child exited never dials this machine, so
  // nobody collects what waits for it here (issue #310). Name the parent, and
  // what an operator can do about it.
  const parents = new Map<string, number>();
  for (const entry of waiting) if (!entry.refused) parents.set(entry.parentId, (parents.get(entry.parentId) ?? 0) + 1);
  for (const [parentId, count] of parents) {
    console.log(`  info  relay outbox: ${count} report(s) for parent ${parentId} wait, because that parent's daemon holds no live child here and so never dials this machine. A link this machine holds to that machine carries them; otherwise adopt the pane again there with agent_adopt. (${relayOutboxDir()})`);
  }
  // Each retirement a child here asked for, which the parent's daemon that holds its record has not taken (issue #227).
  const retirements = retireWaitLines();
  for (const line of retirements) console.log(`  ${line}`);
  // Each teleport a child here asked for, which the parent's daemon that holds its record has not taken (issue #226).
  const teleports = teleportWaitLines();
  for (const line of teleports) console.log(`  ${line}`);
  // Each freeing a child here asked for, at its own request, which that daemon has not taken or has refused (issue #262).
  const freeings = freeWaitLines();
  for (const line of freeings) console.log(`  ${line}`);
  // Each restart a child here asked for, which that daemon has not taken or has refused (issue #880).
  const restarts = restartSelfWaitLines();
  for (const line of restarts) console.log(`  ${line}`);
  // Each compaction a child here asked for, which that daemon has not taken or has refused.
  const compactions = compactSelfWaitLines();
  for (const line of compactions) console.log(`  ${line}`);
  // Each relay record that holds a report this machine never handed over, with its age (issue #428).
  const withheld = relayForwardLines();
  for (const line of withheld) console.log(`  ${line}`);
  return failures + [...retirements, ...teleports, ...freeings, ...restarts, ...compactions, ...withheld].filter((line) => line.startsWith('fail')).length;
}

/**
 * Why a stack trace is shown, or undefined when it is not: `--debug` anywhere
 * on the command line, or BELLWETHER_DEBUG=1 in the environment. The flag is
 * taken out before parsing, so it never takes the next word as its value.
 */
export function debugReason(argv: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (argv.includes('--debug')) return 'because of --debug';
  if (env['BELLWETHER_DEBUG'] === '1') return 'because BELLWETHER_DEBUG=1 is set';
  return undefined;
}

/**
 * Run a command, and print a failure as `bellwether <command>: <message>` on
 * standard error with a non-zero exit. The stack trace is for whoever asked
 * for it, and says how it was asked for.
 */
async function run(argv: string[]): Promise<number> {
  const debug = debugReason(argv);
  const args = argv.filter((word) => word !== '--debug');
  try {
    return await main(args, { sessionDetail: debug !== undefined });
  } catch (error) {
    const fault = error instanceof Error ? error : new Error(String(error));
    console.error(`bellwether ${args[0] ?? 'help'}: ${fault.message}`);
    if (debug) console.error(`${fault.stack ?? fault.message}\n(stack trace shown ${debug})`);
    else console.error('Run it again with --debug, or with BELLWETHER_DEBUG=1, for the stack trace.');
    return 1;
  }
}

process.exitCode = await run(process.argv.slice(2));
