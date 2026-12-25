// Who watches a pane on this machine. A parent here watches its children
// through this machine's registry. A parent on another machine that adopted a
// pane here leaves a claim in this machine's relay records, because its own
// registry sits on its own machine. Both count, so this machine's daemon is
// the one place that can answer for its panes, whichever machine asks.
import { AuthorityConflict, heldByAdoption, judgeHolders, type PaneHolder } from './authority.ts';
import { LOCAL_HOST } from './machine.ts';
import type { RelayRegistration } from './relay-register.ts';
import type { ChildRecord, ParentRecord } from './types.ts';
import { watchersOfPane } from './registry.ts';
import { RELAY_SCHEMA, listRelayRecords, readRelayRecord, removeRelayRecord, saveRelayRecord, type RelayRecord } from './relay-records.ts';

/** What a parent on another machine asks for when it adopts a pane here. */
export interface PaneClaim {
  parentId: string;
  /** The child id the parent will use when this machine has no claim of its own for it. */
  childId: string;
  name: string;
  kind: string;
  paneId: string;
  /** The harness session herdr reports in the pane, when it reports one. */
  session?: string;
}

/** Who holds a pane here: a parent on this machine, or a parent on another one through its claim. */
export type Claimant = { where: 'here'; parentId: string; childId: string; name: string } | { where: 'away'; record: RelayRecord };

/**
 * The panes that children started by parents on other machines say hello
 * from, by connection. A started child holds its pane while its own adapter
 * stays connected to this daemon from it, and no longer: its harness may end
 * and herdr may reuse the pane id while the parent's relay-cleanup fails, so
 * a pane written on its relay record could outlive the child. The map lives
 * in memory, because only a live connection proves the child still runs
 * there, and an adapter says hello again after every hand-over (issue #244).
 */
const startedPanes = new Map<object, StartedHello>();

/** What a started child's adapter said in its hello: its child id, its pane, and the session and herdr it ran under. */
interface StartedHello {
  childId: string;
  paneId: string;
  session?: string;
  /** The herdr the session's own pane is in, from ownPaneHerdr. */
  herdr?: string;
}

/**
 * The started children whose last adapter connection closed while this
 * daemon ran, by child id, with when (issue #298). A parent on another
 * machine asks after a relay outage whether its child still runs here, and
 * only this daemon saw the child leave. It lives in memory, as the
 * connections do: a daemon that started since knows nothing of the child
 * and says so.
 */
const startedLeft = new Map<string, StartedHello & { at: string }>();

/** A child's adapter said hello from a pane, with the child id its start gave it. */
export function childSaidHello(connection: object, childId: string, paneId: string, ran: { session?: string; herdr?: string } = {}): void {
  startedPanes.set(connection, { childId, paneId, ...(ran.session ? { session: ran.session } : {}), ...(ran.herdr ? { herdr: ran.herdr } : {}) });
  startedLeft.delete(childId);
}

/** A connection that said hello closed. */
export function childLeft(connection: object, now = new Date()): void {
  const hello = startedPanes.get(connection);
  startedPanes.delete(connection);
  if (!hello || [...startedPanes.values()].some((entry) => entry.childId === hello.childId)) return;
  startedLeft.set(hello.childId, { ...hello, at: now.toISOString() });
}

/** What a parent on another machine asks about a child it started here. */
export interface StartedAsk {
  parentId: string;
  childId: string;
  paneId: string;
  /** What a missing record of the child would say, from a resume that found it alive in its pane (issue #1045). Without it, the question changes nothing. */
  register?: Pick<RelayRegistration, 'name' | 'kind' | 'cwd' | 'stuckMs' | 'inactiveMs' | 'judgeEpoch'>;
}

