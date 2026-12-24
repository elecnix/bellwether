// What a retirement does with the children its session holds. A session that
// spawned children is their parent, and its own registry is where they wait:
// retiring it used to leave those records pointing at a session that was
// gone, so a child kept running and reporting to nobody (the orphan a
// delegate subagent left when its parent record outlived its session). A
// retirement now names one of two dispositions, and it is refused when it
// names neither: `freed`, or `adopted:<target>`, where the target is a peer
// the session holds or its own parent, the grandparent of those children.
//
// This module is the only writer of `childrenDisposition`. The freeing is the
// path src/core/free.ts already takes (`freeHeldChild`), and the adoption
// writes the child record into the target's registry and drops it from the
// one it leaves, keeping the child id and the run the child is in. Adoption to
// a session that has ended, to the retiring session itself, or to a child on
// another machine is refused before anything is written.
import { chooseHolder, recordedSessionOf } from './child-identity.ts';
import { acquired } from './authority.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { freeHeldChild, ownRecordsOf, type FreeHooks } from './free.ts';
import { describePaneEnd } from './pane-fate.ts';
import { readPeerBook, type PeerEntry } from './peers.ts';
import { listParents, mutateParent, readParent, updateChild, upsertChild } from './registry.ts';
import { forgetArchived } from './exited.ts';
import { holderOf } from './holder.ts';
import type { ChildRecord, ChildSession, ChildrenDisposition, ParentRecord } from './types.ts';

/** The record field this module alone writes. */
export const DISPOSITION_FIELDS = ['childrenDisposition'] as const;

/** What the caller names: `freed`, `adopted`, or `adopted:<target>`. */
export const CHILDREN_FIELD = 'children';

/** A disposition refused outright: nothing was written. */
export class DispositionRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DispositionRefused';
  }
}

/** The retiring session, as far as a disposition reads it: a local record, or a relay record's facts. */
export interface RetiringFacts {
  id: string;
  name: string;
  session?: ChildSession;
}

/** Who asks for the retirement, which changes how the default target reads. */
export type DispositionAsker = 'child' | 'parent';

/** What a retirement does with the children it holds. */
export interface DispositionPlan {
  kind: 'freed' | 'adopted';
  /** The registry that takes the children, for an adoption. */
  target?: ParentRecord;
  /** Each registry the retiring session holds children in, with those children. */
  held: { owner: ParentRecord; children: ChildRecord[] }[];
  /** The retiring session itself, for the words of the reply. */
  retiring: RetiringFacts;
}

/** What `disposeChildren` decides from: the records, and what the caller said. */
export interface DispositionAsk {
  /** The registry that holds the retiring session as its child. Absent on a machine that holds only its relay record. */
  holder?: ParentRecord;
  /** The retiring session, as far as a disposition reads it. */
  retiring: RetiringFacts;
  /** What the caller passed as `children`, or undefined. */
  requested?: string;
  /**
   * The registry that takes the children when the caller names no target: the
   * retiring session's parent. Absent on a machine that holds only the child's
   * relay record, which cannot hand them to a registry on another machine.
   */
  grandparent?: ParentRecord;
  /** The registries that stand for the retiring session's own children. Read from this machine when absent. */
  own?: readonly ParentRecord[];
  /** The peers this session may hand children to, as its own peer book names them. Read when absent. */
  peers?: readonly PeerEntry[];
  /** Whether the retiring session asked, or the parent closing it. */
  asker: DispositionAsker;
  /** Tell a watcher that a child record arrived in a parent's registry. */
  watched?: (targetId: string, childId: string) => void;
  /** Tell a watcher that a child record left a parent's registry. */
  forgotten?: (ownerId: string, childId: string) => void;
}

/** The registries that hold the retiring session's own children, as this machine keeps them. */
export function heldRegistries(retiring: RetiringFacts, own?: readonly ParentRecord[]): ParentRecord[] {
  // The daemon may name the records its connections stand for, which a record
  // herdr reported no session for is found by. They add to the session lookup
  // rather than replace it, so neither source can hide a child.
  const found = [...(own ?? [])];
  for (const record of ownRecordsOf(retiring.session?.value, [retiring.id])) {
    if (!found.some((see) => see.id === record.id)) found.push(record);
  }
  return found.filter((record) => record.children.length > 0);
}

/** The children the retiring session holds, one line naming each. */
function listed(children: readonly ChildRecord[]): string {
  return children.map((child) => `${child.name} (child ${child.id})`).join(', ');
}

