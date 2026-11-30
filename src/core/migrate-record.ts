import { REGISTRY_SCHEMA, type ParentRecord } from './types.ts';
import { defaultHost } from './incarnation.ts';

/**
 * Bring a record written by an older Bellwether up to the current layout. It
 * only adds what is missing and never rewrites a field that is set, so it can
 * run on every read. The file changes on the next write, not on the read.
 */
export function migrateParent(record: ParentRecord): ParentRecord {
  if (!Array.isArray(record.children)) record.children = [];
  for (const child of record.children) {
    // Every child before version 2 ran on the parent's own herdr.
    defaultHost(child);
  }
  if (typeof record.schema !== 'number' || record.schema < REGISTRY_SCHEMA) record.schema = REGISTRY_SCHEMA;
  return record;
}
