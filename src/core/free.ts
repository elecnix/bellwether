// Freeing a child, in either direction, and a message between peers (issue
// #262). A parent frees a child, or the child ends the supervision itself: a
// child that says "free me from my parent" leaves the same registry, writes
// the same pair of peer books and stops the same wake-ups. The child leaves
// the parent's registry for the parent's `freed` history, each side gets a
// peer entry that holds one token, the briefs go to the child's own record,
// and the other party hears it once in its session. From then on the parent
// hears nothing of the child's turns and takes none of its reports, in either
// direction. Either one reaches the other with peer_send, which carries the
// pair's token to the daemon that holds the target's record.
//
// A child on another machine keeps the relay link its former parent's daemon
// holds, because that daemon is the only one that dials. Its own machine
// writes its record there (relay-free), and a message from it to its former
// parent waits in that machine's relay outbox, as a report did. A child that
// frees itself there asks through that same outbox, and the daemon that holds
// its record does the freeing.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { acquired, heldByAdoption, holdingOf, refusal as authorityRefusal } from './authority.ts';
import { firstPlacement } from './placement.ts';
import { firstTurn } from './turn.ts';
import { withChildLock } from './child-lock.ts';
import { unreadBrief } from './brief-history.ts';
import { holderOf, sessionIfWhole, otherHolder } from './holder.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { isMoving } from './move-plan.ts';
import { promptsDir } from './paths.ts';
import { ceilingOf } from './depth.ts';
import { FREED_DEPTH_RAISE, addPeer, findPeer, freedBookOfSession, freedOf, listPeerBooks, newPeerToken, readPeerBook, sameSessionSpelling, sessionAddress, sessionAddresses, tokensMatch, unlinkPeer, unknownPeer, verifyPeer, type PeerBook, type PeerEntry } from './peers.ts';
import { localParentOf } from './report.ts';
import { childById, listParents, mutateParent, readParent } from './registry.ts';
import { heldReason } from './child-identity.ts';
import { readRelayRecord, unheldAnswer } from './relay-records.ts';
import { releaseClaims } from './pane-claims.ts';
import { acceptLinkedMessage, deliverLinked } from './peer-link.ts';
import { secretLedger } from './secrets.ts';
import { cardOfChild, learnFreed } from './knowledge-lineage.ts';
import type { Inbox } from './send.ts';
import type { CallerIdentity, ChildBrief, ChildRecord, FreedChild, ParentRecord } from './types.ts';
import type { InboxMessage, RelayMessageAnswer } from '../daemon/protocol.ts';
import { FREE_TOOL, PEER_SEND_TOOL } from './tool-names.ts';
export { FREE_TOOL, PEER_SEND_TOOL };


/** What a parent's daemon asks the daemon on a far child's machine to record at a freeing. */
export interface RelayFreeAsk {
  parentId: string;
  childId: string;
  token: string;
  /** The former parent's address and name, which go in the freed child's book there. */
  by: string;
  byName: string;
  at: string;
  reason?: string;
  /** Set when the child asked for its own freeing, so both books and doctor say so. */
  askedBy?: 'child';
  /** The harness session the child ran in, so a transcript read, which names only a session, finds the freeing. */
  session?: string;
  /**
   * Every address the session that frees answers to: its registry id, an
   * adoption's child id, and the address a freeing gave it (issue #394). The
   * freed child's own registry holds it as a child under one of them, and a
   * daemon that predates the field matches only the address the request
   * already names.
   */
  byAddresses?: readonly string[];
  /** The freeing session's harness session, for a mirror record that names no address the request carries (issue #394). */
  bySession?: string;
}

/** A mirror record a freeing dropped on the freed session's machine, which names a claim that session left here (issue #397). */
export interface DroppedMirror {
  /** The registry id on that machine of the session that was freed. */
  ownerId: string;
  /** The child record dropped there, which is the child id the session's claim on a pane here stands under. */
  childId: string;
}

export interface FreeHooks {
  inbox?: Inbox;
  /** Record the freeing on a far child's machine, and learn which mirror records it dropped there. Absent when the session holds no relay. */
  relayFree?: (host: string, ask: RelayFreeAsk) => Promise<readonly DroppedMirror[]>;
  /** A message to a freed child on another machine, over the relay link. */
  relayPeer?: PeerHooks['relayPeer'];
  /** The machines whose relay link is open now, asked when no session here answers to a peer's address. */
  relayHosts?: PeerHooks['relayHosts'];
  /** Whether two spellings name one machine, which the fan-out asks each machine once (issue #396). */
  sameHost?: PeerHooks['sameHost'];
  /**
   * Drop what the watcher of the parent whose registry changes holds for the
   * child: its state and its unread events. The parent is named, because a
   * child that frees itself calls this from its own session's service, and the
   * watcher that must forget is its parent's.
   */
  forget?: (parentId: string, childId: string) => void;
  /**
   * The registry ids on this machine that a child's own session is connected
   * under: a child record herdr reported no session for is found by its child
   * id and its pane alone, and only the daemon holds those (issue #394).
   */
  ownRecords?: (child: ChildRecord) => readonly string[];
  /**
   * Skip the message to the freed child, which the prune sends to nobody: a
   * record leaving with no session connected has no adapter to tell, and the
   * notice would wait out the delivery bound. The pair's books and the
   * registry's freed entry are written as for any freeing.
   */
  notice?: boolean;
  log?: (message: string) => void;
}

/** A freeing this machine refuses for a reason of policy, which no retry will change. */
export class FreeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FreeRefused';
  }
}

/** Which of the pair asked for the freeing: the parent that held the child, or the child itself. */
export type FreeInitiator = 'parent' | 'child';

/** The freed entry a name, id, pane or session names in a parent's history. */
export function freedEntry(record: Pick<ParentRecord, 'freed'> | undefined, target: string): FreedChild | undefined {
  return record?.freed?.find((entry) => entry.id === target || entry.name === target || entry.paneId === target || entry.session?.value === target);
}