/** The peers the retiring session holds, read from the books that name its addresses. */
export function peersOf(retiring: RetiringFacts, own?: readonly ParentRecord[]): PeerEntry[] {
  const addresses = [retiring.id, ...(own ?? []).flatMap((record) => [record.id, record.childId, record.peerAddress])];
  const peers: PeerEntry[] = [];
  for (const address of addresses) {
    if (!address) continue;
    for (const entry of readPeerBook(address)?.peers ?? []) {
      if (!peers.some((see) => see.address === entry.address)) peers.push(entry);
    }
  }
  return peers;
}

/** The refusal for a retirement that holds children and names no disposition. */
function missing(requested: string | undefined, ask: DispositionAsk, children: readonly ChildRecord[]): DispositionRefused {
  const names = listed(children);
  const count = `${children.length} child${children.length === 1 ? '' : 'ren'}`;
  const grandparent = ask.grandparent?.id;
  const choices =
    ask.asker === 'child'
      ? grandparent
        ? `Pass children: "adopted:${grandparent}" to hand them to your parent, their grandparent, or children: "freed" to free them.`
        : 'Pass children: "freed" to free them, or children: "adopted:<peer address>" to hand them to a peer this machine holds. Your parent\'s registry is on another machine, so this machine cannot hand them to it.'
      : `Pass children: "adopted" to take them as your own children, children: "adopted:<peer address>" to hand them to a peer, or children: "freed" to free them.`;
  const act = ask.asker === 'child' ? 'a retirement' : `closing ${ask.retiring.name}`;
  const said = requested === undefined ? '' : `, and "${requested}" is neither`;
  return new DispositionRefused(`${ask.retiring.name} holds ${count} (${names})${said}, and ${act} must name what happens to them. ${choices} Nothing was written.`);
}

/** The refusal for a value that is not one of the two dispositions. */
function unreadable(requested: string, ask: DispositionAsk): DispositionRefused {
  const choices =
    ask.asker === 'child'
      ? `"freed", or "adopted" for your parent (the grandparent) or "adopted:<peer address>"`
      : `"freed", "adopted", or "adopted:<peer address>"`;
  return new DispositionRefused(`children takes ${choices}, and "${requested}" is none of them. Nothing was written.`);
}

/** The parent a freed or adopted address names on this machine, when one stands for it. */
function recordForPeer(entry: PeerEntry): ParentRecord | undefined {
  if (entry.registryId) {
    const named = readParent(entry.registryId);
    if (named) return named;
  }
  const records = listParents();
  return chooseHolder(records.filter((record) => record.peerAddress === entry.address || record.childId === entry.address), recordedSessionOf(entry.address, records));
}

/** Why a registry cannot take children: its session ended, or it moved away. */
function endedReason(record: ParentRecord): string | undefined {
  if (record.releasedAt) return `it moved to machine ${record.releasedTo ?? 'another machine'} at ${record.releasedAt}`;
  if (record.paneEnd) return `its ${describePaneEnd(record.paneEnd)}`;
  const failure = record.restartFailed;
  if (failure?.start) return `a start of it at ${failure.at} failed`;
  if (failure) return `a restart at ${failure.at} closed its pane ${failure.oldPane} and did not start it again`;
  return undefined;
}

/** Resolve `adopted:<target>` to the registry that takes the children, or refuse with the reason. */
function targetOf(to: string | undefined, ask: DispositionAsk): ParentRecord {
  const grandparent = ask.grandparent;
  if (to === undefined || to === 'parent' || to === 'grandparent') {
    if (!grandparent) {
      throw new DispositionRefused(
        `${ask.retiring.name} cannot adopt its children to its parent: its parent\'s registry is on another machine, and a disposition moves records only between parents on one. Pass children: "freed" to free them, or children: "adopted:<peer address>" for a peer this machine holds. Nothing was written.`,
      );
    }
    return grandparent;
  }
  if (grandparent && to === grandparent.id) return grandparent;
  if (to === ask.retiring.id || to === ask.retiring.name || to === ask.retiring.session?.value) {
    throw new DispositionRefused(`${ask.retiring.name} cannot adopt its own children: "${to}" is the retiring session itself. Nothing was written.`);
  }
  if ((ask.own ?? []).some((record) => record.id === to)) {
    throw new DispositionRefused(`${ask.retiring.name} cannot adopt its own children: "${to}" is its own registry, the record that holds them now. Nothing was written.`);
  }
  const peers = ask.peers ?? peersOf(ask.retiring, ask.own);
  const named = peers.filter((entry) => entry.address === to || entry.name === to);
  if (named.length > 1) throw new DispositionRefused(`"${to}" names ${named.length} of ${ask.retiring.name}'s peers, so it names no one target. Name one by its address. Nothing was written.`);
  const entry = named[0];
  const target = entry ? recordForPeer(entry) : undefined;
  if (!target) {
    throw new DispositionRefused(
      `${ask.retiring.name} cannot adopt its children to "${to}": this machine holds no parent record for it, so nothing here could take them.${grandparent ? ` Its parent ${grandparent.id} is here, and children: "adopted:${grandparent.id}" hands them to it.` : ' Pass children: "freed" to free them.'} Nothing was written.`,
    );
  }
  const ended = endedReason(target);
  if (ended) throw new DispositionRefused(`${target.id} cannot take ${ask.retiring.name}'s children: ${ended}. Nothing was written.`);
  return target;
}

