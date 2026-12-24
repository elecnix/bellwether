// Carrying a child's session to another machine under the same child id. Both
// agent_move and agent_teleport (issue #226) run these steps, in an order
// where each one is safe to fail, and each supplies its own policy: what it
// refuses, whether it tells the child, and which log takes the outcome.
//
//   1. Resolve both ends: the child's machine and harness, the destination,
//      and the session on the source. Refuse on anything the policy names,
//      and on work the child would leave behind (issue #224), before touching
//      anything. The destination's machine also says here whether the child's
//      worktree claim may cross with it (issue #939).
//   2. Copy the session to the destination, where its harness looks for it
//      from the directory the child resumes in there, and verify every byte.
//   3. For a live child, stop its tab on the source, so the session is never
//      live twice, and copy again if its last moments added to it. A stopped
//      child has no tab to stop.
//   4. Start the child at the destination, resuming the copy, under the same
//      id and name, with the policy's notice as its first input.
//   5. When the start fails, put a live child back on its source from the
//      session still there, and leave a stopped one stopped as it was.
//   6. Commit the copy, point the record, and so the relay, at the new host,
//      and append the outcome to the policy's log.
import type { SessionConnections } from './running-session.ts';
import { handTree, treeRefusals, type TreeDeps } from './child-tree.ts';
import { noticeTaken, withMessagesOf } from './delivery.ts';
import { authorityFor, heldByAdoption } from './authority.ts';
import { paneDraftRefusal, paneForegroundRefusal, paneSessionRefusal, type ClosedPane, type PaneAgents, type PaneBox } from './adopted-pane.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withChildLock } from './child-lock.ts';
import { recordDeparture } from './departures.ts';
import { harnessFor, panelessRefusal } from './harnesses/index.ts';
import { missingIntegration } from './herdr-integration.ts';
import { LOCAL_HOST, hostOf, type ClientFor } from './machine.ts';
import { removeChildFiles } from './mcp-config.ts';
import type { EndpointFor, MoveEndpoint } from './move-endpoint.ts';
import { leftBehindLines } from './move-leftovers.ts';
import { isMoving, kindOfHarness, modelFacts, pickTarget, refusalText, rewriteForTarget, rollbackPlan, sha256, watchesLeftBehind, workflowsLeftBehind, type MovableHarness, type MoveStage, type PreflightRefusal } from './move-plan.ts';
import { labelOf, modelPreflight, type ModelChange } from './model-map.ts';
import { childById, listParents, readParent, updateChild, upsertChild } from './registry.ts';
import { holdsSession, resumeChild, sessionOf, type HarnessSession, type NoticeOutcome } from './resume.ts';
import type { HerdrClient } from './herdr-client.ts';
import type { Inbox } from './send.ts';
import type { ImportResult, ProbeResult, SessionBundle, WrittenFile } from './session-state.ts';
import { harnessOf, herdrLink, type RegisterRemote } from './spawn.ts';
import { resolveRouteOn, routeOfAnyArgv, routesFor, type FarRoute } from './routes.ts';
import { foregroundArgvOf } from './start-check.ts';
import { processInfoOf } from './start-check.ts';
import { teleportState, type TeleportRefusalInput, type TeleportState } from './teleport-plan.ts';
import type { ChildRecord, ChildRoute, Crossing } from './types.ts';
import { crossingFailed, relocated, runEnds, viewOf } from './incarnation.ts';
import { placementLost } from './placement.ts';
import { transcriptLeft } from './turn.ts';
import { crossingBegun, crossingEnded, crossingStep } from './requests.ts';
import { claimDroppedLine, claimPlace, crossingClaim, keepRetirement, type FarMainWorktree } from './retire.ts';

/** How long the watcher ignores the old pane's close. Longer than any carry: two copies, a stop and a start. */
export const MOVE_WINDOW_MS = 15 * 60_000;

/**
 * This daemon process, as a crossing's mark names it. A daemon that finds a
 * mark naming another process knows that process stopped mid-crossing, since
 * one daemon runs per machine and a new one starts only once the old one is
 * gone.
 */
export const DAEMON_INSTANCE = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

export interface CarryRequest {
  /** The child's name, id or pane. */
  child: string;
  /** The destination: `local`, or a saved herdr machine. Inferred when exactly one other is known. */
  machine?: string;
  /** The directory the child resumes in at the destination. Defaults to the one it runs in now. */
  cwd?: string;
  /** The harness asked for at the destination, as a kind. Anything but the child's own is refused. */
  kind?: string;
  /** Why the child crosses, for the log. */
  reason?: string;
  /**
   * Lift the unsent-text refusal on the source pane of a child Bellwether
   * adopted (issues #219, #609, #858). Left out, the draft refusal stands;
   * `true` lifts that one refusal alone, and the reply quotes the draft the
   * close discarded. Every other refusal about that pane stands either way.
   */
  closeAdopted?: boolean;
  /**
   * Cross even though the child would leave work behind on the source: a
   * background job that ends with its session there, or a worktree it worked
   * in that holds uncommitted changes or unpushed commits. The reply names each.
   */
  acceptLoss?: boolean;
  /**
   * From the pi pair the session runs on, as `provider/model`, to the pair it
   * runs on at the destination. A teleport takes it; a move does not. With
   * no entry for the session's pair, the destination must offer it exactly.
   */
  modelMap?: Record<string, string>;
  /**
   * Run every refusal check and stop before the crossing (issue #398). A
   * parent that teleports a working child asks this first, so the reply names
   * what would stop the teleport now; the same checks run again when the move
   * fires.
   */
  preflightOnly?: boolean;
  /** Judge the child as one whose turn a wait ends, so a working status is no refusal. A preflight passes it; a crossing never does. */
  deferTurn?: boolean;
}