/** What a freed session hears when it asks to be freed again. */
export function alreadyFree(book: { name: string; address: string; freed?: { byName: string; askedBy?: 'child' }; peers: readonly { relation: string; address: string; name: string }[] }): string {
  const former = book.peers.find((peer) => peer.relation === 'former-parent');
  return `freed: no parent holds ${book.name} (child ${book.address}), so there is no supervision left to end.${former ? ` Reach ${former.name} with peer_send to ${former.address}.` : ''}`;
}

/**
 * What a parent hears when it names a child it freed as though it were still
 * one: the rule, and the path back. A parent that needs to fix something in a
 * peer adopts it back, owns its problems while it is unhealthy, and frees it
 * again once it is healthy (issue #801). `peer_send` still reaches it without
 * adopting.
 */
export function freedNotice(entry: FreedChild): string {
  const how = entry.freedBy === entry.id ? 'it freed itself at its own request' : 'this session freed it';
  return `${entry.name} is your peer, not your child, because ${how} at ${entry.freedAt}. Adopt it back with agent_adopt to restart it, then free it again once it is healthy. Its address is ${entry.id}, and peer_send reaches it without adopting.`;
}

/**
 * What a caller hears when it asks to change the launch of a peer it freed:
 * the launch is the caller's to change only while the peer is its child
 * again, and the freeing gave it the address to ask with (issues #799, #801).
 */
export function peerLaunchNotice(entry: FreedChild): string {
  return `${freedNotice(entry)} A launch is yours to change while it is your child again: adopt it, restart it with the via and model you want, then free it once it is healthy.`;
}

/**
 * Take a freed entry off a registry, for the adoption that makes the agent a
 * child again under the same id. The caller returns the entry so its reply can
 * say when the freeing was, and nothing else changes: the peer books stay as
 * the freeing wrote them (issue #801).
 */
export function readoptFreed(parentId: string, childId: string): FreedChild | undefined {
  const record = readParent(parentId);
  const entry = record?.freed?.find((each) => each.id === childId);
  if (!record || !entry) return undefined;
  mutateParent(parentId, (kept) => {
    kept.freed = (kept.freed ?? []).filter((each) => each.id !== childId);
  });
  // The pair's peer link belonged to the freeing, so taking the child back ends it on both
  // sides. Every other link stays, and a book with no entries left stays as its owner's
  // record of the freeing (issue #801).
  const by = sessionAddress(record);
  unlinkPeer(by, childId);
  unlinkPeer(childId, by);
  return entry;
}

/**
 * How a reply opens when a message reached a peer rather than a child, so
 * neither the sender nor a later reader takes a peer's session for a child's.
 * It names the freeing, because the relationship is what changed (issue #262).
 */
export function peerNotChild(entry: PeerEntry, freed?: FreedChild): string {
  if (freed) return `${freed.name} is a peer, not your child: it was freed at ${freed.freedAt} (${freed.freedBy === freed.id ? 'at its own request' : 'by this session'}), and its address is ${entry.address}.`;
  if (entry.relation === 'peer') return `${entry.name} is a peer, not your child: agent_peer linked the two of you at ${entry.since}, and its address is ${entry.address}.`;
  return `${entry.name} is a peer, not your child: it was your parent until ${entry.since}, and its address is ${entry.address}.`;
}

/**
 * What an `agent_send` that names a peer resolves to: the pair's entry, so the
 * message carries the token the freeing minted; the refusal that says why no
 * peer takes it; or nothing, when the name is no peer at all and the caller's
 * own refusal for a name it does not hold stands. A target that names a live
 * child never comes here: a caller who names its child means the child,
 * whatever a peer was once called.
 */
export function peerForSend(record: Pick<ParentRecord, 'freed'>, addresses: readonly (string | undefined)[], target: string): { entry: PeerEntry; freed?: FreedChild } | { refusal: string } | undefined {
  // A name this session freed more than once could reach the wrong one, so it stops here rather than guess.
  const named = (record.freed ?? []).filter((entry) => entry.name === target || entry.id === target || entry.paneId === target);
  if (named.length > 1) {
    const how = named.map((entry) => `${entry.name} (${entry.id}, freed at ${entry.freedAt})`).join('; ');
    return { refusal: `"${target}" names ${named.length} agents this session freed, so it names no one peer: ${how}. Name one by its address. Nothing was sent.` };
  }
  const freed = named[0];
  const address = freed?.id ?? target;
  // Read the book under every address that names this session, so a miss in one is not a false statement (issue #337).
  let held: { entry: PeerEntry } | undefined;
  let lost: PeerBook | undefined;
  let twins: string[] = [];
  for (const holder of addresses) {
    if (!holder) continue;
    const book = readPeerBook(holder);
    if (!book) continue;
    const entry = findPeer(book, address);
    if (entry) {
      held = { entry };
      break;
    }
    const byName = book.peers.filter((peer) => peer.name === target);
    if (byName.length > 1) twins = byName.map((peer) => peer.address);
    lost = book;
  }
  if (held) return { entry: held.entry, ...(freed ? { freed } : {}) };
  if (twins.length) return { refusal: `"${target}" names ${twins.length} of your peers, so it names no one peer: ${twins.join('; ')}. Name one by its address. Nothing was sent.` };
  // Neither a child this session knows nor an address it holds: the caller's own refusal for that name is the honest one.
  if (!freed) return undefined;
  // A freed entry whose pair the book lost has no token, so no daemon would take the message.
  const was = `${freed.name} is a peer, not your child: it was freed at ${freed.freedAt} (${freed.freedBy === freed.id ? 'at its own request' : 'by this session'}), and its address is ${freed.id}.`;
  return { refusal: `${was} ${unknownPeer(lost, address)} Nothing was sent.` };
}

/** A freeing recorded on this machine: the child's relay record, or its peer book, which outlives that record. */
export interface FreeingHere {
  name: string;
  /** The freed child's address: its child id. */
  address: string;
  /** The address of the session that freed it. */
  by: string;
  at: string;
}

/**
 * The freeing this machine recorded for a child, named by its child id or by
 * the harness session it ran in, or undefined when it holds none. A freeing is
 * written to the child's relay record and to its peer book; `relay-cleanup`
 * removes the record of a departed child, so the book is the copy that lasts.
 */