/**
 * Whether a child a parent on another machine started still holds its pane
 * here, the answer to `relay-confirm` (issue #298): `running` while its
 * adapter is connected from the pane, `held` when another holder has the
 * pane, `ended` when its adapter left and herdr shows the session it ran
 * gone from the pane, `unheld` when this machine has no record of the
 * child, and `absent` when this machine cannot tell, because the session
 * still runs in the pane without the adapter, or this daemon never saw it.
 */
export type StartedHold = ({ state: 'running' } | { state: 'held' | 'ended' | 'unheld' | 'absent'; reason: string }) & {
  /** Whether the daemon there follows the child's turns, in the answer to a question with `register`. Without it, the parent judges the child itself. */
  judged?: boolean;
};

/** The session herdr reports in a pane, or `gone` when the pane has no agent. */
export type PaneSessionReader = (herdr: string, paneId: string) => Promise<{ session?: string } | 'gone'>;

/** Whoever holds a child's pane here, worded for its parent, or nothing when the pane is free. */
function heldElsewhere(paneId: string): StartedHold | undefined {
  const pane = `pane ${paneId}`;
  let holder: Claimant | undefined;
  try {
    holder = claimantOf(paneId);
  } catch (error) {
    if (!(error instanceof AuthorityConflict)) throw error;
    return { state: 'held', reason: error.message.replace(/\.$/, '') };
  }
  if (holder?.where === 'here') return { state: 'held', reason: `${pane} is a child of ${holder.parentId}, a parent on that machine, as ${holder.name}` };
  if (holder) return { state: 'held', reason: `${pane} is a child of ${holder.record.parentId}, a parent on another machine, as ${holder.record.name}` };
  return undefined;
}

/**
 * Answer a parent on another machine that asks whether the child it started
 * here still holds its pane. `register` writes the record of a child this
 * machine has none of. It runs in the same step as the look at the pane's
 * holder, so no adoption lands between the two (model/FarRegister.tla).
 */
export async function startedHold(ask: StartedAsk, readPane: PaneSessionReader, register?: () => void): Promise<StartedHold> {
  const pane = `pane ${ask.paneId}`;
  if (register && !readRelayRecord(ask.childId)) {
    const other = heldElsewhere(ask.paneId);
    if (other) return other;
    register();
  }
  const record = readRelayRecord(ask.childId);
  if (!record || record.retiredAt || record.adopted || record.parentId !== ask.parentId) return { state: 'unheld', reason: `this machine holds no record of child ${ask.childId} for parent ${ask.parentId}` };
  // A freed child holds its pane for nobody, whatever its adapter still says from there (issue #564).
  if (record.freed) return { state: 'unheld', reason: `parent ${record.parentId} freed child ${ask.childId} at ${record.freed.at}, so this machine holds no running child under that id` };
  if ([...startedPanes.values()].some((entry) => entry.childId === ask.childId && entry.paneId === ask.paneId)) return { state: 'running' };
  // The child's own adapter is not connected, so its relay record no longer holds the pane, and any other holder does.
  const other = heldElsewhere(ask.paneId);
  if (other) return other;
  const left = startedLeft.get(ask.childId);
  if (!left || left.paneId !== ask.paneId || !left.herdr) return { state: 'absent', reason: `its adapter is not connected from ${pane}, and this machine's daemon has not seen it there since that daemon started` };
  let seen: { session?: string } | 'gone';
  try {
    seen = await readPane(left.herdr, ask.paneId);
  } catch (error) {
    return { state: 'absent', reason: `its adapter left ${pane} at ${left.at}, and herdr could not report the pane: ${(error as Error).message.replace(/\.$/, '')}` };
  }
  if (seen === 'gone' || !seen.session) return { state: 'ended', reason: `its adapter left ${pane} at ${left.at}, and herdr reports no agent there now` };
  if (left.session && seen.session !== left.session) return { state: 'ended', reason: `its adapter left ${pane} at ${left.at}, and ${pane} runs session ${seen.session} now, not ${left.session}` };
  return { state: 'absent', reason: `session ${seen.session} runs in ${pane}, but its adapter has not connected from it since it left at ${left.at}` };
}

