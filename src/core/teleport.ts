// Teleporting a child to another machine, live or stopped, under the same
// child id (issue #226). Bellwether is responsible for three things and no
// more: it starts the agent at the destination, in a directory that exists
// there, resuming its session; it proves the agent is alive; and it tells the
// agent it was teleported, as the first input its session reads. Whoever asks
// for the teleport prepares the destination: the folder, the worktree and any
// program the agent needs. Bellwether never copies a worktree.
//
// The steps are carry.ts's, which agent_move shares. A teleport's own policy
// accepts a stopped child, refuses a destination it cannot tell the child at,
// closes the source pane of an adopted child alone behind the checks in
// adopted-pane.ts, hands the child its notice, and records the teleport on
// the child and in teleport.log. A notice the model does not take leaves
// the agent running at the destination, says so, and keeps the notice for
// the session's next hello.
import { closedPaneLine, type ClosedPane } from './adopted-pane.ts';
import { noticeOf, noticeState, noticeTaken } from './delivery.ts';
import { authorityFor } from './authority.ts';
import path from 'node:path';
import { carryChild, routeOnTarget, where, type CarryDeps, type CarryPolicy, type CarryPreflight, type CarryRequest } from './carry.ts';
import type { FarRoute } from './routes.ts';
import { harnessFor, panelessRefusal } from './harnesses/index.ts';
import type { MoveStage } from './move-plan.ts';
import { bellwetherHome } from './paths.ts';
import { updateChild } from './registry.ts';
import type { NoticeOutcome } from './resume.ts';
import type { ModelChange } from './model-map.ts';
import { machineLabel, teleportNotice } from './teleport-notice.ts';
import { teleportRefusalList, teleportRefusals, type TeleportEntry, type TeleportNoticeRecord, type TeleportState } from './teleport-plan.ts';
import type { CallerIdentity, ChildRecord, ParentRecord } from './types.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { pickTarget } from './move-plan.ts';
import { childOfCaller } from './report.ts';
import { readParent } from './registry.ts';
import { RESTART_DEFER_MS, noteStatus, waitForTurnEnd, type RestartHooks } from './restart.ts';
import type { RegisterRemote } from './spawn.ts';
import { statusSeen } from './incarnation.ts';
import { statusChanged } from './turn.ts';
import { teleportArmed, teleportCancelled, teleportRequested, teleportStalled, teleportTaken, teleportTells } from './requests.ts';

export function teleportLogPath(): string {
  return path.join(bellwetherHome(), 'teleport.log');
}

export type TeleportRequest = CarryRequest;

export interface TeleportDeps extends CarryDeps {
  /** Who asked: the child's parent, or the child itself. The notice says which. */
  requester?: 'parent' | 'self';
  /** Why a destination machine cannot put a message into the child's session, when it cannot: its Bellwether predates relay-message, or no relay connection reaches it. */
  inbound?: (host: string, kind: string) => Promise<string | undefined>;
}

export interface TeleportResult {
  child: ChildRecord;
  state: TeleportState;
  from: { host: string; cwd: string };
  to: { host: string; cwd: string };
  sessionFile: string;
  bytes: number;
  /** The pair the child runs on at the destination, in place of the one its session used, when they differ. */
  model?: ModelChange;
  /** What the reply says about a model that came from the record. */
  recordedModel?: string;
  notice: TeleportNoticeRecord;
  /** What stayed on the source because the caller accepted the loss, one line each. */
  leftBehind: string[];
  /** The line that says the child's worktree claim did not cross, and why (issue #939). */
  claimDropped?: string;
  /** The pane of a child Bellwether adopted that the crossing closed on the source, and what its flags lifted (issue #858). */
  closedPane?: ClosedPane;
  link: string;
}

/** A teleport that never started, with every reason. Nothing was touched. */
export class TeleportRefusedError extends Error {
  readonly reasons: string[];

  constructor(childName: string, target: string, reasons: string[]) {
    super(`Bellwether refused to teleport ${childName} to ${where(target)}:\n${reasons.map((reason) => `- ${reason}`).join('\n')}`);
    this.name = 'TeleportRefusedError';
    this.reasons = reasons;
  }
}

/** A teleport that started and was undone. The message says where the child is now. */
export class TeleportFailedError extends Error {
  readonly stage: MoveStage;
  readonly restoredPane?: string;