export function freeingOf(where: { childId?: string; session?: string }): FreeingHere | undefined {
  if (where.childId) {
    // A record that holds the child again is the later word: the address is its own, and the freeing is history (issue #600).
    if (localParentOf(where.childId)) return undefined;
    const record = readRelayRecord(where.childId);
    if (record && !record.freed) return undefined;
    const book = freedOf(where.childId);
    const freed = record?.freed ?? book?.freed;
    if (freed) return { name: record?.name ?? book?.name ?? where.childId, address: record?.childId ?? book?.address ?? where.childId, by: freed.by, at: freed.at };
  }
  if (!where.session) return undefined;
  const book = listPeerBooks().find((each) => each.freed?.session === where.session);
  return book?.freed ? { name: book.name, address: book.address, by: book.freed.by, at: book.freed.at } : undefined;
}

/**
 * The freeing a child id went through, when nothing holds the child now. A
 * child a parent freed and another session adopted keeps its freed book, which
 * is the history of the freeing, and its live record is what answers for it:
 * the address is its own, and the record wins (issue #600).
 */
export function freeNow(childId: string | undefined): PeerBook | undefined {
  if (!childId) return undefined;
  if (localParentOf(childId)) return undefined;
  const record = readRelayRecord(childId);
  if (record && !record.freed) return undefined;
  return freedOf(childId);
}

/**
 * The refusal a request that acts as a child's parent gets once the daemon
 * that holds the child's record there recorded the freeing (issue #322). A
 * freeing ends supervision, so the transcript is not read, the child is not
 * restarted, its worktree is not retired, its adapter makes no key for the
 * former parent and takes no value from it. Only the pair's messages cross,
 * and those carry the token.
 */
export function freeingRefusal(where: { childId?: string; session?: string }, act: string): string | undefined {
  const freed = freeingOf(where);
  if (!freed) return undefined;
  return `${freed.name} was freed by ${freed.by} at ${freed.at}: it is no longer that session's child but a peer at address ${freed.address}, so ${act} is refused and this link carries only the pair's messages now. Reach it with peer_send to ${freed.address}.`;
}

/**
 * The refusal a session gets for raising its own depth while a parent holds
 * it, with that parent and how it got the session (issue #796). A session that
 * a parent adopted back after a freeing still has the freeing on its own peer
 * book, so without the holder named it reads itself as free and the refusal as
 * a fault.
 */
export function heldDepthRefusal(held: { parent: ParentRecord; child: ChildRecord } | undefined, book: PeerBook | undefined): string {
  const head = "Field depth, from this session about itself: refused. A ceiling is a parent's grant to a child, and no session with a parent raises its own.";
  const ask = 'Ask with agent_request_depth, naming the work that needs the levels, and';
  if (!held) return `${head} ${ask} your parent answers with agent_patch on you. Nothing changed.`;
  const { parent, child } = held;
  const name = ownName(parent);
  const verb = holdingOf(child) === 'started' ? 'spawned' : 'adopted';
  const freeing = book?.freed;
  const after = freeing && freeing.at < child.startedAt ? `, after ${freeing.by === sessionAddress(parent) ? 'it' : freeing.byName} freed it at ${freeing.at}: the adoption made it a child again` : '';
  return `${head} This session has one: ${name} (${parent.id}) holds it as ${child.name}, and ${verb} it at ${child.startedAt}${after}. ${ask} ${name} answers with agent_patch on you. Nothing changed.`;
}

/** A session's name as its freed child reads it. */
function ownName(record: ParentRecord): string {
  const own = record.childId ? localParentOf(record.childId)?.child.name : undefined;
  if (own) return own;
  const holder = holderOf(record);
  return holder.kind === 'session' ? `${holder.harness} session ${holder.session}` : otherHolder(holder);
}


/**
 * A freeing the daemon makes for a record that is leaving, where the child has
 * exited: no session is left to reach, so the pair and the history are written
 * and the notice is skipped. Nothing else changes.
 */
export interface FreeHeldOptions {
  exited?: boolean;
}

/** Why a child cannot be freed now, or undefined. `asked` words the refusal for the session that asked. */
function refusal(child: ChildRecord, asked: FreeInitiator, options: FreeHeldOptions = {}): string | undefined {
  // Whether this parent may free the child at all is authority's to answer (issue #279).
  const refused = authorityRefusal(child, 'free');
  if (refused) return asked === 'child' ? `${refused} A session Bellwether adopted cannot free itself, because nothing in it holds an address.` : refused;
  // The child has exited and its record is leaving: the remaining checks read a
  // live session's policy, which nothing can act on afterwards.
  if (options.exited) return undefined;
  if (heldByAdoption(child) && !child.session) return `${child.name} is an adopted session whose harness session herdr has not reported, so nothing would find its peer address after the freeing. Adopt it again once herdr reports the session, and then free it.`;
  if (child.exitedAt) return asked === 'child' ? `${child.name} has exited, so there is no session left to free. Nothing changed.` : `${child.name} has exited, so there is no session for an address to reach. Resume it with agent_spawn and resume first.`;
  if (isMoving(child)) return `${child.name} is crossing to another machine. Free it once the crossing ends.`;
  if (child.restartRequestedAt) return `${child.name} has a restart pending. Free it once the restart ends.`;
  if (child.teleportRequest) return `${child.name} has a teleport pending. Free it once the teleport ends.`;
  if (child.retireRequestedAt) return `${child.name} asked to be retired, which its parent's daemon carries out once it exits. Freeing would leave that retirement with no owner.`;
  const brief = unreadBrief(child);
  if (brief) {
    const tail = asked === 'child' ? 'Read or answer the brief first, and then ask again: freeing you now would leave a brief that nobody delivers.' : 'Free it once it has read the brief.';
    return `${child.name} has not read its brief (brief ${brief.n}, written at ${brief.at}), and nothing on its record shows it did: no report and no finished turn since. ${tail}`;
  }
  // A live grant is a value this parent put on the child's machine, and the
  // record that closes it leaves the registry with the freeing (issue #322).
  const live = secretLedger(child).grants.filter((grant) => !grant.revokedAt && !grant.failed && Date.parse(grant.until) > Date.now());
  if (live.length) {
    const names = live.map((grant) => `${grant.name}, until ${grant.until}`).join('; ');
    const them = live.length === 1 ? 'it' : 'them';
    const what = `${child.name} holds ${live.length === 1 ? 'a live secret grant' : `${live.length} live secret grants`} (${names}).`;
    const closes = `The record that closes ${them} would leave this registry with the freeing, so`;
    return asked === 'child'
      ? `${what} ${closes} ask your parent to revoke ${them} with secret_revoke first, or wait until ${live.length === 1 ? 'its ceiling' : 'their ceilings'} passes, and ask again.`
      : `${what} ${closes} revoke ${them} with secret_revoke first, or wait until ${live.length === 1 ? 'its ceiling' : 'their ceilings'} passes, and free the child afterwards.`;
  }
  return undefined;
}

