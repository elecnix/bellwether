// The registry: one JSON file per parent session, under ~/.bellwether/parents,
// read and written through the store interface (see src/core/store). A child
// record is written before herdr is asked to create anything, so a crash
// mid-spawn still says what was asked for. A resumed parent reads the same
// file, which is why the file is named after the session and not the pid.
import { parentId, slug } from './paths.ts';
import { readsSuggestion } from './reads.ts';
import { store } from './store/index.ts';
import { parentReleased } from './store/listeners.ts';
import { REGISTRY_SCHEMA, type ChildRecord, type DialogDecision, type Harness, type ParentCrossingFailure, type ParentRecord } from './types.ts';

/** The host of a child started before the registry recorded one. */
const LOCAL_HOST = 'local';

export { parentId, slug };
export { migrateParent } from './migrate-record.ts';

export function emptyParent(harness: Harness, session: string, cwd: string, extra: Partial<ParentRecord> = {}): ParentRecord {
  return {
    schema: REGISTRY_SCHEMA,
    id: parentId(harness, session),
    harness,
    session,
    host: extra.host ?? 'unknown',
    cwd,
    depth: extra.depth ?? 0,
    children: [],
    updatedAt: new Date().toISOString(),
    ...extra,
  };
}

export function readParent(id: string): ParentRecord | undefined {
  return store().parent(id);
}

/** Every parent record this machine serves. A record another machine took is a tombstone: it stays on disk, for doctor and for the crossing's recovery, and no reader of this list acts on it (issue #383). */
export function listParents(): ParentRecord[] {
  return store().parents();
}

/** Write atomically: a reader never sees a half-written registry. */
export function saveParent(record: ParentRecord): ParentRecord {
  return store().saveParent(record);
}

/** Every record on disk, including the tombstones a crossing leaves behind (issue #383). */
export function listAllParents(): ParentRecord[] {
  return store().allParents();
}

/**
 * Mark a record as served by another machine now. It stays on disk as a
 * tombstone, so doctor on this machine can still name the crossing, its
 * failure and where the tree went (issue #383).
 */
export function releaseParent(id: string, release: { to: string; toMachineId?: string; at?: string; failure?: ParentCrossingFailure }, change?: (record: ParentRecord) => void): ParentRecord | undefined {
  const record = store().mutateParent(id, (record) => {
    record.releasedAt = release.at ?? new Date().toISOString();
    record.releasedTo = release.to;
    delete record.crossing;
    if (release.failure) record.parentCrossingFailed = release.failure;
    change?.(record);
  });
  // A daemon of this machine stops collecting for the session now, before the crossing goes on (issue #819).
  if (record) parentReleased(id);
  return record;
}

/** Read, change and write one registry in a single step. */
export function mutateParent(id: string, change: (record: ParentRecord) => void): ParentRecord | undefined {
  return store().mutateParent(id, change);
}

export function upsertChild(id: string, child: ChildRecord): ParentRecord | undefined {
  return store().upsertChild(id, child);
}

/** Drop a child's record, for a spawn that never produced a running child. */
export function removeChild(id: string, childId: string): ParentRecord | undefined {
  return store().removeChild(id, childId);
}

export function updateChild(id: string, childId: string, change: (child: ChildRecord) => void): ChildRecord | undefined {
  return store().updateChild(id, childId, change);
}

/**
 * Add the dialogs Bellwether answered to a child's record. `told` marks them
 * as already given to the parent, as a spawn's reply does; otherwise the
 * watcher puts them in the parent's next event about the child.
 */
export function recordDecisions(id: string, childId: string, decisions: readonly DialogDecision[], told = false): void {
  if (!decisions.length) return;
  updateChild(id, childId, (child) => {
    child.decisions = [...(child.decisions ?? []), ...decisions.map((decision) => ({ ...decision, ...(told ? { told: true } : {}) }))];
  });
}

/**
 * Take the decisions the parent has not heard of, and mark them told. The
 * earlier ones come back too, so the text can count a read declined again.
 */
export function takeUntoldDecisions(id: string, childId: string): { taken: DialogDecision[]; earlier: DialogDecision[] } {
  let taken: DialogDecision[] = [];
  let earlier: DialogDecision[] = [];
  updateChild(id, childId, (child) => {
    earlier = (child.decisions ?? []).filter((decision) => decision.told).map((decision) => ({ ...decision }));
    taken = (child.decisions ?? []).filter((decision) => !decision.told);
    for (const decision of taken) decision.told = true;
  });
  return { taken: taken.map(({ told: _told, ...decision }) => decision), earlier };
}

/**
 * One paragraph per answered dialog, for the parent. A declined read says
 * so first, names the path, counts how often that path was declined, and
 * names the field that widens the child's read set, so the parent widens it
 * rather than repeat an instruction that meets the same No.
 */