export interface CarryDeps {
  clientFor: ClientFor;
  endpointFor: EndpointFor;
  /** The hosts a child can run on, for a request that names no machine. */
  knownHosts: () => Promise<string[]>;
  /** Register a child on its machine again, so its reports come back from there. */
  registerRemote?: RegisterRemote;
  /** Ask the destination what its own routes file says, for a child that runs on a route there. */
  resolveRemoteRoute?: FarRoute;
  /** Ask the destination whether the directory sits in a main worktree, for a child whose record claims its worktree (issue #939). */
  remoteMainWorktree?: FarMainWorktree;
  /** Remove what a registration wrote on a machine the child left. */
  cleanupRemote?: (child: ChildRecord) => Promise<void>;
  /** The way to move the child list of a child that has children of its own (issue #817). */
  tree?: TreeDeps;
  log?: (line: string) => void;
  /** How long the startup dialogs may take. Tests shorten it. */
  startupTimeoutMs?: number;
  redrawMs?: number;
  /** The daemon's way into the child's session, for a policy that tells the child. */
  inbox?: Inbox;
  /** Who asked, as the record and the logs keep it: a parent's id, or `self`. */
  by?: string;
  /** Who sends the notice, as the child's session shows the sender. */
  from?: string;
  /** The sessions connected to this daemon, for the check before a start (issue #1023). */
  connections?: SessionConnections | undefined;
}

/** What a policy needs to word its notice. */
export interface CarryPlaces {
  source: string;
  target: string;
  sourceCwd: string;
  targetCwd: string;
  at: string;
  by: string;
  reason?: string;
  state: TeleportState;
  /** The model change the carry made, when the destination does not offer the pair the session ran on. */
  model?: ModelChange;
  /** The route the child runs on, which the destination starts it on too. */
  route?: ChildRoute;
  /** Why the child's worktree claim does not cross with it. */
  claimDropped?: string;
}

/** What agent_move and agent_teleport each decide on their own. */
export interface CarryPolicy {
  /** `move` or `teleport`, for the lock, the log lines and the messages. */
  verb: 'move' | 'teleport';
  /** Every reason the carry must not start, from the facts found so far, each with the fact it judges. */
  refuse: (facts: TeleportRefusalInput) => PreflightRefusal[];
  /** Facts the policy finds before any machine is read, such as the destination's inbound path. */
  early?: (child: ChildRecord, target: string) => Promise<Partial<TeleportRefusalInput>>;
  /** The notice the child reads as its first input at the destination. Without it, the child is told nothing. */
  notice?: (places: CarryPlaces) => string;
  refused: (childName: string, target: string, reasons: string[]) => Error;
  failed: (message: string, stage: MoveStage, restoredPane?: string) => Error;
  /** The file each outcome goes to, one JSON line each. */
  logPath: () => string;
  /** The outcome a carry that started the child records. */
  outcome: (notice: NoticeOutcome | undefined) => string;
}

export interface CarryResult {
  child: ChildRecord;
  state: TeleportState;
  from: { host: string; cwd: string; paneId?: string };
  to: { host: string; cwd: string; paneId: string };
  /** When the carry was asked for. */
  at: string;
  by: string;
  /** The session file the child resumed at the destination. */
  sessionFile: string;
  /** The bytes that crossed, every file of the session together. */
  bytes: number;
  /** What stayed on the source because the caller accepted the loss, one line each. */
  leftBehind: string[];
  /** The model change the carry made at the destination, when the pair it ran on was not offered there. */
  model?: ModelChange;
  /** What the reply says about a model that came from the record. */
  recordedModel?: string;
  notice?: NoticeOutcome;
  /** The line that says the child's worktree claim did not cross, and why (issue #939). */
  claimDropped?: string;
  /** The pane of a child Bellwether adopted that the carry closed on the source, and what the caller's flags lifted (issue #858). */
  closedPane?: ClosedPane;
  link: string;
}

/** What a preflight checked, on both machines, for a crossing that has not begun (issue #398). */
export interface CarryPreflight {
  child: ChildRecord;
  target: string;
  targetCwd: string;
  /** The lines the carry would leave behind, which an `accept_loss` lets it pass. */
  leftBehind: string[];
}

export function where(host: string): string {
  return host === LOCAL_HOST ? 'this machine' : `machine ${host}`;
}

/** `local` and an empty name mean this machine. */
function normalizeHost(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed === 'local' ? LOCAL_HOST : trimmed;
}

/** A session file, rewritten for its destination and summed, as the destination must read it back. */
interface PreparedFile {
  rel: string;
  data: Buffer;
  bytes: number;
  sha256: string;
}

function prepare(bundle: SessionBundle, cwd: string): PreparedFile[] {
  return bundle.files.map((file) => {
    const raw = Buffer.from(file.data, 'base64');
    const data = file.rel === bundle.fileName ? rewriteForTarget(bundle.harness, raw, cwd) : raw;
    return { rel: file.rel, data, bytes: data.length, sha256: sha256(data) };
  });
}

/**
 * Copy one session to a machine and read every file back, which a move, a
 * teleport and a consultation that moves a session into a directory the caller
 * named all do. `imported` runs once the files are on that machine and before
 * they are read back, so a copy that fails verification still names what it
 * wrote and a caller can undo it.
 */
export async function copyVerified(endpoint: MoveEndpoint, bundle: SessionBundle, target: { childId: string; cwd: string }, imported?: (files: readonly WrittenFile[]) => void): Promise<{ files: WrittenFile[]; sessionFile: string; bytes: number }> {
  const prepared = prepare(bundle, target.cwd);
  let result: ImportResult;
  try {
    result = await endpoint.importSession({ harness: bundle.harness, childId: target.childId, cwd: target.cwd, fileName: bundle.fileName, files: prepared.map((file) => ({ rel: file.rel, data: file.data.toString('base64') })) });
  } catch (error) {
    throw new Error(`the copy to ${where(endpoint.host)} failed: ${(error as Error).message}`);
  }
  imported?.(result.files);
  verifyCopy(prepared, result, endpoint.host);
  return { files: result.files, sessionFile: result.sessionFile, bytes: prepared.reduce((sum, file) => sum + file.bytes, 0) };
}