/** The child in a registry a target names: its id, its name or its pane. */
function childNamed(record: ParentRecord, target: string): ChildRecord | undefined {
  return childById(record, target) ?? record.children.find((entry) => entry.agentName === target);
}

/** Whether a registry's live children include what a target names. */
export function childNamedLive(record: Pick<ParentRecord, 'children'> | undefined, target: string): boolean {
  return (record?.children ?? []).some((entry) => entry.id === target || entry.name === target || entry.paneId === target || entry.agentName === target);
}

/** Whether an owner's book names a peer with the pair's token, so the two can reach each other. */
function armed(owner: string, peer: string, token: string): boolean {
  const entry = readPeerBook(owner)?.peers.find((each) => each.address === peer);
  return !!entry && tokensMatch(token, entry.token);
}

/**
 * The session on the other side of a freeing: the one whose registry held the
 * child. It answers to more than one address, because a session can carry both
 * an adoption's child id and its own registry id (issues #337, #347).
 */
export interface FreeingParty {
  /** The address this freeing's records use for the party. */
  by: string;
  /** Every address the party's peer book can name it by (issue #394). */
  addresses: readonly string[];
  /** Its harness session, for a record that names no address this machine kept. */
  session?: string;
}

/** The party a parent record frees from: its addresses, and its harness session. */
function partyOf(record: ParentRecord, ...named: (string | undefined)[]): FreeingParty {
  const held = sessionIfWhole(record);
  return { by: sessionAddress(record), addresses: sessionAddresses(record, ...named), ...(held ? { session: held.session } : {}) };
}

/** Whether a child record names the party that freed its owner: one of the party's addresses, or its harness session (issue #394). */
export function namesParty(child: ChildRecord, party: FreeingParty): boolean {
  if (party.addresses.includes(child.id)) return true;
  return !!(party.session && child.session && sameSessionSpelling(party.session, child.session.value));
}

/**
 * The registry records on this machine that stand for one session: the one its
 * harness session names exactly, and the one its child id, peer address or a
 * live connection names, since a session can answer to either and a record
 * with no reported session has only its child id (issues #337, #347, #394).
 */
export function ownRecordsOf(session: string | undefined, addresses: readonly string[], connected: readonly string[] = []): ParentRecord[] {
  return recordsWhere((record) => (session !== undefined && sessionIfWhole(record)?.session === session) || namesOneOf(record, addresses, connected));
}

/**
 * The registry records a freed session's own registry can be under, with its
 * harness session compared by the identity both spellings carry: herdr can
 * report a pi child's session as its transcript's path while the record keeps
 * the id its adapter said hello with (issue #358). Matching a mirror needs
 * this, since nothing else names that record (issue #394).
 */
function recordsOfSession(session: string | undefined, addresses: readonly string[], connected: readonly string[]): ParentRecord[] {
  return recordsWhere((record) => (session !== undefined && sameHeld(record, session)) || namesOneOf(record, addresses, connected));
}

/** Whether a record's session is the one named, in either spelling. A workflow's record names none. */
function sameHeld(record: ParentRecord, session: string): boolean {
  const held = sessionIfWhole(record);
  return !!held && sameSessionSpelling(held.session, session);
}

function recordsWhere(match: (record: ParentRecord) => boolean): ParentRecord[] {
  return listParents().filter(match);
}

function namesOneOf(record: ParentRecord, addresses: readonly string[], connected: readonly string[]): boolean {
  return addresses.includes(record.id) || connected.includes(record.id) || (record.childId !== undefined && addresses.includes(record.childId)) || (record.peerAddress !== undefined && addresses.includes(record.peerAddress));
}

/** A child record a freeing took out of a freed session's own registry (issue #394). */
export interface MirrorDrop {
  ownerId: string;
  childId: string;
  name: string;
}

/**
 * Drop every child record of a freed session that names the party which freed
 * it (issue #394). While such a record stands, the freed session still holds
 * that party as a child: the party's turns arrive as a child's idle, blocked
 * and stalled notices, `agent_list` offers it, and the retirement path takes
 * its name and would close a tab on another machine for a session it does not
 * own. The match is the address set the peer book uses and the harness
 * session, never one id alone, because a session can carry two.
 *
 * The owners are found from the session the freeing names, its addresses and
 * the daemon's connections, since a mirror is a record of the session that
 * was freed and nothing else links the two.
 */
export function dropMirrors(session: string | undefined, addresses: readonly string[], party: FreeingParty, forget?: (ownerId: string, childId: string) => void, log?: (message: string) => void, connected: readonly string[] = []): MirrorDrop[] {
  const dropped: MirrorDrop[] = [];
  for (const owner of recordsOfSession(session, addresses, connected)) {
    const mirrors = owner.children.filter((child) => namesParty(child, party));
    if (!mirrors.length) continue;
    mutateParent(owner.id, (kept) => {
      kept.children = kept.children.filter((child) => !namesParty(child, party));
    });
    for (const mirror of mirrors) {
      forget?.(owner.id, mirror.id);
      dropped.push({ ownerId: owner.id, childId: mirror.id, name: mirror.name });
      log?.(`free: ${owner.id} no longer holds ${mirror.name} (${mirror.id}), the session that freed it`);
    }
  }
  return dropped;
}

/**
 * End one supervision, under the child's lock. Everything is checked before
 * anything is written, and a far child's machine records the freeing first,
 * so a far refusal leaves this side as it was. `asked` says who asked, and
 * every record this writes keeps it, so `agent_list` and doctor say who freed
 * whom without guessing.
 */
