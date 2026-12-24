// A parent session's crossing to another machine (issues #235, #383).
//
// The order is model/ParentCrossing.tla's, and each step writes the fact the
// next one reads, so a daemon that stops part way leaves a state the model
// names. Each comment says which steps of the model it runs:
//
//   reach, ask, copy        CStart, CCopy       the destination writes and
//                                                 verifies the list
//   relay                   HRelay             the source writes a relay
//                                                 record for each child it lists
//   stop the session        (not modelled: the session follows the record)
//   release                 HRelease           the source marks its record
//                                                 released
//   take                    DTake              the destination's record is live
//   start the session       (not modelled)
//   tell                    DTell              each child machine learns where
//                                                 the tree is served
//   commit                  DCommit            the mark goes
//
// Failures roll back while the source still serves the tree (the model's
// Abandon) and leave a readable mark once it does not: the destination holds
// the verified list, and the source's tombstone names the machine that took it
// and what to run there.
import type { SessionConnections } from './running-session.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DAEMON_INSTANCE, verifyCopy } from './carry.ts';
import { readRelayRecord, saveRelayRecord } from './relay-records.ts';
import { agentKinds, harnessFor, harnessNamed } from './harnesses/index.ts';
import { LOCAL_HOST, hostOf, type ClientFor } from './machine.ts';
import type { EndpointFor } from './move-endpoint.ts';
import { pickTarget } from './move-plan.ts';
import { leftBehindLines } from './move-leftovers.ts';
import { processInfoOf } from './start-check.ts';
import { bellwetherHome, exitedDir, outboxPath, parentId as parentIdOf, registryPath, spoolPath } from './paths.ts';
import { peerBookPath } from './peers.ts';
import { holderIfWhole, requireSession, type SessionHolder } from './holder.ts';
import { childMachines, crossingReply, parentCrossRefusals, piPairRefusal, reachTargets, tellByHost, unreachableRefusal } from './parent-crossing-plan.ts';
import type { CrossingFar } from './parent-crossing-far.ts';
import { listAllParents, mutateParent, readParent, releaseParent, saveParent } from './registry.ts';
import { restartParent, waitForTurnEnd, type RestartHooks } from './restart.ts';
import { RESTART_DEFER_MS, parentTeleportAnswered, parentTeleportArmed, parentTeleportRequested, parentTeleportStalled, waitStatusSeen } from './requests.ts';
import { resolveTranscript } from './harnesses/index.ts';
import { relocated } from './incarnation.ts';
import type { MovableHarness } from './move-plan.ts';
import type { ChildRecord, CrossFile, CrossList, ParentRecord } from './types.ts';
import type { HarnessSession } from './resume.ts';

export interface ParentCrossDeps {
  clientFor: ClientFor;
  endpointFor: EndpointFor;
  /** The machines a request that names none can choose from. */
  knownHosts: () => Promise<string[]>;
  /** The far side, over SSH, or a test's stand-in. */
  far: CrossingFar;
  log?: (line: string) => void;
  /** The sessions connected to this daemon, for the check before a start (issue #1023). */
  connections?: SessionConnections | undefined;
}

export interface ParentCrossRequest {
  machine?: string;
  cwd?: string;
  reason?: string;
  /** Cross even though a background job or an uncommitted worktree here would stay behind, which the reply names again. */
  acceptLoss?: boolean;
}

export interface ParentCrossResult {
  parentId: string;
  from: string;
  to: string;
  paneId: string;
  bytes: number;
  files: number;
  told: string[];
  untold: string[];
}

/** A crossing refused before it changed anything. The message names why. */
export class ParentCrossRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParentCrossRefused';
  }
}

/**
 * The session value the harness reopens, in the form a crossing copies: a pi
 * session's file here, or a Claude Code session's id.
 */
function sessionOfParent(record: ParentRecord, held: SessionHolder): HarnessSession {
  const entry = harnessNamed(held.harness);
  const file = resolveTranscript(held.harness, held.session, record.cwd);
  // The harness's own entry says how a session file names the session it reopens.
  if (entry?.resume?.fromTranscript && file) return entry.resume.fromTranscript(file);
  if (!file) throw new ParentCrossRefused(`session ${record.id} names ${held.harness} session ${held.session}, and no file for it sits under this machine's state, so the copy has nothing to send. Nothing moved.`);
  return { kind: 'id', value: held.session };
}

