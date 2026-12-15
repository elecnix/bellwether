// Depth: how many generations deep a Bellwether tree may grow, and how a child
// that reaches its ceiling asks for more, up the chain.
//
// Each child record holds its ceiling, `maxDepth`: the deepest generation its
// own descendants may sit at. A child at depth d spawns only while d + 1 is at
// most its ceiling. The tree's true ceiling sits on the record of the session
// that started the tree, the one at depth 0. A grant raises one child's ceiling
// to its depth plus the levels granted, never past the granter's own ceiling
// and never past the tree's. A granter without the room forwards the request
// to its own parent, and the answer settles the whole chain on the way back.
//
// A child on another machine keeps its ceiling there too, because the daemon
// there checks its spawns (issue #610). A grant to such a child goes on its
// record here as a pending far grant before it is sent, the daemon there
// writes it once by its request id and never lowers the ceiling, and only its
// answer records the grant here. A grant whose answer was lost waits on the
// record, and the relay link sends it again each time it comes up.
// model/DepthRelay.tla checks that order.
//
// A session whose parent runs on another machine forwards a request from its
// own child the same way (issue #843). The forward rides this machine's relay
// outbox to the daemon that keeps the session's record, which records it as a
// request of the session's own, marked with the machine it came from. The
// answer crosses back as a far grant, or, for a refusal, as a far grant that
// carries the refusal and raises nothing. The relay record here keeps each
// answer once by its request id, and the request this session forwarded
// settles from it, once, whenever the session's service runs.
//
// A freed session left its tree, so no ancestor answers its requests any more
// (issue #796). It keeps the ceiling it had, on its own record, and raises it
// itself with the depth field of agent_patch. A session that was not freed
// never raises its own.
import crypto from 'node:crypto';
import { freeNow } from './free.ts';
import type { PeerBook } from './peers.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { FarPredates } from './pane-claims.ts';
import { readRelayRecord, updateRelayRecord } from './relay-records.ts';
import { childOfCaller, localParentOf, writeReport } from './report.ts';
import { listParents, mutateParent, readParent, updateChild } from './registry.ts';
import { farDepthAnswered, farDepthSaved } from './requests.ts';
import type { CallerIdentity, ChildRecord, DepthRequest, FarDepthGrant, FarDepthRequest, ParentRecord } from './types.ts';
import { AGENT_PATCH_TOOL, REQUEST_DEPTH_TOOL } from './tool-names.ts';
export { REQUEST_DEPTH_TOOL };

/** How deep a tree grows when nobody said otherwise. */
export const DEFAULT_MAX_DEPTH = 2;

/** How a parent answers: the depth field of agent_patch. */
export const GRANT_DEPTH_FIELD = `${AGENT_PATCH_TOOL} depth`;

/** The two ways forward when no grant comes: the sentence that makes a refusal useful. */
export const ALTERNATIVES = 'Carry on at the depth you have: do the work with fewer children, or ask the person through parent_report with needs-input.';

export function newDepthRequestId(): string {
  return `dq-${crypto.randomBytes(6).toString('hex')}`;
}

/** A child's ceiling. A record from before ceilings were kept has the default. */
export function ceilingOf(child: Pick<ChildRecord, 'maxDepth'>): number {
  return child.maxDepth ?? DEFAULT_MAX_DEPTH;
}

/**
 * The child record a session is in its own parent's registry, when this
 * machine holds that registry: by the child id its hello carried, or by the
 * caller's identity.
 */
export function ownChildRecord(session: ParentRecord, caller: CallerIdentity = {}): { parent: ParentRecord; child: ChildRecord } | undefined {
  const id = session.childId ?? caller.childId;
  if (id) {
    const found = localParentOf(id);
    if (found) return found;
  }
  if (session.depth === 0) return undefined;
  return caller.paneId || caller.childId ? childOfCaller(caller) : undefined;
}

/**
 * The tree a session sits in, as far as this machine can see: the depth-0
 * session at the top and its ceiling, or, when an ancestor's registry lives
 * on another machine, nothing.
 */
export function treeOf(session: ParentRecord, caller: CallerIdentity = {}): { root: ParentRecord; ceiling: number } | undefined {
  let current: ParentRecord = session;
  let identity = caller;
  for (let hops = 0; hops < 64; hops += 1) {
    if (current.depth === 0) return { root: current, ceiling: current.maxDepth ?? DEFAULT_MAX_DEPTH };
    const up = ownChildRecord(current, identity);
    if (!up) return undefined;
    current = up.parent;
    identity = {};
  }
  return undefined;
}

/**
 * How deep a session's descendants may go: the tree's ceiling for the depth-0
 * session, its own child record's ceiling for any other, and, for a child
 * whose parent's registry is on another machine, the ceiling its spawn put in
 * its environment.
 */
export function sessionCeiling(session: ParentRecord, caller: CallerIdentity = {}): number {
  if (session.depth === 0) return session.maxDepth ?? DEFAULT_MAX_DEPTH;
  const own = ownChildRecord(session, caller);
  if (own) return ceilingOf(own.child);
  return session.maxDepth ?? DEFAULT_MAX_DEPTH;
}