async function freeUnderLock(hooks: FreeHooks, parentId: string, childId: string, asked: FreeInitiator, reason: string | undefined, callerChildId?: string, options: FreeHeldOptions = {}): Promise<string> {
  // Read again under the lock, so a resume, restart or move that ran first is seen.
  const record = readParent(parentId);
  const child = record ? childNamed(record, childId) : undefined;
  if (!record || !child) throw new FreeRefused(`${childId} left this session's registry before the freeing could take the lock.`);
  const why = refusal(child, asked, options);
  if (why) throw new FreeRefused(why);
  const at = new Date().toISOString();
  const token = newPeerToken();
  const by = sessionAddress(record);
  const byName = ownName(record);
  // The party is the session whose registry holds the child, whichever side asked: the child's own registry may hold it as a child of its own (issue #394).
  const party = partyOf(record, asked === 'parent' ? callerChildId : undefined);
  const host = hostOf(child);
  const whyItLeft = reason?.trim() || undefined;
  const marker = asked === 'child' ? { askedBy: 'child' as const } : {};
  const note = whyItLeft ? ` (${whyItLeft})` : '';
  // The mirror records the freeing dropped on the child's machine, whose ids name the claims the freed session left here (issue #397).
  let farDropped: readonly DroppedMirror[] = [];

  // The child's own record, on its own machine.
  if (host === LOCAL_HOST) {
    addPeer({ address: child.id, name: child.name }, { address: by, name: byName, token, since: at, relation: 'former-parent', host: LOCAL_HOST, registryId: record.id, ...marker }, { at, by, byName, ...(whyItLeft ? { reason: whyItLeft } : {}), ...marker, name: child.name, kind: child.kind, ...(child.cwd ? { cwd: child.cwd } : {}), ...(child.session ? { session: child.session.value } : {}), ...(child.briefs?.length ? { briefs: child.briefs } : {}) });
  } else if (child.exitedAt) {
    // The child exited on its own machine, which dropped its relay record then,
    // so there is nothing left there to arm and nobody a peer message could
    // reach. The freeing finishes here, where the record is.
  } else if (hooks.relayFree) {
    try {
      farDropped = await hooks.relayFree(host, { parentId: record.id, childId: child.id, token, by, byName, at, ...(whyItLeft ? { reason: whyItLeft } : {}), ...marker, ...(child.session ? { session: child.session.value } : {}), byAddresses: party.addresses, ...(party.session ? { bySession: party.session } : {}) });
    } catch (error) {
      // A machine that answers that it holds no running child for it says the
      // same thing the record does: the session is gone there, and the freeing
      // needs nothing from it. Any other answer may have left the far side
      // changed, so the refusal claims nothing about that machine (issue #564).
      if (!unheldAnswer((error as Error).message)) {
        throw new FreeRefused(`Freeing ${child.name} stopped before this session changed anything: ${(error as Error).message.replace(/\.$/, '')}. This session still holds ${child.name}, and a free once the machine answers finishes the job.`);
      }
      hooks.log?.(`free: machine ${host} holds no running child ${child.name} (${child.id}), so the freeing finishes here`);
    }
  } else {
    // A live child on another machine without a relay would keep running with
    // nothing here able to write its book, so the freeing is refused.
    throw new FreeRefused(`${child.name} runs on machine ${host}, and this session holds no relay link to record the freeing there.`);
  }
  // The parent's entry for its former child.
  addPeer({ address: by, name: byName }, { address: child.id, name: child.name, token, since: at, relation: 'freed-child', host, kind: child.kind, ...marker });
  // The freeing reports success only when both books it wrote name the pair, so
  // a success is a pair that can reach each other, whatever address its
  // adapter names it by (issue #337). A far child's own book is checked on its
  // machine, and that machine refuses the freeing there instead.
  if (host === LOCAL_HOST && !armed(child.id, by, token)) throw new FreeRefused(`Freeing ${child.name} stopped before the pair could be armed: the peer record this machine wrote for ${child.name} does not name ${byName} (${by}). This session still holds ${child.name}.`);
  if (!armed(by, child.id, token)) throw new FreeRefused(`Freeing ${child.name} stopped before the pair could be armed: this session's own peer record does not name ${child.name} (${child.id}). This session still holds ${child.name}.`);
  // A written entry keeps the stage that turned the child into a peer: the
  // address it answers to from now on, and who let it go (issue #501). A far
  // child's entry is written by its own machine, which records the freeing there.
  if (host === LOCAL_HOST) learnFreed(cardOfChild(child), { peer: { address: child.id, name: child.name }, by: { address: by, name: byName, host: LOCAL_HOST }, at }, { launch: true });
  // The child leaves the registry. Its history keeps who it was, and nothing of its briefs, events or reports.
  const entry: FreedChild = { id: child.id, name: child.name, kind: child.kind, harness: child.harness, host, ...(child.cwd ? { cwd: child.cwd } : {}), startedAt: child.startedAt, ...(child.session ? { session: child.session } : {}), paneId: child.paneId, freedAt: at, freedBy: asked === 'child' ? child.id : by, ...(whyItLeft ? { reason: whyItLeft } : {}) };
  mutateParent(record.id, (kept) => {
    kept.children = kept.children.filter((each) => each.id !== child.id);
    kept.freed = [...(kept.freed ?? []).filter((each) => each.id !== child.id), entry];
  });
  // An adopted session said hello without a child id, so its own record takes the one it now has: that is how its daemon finds its peer address after the registry lets it go.
  const connected = hooks.ownRecords?.(child) ?? [];
  // Its ceiling was on the child record that just left, so its own record keeps it, and never a lower one (issue #796).
  for (const record of ownRecordsOf(child.session?.value, [child.id], connected)) {
    mutateParent(record.id, (kept) => {
      kept.childId = child.id;
      kept.peerAddress = child.id;
      kept.maxDepth = Math.max(kept.maxDepth ?? 0, ceilingOf(child));
    });
  }
  // Its own record may hold the party as a child of its own, and that mirror would keep delivering the party's turns as a child's (issue #394). A far child's own record is on its machine, which the request above asks to drop it there.
  const dropped = host === LOCAL_HOST ? dropMirrors(child.session?.value, [child.id], party, hooks.forget, hooks.log, connected) : farDropped;
  // The claims that session left on panes here go with the mirrors it dropped there, since no parent of it stays here to end them (issue #397).
  releaseClaims(dropped, hooks.log);
  // A far child's brief is on its own machine: the copy here was the parent's.
  if (host !== LOCAL_HOST) removeBriefCopies(child.briefs);
  hooks.forget?.(record.id, child.id);
  hooks.log?.(`free: ${record.id} freed ${child.name} (${child.id})${host === LOCAL_HOST ? '' : ` on machine ${host}`}${asked === 'child' ? ', at its own request' : ''}`);

  if (asked === 'child') {
    // The parent hears of it once, in its own spool, and then nothing more about the child.
    acceptPeerMessage(record.id, { from: child.id, name: child.name, kind: child.kind, id: `m-${crypto.randomBytes(4).toString('hex')}` }, `${child.name} freed itself from this session at ${at}${note}. It is a peer at address ${child.id}, and its turns no longer start yours. Reach it with peer_send to ${child.id}.`);
    const notice = `You were freed at your own request at ${at}${note}: ${byName} recorded it. You are a peer at address ${child.id}. ${byName} no longer hears your turns, holds your briefs or takes your reports, and parent_report, agent_request_depth and request_retirement are gone from your tools. ${FREED_DEPTH_RAISE} Reach ${byName} with peer_send to ${by}, and it reaches you the same way.`;
    const lines = [
      `You are free: you left ${byName}'s registry and are now a peer at address ${child.id}.`,
      `${byName} no longer hears your turns, holds your briefs or takes your reports. parent_report, agent_request_depth and request_retirement are gone from your tools.`,
      FREED_DEPTH_RAISE,
      `Reach ${byName} with peer_send to ${by}, and it reaches you the same way.`,
      'Your former parent heard once, and its events about you stop here. Freeing cannot be undone, and neither of you can free the other again.',
    ];
    // A local child reads the answer above. A far one hears it as a message, because the daemon that freed it answers the outbox, not the session.
    if (host !== LOCAL_HOST) {
      try {
        const told = await peerSend(hooks, { address: by, registryId: record.id, name: byName }, child.id, notice, 'Bellwether, for your freed child');
        lines.push(told.replace(/^Sent to [^:]+: /, 'Your own Bellwether on that machine was told: '));
      } catch (error) {
        lines.push(`Your own Bellwether on that machine could not be told: ${(error as Error).message}`);
      }
    }
    return lines.join('\n');
  }

  const lines = [
    `${child.name} is free: it left this session's registry and is now a peer at address ${child.id}. Its events no longer start your turns, its briefs went with it, and it reports to nobody.`,
    `Reach it with peer_send to ${child.id}. It reaches you at ${by}.`,
  ];
  const notice = `You were freed by ${byName} at ${at}${note}. You are no longer its child: it no longer hears your turns, holds your briefs or takes your reports, and parent_report is gone from your tools. ${FREED_DEPTH_RAISE} You are a peer at address ${child.id}. Reach ${byName} with peer_send to ${by}, and it reaches you the same way.`;
  if (hooks.notice === false || options.exited) return lines.join('\n');
  try {
    const told = await peerSend(hooks, { address: by, registryId: record.id, name: byName }, child.id, notice, 'Bellwether, for your former parent');
    lines.push(told.replace(/^Sent to [^:]+: /, 'It was told: '));
  } catch (error) {
    lines.push(`It was not told: ${(error as Error).message}`);
  }
  return lines.join('\n');
}

