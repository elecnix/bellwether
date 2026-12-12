// The far side of a parent crossing: the commands a source daemon runs on
// another machine over SSH, each with the JSON request on standard input and
// one JSON line back (issues #235, #383). The model, model/ParentCrossing.tla,
// fixes the order, and each verb below is one of its steps:
//
//   reach   the destination contacts each machine that runs a child
//   copy    the destination writes the list and verifies it      (CStart, CCopy)
//   take    the destination takes the record, starts the session,
//           tells each child machine and commits                  (DTake, DTell, DCommit)
//   tell    a child machine records which machine serves the tree (DTell)
//   state   the source answers whether it still serves the tree   (RReadSrc, the undo)
//   abandon the destination drops a staged list it will not take  (Abandon)
//
// A daemon that predates one answers nothing it knows, and the source refuses
// the crossing by name with the release that brings it, as every far command
// does.
import type { TreeAnswer, TreeRequest } from './child-tree.ts';
import type { MachineResolver } from './machine.ts';
import { runRemoteBellwether } from './ssh.ts';
import type { CrossFile, ParentRecord } from './types.ts';

export interface CrossReachAnswer {
  /** The machines the destination could not contact over SSH, by name. */
  unreachable: string[];
  /** The pane at the destination that already runs the session, when its herdr reports one. */
  running?: string;
}

export interface CrossCopyAnswer {
  /** The digest the destination read back from what it wrote. */
  digest: string;
  bytes: number;
}

export interface CrossTakeAnswer {
  paneId: string;
  tabId?: string;
  workspaceId?: string;
  /** The machines it told, and those it could not. */
  told: string[];
  untold: string[];
}

export interface CrossStateAnswer {
  /** `live` while this machine's record still serves the tree, `released` once it was taken away. */
  state: 'live' | 'released' | 'none';
}

/** The far side, as the source's crossing needs it. A test substitutes its own. */
export interface CrossingFar {
  reach(target: string, hosts: string[], session?: string): Promise<CrossReachAnswer>;
  copy(target: string, list: { parentId: string; record: ParentRecord; files: CrossFile[]; machines: { host: string; ids: string[] }[] }): Promise<CrossCopyAnswer>;
  take(target: string, parentId: string): Promise<CrossTakeAnswer>;
  tell(host: string, parentId: string, servedFrom: { host: string; machineId?: string }, ids: string[]): Promise<void>;
  state(host: string, parentId: string): Promise<CrossStateAnswer>;
  abandon(target: string, parentId: string): Promise<void>;
  /** One step of a child's own list moving with it (issue #817, child-tree.ts). */
  tree(host: string, request: TreeRequest): Promise<TreeAnswer>;
}

/** One JSON line back from a far command, as the move verbs answer. */
function reply<T>(line: string, verb: string, host: string): T {
  let parsed: { ok?: boolean; result?: T; error?: string } | undefined;
  try {
    parsed = JSON.parse(line.trim().split('\n').filter(Boolean).pop() ?? '') as { ok?: boolean; result?: T; error?: string };
  } catch {
    parsed = undefined;
  }
  if (parsed?.ok) return parsed.result as T;
  if (parsed?.error) throw new Error(parsed.error);
  throw new Error(`bellwether crossing-${verb} on machine ${host} printed no reply: ${line.trim() || '(nothing)'}`);
}

async function call<T>(host: string, verb: string, request: unknown, timeoutMs: number, resolve?: MachineResolver): Promise<T> {
  const resolver = resolve ?? (await import('./machine.ts')).resolveMachine;
  const profile = await resolver(host);
  const result = await runRemoteBellwether(profile.target, [`crossing-${verb}`], { input: JSON.stringify(request), timeoutMs });
  return reply<T>(result.stdout, verb, host);
}

/**
 * The crossing's far side over SSH, with each call's bound. A test that runs
 * two fake machines on one filesystem names them through `resolve`, as
 * `moveEndpoints` takes one.
 */
export function crossingFar(options: { timeoutMs?: number; resolve?: MachineResolver } = {}): CrossingFar {
  const bound = options.timeoutMs ?? 120_000;
  const resolve = options.resolve;
  return {
    reach: (target, hosts, session) => call<CrossReachAnswer>(target, 'reach', { hosts, ...(session ? { session } : {}) }, bound, resolve),
    copy: (target, list) => call<CrossCopyAnswer>(target, 'copy', { list }, bound, resolve),
    take: (target, parentId) => call<CrossTakeAnswer>(target, 'take', { parentId }, bound, resolve),
    tell: async (host, parentId, servedFrom, ids) => {
      await call(host, 'tell', { parentId, servedFrom, ids }, bound, resolve);
    },
    state: (host, parentId) => call<CrossStateAnswer>(host, 'state', { parentId }, bound, resolve),
    abandon: async (target, parentId) => {
      await call(target, 'abandon', { parentId }, bound, resolve);
    },
    tree: (host, request) => call<TreeAnswer>(host, 'tree', { request }, bound, resolve),
  };
}
