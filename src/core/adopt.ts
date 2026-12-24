// Adopting a pane. An agent started by hand, or by a script such as
// herdr-spawn.sh, never passed through agent_spawn, so no parent watches it.
// agent_adopt registers it as a child of this parent, and the watcher picks it
// up on its next pass like any spawned child.
//
// The pane can sit on another machine. The parent reads it from that
// machine's herdr, as it reads a remote child it spawned, and asks that
// machine's daemon to record the adoption over the relay connection it holds.
// That daemon knows both its own parents and the claims of parents on other
// machines, so it decides whether someone already watches the pane.
import type { GatewayReport } from './gateway.ts';
import { socketOfClient } from './herdr-link.ts';
import type { HerdrClient, HerdrPane } from './herdr-client.ts';
import { LOCAL_HOST, farSessionOf, machineNames } from './machine.ts';
import { newChildId } from './outbox.ts';
import { acquired, adoptionInDoubt, adoptionSettled, farRecordHeld, farRecordLost, replaced as markReplaced, standsForSession, takenUp } from './authority.ts';
import { nextStart, shellAdoptLine, shellReportLine, type NextStart } from './next-start.ts';
import { freedBookOfSession } from './peers.ts';
import { ClaimRefused, claimantOf, decideClaim, registryHolderOf, type PaneClaim } from './pane-claims.ts';
import { RelayAnswerLost } from './relay-answer.ts';
import { removeRelayRecord } from './relay-records.ts';
import { listParents, readParent, updateChild, upsertChild } from './registry.ts';
import { learnChild } from './knowledge-lineage.ts';
import { withChildLock } from './child-lock.ts';
import { isMoving } from './move-plan.ts';
import { claimCovers, claimPlace, clearRetirement, ownsWorktree } from './retire.ts';
import { herdrLink } from './spawn.ts';
import { harnessFor, type HarnessEntry } from './harnesses/index.ts';
import { takeFromDeadHolder, type HolderCheck, type TakenFrom } from './dead-holder.ts';
import type { ChildRecord, FreedChild, ParentRecord } from './types.ts';
import { sameSession } from './pane-fate.ts';
import { resolveInactiveMs } from './inactivity.ts';
import type { SessionReach } from './adopted-session.ts';
import { firstRun, runStarts, stopAwaiting } from './incarnation.ts';
import { firstPlacement, workspaceSeen } from './placement.ts';
import { busyAt, firstTurn, statusChanged, turnsAlreadyDone } from './turn.ts';

/** The machine and pane an adoption names, and the other way to read it, when there is one. */
export interface AdoptTarget {
  host: string;
  target: string;
  /** For a pane id on this machine, as w7R:p1: the agent its second half names on a saved machine its first half names. */
  otherReading?: { host: string; target: string };
}

const WORKSPACE_ID = /^w[0-9A-Za-z]+$/;
const PANE_PART = /^p[0-9A-Za-z]+$/;

/**
 * The machine and pane an adoption names. A pane id is a workspace id and a
 * pane, as w1:p5 or w7R:p1, and reads as a pane on this machine, or on the
 * machine the call names. A target with two colons names its machine first,
 * as child-box:w7R:p1, and so does one whose halves are not a pane id, as
 * child-box:first-mate. The shape decides, never a lookup: w7R:p1 is a pane
 * id, and `otherReading` keeps the agent p1 on a machine labelled w7R, which
 * the caller names only when this machine has no such pane and that machine
 * is saved.
 */
export function adoptTarget(target: string, machine?: string): AdoptTarget {
  const colon = target.indexOf(':');
  const prefix = colon > 0 ? target.slice(0, colon) : '';
  const rest = colon > 0 ? target.slice(colon + 1) : '';
  const paneId = Boolean(prefix && rest) && WORKSPACE_ID.test(prefix) && PANE_PART.test(rest);
  const prefixed = Boolean(prefix && rest) && !paneId;
  if (!prefixed) return { host: machine ?? LOCAL_HOST, target, ...(paneId && !machine ? { otherReading: { host: prefix, target: rest } } : {}) };
  if (machine && machine !== prefix) throw new Error(`The call names machine ${machine}, but its target ${target} names machine ${prefix}. Name one.`);
  return { host: prefix, target: rest };
}

