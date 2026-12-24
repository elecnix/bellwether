// Giving a child to another session, in one call (issue #600). Handing a child
// over used to take two: `agent_free` then `agent_adopt`. Between them the
// child had no parent, so its reports went nowhere, and a concurrent adoption
// could leave it registered twice or not at all. This module moves the record
// under the child's lock, so the two halves are never observed apart.
//
// The child keeps its id wherever it goes, so no adapter in the session that
// runs it has to learn a new address. What changes is the registry that holds
// its record and, for a child on another machine, the relay record there,
// which is what routes its reports. The order is the child's machine first,
// then the recipient's registry, then the giver's, so a daemon that stops
// partway leaves the child in two registries, where the recipient's watcher
// reports it, and never in none. A report that still names the giver follows
// the `given` entry this writes, and one that arrives during the move follows
// `givingTo`, so no instant exists in which no parent takes its reports.
//
// The recipient takes no action: one notice tells it it has a new child. The
// child is told once who its parent is, through its session where the session
// takes a message and typed into its pane when it does not, which for an
// adopted session with no adapter is the only route there is. A recipient may
// hand the child back with `agent_return`, naming a reason: that is rare, and
// the tool's description says so. Only the session that gave the child may
// receive it back, so a session that adopted it cannot pass it on as a return.
import { heldByAdoption, refusal as authorityRefusal } from './authority.ts';
import { unreadBrief } from './brief-history.ts';
import { withChildLock } from './child-lock.ts';
import { holderOf, requireSession, sessionIfWhole, otherHolder } from './holder.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { localMachineId } from './machine-identity.ts';
import { isMoving } from './move-plan.ts';
import { parentId } from './paths.ts';
import { readPeerBook, sessionAddresses, type PeerBook } from './peers.ts';
import { localParentOf, writeReport } from './report.ts';
import { emptyParent, listParents, mutateParent, readParent, saveParent, upsertChild } from './registry.ts';
import { listForwards, readRelayRecord, saveForward, updateRelayRecord } from './relay-records.ts';
import { secretLedger } from './secrets.ts';
import { messageChild, type Inbox, type MessageInput } from './send.ts';
import { store } from './store/index.ts';
import type { ChildRecord, GiftEntry, GivenChild, Harness, ParentRecord, SpoolReport } from './types.ts';
import { GIVE_TOOL, RETURN_TOOL } from './tool-names.ts';
export { GIVE_TOOL, RETURN_TOOL };


/** The record fields this module alone writes. */
export const GIVE_FIELDS = ['givingTo', 'gifts'] as const;

/** How many gives one child's record keeps, and how many one giver keeps. Older entries fall off the front. */
export const GIFT_HISTORY = 20;

/** How many hops a report follows through `given` entries before the route gives up, which only a broken history could need. */
const GIFT_HOPS = 16;

/** A give this machine refuses for a reason of policy, which no retry will change. */
export class GiveRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GiveRefused';
  }
}

/** What a give needs of the daemon: the child's session, the registry it joins, and the relay for a child elsewhere. */
export interface GiveHooks {
  /** The session door, for the one notice the child gets. Absent outside a daemon, which types every notice. */
  inbox?: Inbox;
  /** This machine's herdr, for the notice to a child that runs here. */
  client?: MessageInput['herdr'];
  /** The herdr of a child's machine, for the notice a far child gets. */
  clientFor?: (host: string) => Promise<MessageInput['herdr']>;
  /** Send the notice: the path `agent_send` takes. Defaults to `messageChild`. */
  send?: (input: MessageInput) => Promise<import('./send.ts').MessageOutcome>;
  /** Drop what the giver's watcher holds for the child, so its state and unread events leave with it. */
  forget?: (parentId: string, childId: string) => void;
  /** Take the child up in the recipient's registry, so its pane is watched now and not at the next pass. */
  adopted?: (parentId: string, childId: string) => void;
  /** Write the move on the child's machine, whose relay record routes its reports. Absent when this session holds no relay. */
  relayGive?: (host: string, ask: RelayGiveAsk) => Promise<RelayGiveAnswer>;
  /** Whether a failure is a lost connection whose request may have landed, rather than an answer. */
  relayLost?: (error: unknown) => boolean;
  /** Re-read what the relay links hold open, after a parent id changed. */
  syncLinks?: () => void;
  /** Push the tool lists a change in the tree affects. */
  pushTools?: () => void;
  log?: (message: string) => void;
}

