// The child list of a child that crosses to another machine (issue #817).
//
// A child that spawned its own children holds a registry record on the machine
// it runs on, under the same id wherever it runs. agent_teleport and
// agent_move carry its conversation, so this carries that record too, with the
// steps of a parent session's crossing (parent-crossing.ts) less the session's
// start, which the carry makes:
//
//   inspect   both machines answer before anything moves: the source says
//             whether there is a list, and the destination says whether it can
//             contact each machine that runs a child on it
//   hand      the source writes a relay record for each child it runs, marks
//             its record released and returns the list
//   join      the destination verifies the list, serves it, tells every child
//             machine and commits
//
// The order keeps one machine serving the list at a time: model/ParentCrossing.tla
// releases at the source before the destination takes. A join that fails gives
// the list back with drop and restore, and the carry rolls the child back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ownPaneFields, ownPaneHerdr } from './herdr-link.ts';
import { LOCAL_HOST, hostOf, resolveMachine, type MachineResolver } from './machine.ts';
import { childMachines } from './parent-crossing-plan.ts';
import type { CrossingFar } from './parent-crossing-far.ts';
import { dropStagedCross, landCrossFiles, readCrossList, readStagedCross, relayLocalChildren, tellMachines, writeCrossList } from './parent-crossing.ts';
import { ownRecordsOf } from './free.ts';
import { relocated } from './incarnation.ts';
import { listAllParents, mutateParent, readParent, releaseParent, saveParent } from './registry.ts';
import { listForwards, removeForward, removeRelayRecord } from './relay-records.ts';
import { acceptLocalReport } from './report.ts';
import { exitedDir } from './paths.ts';
import { runRemoteBellwether } from './ssh.ts';
import type { CrossList, ParentRecord } from './types.ts';

/** One child on a list that moves, as the source names its machine. */
export interface TreeChild {
  id: string;
  name: string;
  /** The machine it runs on, or `local` for the machine that answers. */
  host: string;
}

export type TreeRequest =
  | { op: 'inspect'; childId: string; session?: string; reach?: string[] }
  | { op: 'hand'; childId: string; session?: string; to: string; as: string }
  | { op: 'restore'; childId: string; to: string }
  | { op: 'join'; list: CrossList; self: string[] }
  | { op: 'drop'; childId: string; to: string };

export interface TreeAnswer {
  /** The record that holds the child's own list, when it holds one. */
  parentId?: string;
  children?: TreeChild[];
  /** The machines of `reach` this one cannot contact. */
  unreachable?: string[];
  list?: CrossList;
  /** The ids of the children that now run on this machine under the record it took. */
  local?: string[];
  untold?: string[];
}

export interface TreeDeps {
  far: CrossingFar;
  resolve?: MachineResolver;
  log?: (line: string) => void;
}

function carries(record: ParentRecord): boolean {
  if (record.children.length || record.freed?.length) return true;
  try {
    return fs.readdirSync(exitedDir(record.id)).length > 0;
  } catch {
    return false;
  }
}

/** The record the child's own session keeps here, when it lists anything to carry. */
function treeOf(childId: string, session: string | undefined): ParentRecord | undefined {
  return ownRecordsOf(session, [childId]).filter(carries)[0];
}

/** A record an earlier `hand` to the same machine released, so a retry reads the same list. */
function handedTo(childId: string, to: string): ParentRecord | undefined {
  return listAllParents().find((record) => record.childId === childId && record.releasedAt && record.releasedTo === to);
}

async function cannotContact(hosts: string[], resolve: MachineResolver): Promise<string[]> {
  const unreachable: string[] = [];
  for (const host of hosts) {
    try {
      const profile = await resolve(host);
      const result = await runRemoteBellwether(profile.target, ['help'], { timeoutMs: 15_000 });
      if (result.code !== 0 || !result.stdout.includes('Usage: bellwether')) unreachable.push(host);
    } catch {
      unreachable.push(host);
    }
  }
  return unreachable;
}