/**
 * Free one child of a parent session, from the parent's side.
 */
export async function freeChild(hooks: FreeHooks, parentId: string, caller: CallerIdentity, input: { child: string; reason?: string }): Promise<string> {
  const first = readParent(parentId);
  if (!first) throw new Error(`No Bellwether registry for ${parentId}.`);
  const known = freedEntry(first, input.child);
  if (known && !childNamed(first, input.child)) throw new Error(freedNotice(known));
  const target = childNamed(first, input.child);
  if (!target) throw new Error(`No child of this session matches "${input.child}". Call agent_list to see them.`);
  return withChildLock(
    target.id,
    `${target.name} (child ${target.id})`,
    'free',
    () => freeUnderLock(hooks, parentId, target.id, 'parent', input.reason, caller.childId),
    undefined,
    undefined,
    { action: 'freed' },
  );
}

/**
 * Free one child of a parent session by id, for a caller that already decided:
 * a retirement disposing of the children it holds, or a prune whose record no
 * session owns. It takes the child lock the other freeings take, so a resume
 * that holds the child is never overtaken.
 */
export async function freeHeldChild(hooks: FreeHooks, parentId: string, childId: string, reason: string, callerChildId?: string, options: FreeHeldOptions = {}): Promise<string> {
  return withChildLock(
    childId,
    childId,
    'free',
    () => freeUnderLock(hooks, parentId, childId, 'parent', reason, callerChildId, options),
    undefined,
    undefined,
    { action: 'freed' },
  );
}

/**
 * End the supervision of the child that asked, from the child's side. The
 * child names itself or its parent; either way the parent's registry here is
 * the record that changes, and both books and the history say the child
 * asked. A child whose record another machine holds asks through that
 * machine's relay outbox instead, and the daemon that holds the record runs
 * this same function when it collects the request.
 */
export async function freeSelfFromParent(hooks: FreeHooks, childId: string, input: { reason?: string } = {}): Promise<string> {
  const alive = localParentOf(childId);
  const already = alive ? undefined : freedOf(childId);
  if (already) throw new FreeRefused(alreadyFree({ ...already, freed: already.freed ? { byName: already.freed.byName, ...(already.freed.askedBy ? { askedBy: already.freed.askedBy } : {}) } : undefined, peers: already.peers }));
  const found = localParentOf(childId);
  if (!found) throw new FreeRefused(`This machine's registry holds no parent for child ${childId}, so there is no supervision here to end.`);
  return withChildLock(
    childId,
    `${found.child.name} (child ${childId})`,
    'free',
    () => freeUnderLock(hooks, found.parent.id, childId, 'child', input.reason),
    undefined,
    undefined,
    { action: 'freed' },
  );
}