function registrySource(found: { parent: ParentRecord; child: ChildRecord }): PaneHolder {
  return { source: 'registry', parentId: found.parent.id, childId: found.child.id, name: found.child.name, ...(found.child.session ? { session: found.child.session.value } : {}) };
}

/**
 * The parent whose registry on this machine lists a live child in a pane on a
 * host. Two parents that both list it disagree, and this throws
 * AuthorityConflict with both named, because nothing here can tell which one
 * herdr's pane still belongs to (issue #279).
 */
export function registryHolderOf(host: string, paneId: string): { parent: ParentRecord; child: ChildRecord } | undefined {
  const found = watchersOfPane(host, paneId);
  if (found.length < 2) return found[0];
  const judged = judgeHolders(host, paneId, found.map(registrySource));
  if (judged.kind === 'contested') throw new AuthorityConflict(judged.reason, judged.holders);
  return found[0];
}

/**
 * The holder of a pane on this machine, if any, from every source that can
 * say: the registries of parents here, the claims parents on other machines
 * adopted it by, and the live connections of children those parents started
 * here. An adoption's claim for another session than the pane's holder runs
 * is stale and counts for nothing. A claim also yields to a child a parent
 * here started, whose pane Bellwether opened after any claim on its id, and
 * to a started child whose adapter is connected from the pane now (issue
 * #244), because that connection proves what runs there. Any other pair of holders disagrees,
 * and this throws AuthorityConflict with both named (issue #279).
 */
export function claimantOf(paneId: string): Claimant | undefined {
  // A freed child's record stays for the pair's messages, and the pane it ran in
  // is held by nobody: its former parent no longer supervises it, and its adapter
  // may go on saying hello from that pane (issue #564).
  const records = listRelayRecords().filter((entry) => !entry.retiredAt && !entry.freed);
  // A child a parent on another machine started holds its pane as an adopted one does (issue #244).
  const live = new Set([...startedPanes.values()].filter((entry) => entry.paneId === paneId).map((entry) => entry.childId));
  const started = records.filter((entry) => !entry.adopted && live.has(entry.childId));
  const registry = watchersOfPane(LOCAL_HOST, paneId);
  // A pane a parent here started was opened by Bellwether after any claim on its id, so that claim is stale.
  const startedHere = registry.some((found) => !heldByAdoption(found.child));
  const adopted = started.length || startedHere ? [] : records.filter((entry) => entry.adopted && entry.paneId === paneId);
  const sources: PaneHolder[] = [
    ...registry.map(registrySource),
    ...[...started, ...adopted].map((record): PaneHolder => ({ source: 'claim', parentId: record.parentId, childId: record.childId, name: record.name, ...(record.adopted ? { adopted: true } : {}), ...(record.session ? { session: record.session } : {}) })),
  ];
  const judged = judgeHolders(LOCAL_HOST, paneId, sources);
  if (judged.kind === 'none') return undefined;
  if (judged.kind === 'contested') throw new AuthorityConflict(judged.reason, judged.holders);
  const holder = judged.holder;
  if (holder.source === 'registry') return { where: 'here', parentId: holder.parentId, childId: holder.childId, name: holder.name };
  const record = records.find((entry) => entry.childId === holder.childId && entry.parentId === holder.parentId);
  return record ? { where: 'away', record } : undefined;
}

/** A machine's refusal of a claim, because someone else holds the pane there: not a lost connection. */
export class ClaimRefused extends Error {}

/** A far machine whose Bellwether predates a request answered that it does not know it: an answer, not a lost connection. */
export class FarPredates extends Error {}

export type ClaimDecision = { kind: 'take' } | { kind: 'held'; childId: string } | { kind: 'refuse'; reason: string };