/**
 * Decide what a retirement does with the children it holds, or refuse with
 * nothing written. It returns no plan when there are no children, so a
 * retirement without children is unchanged and needs no field.
 */
export function disposeChildren(ask: DispositionAsk, log?: (message: string) => void): DispositionPlan | undefined {
  const held: { owner: ParentRecord; children: ChildRecord[] }[] = heldRegistries(ask.retiring, ask.own).map((owner) => ({ owner, children: [...owner.children] }));
  const children = held.flatMap((one) => one.children);
  if (!children.length) return undefined;
  if (ask.requested === undefined) throw missing(undefined, ask, children);
  const value = ask.requested.trim();
  if (value === 'freed') {
    log?.(`dispose: ${ask.retiring.name} frees its ${children.length} child${children.length === 1 ? '' : 'ren'}`);
    return { kind: 'freed', held, retiring: ask.retiring };
  }
  // A freeing can cross the relay, as agent_free does, so a child that runs on
  // another machine is still freed from here. An adoption writes a registry on
  // this machine, and a far child's own machine holds the claim that names its
  // parent there, so a record move would leave the two disagreeing.
  if (value === 'adopted' || value.startsWith('adopted:')) {
    // A child on another machine that has exited has nothing left there to
    // keep in step: its machine dropped the relay record at the exit, and a
    // resume there registers it again. Its record moves like a
    // local one.
    const far = children.filter((child) => hostOf(child) !== LOCAL_HOST && !child.exitedAt);
    if (far.length) {
      throw new DispositionRefused(
        `${ask.retiring.name} holds ${listed(far)} on ${far.length === 1 ? 'another machine' : 'other machines'}, and an adoption moves records only between parents on one machine. Pass children: "freed" to free them, or hand them to a peer from the machine that runs them. Nothing was written.`,
      );
    }
    const to = value === 'adopted' ? undefined : value.slice('adopted:'.length).trim();
    if (value !== 'adopted' && !to) throw unreadable(value, ask);
    const target = targetOf(to || undefined, ask);
    log?.(`dispose: ${ask.retiring.name} hands its ${children.length} child${children.length === 1 ? '' : 'ren'} to ${target.id}`);
    return { kind: 'adopted', target, held, retiring: ask.retiring };
  }
  throw unreadable(value, ask);
}

/** Which of the pair a target is to the children, in the words of the reply. */
function relationTo(target: ParentRecord, ask: DispositionAsk): string {
  return target.id === ask.grandparent?.id ? '(their grandparent)' : '(a peer)';
}

/**
 * Apply a plan, and write it on the retiring session's record. A freeing goes
 * through the path `agent_free` takes; an adoption writes the child into the
 * target's registry first and drops it from the one it leaves, so a crash
 * leaves it in both, where the target's watcher reports it and the source's
 * record still names it, and never in neither.
 */
export async function applyDisposition(plan: DispositionPlan, ask: DispositionAsk, hooks: FreeHooks = {}): Promise<{ disposition: ChildrenDisposition; text: string }> {
  const at = new Date().toISOString();
  const ids = plan.held.flatMap((one) => one.children.map((child) => child.id));
  let disposition: ChildrenDisposition;
  if (plan.kind === 'freed') {
    let freed = 0;
    for (const { owner, children } of plan.held) {
      for (const child of children) {
        try {
          await freeHeldChild(hooks, owner.id, child.id, `its parent ${plan.retiring.name} retired`, plan.retiring.id, child.exitedAt ? { exited: true } : {});
          freed += 1;
        } catch (error) {
          throw new DispositionRefused(
            `${plan.retiring.name}'s children could not all be freed: ${freed} of ${ids.length} were, and ${child.name} (${child.id}) was not: ${(error as Error).message.replace(/\.$/, '')}. The ones already freed stay free; ask again to free the rest.`,
          );
        }
      }
    }
    disposition = { kind: 'freed', at, childIds: ids };
  } else {
    const target = plan.target as ParentRecord;
    for (const { owner, children } of plan.held) {
      for (const child of children) {
        adoptHeld(target, owner, child);
        ask.forgotten?.(owner.id, child.id);
        ask.watched?.(target.id, child.id);
      }
    }
    disposition = { kind: 'adopted', to: target.id, toName: target.agentName ?? target.id, at, childIds: ids };
  }
  if (ask.holder) {
    updateChild(ask.holder.id, ask.retiring.id, (entry) => {
      writableDisposition(entry).childrenDisposition = disposition;
    });
  }
  return { disposition, text: dispositionLine(plan, disposition, ask) };
}

