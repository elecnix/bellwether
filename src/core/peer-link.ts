// Linking two running sessions as peers (issue #686). A freeing makes a peer
// out of a child and leaves its parent the other side of the pair. agent_peer
// makes the same pair out of any two sessions and changes nothing else: no
// registry gains or loses a child, no session gains or loses a parent, and no
// watcher, roster or report route reads the pair. Each side gets one entry in
// its own peer book with the pair's token, the target hears once who linked
// to it, and from then on peer_send carries messages both ways.
//
// A target on another machine is reached over the relay this machine's daemon
// dials, as an adoption is: that machine writes the target's book there, and
// the link stays open while the pair stands, because the far side never dials
// back. A message from the far side waits in its machine's relay outbox under
// the caller's registry id, as a freed child's message to its former parent
// does.
//
// A link to a session the caller neither holds nor is held by needs that
// session's consent (issue #836). The first call writes a request into the
// target's book and tells the target once; nothing else from the caller
// reaches it. The link forms only when the target calls agent_peer back,
// which both sides asking for the link amounts to, and a decline stands for
// PEER_ASK_WINDOW_MS. A link made before the consent step stays a link.
import { chooseHolder, heldReason, recordedSessionOf } from './child-identity.ts';
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { adoptTarget } from './adopt.ts';
import { ChildBusyError, withChildLock } from './child-lock.ts';
import type { HerdrClient, HerdrPane } from './herdr-client.ts';
import { holderOf, requireSession, sessionIfWhole, otherHolder } from './holder.ts';
import { LOCAL_HOST, hostOf, machineNames } from './machine.ts';
import { sameSession } from './pane-fate.ts';
import { answerInWindow, askKept, askWindowEnds, asksNamed, asksWaiting, dropAsk, findAsk, linkPeerEntry, newPeerToken, ownedPeerBook, PEER_ASKS_WAITING_MAX, putAsk, readPeerBook, sessionAddress, sessionAddresses, tokensMatch, type PeerAsk, type PeerEntry } from './peers.ts';
import { localParentOf, writeReport } from './report.ts';
import { childById, listParents, readParent } from './registry.ts';
import { RelayAnswerLost } from './relay-answer.ts';
import { readRelayRecord } from './relay-records.ts';
import type { CallerIdentity, ParentRecord, PeerAbout } from './types.ts';
import type { InboxMessage, RelayMessageAnswer } from '../daemon/protocol.ts';
import { PEER_TOOL } from './tool-names.ts';
export { PEER_TOOL };


/** What the caller's daemon asks the daemon on the target's machine to write there. */
export interface RelayPeerAsk {
  /** The caller's registry id, which its daemon subscribes to in that machine's relay outbox. */
  parentId: string;
  /** The caller's address and name, which go in the target's book there. */
  by: string;
  byName: string;
  byKind: string;
  /**
   * The pair's token to write. A link asks once without one, as a probe: the
   * answer gives the target's address and the token its book already keeps
   * for the caller, and nothing is written, so the caller can offer the
   * token the pair already has rather than mint a second one.
   */
  token?: string;
  at: string;
  reason?: string;
  /** The pane herdr there reports the target in, and the session it holds, which names its record there. */
  paneId: string;
  session: string;
  /** What herdr there calls the agent in that pane, for a target whose record has no name of its own. */
  paneName?: string;
  /**
   * Set when the pair needs no consent from the caller's side: the caller
   * holds the target as its child, or its own book already keeps a link with
   * it, which a link made before the consent step heals (issue #836).
   */
  held?: boolean;
}

/** What the target's machine answers: the address the target goes by, its name, and the token its book keeps. */
export interface RelayPeerAnswer {
  address: string;
  name: string;
  kind: string;
  token: string;
  /** True when the target's book already named the caller as a peer, so nobody was told again. */
  already: boolean;
  /** For a probe the target's book answers: how its entry for the caller came to be, and since when. */
  relation?: PeerEntry['relation'];
  since?: string;
  /** Set by every daemon that asks a target's consent, so a caller refuses to link through one that would not (issue #836). */
  consent?: boolean;
  /** Set when the target's machine wrote a request and no link: when the caller asked, and whether it had asked already. */
  asked?: { at: string; again?: boolean };
  /** Set when the link answered a request the target had made of the caller. */
  accepted?: boolean;
}

/** What a target's answer to a request from a session on another machine leaves in this machine's relay outbox (issue #836). */
export interface PeerAnswerOut {
  /** The asker's registry id, whose daemon collects the answer. */
  registryId: string;
  /** The target, which answers. */
  from: { address: string; name: string; kind: string };
  /** The asker's address, and the pair's token when the target accepted. */
  /** `askedAt` names the request the answer answers, by the time the asker made it. */
  peer: { to: string; token: string; answer: 'accepted' | 'declined'; at: string; askedAt: string };
  text: string;
  toName: string;
}