  constructor(message: string, stage: MoveStage, restoredPane?: string) {
    super(message);
    this.name = 'TeleportFailedError';
    this.stage = stage;
    this.restoredPane = restoredPane;
  }
}

/** Why the destination cannot take the notice into the session, or undefined when it can. */
async function inboundGap(deps: TeleportDeps, target: string, kind: string): Promise<string | undefined> {
  if (!deps.inbox) return 'this call holds no connection to any agent session, so the notice has nowhere to go';
  const entry = harnessFor(kind);
  if (!entry) return `Bellwether has no harness entry for kind ${kind}`;
  if (entry.inbox.via === 'none') return entry.inbox.reason;
  return deps.inbound?.(target, kind);
}

/** The notice as the record keeps it, which `src/core/delivery.ts` writes. */
export const noticeRecord = noticeOf;

/** The carry's teleport policy, from the deps a crossing runs with. */
function teleportPolicyPrimed(deps: TeleportDeps): CarryPolicy {
  return {
    verb: 'teleport',
    refuse: teleportRefusalList,
    early: async (child, target) => {
      const gap = await inboundGap(deps, target, child.kind);
      return gap ? { inbound: gap } : {};
    },
    notice: (places) => teleportNotice({ from: { machine: machineLabel(places.source), cwd: places.sourceCwd }, to: { machine: machineLabel(places.target), cwd: places.targetCwd }, at: places.at, requester: deps.requester ?? 'parent', ...(places.reason ? { reason: places.reason } : {}), state: places.state, ...(places.model ? { model: places.model } : {}), ...(places.route ? { route: places.route } : {}), ...(places.claimDropped ? { claimDropped: places.claimDropped } : {}) }),
    refused: (name, target, reasons) => new TeleportRefusedError(name, target, reasons),
    failed: (message, stage, restoredPane) => new TeleportFailedError(message, stage, restoredPane),
    logPath: teleportLogPath,
    outcome: (notice) => (noticeTaken(notice) ? 'teleported' : 'teleported-untold'),
  };
}

export async function teleportChild(deps: TeleportDeps, parentId: string, request: TeleportRequest): Promise<TeleportResult> {
  const policy = teleportPolicyPrimed(deps);
  const result = await carryChild(deps, parentId, request, policy);
  const told = noticeRecord(result.notice);
  const doneAt = new Date().toISOString();
  const entry: TeleportEntry = {
    at: result.at,
    by: result.by,
    ...(request.reason ? { reason: request.reason } : {}),
    state: result.state,
    from: result.from,
    to: result.to,
    sessionFile: result.sessionFile,
    bytes: result.bytes,
    ...(result.model ? { model: result.model } : {}),
    ...(result.child.route ? { route: result.child.route } : {}),
    notice: told,
    alive: { at: told.takenAt ?? doneAt, proof: told.takenAt ? 'took-notice' : 'detected' },
  };
  const saved = updateChild(parentId, result.child.id, (record) => {
    record.teleports = [...(record.teleports ?? []), entry];
  });
  const child = saved ?? { ...result.child, teleports: [...(result.child.teleports ?? []), entry] };
  return { child, state: result.state, from: { host: result.from.host, cwd: result.from.cwd }, to: { host: result.to.host, cwd: result.to.cwd }, sessionFile: result.sessionFile, bytes: result.bytes, ...(result.model ? { model: result.model } : {}), ...(result.recordedModel ? { recordedModel: result.recordedModel } : {}), notice: told, leftBehind: result.leftBehind, ...(result.claimDropped ? { claimDropped: result.claimDropped } : {}), ...(result.closedPane ? { closedPane: result.closedPane } : {}), link: result.link };
}