/** The session a crossing moves. A workflow's record, or a session's that lacks its session, is refused before anything moves. */
function crossingSession(record: ParentRecord): SessionHolder {
  const holder = holderIfWhole(record);
  if (holder?.kind === 'workflow') throw new ParentCrossRefused(`record ${record.id} belongs to the workflow ${holder.workflowId}, which runs no session to move; a workflow stays on the machine that started it. Nothing moved.`);
  if (holder?.kind === 'schedule') throw new ParentCrossRefused(`record ${record.id} belongs to the scheduled job ${holder.scheduleId}, which runs no session to move. Nothing moved.`);
  if (!holder) throw new ParentCrossRefused(`session ${record.id} names no harness session, so there is nothing to move. Nothing moved.`);
  return holder;
}

/** This machine's name, as another machine's herdr knows it. */
function here(): string {
  return os.hostname();
}

function where(host: string): string {
  return host === LOCAL_HOST ? 'this machine' : `machine ${host}`;
}

function sha256(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** One file of the list, read from this machine's Bellwether home. */
function readFile(rel: string, role: CrossFile['role'], rewrite?: (data: Buffer) => Buffer): CrossFile {
  const file = path.join(bellwetherHome(), rel);
  let data: Buffer = Buffer.alloc(0);
  let mode = 0o644;
  try {
    data = rewrite ? rewrite(fs.readFileSync(file)) : fs.readFileSync(file);
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    // A spool, an outbox or a peer book that does not exist yet crosses as nothing: the destination writes nothing.
  }
  return { rel, role, mode, data: data.toString('base64'), bytes: data.length, sha256: sha256(data) };
}

/**
 * An archived child's file, with each host of this machine written as its name:
 * on the destination `local` names that machine, not the machine the child ran
 * on (issue #447).
 */
function archiveFile(rel: string, sourceHost: string): CrossFile {
  return readFile(rel, 'archive', (data) => {
    try {
      const kept = JSON.parse(data.toString('utf8')) as { child?: ChildRecord };
      if (kept.child?.host === LOCAL_HOST) relocated(kept.child, { host: sourceHost });
      return Buffer.from(`${JSON.stringify(kept)}\n`);
    } catch {
      return data;
    }
  });
}

/**
 * The list a crossing sends: the record, the spool of reports, the outbox of
 * events with its read flags, and the peer book of each child this parent
 * freed. The children's host `local` becomes this machine's name, because on
 * the destination it names that machine, not the destination.
 */
export function readCrossList(record: ParentRecord, sourceHost: string): CrossList {
  const slug = path.basename(registryPath(record.id), '.json');
  const files: CrossFile[] = [readFile(path.join('spool', `${slug}.jsonl`), 'spool'), readFile(path.join('outbox', `${slug}.json`), 'outbox')];
  for (const freed of record.freed ?? []) {
    const book = peerBookPath(freed.id);
    files.push(readFile(path.relative(bellwetherHome(), book), 'peer'));
  }
  // The children the prune archived wait on the destination too, so a resume by name still finds them there.
  let archived: string[];
  try {
    archived = fs.readdirSync(exitedDir(record.id));
  } catch {
    archived = [];
  }
  for (const name of archived.sort()) files.push(archiveFile(path.relative(bellwetherHome(), path.join(exitedDir(record.id), name)), sourceHost));
  // A child that runs on this machine crosses named as this machine, because
  // on the destination `local` means the destination, not here.
  const children = record.children.map((child) => {
    if (child.host !== LOCAL_HOST) return child;
    const moved = structuredClone(child);
    relocated(moved, { host: sourceHost });
    return moved;
  });
  return {
    schema: 1,
    parentId: record.id,
    record: { ...record, children },
    files,
    machines: childMachines({ ...record, children }),
  };
}

/** Write the mark a crossing keeps on whichever record is live. */
function mark(record: ParentRecord, change: Partial<NonNullable<ParentRecord['crossing']>>): void {
  mutateParent(record.id, (current) => {
    current.crossing = { stage: 'copied', from: current.host, at: new Date().toISOString(), daemon: DAEMON_INSTANCE, ...current.crossing, ...change };
  });
}

/** The state a record's mark says the crossing reached, as doctor reads it. */
export function crossingStageOf(record: ParentRecord): string | undefined {
  return record.crossing?.stage;
}

/** A relay record for each live child of this record that runs on this machine, so its reports wait here (the model's HRelay). */
export function relayLocalChildren(record: ParentRecord): void {
  for (const child of record.children) {
    if (child.exitedAt || hostOf(child) !== LOCAL_HOST) continue;
    const existing = readRelayRecord(child.id);
    saveRelayRecord({
      schema: existing?.schema ?? 1,
      childId: child.id,
      name: child.name,
      kind: child.kind,
      parentId: record.id,
      ...(child.cwd ? { cwd: child.cwd } : {}),
      registeredAt: existing?.registeredAt ?? new Date().toISOString(),
      ...(child.paneId ? { paneId: child.paneId } : {}),
    });
  }
}

/** Put the files a list carries where this machine's daemon reads them. A report this machine already spooled stays after the carried ones. */
export function landCrossFiles(list: CrossList): void {
  const parentId = list.parentId;
  for (const file of list.files) {
    const target = file.role === 'spool' ? spoolPath(parentId) : file.role === 'outbox' ? outboxPath(parentId) : file.role === 'archive' ? path.join(exitedDir(parentId), path.basename(file.rel)) : path.join(bellwetherHome(), 'peers', path.basename(file.rel));
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    let data = Buffer.from(file.data, 'base64');
    if (file.role === 'spool' && fs.existsSync(target)) data = Buffer.concat([data, fs.readFileSync(target)]);
    if (file.role === 'outbox' && !data.length) continue;
    fs.writeFileSync(target, data, { mode: file.mode });
  }
}

/**
 * Move a parent session to another machine under the same session id. The
 * source runs every step: it holds the record, and it dials the destination
 * once for the list and once for the take, as it dials a child's machine.
 */
export async function crossParent(deps: ParentCrossDeps, parentId: string, request: ParentCrossRequest): Promise<ParentCrossResult> {
  const record = readParent(parentId);
  if (!record) throw new ParentCrossRefused(`No Bellwether registry for ${parentId}, so there is nothing to move.`);
  const source = LOCAL_HOST;
  const target = request.machine?.trim() ? request.machine.trim() : pickTarget(await deps.knownHosts(), source);
  const targetHost = target === LOCAL_HOST ? here() : target;
  const cwd = request.cwd?.trim() || record.cwd;
  if (target === LOCAL_HOST) throw new ParentCrossRefused(`session ${record.id} already runs on this machine. Name another machine to move it to.`);
  const held = crossingSession(record);
  const named = harnessNamed(held.harness);
  if (!named?.movable) {
    const movable = agentKinds().filter((kind) => harnessFor(kind)?.movable).join(', ');
    throw new ParentCrossRefused(`session ${record.id} runs ${held.harness}, and a session crosses only as ${movable}, so nothing moved and this session keeps running here.`);
  }
  const harness = named.harness as MovableHarness;
  const entry = harnessFor(named.kind);
  const bisected = sessionOfParent(record, held);

  // 1. The reach check, before anything is copied. A machine that runs a child
  // of this session and that the destination cannot contact ends the whole
  // move, and the refusal names it (the model's CStart guard).
  const remoteChildren = reachTargets(record, LOCAL_HOST).filter((host) => host !== LOCAL_HOST);
  let reach: Awaited<ReturnType<CrossingFar['reach']>>;
  try {
    reach = await deps.far.reach(targetHost, [...new Set(remoteChildren)], bisected.value);
  } catch (error) {
    throw new ParentCrossRefused(`Bellwether could not ask machine ${targetHost} which machines it can contact, so nothing moved and this session keeps running here: ${(error as Error).message}`);
  }
  const byName = unreachableRefusal(targetHost, reach.unreachable);
  if (byName) throw new ParentCrossRefused(byName);
  if (reach.running) {
    throw new ParentCrossRefused(`session ${record.id} already runs on machine ${targetHost} in pane ${reach.running}, so Bellwether moved nothing: a second copy would share its session. Close that pane there, or restart it there with bellwether restart ${record.id}. Nothing moved.`);
  }

  // 2. The destination must be able to run the harness in that folder.
  const targetEnd = deps.endpointFor(targetHost);
  let probe: Awaited<ReturnType<typeof targetEnd.probe>>;
  try {
    probe = await targetEnd.probe({ harnesses: [harness], cwd, piModels: entry?.chosenBy === 'pair' });
  } catch (error) {
    throw new ParentCrossRefused(`Bellwether could not read machine ${targetHost}, so nothing moved: ${(error as Error).message}`);
  }
  const harnessThere = probe.harnesses[harness];
  const targetGap = !probe.cwd?.exists
    ? `folder ${cwd} does not exist on machine ${targetHost}, so the session has nowhere to resume there. Create it, then ask again. Nothing moved.`
    : !harnessThere
      ? `machine ${targetHost} has no ${harness}, so the session cannot resume there. Install it, then ask again. Nothing moved.`
      : undefined;
  const refusals = parentCrossRefusals({ parentId, record, target: targetHost, cwd, ...(targetGap ? { targetRefused: targetGap } : {}) });
  if (refusals.length) throw new ParentCrossRefused(refusals.join(' '));

  const sourceEnd = deps.endpointFor(LOCAL_HOST);
  const sourceHost = here();
  // What a crossing would leave behind here: a background job ends with the
  // pane this crossing closes, and a worktree's work stays on this machine.
  const client = await deps.clientFor(LOCAL_HOST);
  let pane: ReturnType<typeof processInfoOf>;
  try {
    pane = record.paneId ? processInfoOf(await client.request('pane.process_info', { pane_id: record.paneId })) : undefined;
  } catch {
    pane = undefined;
  }
  let leftBehind: string[] = [];
  try {
    const sourceProbe = await sourceEnd.probe({
      harnesses: [harness],
      leftBehind: { childId: record.childId ?? parentId, harness, session: bisected.value, ...(record.cwd ? { cwd: record.cwd } : {}), ...(pane ? { pane } : {}), others: [] },
    });
    leftBehind = leftBehindLines(record.label ?? record.id, where(LOCAL_HOST), sourceProbe.leftBehind, sourceProbe.bellwether);
  } catch (error) {
    leftBehind = [`Bellwether could not read this session's machine for the work a crossing would leave behind: ${(error as Error).message}. Nothing moved.`];
  }
  if (leftBehind.length && !request.acceptLoss) throw new ParentCrossRefused(leftBehind.join(' '));
  const askedAt = new Date().toISOString();
  const log = deps.log ?? (() => {});
  let stage = 'checked';
  const written = new Map<string, { path: string; created: boolean }>();
  const settle = (): { childId: string; files: { path: string; created: boolean }[] } => ({ childId: parentId, files: [...written.values()] });
  let sessionFile = '';
  let bytes = 0;

  // 3. Copy the session and verify every byte, while this session still runs here.
  let bundle: Awaited<ReturnType<typeof sourceEnd.exportSession>>;
  try {
    bundle = await sourceEnd.exportSession({ harness, session: bisected.value, cwd: record.cwd });
  } catch (error) {
    throw new ParentCrossRefused(`Bellwether could not read this session's conversation on ${where(LOCAL_HOST)}: ${(error as Error).message}. Nothing moved.`);
  }
  // A pi session resumes on a provider and model the destination must offer.
  const pairRefused = entry?.chosenBy === 'pair'
    ? piPairRefusal(bundle.piModel, { models: probe.piModels, ...(probe.piModelsError ? { error: probe.piModelsError } : {}), file: probe.piModelsFile, where: `machine ${targetHost}` })
    : undefined;
  if (pairRefused) throw new ParentCrossRefused(pairRefused);
  mutateParent(parentId, (current) => {
    current.crossing = { stage: 'checked', from: sourceHost, at: askedAt, daemon: DAEMON_INSTANCE };
  });
  try {
    const prepared = bundle.files.map((file) => {
      const raw = Buffer.from(file.data, 'base64');
      const data = file.rel === bundle.fileName ? Buffer.from(raw) : raw;
      return { rel: file.rel, data, bytes: data.length, sha256: sha256(data) };
    });
    let result: Awaited<ReturnType<typeof targetEnd.importSession>>;
    try {
      result = await targetEnd.importSession({ harness, childId: parentId, cwd, fileName: bundle.fileName, files: prepared.map((file) => ({ rel: file.rel, data: file.data.toString('base64') })) });
    } catch (error) {
      throw new ParentCrossRefused(`the copy to machine ${targetHost} failed: ${(error as Error).message}. Nothing moved, and this session still runs here.`);
    }
    for (const file of result.files) written.set(file.path, { path: file.path, created: written.get(file.path)?.created ?? file.created });
    verifyCopy(prepared, result, targetHost);
    sessionFile = result.sessionFile;
    bytes = prepared.reduce((sum, file) => sum + file.bytes, 0);
    stage = 'copied';
  } catch (error) {
    await targetEnd.discard(settle()).catch(() => undefined);
    mutateParent(parentId, (current) => {
      delete current.crossing;
    });
    throw new ParentCrossRefused(`${(error as Error).message}`);
  }

  // 4. The destination writes the list and verifies it. From here it can take
  // the tree without this machine (the model's CStart, CCopy).
  const list = readCrossList(readParent(parentId) ?? record, sourceHost);
  let copyAnswer: { digest: string; bytes: number };
  try {
    copyAnswer = await deps.far.copy(targetHost, list);
    const sent = list.files.reduce((sum, file) => sum + file.sha256, '');
    const digest = sha256(Buffer.from(`${list.parentId}\n${requireSession(list.record, 'A crossing list').session}\n${sent}`));
    if (copyAnswer.digest !== digest) throw new Error(`machine ${targetHost} read back a list with digest ${copyAnswer.digest}, where ${digest} was sent, so the copy is not the one Bellwether made`);
    stage = 'copied';
    mark(record, { stage: 'copied', from: sourceHost, machines: list.machines });
  } catch (error) {
    await deps.far.abandon(targetHost, parentId).catch(() => undefined);
    await targetEnd.discard(settle()).catch(() => undefined);
    mutateParent(parentId, (current) => {
      delete current.crossing;
    });
    throw new ParentCrossRefused(`Bellwether could not give machine ${targetHost} the list, so nothing moved and this session still runs here: ${(error as Error).message}`);
  }

  // 5. Each child this machine holds gets a relay record, so its reports wait
  // here for the destination to collect (the model's HRelay).
  relayLocalChildren(readParent(parentId) ?? record);
  stage = 'relayed';

  // 6. Stop this session, so it never runs on two machines. The record still
  // serves it here, so a failure from this point to the release is undone by
  // resuming the session where it was (the model's Abandon).
  let stopped = false;
  try {
    if (record.paneId) await client.paneClose(record.paneId).catch((error: unknown) => {
      throw new Error(`its pane ${record.paneId} could not be closed: ${(error as Error).message}`);
    });
    stopped = true;
    stage = 'stopped';
    // The harness may write its last lines as it exits, so read the session once more.
    const after = await sourceEnd.exportSession({ harness, session: bisected.value, cwd: record.cwd });
    if (after.files.length && (after.files.length !== bundle.files.length || after.files.some((file, index) => file.data !== bundle.files[index]?.data || file.rel !== bundle.files[index]?.rel))) {
      const prepared = after.files.map((file) => {
        const data = Buffer.from(file.data, 'base64');
        return { rel: file.rel, data, bytes: data.length, sha256: sha256(data) };
      });
      const result = await targetEnd.importSession({ harness, childId: parentId, cwd, fileName: after.fileName, files: prepared.map((file) => ({ rel: file.rel, data: file.data.toString('base64') })) });
      for (const file of result.files) written.set(file.path, { path: file.path, created: written.get(file.path)?.created ?? file.created });
      verifyCopy(prepared, result, targetHost);
      sessionFile = result.sessionFile;
      bytes = prepared.reduce((sum, file) => sum + file.bytes, 0);
    }
  } catch (error) {
    // Nothing is released yet, so this session comes back where it was.
    let stays = '';
    if (stopped) {
      await restartParent(client, parentId, { connections: deps.connections }, { paneGone: true, justClosed: true, closedPane: record.paneId, tellsSession: true, ...(record.label ? { label: record.label } : {}) }).catch((fault: unknown) => {
        stays = ` Bellwether closed the session's pane, and starting the session again here failed: ${(fault as Error).message.replace(/\.$/, '')}. Once the cause is gone, \`bellwether resume ${record.id}\` starts it here.`;
        log(`parent crossing: ${record.id} stopped, and starting it again here failed: ${(fault as Error).message}`);
      });
    }
    mutateParent(parentId, (current) => {
      delete current.crossing;
    });
    await targetEnd.discard(settle()).catch(() => undefined);
    await deps.far.abandon(targetHost, parentId).catch(() => undefined);
    throw new ParentCrossRefused(`${(error as Error).message}. Nothing was released: this session keeps its record here.${stays}`);
  }

  // 7. Release this machine's record (the model's HRelease). From here the
  // destination owns the tree, and this record is a tombstone.
  releaseParent(parentId, { to: targetHost, at: new Date().toISOString() });
  stage = 'released';

  // 8. The destination takes the record, starts the session, tells each child
  // machine and commits (the model's DTake, DTell, DCommit).
  try {
    const taken = await deps.far.take(targetHost, parentId);
    const doneAt = new Date().toISOString();
    log(`parent crossing: ${record.id} moved from ${where(LOCAL_HOST)} to machine ${targetHost}, pane ${taken.paneId}${taken.untold.length ? `, not told: ${taken.untold.join(', ')}` : ''}`);
    return { parentId, from: sourceHost, to: targetHost, paneId: taken.paneId, bytes, files: written.size, told: taken.told, untold: taken.untold };
  } catch (error) {
    // The list is on the destination and this record is released: the
    // crossing cannot be undone from here, so it says what state it is in.
    const failure = {
      at: new Date().toISOString(),
      from: sourceHost,
      to: targetHost,
      stage,
      error: (error as Error).message,
      sourceFile: bundle.sourceFile,
      reopen: `bellwether resume ${parentId}`,
    };
    mutateParent(parentId, (current) => {
      current.parentCrossingFailed = failure;
    });
    throw new ParentCrossRefused(`This session's record moved to machine ${targetHost}, and that machine could not take it up: ${(error as Error).message}. Its verified list and this session's conversation are there. Run \`bellwether resume ${parentId}\` on machine ${targetHost} to start it and finish the crossing; \`bellwether doctor\` on this machine prints this line until it runs.`);
  }
}

/**
 * The destination's half, at its daemon: write the list the source sent, then
 * verify it against the bytes and checksums that came with it (the model's
 * CCopy). Nothing here serves the tree yet.
 */
export function writeCrossList(list: CrossList): { digest: string; bytes: number } {
  const dir = crossingDir(list.parentId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let bytes = 0;
  for (const file of list.files) {
    // An archive file stages under a name of its own, so a child id can never overwrite a spool, an outbox or a peer book.
    const target = path.join(dir, file.role === 'archive' ? `archive-${path.basename(file.rel)}` : path.basename(file.rel));
    const data = Buffer.from(file.data, 'base64');
    fs.writeFileSync(target, data, { mode: file.mode });
    const back = fs.readFileSync(target);
    if (back.length !== file.bytes || sha256(back) !== file.sha256) throw new Error(`the copy of ${file.rel} on this machine reads back as ${back.length} bytes, where ${file.bytes} bytes with sha256 ${file.sha256} were sent`);
    bytes += back.length;
  }
  const staged: CrossList = { ...list, record: { ...list.record } };
  fs.writeFileSync(path.join(dir, 'list.json'), `${JSON.stringify(staged, null, 2)}\n`, { mode: 0o600 });
  const sent = list.files.reduce((sum, file) => sum + file.sha256, '');
  return { digest: sha256(Buffer.from(`${list.parentId}\n${requireSession(list.record, 'A crossing list').session}\n${sent}`)), bytes };
}

/** The staged list a destination holds, or undefined. */
export function readStagedCross(parentId: string): CrossList | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(crossingDir(parentId), 'list.json'), 'utf8')) as CrossList;
  } catch {
    return undefined;
  }
}