/** What this machine asks the child's machine to record at a give. */
export interface RelayGiveAsk {
  /** The giver's registry id here, which the record there names now. */
  from: string;
  /** The registry that takes the child. */
  to: string;
  toName: string;
  childId: string;
  at: string;
  reason?: string;
  /** The giver's harness session, for a record whose own registry there is found by that session. */
  fromSession?: string;
  /** The child's depth under the recipient, and the ceiling its descendants may reach. */
  depth: number;
  maxDepth: number;
}

/** What the child's machine answers a give with: it moved the record, and how many of its reports it re-addressed. */
export interface RelayGiveAnswer {
  moved: boolean;
  readdressed: number;
}

/** What a give resolves `to` to: a registry on this machine, and the session it belongs to. */
interface Recipient {
  /** The registry that takes the child. */
  id: string;
  /** The session's name, for the notices. */
  name: string;
  record: ParentRecord;
}

/** The name a session goes by in a notice: the name its own parent gave it, the name its harness gave it, or its id. */
export function sessionName(record: ParentRecord): string {
  const own = record.childId ? localParentOf(record.childId)?.child : undefined;
  const known = own?.name ?? record.agentName;
  if (known) return known;
  const holder = holderOf(record);
  return holder.kind === 'session' ? `${holder.harness} session ${record.id}` : otherHolder(holder);
}


/** The session id inside a spelling a record keeps, which can be a transcript path. */
function sessionIdentityOf(session: string): string {
  if (!session.includes('/')) return session;
  const file = session.slice(session.lastIndexOf('/') + 1).replace(/\.jsonl?$/, '');
  const underscore = file.lastIndexOf('_');
  return underscore >= 0 ? file.slice(underscore + 1) : file;
}

/** The registries this machine keeps that stand for one session: by its session, its registry id, its child id or its peer address. */
function registriesOf(session: string | undefined, addresses: readonly (string | undefined)[]): ParentRecord[] {
  return listParents().filter(
    (record) =>
      (session !== undefined && sessionIfWhole(record)?.session === session) ||
      addresses.includes(record.id) ||
      (record.childId !== undefined && addresses.includes(record.childId)) ||
      (record.peerAddress !== undefined && addresses.includes(record.peerAddress)),
  );
}

/**
 * The registry one of the caller's children keeps, which a give writes a child
 * into: the one that session already has, or one made here because a session
 * that has never held a child has no file. The session is the record's own, so
 * a session whose adapter said hello without a child id is found too.
 */
function childRegistry(child: ChildRecord, hellos: readonly string[]): ParentRecord | undefined {
  if (child.exitedAt) return undefined;
  const session = child.session?.value;
  const found = session ? registriesOf(session, [child.id, ...hellos]) : [];
  if (found.length > 1) {
    throw new GiveRefused(`${child.name} answers to ${found.length} registries on this machine (${found.map((record) => record.id).join(', ')}), so nothing here can say which one takes its children. Resume it once, and give it again. Nothing changed.`);
  }
  if (found[0]) return found[0];
  if (!session) return undefined;
  // The registry is keyed by the harness kind the record names, which is the id its session's own registry goes by.
  const harness = child.harness as Harness;
  return saveParent(
    emptyParent(harness, sessionIdentityOf(session), child.cwd ?? process.cwd(), {
      id: parentId(harness, sessionIdentityOf(session)),
      host: LOCAL_HOST,
      machineId: localMachineId(),
      depth: child.depth,
      childId: child.id,
      paneId: child.paneId,
      ...(child.workspaceId ? { workspaceId: child.workspaceId } : {}),
    }),
  );
}

/** Why a registry cannot take a child: its session ended, or it moved away. */
function endedReason(record: ParentRecord): string | undefined {
  if (record.releasedAt) return `it moved to machine ${record.releasedTo ?? 'another machine'} at ${record.releasedAt}`;
  if (record.paneEnd) return `its pane ended at ${record.paneEnd.at}`;
  const failure = record.restartFailed;
  if (failure?.start) return `a start of it at ${failure.at} failed`;
  if (failure) return `a restart at ${failure.at} closed its pane ${failure.oldPane} and did not start it again`;
  return undefined;
}

/** The peer book a session holds, read under the first address that has one. */
function bookOf(addresses: readonly string[]): PeerBook | undefined {
  for (const address of addresses) {
    const book = readPeerBook(address);
    if (book) return book;
  }
  return undefined;
}

/**
 * The session a give sends the child to: one of the caller's children, or a
 * peer whose address the caller holds. Anything else is refused, naming what
 * the caller may pass. A child answers to its id, its name, its pane, or the
 * name its harness gave it.
 */