export interface PeerLinkHooks {
  /** The herdr of a machine: this one for `local`. */
  clientFor: (host: string) => Promise<HerdrClient>;
  /** Ask the target's machine to write its side of the pair. Absent when the session holds no relay. */
  relayLink?: (host: string, ask: RelayPeerAsk) => Promise<RelayPeerAnswer>;
  /** Open or keep the relay links the peer books now need. */
  keepLinks?: () => void;
  /** Leave the answer to a request from another machine in this machine's relay outbox. Absent outside a daemon. */
  answerFar?: (answer: PeerAnswerOut) => Promise<string>;
  log?: (message: string) => void;
}

/** How long a link waits for another writer of one book to finish, which takes milliseconds. */
const BOOK_WAIT_MS = 2_000;

/**
 * Write one book under its own lock, so two links that touch it at once never
 * lose an entry between a read and a write. A writer that finds the lock held
 * waits for it, because the other writer is a link and ends in milliseconds.
 */
async function withBook<T>(address: string, work: () => T): Promise<T> {
  const deadline = Date.now() + BOOK_WAIT_MS;
  for (;;) {
    try {
      return await withChildLock(`peer-book:${address}`, `the peer book of ${address}`, 'agent_peer', async () => work(), Date.now, undefined, { action: 'written' });
    } catch (error) {
      if (!(error instanceof ChildBusyError) || Date.now() > deadline) throw error;
      await delay(20);
    }
  }
}

/** The address a session goes by: the address of a peer book it already has, or else its child id or registry id. */
export function addressOf(record: ParentRecord, childId?: string): string {
  return ownedPeerBook(sessionAddresses(record, childId))?.address ?? sessionAddress(record, childId);
}

/** What a session is called to a peer: its own name, the name its parent knows it by, or herdr's name for its pane. */
function nameOf(record: ParentRecord, paneName?: string): string {
  const asChild = record.childId ? localParentOf(record.childId)?.child.name : undefined;
  const known = record.agentName ?? asChild ?? paneName;
  if (known) return known;
  const holder = holderOf(record);
  return holder.kind === 'session' ? `${holder.harness} session ${holder.session}` : otherHolder(holder);
}


/**
 * The registry record on this machine that a session herdr reports in a pane
 * stands for, or undefined when no Bellwether adapter ever said hello from it.
 * Two records can name one session after a resume, and the one that names
 * the pane wins.
 */
export function recordOfSession(session: string, paneId?: string): ParentRecord | undefined {
  // A workflow's record runs no session, so no pane holds one of its.
  const matches = listParents().filter((record) => sameSession(session, sessionIfWhole(record)?.session ?? ''));
  return matches.find((record) => record.paneId === paneId) ?? (matches.length === 1 ? matches[0] : undefined);
}

/**
 * The record on this machine whose session goes by an address. Several
 * records can claim one child id, as a nested run's record did before the
 * daemon refused its claim, so the record that speaks for the id is the one
 * `chooseHolder` picks, never the first one listed (issue #877).
 */
export function recordOfAddress(address: string): ParentRecord | undefined {
  const records = listParents();
  const own = records.find((record) => record.id === address);
  if (own) return own;
  return chooseHolder(records.filter((record) => record.childId === address || record.peerAddress === address), recordedSessionOf(address, records));
}

function place(host: string): string {
  return host === LOCAL_HOST ? 'this machine' : `machine ${host}`;
}

/** The live agent a target names on a machine: by pane id, or by its herdr name when only one agent has it. */
async function liveAgent(client: HerdrClient, host: string, target: string): Promise<HerdrPane> {
  const agents = await client.agentList();
  const byPane = agents.find((pane) => pane.paneId === target);
  const byName = agents.filter((pane) => pane.name === target);
  if (!byPane && byName.length > 1) throw new Error(`More than one live agent on ${place(host)} is named ${target}. Name it by pane id: ${byName.map((pane) => pane.paneId).join(', ')}. Nothing was linked.`);
  const pane = byPane ?? byName[0];
  if (pane?.agent) return pane;
  const panes = await client.paneList().catch(() => []);
  if (panes.some((entry) => entry.paneId === target)) throw new Error(`Pane ${target} on ${place(host)} holds no agent herdr recognizes, so there is no session to link with. Nothing was linked.`);
  throw new Error(`No pane or live agent on ${place(host)} matches ${target}. Nothing was linked.`);
}

/** The notice a target reads once, in its session, when a session links with it. */
function noticeFor(byName: string, by: string, address: string, at: string, reason?: string): string {
  const why = reason ? ` (${reason})` : '';
  return `${byName} linked with you as a peer at ${at}${why}. Neither of you is the other's parent or child, and nothing about your parent or your children changed. Reach ${byName} with peer_send to ${by}, and it reaches you at ${address}.`;
}