export function crossingDir(parentId: string): string {
  return path.join(bellwetherHome(), 'crossings', parentIdOf('crossing', parentId));
}

/** Drop a staged list the destination will not take (the model's Abandon). */
export function dropStagedCross(parentId: string): void {
  fs.rmSync(crossingDir(parentId), { recursive: true, force: true });
}

/**
 * The destination takes the tree: its record becomes the live one, the staged
 * files land in this machine's home, the session starts in a new tab, each
 * child machine is told, and the mark goes (the model's DTake, DTell,
 * DCommit). A failure after the record is written leaves the mark, so the next
 * daemon finishes it and doctor prints it.
 */
export async function takeParentCross(deps: ParentCrossDeps, parentId: string): Promise<Omit<ParentCrossResult, 'from' | 'bytes' | 'files'>> {
  const list = readStagedCross(parentId);
  if (!list) throw new Error(`machine ${here()} holds no staged list for session ${parentId}, so nothing was taken. Its source's crossing names this machine; ask it to send the list again.`);
  const host = here();
  const record: ParentRecord = {
    ...list.record,
    id: parentId,
    host,
    machineId: undefined,
    paneId: undefined,
    workspaceId: undefined,
    // It names a pane of the machine the session left, and the start here would ask this machine's herdr about it.
    restartFailed: undefined,
    crossing: { stage: 'taken', from: list.record.host, at: new Date().toISOString(), daemon: DAEMON_INSTANCE, machines: list.machines },
    movedFrom: { host: list.record.host, ...(list.record.machineId ? { machineId: list.record.machineId } : {}), at: new Date().toISOString() },
    updatedAt: new Date().toISOString(),
  };
  delete record.releasedAt;
  delete record.releasedTo;
  delete record.parentCrossingFailed;
  // The staged files land where this machine's daemon reads them.
  landCrossFiles(list);
  saveParent(record);
  // The session resumes here, from the copy the source verified.
  const client = await deps.clientFor(LOCAL_HOST);
  let paneId: string;
  try {
    const outcome = await restartParent(client, parentId, { connections: deps.connections }, { paneGone: true, tellsSession: true, ...(record.label ? { label: record.label } : {}) });
    paneId = outcome.newPane;
    // The pane and workspace stay for the session's own hello to write, which is the one writer of both.
    mutateParent(parentId, (current) => {
      if (current.crossing) current.crossing.stage = 'started';
    });
  } catch (error) {
    mutateParent(parentId, (current) => {
      current.parentCrossingFailed = { at: new Date().toISOString(), from: list.record.host, to: host, stage: 'taken', error: (error as Error).message, reopen: `bellwether resume ${parentId}` };
    });
    throw new Error(`this machine holds session ${parentId}'s record and its verified conversation, and could not start it: ${(error as Error).message}. Run \`bellwether resume ${parentId}\` here to start it and finish the crossing.`);
  }
  const { told, untold } = await tellMachines(deps, parentId, host);
  return { parentId, to: host, paneId, told, untold };
}