function recipientFor(giver: ParentRecord, to: string, hellos: readonly string[], given: ChildRecord): Recipient {
  const child = giver.children.find((entry) => entry.id === to || entry.name === to || entry.paneId === to) ?? giver.children.find((entry) => entry.agentName === to);
  if (child) {
    // A session runs one child per pane and one registry per session: a child cannot take itself, and its own registry is where it already sits.
    if (child.id === given.id || (child.session && given.session && sessionIdentityOf(child.session.value) === sessionIdentityOf(given.session.value))) {
      throw new GiveRefused(`${given.name} cannot take itself, and its own registry is where it already sits. Name another session. Nothing changed.`);
    }
    if (hostOf(child) !== LOCAL_HOST) {
      throw new GiveRefused(`${child.name} runs on machine ${hostOf(child)}, and its registry is there. A give moves a record between registries on one machine, so name a session here, or a peer whose registry is here. Nothing changed.`);
    }
    const record = childRegistry(child, hellos);
    if (!record) throw new GiveRefused(`${child.name} (child ${child.id}) has no harness session on its record, so this machine holds no registry of its own for it and no child could go there. Nothing changed.`);
    const ended = endedReason(record);
    if (ended) throw new GiveRefused(`${child.name} cannot take a child: ${ended}. Nothing changed.`);
    return { id: record.id, name: sessionName(record), record };
  }
  const book = bookOf(sessionAddresses(giver));
  const peer = book?.peers.find((entry) => entry.address === to) ?? namedOnce(book, to);
  if (!peer) {
    throw new GiveRefused(`"${to}" is neither one of this session's children nor a peer whose address this session holds, so there is nobody to give a child to. Call agent_list to see the children, and peer_send to see the peers. Nothing changed.`);
  }
  if ((peer.host ?? LOCAL_HOST) !== LOCAL_HOST) {
    throw new GiveRefused(`${peer.name} runs on machine ${peer.host}, and a give moves a record between registries on one machine. Name a session here. Nothing changed.`);
  }
  const record = (peer.registryId ? readParent(peer.registryId) : undefined) ?? listParents().find((entry) => entry.peerAddress === peer.address || entry.childId === peer.address);
  if (!record) {
    throw new GiveRefused(`"${to}" is ${peer.name} (${peer.address}), and this machine holds no registry of the session it stands for, so nothing here could take the child. Nothing changed.`);
  }
  const ended = endedReason(record);
  if (ended) throw new GiveRefused(`${peer.name} cannot take a child: ${ended}. Nothing changed.`);
  return { id: record.id, name: sessionName(record), record };
}

/** A peer a name picks out, when exactly one entry carries it. */
function namedOnce(book: PeerBook | undefined, name: string): PeerBook['peers'][number] | undefined {
  const named = (book?.peers ?? []).filter((entry) => entry.name === name);
  return named.length === 1 ? named[0] : undefined;
}

/** Whether the recipient sits below the child in the tree, which would make the tree a loop. */
function belowChild(giver: ParentRecord, child: ChildRecord, recipient: ParentRecord): boolean {
  const seen = new Set<string>();
  let current: ParentRecord | undefined = recipient;
  for (let hops = 0; hops < 64 && current; hops += 1) {
    if (seen.has(current.id) || current.id === giver.id) return false;
    seen.add(current.id);
    if (current.id === child.id) return true;
    current = current.childId ? localParentOf(current.childId)?.parent : undefined;
  }
  return false;
}

/** The registries of the child's own, which hold the children it spawned. */
function childsOwn(child: ChildRecord): ParentRecord[] {
  const session = child.session?.value;
  return session ? registriesOf(session, [child.id]) : [];
}

/** The refusal for a child this session may not give now, or undefined. */
function refusal(child: ChildRecord): string | undefined {
  const refused = authorityRefusal(child, 'give');
  if (refused) return refused;
  if (heldByAdoption(child) && !child.session) {
    return `${child.name} is an adopted session whose harness session herdr has not reported, so the registry that would take it could not be found by session. Adopt it again once herdr reports the session, and give it then. Nothing changed.`;
  }
  if (child.exitedAt) return `${child.name} has exited, so there is no session for a new parent to receive. Resume it with agent_spawn and resume first, or free it. Nothing changed.`;
  if (isMoving(child)) return `${child.name} is crossing to another machine. Give it once the crossing ends. Nothing changed.`;
  if (child.restartRequestedAt) return `${child.name} has a restart pending. Give it once the restart ends. Nothing changed.`;
  if (child.teleportRequest) return `${child.name} has a teleport pending. Give it once the teleport ends. Nothing changed.`;
  if (child.retireRequestedAt) return `${child.name} asked to be retired, which the daemon carries out once it exits. A give would leave that retirement with no owner. Nothing changed.`;
  if (child.startingUntil && Date.parse(child.startingUntil) > Date.now()) return `${child.name} is still starting, until ${child.startingUntil}. Give it once its start answers. Nothing changed.`;
  const brief = unreadBrief(child);
  if (brief) return `${child.name} has not read its brief (brief ${brief.n}, written at ${brief.at}), and a give would hand an unread brief to a session that did not write it. Give it once it has read the brief. Nothing changed.`;
  const live = secretLedger(child).grants.filter((grant) => !grant.revokedAt && !grant.failed && Date.parse(grant.until) > Date.now());
  if (live.length) {
    const names = live.map((grant) => `${grant.name}, until ${grant.until}`).join('; ');
    const them = live.length === 1 ? 'it' : 'them';
    return `${child.name} holds ${live.length === 1 ? 'a live secret grant' : `${live.length} live secret grants`} (${names}), and only the session that asked may revoke ${them}. Revoke ${them} with secret_revoke first, or wait until the ceiling passes, and give the child afterwards. Nothing changed.`;
  }
  return undefined;
}