/** Every file the destination wrote must match what was sent, byte count and checksum, and none may be missing. */
export function verifyCopy(sent: PreparedFile[], written: ImportResult, target: string): void {
  const back = new Map(written.files.map((file) => [file.rel, file]));
  for (const file of sent) {
    const copy = back.get(file.rel);
    if (!copy) throw new Error(`the copy on ${where(target)} is missing ${file.rel}`);
    if (copy.bytes !== file.bytes || copy.sha256 !== file.sha256) {
      throw new Error(`the copy of ${file.rel} on ${where(target)} reads back as ${copy.bytes} bytes with sha256 ${copy.sha256}, where ${file.bytes} bytes with sha256 ${file.sha256} were sent`);
    }
  }
  if (back.size !== sent.length) throw new Error(`the target wrote ${back.size} files for the ${sent.length} that were sent`);
}

/** Whether two reads of one session hold the same files with the same bytes. */
function sameBundle(a: SessionBundle, b: SessionBundle): boolean {
  if (a.files.length !== b.files.length) return false;
  return a.files.every((file, index) => file.rel === b.files[index]?.rel && file.data === b.files[index]?.data);
}

/**
 * The input box of a pane, read from its screen (issue #858). Bellwether never
 * types into a box that shows text, so the refusal names the pane and leaves
 * its owner to clear it.
 */
async function readInputBox(client: HerdrClient, paneId: string): Promise<{ box?: PaneBox; unknown?: string }> {
  try {
    // TODO(api): herdr reports a pane's agent and its status, but not the text
    // somebody typed into the harness's input box and never sent. A
    // `pane.input_box` field, or an agent status that says `drafting`, would
    // retire this read (issue #858).
    const screen = await client.paneRead({ paneId, source: 'visible', lines: 40 });
    if (!screen.box) return { unknown: 'the screen shows no input box' };
    return screen.box.state === 'DRAFT' ? { box: { state: 'DRAFT', text: screen.box.text } } : { box: { state: screen.box.state } };
  } catch (error) {
    return { unknown: (error as Error).message };
  }
}

async function probeOrRefuse(endpoint: ReturnType<EndpointFor>, request: Parameters<ReturnType<EndpointFor>['probe']>[0]): Promise<ProbeResult | string> {
  try {
    return await endpoint.probe(request);
  } catch (error) {
    return `Bellwether could not read ${where(endpoint.host)}: ${(error as Error).message}`;
  }
}

/**
 * Why the destination cannot start the child on the route it runs on, or
 * undefined when it can. Only the route's name and its tier cross to that
 * machine, which resolves them against its own file, so a destination that
 * defines the route starts the child behind the launcher an operator
 * installed there.
 */