/** What a spawn may give its child, and what to say when it gives less than was asked. */
export function childCeiling(session: ParentRecord, asked: number | undefined, caller: CallerIdentity = {}): { ceiling: number; spawnerCeiling: number; note?: string } {
  if (session.depth === 0) {
    // The depth-0 session gives the tree its ceiling: max_depth on its spawn sets it.
    const ceiling = asked ?? DEFAULT_MAX_DEPTH;
    return { ceiling, spawnerCeiling: ceiling };
  }
  const own = sessionCeiling(session, caller);
  if (asked === undefined) return { ceiling: own, spawnerCeiling: own };
  if (asked <= own) return { ceiling: asked, spawnerCeiling: own };
  return { ceiling: own, spawnerCeiling: own, note: `max_depth ${asked} is past this session's own ceiling of ${own}, so the child got ${own}. Ask for more with ${REQUEST_DEPTH_TOOL}.` };
}

/**
 * The freeing a session went through, when its parent let it go and no
 * registry here holds it again: the peer book that records it, or undefined.
 */
export function freedSelf(session: Pick<ParentRecord, 'childId' | 'peerAddress'>, caller: CallerIdentity = {}): PeerBook | undefined {
  for (const address of [session.peerAddress, session.childId, caller.childId]) {
    const book = freeNow(address);
    if (book) return book;
  }
  return undefined;
}

/** The sentence a spawn that would go too deep fails with. */
export function tooDeep(session: ParentRecord, ceiling: number, name: string): string {
  const base = `Bellwether is ${ceiling} level${ceiling === 1 ? '' : 's'} deep already, so ${name} would go one level too far.`;
  if (session.depth === 0) return `${base} Raise max_depth on the spawn if that is what you want.`;
  if (freedSelf(session)) return `${base} This session was freed, so no parent grants it depth: raise your own ceiling with ${AGENT_PATCH_TOOL}, depth {levels: n}, then spawn again.`;
  return `${base} Ask your parent for more with ${REQUEST_DEPTH_TOOL}, naming the work that needs it. ${ALTERNATIVES}`;
}

/** Raise the tree's ceiling to what a depth-0 spawn asked, never lower it. */
export function raiseTree(record: ParentRecord, asked: number | undefined): number | undefined {
  if (record.depth !== 0) return undefined;
  const now = record.maxDepth ?? DEFAULT_MAX_DEPTH;
  const next = Math.max(now, asked ?? DEFAULT_MAX_DEPTH);
  return next === record.maxDepth ? undefined : next;
}

/** Who a session is, for a grant's audit line and the messages a child reads. */
function sessionLabel(session: ParentRecord, caller: CallerIdentity = {}): string {
  const own = ownChildRecord(session, caller);
  if (own) return own.child.name;
  return session.depth === 0 ? `the depth-0 session ${session.id}` : `session ${session.id}`;
}

function plural(levels: number): string {
  return levels === 1 ? '1 level' : `${levels} levels`;
}

/** The refusal a request gets when it would take the tree past the ceiling it was given. */
function treeRefusal(tree: { root: ParentRecord; ceiling: number }, wanted: number): string {
  return `This tree was given a ceiling of depth ${tree.ceiling} by its depth-0 session ${tree.root.id}, and depth ${wanted} is past it, so nobody in the tree can grant it. Only the person can change that, by having the depth-0 session spawn with a higher max_depth. ${ALTERNATIVES}`;
}

/** How a grant reaches a child. The tool layer prompts the child's pane through herdr's agent.prompt. */
export type Tell = (child: ChildRecord, text: string) => Promise<void>;

/** What crosses to a far child's machine for one grant (issue #610). */
export interface FarDepthAsk {
  parentId: string;
  childId: string;
  requestId: string;
  ceiling: number;
  by: string;
  reason?: string;
  /** A refusal of a request the child forwarded for its own child (issue #843). */
  refusal?: string;
}

/** The far machine's answer: the ceiling it keeps for the child now, or why it took nothing. */
export type FarDepthAnswer = { ceiling: number } | { refused: string };

/** Send one grant to the machine a child runs on. It throws only when the answer did not come back. */
export type FarDepth = (host: string, ask: FarDepthAsk) => Promise<FarDepthAnswer>;

/**
 * Put a request this session forwards into this machine's relay outbox, for
 * the daemon on another machine that keeps the session's record (issue #843).
 * It answers whether that daemon took it now, and throws when it cannot take
 * one at all.
 */
export type DepthUpstream = (childId: string, ask: FarDepthRequest) => boolean;

/** What a grant needs from the daemon: a way to tell the child, and, for a child on another machine, a way to reach that machine. */
export interface DepthIO {
  tell: Tell;
  far?: FarDepth;
  upstream?: DepthUpstream;
}

/** The two checks every depth request passes, here or on another machine. */
function requestRefusal(levels: number, reason: string): string | undefined {
  if (!Number.isInteger(levels) || levels < 1) return `${REQUEST_DEPTH_TOOL} needs levels, a whole number of 1 or more.`;
  if (!reason.trim()) return `${REQUEST_DEPTH_TOOL} needs a reason: one sentence naming the work that needs the levels.`;
  return undefined;
}

/**
 * agent_request_depth: record the request on the caller's child record, and
 * put it in the parent's spool, where it arrives as a report. It never waits.
 */