/** The reply to agent_teleport. Its first line says whether the child was told, because a child that was not told needs the caller's attention. */
export function teleportReply(result: TeleportResult): string[] {
  const name = result.child.name;
  const told = result.notice.takenAt;
  const lead = told
    ? `${name} teleported from ${where(result.from.host)} to ${where(result.to.host)}, as the same child ${result.child.id}, resumed its session in pane ${result.child.paneId}, and its model read the notice and began a turn on it at ${told}.`
    : `${name} runs on ${where(result.to.host)} in pane ${result.child.paneId}, as the same child ${result.child.id}, but Bellwether did not see it take the notice that it was teleported: ${(result.notice.undelivered ?? 'no reason was recorded').replace(/\.$/, '')}. The notice is never typed, and its session is offered it when it next connects.`;
  return [
    lead,
    ...(result.model ? [`${name} left its session running on ${result.model.from}, and it runs there on ${result.model.to}, the pair the caller mapped it to because ${where(result.to.host)} does not offer ${result.model.from}. The change is on the child's record and in teleport.log.`] : []),
    ...(result.recordedModel ? [result.recordedModel] : []),
    ...(result.state === 'stopped' ? [`${name} was stopped on ${where(result.from.host)}, which agent_move refuses, and it runs now.`] : []),
    ...(result.closedPane ? [closedPaneLine(name, result.closedPane)] : []),
    ...(result.claimDropped ? [result.claimDropped] : []),
    `Its session crossed as ${result.bytes} bytes and was verified at ${result.sessionFile}, in ${result.to.cwd}. The worktree, the shell jobs and any file outside the session stayed on ${where(result.from.host)}.`,
    ...(result.leftBehind.length ? ['Left behind, as accept_loss allowed:', ...result.leftBehind.map((line) => `- ${line}`)] : []),
    `herdr link: ${result.link}`,
  ];
}

/** How long doctor reports a teleport that went as it should. */
const RECENT_MS = 24 * 3_600_000;

/**
 * doctor's lines for teleports: `info` for one in the last day, and `warn`
 * while a teleported child has not read its notice, or herdr's detection is
 * the only proof that it runs.
 */
export function teleportLines(parents: Pick<ParentRecord, 'children'>[], now = Date.now()): string[] {
  const lines: string[] = [];
  for (const child of parents.flatMap((parent) => parent.children)) {
    const asked = child.teleportRequest;
    if (asked) lines.push(`info  teleport: ${child.name} asked at ${asked.at} to teleport itself to ${where(asked.machine)} once its turn ends${asked.wait ? `, waiting on pane ${asked.wait.paneId} until ${asked.wait.until}` : ''}.`);
    const stalled = child.teleportStalled;
    if (stalled) lines.push(`warn  teleport: ${child.name}'s request to teleport itself${stalled.machine ? ` to ${where(stalled.machine)}` : ''}, made at ${stalled.requestedAt ?? stalled.at}, did not run: ${stalled.reason.replace(/\.$/, '')}.`);
    const last = child.teleports?.at(-1);
    if (!last) continue;
    const notice = noticeState(child, last.notice);
    const trip = `${child.name} went from ${where(last.from.host)} (${last.from.cwd}) to ${where(last.to.host)} (${last.to.cwd}) at ${last.at}`;
    if (notice.state === 'not seen') lines.push(`warn  teleport: ${trip}, and has not read the notice that it was teleported: ${(last.notice.undelivered ?? 'no reason was recorded').replace(/\.$/, '')}. Its session is offered the notice when it next connects.`);
    else if (Date.parse(last.at) > now - RECENT_MS) lines.push(`info  teleport: ${trip}, and ${notice.state === 'taken' ? 'read the notice and began a turn on it' : 'read the notice'} at ${notice.at}.`);
  }
  return lines;
}

/** What a child asks for when it teleports itself. */
export interface SelfTeleportRequest {
  machine?: string;
  cwd?: string;
  reason?: string;
  kind?: string;
}

/**
 * What a parent asks for when it teleports a child that is working (issue
 * #398). It carries what the request keeps, and it is the deferred job's input
 * when a daemon arms the request again.
 */
export interface ParentTeleportRequest extends SelfTeleportRequest {
  acceptLoss?: boolean;
  /** Lift the unsent-text refusal on the source pane of an adopted child, as `agent_teleport` takes `close_adopted: true` (issue #858). */
  closeAdopted?: boolean;
  /** The pi pair the child runs on at the destination, when the pair its session uses is not offered there. */
  modelMap?: Record<string, string>;
}

/** The crossing's deps for a child, given the parent whose registry lists it: its relay registration is that parent's. */
export type SelfTeleportDeps = Omit<TeleportDeps, 'registerRemote' | 'by' | 'requester'> & {
  registerFor?: (parentId: string) => RegisterRemote | undefined;
  /** Who asked for the crossing a wait runs: the parent's service, or the child's own (issue #398). */
  requester?: 'parent' | 'self';
};