/** Tell each child machine which machine serves the tree now, and commit once all were told (DTell, DCommit). */
export async function tellMachines(deps: Pick<ParentCrossDeps, 'far' | 'log'>, parentId: string, host: string): Promise<{ told: string[]; untold: string[] }> {
  const record = readParent(parentId);
  const machines = record?.crossing?.machines ?? [];
  const told: string[] = [];
  const untold: string[] = [];
  for (const machine of machines) {
    if (machine.host === host) continue;
    try {
      await deps.far.tell(machine.host, parentId, { host, ...(record?.machineId ? { machineId: record.machineId } : {}) }, machine.ids);
      told.push(machine.host);
    } catch (error) {
      untold.push(machine.host);
      deps.log?.(`parent crossing: machine ${machine.host} was not told that ${parentId} is served from ${host}: ${(error as Error).message}`);
    }
  }
  if (!untold.length) {
    mutateParent(parentId, (current) => {
      delete current.crossing;
      delete current.parentCrossingFailed;
    });
    // With the crossing committed, the staged list has served its purpose.
    dropStagedCross(parentId);
  } else {
    mutateParent(parentId, (current) => {
      current.parentCrossingFailed = { at: new Date().toISOString(), from: current.crossing?.from ?? 'another machine', to: host, stage: 'started', error: `machine ${untold.join(', ')} could not be told where the tree is served`, reopen: 'Bellwether retries on the next daemon start' };
    });
  }
  return { told, untold };
}