export async function routeOnTarget(deps: Pick<CarryDeps, 'resolveRemoteRoute'>, child: Pick<ChildRecord, 'name' | 'kind' | 'route'>, target: string, verb: 'move' | 'teleport'): Promise<string | undefined> {
  if (!child.route) return undefined;
  const past = verb === 'move' ? 'moved' : 'teleported';
  if (target !== LOCAL_HOST && !deps.resolveRemoteRoute) return `${child.name} runs on route ${child.route.name}, which machine ${target} would resolve against its own routes file, and this daemon holds no connection to that machine to ask it.`;
  try {
    await resolveRouteOn(target, { name: child.name, kind: child.kind, via: child.route.name, ...(child.route.tier ? { model: child.route.tier } : {}), ...(child.route.keyFile ? { keyFile: child.route.keyFile } : {}), verb: past }, deps.resolveRemoteRoute);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * The route a live child's pane runs under when its record names none, such as
 * one adopted or started by hand (issue #814). The machine that runs it reads
 * the launcher off the foreground command line against its own routes file, as
 * a restart does. Without this, the destination would start the child bare.
 */
async function runningRoute(deps: Pick<CarryDeps, 'clientFor' | 'endpointFor'>, child: ChildRecord, source: string): Promise<ChildRoute | undefined> {
  if (!child.paneId) return undefined;
  const reply = await deps
    .clientFor(source)
    .then((client) => client.request('pane.process_info', { pane_id: child.paneId }))
    .catch(() => undefined);
  const argv = foregroundArgvOf(reply);
  if (!argv.length) return undefined;
  if (source === LOCAL_HOST) return routeOfAnyArgv(argv, routesFor(undefined));
  return deps.endpointFor(source).probe({ harnesses: [], routeArgv: argv }).then((probe) => probe.route).catch(() => undefined);
}

export async function carryChild(deps: CarryDeps, parentId: string, request: CarryRequest, policy: CarryPolicy, preflight?: (checked: CarryPreflight) => void): Promise<CarryResult> {
  const log = deps.log ?? (() => {});
  const verb = policy.verb;
  const appendLog = (line: Record<string, unknown>): void => {
    fs.mkdirSync(path.dirname(policy.logPath()), { recursive: true });
    fs.appendFileSync(policy.logPath(), `${JSON.stringify(line)}\n`);
  };
  const first = readParent(parentId);
  if (!first) throw new Error(`No Bellwether registry for ${parentId}.`);
  const found = childById(first, request.child);
  if (!found) throw new Error(`No child of this session matches "${request.child}". Call agent_list to see them.`);
  const paneless = panelessRefusal(found, verb === 'move' ? 'moved' : 'teleported');
  if (paneless) throw new Error(paneless);
  const source = hostOf(found);
  const target = normalizeHost(request.machine) ?? pickTarget(await deps.knownHosts(), source);
  const by = deps.by ?? parentId;

  return withChildLock(found.id, `${found.name} (child ${found.id})`, `${verb} to ${target}`, async () => {
    // Read the record again under the lock: a resume or a move that held it may have changed it.
    const child = readParent(parentId)?.children.find((entry) => entry.id === found.id) ?? found;
    // The record says which route the child runs on before anything is decided, so
    // the destination starts it on that route and a rollback does too (issue #814).
    if (!child.route && teleportState(child) === 'live') {
      const running = await runningRoute(deps, child, source);
      if (running) {
        child.route = running;
        updateChild(parentId, child.id, (record) => {
          record.route = running;
        });
      }
    }
    const original: ChildRecord = structuredClone(child);
    const askedAt = new Date();
    const state = teleportState(child);
    const session = sessionOf(child);
    const cwd = request.cwd?.trim() || child.cwd;
    const requestedHarness = request.kind ? harnessOf(request.kind) : undefined;
    const moveInFlight = child.moving && isMoving(child, askedAt.getTime()) ? { to: child.moving.to, since: child.moving.since } : undefined;

    // 1. What can be refused from the record alone is refused before any machine is read.
    // With no session, herdr on the child's machine says whether its integration for the harness is why.
    const missing = session ? undefined : await missingIntegration(await deps.clientFor(source).catch(() => undefined), harnessFor(child.kind));
    // A route resolves on the machine the child will run on, so the
    // destination's own file says whether the child can resume behind it
    // there. Refused here, before either machine is read, because a route the
    // destination lacks would otherwise surface after the source tab closed.
    const routeRefused = await routeOnTarget(deps, child, target, policy.verb);
    const base: TeleportRefusalInput = {
      childName: child.name,
      harness: child.harness,
      requestedHarness,
      // A preflight runs while the child still works, for a crossing that waits for
      // its turn: the turn is no reason to refuse it, and the wait is the reason it
      // does not cut one (issue #398). The crossing itself reads the status again.
      status: request.deferTurn ? 'idle' : child.lastStatus,
      state,
      ...authorityFor(child, policy.verb, target),
      source,
      target,
      moveInFlight,
      hasSession: Boolean(session),
      ...(routeRefused ? { routeRefused } : {}),
      ...(missing ? { missingIntegration: missing } : {}),
      ...(policy.early ? await policy.early(child, target) : {}),
    };
    const early = policy.refuse(base);
    // A harness Bellwether cannot carry, a child with no session, or a child
    // with no directory to resume in leaves nothing for the machines to add:
    // there is nothing to copy, and no place to put it.
    if (!cwd && !early.some((refusal) => refusal.check === 'session')) early.push({ check: 'session', text: `${child.name} has no recorded working directory, so Bellwether cannot tell where it resumes on ${where(target)}. Pass cwd.` });
    if (early.some((refusal) => refusal.check === 'harness' || refusal.check === 'session')) throw policy.refused(child.name, target, refusalText(early));
    const harness = child.harness as MovableHarness;
    const entry = harnessFor(child.kind);
    // The copy resumes as the harness names its session: by the file, or by the id.
    const byPath = entry?.session.from === 'herdr' && entry.session.kind === 'path';
    const resumable = session as HarnessSession;
    const targetCwd = cwd as string;

    const sourceEnd = deps.endpointFor(source);
    const targetEnd = deps.endpointFor(target);
    // The source tells the harness from a background job by the pane's shell and foreground process, which herdr there knows.
    const liveClient = state === 'live' ? await deps.clientFor(source).catch(() => undefined) : undefined;
    let processReply: unknown;
    let processError: string | undefined;
    if (liveClient && child.paneId) {
      try {
        processReply = await liveClient.request('pane.process_info', { pane_id: child.paneId });
      } catch (error) {
        processError = (error as Error).message;
      }
    }
    const pane = processInfoOf(processReply);
    const foregroundArgv = foregroundArgvOf(processReply);
    // A worktree another live child stands in is that child's work, not this one's.
    const others = listParents().flatMap((parent) => parent.children.filter((other) => other.id !== child.id && !other.exitedAt && hostOf(other) === source && other.cwd).map((other) => other.cwd as string));
    const leftBehindRequest = { childId: child.id, harness, session: resumable.value, ...(child.cwd ? { cwd: child.cwd } : {}), ...(pane ? { pane } : {}), others };
    const [sourceProbe, targetProbe, claim] = await Promise.all([probeOrRefuse(sourceEnd, { harnesses: [harness], leftBehind: leftBehindRequest, watchesOf: child.id, workflowsOf: { childId: child.id, ...(child.session ? { session: child.session.value } : {}) } }), probeOrRefuse(targetEnd, { harnesses: [harness], cwd: targetCwd, piModels: entry?.chosenBy === 'pair' }), crossingClaim(child, { host: target, dir: targetCwd }, deps.remoteMainWorktree)]);
    const unreachable = [sourceProbe, targetProbe].filter((probe): probe is string => typeof probe === 'string');
    const sourceInfo = typeof sourceProbe === 'string' ? undefined : sourceProbe;
    const targetInfo = typeof targetProbe === 'string' ? undefined : targetProbe;

    let bundle: SessionBundle | undefined;
    let exportError: string | undefined;
    if (sourceInfo) {
      try {
        bundle = await sourceEnd.exportSession({ harness, session: resumable.value, cwd: child.cwd });
      } catch (error) {
        exportError = `Bellwether could not read ${child.name}'s session on ${where(source)}: ${(error as Error).message}`;
      }
    }
    const facts: TeleportRefusalInput = {
      ...base,
      ...(sourceInfo ? { sourceHarness: sourceInfo.harnesses[harness] } : {}),
      ...(targetInfo ? { targetHarness: targetInfo.harnesses[harness] } : {}),
      ...(bundle ? { recordedVersions: bundle.recordedVersions } : {}),
      targetCwd,
      ...(targetInfo?.cwd ? { targetCwdExists: targetInfo.cwd.exists } : {}),
      ...(bundle?.piModel ? { piModel: bundle.piModel } : {}),
      ...(targetInfo?.piModels ? { targetModels: targetInfo.piModels } : {}),
      ...(targetInfo?.piModelsError ? { targetModelsError: targetInfo.piModelsError } : {}),
      ...(targetInfo ? { targetModelsFile: targetInfo.piModelsFile } : {}),
      ...(request.modelMap ? { modelMap: request.modelMap } : {}),
      ...(child.route ? { route: child.route.name } : {}),
      ...(unreachable.length ? { probeFailures: unreachable } : {}),
      ...(exportError ? { exportError } : {}),
    };
    const refusals = policy.refuse(facts);
    // A pane Bellwether adopted is the person's, in a tab their adoption
    // recorded whole: the crossing copies and verifies the session first, then
    // closes the pane alone, and only when the pane still runs this child's
    // session with the harness in the foreground and holds no unsent text
    // (issue #858). Only unsent text is refused over by close_adopted; the
    // other checks stand for every caller.
    const holdsPane = heldByAdoption(child) && state === 'live';
    let adoptedPane: { paneId: string; stayed?: number } | undefined;
    let drafted: string | undefined;
    let draftUnknown: string | undefined;
    if (holdsPane && child.paneId) {
      const listed = liveClient ? await liveClient.paneList().catch(() => undefined) : undefined;
      // The tab is the one the adoption recorded, or the one herdr lists the pane in when the record names none.
      const tabId = child.tabId ?? listed?.find((pane) => pane.paneId === child.paneId)?.tabId;
      const stayed = listed === undefined ? undefined : listed.filter((pane) => tabId !== undefined && pane.tabId === tabId && pane.paneId !== child.paneId).length;
      adoptedPane = { paneId: child.paneId, ...(stayed === undefined ? {} : { stayed }) };
      const shared = { childName: child.name, paneId: child.paneId, source, ...(stayed === undefined ? {} : { stayed }) };
      let agents: PaneAgents;
      if (!liveClient) agents = { error: 'Bellwether holds no connection to its herdr', holds: false };
      else {
        try {
          const list = await liveClient.agentList();
          const inPane = list.find((entry) => entry.paneId === child.paneId);
          agents = inPane ? { inPane: true, ...(inPane.agentSessionId === undefined ? {} : { reported: inPane.agentSessionId }), holds: holdsSession(inPane, resumable) } : { inPane: false, holds: false };
        } catch (error) {
          agents = { error: (error as Error).message, holds: false };
        }
      }
      const sessionWhy = paneSessionRefusal({ ...shared, session: resumable.value, agents });
      if (sessionWhy) refusals.push({ check: 'pane', text: sessionWhy });
      let routed = false;
      if (foregroundArgv.length) {
        if (source === LOCAL_HOST) {
          try {
            routed = routeOfAnyArgv(foregroundArgv, routesFor(undefined)) !== undefined;
          } catch {
            routed = false;
          }
        } else {
          routed = await deps.endpointFor(source).probe({ harnesses: [], routeArgv: foregroundArgv }).then((probe) => probe.route !== undefined).catch(() => false);
        }
      }
      const foregroundWhy = paneForegroundRefusal({ ...shared, ...(pane ? { info: pane } : {}), ...(processError ? { why: processError } : {}), argv: foregroundArgv, binary: kindOfHarness(harness), routed });
      if (foregroundWhy) refusals.push({ check: 'pane', text: foregroundWhy });
      const read = liveClient ? await readInputBox(liveClient, child.paneId) : { unknown: 'Bellwether holds no connection to its herdr' };
      const box: PaneBox = read.box ? read.box : { state: 'unknown', why: read.unknown ?? 'herdr returned no reading of the pane' };
      const draftWhy = paneDraftRefusal({ ...shared, box, ...(by === 'self' ? { by: 'self' } : {}) });
      if (draftWhy) {
        if (request.closeAdopted === true) {
          if (box.state === 'DRAFT') drafted = box.text;
          else if (box.state === 'unknown') draftUnknown = box.why;
        } else refusals.push({ check: 'pane', text: draftWhy });
      }
    }
    // A session crosses, and its processes and worktrees do not (issue #224).
    const leftBehind = leftBehindLines(child.name, where(source), sourceInfo?.leftBehind, sourceInfo?.bellwether, adoptedPane);
    if (!request.acceptLoss) refusals.push(...leftBehind.map((text) => ({ check: 'left-behind' as const, text })));
    // A watch runs where its owner runs, and this crossing does not carry one (docs/design/watch-plugins.md).
    const watches = watchesLeftBehind(child.name, where(source), sourceInfo?.watches ?? []);
    if (watches) refusals.push(watches);
    // A workflow stays on its owner's machine (docs/design/workflows.md).
    const workflows = workflowsLeftBehind(child.name, where(source), sourceInfo?.workflows ?? []);
    if (workflows) refusals.push(workflows);
    // A child with children of its own takes their list with it (issue #817).
    const treeMove = { childId: child.id, ...(child.session ? { session: child.session.value } : {}), source, target };
    const tree = deps.tree && unreachable.length === 0 ? await treeRefusals(deps.tree, treeMove, child.name) : undefined;
    for (const text of tree?.refusals ?? []) if (!(request.acceptLoss && text.includes('pass accept_loss'))) refusals.push({ check: 'children', text });
    // Every reason arrives at once, in one fixed order, so a person fixes the
    // list once rather than meeting the next refusal on the next try.
    if (refusals.length) throw policy.refused(child.name, target, refusalText(refusals));
    if (!bundle || !sourceInfo || !targetInfo) throw new Error(`Bellwether read neither machine for ${child.name}, and nothing says why`);

    // The one model decision this carry makes, from the same facts the refusal
    // read, so the pair the child starts on is the pair the preflight agreed
    // to. A refusal here cannot happen after the list above; it is the guard
    // that says so rather than starting on a pair nobody named.
    const chosen = modelPreflight(modelFacts({ ...facts, exited: state === 'stopped' }) ?? { childName: child.name, harness: child.harness, verb, where: where(target) });
    if (chosen.kind === 'refuse') throw policy.refused(child.name, target, [chosen.reason]);
    const modelChange: ModelChange | undefined = chosen.kind === 'map' ? { from: labelOf(chosen.from), to: labelOf(chosen.to) } : undefined;

    // A preflight stops here: every check the crossing makes has passed, and
    // nothing on either machine was touched yet (issue #398).
    if (request.preflightOnly) {
      preflight?.({ child, target, targetCwd, leftBehind });
      return { child, state, from: { host: source, cwd: child.cwd ?? targetCwd, ...(child.paneId ? { paneId: child.paneId } : {}) }, to: { host: target, cwd: targetCwd, paneId: child.paneId ?? '' }, at: askedAt.toISOString(), by, sessionFile: '', bytes: 0, leftBehind, link: '' };
    }

    const sourceClient = await deps.clientFor(source);
    const targetClient = await deps.clientFor(target);
    let stage: MoveStage = 'checked';
    const written = new Map<string, { path: string; created: boolean }>();
    let sessionFile = '';
    let bytes = 0;
    let started: ChildRecord | undefined;
    let notice: NoticeOutcome | undefined;
    let recordedModel: string | undefined;

    const copy = async (from: SessionBundle): Promise<void> => {
      const result = await copyVerified(targetEnd, from, { childId: child.id, cwd: targetCwd }, (files) => {
        // A file the first copy created stays created, whatever the second finds.
        for (const file of files) written.set(file.path, { path: file.path, created: written.get(file.path)?.created ?? file.created });
        mark({ files: settle.files() });
      });
      sessionFile = result.sessionFile;
      bytes = result.bytes;
    };
    const settle = { childId: child.id, files: () => [...written.values()] };
    // The processes accept_loss lets the closing of an adopted child's pane end, named in the reply (issue #858).
    const liftedProcesses = holdsPane && request.acceptLoss && sourceInfo?.leftBehind ? sourceInfo.leftBehind.jobs.map((job) => `process ${job.pid} (\`${job.command}\`)`) : [];
    const noticeText = policy.notice?.({ source, target, sourceCwd: child.cwd ?? targetCwd, targetCwd, at: askedAt.toISOString(), by, ...(request.reason ? { reason: request.reason } : {}), state, ...(modelChange ? { model: modelChange } : {}), ...(child.route ? { route: child.route } : {}), ...(claim.dropped ? { claimDropped: claim.dropped } : {}) });

    // The mark keeps a resume, a restart and the watcher off the child while it
    // crosses, and tells a daemon that starts after this one stopped how far the
    // crossing got, so it can finish or undo it (recover.ts).
    const mark = (change: Partial<Crossing>): void => {
      updateChild(parentId, child.id, (record) => {
        crossingStep(record, DAEMON_INSTANCE, change);
      });
    };
    updateChild(parentId, child.id, (record) => {
      crossingBegun(record, {
        from: source,
        to: target,
        since: askedAt.toISOString(),
        until: new Date(askedAt.getTime() + MOVE_WINDOW_MS).toISOString(),
        verb,
        daemon: DAEMON_INSTANCE,
        stage: 'checked',
        state,
        source: { ...(child.cwd ? { cwd: child.cwd } : {}), paneId: child.paneId, ...(child.tabId ? { tabId: child.tabId } : {}), ...(child.workspaceId ? { workspaceId: child.workspaceId } : {}), ...(child.session ? { session: child.session } : {}), ...(child.transcript ? { transcript: child.transcript } : {}), ...(child.exitedAt ? { exitedAt: child.exitedAt } : {}) },
        target: { cwd: targetCwd },
        sourceFile: bundle.sourceFile,
        claim,
        by,
        ...(request.reason ? { reason: request.reason } : {}),
      });
    });

    try {
      // 2. Copy and verify, while a live child still runs on the source.
      stage = 'copied';
      await copy(bundle);
      stage = 'verified';
      const targetSession = byPath ? { kind: 'path', value: sessionFile } : { kind: 'id', value: resumable.value };
      mark({ stage, files: settle.files(), target: { cwd: targetCwd, session: targetSession } });
      log(`${verb}: ${child.name} copied to ${where(target)} and verified, ${bytes} bytes`);

      // 3. Stop a live child, so the session is never live twice. The watcher ignores this close.
      if (state === 'live') {
        let closeError: Error | undefined;
        try {
          // A tab Bellwether did not open is the person's too: the crossing
          // closes the adopted child's pane alone, by pane.close, and never its
          // tab, whose other panes stay (issue #858).
          if (child.tabId && !heldByAdoption(child)) await sourceClient.tabClose(child.tabId);
          else await sourceClient.paneClose(child.paneId);
        } catch (error) {
          closeError = error as Error;
        }
        const stillLive = (await sourceClient.agentList()).find((other) => other.paneId === child.paneId || holdsSession(other, resumable));
        if (stillLive) throw new Error(closeError ? `its tab on ${where(source)} could not be closed: ${closeError.message}` : `its session still runs in pane ${stillLive.paneId} on ${where(source)} after its tab closed`);
        stage = 'stopped';
        mark({ stage });

        // The harness may write its last lines as it exits, so read the session once more.
        const after = await sourceEnd.exportSession({ harness, session: resumable.value, cwd: child.cwd });
        if (!sameBundle(bundle, after)) {
          stage = 'recopied';
          await copy(after);
          mark({ stage, files: settle.files() });
          log(`${verb}: ${child.name}'s session grew as it stopped, so it was copied again and verified, ${bytes} bytes`);
        }
      }

      // 4. Start the child at the destination, resuming the copy, under the same id and name.
      const at = new Date().toISOString();
      const moved: ChildRecord = { ...(readParent(parentId)?.children.find((record) => record.id === child.id) ?? child) };
      relocated(moved, { host: target, cwd: targetCwd, session: byPath ? { kind: 'path', value: sessionFile } : { kind: 'id', value: resumable.value } });
      // In the write that names the destination, so no request the child makes there finds a claim nobody checked.
      claimPlace(moved, claim.kept);
      // The run on the source ended when its tab closed, or before, for a stopped child.
      runEnds(moved, { at: child.exitedAt ?? at });
      transcriptLeft(moved);
      // A workspace id belongs to the source machine's herdr. A child with a
      // workspace of its own gets a new one at the destination, under the same label.
      placementLost(moved);
      upsertChild(parentId, moved);
      const parent = readParent(parentId);
      if (!parent) throw new Error(`the registry for ${parentId} disappeared`);
      // The mark names the destination's tab before the launch line goes into
      // it. herdr reports the harness only once it loads, so a daemon that
      // stops in between leaves a session the next one cannot see there, and
      // would resume a second copy on the source unless it closes this tab.
      const onTab = (tab: { paneId: string; tabId?: string }): void => {
        stage = 'launching';
        mark({ stage, target: { cwd: targetCwd, session: targetSession, paneId: tab.paneId, ...(tab.tabId ? { tabId: tab.tabId } : {}) } });
      };
      const resumed = await resumeChild(targetClient, parent, { child: moved, session: { kind: byPath ? 'path' : 'id', value: moved.session?.value ?? '' } }, { connections: deps.connections, registerRemote: deps.registerRemote, resolveRemoteRoute: deps.resolveRemoteRoute, cleanupRemote: deps.cleanupRemote, startupTimeoutMs: deps.startupTimeoutMs, redrawMs: deps.redrawMs, onTab, ...(chosen.kind === 'map' ? { provider: chosen.to.provider, model: chosen.to.model } : {}), ...(noticeText === undefined ? {} : { inbox: deps.inbox, from: deps.from ?? by, notice: noticeText }) });
      started = resumed.child;
      notice = resumed.notice;
      recordedModel = resumed.recordedModel;
      stage = 'started';
      // 5. The child list follows the session, or the whole carry is undone (issue #817).
      if (deps.tree && tree?.children.length) await handTree(deps.tree, treeMove);
    } catch (error) {
      const failure = (error as Error).message;
      const plan = rollbackPlan(stage);
      const notes: string[] = [];
      if (plan.closeTarget && started) {
        await targetClient.tabClose(started.tabId ?? started.paneId).catch((fault: unknown) => notes.push(`its new tab on ${where(target)} could not be closed: ${(fault as Error).message}`));
        if (target !== LOCAL_HOST) await deps.cleanupRemote?.(viewOf(started, { host: target })).catch(() => {});
        else removeChildFiles(child.id);
      }
      if (plan.discardTarget && written.size) {
        await targetEnd.discard({ childId: settle.childId, files: settle.files() }).catch((fault: unknown) => notes.push(`the copy on ${where(target)} could not be removed: ${(fault as Error).message}`));
      }
      // The record goes back to what it was before the carry: the source's host,
      // directory and session. Messages sent since keep their place on it.
      const current = readParent(parentId)?.children.find((record) => record.id === child.id);
      upsertChild(parentId, withMessagesOf(original, current));
      // A live child that was stopped resumes on the source, whose session the carry never touched.
      const restart = plan.restartSource && state === 'live';
      let restoredPane: string | undefined;
      let rollbackError: string | undefined;
      const reopen = `agent_spawn with resume ${child.name}, which resumes it on ${where(source)} from ${bundle.sourceFile}`;
      if (restart) {
        // Until the resume names a pane on the source, the record says the
        // child runs on neither machine, so a daemon that stops in between
        // leaves a record doctor names rather than one nothing repairs.
        updateChild(parentId, child.id, (record) => {
          const at = new Date().toISOString();
          runEnds(record, { at });
          crossingFailed(record, { at, verb, from: source, to: target, stage, error: `${failure.replace(/\.$/, '')}; the daemon stopped before it started it again on ${where(source)}`, sourceFile: bundle.sourceFile, reopen, interrupted: true });
        });
        const restored = readParent(parentId)?.children.find((record) => record.id === child.id);
        const parent = readParent(parentId);
        try {
          if (!restored || !parent) throw new Error('the child record disappeared');
          const back = await resumeChild(sourceClient, parent, { child: restored, session: resumable }, { connections: deps.connections, registerRemote: deps.registerRemote, resolveRemoteRoute: deps.resolveRemoteRoute, cleanupRemote: deps.cleanupRemote, startupTimeoutMs: deps.startupTimeoutMs, redrawMs: deps.redrawMs });
          restoredPane = back.child.paneId;
          if (back.recordedModel) notes.push(back.recordedModel.replace(/\.$/, ''));
          // A resume clears a retirement request, and a child that never left keeps its own.
          updateChild(parentId, child.id, (record) => keepRetirement(record, original));
        } catch (fault) {
          rollbackError = (fault as Error).message;
        }
      }
      updateChild(parentId, child.id, (record) => {
        crossingEnded(record, { ran: false, reason: `the ${verb} failed after the step "${stage}": ${failure.replace(/\.$/, '')}` });
        // A child that runs on neither machine says so until it runs again.
        if (rollbackError) crossingFailed(record, { at: new Date().toISOString(), verb, from: source, to: target, stage, error: `${failure.replace(/\.$/, '')}; starting it again on ${where(source)} failed too: ${rollbackError}`, sourceFile: bundle.sourceFile, reopen });
      });
      const outcome = rollbackError ? 'stranded' : restart ? 'rolled-back' : 'abandoned';
      appendLog({ at: new Date().toISOString(), parent: parentId, child: child.id, name: child.name, harness, state, outcome, from: source, to: target, stage, by, reason: request.reason, error: failure, ...(rollbackError ? { rollbackError } : {}), ...(notes.length ? { notes } : {}) });
      log(`${verb}: ${child.name} to ${where(target)} failed at ${stage}: ${failure}`);
      const lead = `${verb === 'move' ? 'Moving' : 'Teleporting'} ${child.name} to ${where(target)} failed after the step "${stage}": ${failure.replace(/\.$/, '')}.`;
      const tail = notes.length ? ` Also: ${notes.join('; ')}.` : '';
      const copyGone = written.size ? `, and the copy on ${where(target)} was removed` : '';
      if (state === 'stopped') throw policy.failed(`${lead} ${child.name} stays stopped on ${where(source)}, with its record as it was${copyGone}.${tail}`, stage);
      if (!restart) throw policy.failed(`${lead} Nothing was stopped: ${child.name} still runs on ${where(source)} in pane ${child.paneId}${copyGone}.${tail}`, stage);
      if (rollbackError) throw policy.failed(`${lead} Bellwether then tried to start it again on ${where(source)}, and that failed too: ${rollbackError}. ${child.name} is stopped, and its session is intact on ${where(source)} at ${bundle.sourceFile}. Call agent_spawn with resume ${child.name} to bring it back there.${tail}`, stage);
      throw policy.failed(`${lead} Bellwether rolled it back: ${child.name} runs again on ${where(source)} in pane ${restoredPane}, from its session there, as the same child ${child.id}.${tail}`, stage, restoredPane);
    }

    // 6. Keep the copy, tidy the machine the child left, and point the record at its new host.
    await targetEnd.commit({ childId: settle.childId, files: settle.files() }).catch((error: unknown) => log(`${verb}: the backups on ${where(target)} stay: ${(error as Error).message}`));
    if (source === LOCAL_HOST) removeChildFiles(child.id);
    else await deps.cleanupRemote?.(viewOf(child, { host: source })).catch((error: unknown) => log(`${verb}: could not remove ${child.name}'s files on ${where(source)}: ${(error as Error).message}`));
    const doneAt = new Date().toISOString();
    updateChild(parentId, child.id, (record) => {
      crossingEnded(record, { ran: true });
      // A session that runs on a pair other than the one it started on says so
      // afterwards, on its own record, whichever model a later restart gives it.
      if (modelChange) record.modelChanges = [...(record.modelChanges ?? []), { at: doneAt, from: modelChange.from, to: modelChange.to, by }];
      recordDeparture(record, { host: source, at: doneAt, ...(child.cwd ? { cwd: child.cwd } : {}), verb, ...(request.reason ? { reason: request.reason } : {}) }, claim.left);
    });
    const claimDropped = claimDroppedLine(child.name, claim, targetCwd, child.cwd);
    const outcome = policy.outcome(notice);
    const untold = notice && !noticeTaken(notice) ? (notice.notTaken ?? notice.delivery.unanswered ?? 'Bellwether did not see its model read it and begin a turn on it') : undefined;
    appendLog({ at: doneAt, parent: parentId, child: child.id, name: child.name, harness, state, outcome, from: source, to: target, by, reason: request.reason, sourceFile: bundle.sourceFile, targetFile: sessionFile, cwd: targetCwd, bytes, pane: started?.paneId, ...(modelChange ? { model: modelChange } : {}), ...(leftBehind.length && request.acceptLoss ? { leftBehind } : {}), ...(claim.dropped ? { claimDropped: claim.dropped } : {}), ...(untold ? { undelivered: untold } : {}) });
    log(`${verb}: ${child.name} ${outcome} from ${where(source)} to ${where(target)}, pane ${started?.paneId}${modelChange ? `, on ${modelChange.to} in place of ${modelChange.from}` : ''}${request.reason ? `, because ${request.reason}` : ''}${untold ? `, not told: ${untold}` : ''}`);
    const saved = readParent(parentId)?.children.find((record) => record.id === child.id) ?? (started as ChildRecord);
    return {
      child: saved,
      state,
      from: { host: source, cwd: child.cwd ?? '', ...(child.paneId ? { paneId: child.paneId } : {}) },
      to: { host: target, cwd: targetCwd, paneId: saved.paneId },
      at: askedAt.toISOString(),
      by,
      sessionFile,
      bytes,
      leftBehind: request.acceptLoss ? leftBehind : [],
      ...(modelChange ? { model: modelChange } : {}),
      ...(recordedModel ? { recordedModel } : {}),
      ...(notice ? { notice } : {}),
      ...(claimDropped ? { claimDropped } : {}),
      ...(adoptedPane ? { closedPane: { ...adoptedPane, ...(drafted === undefined ? {} : { draft: drafted }), ...(draftUnknown === undefined ? {} : { draftUnknown }), ...(liftedProcesses.length ? { processes: liftedProcesses } : {}) } } : {}),
      link: herdrLink('pane', saved.paneId),
    };
  }, undefined, undefined, { action: verb === 'move' ? 'moved' : 'teleported' });
}