export function requestDepth(caller: CallerIdentity, levels: number, reason: string): string {
  const refused = requestRefusal(levels, reason);
  if (refused) throw new Error(refused);
  const found = childOfCaller(caller);
  if (!found) {
    if (caller.childId && readRelayRecord(caller.childId)) {
      return `Your parent runs on another machine, and this machine's daemon did not send the request there, so nothing was asked. ${ALTERNATIVES}`;
    }
    return `This session is the depth-0 session of its tree, or a session no Bellwether parent started, so it has no parent to ask. The depth-0 session sets the tree's ceiling itself, with max_depth on agent_spawn.`;
  }
  const { parent, child } = found;
  const wanted = child.depth + levels;
  const ceiling = ceilingOf(child);
  if (wanted <= ceiling) return `You may already spawn down to depth ${ceiling}, which covers depth ${wanted}. Nothing was asked.`;
  const request: DepthRequest = { id: newDepthRequestId(), levels, ceiling: wanted, reason: oneLine(reason), at: new Date().toISOString(), state: 'pending' };
  const tree = treeOf(parent);
  if (tree && wanted > tree.ceiling) {
    const refusal = treeRefusal(tree, wanted);
    updateChild(parent.id, child.id, (entry) => {
      entry.depthRequests = [...(entry.depthRequests ?? []), { ...request, state: 'refused', decidedAt: request.at, decidedBy: 'the tree ceiling', refusal }];
    });
    return `Request ${request.id} refused at once. ${refusal}`;
  }
  updateChild(parent.id, child.id, (entry) => {
    entry.depthRequests = [...(entry.depthRequests ?? []), request];
  });
  writeReport({ parentId: parent.id, parentPaneId: parent.paneId, childId: child.id, childName: child.name, paneId: child.paneId || caller.paneId, status: 'needs-input', text: requestEvent(parent, child, request) });
  return `Asked your parent for ${plural(levels)} more, to depth ${wanted}, as request ${request.id}. Carry on with what you can do at your current ceiling of depth ${ceiling}; you will get a message with the answer, granted or refused.`;
}