/**
 * Finish a crossing this machine's record still marks, at the start of its
 * service: the session is here, and the tells and the commit that a stopped
 * daemon left are run again. Idempotent, so a second daemon repeats nothing it
 * can see was done.
 */
export async function finishParentCrossing(deps: ParentCrossDeps, record: ParentRecord): Promise<void> {
  if (!record.crossing || record.releasedAt) return;
  const { told, untold } = await tellMachines(deps, record.id, here());
  deps.log?.(`parent crossing: finished ${record.id} at start, told ${told.length} machine(s)${untold.length ? `, could not tell ${untold.join(', ')}` : ''}`);
}

/**
 * Undo a crossing this machine stopped part of the way through: its record
 * still serves the tree and the destination holds a staged list it will not
 * take. The model's Abandon.
 */
export async function abandonParentCrossing(deps: ParentCrossDeps, record: ParentRecord): Promise<void> {
  const mark = record.crossing;
  if (!mark || record.releasedAt) return;
  const target = (mark as { to?: string }).to;
  if (target) await deps.far.abandon(target, record.id).catch((error: unknown) => deps.log?.(`parent crossing: ${record.id} kept a staged list on machine ${target}: ${(error as Error).message}`));
  mutateParent(record.id, (current) => {
    delete current.crossing;
  });
  deps.log?.(`parent crossing: undid the crossing of ${record.id} that a stopped daemon left before the release`);
}