function seconds(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${(ms / 1000).toFixed(1)} s`;
}

/**
 * Who a waiting request belongs to. One request has one waiter: the child's own
 * service arms a `self` request, and the parent's service a `parent` one, so a
 * child whose session reconnects during its parent's wait never arms a second
 * (issue #398).
 */
function askedBy(child: ChildRecord): 'self' | 'parent' {
  return child.teleportRequest?.by === 'parent' ? 'parent' : 'self';
}

/**
 * One wait at a time for one child. Cancelling while the child works aborts
 * the wait in the daemon that runs it; a wait a restarted daemon arms again
 * takes its place, so a stale one never acts on the same request.
 */
const waiting = new Map<string, AbortController>();

function beginWait(key: string): { controller: AbortController; done: () => void } {
  waiting.get(key)?.abort();
  const controller = new AbortController();
  waiting.set(key, controller);
  return {
    controller,
    done: () => {
      if (waiting.get(key) === controller) waiting.delete(key);
    },
  };
}

/** Abort the wait a daemon holds on a child, when its parent cancels the request (issue #398). */
export function stopWaiting(childId: string): boolean {
  const held = waiting.get(childId);
  if (!held) return false;
  held.abort();
  return true;
}

/**
 * A child teleports itself (issue #226). The request goes on the child's
 * record and the reply goes first; the daemon acts once the child's turn
 * ends, within the bound a self-restart waits under, because a teleport
 * never cuts a turn short and a child that asks is in the middle of one. The
 * crossing runs as the child's parent, and the notice says the child asked.
 */
export async function requestSelfTeleport(deps: SelfTeleportDeps, caller: CallerIdentity, request: SelfTeleportRequest, hooks: RestartHooks): Promise<string> {
  if (!caller.childId) throw new Error('agent_teleport needs a child, or a session Bellwether started as a child: this session sent no child id, so there is nothing to teleport. Name the child to teleport with child.');
  const found = childOfCaller(caller);
  if (!found) throw new Error(`agent_teleport was called for child ${caller.childId}, which no registry on this machine holds, and this machine holds no relay record that names its parent either, so the request has nowhere to go. Ask your parent with parent_report to teleport you. Nothing was recorded.`);
  const { parent, child } = found;
  const timeoutMs = hooks.deferTimeoutMs ?? RESTART_DEFER_MS;
  const reply = await recordTeleportRequest(deps, parent.id, child, request, { by: 'self', timeoutMs });
  hooks.defer?.(`teleport:${child.id}`, () => deferredTeleport({ ...deps, requester: 'self' }, parent.id, child.id, { ...request }, hooks));
  return reply;
}

/**
 * A parent teleports a child that is working (issue #398). The preflight runs
 * first, so the reply names what would stop the teleport now, and the request
 * goes on the child's record with the parent's service as its waiter. The
 * reply comes first, and the daemon acts once herdr reports the child's turn
 * over, within the same bound a self-teleport waits under. A second request
 * while one waits is refused, naming the wait and how to cancel it: tests and
 * `docs/teleporting.md` state that rule.
 */
export async function deferChildTeleport(deps: SelfTeleportDeps, parentId: string, child: ChildRecord, request: ParentTeleportRequest, hooks: RestartHooks): Promise<string> {
  const paneless = panelessRefusal(child, 'teleported');
  if (paneless) throw new Error(paneless);
  const timeoutMs = hooks.deferTimeoutMs ?? RESTART_DEFER_MS;
  const pending = child.teleportRequest;
  if (pending) {
    const state = pending.takenAt ? 'already took its turn, and the crossing carries it now' : `already waits until ${pending.wait?.until ?? 'its turn ends'}`;
    const way = pending.by === 'parent' ? `. Cancel it with agent_teleport child=${child.name} cancel=true, then ask again` : ', and only the child can withdraw its own ask';
    throw new TeleportRefusedError(child.name, request.machine ?? pending.machine, [`a teleport of ${child.name} to ${where(pending.machine)}, asked at ${pending.at}, ${state}${way}`]);
  }
  // What the preflight finds now, before the record says anything.
  const preflight = await teleportPreflight(deps, parentId, child, request);
  const reply = await recordTeleportRequest(deps, parentId, child, { ...request, ...preflight }, { by: 'parent', timeoutMs });
  hooks.defer?.(`teleport:${child.id}`, () => deferredTeleport({ ...deps, requester: 'parent' }, parentId, child.id, { ...request, acceptLoss: preflight.acceptLoss, ...(preflight.machine ? { machine: preflight.machine } : {}) }, hooks));
  return [
    `${child.name} is ${child.lastStatus}, so Bellwether teleports it to machine ${machineLabel(preflight.machine)}, directory ${preflight.cwd ?? '(its current directory)'}, once its turn ends, within ${seconds(timeoutMs)}.`,
    reply,
  ].join('\n');
}

/** What the preflight settled, which the deferred job runs again from the record. */
interface Preflight {
  machine: string;
  cwd?: string;
  acceptLoss?: boolean;
  closeAdopted?: boolean;
}

/**
 * Every refusal a crossing would make, run now and nothing carried: the same
 * function the crossing calls, so the checks a later release adds are run
 * here and again when the move fires (issue #398).
 */
async function teleportPreflight(deps: SelfTeleportDeps, parentId: string, child: ChildRecord, request: ParentTeleportRequest): Promise<Preflight> {
  const machine = namedTarget(request.machine) ?? pickTarget(await deps.knownHosts(), hostOf(child));
  const cwd = request.cwd?.trim() || child.cwd || undefined;
  let checked: CarryPreflight | undefined;
  const policy = teleportPolicyPrimed(deps);
  await carryChild(deps, parentId, { child: child.id, machine, ...(cwd ? { cwd } : {}), ...(request.kind ? { kind: request.kind } : {}), ...(request.reason ? { reason: request.reason } : {}), ...(request.modelMap ? { modelMap: request.modelMap } : {}), ...(request.closeAdopted ? { closeAdopted: true } : {}), acceptLoss: true, preflightOnly: true, deferTurn: true }, policy, (found) => {
    checked = found;
  });
  if (!checked) throw new TeleportRefusedError(child.name, machine, ['the preflight ended without checking the destination, so Bellwether did not record the request']);
  return { machine, ...(cwd ? { cwd } : {}), ...(request.acceptLoss ? { acceptLoss: true } : {}), ...(request.closeAdopted ? { closeAdopted: true } : {}) };
}

/** The destination a request names, or undefined so that `pickTarget` settles it. The saved machines are read only for a request that names none. */
function namedTarget(machine: string | undefined): string | undefined {
  const named = machine?.trim();
  if (!named) return undefined;
  return named === 'local' ? LOCAL_HOST : named;
}

/**
 * The parent's side of a teleport a child asked for from the machine it runs
 * on, which crossed the relay because that machine holds no record of it
 * (issue #226). The request goes on the child's record here, where the
 * parent's service waits for the child's turn to end on that machine's herdr
 * and then teleports it. The answer goes back to the child in the relay-ack.
 * A refusal throws, and its message is the answer.
 */
export async function acceptTeleportFromAfar(parentId: string, childId: string, request: SelfTeleportRequest, knownHosts: () => Promise<string[]>, timeoutMs = RESTART_DEFER_MS, resolveRemoteRoute?: FarRoute): Promise<string> {
  const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
  if (!child) throw new TeleportRefusedError(childId, request.machine ?? 'another machine', [`the daemon of parent ${parentId} holds no child ${childId}`]);
  return `The daemon of parent ${parentId}, which holds your record, took the request.\n${await recordTeleportRequest({ knownHosts, resolveRemoteRoute }, parentId, child, request, { by: 'self', timeoutMs })}`;
}

/**
 * Start the wait for a teleport the record asks for, in the service of the
 * parent whose registry lists the child. A request the child made for itself
 * is armed by the child's own service, unless the child runs on another
 * machine, whose daemon does not keep the record.
 */
export function armTeleportFor(deps: SelfTeleportDeps, parentId: string, childId: string, hooks: RestartHooks): boolean {
  const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
  const asked = child?.teleportRequest;
  // A crossing under way is recovered by the daemon that starts, never waited on again.
  if (!child || !asked || child.moving) return false;
  const by = askedBy(child);
  if (by === 'self' && hostOf(child) === LOCAL_HOST) return false;
  // The wait starts again with a full bound, so the record never shows the bound of a wait that ended with its daemon.
  updateChild(parentId, childId, (entry) => {
    teleportArmed(entry, { paneId: child.paneId, until: new Date(Date.now() + (hooks.deferTimeoutMs ?? RESTART_DEFER_MS)).toISOString() });
  });
  const request: ParentTeleportRequest = { ...(asked.reason ? { reason: asked.reason } : {}), acceptLoss: asked.acceptLoss === true, ...(asked.closeAdopted ? { closeAdopted: true } : {}), ...(asked.kind ? { kind: asked.kind } : {}), ...(asked.cwd ? { cwd: asked.cwd } : {}), ...(asked.machine ? { machine: asked.machine } : {}) };
  hooks.defer?.(`teleport:${childId}`, () => deferredTeleport({ ...deps, requester: by }, parentId, childId, request, hooks));
  return true;
}

/**
 * The whole of a request's reply, apart from the line the caller puts above
 * it: what happens, and what to do with it while it waits.
 */
async function recordTeleportRequest(deps: Pick<SelfTeleportDeps, 'knownHosts' | 'resolveRemoteRoute'>, parentId: string, child: ChildRecord, request: ParentTeleportRequest, options: { by: 'self' | 'parent'; timeoutMs: number }): Promise<string> {
  const target = namedTarget(request.machine) ?? pickTarget(await deps.knownHosts(), hostOf(child));
  const cwd = request.cwd?.trim() || child.cwd;
  // What the record alone refuses is refused now, so the child reads it in the reply rather than after its turn. The parent's
  // request has run the fuller preflight already, and the crossing runs every check again when it fires (issue #398).
  if (options.by === 'self') {
    const routeRefused = await routeOnTarget(deps, child, target, 'teleport');
    const early = teleportRefusals({ childName: child.name, harness: child.harness, status: 'idle', state: 'live', ...authorityFor(child, 'teleport', target), source: hostOf(child), target, hasSession: Boolean(child.session), ...(routeRefused ? { routeRefused } : {}) });
    if (early.length) throw new TeleportRefusedError(child.name, target, early);
  }
  let recorded = false;
  const now = Date.now();
  updateChild(parentId, child.id, (entry) => {
    recorded = teleportRequested(entry, { at: new Date(now).toISOString(), machine: target, ...(cwd ? { cwd } : {}), ...(request.reason ? { reason: request.reason } : {}), ...(request.closeAdopted ? { closeAdopted: true } : {}), ...(request.kind ? { kind: request.kind } : {}), ...(request.modelMap ? { modelMap: request.modelMap } : {}), by: options.by }, { until: new Date(now + options.timeoutMs).toISOString(), paneId: child.paneId });
  });
  const pending = readParent(parentId)?.children.find((entry) => entry.id === child.id)?.teleportRequest;
  if (!recorded) throw new TeleportRefusedError(child.name, target, [`a teleport to machine ${machineLabel(pending?.machine ?? target)} asked at ${pending?.at ?? 'an earlier time'} is already under way${pending?.wait ? `, and it waits until ${pending.wait.until}` : ''}, so this request was not recorded`]);
  if (options.by === 'parent') {
    return [
      `The preflight passed, and the request waits for herdr to report ${child.name}'s turn over. Bellwether then stops its session on ${where(hostOf(child))} and resumes it on ${machineLabel(target)} under the same child id, and its next input there is the notice that says where it came from.`,
      `If its turn has not ended within ${seconds(options.timeoutMs)}, nothing moves and you hear why. Cancel it before then with agent_teleport child=${child.name} cancel=true. The folder on the destination must be there already: Bellwether carries the conversation, never the worktree or the shell jobs.`,
    ].join('\n');
  }
  return [
    `${child.name} is teleported to machine ${machineLabel(target)}, directory ${cwd ?? '(its current directory)'}, once this turn ends, within ${seconds(options.timeoutMs)}. Bellwether then stops this session and resumes it there under the same child id, and your next input there is the notice that says where you came from.`,
    `Prepare the directory before your turn ends: Bellwether carries the conversation, never the worktree or the shell jobs. When the turn does not end within the bound, or the teleport is refused when it would run, nothing moves, and your record and bellwether doctor say why.`,
  ].join('\n');
}