/** The report a parent reads for a request. */
function requestEvent(parent: ParentRecord, child: ChildRecord, request: DepthRequest, onBehalf?: { name: string; depth: number; reason: string }): string {
  const allowance = sessionCeiling(parent);
  const head = onBehalf
    ? `${child.name} forwards a depth request from its child ${onBehalf.name} (depth ${onBehalf.depth}), who needs depth ${request.ceiling}: ${onBehalf.reason}`
    : `${child.name} asks for ${plural(request.levels)} more depth, to depth ${request.ceiling}: ${request.reason}`;
  const room = parent.depth === 0 ? `This tree's ceiling is depth ${allowance}.` : `You can grant up to depth ${allowance} yourself, and a grant past that goes on to your own parent.`;
  return [`${head}`, `Request ${request.id}. ${room} Answer with agent_patch agent ${child.name} depth {levels: ${request.ceiling - child.depth}}, or levels 0 to refuse.`].join('\n');
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export interface GrantInput {
  child: ChildRecord;
  levels: number;
  requestId?: string;
  reason?: string;
}

/**
 * Whether a grant to this child can run at all, before anything is written:
 * the sentence that refuses it, or undefined. agent_patch asks it for every
 * field before it writes any, and grantDepth asks it again, so the check and
 * the grant cannot disagree. A child on another machine takes a grant over the
 * relay (issue #610).
 */
export function depthRefusal(_child: Pick<ChildRecord, 'name' | 'host'>, levels: number): string | undefined {
  if (!Number.isInteger(levels) || levels < 0) return `${GRANT_DEPTH_FIELD} needs levels, a whole number: 0 refuses, and n lets the child's descendants reach its depth plus n. Nothing changed.`;
  return undefined;
}

/**
 * The depth field of agent_patch, run for the session `sessionId` about one
 * of its children. Levels 0 refuses. A grant within the session's own ceiling
 * lands at once; one past it goes on to the session's parent as a request of
 * its own, and lands when that parent grants.
 */
export async function grantDepth(sessionId: string, caller: CallerIdentity, input: GrantInput, io: DepthIO): Promise<string> {
  const refused = depthRefusal(input.child, input.levels);
  if (refused) throw new Error(refused);
  const session = readParent(sessionId);
  if (!session) throw new Error(`No Bellwether registry for ${sessionId}.`);
  const child = session.children.find((entry) => entry.id === input.child.id) ?? input.child;
  const open = (child.depthRequests ?? []).filter((entry) => entry.state === 'pending' || entry.state === 'forwarded');
  let request = input.requestId ? (child.depthRequests ?? []).find((entry) => entry.id === input.requestId) : open[open.length - 1];
  if (input.requestId && !request) throw new Error(`${child.name} has no depth request ${input.requestId}.`);
  if (request && request.state !== 'pending' && request.state !== 'forwarded') return `Request ${request.id} from ${child.name} was already ${request.state}.`;
  if (request?.state === 'forwarded') return `Request ${request.id} from ${child.name} already went to this session's parent as ${request.forwardedAs ?? 'a request of its own'}, and settles when that parent answers.`;
  const by = sessionLabel(session, caller);

  if (input.levels === 0) {
    if (!request) return `${child.name} has no open depth request to refuse.`;
    const refusal = `${by} refused your request ${request.id} for depth ${request.ceiling}. ${ALTERNATIVES}`;
    await settle(session.id, child.id, request.id, { granted: false, by, refusal }, io);
    return `Refused ${child.name}'s request ${request.id}, and told it so, with its two ways forward.`;
  }

  const wanted = child.depth + input.levels;
  if (wanted <= ceilingOf(child)) {
    // An open request the child's ceiling already covers, as a second forward is once the first one's grant raised it (issue #843), settles as granted.
    if (request && request.ceiling <= ceilingOf(child)) {
      const settled = await settle(session.id, child.id, request.id, { granted: true, by, ceiling: request.ceiling, levels: request.levels, reason: input.reason }, io);
      if (settled.pending) return `Granted, and pending: ${child.name} already holds depth ${ceilingOf(child)}, which covers request ${request.id}, and machine ${hostOf(child)} has not confirmed it yet (${settled.pending}). It goes again each time the link to ${hostOf(child)} comes up.`;
      return `Granted: ${child.name} already holds depth ${ceilingOf(child)}, which covers request ${request.id}, and was told so.`;
    }
    return `${child.name} may already spawn down to depth ${ceilingOf(child)}, so nothing changed.`;
  }
  if (!request) {
    request = { id: newDepthRequestId(), levels: input.levels, ceiling: wanted, reason: oneLine(input.reason ?? `granted by ${by} without a request`), at: new Date().toISOString(), state: 'pending' };
    const made = request;
    updateChild(session.id, child.id, (entry) => {
      entry.depthRequests = [...(entry.depthRequests ?? []), made];
    });
  }
  const tree = treeOf(session, caller);
  if (tree && wanted > tree.ceiling) {
    const refusal = treeRefusal(tree, wanted);
    await settle(session.id, child.id, request.id, { granted: false, by: 'the tree ceiling', refusal }, io);
    return `Depth ${wanted} is past the tree's ceiling of ${tree.ceiling}, so ${child.name}'s request ${request.id} was refused, and ${child.name} was told what would have to change.`;
  }
  const allowance = sessionCeiling(session, caller);
  if (wanted <= allowance) {
    const settled = await settle(session.id, child.id, request.id, { granted: true, by, ceiling: wanted, levels: input.levels, reason: input.reason }, io);
    if (settled.pending) return `Granted, and pending: machine ${hostOf(child)} has not confirmed depth ${wanted} for ${child.name} (${settled.pending}). The grant ${request.id} is saved on ${child.name}'s record, and it goes again each time the link to ${hostOf(child)} comes up. ${child.name} hears of it once that machine holds it.`;
    return `Granted: ${child.name} may now spawn down to depth ${wanted}, and was told so. The grant is on its record.`;
  }
  return forward(session, caller, child, request, wanted, io);
}

/** What a freed session's raise of its own ceiling did. */
export interface OwnRaise {
  before: number;
  after: number;
  text: string;
}

/**
 * The depth field of agent_patch from a freed session about itself (issue
 * #796). Nobody above it grants depth any more, so it raises its own ceiling
 * to its depth plus the levels. No tree ceiling applies, because the session
 * left that tree, and the ceiling never comes down. The raise stays on the
 * session's own record as a grant it gave itself.
 */
export function raiseOwnDepth(sessionId: string, by: string, levels: number, reason?: string): OwnRaise {
  if (!Number.isInteger(levels) || levels < 1) throw new Error(`${GRANT_DEPTH_FIELD} on this freed session needs levels, a whole number of 1 or more: no request waits for a levels 0 refusal. Nothing changed.`);
  let before = DEFAULT_MAX_DEPTH;
  let after = DEFAULT_MAX_DEPTH;
  const record = mutateParent(sessionId, (kept) => {
    before = kept.maxDepth ?? DEFAULT_MAX_DEPTH;
    const wanted = kept.depth + levels;
    after = Math.max(before, wanted);
    if (after === before) return;
    const at = new Date().toISOString();
    kept.maxDepth = after;
    kept.depthGrants = [...(kept.depthGrants ?? []), { at, by, requestId: newDepthRequestId(), levels, from: before, to: after, reason: oneLine(reason ?? `raised by ${by} itself, after its freeing`) }];
  });
  if (!record) throw new Error(`No Bellwether registry for ${sessionId}. Nothing changed.`);
  const text = after > before
    ? `Raised: ${by} may now spawn down to depth ${after}. A freed session's raise is on its own record, and nobody else was asked.`
    : `${by} may already spawn down to depth ${before}, so nothing changed.`;
  return { before, after, text };
}

/** Send a request this session cannot grant on to its own parent. */
async function forward(session: ParentRecord, caller: CallerIdentity, child: ChildRecord, request: DepthRequest, wanted: number, io: DepthIO): Promise<string> {
  const own = ownChildRecord(session, caller);
  const relay = !own && session.depth !== 0 && session.childId && !freedSelf(session, caller) ? readRelayRecord(session.childId) : undefined;
  if (relay && !relay.adopted && !relay.retiredAt && !relay.freed && io.upstream) return forwardAfar(session, caller, relay.childId, child, request, wanted, io.upstream, io);
  if (!own) {
    const remote = session.depth !== 0;
    const refusal = remote
      ? `Your request ${request.id} needs depth ${wanted}, past what ${sessionLabel(session, caller)} may grant, and its parent runs on another machine, which a depth request does not reach. ${ALTERNATIVES}`
      : treeRefusal({ root: session, ceiling: sessionCeiling(session) }, wanted);
    await settle(session.id, child.id, request.id, { granted: false, by: sessionLabel(session, caller), refusal }, io);
    return `Depth ${wanted} is past this session's ceiling, and there is no parent here to forward to, so ${child.name}'s request ${request.id} was refused and ${child.name} was told why.`;
  }
  const { parent: up, child: self } = own;
  const upstream: DepthRequest = {
    id: newDepthRequestId(),
    levels: wanted - self.depth,
    ceiling: wanted,
    reason: oneLine(`${self.name} asks on behalf of ${child.name}: ${request.reason}`),
    at: new Date().toISOString(),
    state: 'pending',
    onBehalfOf: { parentId: session.id, childId: child.id, requestId: request.id, name: child.name },
  };
  updateChild(up.id, self.id, (entry) => {
    entry.depthRequests = [...(entry.depthRequests ?? []), upstream];
  });
  updateChild(session.id, child.id, (entry) => {
    const mine = entry.depthRequests?.find((item) => item.id === request.id);
    if (mine) {
      mine.state = 'forwarded';
      mine.forwardedAs = upstream.id;
    }
  });
  writeReport({ parentId: up.id, parentPaneId: up.paneId, childId: self.id, childName: self.name, paneId: self.paneId, status: 'needs-input', text: requestEvent(up, self, upstream, { name: child.name, depth: child.depth, reason: request.reason }) });
  return `Depth ${wanted} is past this session's own ceiling of ${sessionCeiling(session, caller)}, so the request went on to this session's parent as ${upstream.id}, with a line saying ${child.name} asks and why. ${child.name} gets the answer when it lands.`;
}

/** The upstream request that forwards a child's request to this session's parent on another machine, under the id the forward keeps. */
function forwardAsk(session: ParentRecord, label: string, child: ChildRecord, request: DepthRequest, id: string): FarDepthRequest {
  return { request: id, levels: request.ceiling - session.depth, ceiling: request.ceiling, reason: oneLine(`${label} asks on behalf of ${child.name}: ${request.reason}`), onBehalfOf: { name: child.name, depth: child.depth, reason: request.reason } };
}

/** Refuse a forwarded request whose upstream this machine's relay outbox could not take, and say why. */
async function forwardFailed(session: ParentRecord, label: string, child: ChildRecord, request: DepthRequest, error: Error, io: DepthIO): Promise<void> {
  const refusal = `Your request ${request.id} needs depth ${request.ceiling}, past what ${label} may grant, and its parent on another machine cannot take it: ${error.message.replace(/\.$/, '')}. ${ALTERNATIVES}`;
  await settle(session.id, child.id, request.id, { granted: false, by: label, refusal }, io);
}

/**
 * Send a request this session cannot grant to its parent on another machine
 * (issue #843), through this machine's relay outbox. The child's request
 * reads forwarded, under the upstream id, before the outbox keeps the
 * upstream request, so an answer always finds it. A stop between the two
 * leaves a forward with nothing on its way, which `settleFarForwards` sends
 * again under the same id at the service's next start.
 */
async function forwardAfar(session: ParentRecord, caller: CallerIdentity, selfId: string, child: ChildRecord, request: DepthRequest, wanted: number, upstream: DepthUpstream, io: DepthIO): Promise<string> {
  const label = sessionLabel(session, caller);
  const ask = forwardAsk(session, label, child, { ...request, ceiling: wanted }, newDepthRequestId());
  updateChild(session.id, child.id, (entry) => {
    const mine = entry.depthRequests?.find((item) => item.id === request.id);
    if (mine && mine.state === 'pending') {
      mine.state = 'forwarded';
      mine.forwardedAs = ask.request;
    }
  });
  let connected: boolean;
  try {
    connected = upstream(selfId, ask);
  } catch (error) {
    await forwardFailed(session, label, child, request, error as Error, io);
    return `Depth ${wanted} is past this session's ceiling, and its parent's daemon on another machine cannot take a forwarded request, so ${child.name}'s request ${request.id} was refused and ${child.name} was told why: ${(error as Error).message}`;
  }
  const where = connected ? '' : `, where it waits in this machine's relay outbox until that parent's daemon connects`;
  return `Depth ${wanted} is past this session's own ceiling of ${sessionCeiling(session, caller)}, so the request went on to this session's parent on another machine as ${ask.request}${where}, with a line saying ${child.name} asks and why. ${child.name} gets the answer when it lands.`;
}

type Decision = { granted: true; by: string; ceiling: number; levels: number; reason?: string } | { granted: false; by: string; refusal: string };

/** How a settle ended: `pending` when a far machine has not confirmed a grant yet, with why. */
interface Settled {
  pending?: string;
}

/**
 * Record a decision on one request, tell the child, and settle the request
 * this one was forwarded for, all the way down the chain. A grant that raises
 * the ceiling of a child on another machine goes there first, and is recorded
 * here only once that machine answers (`confirmed`).
 */
async function settle(sessionId: string, childId: string, requestId: string, decision: Decision, io: DepthIO, confirmed = false, expect?: DepthRequest['state']): Promise<Settled> {
  const tell = io.tell;
  const current = readParent(sessionId)?.children.find((entry) => entry.id === childId);
  const asked = current?.depthRequests?.find((item) => item.id === requestId);
  // An answer for a forwarded request settles it once, whoever reads the answer first (issue #843).
  if (expect && asked && asked.state !== expect) return {};
  if (decision.granted && !confirmed && current && hostOf(current) !== LOCAL_HOST) {
    // A grant to a far child goes there first, and so does one for a request it forwarded, even one its ceiling already covers: the request it forwarded waits there for it (issue #843).
    if (decision.ceiling > ceilingOf(current) || asked?.forwardedFrom) return farGrant(sessionId, current, requestId, decision, io);
  }
  const at = new Date().toISOString();
  let before = 0;
  let request: DepthRequest | undefined;
  let again = false;
  const child = updateChild(sessionId, childId, (entry) => {
    request = entry.depthRequests?.find((item) => item.id === requestId);
    if (!request) return;
    if (expect && request.state !== expect) {
      again = true;
      return;
    }
    // A far answer recorded once already: a resend after a crash between the record and the end of the wait.
    if (confirmed && request.state === 'granted') {
      again = true;
      return;
    }
    before = ceilingOf(entry);
    request.decidedAt = at;
    request.decidedBy = decision.by;
    if (decision.granted) {
      const ceiling = Math.max(before, decision.ceiling);
      // A request the ceiling already covers is granted with no raise, as a second forward is once the first one's grant came (issue #843).
      request.state = ceiling > before || request.ceiling <= before ? 'granted' : 'refused';
      if (ceiling > before) {
        entry.maxDepth = ceiling;
        entry.depthGrants = [...(entry.depthGrants ?? []), { at, by: decision.by, requestId, levels: ceiling - entry.depth, from: before, to: ceiling, reason: decision.reason ? oneLine(decision.reason) : request.reason }];
      } else if (request.state === 'refused') {
        request.refusal = `${decision.by} could grant no deeper than depth ${decision.ceiling}, which you already have. ${ALTERNATIVES}`;
      }
    } else {
      request.state = 'refused';
      request.refusal = decision.refusal;
    }
  });
  if (!child || !request || again) return {};
  const message = request.state === 'granted'
    ? `Bellwether: ${decision.by} granted your depth request ${requestId}. You may now spawn children down to depth ${ceilingOf(child)} (you are at depth ${child.depth}). Grant reason on record: ${request.reason}`
    : `Bellwether: your depth request ${requestId} was refused. ${request.refusal ?? ALTERNATIVES}`;
  await tell(child, message);
  // A refusal of a request a child on another machine forwarded for its own child goes back there (issue #843).
  if (request.state === 'refused' && request.forwardedFrom) await farRefusal(sessionId, child, request, decision.by, io);
  if (!request.onBehalfOf) return {};
  // This request carried one from further down: settle that one too.
  const below = request.onBehalfOf;
  const holder = readParent(below.parentId);
  const waiting = holder?.children.find((entry) => entry.id === below.childId)?.depthRequests?.find((entry) => entry.id === below.requestId);
  if (!waiting) return {};
  if (request.state === 'granted') {
    await settle(below.parentId, below.childId, below.requestId, { granted: true, by: `${child.name}, with depth granted by ${decision.by}`, ceiling: Math.min(waiting.ceiling, ceilingOf(child)), levels: waiting.levels }, io);
  } else {
    await settle(below.parentId, below.childId, below.requestId, { granted: false, by: decision.by, refusal: `${child.name} forwarded it up the chain, and it went no further: ${request.refusal ?? ALTERNATIVES}` }, io);
  }
  return {};
}

/**
 * Save the refusal of a forwarded request on the child's record as a far
 * grant that raises nothing, then send it to the machine that forwarded it,
 * where the request it forwarded waits (issue #843).
 */
async function farRefusal(sessionId: string, child: ChildRecord, request: DepthRequest, by: string, io: DepthIO): Promise<void> {
  const grant: FarDepthGrant = { requestId: request.id, host: request.forwardedFrom?.host ?? hostOf(child), ceiling: Math.max(1, ceilingOf(child)), levels: 0, by, refusal: request.refusal ?? ALTERNATIVES, savedAt: new Date().toISOString() };
  updateChild(sessionId, child.id, (entry) => farDepthSaved(entry, grant));
  try {
    await sendFarGrant(sessionId, child.id, grant, io);
  } catch {
    // sendFarGrant ended the saved refusal and said why: nothing waits there for it any more.
  }
}

/** Save a grant to a child on another machine on its record, then send it there. */
async function farGrant(sessionId: string, child: ChildRecord, requestId: string, decision: Extract<Decision, { granted: true }>, io: DepthIO): Promise<Settled> {
  const grant: FarDepthGrant = { requestId, host: hostOf(child), ceiling: decision.ceiling, levels: decision.levels, by: decision.by, ...(decision.reason ? { reason: oneLine(decision.reason) } : {}), savedAt: new Date().toISOString() };
  // Saved before it is sent: a crash after the far write still leaves the grant here to send again.
  updateChild(sessionId, child.id, (entry) => farDepthSaved(entry, grant));
  return sendFarGrant(sessionId, child.id, grant, io);
}

/**
 * Send one saved grant and act on the answer. A ceiling the far machine
 * holds is recorded as a grant here before the saved grant goes, so no crash
 * loses it. A refusal there, or a machine too old to take it, ends the grant
 * and throws. An answer that did not come back leaves it saved.
 */
async function sendFarGrant(sessionId: string, childId: string, grant: FarDepthGrant, io: DepthIO): Promise<Settled> {
  const name = readParent(sessionId)?.children.find((entry) => entry.id === childId)?.name ?? childId;
  const ask: FarDepthAsk = { parentId: sessionId, childId, requestId: grant.requestId, ceiling: grant.ceiling, by: grant.by, ...(grant.reason ? { reason: grant.reason } : {}), ...(grant.refusal ? { refusal: grant.refusal } : {}) };
  let answer: FarDepthAnswer;
  try {
    answer = io.far ? await io.far(grant.host, ask) : { refused: `this daemon holds no relay link to machine ${grant.host}.` };
  } catch (error) {
    if (!(error instanceof FarPredates)) return { pending: (error as Error).message.replace(/\.$/, '') };
    answer = { refused: (error as Error).message };
  }
  if ('refused' in answer) {
    const refusal = `Field depth, about ${name} on machine ${grant.host}: refused, because ${answer.refused}`;
    updateChild(sessionId, childId, (entry) => {
      farDepthAnswered(entry, grant.requestId);
      if (grant.refusal) return;
      const request = entry.depthRequests?.find((item) => item.id === grant.requestId);
      if (request?.state === 'pending') {
        request.state = 'refused';
        request.decidedAt = new Date().toISOString();
        request.decidedBy = `machine ${grant.host}`;
        request.refusal = refusal;
      }
    });
    throw new Error(refusal);
  }
  // A refusal the far machine now holds settles nothing more here: the request was refused when it was saved.
  if (grant.refusal) {
    updateChild(sessionId, childId, (entry) => farDepthAnswered(entry, grant.requestId));
    return {};
  }
  await settle(sessionId, childId, grant.requestId, { granted: true, by: grant.by, ceiling: grant.ceiling, levels: grant.levels, ...(grant.reason ? { reason: grant.reason } : {}) }, io, true);
  updateChild(sessionId, childId, (entry) => farDepthAnswered(entry, grant.requestId));
  return {};
}

/**
 * Send again each grant this session saved for a child on a machine whose
 * relay link just came up: one whose answer a dropped link or a crash lost.
 */
export async function resendFarDepth(sessionId: string, isHost: (host: string) => boolean, io: DepthIO, log?: (line: string) => void): Promise<void> {
  for (const child of readParent(sessionId)?.children ?? []) {
    for (const grant of child.depthFarGrants ?? []) {
      if (!isHost(grant.host)) continue;
      try {
        const settled = await sendFarGrant(sessionId, child.id, grant, io);
        const what = grant.refusal ? 'refusal' : 'grant';
        log?.(settled.pending ? `depth: ${what} ${grant.requestId} to ${child.name} on machine ${grant.host} is still pending: ${settled.pending}` : `depth: machine ${grant.host} confirmed ${what} ${grant.requestId} to ${child.name}${grant.refusal ? '' : `, depth ${grant.ceiling}`}`);
      } catch (error) {
        log?.(`depth: grant ${grant.requestId} to ${child.name} ended: ${(error as Error).message}`);
      }
    }
  }
}

/** The ceiling the parent on another machine granted a child that runs here, when it granted one. */
export function grantedCeiling(childId: string | undefined): number | undefined {
  const grants = childId ? (readRelayRecord(childId)?.depthGrants ?? []) : [];
  return grants.length ? Math.max(...grants.map((grant) => grant.ceiling)) : undefined;
}

/**
 * The relay-depth request, on the machine a child runs on: write the grant
 * its parent's daemon sent, once by its request id, and raise the ceiling of
 * the child's session record here, never lowering it.
 */
export function acceptFarDepth(ask: FarDepthAsk): FarDepthAnswer {
  const record = readRelayRecord(ask.childId);
  if (!record || record.parentId !== ask.parentId || record.retiredAt) return { refused: `machine holds no running child ${ask.childId} for parent ${ask.parentId}.` };
  if (ask.refusal) {
    // A refusal of a request the child forwarded for its own child here (issue #843): kept once, and it raises nothing.
    const refusal = ask.refusal;
    if (!(record.depthRefusals ?? []).some((entry) => entry.requestId === ask.requestId)) {
      updateRelayRecord(ask.childId, (kept) => {
        kept.depthRefusals = [...(kept.depthRefusals ?? []), { requestId: ask.requestId, refusal, by: ask.by, at: new Date().toISOString() }];
      });
    }
    return { ceiling: grantedCeiling(ask.childId) ?? ask.ceiling };
  }
  if (!(record.depthGrants ?? []).some((grant) => grant.requestId === ask.requestId)) {
    updateRelayRecord(ask.childId, (kept) => {
      kept.depthGrants = [...(kept.depthGrants ?? []), { requestId: ask.requestId, ceiling: ask.ceiling, at: new Date().toISOString(), by: ask.by }];
    });
  }
  const ceiling = grantedCeiling(ask.childId) ?? ask.ceiling;
  for (const session of listParents()) {
    if (session.childId !== ask.childId || (session.maxDepth ?? DEFAULT_MAX_DEPTH) >= ceiling) continue;
    mutateParent(session.id, (kept) => {
      kept.maxDepth = Math.max(kept.maxDepth ?? DEFAULT_MAX_DEPTH, ceiling);
    });
  }
  return { ceiling };
}

/**
 * A forwarded depth request that a parent's daemon on another machine cannot
 * take (issue #843): keep the refusal on the relay record, as an answer from
 * there would be, so the request it forwarded settles from it.
 */
export function refuseForwardHere(childId: string, requestId: string, refusal: string): void {
  const record = readRelayRecord(childId);
  if (!record || (record.depthRefusals ?? []).some((entry) => entry.requestId === requestId)) return;
  updateRelayRecord(childId, (kept) => {
    kept.depthRefusals = [...(kept.depthRefusals ?? []), { requestId, refusal: `Bellwether refused it on this machine, because ${refusal}.`, by: 'this machine', at: new Date().toISOString() }];
  });
}

/**
 * Settle each request this session forwarded to its parent on another
 * machine whose answer the relay record here now holds (issue #843). A grant
 * gives the child what it asked, within the ceiling this session holds now,
 * and a refusal passes on. Each request settles once, however often this runs.
 */
export async function settleFarForwards(sessionId: string, io: DepthIO, options: { resend?: boolean } = {}): Promise<void> {
  const session = readParent(sessionId);
  const relay = session?.childId ? readRelayRecord(session.childId) : undefined;
  if (!session || !relay) return;
  const label = sessionLabel(session);
  for (const child of session.children) {
    for (const request of child.depthRequests ?? []) {
      if (request.state !== 'forwarded' || !request.forwardedAs) continue;
      const grant = (relay.depthGrants ?? []).find((entry) => entry.requestId === request.forwardedAs);
      const refused = (relay.depthRefusals ?? []).find((entry) => entry.requestId === request.forwardedAs);
      if (grant) {
        // The relay record's grants bound it, not the session's ceiling alone: a stop after the grant's write and before the raise leaves that low.
        const held = Math.max(session.maxDepth ?? DEFAULT_MAX_DEPTH, grantedCeiling(session.childId) ?? grant.ceiling);
        const ceiling = Math.min(request.ceiling, held);
        await settle(sessionId, child.id, request.id, { granted: true, by: `${label}, with depth granted by ${grant.by ?? 'its parent on another machine'}`, ceiling, levels: request.levels }, io, false, 'forwarded');
      } else if (refused) {
        await settle(sessionId, child.id, request.id, { granted: false, by: refused.by, refusal: `${label} forwarded it to its parent on another machine, and it went no further: ${refused.refusal}` }, io, false, 'forwarded');
      } else if (options.resend && io.upstream && session.childId) {
        // Unanswered: a stop may have come between the mark and the outbox write, so it goes again under the same id, which the parent's daemon records once.
        try {
          io.upstream(session.childId, forwardAsk(session, label, child, request, request.forwardedAs));
        } catch (error) {
          await forwardFailed(session, label, child, request, error as Error, io);
        }
      }
    }
  }
}

/**
 * agent_request_depth from a child whose parent runs on another machine: the
 * request it sends there, or, when it already has the depth, the answer. Its
 * own session record here holds its depth and its ceiling.
 */
export function farDepthRequest(session: Pick<ParentRecord, 'depth' | 'maxDepth'> | undefined, levels: number, reason: string): { ask: FarDepthRequest } | { answer: string } {
  const refused = requestRefusal(levels, reason);
  if (refused) throw new Error(refused);
  const depth = session?.depth ?? 1;
  const ceiling = session?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const wanted = depth + levels;
  if (wanted <= ceiling) return { answer: `You may already spawn down to depth ${ceiling}, which covers depth ${wanted}. Nothing was asked.` };
  return { ask: { request: newDepthRequestId(), levels, ceiling: wanted, reason: oneLine(reason) } };
}

/** What the far child hears once its request is on its way. */
export function farDepthAsked(ask: FarDepthRequest, ceiling: number, connected: boolean): string {
  const sent = connected ? `Asked your parent on another machine for ${plural(ask.levels)} more, to depth ${ask.ceiling}, as request ${ask.request}.` : `Your parent's daemon on another machine is not connected now, so request ${ask.request} for depth ${ask.ceiling} waits here and goes when it connects. Do not ask again.`;
  return `${sent} Carry on with what you can do at your current ceiling of depth ${ceiling}; you will get a message with the answer, granted or refused.`;
}

/**
 * A depth request from a child on another machine reached the daemon that
 * holds its record (issue #610): keep it under the id the child heard, once,
 * and put it in the parent's spool as a report.
 */
export function acceptDepthRequestFromAfar(parentId: string, childId: string, ask: FarDepthRequest, host?: string): void {
  const parent = readParent(parentId);
  const child = parent?.children.find((entry) => entry.id === childId);
  if (!parent || !child || (child.depthRequests ?? []).some((entry) => entry.id === ask.request)) return;
  // A forward for the child's own child there names that machine, where the answer goes back (issue #843).
  const behalf = ask.onBehalfOf;
  const request: DepthRequest = { id: ask.request, levels: ask.levels, ceiling: ask.ceiling, reason: oneLine(ask.reason), at: new Date().toISOString(), state: 'pending', ...(behalf ? { forwardedFrom: { host: host ?? hostOf(child), name: behalf.name, depth: behalf.depth } } : {}) };
  updateChild(parentId, childId, (entry) => {
    entry.depthRequests = [...(entry.depthRequests ?? []), request];
  });
  writeReport({ parentId, parentPaneId: parent.paneId, childId, childName: child.name, paneId: child.paneId, status: 'needs-input', text: requestEvent(parent, child, request, behalf ? { name: behalf.name, depth: behalf.depth, reason: oneLine(behalf.reason) } : undefined) });
}

/** One child's depth line and grant history, for agent_list. */
export function describeDepth(child: ChildRecord): string[] {
  const lines: string[] = [];
  const open = (child.depthRequests ?? []).filter((entry) => entry.state === 'pending' || entry.state === 'forwarded');
  for (const entry of open) lines.push(`${child.name}: depth request ${entry.id} for depth ${entry.ceiling} is ${entry.state}${entry.forwardedAs ? ` as ${entry.forwardedAs}` : ''}: ${entry.reason}`);
  for (const grant of child.depthGrants ?? []) lines.push(`${child.name}: ceiling raised from depth ${grant.from} to ${grant.to} by ${grant.by} at ${grant.at} (request ${grant.requestId}): ${grant.reason}`);
  return lines;
}