/**
 * Whether a parent may adopt a pane, given who holds it now. A claim whose
 * session differs from the one in the pane now is stale: herdr reused the
 * pane id for another agent after the first one ended without its parent
 * hearing, and the old claim no longer stands for anything, even to the
 * parent that made it.
 */
export function decideClaim(claim: Pick<PaneClaim, 'parentId' | 'paneId' | 'session'>, holder: Claimant | undefined, deadLocalHolder = false): ClaimDecision {
  if (!holder) return { kind: 'take' };
  if (holder.where === 'here') {
    if (holder.parentId === claim.parentId) return { kind: 'held', childId: holder.childId };
    // The caller checked that this parent session no longer runs, and its claim
    // is the one this adoption takes the pane from (see releaseToFarAdopter).
    if (deadLocalHolder) return { kind: 'take' };
    return { kind: 'refuse', reason: `pane ${claim.paneId} is already a child of ${holder.parentId}, a parent on that machine, as ${holder.name}` };
  }
  const record = holder.record;
  // A stale claim stays stale whoever made it. The same parent's claim for a
  // session that left the pane names a child that ended: handing its id back
  // would make one child id stand for two sessions (issue #244). A child that
  // a parent started holds its pane only while its adapter is connected from
  // it, and a new session there after a /clear is still that child.
  if (record.adopted && claim.session && record.session && claim.session !== record.session) return { kind: 'take' };
  if (record.parentId === claim.parentId) return { kind: 'held', childId: record.childId };
  return { kind: 'refuse', reason: `pane ${claim.paneId} is already a child of ${record.parentId}, a parent on another machine, as ${record.name}` };
}

/**
 * Drop the adoption claims a freeing left on this machine (issue #397). A
 * session that adopted panes here left one claim each, under its own registry
 * id on its machine as `parentId`. The mirror records the freeing dropped on
 * that machine carry the child ids those claims stand under, so a claim goes
 * when its `childId` and its `parentId` both match one of them. A claim whose
 * session has left its pane is already stale, and the watcher ends it on a
 * turn. This is the case no pane here can settle: the session that freed it
 * holds no record here, so nothing else would ever end the claim.
 */
export function releaseClaims(dropped: readonly { ownerId: string; childId: string }[], log?: (message: string) => void): RelayRecord[] {
  const removed: RelayRecord[] = [];
  for (const record of listRelayRecords()) {
    if (!record.adopted || record.retiredAt) continue;
    if (!dropped.some((each) => each.childId === record.childId && each.ownerId === record.parentId)) continue;
    removeRelayRecord(record.childId);
    removed.push(record);
    log?.(`free: ${record.parentId} no longer holds ${record.paneId ?? 'a pane'} on this machine, as ${record.name} (${record.childId})`);
  }
  return removed;
}

/**
 * Answer a parent on another machine that adopts a pane here: record its
 * claim, or say who holds the pane. Returns the child id the claim stands
 * under, which is the parent's own one when it already held the pane.
 */
export function claimPane(claim: PaneClaim, now = new Date(), options: { deadLocalHolder?: boolean } = {}): { childId: string; held: boolean } {
  const holder = claimantOf(claim.paneId);
  const decision = decideClaim(claim, holder, options.deadLocalHolder === true);
  if (decision.kind === 'refuse') throw new Error(decision.reason);
  if (decision.kind === 'held') return { childId: decision.childId, held: true };
  // A stale claim goes, so the pane has one holder.
  if (holder?.where === 'away') removeRelayRecord(holder.record.childId);
  const record: RelayRecord = {
    schema: RELAY_SCHEMA,
    childId: claim.childId,
    name: claim.name,
    kind: claim.kind,
    parentId: claim.parentId,
    registeredAt: now.toISOString(),
    paneId: claim.paneId,
    adopted: true,
    ...(claim.session ? { session: claim.session } : {}),
  };
  saveRelayRecord(record);
  return { childId: claim.childId, held: false };
}