/** The destination's half of a hand-over, after the source released: verify, serve, tell, commit. */
async function join(deps: TreeDeps, list: CrossList, self: string[]): Promise<TreeAnswer> {
  const parentId = list.parentId;
  writeCrossList(list);
  const staged = readStagedCross(parentId) ?? list;
  // The session may have said hello here already, and kept its own pane and herdr on a fresh record.
  const existing = readParent(parentId);
  const live = existing && !existing.releasedAt ? existing : undefined;
  const carried = new Set(staged.record.children.map((child) => child.id));
  const local: string[] = [];
  const children = staged.record.children.map((child) => {
    // A second join, after a daemon stopped, keeps what this machine wrote on the child since the first.
    const kept = live?.children.find((entry) => entry.id === child.id);
    if (kept) return kept;
    if (!self.includes(hostOf(child))) return child;
    const here = structuredClone(child);
    relocated(here, { host: LOCAL_HOST });
    local.push(here.id);
    return here;
  });
  const record: ParentRecord = {
    ...staged.record,
    ...(live ? { paneId: live.paneId, workspaceId: live.workspaceId, ...ownPaneFields(ownPaneHerdr(live)) } : { paneId: undefined, workspaceId: undefined }),
    host: live?.host ?? os.hostname(),
    machineId: live?.machineId,
    children: [...children, ...(live?.children.filter((child) => !carried.has(child.id)) ?? [])],
    crossing: { stage: 'started', from: staged.record.host, at: new Date().toISOString(), machines: staged.machines.filter((machine) => !self.includes(machine.host)) },
    updatedAt: new Date().toISOString(),
  };
  delete record.releasedAt;
  delete record.releasedTo;
  delete record.parentCrossingFailed;
  landCrossFiles(staged);
  saveParent(record);
  // A child that runs here reports to this registry now, so its relay record and what waits in the outbox come in.
  for (const childId of local) {
    const child = record.children.find((entry) => entry.id === childId);
    if (!child) continue;
    for (const entry of listForwards()) {
      if (entry.childId !== childId || entry.parentId !== parentId || entry.messageRead || entry.restartAnswer || entry.retire || entry.teleport || entry.free || entry.retireAnswer || entry.peer || entry.secretRequest) continue;
      acceptLocalReport(record, child, { childId, status: entry.status, text: entry.text, receipt: entry.receipt, ...(entry.via ? { via: entry.via } : {}) });
      removeForward(entry.receipt);
    }
    removeRelayRecord(childId);
  }
  const { untold } = await tellMachines(deps, parentId, os.hostname());
  dropStagedCross(parentId);
  return { parentId, local, untold };
}

/** One step, on this machine. */
export async function serveTreeOp(deps: TreeDeps, request: TreeRequest): Promise<TreeAnswer> {
  switch (request.op) {
    case 'inspect': {
      const unreachable = request.reach?.length ? await cannotContact(request.reach, deps.resolve ?? resolveMachine) : [];
      const record = treeOf(request.childId, request.session);
      if (!record) return { unreachable };
      return { parentId: record.id, children: record.children.filter((child) => !child.exitedAt).map((child) => ({ id: child.id, name: child.name, host: hostOf(child) })), unreachable };
    }
    case 'hand': {
      const done = handedTo(request.childId, request.to);
      const record = done ?? treeOf(request.childId, request.session);
      if (!record) return {};
      if (!done) {
        relayLocalChildren(record);
        releaseParent(record.id, { to: request.to });
      }
      // Read after the release, so a report that arrived before it is in the spool and a later one waits in the relay outbox.
      return { parentId: record.id, list: readCrossList(readParent(record.id) ?? record, request.as) };
    }
    case 'restore': {
      const record = handedTo(request.childId, request.to);
      if (!record) return {};
      mutateParent(record.id, (kept) => {
        delete kept.releasedAt;
        delete kept.releasedTo;
      });
      return { parentId: record.id };
    }
    case 'join':
      return join(deps, request.list, request.self);
    case 'drop': {
      const record = listAllParents().find((entry) => entry.childId === request.childId && !entry.releasedAt);
      if (!record) return {};
      dropStagedCross(record.id);
      releaseParent(record.id, { to: request.to });
      return { parentId: record.id };
    }
  }
}