export interface AdoptOptions {
  /** A pane id, or the name of a live agent, on the host. */
  target: string;
  host?: string;
  /**
   * For a pane on this machine: whether a Bellwether adapter from its session
   * is connected, as the daemon sees it. `none` records `noAdapter` on the
   * child, so a parent that reads the record later learns the child cannot
   * report yet (issue #149).
   */
  sessionReach?: (paneId: string) => SessionReach;
  /** The gateway the adapter connected from a pane on this machine reports (issue #813). */
  sessionGateway?: (paneId: string) => GatewayReport | undefined;
  /** The handle to use for the child. Defaults to the agent's herdr name. */
  name?: string;
  /**
   * For a pane whose session this parent freed: the freeing, so the adoption
   * makes the agent this session's child again under its own id, with the
   * history its knowledge entry holds. The pane must run the session the
   * freeing recorded; otherwise Bellwether refuses rather than give that id to
   * another agent, and a freeing that recorded no session is refused too
   * (issue #801).
   */
  readopt?: Pick<FreedChild, 'id' | 'name' | 'session'>;
  stuckMinutes?: number;
  /** The child's inactivity threshold, in minutes. Clamped by resolveInactiveMs, as a spawn's is. */
  inactiveMinutes?: number;
  /**
   * A pane this adoption must not take, and why: a session cannot take a pane
   * above it in the tree, because that would make the tree a loop (issue #575).
   * The pane comes with the session herdr reports in it, so a session moved by
   * hand is still recognised as the one that runs there.
   */
  forbid?: (pane: Pick<HerdrPane, 'paneId' | 'agentSessionId'>) => string | undefined;
  /**
   * For a pane on another machine: ask that machine's daemon to record the
   * adoption, which refuses a pane someone there already watches.
   */
  claim?: (host: string, claim: PaneClaim) => Promise<{ childId: string; held: boolean; session?: SessionReach; messages?: boolean; nextStart?: NextStart; takenFrom?: TakenFrom }>;
  /**
   * Whether the parent a record names as the pane's holder still runs. A
   * daemon passes it; without it, every holder counts as alive, and today's
   * refusal stands.
   */
  holderCheck?: HolderCheck;
  /** The daemon's log, for the adoption that takes a pane from a parent that no longer runs. */
  log?: (message: string) => void;
}

export interface AdoptResult {
  child: ChildRecord;
  link: string;
  /** True when this parent already watched the pane. */
  already: boolean;
  /** For a pane on another machine: how its session can report, as that machine's daemon answered. Absent when that daemon predates the answer. */
  session?: SessionReach;
  /** For a pane on another machine: whether the adapter connected there takes a parent's message. Absent when none is connected, or that daemon predates the answer. */
  messages?: boolean;
  /** For a pane on another machine in a session with no adapter: how that machine says the session's next start gives it one (issue #149). */
  nextStart?: NextStart;
  /** True when the pane's harness resumed the session of a child this parent already had, which comes back under its own id (issue #191). */
  revived?: boolean;
  /** The directory the revived child's worktree claim covered, when its session came back somewhere else and the claim ended (issue #939). */
  claimEnded?: string;
  /** The pane that ran the revived child's session before, when it is another pane. */
  from?: string;
  /** For a pane on another machine: the relay lost that machine's answer, so whether it recorded the claim is unknown, and why. */
  inDoubt?: string;
  /** The id of that earlier child, when the pane's machine holds the session under another id instead, which stands for it from now on. */
  replaced?: string;
  /** For a pane this parent already held on another machine: that machine had lost the claim, and holds it again (issue #219). */
  restored?: boolean;
  /** For a pane this parent already held on another machine: why that machine could not confirm the claim. */
  unconfirmed?: string;
  /**
   * Set when the pane's recorded holder no longer ran: the session that held
   * it, the child under which it held it, and the evidence that it was gone.
   * The child moved to this parent under that same id.
   */
  takenFrom?: TakenFrom;
}

/** The claim that records an adopted child's pane on its machine, under the child id the parent holds. */
export function adoptionClaim(parentId: string, child: Pick<ChildRecord, 'id' | 'name' | 'kind' | 'paneId' | 'session'>): PaneClaim {
  return { parentId, childId: child.id, name: child.name, kind: child.kind, paneId: child.paneId, ...(child.session ? { session: child.session.value } : {}) };
}