/** The record as this module alone may write it. */
function writableDisposition(child: ChildRecord): { -readonly [K in (typeof DISPOSITION_FIELDS)[number]]: ChildRecord[K] } {
  return child as { -readonly [K in (typeof DISPOSITION_FIELDS)[number]]: ChildRecord[K] };
}

/**
 * Move one child record to another parent's registry, keeping its id and its
 * run. The target is written first, so a crash between the two writes leaves
 * the child in both places and never in neither (the order #447's archive
 * takes). A child the target adopts is marked as one it did not start, so
 * every policy in src/core/authority.ts treats it as adopted.
 */
export function adoptHeld(target: ParentRecord, from: ParentRecord, child: ChildRecord): void {
  const moved: ChildRecord = { ...child, depth: target.depth + 1, ...acquired('adopt') };
  upsertChild(target.id, moved);
  mutateParent(from.id, (kept) => {
    kept.children = kept.children.filter((each) => each.id !== child.id);
  });
}

/**
 * Move a child the retired parent's archive kept to the registry that adopted
 * that parent's children, for a resume on request that brings it back under
 * its adopter (docs/design/watch-plugins.md). A disposition moves the children
 * the record holds; one the prune had archived stays in the archive until a
 * resume needs it. The target is written first, so a crash between the two
 * writes leaves the child in both places and never in neither.
 */
export function adoptArchived(target: ParentRecord, fromId: string, child: ChildRecord): ChildRecord {
  const moved: ChildRecord = { ...child, depth: target.depth + 1, ...acquired('adopt') };
  upsertChild(target.id, moved);
  forgetArchived(fromId, child.id);
  return moved;
}

/** The disposition a parent session's retirement recorded, read from the record that holds that session as a child. */
export function dispositionOf(parent: ParentRecord, parents: readonly ParentRecord[] = listParents()): ChildrenDisposition | undefined {
  const own = parent.childId;
  if (!own) return undefined;
  for (const holder of parents) {
    const entry = holder.children.find((child) => child.id === own);
    if (entry?.childrenDisposition) return entry.childrenDisposition;
  }
  return undefined;
}

/** Write a disposition a machine that holds the children applied onto the record the parent's machine keeps. */
export function recordDisposition(holder: ParentRecord, retiringId: string, disposition: ChildrenDisposition): void {
  updateChild(holder.id, retiringId, (entry) => {
    writableDisposition(entry).childrenDisposition = disposition;
  });
}

/** Decide and apply in one step, for a path that has no worktree checks between the two. */
export async function disposeNow(ask: DispositionAsk, hooks: FreeHooks = {}, log?: (message: string) => void): Promise<{ disposition: ChildrenDisposition; text: string } | undefined> {
  const plan = disposeChildren(ask, log);
  if (!plan) return undefined;
  return applyDisposition(plan, ask, hooks);
}

/** The line a retirement's reply carries about the children it disposed of. */
export function dispositionLine(plan: DispositionPlan, disposition: ChildrenDisposition, ask: DispositionAsk): string {
  const children = plan.held.flatMap((one) => one.children);
  const count = `${children.length} child${children.length === 1 ? '' : 'ren'}`;
  const names = listed(children);
  if (disposition.kind === 'freed') return `Its ${count} ${children.length === 1 ? 'was' : 'were'} freed: ${names}. They report to nobody now, and each is a peer at its own address.`;
  const target = readParent(disposition.to);
  const holder = target ? holderOf(target) : undefined;
  const who = target && holder ? `${holder.kind === 'session' ? `the ${holder.harness} session` : 'the workflow'} ${target.id} ${relationTo(target, ask)}` : disposition.toName;
  return `Its ${count} went to ${who}: ${names}. They are that session's children now, and their turns wake it.`;
}