/** The notice a child reads when it changes hands. */
function childNotice(child: ChildRecord, fromName: string, to: Recipient, how: 'given' | 'returned', reason: string | undefined, at: string): string {
  const note = reason ? ` The reason, in the giver's words: ${reason}` : '';
  const lead = how === 'given' ? `You have a new parent: ${to.name}, at ${to.id}.` : `You are back with ${to.name}, at ${to.id}, the session that gave you away.`;
  return [
    `${lead} ${fromName} ${how === 'given' ? 'gave you' : 'took you back'} at ${at}.${note}`,
    `You keep child id ${child.id}, so nothing you call needs a new id. parent_report, agent_request_depth and request_retirement reach ${to.name} from now on, and its turns are the ones you wake. If your adapter was told a different parent, it answers to this one at its next hello.`,
    'Your briefs, your unread events and your watch thresholds went with you.',
  ].join('\n');
}

/** The words the recipient reads when a child arrives. */
function recipientNotice(child: ChildRecord, fromName: string, fromId: string, reason: string | undefined, how: 'given' | 'returned', carried: number, at: string): string {
  const lead = how === 'given' ? `${child.name} is now your child: ${fromName} gave it at ${at}` : `${child.name} is back with you: the session you gave it to returned it at ${at}`;
  const note = reason ? ` The reason: ${reason}` : '';
  const where = hostOf(child) === LOCAL_HOST ? `pane ${child.paneId}` : `pane ${child.paneId} on machine ${hostOf(child)}`;
  const events = carried ? ` ${carried} report${carried === 1 ? '' : 's'} that had not reached ${fromName} came with it.` : '';
  const back = how === 'returned' ? '' : ` A return is rare and discouraged, and agent_return hands it back to ${fromName} with a reason if it cannot stay with you.`;
  return `${lead}${note} It keeps child id ${child.id} and runs in ${where}, and its turns wake you from now on.${events} You took no action for it: this notice is the whole of it.${back}\nThe session that gave it: ${fromName} (${fromId}).`;
}

/** Move the giver's unread outbox entries for a child to the recipient's outbox, so an event it never saw is not lost. */
function moveUnreadEvents(fromId: string, toId: string, child: ChildRecord): void {
  for (const entry of store().outbox(fromId)) {
    if (entry.childId !== child.id || entry.read) continue;
    store().addOutbox(toId, entry);
    store().markOutboxRead(fromId, entry.receipt);
  }
}

/**
 * Re-address the reports the giver had not read yet, so the recipient reads them in the order they
 * arrived. A report keeps its receipt, so the giver's watcher writing the same one again applies once.
 */
function carryReports(fromId: string, toId: string, child: ChildRecord, recipient: ParentRecord): number {
  const read = store().reportsSince(fromId, store().reportCursor(fromId));
  if (!read) return 0;
  let carried = 0;
  for (const report of read.reports) {
    if (report.peer || report.gift || report.childId !== child.id) continue;
    const receipt = report.receipt ?? `given-${report.seq}-${fromId}`;
    const written = store().appendReport({
      parentId: toId,
      ...(recipient.paneId ? { parentPaneId: recipient.paneId } : {}),
      childId: child.id,
      childName: child.name,
      ...(report.paneId ? { paneId: report.paneId } : {}),
      status: report.status,
      text: report.text,
      at: report.at,
      receipt,
      ...(report.via ? { via: report.via } : {}),
      ...(report.toolOffered !== undefined ? { toolOffered: report.toolOffered } : {}),
    });
    if (!written.duplicate) carried += 1;
  }
  return carried;
}