/**
 * The child this parent already has for the session a pane now runs: the same
 * child, which comes back under its id rather than a new one (issue #191). A
 * pane id alone is not enough, because herdr reuses it for another agent, so
 * the session has to match. The pane need not: a session resumed by hand in
 * another pane is still that child (issue #211, item 7). A record in that pane
 * wins, then an exited one, then one that still shows the session live in
 * another pane, which herdr has just contradicted. How the child first came,
 * and whether Bellwether launched it since, do not matter: a record passed over
 * for either reason stayed beside the new one, and a later restart moved both
 * onto one pane.
 */
export function resumableAdoption(parent: Pick<ParentRecord, 'children'>, host: string, paneId: string, session: string | undefined): ChildRecord | undefined {
  if (!session) return undefined;
  // A record may name the machine by herdr id and the caller by its label, and both are that one machine (issue #396).
  const same = parent.children.filter((child) => standsForSession(child) && machineNames.same(child.host ?? LOCAL_HOST, host) && sameSession(session, child.session?.value ?? ''));
  return same.filter((child) => child.paneId === paneId && child.exitedAt).at(-1) ?? same.filter((child) => child.exitedAt).at(-1) ?? same.filter((child) => child.paneId !== paneId).at(-1);
}

/**
 * Bring an exited child back, as its harness now runs in a pane again. The
 * child may be one Bellwether spawned with a worktree claim, whose session a
 * person reopened by hand. The turns the pane finished while nobody watched are not news, so
 * the next event is the end of the next turn, as at the adoption.
 */
export function backInPane(entry: ChildRecord, pane: Pick<HerdrPane, 'paneId' | 'agentStatus' | 'completionSeq' | 'tabId' | 'workspaceId' | 'cwd'>, now = new Date().toISOString(), gateway?: GatewayReport): void {
  // The claim was made for the directory on the record, which the pane's own replaces (issue #939).
  const claims = ownsWorktree(entry) && (!pane.cwd || claimCovers(entry, pane.cwd));
  // Every field of the run before goes. herdr sees the harness run now, so
  // the start-window check has nothing left to find.
  runStarts(entry, { paneId: pane.paneId, ...(pane.tabId ? { tabId: pane.tabId } : {}), ...(pane.cwd ? { cwd: pane.cwd } : {}), status: pane.agentStatus, resumedAt: now, seenAt: now, gateway });
  clearRetirement(entry);
  claimPlace(entry, claims);
  // The process in the pane is not one Bellwether started, so runStarts gets no
  // launchedAt, and a child of origin `adopt` is held by adoption again (issue
  // #256); `adoptPane` gives a spawned child that origin with takenUp. That
  // standing lasts only until a resume, after which retirement acts on the
  // claim, so the claim is settled here and not left to the adoption (issue #939).
  statusChanged(entry, now);
  busyAt(entry, now);
  if (pane.workspaceId) workspaceSeen(entry, pane.workspaceId);
  turnsAlreadyDone(entry, pane.completionSeq);
}

/**
 * A pane this parent already holds. On another machine, the claim there is
 * the same fact stored twice, and that machine may have lost it, as after a
 * reboot: ask it again, so both records agree (issue #219).
 */