/** Put a peer's message where a session's watcher reads it: the session's spool, as an event at its next turn. */
export function acceptLinkedMessage(registryId: string, peer: { from: string; name: string; kind: string; id: string; about?: PeerAbout }, text: string): void {
  writeReport({ parentId: registryId, childId: peer.from, childName: peer.name, status: 'progress', text, peer });
}

const messageId = (): string => `m-${crypto.randomBytes(4).toString('hex')}`;

/** The notice a target reads once when a session asks to link with it (issue #836). */
function askNoticeFor(byName: string, by: string, at: string, reason?: string): string {
  const why = reason ? `, because: ${reason}` : '';
  return [
    `${byName} asks to link with you as a peer${why}. It asked at ${at}.`,
    `Accept with agent_peer target=${by}: the two of you then reach each other with peer_send, and neither side's parent or children change.`,
    `Decline with agent_peer target=${by} decline=true. Until you accept, nothing else from ${byName} reaches you.`,
  ].join('\n');
}

/** The notice an asker reads once when its target accepts (issue #836). */
function acceptedNoticeFor(name: string, address: string, at: string): string {
  return `${name} accepted your link request at ${at}. Reach it with peer_send to ${address}. Neither side's parent or children changed.`;
}

/** The notice an asker reads once when its target declines (issue #836). */
function declinedNoticeFor(name: string, at: string, ends: string): string {
  return `${name} declined your link request at ${at}. Nothing was linked. Bellwether refuses a new request to ${name} before ${ends}, and ${name} won't see it.`;
}

/** What this session is called to a peer, with herdr's name for its own pane when its record keeps none. */
async function selfNameOf(hooks: PeerLinkHooks, record: ParentRecord): Promise<string> {
  const here = await hooks.clientFor(LOCAL_HOST).catch(() => undefined);
  const agents = here ? await here.agentList().catch(() => []) : [];
  return nameOf(record, agents.find((each) => each.paneId === record.paneId)?.name);
}

/** Whether a session holds the caller as its live child, so the pair already shares a holds link. */
function holdsAsChild(record: ParentRecord, address: string): boolean {
  return record.children.some((child) => child.id === address && !child.exitedAt);
}

/**
 * Record a request on the target's side, and tell the target once (issue
 * #836). A request that already waits is not told again, and a decline inside
 * its window refuses the request without telling the target.
 */
async function recordAsk(target: ParentRecord, address: string, name: string, kind: string, ask: RelayPeerAsk, fromAfar: boolean, log?: (message: string) => void): Promise<RelayPeerAnswer> {
  const entry: PeerAsk = { direction: 'in', address: ask.by, name: ask.byName, kind: ask.byKind, registryId: ask.parentId, at: ask.at, state: 'waiting', ...(ask.reason ? { reason: ask.reason } : {}), ...(fromAfar ? {} : { host: LOCAL_HOST }) };
  // The read and the write share the book's lock, so two asks of one target at once tell it once.
  const found = await withBook(address, (): PeerAsk | undefined => {
    const inbound = findAsk(readPeerBook(address), 'in', ask.by);
    if (!inbound) putAsk({ address, name }, entry);
    return inbound;
  });
  if (found?.state === 'declined') throw new Error(`${name} declined a link request from you at ${found.answeredAt ?? found.at}. Bellwether refuses another before ${askWindowEnds(found)}, and ${name} was not told of this one. Nothing was linked.`);
  const base = { address, name, kind, token: '', already: false, consent: true };
  if (found) return { ...base, asked: { at: found.at, again: true } };
  acceptLinkedMessage(target.id, { from: ask.by, name: ask.byName, kind: ask.byKind, id: messageId(), about: 'link-request' }, askNoticeFor(ask.byName, ask.by, ask.at, ask.reason));
  log?.(`peer: ${ask.byName} (${ask.by}) asked to link with ${name} (${address})`);
  return { ...base, asked: { at: ask.at } };
}

/**
 * Deliver a message to a session this machine holds, from a peer whose link
 * the session's book records, once the pair's token matches (issue #686).
 * Undefined when the book holds no link for the sender, so a freed pair's
 * message keeps the route it had.
 */
export function deliverLinked(to: string, peer: { from: string; token: string }, message: Pick<InboxMessage, 'id' | 'text'>): RelayMessageAnswer | undefined {
  const entry = readPeerBook(to)?.peers.find((each) => each.address === peer.from);
  if (!entry || entry.relation !== 'peer') return undefined;
  if (!tokensMatch(peer.token, entry.token)) return { delivered: false, reason: `the token for ${peer.from} does not match the one ${to}'s record keeps` };
  const owner = recordOfAddress(to);
  if (!owner) return { delivered: false, reason: `this machine holds no session that goes by ${to}` };
  acceptLinkedMessage(owner.id, { from: peer.from, name: entry.name, kind: entry.kind ?? 'agent', id: message.id }, message.text);
  // The spool keeps the message for a session that left, and the sender hears that it waits (issue #877).
  const waits = heldReason(owner);
  return { delivered: true, via: 'event', ...(waits ? { waits } : {}) };
}