/** Tell the child once, through its session where the session takes a message and typed into its pane when it does not. */
async function tellChild(hooks: GiveHooks, child: ChildRecord, text: string): Promise<string> {
  const host = hostOf(child);
  const herdr = host === LOCAL_HOST ? hooks.client : await hooks.clientFor?.(host).catch(() => undefined);
  if (!herdr) return `It was not told: this session holds no herdr for ${host === LOCAL_HOST ? 'this machine' : `machine ${host}`}.`;
  const send = hooks.send ?? messageChild;
  try {
    const outcome = await send({ herdr, parentId: localParentOf(child.id)?.parent.id ?? '', from: 'Bellwether, about your new parent', child, text, ...(hooks.inbox ? { inbox: hooks.inbox } : {}) });
    return outcome.message.path === 'session'
      ? `It was told in its session as message ${outcome.message.id}.`
      : `It was told by typing into pane ${child.paneId} as message ${outcome.message.id}, because nothing in its session takes a message.`;
  } catch (error) {
    return `It was not told: ${(error as Error).message}`;
  }
}

/** The record as this module alone may write it. */
function writableGiving(child: ChildRecord): { -readonly [K in (typeof GIVE_FIELDS)[number]]: ChildRecord[K] } {
  return child as { -readonly [K in (typeof GIVE_FIELDS)[number]]: ChildRecord[K] };
}

/** Mark a child as being given, while the move runs, so a report that arrives in the window follows it. */
function markGiving(giverId: string, childId: string, mark: ChildRecord['givingTo']): void {
  mutateParent(giverId, (kept) => {
    const entry = kept.children.find((each) => each.id === childId);
    if (!entry) return;
    if (mark) writableGiving(entry).givingTo = mark;
    else delete writableGiving(entry).givingTo;
  });
}

/**
 * Move one child from this session to another, under the child's lock: every
 * check runs before anything is written, a far child's machine records the
 * move first, and a failure undoes what this machine wrote. `how` says whether
 * the caller gave the child or the recipient handed it back, which the notices
 * and the history keep.
 */
