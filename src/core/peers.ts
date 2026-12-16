// Peer books (issue #262). A freed child stops being a record in its parent's
// registry and becomes a peer with an address: its child id. Each side of a
// pair keeps one file on its own machine, named after its own address, that
// lists the addresses it may reach and the token each pair shares. Nothing
// lists every agent: a book holds only what its owner was given, so no call
// can enumerate another agent's peers.
//
// The token is the first authentication of an address. The daemon that holds
// the target's book checks that a message from an address carries the token
// that book keeps for it, the same shape as the sealed relay of issue #209.
// It does not stop a process of the same user that reads the book files or
// claims a child id on the daemon socket, because the daemon still takes an
// adapter's identity on trust.
import crypto from 'node:crypto';
import { REQUEST_DEPTH_TOOL } from './tool-names.ts';
import { peerBookPath, peersDir } from './paths.ts';
import { store } from './store/index.ts';
import { LOCAL_HOST } from './machine.ts';
import { sessionIdentity } from './session-identity.ts';
import type { ChildBrief, ParentRecord } from './types.ts';

export const PEER_SCHEMA = 1;

/** One address a book's owner may reach. */
export interface PeerEntry {
  /** The other party's address: a child id, or a parent session's registry id when it has no child id. */
  address: string;
  /** What the other party was called when the pair formed. */
  name: string;
  /** The pair's shared secret. Both books hold the same value. */
  token: string;
  /** When the pair formed. */
  since: string;
  /**
   * What the other party is to this book's owner: the parent that freed it,
   * the child it freed, or a peer that `agent_peer` linked with no change to
   * either side's parent or children (issue #686).
   */
  relation: 'former-parent' | 'freed-child' | 'peer';
  /**
   * Where the other party runs, as this machine names it: `local`, or a saved
   * herdr machine. A freed child's machine leaves it out for a former parent
   * on another machine, because it never dials that machine, and a linked
   * peer's machine leaves it out for the session that linked from another
   * machine, for the same reason: messages to that session wait in this
   * machine's relay outbox for its daemon to collect.
   */
  host?: string;
  /**
   * For a former parent or a linked peer: the registry id whose daemon reads
   * this message. On another machine, it is also the id that daemon
   * subscribes to in this machine's relay outbox.
   */
  registryId?: string;
  /** For a freed child: its harness kind, which names it in an event. */
  kind?: string;
  /** Set when the freed party asked for the freeing, so doctor says who freed whom. */
  askedBy?: 'child';
}

/** What a freed agent knows of its own freeing. */
export interface FreedSelf {
  at: string;
  /** The address of the session that freed it. */
  by: string;
  byName: string;
  reason?: string;
  name: string;
  kind: string;
  cwd?: string;
  /**
   * The harness session it ran in, so a request that names only a session — a
   * transcript read — finds its freeing here (issue #322).
   */
  session?: string;
  /** The briefs its former parent held, which go with it. */
  briefs?: ChildBrief[];
  /** Set when the freed agent asked for its own freeing. */
  askedBy?: 'child';
}

/**
 * A request to link that waits for the other side's answer (issue #836). An
 * ask never reaches `peers`, so no reader of a link can take one for a link:
 * no token goes with it, and peer_send refuses its address until the target
 * accepts.
 */
export interface PeerAsk {
  /** `out` on the asker's book, `in` on the target's. */
  direction: 'in' | 'out';
  /** The other side's address. */
  address: string;
  /** What the other side is called. */
  name: string;
  kind?: string;
  /**
   * Where the other side runs, as this machine names it. An inbound ask from
   * a session on another machine leaves it out, because that machine dialed
   * this one and the answer waits in this machine's relay outbox.
   */
  host?: string;
  /** For an inbound ask: the asker's registry id, whose daemon collects the answer. */
  registryId?: string;
  reason?: string;
  /** When the asker asked. */
  at: string;
  state: 'waiting' | 'declined';
  /** When the target declined. */
  answeredAt?: string;
}

/**
 * How long an ask without an answer waits, and how long a decline stands,
 * before the asker may ask that target again (issue #836).
 */