/**
 * Write the target's side of a link on the machine that holds its record: the
 * one this daemon runs on. Both the local link and a far machine's
 * `relay-peer` come here, so the two write the same book the same way.
 */
export async function acceptPeerLink(ask: RelayPeerAsk, options: { fromAfar?: boolean; log?: (message: string) => void } = {}): Promise<RelayPeerAnswer> {
  const target = recordOfSession(ask.session, ask.paneId);
  if (!target) throw new Error(`The agent in pane ${ask.paneId} on ${options.fromAfar ? 'that machine' : 'this machine'} has no Bellwether session there: no adapter ever said hello from session ${ask.session}, so it has no record to keep a peer's address or read a peer's message. Nothing was linked.`);
  const address = addressOf(target);
  if (address === ask.by) throw new Error('A session cannot link with itself. Nothing was linked.');
  const name = nameOf(target, ask.paneName);
  const kind = requireSession(target, 'A peer link').harness;
  const book = readPeerBook(address);
  const known = book?.peers.find((peer) => peer.address === ask.by);
  // A probe writes nothing. A freeing's pair keeps its token to itself: the caller's own book holds the same one.
  if (!ask.token) return { address, name, kind, token: known?.relation === 'peer' ? known.token : '', already: !!known, consent: true, ...(known ? { relation: known.relation, since: known.since } : {}) };
  // The target consents when it holds the caller, when it asked the caller first, or when the pair is linked already (issue #836).
  const waiting = findAsk(book, 'out', ask.by);
  const askedFirst = waiting?.state === 'waiting' ? waiting : undefined;
  const consented = known?.relation === 'peer' || ask.held === true || holdsAsChild(target, ask.by) || !!askedFirst;
  if (!consented) return recordAsk(target, address, name, kind, ask, options.fromAfar === true, options.log);
  // A caller on another machine dials this one, so its entry names no host: a message to it waits in this machine's relay outbox.
  const entry: PeerEntry = { address: ask.by, name: ask.byName, token: ask.token, since: ask.at, relation: 'peer', registryId: ask.parentId, kind: ask.byKind, ...(options.fromAfar ? {} : { host: LOCAL_HOST }) };
  const kept = await withBook(address, () => {
    const written = linkPeerEntry({ address, name }, entry);
    // A link settles any request either side made of the other.
    dropAsk(address, 'out', ask.by);
    dropAsk(address, 'in', ask.by);
    return written;
  });
  if (!known) {
    const text = askedFirst ? acceptedNoticeFor(ask.byName, ask.by, ask.at) : noticeFor(ask.byName, ask.by, address, ask.at, ask.reason);
    acceptLinkedMessage(target.id, { from: ask.by, name: ask.byName, kind: ask.byKind, id: messageId() }, text);
    options.log?.(`peer: ${ask.byName} (${ask.by}) linked with ${name} (${address})${askedFirst ? ', which had asked for it' : ''}`);
  }
  return { address, name, kind, token: kept.token, already: !!known, consent: true, ...(askedFirst ? { accepted: true } : {}) };
}

/** Where a target named to agent_peer lives: its machine, and what herdr there calls it. */
interface Named {
  host: string;
  /** A pane id or a herdr name on that machine. */
  lookup: string;
  /** A session record on this machine the target already named, whose running pane herdr must still show. */
  record?: ParentRecord;
  /** Set when the target is the caller's own child, so the pair needs no consent (issue #836). */
  child?: boolean;
}

/** Read a target: a child of the caller, a session on this machine by address, or a pane or agent name on a machine. */
function named(record: ParentRecord, target: string, machine?: string): Named {
  const child = machine ? undefined : childById(record, target) ?? record.children.find((entry) => entry.agentName === target);
  if (child) {
    if (child.exitedAt) throw new Error(`${child.name} has exited, so there is no session to link with. Nothing was linked.`);
    return { host: hostOf(child), lookup: child.paneId, child: true };
  }
  const local = machine ? undefined : recordOfAddress(target);
  if (local) return { host: LOCAL_HOST, lookup: local.paneId ?? '', record: local };
  const parsed = adoptTarget(target, machine);
  return { host: parsed.host, lookup: parsed.target };
}

/**
 * Link the caller with one running session as peers, and change nothing
 * else (issue #686). The caller's book is written last, from the token the
 * target's side kept, so a link the target's machine refused leaves the
 * caller's book as it was. A target the caller neither holds nor is held by
 * gets a request instead, and the link forms when it calls back (issue #836).
 */