/**
 * Give a session back the address a freeing gave it, when the record its daemon
 * serves it under no longer names it. A session that reconnects after a freeing
 * finds its peer book there, and its daemon serves its connection by that
 * address, so a peer on another machine reaches it (issue #347).
 */
export function restorePeerAddress(parentId: string, session: string | undefined): void {
  const record = readParent(parentId);
  if (!record || record.peerAddress) return;
  const book = freedBookOfSession(session);
  if (!book) return;
  mutateParent(parentId, (kept) => {
    kept.peerAddress = book.address;
    // The address is the child id the start gave it, which its hello never carried.
    if (!kept.childId) kept.childId = book.address;
  });
}

/** Remove the parent's own copies of a far child's briefs, which sit under this machine's prompts directory. */
function removeBriefCopies(briefs: readonly ChildBrief[] | undefined): void {
  const dir = promptsDir();
  for (const brief of briefs ?? []) {
    if (!brief.file.startsWith(`${dir}/`)) continue;
    fs.rmSync(brief.file, { force: true });
  }
}

export interface PeerHooks {
  inbox?: Inbox;
  /** A message to a freed child on another machine, over the relay link, with the pair's token. */
  relayPeer?: (host: string, parentId: string, childId: string, message: InboxMessage, peer: { from: string; token: string }) => Promise<RelayMessageAnswer>;
  /** The machines whose relay link is open now, asked when no session here answers to the address (issue #347). */
  relayHosts?: () => string[];
  /**
   * Whether two spellings name one machine. Without it, one spelling of a
   * machine is asked even when the entry names it by the other, which reaches
   * no session and spends the fan-out's deadline (issue #396).
   */
  sameHost?: (a: string, b: string) => boolean;
  /** How long the fan-out to those machines may take before a machine that has not answered is named as such. Default `PEER_FANOUT_MS`. */
  fanoutMs?: number;
}

/**
 * How long a peer message waits for the machines whose link is open, across the
 * whole fan-out (issue #347). A machine can be reachable and still not answer,
 * and a `peer_send` must answer either way, so the wait ends and the refusal
 * names the machines that stayed quiet.
 */
export const PEER_FANOUT_MS = 15_000;

/**
 * A far daemon's refusal, worded so a reader does not take it for this
 * machine's own: "this machine" is the one the message crossed to (issue #823).
 */
function farWording(reason: string, host: string): string {
  return reason.replace(/^this machine holds no running child/, `machine ${host} holds no running child`);
}

/** Who sends a peer message: the sender's address, its registry id here, and its name. */
export interface PeerSelf {
  address: string;
  registryId: string;
  name: string;
}

/** A freed child's session, as the daemon's inbox addresses it. */
function sessionOf(entry: PeerEntry): ChildRecord {
  const at = new Date().toISOString();
  return { id: entry.address, name: entry.name, kind: entry.kind ?? 'claude', harness: entry.kind ?? 'claude', paneId: '', host: entry.host ?? LOCAL_HOST, ...acquired('spawn'), ...firstPlacement({ at }), lastStatus: 'idle', ...firstTurn({ at }), depth: 1 };
}

/**
 * Ask each machine whose link is open to put the message in the session of the
 * address, and take the first that does. A peer whose entry names this machine
 * but whose session runs elsewhere is reached this way, with the token the
 * entry holds, rather than refused by a daemon that never held it (issue #347).
 * A machine that holds no such child refuses, and the next one is asked. The
 * whole fan-out shares one deadline, and a machine that has not answered by
 * then takes its place in the refusal with the words "did not answer", so a
 * quiet machine never passes for one that answered (issue #347).
 */
