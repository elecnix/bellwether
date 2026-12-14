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
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { adoptTarget } from './adopt.ts';
import { ChildBusyError, withChildLock } from './child-lock.ts';
import type { HerdrClient, HerdrPane } from './herdr-client.ts';
import { holderOf, requireSession, sessionIfWhole, otherHolder } from './holder.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { sameSession } from './pane-fate.ts';
import { linkPeerEntry, newPeerToken, ownedPeerBook, readPeerBook, sessionAddress, sessionAddresses, tokensMatch, type PeerEntry } from './peers.ts';
import { localParentOf, writeReport } from './report.ts';
import { childById, listParents, readParent } from './registry.ts';
import type { CallerIdentity, ParentRecord } from './types.ts';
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
}

export interface PeerLinkHooks {
  /** The herdr of a machine: this one for `local`. */
  clientFor: (host: string) => Promise<HerdrClient>;
  /** Ask the target's machine to write its side of the pair. Absent when the session holds no relay. */
  relayLink?: (host: string, ask: RelayPeerAsk) => Promise<RelayPeerAnswer>;
  /** Open or keep the relay links the peer books now need. */
  keepLinks?: () => void;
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

/** The record on this machine whose session goes by an address. */
export function recordOfAddress(address: string): ParentRecord | undefined {
  return listParents().find((record) => record.id === address || record.childId === address || record.peerAddress === address);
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
export function acceptLinkedMessage(registryId: string, peer: { from: string; name: string; kind: string; id: string }, text: string): void {
  writeReport({ parentId: registryId, childId: peer.from, childName: peer.name, status: 'progress', text, peer });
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
  return { delivered: true, via: 'event' };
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
  const known = readPeerBook(address)?.peers.find((peer) => peer.address === ask.by);
  // A probe writes nothing. A freeing's pair keeps its token to itself: the caller's own book holds the same one.
  if (!ask.token) return { address, name, kind, token: known?.relation === 'peer' ? known.token : '', already: !!known, ...(known ? { relation: known.relation, since: known.since } : {}) };
  // A caller on another machine dials this one, so its entry names no host: a message to it waits in this machine's relay outbox.
  const entry: PeerEntry = { address: ask.by, name: ask.byName, token: ask.token, since: ask.at, relation: 'peer', registryId: ask.parentId, kind: ask.byKind, ...(options.fromAfar ? {} : { host: LOCAL_HOST }) };
  const kept = await withBook(address, () => linkPeerEntry({ address, name }, entry));
  if (!known) {
    acceptLinkedMessage(target.id, { from: ask.by, name: ask.byName, kind: ask.byKind, id: `m-${crypto.randomBytes(4).toString('hex')}` }, noticeFor(ask.byName, ask.by, address, ask.at, ask.reason));
    options.log?.(`peer: ${ask.byName} (${ask.by}) linked with ${name} (${address})`);
  }
  return { address, name, kind, token: kept.token, already: !!known };
}

/** Where a target named to agent_peer lives: its machine, and what herdr there calls it. */
interface Named {
  host: string;
  /** A pane id or a herdr name on that machine. */
  lookup: string;
  /** A session record on this machine the target already named, whose running pane herdr must still show. */
  record?: ParentRecord;
}

/** Read a target: a child of the caller, a session on this machine by address, or a pane or agent name on a machine. */
function named(record: ParentRecord, target: string, machine?: string): Named {
  const child = machine ? undefined : childById(record, target) ?? record.children.find((entry) => entry.agentName === target);
  if (child) {
    if (child.exitedAt) throw new Error(`${child.name} has exited, so there is no session to link with. Nothing was linked.`);
    return { host: hostOf(child), lookup: child.paneId };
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
 * caller's book as it was.
 */
export async function linkPeer(hooks: PeerLinkHooks, parentId: string, caller: CallerIdentity, input: { target: string; machine?: string; reason?: string }): Promise<string> {
  const record = readParent(parentId);
  if (!record) throw new Error(`No Bellwether registry for ${parentId}, so this session has no record to keep a peer's address.`);
  const held = requireSession(record, 'agent_peer');
  const self = addressOf(record, caller.childId);
  const reason = input.reason?.trim() || undefined;
  const where = named(record, input.target, input.machine);
  const client = await hooks.clientFor(where.host);
  if (where.record) {
    const agents = await client.agentList();
    const targetSession = requireSession(where.record, 'A peer link').session;
    const running = agents.find((pane) => sameSession(pane.agentSessionId, targetSession));
    if (!running) throw new Error(`${where.record.agentName ?? where.record.id} has exited: herdr shows no pane holding session ${targetSession}, so there is no session to link with. Nothing was linked.`);
    where.lookup = running.paneId;
  }
  if (!where.lookup) throw new Error(`${input.target} names no pane. Nothing was linked.`);
  const pane = await liveAgent(client, where.host, where.lookup);
  const session = pane.agentSessionId;
  if (!session) throw new Error(`herdr has not reported the session in pane ${pane.paneId} on ${place(where.host)}, so nothing could find that session's record. Link it once herdr reports one. Nothing was linked.`);
  if (where.host === LOCAL_HOST && (pane.paneId === record.paneId || sameSession(session, held.session))) throw new Error('A session cannot link with itself: that pane is your own. Nothing was linked.');
  const here = where.host === LOCAL_HOST ? client : await hooks.clientFor(LOCAL_HOST);
  const selfName = nameOf(record, (await here.agentList().catch(() => [])).find((each) => each.paneId === record.paneId)?.name);
  const at = new Date().toISOString();
  const base: RelayPeerAsk = { parentId: record.id, by: self, byName: selfName, byKind: held.harness, at, ...(reason ? { reason } : {}), paneId: pane.paneId, session, ...(pane.name ? { paneName: pane.name } : {}) };
  const ask = (asked: RelayPeerAsk): Promise<RelayPeerAnswer> => {
    if (where.host === LOCAL_HOST) return acceptPeerLink(asked, hooks.log ? { log: hooks.log } : {});
    if (!hooks.relayLink) throw new Error(`${input.target} runs on machine ${where.host}, and this session holds no relay link to record the link there. Nothing was linked.`);
    return hooks.relayLink(where.host, asked);
  };

  // The probe names the target's address and the token its book keeps for this session, and writes nothing.
  const probe = await ask(base);
  const mine = readPeerBook(self)?.peers.find((peer) => peer.address === probe.address);
  // A freeing's pair already reaches each other, and a link never rewrites it.
  if (mine && mine.relation !== 'peer') return already(mine);
  if (probe.already && probe.relation && probe.relation !== 'peer') return already({ address: probe.address, name: probe.name, since: probe.since ?? '', relation: probe.relation });
  if (mine && probe.already && mine.token === probe.token) return already(mine);
  // The token the pair has wins over a new one, and between two the smaller, as every writer of a book keeps.
  const offered = [mine?.token, probe.already ? probe.token : undefined].filter((token): token is string => !!token).sort()[0] ?? newPeerToken();
  const answer = await ask({ ...base, token: offered });
  const entry: PeerEntry = { address: answer.address, name: answer.name, token: answer.token, since: at, relation: 'peer', host: where.host, kind: answer.kind, ...(where.host === LOCAL_HOST ? { registryId: recordOfAddress(answer.address)?.id ?? answer.address } : {}) };
  const kept = await withBook(self, () => linkPeerEntry({ address: self, name: selfName }, entry));
  if (where.host !== LOCAL_HOST) hooks.keepLinks?.();
  if (mine || probe.already) return `${already(kept)} The two records disagreed on the pair's token, and both now keep the same one.`;
  hooks.log?.(`peer: ${selfName} (${self}) linked with ${answer.name} (${answer.address}) on ${place(where.host)}`);
  return [
    `Linked with ${answer.name} as a peer at address ${answer.address}${where.host === LOCAL_HOST ? '' : ` on machine ${where.host}`}. Neither session's parent, children or registry changed, and its turns do not wake yours.`,
    `Reach it with peer_send to ${answer.address}. It was told once, and it reaches you at ${self}.`,
  ].join('\n');
}

/** What a caller reads when the pair already reaches each other. */
function already(entry: Pick<PeerEntry, 'address' | 'name' | 'since' | 'relation'>): string {
  const how = entry.relation === 'peer' ? `linked since ${entry.since}` : `a pair since a freeing at ${entry.since}`;
  return `${entry.name} is already your peer at address ${entry.address} (${how}). Nothing changed, and it was not told again. Reach it with peer_send to ${entry.address}.`;
}