export async function linkPeer(hooks: PeerLinkHooks, parentId: string, caller: CallerIdentity, input: { target: string; machine?: string; reason?: string; decline?: boolean }): Promise<string> {
  const record = readParent(parentId);
  if (!record) throw new Error(`No Bellwether registry for ${parentId}, so this session has no record to keep a peer's address.`);
  const held = requireSession(record, 'agent_peer');
  const self = addressOf(record, caller.childId);
  const reason = input.reason?.trim() || undefined;
  // A request on this session's own book that the target names by its address is answered without herdr.
  const byAddress = input.machine ? undefined : findAsk(readPeerBook(self), 'in', input.target);
  if (byAddress && (input.decline || !byAddress.host)) return answerAsk(hooks, record, self, byAddress, input.decline === true);
  let reached: Reached;
  try {
    reached = await reach(hooks, record, self, byAddress?.address ?? input.target, input.machine, reason);
  } catch (error) {
    // A name that herdr does not know can still name the asker of a request this session keeps (issue #836).
    const named = input.machine ? [] : asksNamed(readPeerBook(self), 'in', input.target);
    if (named.length > 1) throw new Error(`${named.length} link requests come from sessions named ${input.target}: ${named.map((ask) => ask.address).join(', ')}. Name the one you mean by its address. Nothing changed.`);
    const only = named[0];
    if (!only && input.decline) throw new Error(`No link request from ${input.target} waits for your answer. Nothing changed.`);
    if (!only) throw error;
    if (input.decline || !only.host) return answerAsk(hooks, record, self, only, input.decline === true);
    reached = await reach(hooks, record, self, only.address, undefined, reason);
  }
  const { where, probe } = reached;
  // A request the target made of this session, found by the address the probe gave, makes this call an answer to it.
  const answering = findAsk(readPeerBook(self), 'in', probe.address);
  if (input.decline) {
    if (!answering) throw new Error(`No link request from ${probe.name} (${probe.address}) waits for your answer. Nothing changed.`);
    return answerAsk(hooks, record, self, answering, true);
  }
  // A request this session declined is no consent from it: a call back then asks the other side, as any first call does.
  const inbound = answering?.state === 'waiting' ? answering : undefined;
  if (inbound && !inbound.host) return answerAsk(hooks, record, self, inbound, false);
  return linkReached(hooks, record, self, reached, reason, inbound);
}

/** A target the call reached: its machine and pane, the ask that a link sends, and what the probe answered. */
interface Reached {
  where: Named;
  pane: HerdrPane;
  selfName: string;
  base: RelayPeerAsk;
  ask: (asked: RelayPeerAsk) => Promise<RelayPeerAnswer>;
  probe: RelayPeerAnswer;
}

/** Find the target's pane and session, and probe its book, which writes nothing. */
async function reach(hooks: PeerLinkHooks, record: ParentRecord, self: string, target: string, machine: string | undefined, reason: string | undefined): Promise<Reached> {
  const held = requireSession(record, 'agent_peer');
  const where = named(record, target, machine);
  const client = await hooks.clientFor(where.host);
  if (where.record) {
    const agents = await client.agentList();
    const targetSession = requireSession(where.record, 'A peer link').session;
    const running = agents.find((pane) => sameSession(pane.agentSessionId, targetSession));
    if (!running) throw new Error(`${where.record.agentName ?? where.record.id} has exited: herdr shows no pane holding session ${targetSession}, so there is no session to link with. Nothing was linked.`);
    where.lookup = running.paneId;
  }
  if (!where.lookup) throw new Error(`${target} names no pane. Nothing was linked.`);
  const pane = await liveAgent(client, where.host, where.lookup);
  const session = pane.agentSessionId;
  if (!session) throw new Error(`herdr has not reported the session in pane ${pane.paneId} on ${place(where.host)}, so nothing could find that session's record. Link it once herdr reports one. Nothing was linked.`);
  if (where.host === LOCAL_HOST && (pane.paneId === record.paneId || sameSession(session, held.session))) throw new Error('A session cannot link with itself: that pane is your own. Nothing was linked.');
  // A child named by its pane, here or on its machine, is still this session's child (issue #836).
  where.child ||= record.children.some((child) => !child.exitedAt && child.paneId === pane.paneId && machineNames.same(hostOf(child), where.host));
  const here = where.host === LOCAL_HOST ? client : await hooks.clientFor(LOCAL_HOST);
  const selfName = nameOf(record, (await here.agentList().catch(() => [])).find((each) => each.paneId === record.paneId)?.name);
  const base: RelayPeerAsk = { parentId: record.id, by: self, byName: selfName, byKind: held.harness, at: new Date().toISOString(), ...(reason ? { reason } : {}), paneId: pane.paneId, session, ...(pane.name ? { paneName: pane.name } : {}), ...(where.child ? { held: true } : {}) };
  const ask = (asked: RelayPeerAsk): Promise<RelayPeerAnswer> => {
    if (where.host === LOCAL_HOST) return acceptPeerLink(asked, hooks.log ? { log: hooks.log } : {});
    if (!hooks.relayLink) throw new Error(`${target} runs on machine ${where.host}, and this session holds no relay link to record the link there. Nothing was linked.`);
    return hooks.relayLink(where.host, asked);
  };
  const probe = await ask(base);
  return { where, pane, selfName, base, ask, probe };
}