export function describeDecisions(name: string, decisions: readonly DialogDecision[], earlier: readonly DialogDecision[] = []): string {
  const seen = [...earlier];
  return decisions
    .map((decision) => {
      seen.push(decision);
      const keys = `keys ${decision.keys.join(', ')}`;
      if (decision.dialog === 'add-dir' && decision.outcome === 'declined') return `${name} did not get the directory ${decision.path ?? 'its launch line added'}: Bellwether answered ${decision.name} with "${decision.answer}" (${keys}), and it ${decision.decided}. To get it, ${name} asks for itself with agent_restart add_args ["--add-dir", "${decision.path ?? '<dir>'}"], which posts a card for the operator.`;
      if (decision.outcome !== 'declined') return `Bellwether answered ${decision.name} for ${name}, "${decision.question}", with "${decision.answer}" (${keys}): it ${decision.decided}.`;
      if (!decision.path) return `Bellwether declined for ${name}: ${decision.name}, "${decision.question}", answered "${decision.answer}" (${keys}). It ${decision.decided}. The child was told No and goes on without it; tell it another way with agent_send.`;
      const times = seen.filter((entry) => entry.outcome === 'declined' && entry.path === decision.path).length;
      const again = times > 1 ? ` This is the ${ordinal(times)} time Bellwether declined that path for it, so the brief needs it.` : '';
      return `Bellwether declined ${name}'s read of ${decision.path}: ${decision.name}, answered "${decision.answer}" (${keys}). It ${decision.decided}.${again} If the brief needs that path, widen the child's read set rather than send the instruction again: agent_restart with reads ["${readsSuggestion(decision.path)}"] keeps its session, and agent_spawn takes the same field.`;
    })
    .join('\n');
}

function ordinal(n: number): string {
  return ['zeroth', 'first', 'second', 'third', 'fourth', 'fifth'][n] ?? `${n}th`;
}

/**
 * The child a target names: its id, its name or its pane (issue #473). The
 * registry keeps an exited child with its name and its last pane, so a child
 * spawned again under that name, or a pane herdr numbered again, can match
 * more than one record. The one live record wins. Two live records are
 * refused, each named with its pane, as `watchersOfPane` refuses a pane that
 * two children hold (issue #279). An exited record answers only when no live
 * record matches, and among those the newest does.
 */
export function childById(record: ParentRecord, childId: string): ChildRecord | undefined {
  const byId = record.children.find((child) => child.id === childId);
  if (byId) return byId;
  return pickMatch(childId, record.children.filter((child) => child.name === childId || child.paneId === childId));
}

/** One record out of those a target matches, by the rule `childById` states. */
export function pickMatch(target: string, matches: readonly ChildRecord[]): ChildRecord | undefined {
  const live = matches.filter((child) => !child.exitedAt);
  if (live.length > 1) throw new Error(`"${target}" names ${live.length} live children: ${listed(live.map((child) => `${child.id} in pane ${child.paneId}`))}. Name the child by its pane or its id.`);
  return live[0] ?? newest(matches);
}

/** The record that started last, and the later in the list when two started together. */
function newest(records: readonly ChildRecord[]): ChildRecord | undefined {
  return records.reduce<ChildRecord | undefined>((best, child) => (!best || Date.parse(child.startedAt) >= Date.parse(best.startedAt) ? child : best), undefined);
}

function listed(items: readonly string[]): string {
  return items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/**
 * Each name more than one record of a registry has, with the record a call by
 * that name reaches, for `agent_list` (issue #473). Two live records with one
 * name reach neither, so `reaches` is undefined for them.
 */
export function sharedNames(children: readonly ChildRecord[]): Map<string, { records: ChildRecord[]; reaches?: ChildRecord }> {
  const byName = new Map<string, ChildRecord[]>();
  for (const child of children) byName.set(child.name, [...(byName.get(child.name) ?? []), child]);
  const shared = new Map<string, { records: ChildRecord[]; reaches?: ChildRecord }>();
  for (const [name, records] of byName) {
    if (records.length < 2) continue;
    const live = records.filter((child) => !child.exitedAt);
    shared.set(name, { records, ...(live.length > 1 ? {} : { reaches: live[0] ?? newest(records) }) });
  }
  return shared;
}

/**
 * Every parent whose registry lists a live child in a pane on a host. A child
 * that exited no longer holds its pane, so it does not count. More than one
 * is a conflict, which `registryHolderOf` in src/core/pane-claims.ts refuses
 * with both named rather than picking the first (issue #279).
 */
export function watchersOfPane(host: string, paneId: string): { parent: ParentRecord; child: ChildRecord }[] {
  const found: { parent: ParentRecord; child: ChildRecord }[] = [];
  for (const parent of listParents()) {
    for (const child of parent.children) if (!child.exitedAt && child.paneId === paneId && (child.host ?? LOCAL_HOST) === host) found.push({ parent, child });
  }
  return found;
}