async function relayWherever(
  hooks: PeerHooks,
  entry: PeerEntry,
  self: PeerSelf,
  message: InboxMessage,
): Promise<{ answer: RelayMessageAnswer; host: string } | { why: string[] }> {
  const send = hooks.relayPeer;
  if (!send || !hooks.relayHosts) return { why: [] };
  const same = hooks.sameHost ?? ((a: string, b: string) => a === b);
  const hosts = hooks.relayHosts().filter((host) => !same(host, entry.host ?? LOCAL_HOST));
  if (!hosts.length) return { why: [] };
  const ms = hooks.fanoutMs ?? PEER_FANOUT_MS;
  type Attempt = { host: string; answer: RelayMessageAnswer } | { host: string; why: string };
  const attempts = hosts.map(async (host): Promise<Attempt> => {
    try {
      return { host, answer: await send(host, self.registryId, entry.address, message, { from: self.address, token: entry.token }) };
    } catch (error) {
      return { host, why: (error as Error).message };
    }
  });
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), ms);
  });
  const why: string[] = [];
  const live = new Set(attempts.map((_, at) => at));
  try {
    while (live.size) {
      const races: Promise<{ at: number; result: Attempt } | 'expired'>[] = [
        ...[...live].map((at): Promise<{ at: number; result: Attempt }> => (attempts[at] as Promise<Attempt>).then((result) => ({ at, result }))),
        expired,
      ];
      const settled = await Promise.race(races);
      if (settled === 'expired') break;
      live.delete(settled.at);
      if ('answer' in settled.result) {
        if (settled.result.answer.delivered) return { answer: settled.result.answer, host: settled.result.host };
        why.push(`machine ${settled.result.host}: ${settled.result.answer.reason}`);
      } else {
        why.push(`machine ${settled.result.host}: ${settled.result.why}`);
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
  // A machine still out when the deadline passed is named, never dropped: a refusal that leaves one out reads as though it had answered.
  for (const at of live) why.push(`machine ${hosts[at]}: did not answer within ${Math.round(ms / 100) / 10} s`);
  return { why };
}

/**
 * Send a message to an address the sender's book holds. The daemon that holds
 * the target's record checks the pair's token: this one for a target on this
 * machine, the far one for a freed child there. A message to a former parent
 * on another machine goes through that machine's relay outbox instead, which
 * the daemon answers before this runs.
 */
export async function peerSend(hooks: PeerHooks, self: PeerSelf, to: string, text: string, from?: string): Promise<string> {
  const book = readPeerBook(self.address);
  const entry = findPeer(book, to);
  if (!book || !entry) throw new Error(unknownPeer(book, to));
  const id = `m-${crypto.randomBytes(4).toString('hex')}`;
  const at = new Date().toISOString();
  const message: InboxMessage = { id, from: from ?? `your peer ${self.name} (${self.address})`, text, at };
  if (entry.relation === 'peer') return linkedSend(hooks, self, entry, message);
  if (entry.relation === 'freed-child') {
    let answer: RelayMessageAnswer | undefined;
    let how = entry.host ?? LOCAL_HOST;
    if ((entry.host ?? LOCAL_HOST) === LOCAL_HOST) {
      // This machine checks the pair's token against the target's book, which only it holds when the target runs here.
      if (readPeerBook(entry.address)) {
        try {
          verifyPeer(entry.address, self.address, entry.token);
        } catch (error) {
          throw new Error(`${entry.name} did not get the message: ${(error as Error).message}. Nothing was sent.`);
        }
        if (!hooks.inbox) throw new Error(`No Bellwether daemon carries this call, so ${entry.name}'s session cannot be reached.`);
        answer = await hooks.inbox(self.registryId, sessionOf(entry), message);
      }
      // No session here answers to that address: the freed child may run on a machine this daemon holds open, whose own book checks the token.
      if (!answer?.delivered) {
        const elsewhere = await relayWherever(hooks, entry, self, message);
        if ('answer' in elsewhere) {
          answer = elsewhere.answer;
          how = elsewhere.host;
        } else {
          const why = answer ? answer.reason.replace(/[.\s]+$/, '') : `this machine holds no peer record for ${entry.address}`;
          const asked = elsewhere.why.length ? ` The machines whose link is open answered: ${elsewhere.why.join('; ')}.` : ' No relay link to the machine that holds it is open.';
          throw new Error(`${entry.name}'s session did not take the message: ${why}.${asked} Nothing was typed, because a peer's pane is not yours.`);
        }
      }
    } else {
      if (!hooks.relayPeer) throw new Error(`${entry.name} runs on machine ${entry.host}, and this session holds no relay link to reach it.`);
      answer = await hooks.relayPeer(entry.host as string, self.registryId, entry.address, message, { from: self.address, token: entry.token });
    }
    // A peer's pane is not the sender's to type into, so a message the session did not take stops here.
    if (!answer?.delivered) throw new Error(`${entry.name}'s session did not take the message: ${answer?.reason ? farWording(answer.reason, how) : 'no session answered'}. Nothing was typed, because a peer's pane is not yours.`);
    if (answer.unanswered) return `Sent to ${entry.name}: pushed to ${entry.name}'s session as message ${id}, which ${answer.unanswered.replace(/^its session /, '')}. Nothing was typed.`;
    return `Sent to ${entry.name}: ${entry.name}'s session took it as message ${id}${answer.via && answer.via !== 'session' ? `, through ${answer.via}` : ''}${how !== LOCAL_HOST ? ` on machine ${how}` : ''}.`;
  }
  // To a former parent on this machine: its daemon takes the message as an event for that session's next turn.
  if ((entry.host ?? '') !== LOCAL_HOST || !entry.registryId) throw new Error(`${entry.name} runs on another machine, and a message to it waits in this machine's relay outbox, which this call could not reach.`);
  try {
    verifyPeer(entry.address, self.address, entry.token);
  } catch (error) {
    throw new Error(`${entry.name} did not get the message: ${(error as Error).message}. Nothing was sent.`);
  }
  acceptPeerMessage(entry.registryId, { from: self.address, name: self.name, kind: readPeerBook(self.address)?.freed?.kind ?? 'agent', id }, text);
  const target = readParent(entry.registryId);
  const waits = target ? heldReason(target) : undefined;
  if (waits) return heldAnswer(entry, id, waits, LOCAL_HOST);
  return `Sent to ${entry.name} (${entry.address}) as message ${id}: it reaches that session as an event at its next turn.`;
}

/**
 * A message to a peer that agent_peer linked (issue #686). It reaches the
 * target's session as an event at its next turn, through the spool of the
 * daemon that holds the target's book, which checks the pair's token first:
 * this daemon for a target here, the far daemon for one this machine dials.
 * A target that linked from another machine dials this one, so the daemon
 * routes that message through this machine's relay outbox before this runs.
 */
async function linkedSend(hooks: PeerHooks, self: PeerSelf, entry: PeerEntry, message: InboxMessage): Promise<string> {
  const host = entry.host;
  if (!host) throw new Error(`${entry.name} linked with you from another machine, and a message to it waits in this machine's relay outbox, which this call could not reach. Nothing was sent.`);
  let answer: RelayMessageAnswer | undefined;
  if (host === LOCAL_HOST) {
    answer = deliverLinked(entry.address, { from: self.address, token: entry.token }, message);
    if (!answer) throw new Error(`${entry.name} did not get the message: its record on this machine holds no link with ${self.address}. Nothing was sent.`);
  } else {
    if (!hooks.relayPeer) throw new Error(`${entry.name} runs on machine ${host}, and this session holds no relay link to reach it. Nothing was sent.`);
    answer = await hooks.relayPeer(host, self.registryId, entry.address, message, { from: self.address, token: entry.token });
  }
  if (!answer.delivered) throw new Error(`${entry.name} did not get the message: ${farWording(answer.reason, host).replace(/[.\s]+$/, '')}. Nothing was typed, because a peer's pane is not yours.`);
  if (answer.waits) return heldAnswer(entry, message.id, answer.waits, host);
  return `Sent to ${entry.name} (${entry.address}) as message ${message.id}${host === LOCAL_HOST ? '' : ` on machine ${host}`}: it reaches that session as an event at its next turn.`;
}

/** The answer to a peer message the target's spool keeps for a session that left, which never says Sent (issue #877). */
function heldAnswer(entry: PeerEntry, id: string, waits: string, host: string): string {
  return `Held for ${entry.name} (${entry.address}) as message ${id}${host === LOCAL_HOST ? '' : ` on machine ${host}`}: ${waits}. No running session has it yet.`;
}

/** Put a peer's message where a parent session's watcher reads it: the session's spool. */
export function acceptPeerMessage(registryId: string, peer: { from: string; name: string; kind: string; id: string }, text: string): void {
  acceptLinkedMessage(registryId, peer, text);
}
