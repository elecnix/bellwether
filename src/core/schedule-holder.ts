// Who holds the replacement of a job's agent (docs/design/scheduled-spawns.md,
// "A job an agent sets for itself", issue #809). It takes its predecessor's
// place: the session that held the predecessor holds it while that record
// stands and has not retired, and otherwise the job's own record holds it.
import { ownPaneFields } from './herdr-link.ts';
import { parentId } from './paths.ts';
import { REGISTRY_SCHEMA } from './types.ts';
import type { ParentRecord } from './types.ts';
import type { JobRecord } from './schedule-types.ts';
import type { Store } from './store/interface.ts';

/** The id of the record a job holds its own agents under: one per group, else one per job. */
export function scheduleHolderId(job: Pick<JobRecord, 'id' | 'group'>): string {
  return parentId('schedule', job.group ?? job.id);
}

/** Whether the session a record belongs to has retired, or asked to. */
export function holderRetired(record: ParentRecord, parents: readonly ParentRecord[]): boolean {
  if (!record.childId) return false;
  return parents.some((parent) => parent.children.some((child) => child.id === record.childId && Boolean(child.retireRequestedAt ?? child.retiredAt)));
}

export interface HolderPlace {
  cwd: string;
  host: string;
  depth: number;
  /** The herdr herdr-link.ts chose for the predecessor's holder, which the record keeps as its hello. */
  herdr?: string;
}

/** The job's own holder record, written when it is missing. */
export function ensureScheduleHolder(store: Store, job: JobRecord, place: HolderPlace, now: number): ParentRecord {
  const id = scheduleHolderId(job);
  const existing = store.parent(id);
  if (existing) return existing;
  return store.saveParent({
    schema: REGISTRY_SCHEMA,
    id,
    holder: 'schedule',
    scheduleId: job.group ?? job.id,
    host: place.host,
    cwd: place.cwd,
    depth: place.depth,
    ...(place.herdr ? ownPaneFields(place.herdr) : {}),
    children: [],
    updatedAt: new Date(now).toISOString(),
  });
}