/**
 * Whether the target is this session's own parent: its record here, or, for
 * a child whose parent runs on another machine, the parent its relay record
 * on this machine names (issue #836).
 */
export function isOwnParent(record: ParentRecord, address: string): boolean {
  if (!record.childId) return false;
  const here = localParentOf(record.childId)?.parent;
  if (here && (here.id === address || sessionAddresses(here).includes(address))) return true;
  return readRelayRecord(record.childId)?.parentId === address;
}

/** Link with a target the probe answered for, or ask it, after the checks a request needs. */
async function linkReached(hooks: PeerLinkHooks, record: ParentRecord, self: string, reached: Reached, reason: string | undefined, inbound: PeerAsk | undefined): Promise<string> {
  const { where, selfName, base, ask, probe } = reached;
  const myBook = readPeerBook(self);
  const mine = myBook?.peers.find((peer) => peer.address === probe.address);
  // A freeing's pair already reaches each other, and a link never rewrites it.
  if (mine && mine.relation !== 'peer') return already(mine);
  if (probe.already && probe.relation && probe.relation !== 'peer') return already({ address: probe.address, name: probe.name, since: probe.since ?? '', relation: probe.relation });
  if (mine && probe.already && mine.token === probe.token) return already(mine);
  // The pair needs the target's consent unless one side holds the other, a link already joins them, or the target asked first.
  const ownPair = !!where.child || isOwnParent(record, probe.address);
  const needsConsent = !ownPair && !mine && !(probe.already && probe.relation === 'peer') && !inbound;
  let reserved: PeerAsk | undefined;
  if (needsConsent) {
    if (!probe.consent) throw new Error(`${probe.name} runs on machine ${where.host}, whose Bellwether predates the consent step a link to a session you do not hold needs (agent_peer.consent, release 0.1.39), so it would link without asking. Nothing was linked.`);
    // The checks and the request's own entry share this book's lock, so parallel calls in one turn count against the cap and ask a target once.
    const entry: PeerAsk = { direction: 'out', address: probe.address, name: probe.name, kind: probe.kind, host: where.host, at: base.at, state: 'waiting', ...(reason ? { reason } : {}) };
    const held = await withBook(self, (): { out?: PeerAsk; waiting?: number } => {
      const book = readPeerBook(self);
      const out = findAsk(book, 'out', probe.address);
      if (out) return { out };
      const waiting = asksWaiting(book);
      if (waiting >= PEER_ASKS_WAITING_MAX) return { waiting };
      putAsk({ address: self, name: selfName }, entry);
      return {};
    });
    if (held.out?.state === 'waiting') return `You already asked ${held.out.name} to link at ${held.out.at}, and it has not answered. It was not told again. Bellwether tells you once it accepts or declines.`;
    if (held.out?.state === 'declined') throw new Error(`${held.out.name} declined your link request at ${held.out.answeredAt ?? held.out.at}. Bellwether refuses a new request before ${askWindowEnds(held.out)}, and ${held.out.name} was not told of this one. Nothing was linked.`);
    if (held.waiting !== undefined) throw new Error(`You have ${held.waiting} link requests that wait for an answer, and a session may keep at most ${PEER_ASKS_WAITING_MAX}. Ask again once one is answered or lapses. Nothing was asked.`);
    reserved = entry;
    if (where.host !== LOCAL_HOST) hooks.keepLinks?.();
  }
  const linkedHere = mine?.relation === 'peer';
  // The token the pair has wins over a new one, and between two the smaller, as every writer of a book keeps.
  const offered = [mine?.token, probe.already ? probe.token : undefined].filter((token): token is string => !!token).sort()[0] ?? newPeerToken();
  let answer: RelayPeerAnswer;
  try {
    answer = await ask({ ...base, token: offered, ...(linkedHere || ownPair ? { held: true } : {}) });
  } catch (error) {
    // A refusal takes the request back. A lost answer keeps it, because the target's side may have written it.
    if (reserved && !(error instanceof RelayAnswerLost)) await withBook(self, () => dropAsk(self, 'out', probe.address));
    throw error;
  }
  if (answer.asked) {
    // The entry this call reserved is the asker's side of the request, also when the target already kept one from an answer that was lost.
    const entry: PeerAsk = { direction: 'out', address: answer.address, name: answer.name, kind: answer.kind, host: where.host, at: answer.asked.at, state: 'waiting', ...(reason ? { reason } : {}) };
    await withBook(self, () => putAsk({ address: self, name: selfName }, entry));
    if (where.host !== LOCAL_HOST) hooks.keepLinks?.();
    if (answer.asked.again) return `You already asked ${answer.name} to link at ${answer.asked.at}, and it has not answered. It was not told again. Bellwether tells you once it accepts or declines.`;
    hooks.log?.(`peer: ${selfName} (${self}) asked ${answer.name} (${answer.address}) on ${place(where.host)} to link`);
    return [
      `Asked ${answer.name} to link with you as a peer${where.host === LOCAL_HOST ? '' : ` on machine ${where.host}`}. It is neither your child nor your parent, so the link forms only once it accepts.`,
      `It read your name${reason ? ' and reason' : ''} once, and nothing else from you reaches it until it answers. Bellwether tells you once it accepts or declines, and the request lapses after 24 hours without an answer.`,
    ].join('\n');
  }
  const at = base.at;
  const entry: PeerEntry = { address: answer.address, name: answer.name, token: answer.token, since: at, relation: 'peer', host: where.host, kind: answer.kind, ...(where.host === LOCAL_HOST ? { registryId: recordOfAddress(answer.address)?.id ?? answer.address } : {}) };
  const kept = await withBook(self, () => {
    const written = linkPeerEntry({ address: self, name: selfName }, entry);
    dropAsk(self, 'in', answer.address);
    dropAsk(self, 'out', answer.address);
    return written;
  });
  if (where.host !== LOCAL_HOST) hooks.keepLinks?.();
  if (mine || probe.already) return `${already(kept)} The two records disagreed on the pair's token, and both now keep the same one.`;
  hooks.log?.(`peer: ${selfName} (${self}) linked with ${answer.name} (${answer.address}) on ${place(where.host)}`);
  const opening = inbound || answer.accepted ? `Accepted ${answer.name}'s link request: the two of you are peers, and its address is ${answer.address}${where.host === LOCAL_HOST ? '' : ` on machine ${where.host}`}.` : `Linked with ${answer.name} as a peer at address ${answer.address}${where.host === LOCAL_HOST ? '' : ` on machine ${where.host}`}.`;
  return [
    `${opening} Neither session's parent, children or registry changed, and its turns do not wake yours.`,
    `Reach it with peer_send to ${answer.address}. It was told once, and it reaches you at ${self}.`,
  ].join('\n');
}