async function confirmHeld(parentId: string, child: ChildRecord, host: string, claim: AdoptOptions['claim']): Promise<AdoptResult> {
  const held: AdoptResult = { child, link: herdrLink('pane', child.paneId), already: true };
  if (host === LOCAL_HOST || !claim) return held;
  let answer: Awaited<ReturnType<NonNullable<AdoptOptions['claim']>>>;
  try {
    answer = await claim(host, adoptionClaim(parentId, child));
  } catch (error) {
    const why = (error as Error).message.replace(/\.$/, '');
    if (!(error instanceof ClaimRefused)) return { ...held, unconfirmed: why };
    // That machine holds the pane for someone else: two sources disagree, and every act waits until they agree (issue #279).
    updateChild(parentId, child.id, (entry) => farRecordLost(entry, { host, reason: why, contested: true }));
    throw new Error(`Pane ${child.paneId} on machine ${host} is a child of this session as ${child.name}, but machine ${host} holds no record of that and refuses to take the claim back: ${why}.`);
  }
  if (answer.childId !== child.id) throw new Error(`Pane ${child.paneId} on machine ${host} is a child of this session as ${child.id}, but machine ${host} holds it for this session as child ${answer.childId}.`);
  if (child.farRecordLost || child.adoptInDoubt) {
    updateChild(parentId, child.id, (entry) => {
      farRecordHeld(entry);
      adoptionSettled(entry);
    });
  }
  const current = readParent(parentId)?.children.find((entry) => entry.id === child.id) ?? child;
  return { ...held, child: current, ...(answer.held ? {} : { restored: true }), ...(answer.session ? { session: answer.session } : {}), ...(answer.messages === undefined ? {} : { messages: answer.messages }) };
}

/**
 * The result of an adoption that took its pane from a parent that no longer
 * runs. The child keeps its record, its id and its files, which its session's
 * adapter already names, so this parent only changes hands. The thresholds the
 * caller asked for apply, and the turns the pane finished before the adoption
 * are not news to this parent, as at any adoption.
 */
function adoptedTaken(taken: { child: ChildRecord; taken: TakenFrom }, parent: ParentRecord, pane: Pick<HerdrPane, 'paneId' | 'completionSeq'>, host: string, options: AdoptOptions): AdoptResult {
  const now = new Date().toISOString();
  const reach = host === LOCAL_HOST ? options.sessionReach?.(pane.paneId) : undefined;
  const runSession = taken.child.session ? { kind: taken.child.session.kind === 'path' ? ('path' as const) : ('id' as const), value: taken.child.session.value } : undefined;
  const next = reach === 'none' ? nextStart(taken.child.kind, runSession, pane.paneId) : undefined;
  updateChild(parent.id, taken.child.id, (entry) => {
    if (options.name) entry.name = options.name;
    if (options.stuckMinutes !== undefined) entry.stuckMs = Math.max(1_000, Math.round(options.stuckMinutes * 60_000));
    if (options.inactiveMinutes !== undefined) entry.inactiveMs = resolveInactiveMs(options.inactiveMinutes);
    if (reach === 'none' && next) entry.noAdapter = noAdapterEntry(host, now, next);
    else if (reach !== undefined) delete entry.noAdapter;
    turnsAlreadyDone(entry, pane.completionSeq);
  });
  const child = readParent(parent.id)?.children.find((entry) => entry.id === taken.child.id) ?? taken.child;
  learnChild(parent, child);
  return { child, link: herdrLink('pane', child.paneId), already: false, ...(reach ? { session: reach } : {}), takenFrom: taken.taken };
}

/**
 * The address a freed child of this machine answers to, when the session a
 * pane runs is that child's and no live record holds it (issue #600). Adopting
 * it under the same id keeps the id its adapter already sends with every call,
 * so nothing in that session has to learn a new address.
 */
export function freedAddressFor(session: string | undefined): string | undefined {
  if (!session) return undefined;
  const book = freedBookOfSession(session);
  if (!book) return undefined;
  if (readParent(book.address)?.children.some((child) => child.id === book.address)) return undefined;
  const held = listParents().some((record) => record.children.some((child) => child.id === book.address));
  return held ? undefined : book.address;
}

/** Where a pane sits, in the words an error uses. */
function place(host: string): string {
  return host === LOCAL_HOST ? 'local' : `machine ${host}`;
}

/**
 * The end of the adoption's sentence about a session that now reports: what a
 * message from agent_send does in it (issue #168). Unknown, as from a far
 * daemon that predates the answer, promises nothing.
 */
function adoptedMessages(messages: boolean | undefined, kind: string): string {
  if (messages === true) return ', and a message from agent_send enters its session.';
  if (messages === undefined) return '.';
  const inbox = harnessFor(kind)?.inbox;
  return `. ${inbox && inbox.via !== 'none' ? inbox.adopted.reply : 'Its Bellwether adapter takes no messages, so agent_send types into its pane.'}`;
}

/**
 * What an adoption gives the parent, in one paragraph: whether the adopted
 * session can report, from the daemon where its pane runs, which knows which
 * Bellwether adapters are connected there.
 */