// ---- the session's own request: the crossing runs once its turn ends ----

export interface ParentTeleportDeps extends ParentCrossDeps {
  /** The service's hooks: the bound, the abort signal and the deferral queue. */
  restart: RestartHooks;
}

/**
 * A parent session teleports itself: the request goes on its record, the
 * reply goes first, and the crossing runs once the turn ends, because a
 * crossing stops the very pane this call came from (the child's self-teleport
 * has the same shape, issue #226). A daemon that stops before the turn ends
 * arms the request again at its next start.
 */
export async function requestParentTeleport(deps: ParentTeleportDeps, parentId: string, request: ParentCrossRequest): Promise<string> {
  const record = readParent(parentId);
  if (!record) throw new ParentCrossRefused(`No Bellwether registry for ${parentId}, so there is nothing to teleport.`);
  const target = request.machine?.trim() ? request.machine.trim() : pickTarget(await deps.knownHosts(), LOCAL_HOST);
  const targetHost = target === LOCAL_HOST ? here() : target;
  const cwd = request.cwd?.trim() || record.cwd;
  const early = parentCrossRefusals({ parentId, record, target: targetHost, cwd });
  if (record.paneId === undefined) early.push(`session ${record.id} is in no herdr pane this daemon can watch, so it cannot tell when its turn ends. Nothing moved.`);
  if (early.length) throw new ParentCrossRefused(early.join(' '));
  const timeoutMs = deps.restart.deferTimeoutMs ?? RESTART_DEFER_MS;
  const now = Date.now();
  let recorded = false;
  mutateParent(parentId, (current) => {
    recorded = parentTeleportRequested(current, { at: new Date(now).toISOString(), machine: targetHost, ...(cwd ? { cwd } : {}), ...(request.reason ? { reason: request.reason } : {}), ...(request.acceptLoss ? { acceptLoss: true } : {}) }, { until: new Date(now + timeoutMs).toISOString(), paneId: record.paneId as string });
  });
  const pending = readParent(parentId)?.teleportRequest;
  if (!recorded) throw new ParentCrossRefused(`a teleport asked at ${pending?.at ?? 'an earlier time'} is already under way${pending?.wait ? `, and it waits until ${pending.wait.until}` : ''}, so this request was not recorded. Nothing moved.`);
  deps.restart.defer?.(`parent-teleport:${parentId}`, () => deferredParentTeleport(deps, parentId, request));
  return crossingReply(record, targetHost, cwd, timeoutMs);
}