/** Answer a request this session keeps: decline it, or accept one from a session on another machine through the relay outbox. */
async function answerAsk(hooks: PeerLinkHooks, record: ParentRecord, self: string, asked: PeerAsk, decline: boolean): Promise<string> {
  if (decline) {
    if (asked.state === 'declined') throw new Error(`You already declined ${asked.name}'s link request at ${asked.answeredAt ?? asked.at}. Nothing changed.`);
    return declineAsk(hooks, record, self, asked);
  }
  if (asked.state === 'declined') throw new Error(`You declined ${asked.name}'s link request at ${asked.answeredAt ?? asked.at}, and it runs on another machine, which this one cannot ask. Wait for it to ask again once the decline lapses. Nothing changed.`);
  return acceptFar(hooks, record, self, asked);
}

/**
 * Accept a request from a session on another machine (issue #836). That
 * machine dialed this one, so this one cannot dial back: the target writes
 * its own side here and leaves the answer, with the pair's token, in this
 * machine's relay outbox, where the asker's daemon collects it and writes
 * its side.
 */
async function acceptFar(hooks: PeerLinkHooks, record: ParentRecord, self: string, inbound: PeerAsk): Promise<string> {
  if (!hooks.answerFar || !inbound.registryId) throw new Error(`${inbound.name} asked from another machine, and this call cannot reach this machine's relay outbox to answer it. Nothing was linked.`);
  const selfName = await selfNameOf(hooks, record);
  const kind = requireSession(record, 'agent_peer').harness;
  const at = new Date().toISOString();
  const token = newPeerToken();
  const entry: PeerEntry = { address: inbound.address, name: inbound.name, token, since: at, relation: 'peer', registryId: inbound.registryId, kind: inbound.kind ?? 'agent' };
  const kept = await withBook(self, () => {
    const written = linkPeerEntry({ address: self, name: selfName }, entry);
    dropAsk(self, 'in', inbound.address);
    return written;
  });
  const sent = await hooks.answerFar({ registryId: inbound.registryId, from: { address: self, name: selfName, kind }, peer: { to: inbound.address, token: kept.token, answer: 'accepted', at, askedAt: inbound.at }, text: acceptedNoticeFor(selfName, self, at), toName: inbound.name });
  hooks.log?.(`peer: ${selfName} (${self}) accepted the link request of ${inbound.name} (${inbound.address}) from another machine`);
  return [
    `Accepted ${inbound.name}'s link request: the two of you are peers, and its address is ${inbound.address}. Neither session's parent, children or registry changed.`,
    `${inbound.name} runs on another machine, whose daemon collects your answer and writes its side of the pair: ${sent}`,
    `Reach it with peer_send to ${inbound.address}, and it reaches you at ${self}.`,
  ].join('\n');
}