export function adoptedReach(reach: SessionReach | undefined, host: string, messages?: boolean, kind = '', child?: ChildRecord): string {
  const daemon = host === LOCAL_HOST ? "this machine's daemon" : `the daemon on machine ${host}`;
  if (reach === 'tools') return `Its session holds a Bellwether server or extension, connected to ${daemon}, which now offers it parent_report: a report from it reaches this session${adoptedMessages(messages, kind)}`;
  if (reach === 'older') return `Its session holds a Bellwether server or extension, connected to ${daemon}, from a release before 0.1.7, which takes no new tool list while it runs. It gains parent_report the next time it connects to the daemon, as after an upgrade hands the daemon over. Until then, its status changes start your turns.`;
  if (reach === 'none') return adoptedWithout(daemon, child);
  if (host !== LOCAL_HOST) return `Bellwether on machine ${host} predates 0.1.7, so it routes no report from an adopted session there: this child cannot call parent_report until that machine runs 0.1.7 or later. Its status changes still start your turns.`;
  return 'This daemon cannot see which Bellwether adapters are connected, so whether this child can call parent_report is unknown. Its status changes still start your turns.';
}

/**
 * What an adoption gives a parent whose session holds no Bellwether adapter
 * (issue #149). Nothing Bellwether does while that session runs adds one, so
 * the answer is what the parent has meanwhile, and the two starts that give
 * the session one: a resume Bellwether opens, and the person's own line in the
 * pane, which the record kept.
 */
export function adoptedWithout(daemon: string, child?: Pick<ChildRecord, 'id' | 'name' | 'paneId' | 'noAdapter'>): string {
  const plain = `Its session holds no Bellwether server or extension connected to ${daemon}, so it cannot call parent_report while this run of its harness lasts: a harness loads a Bellwether server or extension only at its start. Its status changes still start your turns, and agent_send types into its pane.`;
  if (!child) return plain;
  const shell = `Until then it can report from its shell, with Bellwether's command on its PATH: \`${shellReportLine(child.id)}\`. Ask it to report through agent_send.`;
  const resume = `Once the person quits its harness, agent_spawn with resume: "${child.name}" starts the same session in a tab Bellwether opens, under child id ${child.id}.`;
  const next = child.noAdapter?.nextStart;
  const start = next?.line
    ? `Its next start gives it an adapter. ${resume} Or the person starts it again in pane ${child.paneId} with \`${next.line}\`, and it stays there as this child, with parent_report.`
    : next?.gap
      ? `Its next start gives it an adapter. ${resume} Bellwether has no line for the person to start it in its pane: ${next.gap}.`
      : `Its next start gives it an adapter. ${resume}`;
  // A session with no adapter is the one case that cannot adopt a pane it starts itself (issue #575).
  const adopt = `It can still adopt the panes it starts itself, from its own shell: \`${shellAdoptLine(child.id)}\`.`;
  return [plain, shell, adopt, start].join(' ');
}

/** Why an adopted child's record says it has no adapter, until one says hello from its pane or the child reports (issue #149). */
function noAdapterReason(host: string): string {
  const daemon = host === LOCAL_HOST ? "this machine's daemon" : `the daemon on machine ${host}`;
  return `its session holds no Bellwether server or extension connected to ${daemon}`;
}

/**
 * What the record keeps for a session with no adapter (issue #149): why it
 * cannot report, and how its next start gives it one.
 */
function noAdapterEntry(host: string, at: string, next: NextStart): NonNullable<ChildRecord['noAdapter']> {
  return { at, reason: noAdapterReason(host), ...(next.line || next.gap ? { nextStart: { ...(next.line ? { line: next.line } : {}), ...(next.gap ? { gap: next.gap } : {}) } } : {}) };
}