/** One step, on the machine named: here, or over SSH. */
export function treeOn(deps: TreeDeps, host: string, request: TreeRequest): Promise<TreeAnswer> {
  return host === LOCAL_HOST ? serveTreeOp(deps, request) : deps.far.tree(host, request);
}

/** The name the other machine knows this one by. */
export function nameOf(host: string): string {
  return host === LOCAL_HOST ? os.hostname() : host;
}

export interface TreeMove {
  childId: string;
  session?: string;
  source: string;
  target: string;
}

/** What stops the list from moving, found before anything has: one line, or none. */
export async function treeRefusals(deps: TreeDeps, move: TreeMove, childName: string): Promise<{ children: TreeChild[]; refusals: string[] }> {
  const where = (host: string): string => (host === LOCAL_HOST ? 'this machine' : `machine ${host}`);
  const ask = { op: 'inspect' as const, childId: move.childId, ...(move.session ? { session: move.session } : {}) };
  let source: TreeAnswer;
  try {
    source = await treeOn(deps, move.source, ask);
  } catch (error) {
    return { children: [], refusals: [`Bellwether could not ask ${where(move.source)} whether ${childName} has children of its own, so their relay records could not be handed on: ${(error as Error).message}. Upgrade Bellwether there, or pass accept_loss if ${childName} has none.`] };
  }
  const children = source.children;
  if (!source.parentId || !children) return { children: [], refusals: [] };
  // Each child runs somewhere the destination must dial: its own machine, or the source for one it ran there.
  const at = (child: TreeChild): string => (child.host === LOCAL_HOST ? nameOf(move.source) : child.host);
  const hosts = [...new Set(children.map(at))].filter((host) => host !== nameOf(move.target));
  let target: TreeAnswer;
  try {
    target = await treeOn(deps, move.target, { op: 'inspect', childId: move.childId, ...(move.session ? { session: move.session } : {}), reach: hosts });
  } catch (error) {
    return { children, refusals: [`${where(move.target)} could not take the child list of ${childName}, which holds ${children.map((child) => child.name).join(', ')}: ${(error as Error).message}. Upgrade Bellwether there. Nothing moved.`] };
  }
  const refusals = (target.unreachable ?? []).map((host) => `${where(move.target)} cannot contact machine ${host}, which runs ${children.filter((child) => at(child) === host).map((child) => `${child.name} (child ${child.id})`).join(', ')}, a child of ${childName}, so it could not be given its new relay record. Nothing moved.`);
  return { children, refusals };
}

/** Give the list back to the source, for a carry that was undone. Each step does nothing when there is nothing of the hand-over to undo. */
export async function returnTree(deps: TreeDeps, move: TreeMove): Promise<void> {
  await treeOn(deps, move.target, { op: 'drop', childId: move.childId, to: nameOf(move.source) }).catch((error: unknown) => deps.log?.(`child list of ${move.childId}: ${(error as Error).message}`));
  await treeOn(deps, move.source, { op: 'restore', childId: move.childId, to: nameOf(move.target) }).catch((error: unknown) => deps.log?.(`child list of ${move.childId} stayed released on the source: ${(error as Error).message}`));
}

/**
 * Hand the list from the source to the destination. A failure gives it back to
 * the source before it throws.
 */
export async function handTree(deps: TreeDeps, move: TreeMove): Promise<{ parentId: string; local: string[]; untold: string[] } | undefined> {
  const to = nameOf(move.target);
  const handed = await treeOn(deps, move.source, { op: 'hand', childId: move.childId, ...(move.session ? { session: move.session } : {}), to, as: nameOf(move.source) });
  if (!handed.list || !handed.parentId) return undefined;
  const parentId = handed.parentId;
  try {
    const self = [...new Set([to, ...(move.target === LOCAL_HOST ? [LOCAL_HOST] : [])])];
    const joined = await treeOn(deps, move.target, { op: 'join', list: handed.list, self });
    return { parentId, local: joined.local ?? [], untold: joined.untold ?? [] };
  } catch (error) {
    await returnTree(deps, move);
    throw new Error(`its child list could not be written on ${move.target === LOCAL_HOST ? 'this machine' : `machine ${move.target}`}: ${(error as Error).message}`);
  }
}