export const PEER_ASK_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How long a book keeps a request after it lapsed, so an acceptance the
 * target made inside the window still finds it when it crosses the relay
 * late (issue #836). The relay link to the target's machine stays open for as
 * long.
 */
export const PEER_ASK_GRACE_MS = PEER_ASK_WINDOW_MS;

/** How many asks without an answer one session may keep at a time (issue #836). */
export const PEER_ASKS_WAITING_MAX = 5;

/** Where an ask stands now: waiting, declined inside the window, or lapsed, which counts as no ask at all. */
export function askStanding(ask: PeerAsk, now: number = Date.now()): 'waiting' | 'declined' | 'lapsed' {
  const since = Date.parse(ask.state === 'declined' ? ask.answeredAt ?? ask.at : ask.at);
  if (!Number.isFinite(since) || now - since >= PEER_ASK_WINDOW_MS) return 'lapsed';
  return ask.state;
}

/** When the window of an ask ends, after which the asker may ask again. */
export function askWindowEnds(ask: PeerAsk): string {
  const since = Date.parse(ask.state === 'declined' ? ask.answeredAt ?? ask.at : ask.at);
  return new Date((Number.isFinite(since) ? since : 0) + PEER_ASK_WINDOW_MS).toISOString();
}

/** Whether a book still keeps an ask: inside its window, or a waiting one inside the grace after it, which a late answer may still settle. */
export function askKept(ask: PeerAsk, now: number = Date.now()): boolean {
  if (askStanding(ask, now) !== 'lapsed') return true;
  return ask.state === 'waiting' && now - Date.parse(ask.at) < PEER_ASK_WINDOW_MS + PEER_ASK_GRACE_MS;
}

/** Whether an answer made at `at` falls inside the window of the request it answers. */
export function answerInWindow(ask: PeerAsk, at: string): boolean {
  const asked = Date.parse(ask.at);
  const answered = Date.parse(at);
  return Number.isFinite(asked) && Number.isFinite(answered) && answered - asked < PEER_ASK_WINDOW_MS;
}

/** The ask a book keeps in one direction for an address, unless it lapsed. */
export function findAsk(book: PeerBook | undefined, direction: PeerAsk['direction'], to: string, now: number = Date.now()): PeerAsk | undefined {
  return (book?.asks ?? []).find((ask) => ask.direction === direction && ask.address === to && askStanding(ask, now) !== 'lapsed');
}

/**
 * The asks a book keeps in one direction under a name, unless they lapsed. A
 * caller that names an asker by name gets the one ask, and a refusal when two
 * share the name (issue #836).
 */
export function asksNamed(book: PeerBook | undefined, direction: PeerAsk['direction'], name: string, now: number = Date.now()): PeerAsk[] {
  return (book?.asks ?? []).filter((ask) => ask.direction === direction && ask.name === name && askStanding(ask, now) !== 'lapsed');
}

function onlyOne<T>(list: readonly T[]): T | undefined {
  return list.length === 1 ? list[0] : undefined;
}

/** How many of a book's own asks wait for an answer. */
export function asksWaiting(book: PeerBook | undefined, now: number = Date.now()): number {
  return (book?.asks ?? []).filter((ask) => ask.direction === 'out' && askStanding(ask, now) === 'waiting').length;
}

/** Write one ask into an owner's book, in place of any ask that book keeps in the same direction for that address, and drop every lapsed one. */
export function putAsk(owner: { address: string; name: string }, ask: PeerAsk, now: number = Date.now()): PeerBook {
  const book = readPeerBook(owner.address) ?? { schema: PEER_SCHEMA, address: owner.address, name: owner.name, peers: [], updatedAt: '' };
  book.asks = [...(book.asks ?? []).filter((each) => askKept(each, now) && !(each.direction === ask.direction && each.address === ask.address)), ask];
  return savePeerBook(book);
}

/** Drop an owner's ask in one direction for an address, once a link or an answer settles it. */
export function dropAsk(owner: string, direction: PeerAsk['direction'], address: string): PeerBook | undefined {
  const book = readPeerBook(owner);
  if (!book?.asks) return book;
  const kept = book.asks.filter((ask) => !(ask.direction === direction && ask.address === address));
  if (kept.length === book.asks.length) return book;
  book.asks = kept;
  return savePeerBook(book);
}

export interface PeerBook {
  schema: number;
  /** The owner's own address. */
  address: string;
  name: string;
  /** Set on a freed agent's book. */
  freed?: FreedSelf;
  peers: PeerEntry[];
  /** Requests to link that wait for an answer, and declines inside their window (issue #836). */
  asks?: PeerAsk[];
  updatedAt: string;
}

export { peerBookPath, peersDir };

/** The address a parent session goes by: the child id it has under its own parent, or else its registry id. */
export function sessionAddress(record: Pick<ParentRecord, 'id' | 'childId'>, childId?: string): string {
  return childId ?? record.childId ?? record.id;
}

export function newPeerToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function readPeerBook(address: string): PeerBook | undefined {
  return normalizePeerBook(store().meta<Partial<PeerBook>>('peer', address));
}

/** The book a file holds, once its required fields are there. A file that parses as none of that is no book. */
function normalizePeerBook(parsed: Partial<PeerBook> | undefined): PeerBook | undefined {
  if (!parsed || typeof parsed.address !== 'string' || !Array.isArray(parsed.peers)) return undefined;
  return { schema: parsed.schema ?? PEER_SCHEMA, address: parsed.address, name: parsed.name ?? parsed.address, peers: parsed.peers, updatedAt: parsed.updatedAt ?? '', ...(parsed.freed ? { freed: parsed.freed } : {}), ...(Array.isArray(parsed.asks) && parsed.asks.length ? { asks: parsed.asks } : {}) };
}

/** Write atomically with mode 0600: the file holds tokens. */
export function savePeerBook(book: PeerBook): PeerBook {
  book.updatedAt = new Date().toISOString();
  // Mode 0600 under a directory only its owner lists: the file holds tokens.
  store().putMeta('peer', book.address, book);
  return book;
}

/** Add or replace one entry in an owner's book, creating the book when it has none. */
export function addPeer(owner: { address: string; name: string }, entry: PeerEntry, freed?: FreedSelf): PeerBook {
  const book = readPeerBook(owner.address) ?? { schema: PEER_SCHEMA, address: owner.address, name: owner.name, peers: [], updatedAt: '' };
  book.peers = [...book.peers.filter((peer) => peer.address !== entry.address), entry];
  if (freed) book.freed = freed;
  return savePeerBook(book);
}

/**
 * The token a pair keeps when two links of it cross: the smaller of the two.
 * A session can link a peer from its machine while that peer links back from
 * its own, and each link writes both books, in an order the other cannot see.
 * Each writer keeps the smaller token, so once both links end the two books
 * hold the same one, whichever wrote last (model/PeerLink.tla).
 */
export function pairToken(kept: string | undefined, offered: string): string {
  return kept !== undefined && kept < offered ? kept : offered;
}

/**
 * Write one linked peer into an owner's book (issue #686), keeping the
 * smaller token when the book already names that address as a linked peer,
 * and return the entry the book now holds. An entry a freeing wrote stays as
 * it is, because that pair already reaches each other.
 */
export function linkPeerEntry(owner: { address: string; name: string }, entry: PeerEntry): PeerEntry {
  const kept = readPeerBook(owner.address)?.peers.find((peer) => peer.address === entry.address);
  if (kept && kept.relation !== 'peer') return kept;
  const token = pairToken(kept?.token, entry.token);
  const written = { ...entry, token, since: kept?.since ?? entry.since };
  addPeer(owner, written);
  return written;
}

/** The freeing a session's child id went through, when its book on this machine records one. */
export function freedOf(childId: string | undefined): PeerBook | undefined {
  if (!childId) return undefined;
  const book = readPeerBook(childId);
  return book?.freed ? book : undefined;
}

/**
 * How a freed session raises its own depth ceiling, which every text a freed
 * session reads gives in the same words (issue #796): the freeing hands it the
 * ceiling, and no parent remains to grant one.
 */
export const FREED_DEPTH_RAISE = 'Your depth ceiling is yours now: raise your own depth ceiling with agent_patch, depth {"levels": n} and no agent, and it becomes your depth plus n.';

/** The refusal a freed agent gets for a call that only a child makes. */
export function freedRefusal(tool: string, book: PeerBook): string {
  const freed = book.freed;
  const by = book.peers.find((peer) => peer.relation === 'former-parent');
  const reach = by ? ` Reach ${by.name} with peer_send to ${by.address}.` : '';
  const depth = tool === REQUEST_DEPTH_TOOL ? ` ${FREED_DEPTH_RAISE}` : '';
  return `${tool} is not yours to call: ${book.name} was freed by ${freed?.byName ?? 'its parent'} at ${freed?.at ?? 'an unknown time'}, so no parent takes its reports, grants its depth or retires it.${depth}${reach}`;
}

/** The entry an owner's book keeps for an address, or for a name only one entry carries. */
export function findPeer(book: PeerBook | undefined, to: string): PeerEntry | undefined {
  if (!book) return undefined;
  const byAddress = book.peers.find((peer) => peer.address === to);
  if (byAddress) return byAddress;
  const named = book.peers.filter((peer) => peer.name === to);
  return named.length === 1 ? named[0] : undefined;
}

/**
 * The addresses that can name one session's own peer book: the child id its
 * spawn or an adoption gave it, the address a freeing gave it, and its
 * registry id. A freeing writes the book under the session's registry address,
 * while an adapter can name the session by an adoption's child id (issue #337),
 * and a session that never learnt its child id answers only to the address the
 * freeing gave it (issue #347).
 */
export function sessionAddresses(record: Pick<ParentRecord, 'id' | 'childId' | 'peerAddress'> | undefined, ...named: (string | undefined)[]): string[] {
  const addresses: string[] = [];
  for (const address of [...named, record?.childId, record?.peerAddress, record?.id]) {
    if (address && !addresses.includes(address)) addresses.push(address);
  }
  return addresses;
}

/**
 * The freed book a harness session's freeing wrote on this machine, which names
 * the address that session goes by. A daemon that holds a record rewritten
 * after the freeing finds the name there, since nothing else keeps it
 * (issue #347).
 *
 * The two sides can spell one session differently: a record's `session` field
 * keeps the id its adapter says hello with, while the freeing kept what herdr
 * reported for the child, which for a pi child is the transcript's path
 * (issue #358). So the exact spelling comes first, then the identity both
 * spellings carry, and containment is the last resort. Only this lookup is
 * loosened: the addresses a session answers to and the pair's token stay as
 * they are.
 */
export function freedBookOfSession(session: string | undefined): PeerBook | undefined {
  if (!session) return undefined;
  const books = listPeerBooks().filter((book) => book.freed?.session);
  const exact = books.find((book) => book.freed?.session === session);
  if (exact) return exact;
  const identity = sessionIdentity(session);
  const sameId = books.filter((book) => sessionIdentity(book.freed?.session ?? '') === identity);
  if (sameId.length === 1) return sameId[0];
  if (sameId.length > 1) return undefined;
  const containing = books.filter((book) => containsSession(book.freed?.session ?? '', session));
  return containing.length === 1 ? containing[0] : undefined;
}

/** How short a spelling may be and still count as containing another: shorter ones are too easy to find by accident. */
const SESSION_CONTAINMENT_MIN = 8;

/**
 * Whether two spellings name one harness session. A record's `session` keeps
 * the id its adapter said hello with, while herdr can report a pi session as
 * the path of its transcript file, so the identity both spellings carry is
 * compared first and containment is the last resort (issue #358).
 */
export function sameSessionSpelling(kept: string, given: string): boolean {
  if (!kept || !given) return false;
  if (kept === given) return true;
  if (sessionIdentity(kept) === sessionIdentity(given)) return true;
  return containsSession(kept, given);
}

/** Whether one spelling of a session contains the other, which is the last resort when neither side parses as an id. */
function containsSession(kept: string, given: string): boolean {
  if (kept === given) return true;
  const [shorter, longer] = kept.length <= given.length ? [kept, given] : [given, kept];
  return shorter.length >= SESSION_CONTAINMENT_MIN && longer.includes(shorter);
}

/** The peer book a session goes by, under the first of its addresses that has one. */
export function ownedPeerBook(addresses: readonly (string | undefined)[]): { address: string; book: PeerBook } | undefined {
  for (const address of addresses) {
    if (!address) continue;
    const book = readPeerBook(address);
    if (book) return { address, book };
  }
  return undefined;
}

/**
 * The address whose book holds an entry for `to`, read before any refusal. The
 * book that holds the target is also the address that target's own record
 * keeps for this session, so its token is the one to send (issue #337).
 */
export function peerBookHolding(addresses: readonly (string | undefined)[], to: string): { address: string; book: PeerBook; entry: PeerEntry } | undefined {
  for (const address of addresses) {
    if (!address) continue;
    const book = readPeerBook(address);
    const entry = findPeer(book, to);
    if (book && entry) return { address, book, entry };
  }
  return undefined;
}

/** The refusal for an address the caller does not hold, naming only the caller's own contacts. */
export function unknownPeer(book: PeerBook | undefined, to: string): string {
  const out = findAsk(book, 'out', to) ?? onlyOne(asksNamed(book, 'out', to));
  if (out?.state === 'waiting') return `You asked ${out.name} (${out.address}) to link at ${out.at}, and it has not answered, so nothing from you reaches it yet. Bellwether tells you once it accepts or declines.`;
  if (out?.state === 'declined') return `${out.name} (${out.address}) declined your link request at ${out.answeredAt ?? out.at}, so nothing from you reaches it. Bellwether refuses a new request before ${askWindowEnds(out)}.`;
  const inbound = findAsk(book, 'in', to) ?? onlyOne(asksNamed(book, 'in', to));
  if (inbound) return `${inbound.name} asked to link with you at ${inbound.at}, and you have not accepted, so the two of you are not peers yet. Accept with agent_peer target=${inbound.address}, then send again.`;
  if (!book?.peers.length) return `You hold no address "${to}". You hold no peer addresses: an address comes only from a freeing, which gives a parent and its freed child each other's, or from agent_peer, which links two running sessions.`;
  const contacts = book.peers.map((peer) => `${peer.name} (${peer.address})`).join(', ');
  return `You hold no address "${to}". An address comes only from the party that holds it, and your contacts: ${contacts}.`;
}

/**
 * Drop one entry from an owner's book, leaving every other link as it was. A
 * book that holds nothing after it stays, because it still names its owner and
 * the freeing that made it (issue #801).
 */
export function unlinkPeer(owner: string, peer: string): PeerBook | undefined {
  const book = readPeerBook(owner);
  if (!book) return undefined;
  const kept = book.peers.filter((entry) => entry.address !== peer);
  if (kept.length === book.peers.length) return book;
  book.peers = kept;
  return savePeerBook(book);
}

/**
 * Drop one former parent from a freed child's book, and keep the pair's peer
 * links, the other parents' entries and the freeing itself (issue #829). A
 * former parent that adopts its freed child back ends the pair, so its old
 * token no longer reaches the child. A third party that adopts the pane keeps
 * the pair, and this leaves its entry alone.
 */
export function forgetFormerParent(owner: string, parent: string): PeerBook | undefined {
  const book = readPeerBook(owner);
  if (!book) return undefined;
  // A session that is itself a child goes by its child id in the book, while
  // the relay record and `relay-adopt` name its registry id, so both count
  // (issue #829).
  const kept = book.peers.filter((entry) => !(entry.relation === 'former-parent' && (entry.address === parent || entry.registryId === parent)));
  if (kept.length === book.peers.length) return book;
  book.peers = kept;
  return savePeerBook(book);
}

/** Whether two tokens match, in time that does not depend on where they differ. */
export function tokensMatch(given: string, kept: string): boolean {
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(kept, 'utf8');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

/** A peer message the target's daemon would not take, with why. */
export class PeerRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PeerRefused';
  }
}