async function giveUnderLock(hooks: GiveHooks, giverId: string, childId: string, to: string, reason: string | undefined, how: 'given' | 'returned', hellos: readonly string[]): Promise<string> {
  const giver = readParent(giverId);
  const child = giver?.children.find((entry) => entry.id === childId);
  if (!giver || !child) throw new GiveRefused(`${childId} left this session's registry before the give could take the lock. Nothing changed.`);
  const why = refusal(child);
  if (why) throw new GiveRefused(why);
  const recipient = how === 'returned' ? returningTo(child, to) : recipientFor(giver, to, hellos, child);
  if (recipient.id === giver.id) throw new GiveRefused(`This session cannot give ${child.name} to itself. Nothing changed.`);
  const recipientHolder = holderOf(recipient.record);
  if (recipientHolder.kind === 'workflow') throw new GiveRefused(`${recipient.name} is the workflow ${recipientHolder.workflowId}, whose children are the steps its script starts, so it takes no child given to it. Nothing changed.`);
  if (recipient.id === child.id) throw new GiveRefused(`This session cannot give ${child.name} to itself. Nothing changed.`);
  if (belowChild(giver, child, recipient.record)) throw new GiveRefused(`${recipient.name} sits below ${child.name} in the tree, so giving ${child.name} to it would make the tree a loop. Nothing changed.`);
  const at = new Date().toISOString();
  const newDepth = recipient.record.depth + 1;
  const ceiling = recipient.record.maxDepth ?? child.maxDepth ?? newDepth;
  const maxDepth = Math.max(newDepth, Math.min(child.maxDepth ?? ceiling, ceiling));
  if (newDepth !== child.depth) {
    const own = childsOwn(child).filter((record) => record.children.length > 0);
    if (own.length) {
      const names = own.flatMap((record) => record.children.map((entry) => entry.name)).join(', ');
      throw new GiveRefused(`${child.name} holds children of its own (${names}) at depth ${child.depth}, and ${recipient.name} would put it at ${newDepth}. Moving it would change what they may do, so free or hand them over first, or give it to a session at its own depth. Nothing changed.`);
    }
  }
  const giverName = sessionName(giver);
  const host = hostOf(child);
  const note = reason?.trim() || undefined;

  // The recipient's registry takes the record first, so a daemon that stops between the two writes leaves the
  // child in both places, where the recipient's watcher reports it, and never in neither. Both copies take
  // reports, so a report that arrives in the window lands either way (issue #600).
  const gift: GiftEntry = { from: giver.id, fromName: giverName, to: recipient.id, toName: recipient.name, at, ...(note ? { reason: note } : {}), ...(how === 'returned' ? { returnedAt: at } : {}) };
  const moved: ChildRecord = { ...child, depth: newDepth, maxDepth, gifts: [...(child.gifts ?? []), gift].slice(-GIFT_HISTORY) };
  delete (moved as { givingTo?: unknown }).givingTo;
  upsertChild(recipient.id, moved);
  // The giver keeps the child's id and where it went, so a report that still names this session follows it,
  // and drops its own copy, so exactly one registry holds the child once this returns.
  const given: GivenChild = { id: child.id, name: child.name, to: recipient.id, at };
  mutateParent(giver.id, (kept) => {
    kept.children = kept.children.filter((each) => each.id !== child.id);
    kept.given = [...(kept.given ?? []).filter((each) => each.id !== child.id), given].slice(-GIFT_HISTORY);
  });
  // The child's own registry here keeps the depth it now sits at, so a request it makes is answered from the tree it is in.
  for (const record of childsOwn(child)) {
    if (record.id === recipient.id || record.id === giver.id) continue;
    mutateParent(record.id, (kept) => {
      kept.depth = newDepth;
      if (!kept.childId) kept.childId = child.id;
    });
  }

  // A child on another machine has its relay record moved too, because that record is what routes its reports. A
  // refusal there puts the local move back, so a session that cannot change the machine it does not own changes nothing.
  let doubt: string | undefined;
  const giverSession = sessionIfWhole(giver)?.session;
  if (host !== LOCAL_HOST) {
    if (!hooks.relayGive) {
      undoGive(giver.id, recipient.id, child);
      throw new GiveRefused(`${child.name} runs on machine ${host}, and this session holds no relay link to record the move there. Nothing changed.`);
    }
    try {
      await hooks.relayGive(host, { from: giver.id, to: recipient.id, toName: recipient.name, childId: child.id, at, ...(note ? { reason: note } : {}), ...(giverSession ? { fromSession: giverSession } : {}), depth: newDepth, maxDepth });
    } catch (error) {
      const why = (error as Error).message.replace(/\.$/, '');
      if (hooks.relayLost?.(error) !== true) {
        undoGive(giver.id, recipient.id, child);
        throw new GiveRefused(`Giving ${child.name} stopped before this session changed its registry: ${why}. This session still holds ${child.name}.`);
      }
      // That machine may hold the move, and it may not. The child stays with the recipient here, and this
      // session keeps a copy that says where it went, so a report that machine still addresses here follows
      // it. A second give, once the machine answers, finishes what the lost answer left open.
      doubt = why;
      hooks.log?.(`give: machine ${host} did not answer the give of ${child.name} (${child.id}); its record there may still name ${giver.id}`);
      const held: ChildRecord = { ...moved, givingTo: { to: recipient.id, from: giver.id, at, inDoubt: true } };
      upsertChild(giver.id, held);
      mutateParent(giver.id, (kept) => {
        kept.given = kept.given?.map((each) => (each.id === child.id ? { ...each, inDoubt: true as const } : each));
      });
    }
  }

  // What the giver had not delivered goes with the child: its unread events, and the reports it wrote that nobody read yet.
  moveUnreadEvents(giver.id, recipient.id, child);
  const carried = carryReports(giver.id, recipient.id, child, recipient.record);
  hooks.forget?.(giver.id, child.id);
  // The recipient takes it up now, so its pane is watched and its thresholds apply before the next pass.
  hooks.adopted?.(recipient.id, child.id);
  writeReport({ parentId: recipient.id, childId: child.id, childName: child.name, status: 'progress', text: recipientNotice(child, giverName, giver.id, note, how, carried, at), gift: { childId: child.id, from: giver.id, fromName: giverName, at, ...(note ? { reason: note } : {}) }, at });
  hooks.syncLinks?.();
  hooks.pushTools?.();
  hooks.log?.(`give: ${giver.id} gave ${child.name} (${child.id}) to ${recipient.id}${host === LOCAL_HOST ? '' : ` on machine ${host}`}${how === 'returned' ? ', returned' : ''}${doubt ? ', with the move there in doubt' : ''}`);

  const told = await tellChild(hooks, moved, childNotice(moved, giverName, recipient, how, note, at));
  const lead =
    how === 'given'
      ? `${child.name} is now ${recipient.name}'s child (${recipient.id}): it keeps child id ${child.id}, and its briefs, unread events and watch thresholds moved with it. Its reports, depth requests and retirement reach ${recipient.name} from now on.`
      : `${child.name} went back to ${recipient.name} (${recipient.id}), which gave it to this session. It keeps child id ${child.id}.`;
  const caveat = doubt ? `Machine ${host}, which routes ${child.name}'s reports, did not answer (${doubt}), so this session keeps a copy that says where the child went: its reports reach ${recipient.name} either way, and a second give once that machine answers settles the record there.` : undefined;
  return [lead, `Its record left this session's registry, and this session keeps it under \`given\`, so a report that still names this session as its parent follows it there.${carried ? ` ${carried} report${carried === 1 ? '' : 's'} it had written here went with it.` : ''}`, ...(caveat ? [caveat] : []), told].join('\n');
}