/** Decline a request, and tell the asker once (issue #836). The decline stands for PEER_ASK_WINDOW_MS. */
async function declineAsk(hooks: PeerLinkHooks, record: ParentRecord, self: string, inbound: PeerAsk): Promise<string> {
  const selfName = await selfNameOf(hooks, record);
  const kind = requireSession(record, 'agent_peer').harness;
  const at = new Date().toISOString();
  const declined: PeerAsk = { ...inbound, state: 'declined', answeredAt: at };
  await withBook(self, () => putAsk({ address: self, name: selfName }, declined));
  const ends = askWindowEnds(declined);
  const text = declinedNoticeFor(selfName, at, ends);
  let told: string;
  if (inbound.host === LOCAL_HOST) {
    const asker = recordOfAddress(inbound.address);
    const out = findAsk(readPeerBook(inbound.address), 'out', self);
    if (out) await withBook(inbound.address, () => putAsk({ address: inbound.address, name: inbound.name }, { ...out, state: 'declined', answeredAt: at }));
    if (asker) acceptLinkedMessage(asker.id, { from: self, name: selfName, kind, id: messageId(), about: 'link-answer' }, text);
    told = asker ? 'It was told once.' : 'Its session has no record on this machine any more, so nobody was told.';
  } else {
    if (!hooks.answerFar || !inbound.registryId) throw new Error(`${inbound.name} asked from another machine, and this call cannot reach this machine's relay outbox to answer it. Your decline is kept here.`);
    told = await hooks.answerFar({ registryId: inbound.registryId, from: { address: self, name: selfName, kind }, peer: { to: inbound.address, token: '', answer: 'declined', at, askedAt: inbound.at }, text, toName: inbound.name });
  }
  hooks.log?.(`peer: ${selfName} (${self}) declined the link request of ${inbound.name} (${inbound.address})`);
  return `Declined ${inbound.name}'s link request. ${told} Bellwether refuses another request from it before ${ends}, and you won't see one.`;
}

/** What a caller reads when the pair already reaches each other. */
function already(entry: Pick<PeerEntry, 'address' | 'name' | 'since' | 'relation'>): string {
  const how = entry.relation === 'peer' ? `linked since ${entry.since}` : `a pair since a freeing at ${entry.since}`;
  return `${entry.name} is already your peer at address ${entry.address} (${how}). Nothing changed, and it was not told again. Reach it with peer_send to ${entry.address}.`;
}

/**
 * Check a target's answer to a request this machine's session made of it on
 * another machine (issue #836), as that machine's relay outbox delivers it.
 * The asker's book must keep a request to that target on that machine. An
 * acceptance made inside the request's window counts even when the request
 * lapsed here since, because the book keeps it for PEER_ASK_GRACE_MS. The
 * answer is a refusal, a write still to apply, or `taken` for one a delivery
 * before already applied. The daemon writes the notice before it applies the
 * write, so a crash between the two loses neither: a second delivery applies
 * the write and finds the notice by its receipt.
 */
export function checkFarAnswer(asker: string, from: { address: string; name: string; kind: string }, peer: { token: string; answer: 'accepted' | 'declined'; at: string; askedAt?: string }, onMachine: (host: string) => boolean): { refused: string } | { apply: () => void } | { taken: true } {
  const book = readPeerBook(asker);
  if (peer.answer === 'accepted' && peer.token && book?.peers.some((entry) => entry.address === from.address && entry.relation === 'peer' && tokensMatch(peer.token, entry.token))) return { taken: true };
  const ask = book?.asks?.find((each) => each.direction === 'out' && each.address === from.address && onMachine(each.host ?? LOCAL_HOST));
  if (!book || !ask) return { refused: `${asker} asked ${from.address} on that machine for no link` };
  // An answer to an earlier request is no answer to the one the book keeps now (model/PeerAsk.tla, AnyRequest).
  if (peer.askedAt !== ask.at) return { refused: `${from.address} answered the request ${asker} made at ${peer.askedAt ?? 'an unknown time'}, and the book keeps the one made at ${ask.at}` };
  if (peer.answer === 'declined') return { apply: () => putAsk({ address: asker, name: book.name }, { ...ask, state: 'declined', answeredAt: peer.at }) };
  if (!peer.token) return { refused: 'an acceptance of a link request carries no token' };
  if (!answerInWindow(ask, peer.at)) return { refused: `${from.address} accepted at ${peer.at}, after the window of the request ${asker} made at ${ask.at}` };
  const host = ask.host ?? LOCAL_HOST;
  return {
    apply: () => {
      linkPeerEntry({ address: asker, name: book.name }, { address: from.address, name: from.name, token: peer.token, since: peer.at, relation: 'peer', host, kind: from.kind });
      dropAsk(asker, 'out', from.address);
    },
  };
}