/** The deferred half: wait for the turn to end, then cross. */
async function deferredParentTeleport(deps: ParentTeleportDeps, parentId: string, request: ParentCrossRequest): Promise<void> {
  const record = readParent(parentId);
  const asked = record?.teleportRequest;
  if (!record || !asked) return;
  const timeoutMs = deps.restart.deferTimeoutMs ?? RESTART_DEFER_MS;
  const stall = (reason: string): void => {
    mutateParent(parentId, (current) => {
      parentTeleportStalled(current, reason, record.paneId);
    });
    deps.log?.(`parent teleport of ${record.id} did not run: ${reason}`);
  };
  try {
    const client = await deps.clientFor(LOCAL_HOST);
    const onStatus = (status: string): void => {
      mutateParent(parentId, (current) => {
        if (current.teleportRequest?.wait) waitStatusSeen(current.teleportRequest.wait, status);
      });
    };
    await waitForTurnEnd(client, record.id, { paneId: record.paneId as string }, { timeoutMs, freshOnly: true, readAtDeadline: true, ...(deps.restart.signal ? { signal: deps.restart.signal } : {}), onStatus });
  } catch (error) {
    if (deps.restart.signal?.aborted) return;
    const message = (error as Error).message;
    stall(/ wait; /.test(message) ? `this session did not end its turn within ${(timeoutMs / 60_000).toFixed(0)} min, so nothing moved. Ask again once it is idle.` : `the wait for this turn to end failed, so nothing moved: ${message}`);
    return;
  }
  try {
    const result = await crossParent(deps, parentId, request);
    mutateParent(parentId, (current) => {
      parentTeleportAnswered(current);
    });
    deps.log?.(`parent teleport: ${parentId} moved to machine ${result.to}, pane ${result.paneId}`);
  } catch (error) {
    stall((error as Error).message);
  }
}