/**
 * Put back what a give wrote when the child's machine refuses the move: the
 * child returns to this session's registry, the recipient loses it, and the
 * history forgets it. A refusal there reaches this before any report could have
 * followed the move, because the giver's own copy stays where reports land.
 */
function undoGive(giverId: string, recipientId: string, child: ChildRecord): void {
  mutateParent(recipientId, (kept) => {
    kept.children = kept.children.filter((each) => each.id !== child.id);
  });
  mutateParent(giverId, (kept) => {
    if (!kept.children.some((each) => each.id === child.id)) kept.children = [...kept.children, child];
    kept.given = (kept.given ?? []).filter((each) => each.id !== child.id);
  });
  for (const record of childsOwn(child)) {
    if (record.id === recipientId || record.id === giverId) continue;
    mutateParent(record.id, (kept) => {
      kept.depth = child.depth;
    });
  }
}

/** Give one of this session's children to one of its children or a peer. */
export async function giveChild(hooks: GiveHooks, giverId: string, input: { child: string; to: string; reason?: string }, hellos: readonly string[] = []): Promise<string> {
  const giver = readParent(giverId);
  if (!giver) throw new Error(`No Bellwether registry for ${giverId}.`);
  requireSession(giver, 'agent_give');
  const child = giver.children.find((entry) => entry.id === input.child || entry.name === input.child || entry.paneId === input.child);
  if (!child) throw new GiveRefused(`No child of this session matches "${input.child}". Call agent_list to see them. Nothing changed.`);
  const to = input.to?.trim();
  if (!to) throw new GiveRefused(`agent_give needs a session to give ${child.name} to: one of this session's children, or a peer whose registry is on this machine. Nothing changed.`);
  return withChildLock(child.id, `${child.name} (child ${child.id})`, 'give', () => giveUnderLock(hooks, giverId, child.id, to, input.reason, 'given', hellos), undefined, undefined, { action: 'given' });
}

/**
 * The recipient a return names: the session that gave the child, read from the
 * newest entry of its history. A child this session adopted or spawned has no
 * entry, so there is nothing to return it to, and a child that came back by a
 * return does not bounce again.
 */
function returningTo(child: ChildRecord, to: string): Recipient {
  const newest = child.gifts?.at(-1);
  if (!newest) throw new GiveRefused(`${child.name} did not come to this session by a give, so there is nothing to return it to. A child this session adopted or spawned is this session's: agent_free ends the supervision, and agent_give hands it to another session. Nothing changed.`);
  if (newest.returnedAt) throw new GiveRefused(`${child.name} came back to this session by a return at ${newest.returnedAt}, and a return hands a child back once. Free it, or give it to another session, if it should move again. Nothing changed.`);
  const record = newest.from ? readParent(newest.from) : undefined;
  if (!record) throw new GiveRefused(`${child.name} came from ${newest.fromName} (${newest.from}), and this machine holds no registry of that session, so there is nowhere to return it to: it may have ended or moved. Nothing changed.`);
  if (to && to !== record.id && to !== newest.fromName) throw new GiveRefused(`${child.name} came from ${newest.fromName} (${record.id}), so a return goes there and nowhere else. agent_give sends it to any session that may take it. Nothing changed.`);
  const ended = endedReason(record);
  if (ended) throw new GiveRefused(`${newest.fromName} cannot take ${child.name} back: ${ended}. Nothing changed.`);
  return { id: record.id, name: sessionName(record), record };
}

/** Hand one child back to the session that gave it, with the reason the caller states. */
export async function returnChild(hooks: GiveHooks, holderId: string, input: { child: string; reason?: string; to?: string }): Promise<string> {
  const holder = readParent(holderId);
  if (!holder) throw new Error(`No Bellwether registry for ${holderId}.`);
  const child = holder.children.find((entry) => entry.id === input.child || entry.name === input.child || entry.paneId === input.child);
  if (!child) throw new GiveRefused(`No child of this session matches "${input.child}". Call agent_list to see them. Nothing changed.`);
  const reason = input.reason?.trim();
  if (!reason) throw new GiveRefused(`agent_return needs a reason: it says why ${child.name} could not stay with this session, and the session that gave it reads it. A return is rare and discouraged, so the reason is what makes it count. Nothing changed.`);
  return withChildLock(child.id, `${child.name} (child ${child.id})`, 'return', () => giveUnderLock(hooks, holderId, child.id, input.to?.trim() ?? '', reason, 'returned', []), undefined, undefined, { action: 'given' });
}