/**
 * Cancel the teleport a parent asked for, while the child still works (issue
 * #398). The request leaves the record and the wait in this daemon ends, so
 * the turn's end moves nothing. A request the child made is the child's, and
 * a crossing that took its request has already stopped the child to carry it.
 */
export function cancelTeleport(parentId: string, child: ChildRecord): string {
  const asked = child.teleportRequest;
  if (!asked) throw new TeleportRefusedError(child.name, 'another machine', [`${child.name} has no teleport waiting, so there is nothing to cancel`]);
  if (asked.by !== 'parent') {
    throw new TeleportRefusedError(child.name, asked.machine, [`${child.name} asked Bellwether for this teleport itself, at ${asked.at}, so only the child can withdraw it. Send it a message with agent_send, or let the request run.`]);
  }
  let cancelled = false;
  updateChild(parentId, child.id, (entry) => {
    cancelled = teleportCancelled(entry);
  });
  if (!cancelled) {
    throw new TeleportRefusedError(child.name, asked.machine, [`${child.name} is already crossing to ${where(asked.machine)}, so the teleport can no longer be cancelled: Bellwether has stopped its session and is carrying it, or is putting it back`]);
  }
  stopWaiting(child.id);
  return `Cancelled the teleport of ${child.name} to ${where(asked.machine)}, asked at ${asked.at}. ${child.name} stays on ${where(hostOf(child))}, and nothing was copied.`;
}