export async function adoptPane(client: HerdrClient, parent: ParentRecord, options: AdoptOptions, signal?: AbortSignal): Promise<AdoptResult> {
  const host = options.host ?? LOCAL_HOST;
  const agents = await client.agentList(signal);
  const byPane = agents.find((pane) => pane.paneId === options.target);
  const byName = agents.filter((pane) => pane.name === options.target);
  if (!byPane && byName.length > 1) throw new Error(`More than one live agent on ${place(host)} is named ${options.target}. Adopt it by pane id: ${byName.map((pane) => pane.paneId).join(', ')}.`);
  const pane = byPane ?? byName[0];
  if (!pane || !pane.agent) {
    const panes = await client.paneList(signal).catch(() => []);
    const bare = panes.find((entry) => entry.paneId === options.target);
    if (bare) throw new Error(`Pane ${options.target} on ${place(host)} holds no agent herdr recognizes, so there is nothing to adopt.`);
    throw new Error(`No pane or live agent on ${place(host)} matches ${options.target}.`);
  }
  const entry = harnessFor(pane.agent);
  if (!entry) throw new Error(`Pane ${pane.paneId} on ${place(host)} runs ${pane.agent}, which is not an agent kind Bellwether supervises.`);
  if (host === LOCAL_HOST && pane.paneId === parent.paneId) throw new Error('A session cannot adopt its own pane.');
  const forbidden = options.forbid?.(pane);
  if (forbidden) throw new Error(forbidden);

  // The freed id belongs to one harness session. A pane that runs another agent
  // at the same name or pane must not take it and overwrite the history.
  const readopt = options.readopt;
  if (readopt) {
    if (!readopt.session) throw new Error(`${readopt.name} (child ${readopt.id}) was freed without a harness session on its record, so Bellwether cannot prove that pane ${pane.paneId} on ${place(host)} runs the same agent, and it will not give that child id to another session. Nothing was adopted.`);
    if (!sameSession(pane.agentSessionId, readopt.session.value)) throw new Error(`${readopt.name} (child ${readopt.id}) was freed with harness session ${readopt.session.value}, and herdr reports ${pane.agentSessionId ?? 'none'} for pane ${pane.paneId} on ${place(host)}: that is another agent, so Bellwether adopted nothing and the freed child keeps its id and its history.`);
  }
  const held = (found: { parent: ParentRecord; child: ChildRecord }): Error => new Error(`Pane ${pane.paneId} on ${place(host)} is already a child of ${found.parent.id} as ${found.child.name}, so this session cannot adopt it.`);
  let owner = registryHolderOf(host, pane.paneId);
  if (owner && owner.parent.id === parent.id) return confirmHeld(parent.id, owner.child, host, options.claim);
  // The holder may have ended without retiring, and its record keeps the child
  // alive to a session nobody can reach. A holder with any sign of life keeps
  // today's refusal; a dead one loses the child to this adoption. A pane on
  // another machine keeps the refusal: that machine holds the claim the old
  // parent left, and it cannot tell that the holder ended here.
  const life = owner && host === LOCAL_HOST && options.holderCheck ? await options.holderCheck.life(owner.parent) : undefined;
  if (owner && (!life || life.alive)) throw held(owner);
  // A session that never loaded an adapter cannot gain one while it runs, so
  // the child would exist and never answer. Refuse before anything is written.
  if (!entry.adoption.can) throw new Error(`Pane ${pane.paneId} on ${place(host)} runs ${pane.agent}, and its session cannot hold a Bellwether adapter unless Bellwether starts it: ${entry.adoption.reason}. Adopting it would make a child that cannot answer, so this session adopted nothing.`);
  if (owner && life && options.holderCheck) {
    const taken = await takeFromDeadHolder(owner, parent, pane.agentSessionId, life, options.holderCheck.connected, options.log);
    if (taken) return adoptedTaken(taken, parent, pane, host, options);
    // The record changed between the check and the lock, so read it again and decide afresh.
    owner = registryHolderOf(host, pane.paneId);
    if (owner && owner.parent.id === parent.id) return confirmHeld(parent.id, owner.child, host, options.claim);
    if (owner) throw held(owner);
  }

  // The pane's harness may run the session of a child this parent already has.
  const found = resumableAdoption(parent, host, pane.paneId, pane.agentSessionId);
  if (!found) return takePane(client, parent, options, { host, pane, entry });
  // A restart, a resume or a crossing of that child may be what put its session in this pane, and it writes the record itself.
  return withChildLock(found.id, `${found.name} (child ${found.id})`, `adoption of pane ${pane.paneId}`, async () => {
    const now = registryHolderOf(host, pane.paneId);
    if (now && now.parent.id === parent.id) return confirmHeld(parent.id, now.child, host, options.claim);
    if (now) throw held(now);
    const earlier = resumableAdoption(readParent(parent.id) ?? parent, host, pane.paneId, pane.agentSessionId);
    if (earlier && isMoving(earlier)) throw new Error(`Pane ${pane.paneId} on ${place(host)} runs the session of ${earlier.name} (child ${earlier.id}), which is crossing to another machine since ${earlier.moving?.since}. Adopt it once the crossing ends. Nothing was adopted.`);
    return takePane(client, parent, options, { host, pane, entry, ...(earlier ? { earlier } : {}) });
  }, undefined, undefined, { action: 'changed' });
}