/** Arm a request a stopped daemon left: the crossing runs once this turn ends, if one is still going. */
export function armParentTeleport(deps: ParentTeleportDeps, record: ParentRecord): boolean {
  const asked = record.teleportRequest;
  if (!asked) return false;
  const timeoutMs = deps.restart.deferTimeoutMs ?? RESTART_DEFER_MS;
  mutateParent(record.id, (current) => {
    parentTeleportArmed(current, { until: new Date(Date.now() + timeoutMs).toISOString(), paneId: record.paneId ?? '' });
  });
  deps.restart.defer?.(`parent-teleport:${record.id}`, () => deferredParentTeleport(deps, record.id, { ...(asked.machine ? { machine: asked.machine } : {}), ...(asked.cwd ? { cwd: asked.cwd } : {}), ...(asked.reason ? { reason: asked.reason } : {}), ...(asked.acceptLoss ? { acceptLoss: true } : {}) }));
  return true;
}

// ---- the edges: what a person reads about a crossing that finished or stopped ----

/** The doctor lines a tombstone earns: an info line for a finished crossing, and a fail line for one that stopped. */
export function movedSessionLines(records: readonly ParentRecord[] = listAllParents()): { line: string; failed: boolean }[] {
  const lines: { line: string; failed: boolean }[] = [];
  for (const record of records) {
    if (!record.releasedAt) continue;
    const when = record.releasedAt;
    const failed = record.parentCrossingFailed;
    if (failed) {
      lines.push({ line: `fail  moved: session ${record.id} left this machine for machine ${failed.to} at ${when}, and that machine could not finish: ${failed.error}. Run \`bellwether resume ${record.id}\` there; this line goes once it runs.`, failed: true });
      continue;
    }
    lines.push({ line: `info  moved: session ${record.id} runs on machine ${record.releasedTo ?? 'another machine'} since ${when}. Its children still report here, and this machine relays them.`, failed: false });
  }
  return lines;
}

/**
 * The notice a session reads when it comes back on another machine: where it
 * came from, what did not cross, and where its children report. Sent once, as
 * its first input after the crossing, and the record keeps the time so a
 * restarted daemon sends nothing twice.
 */
export function movedNotice(record: ParentRecord): string | undefined {
  const from = record.movedFrom;
  if (!from || record.movedNoticeAt) return undefined;
  return [
    `Bellwether moved this session from machine ${from.host} to machine ${record.host}, at the operator's request, and its registry came with it. Its children still run where they were, and each of those machines now reports to this one.`,
    `What did not cross: the worktree and anything its shell was running. Its conversation is here, and its children are listed by agent_list.`,
  ].join('\n');
}