/**
 * Check, on the daemon that holds the target's book, that a message from an
 * address carries the token that book keeps for it. Returns the entry the
 * target keeps for the sender.
 */
export function verifyPeer(to: string, from: string, token: string): PeerEntry {
  const book = readPeerBook(to);
  if (!book) throw new PeerRefused(`this machine holds no peer record for ${to}`);
  const entry = book.peers.find((peer) => peer.address === from);
  if (!entry) throw new PeerRefused(`${to} holds no address ${from}`);
  if (!tokensMatch(token, entry.token)) throw new PeerRefused(`the token for ${from} does not match the one ${to}'s record keeps`);
  return entry;
}

/** Every peer book on this machine, for doctor. */
export function listPeerBooks(): PeerBook[] {
  return store()
    .listMeta<PeerBook>('peer')
    .flatMap((record) => normalizePeerBook(record.value) ?? []);
}

/**
 * Doctor's lines for freeing on this machine: one for each child a session
 * here freed, and one for each freed agent whose record is here. Each names
 * only the owner's own peers, never a count of anyone else's.
 */
export function peerDoctorLines(books: readonly PeerBook[] = listPeerBooks()): string[] {
  const lines: string[] = [];
  for (const book of books) {
    for (const peer of book.peers) {
      // A link is written on both books, and the side that holds the link's host prints it once.
      if (peer.relation === 'peer') {
        const where = peer.host && peer.host !== LOCAL_HOST ? ` on machine ${peer.host}` : peer.host ? '' : ' on another machine, which collects its messages here';
        lines.push(`ok    ${book.name} (${book.address}) is linked with ${peer.name} (${peer.address})${where} since ${peer.since}; a peer, reached with peer_send`);
        continue;
      }
      if (peer.relation !== 'freed-child') continue;
      const where = peer.host && peer.host !== LOCAL_HOST ? ` on machine ${peer.host}` : '';
      const how = peer.askedBy === 'child' ? `${book.address}'s child ${peer.name} (${peer.address})${where} freed itself at ${peer.since}` : `${book.address} freed ${peer.name} (${peer.address})${where} at ${peer.since}`;
      lines.push(`ok    ${how}; it is a peer, reached with peer_send`);
    }
    if (book.freed) {
      const contacts = book.peers.length === 1 ? '1 contact' : `${book.peers.length} contacts`;
      const how = book.freed.askedBy === 'child' ? `freed itself from ${book.freed.byName} (${book.freed.by})` : `freed by ${book.freed.byName} (${book.freed.by})`;
      lines.push(`ok    ${book.name} (${book.address}) is a freed agent, ${how} at ${book.freed.at}; ${contacts}`);
    }
  }
  return lines;
}