/** Record the pane as this parent's: on the child it already has for the session, or on a new one. */
async function takePane(client: HerdrClient, parent: ParentRecord, options: AdoptOptions, at: { host: string; pane: HerdrPane; entry: HarnessEntry; earlier?: ChildRecord }): Promise<AdoptResult> {
  const { host, pane, entry, earlier } = at;
  // agentList lists only panes that run an agent, and adoptPane checked it.
  const agent = pane.agent as string;
  // A session another parent freed keeps the address its adapter already names, so a report it sends under that id
  // reaches this parent from the instant of the adoption, without the session learning a new one (issue #600).
  const freedAddress = earlier ? undefined : freedAddressFor(pane.agentSessionId);
  const name = options.name ?? earlier?.name ?? pane.name ?? pane.label ?? pane.paneId;
  let id = options.readopt?.id ?? earlier?.id ?? freedAddress ?? newChildId();
  let reach: SessionReach | undefined;
  let messages: boolean | undefined;
  let farNext: NextStart | undefined;
  let farTaken: TakenFrom | undefined;
  let farGateway: GatewayReport | undefined;
  let inDoubt: string | undefined;
  if (host === LOCAL_HOST) {
    reach = options.sessionReach?.(pane.paneId);
    // A parent on another machine may have adopted this pane: its claim sits in this machine's relay records.
    const holder = claimantOf(pane.paneId);
    const decision = decideClaim({ parentId: parent.id, paneId: pane.paneId, session: pane.agentSessionId }, holder);
    if (decision.kind === 'refuse') throw new Error(`Pane ${pane.paneId} on local cannot be adopted: ${decision.reason}.`);
    // A far claim whose session left the pane goes, as claimPane removes one,
    // so the pane's session answers to one parent (issue #211, item 6).
    if (decision.kind === 'take' && holder?.where === 'away') removeRelayRecord(holder.record.childId);
  } else {
    if (!options.claim) throw new Error(`This session holds no relay connection to machine ${host}, so it cannot ask that machine who watches pane ${pane.paneId}.`);
    let answer: { childId: string; held: boolean; session?: SessionReach; messages?: boolean; nextStart?: NextStart; takenFrom?: TakenFrom; gateway?: GatewayReport } | undefined;
    try {
      answer = await options.claim(host, { parentId: parent.id, childId: id, name, kind: agent, paneId: pane.paneId, ...(pane.agentSessionId ? { session: pane.agentSessionId } : {}) });
    } catch (error) {
      // The request went out and its answer did not come back, so that machine
      // may have saved the claim. A record here keeps that claim from routing
      // the session's reports to a parent with no child, and the watcher asks
      // again to learn which it was (issue #211, item 6).
      if (!(error instanceof RelayAnswerLost)) throw new Error(`Pane ${pane.paneId} on machine ${host} cannot be adopted: ${(error as Error).message}.`.replace(/\.\.$/, '.'));
      inDoubt = error.message.trim().replace(/\.$/, '');
    }
    if (answer) {
      // The far daemon already held this pane for this parent, from an adoption whose record this machine lost: keep its child id.
      id = answer.childId;
      reach = answer.session;
      messages = answer.messages;
      farGateway = answer.gateway;
      farNext = answer.nextStart;
      farTaken = answer.takenFrom;
    }
  }
  const doubt = inDoubt ? { at: new Date().toISOString(), host, reason: inDoubt } : undefined;
  const doubtful = inDoubt ? { inDoubt } : {};

  const now = new Date().toISOString();
  const extra = { ...(reach ? { session: reach } : {}), ...(messages === undefined ? {} : { messages }), ...(farNext ? { nextStart: farNext } : {}) };
  // A session with no adapter gains one at its next start, which a line in its
  // own pane gives it; a machine that runs the pane is the one that names the
  // files of its own Bellwether (issue #149).
  const runSession = pane.agentSessionId ? { kind: pane.agentSessionId.includes('/') ? ('path' as const) : ('id' as const), value: pane.agentSessionId } : undefined;
  const next: NextStart | undefined =
    reach === 'none'
      ? host === LOCAL_HOST
        ? nextStart(agent, runSession, pane.paneId)
        : (farNext ?? { gap: `Bellwether on machine ${host} predates the start line, so it names none` })
      : undefined;
  if (earlier && id === earlier.id) {
    const from = earlier.paneId !== pane.paneId ? earlier.paneId : undefined;
    updateChild(parent.id, earlier.id, (entry) => {
      // The session runs in this pane now, wherever it ran before.
      backInPane(entry, pane, now, host === LOCAL_HOST ? options.sessionGateway?.(pane.paneId) : farGateway);
      takenUp(entry);
      entry.name = name;
      if (doubt) adoptionInDoubt(entry, doubt);
      if (reach === 'none' && next) entry.noAdapter = noAdapterEntry(host, now, next);
      else if (reach !== undefined) delete entry.noAdapter;
    });
    const child = readParent(parent.id)?.children.find((entry) => entry.id === earlier.id) ?? earlier;
    learnChild(parent, child);
    return { child, link: herdrLink('pane', child.paneId), already: false, revived: true, ...(ownsWorktree(earlier) && !ownsWorktree(child) && earlier.cwd ? { claimEnded: earlier.cwd } : {}), ...(from ? { from } : {}), ...extra, ...doubtful };
  }
  // The pane's machine holds the session under an id of its own, which stands for it from now on.
  const replaced = earlier?.id;
  if (replaced) {
    updateChild(parent.id, replaced, (entry) => {
      markReplaced(entry, id);
      stopAwaiting(entry);
    });
  }
  const kind = agent;
  const harness = entry.harness;
  // A remote child's transcript sits on its own machine's disk.
  const found = host === LOCAL_HOST ? entry.conversation.locate(pane.agentSessionId, pane.cwd) : undefined;
  const child: ChildRecord = {
    id,
    name,
    kind,
    harness,
    ...firstRun({ paneId: pane.paneId, tabId: pane.tabId, host, paneHerdr: host === LOCAL_HOST ? socketOfClient(client) : farSessionOf(client)?.session, cwd: pane.cwd, session: pane.agentSessionId ? { kind: pane.agentSessionId.includes('/') ? 'path' : 'id', value: pane.agentSessionId } : undefined, status: pane.agentStatus, gateway: host === LOCAL_HOST ? options.sessionGateway?.(pane.paneId) : farGateway }),
    // Bellwether did not make the pane's workspace, so the child never owns it.
    ...firstPlacement({ at: now, workspaceId: pane.workspaceId }),
    ...acquired('adopt', doubt),
    // The turns the pane finished before this parent adopted it are not news.
    // The first event is the end of the next turn, as for a spawned child.
    ...firstTurn({ at: now, transcript: found, done: { paneId: pane.paneId, seq: pane.completionSeq }, ...(entry.conversation.signingHandle ? { signingHandle: entry.conversation.signingHandle } : {}) }),
    depth: parent.depth + 1,
    stuckMs: options.stuckMinutes === undefined ? undefined : Math.max(1_000, Math.round(options.stuckMinutes * 60_000)),
    inactiveMs: resolveInactiveMs(options.inactiveMinutes),
    ...(reach === 'none' && next ? { noAdapter: noAdapterEntry(host, now, next) } : {}),
  };
  upsertChild(parent.id, child);
  // The adoption is the first stage of the entry, which then outlives the record (issue #501).
  learnChild(parent, child);
  return { child, link: herdrLink('pane', child.paneId), already: false, ...extra, ...(replaced ? { replaced } : {}), ...(farTaken ? { takenFrom: farTaken } : {}), ...doubtful };
}