/**
 * The session that holds a child a give moved out of the registry a report
 * names: it follows each `given` entry, so a report written before a give
 * reaches the session that took the child. The marker a move in flight writes
 * wins over the history, so a report that arrives mid-move follows the child
 * at once. Undefined when no entry on this machine carries the child onward.
 */
export function giftedHolder(from: ParentRecord, childId: string, depth = 0): { parent: ParentRecord; child: ChildRecord } | undefined {
  if (depth > GIFT_HOPS) return undefined;
  const here = from.children.find((child) => child.id === childId);
  if (here?.givingTo) {
    const next = readParent(here.givingTo.to);
    const moved = next?.children.find((child) => child.id === childId);
    if (next && moved) return { parent: next, child: moved };
  }
  const entry = from.given?.find((each) => each.id === childId);
  if (!entry) return undefined;
  const next = readParent(entry.to);
  if (!next) return undefined;
  const moved = next.children.find((child) => child.id === childId);
  if (moved && !moved.givingTo) return { parent: next, child: moved };
  return giftedHolder(next, childId, depth + 1);
}

/** The receipt that makes a report the giver's watcher hands on apply once at the recipient. */
export function giftReceipt(report: SpoolReport): string {
  return report.receipt ?? `given-${report.seq}-${report.parentId}`;
}

/**
 * Record a give on the machine that runs the child: its relay record names
 * the recipient, so the reports it writes from now on wait for that session,
 * and every report it already holds for the child moves to the recipient's
 * queue. The giver stays on the record as the one that gave it, so a report
 * written before the move that names it still finds its way. A second request
 * for a child already moved to that recipient answers `moved` alone, so a
 * connection that lost its first answer changes nothing twice.
 */
export function acceptRelayGive(ask: RelayGiveAsk, log?: (line: string) => void): RelayGiveAnswer {
  const record = readRelayRecord(ask.childId);
  if (!record || record.retiredAt) throw new Error(`this machine holds no running child ${ask.childId}`);
  if (record.freed) throw new Error(`${record.name} was freed at ${record.freed.at}, so no parent can take it now`);
  if (record.parentId !== ask.from && record.parentId !== ask.to) {
    throw new Error(`this machine's record for ${record.name} names parent ${record.parentId}, which is neither ${ask.from} nor ${ask.to}, so the child is another parent's and this give is refused`);
  }
  if (record.parentId === ask.from) {
    updateRelayRecord(ask.childId, (kept) => {
      kept.parentId = ask.to;
      kept.givenBy = [...(kept.givenBy ?? []).filter((address) => address !== ask.from), ask.from].slice(-8);
    });
  }
  const readdressed = readdressForwards(ask.childId, ask.from, ask.to);
  const adoptedOwn = adoptOwnRegistry(ask);
  log?.(`relay-give: child ${ask.childId} on this machine moved from parent ${ask.from} to ${ask.to}${readdressed ? `, with ${readdressed} report${readdressed === 1 ? '' : 's'} re-addressed` : ''}${adoptedOwn ? `, and registry ${adoptedOwn} now sits at depth ${ask.depth}` : ''}`);
  return { moved: true, readdressed };
}

/** Move the reports in this machine's relay outbox for a child to the recipient's queue, without touching one already there. */
function readdressForwards(childId: string, from: string, to: string): number {
  let moved = 0;
  for (const entry of listForwards()) {
    if (entry.childId !== childId || entry.parentId !== from) continue;
    // A refused entry stays refused: only the parent it waits for changes.
    saveForward({ ...entry, parentId: to });
    moved += 1;
  }
  return moved;
}

/** Put the child's own registry here at the depth it now sits at, which a request it makes is answered from. */
function adoptOwnRegistry(ask: RelayGiveAsk): string | undefined {
  const registries = ask.fromSession ? listParents().filter((record) => sessionIfWhole(record)?.session === ask.fromSession) : [];
  for (const record of registries) {
    if (!record.children.some((child) => child.id === ask.childId)) continue;
    mutateParent(record.id, (kept) => {
      kept.depth = ask.depth;
      if (!kept.maxDepth || kept.maxDepth > ask.maxDepth) kept.maxDepth = ask.maxDepth;
    });
    return record.id;
  }
  return undefined;
}

/** Whether a relay answer was lost, rather than a refusal that changed nothing. */
export function relayGone(error: unknown): boolean {
  return (error as { name?: string })?.name === 'RelayAnswerLost';
}