/** The deferred half: wait for the child's turn to end, then teleport it as its parent. */
async function deferredTeleport(deps: SelfTeleportDeps, parentId: string, childId: string, request: ParentTeleportRequest, hooks: RestartHooks): Promise<void> {
  const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
  const asked = child?.teleportRequest;
  if (!child || !asked) return;
  // A crossing under way belongs to the daemon that runs it, or to the recovery that finishes it.
  if (child.moving) return;
  const by = askedBy(child);
  const madeItself = by === 'self';
  const timeoutMs = hooks.deferTimeoutMs ?? RESTART_DEFER_MS;
  const wait = beginWait(childId);
  const stall = (reason: string): void => {
    updateChild(parentId, childId, (entry) => {
      teleportStalled(entry, reason, child.paneId);
    });
    hooks.log?.(`${madeItself ? 'self-' : ''}teleport of ${child.name} (child ${childId}) did not run: ${reason}`);
  };
  try {
    if (!child.paneId) {
      stall(`${child.name} runs in no pane on ${where(hostOf(child))}, so there is no turn to wait for. Teleport a stopped child directly.`);
      return;
    }
    const client = await deps.clientFor(hostOf(child), child.paneHerdr);
    const onStatus = noteStatus((change) =>
      updateChild(parentId, childId, (entry) => {
        if (entry.teleportRequest?.wait) change(entry.teleportRequest.wait);
      }),
    );
    const how = await waitForTurnEnd(client, child.name, { paneId: child.paneId, ...(child.tabId ? { tabId: child.tabId } : {}) }, {
      timeoutMs,
      // The child is mid-turn when it asks, so only the turn after the ask counts. A parent asks about a child it saw working,
      // and a child herdr already reports idle has ended the turn the parent would wait for.
      freshOnly: madeItself,
      readAtDeadline: madeItself,
      signal: wait.controller.signal,
      onStatus,
      timeoutText: (status) => `${child.name} did not end its turn within ${seconds(timeoutMs)}${status !== 'unknown' ? `, and herdr last reported it ${status}` : ''}`,
    });
    if (how?.ended === 'gone') {
      stall(`the pane ${child.paneId} that ${child.name} ran in went away as the teleport waited, so nothing moved. Run agent_list to see where the child stands, then teleport it again.`);
      return;
    }
  } catch (error) {
    // A daemon that stops mid-wait leaves the request for its next start; a
    // parent who cancels ended the wait on purpose and hears the reply.
    if (hooks.signal?.aborted || wait.controller.signal.aborted) return;
    const status = readParent(parentId)?.children.find((entry) => entry.id === childId)?.teleportRequest?.wait?.status;
    const message = (error as Error).message;
    if (/ did not end its turn within /.test(message)) stall(`${message}, so nothing moved. Ask again once it is idle${madeItself ? ', or ask your parent to teleport you' : ''}.`);
    else stall(`the wait for ${child.name}'s turn to end failed, so nothing moved: ${message}`);
    return;
  } finally {
    wait.done();
  }
  const current = readParent(parentId)?.children.find((entry) => entry.id === childId);
  const askedNow = current?.teleportRequest;
  if (!askedNow) return;
  // herdr just reported the turn over. The watcher records that only after its
  // settle time, and the crossing refuses a child its record still calls
  // working, so the record takes the status the wait saw.
  updateChild(parentId, childId, (entry) => {
    const seen = entry.teleportRequest?.wait?.status;
    if (entry.lastStatus !== 'working' && entry.lastStatus !== 'blocked') return;
    statusSeen(entry, seen === 'done' ? 'done' : 'idle');
    statusChanged(entry, new Date().toISOString());
  });
  // The crossing takes the request, and no cancel reaches the child from here on.
  let taken = false;
  updateChild(parentId, childId, (entry) => {
    taken = teleportTaken(entry);
  });
  if (!taken) return;
  try {
    const { registerFor, ...rest } = deps;
    const registerRemote = registerFor?.(parentId);
    // The crossing answers the request on the record it ends, so this only reads
    // what it wrote: the entry the child now holds, and how its notice landed.
    const result = await teleportChild({ ...rest, ...(registerRemote ? { registerRemote } : {}), by: madeItself ? 'self' : parentId, requester: madeItself ? 'self' : 'parent' }, parentId, { child: childId, machine: askedNow.machine, ...(askedNow.cwd ? { cwd: askedNow.cwd } : {}), ...(askedNow.reason ? { reason: askedNow.reason } : {}), ...(request.kind ? { kind: request.kind } : {}), ...(askedNow.acceptLoss ? { acceptLoss: true } : {}), ...(askedNow.closeAdopted ? { closeAdopted: true } : {}), ...(askedNow.modelMap ? { modelMap: askedNow.modelMap } : {}) });
    if (!madeItself) {
      const paneNote = `${result.recordedModel ? ` ${result.recordedModel}` : ''}${result.closedPane ? ` ${closedPaneLine(result.child.name, result.closedPane)}` : ''}${result.claimDropped ? ` ${result.claimDropped}` : ''}`;
      const ran = result.notice.takenAt
        ? `The teleport of ${result.child.name} you asked for at ${askedNow.at} ran once its turn ended: ${teleportReply(result)[0]}${paneNote}`
        : `The teleport of ${result.child.name} you asked for at ${askedNow.at} ran once its turn ended, and Bellwether did not see it take the notice that it was teleported: ${(result.notice.undelivered ?? 'no reason was recorded').replace(/\.$/, '')}. The notice is never typed, and its session is offered it when it next connects.${paneNote}`;
      updateChild(parentId, childId, (entry) => {
        teleportTells(entry, ran, new Date().toISOString(), askedNow.at);
      });
    }
  } catch (error) {
    const reasons = error instanceof TeleportRefusedError ? error.reasons : [(error as Error).message];
    stall(`the teleport was refused when it would have run: ${reasons.join(' ')}`);
  }
}

/**
 * Arm again a teleport this session asked for itself and a stopped daemon
 * never ran: the request is on the child's record, and the session that
 * reconnects is the child's own, so its service starts the wait afresh. A
 * request the child's parent made belongs to the parent's service.
 */
export function armPendingTeleports(deps: SelfTeleportDeps, session: Pick<ParentRecord, 'childId' | 'paneId'>, hooks: RestartHooks): boolean {
  if (!session.childId) return false;
  const found = childOfCaller({ childId: session.childId });
  const asked = found?.child.teleportRequest;
  if (!found || !asked || found.child.moving) return false;
  if (askedBy(found.child) === 'parent') return false;
  const timeoutMs = hooks.deferTimeoutMs ?? RESTART_DEFER_MS;
  updateChild(found.parent.id, found.child.id, (entry) => {
    teleportArmed(entry, { until: new Date(Date.now() + timeoutMs).toISOString(), paneId: found.child.paneId });
  });
  hooks.defer?.(`teleport:${found.child.id}`, () => deferredTeleport({ ...deps, requester: 'self' }, found.parent.id, found.child.id, { ...(asked.reason ? { reason: asked.reason } : {}) }, hooks));
  return true;
}
