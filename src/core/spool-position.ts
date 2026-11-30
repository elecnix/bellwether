// Where a parent has read up to in its spool (issue #477).
//
// The record has always kept that position as `spoolOffset`, a count of UTF-16
// code units, because the watcher decodes the spool as a string and slices it.
// The prune compares the position with the spool's size on disk, which is a
// count of bytes, so the two only agreed while every report was plain ASCII.
// This module names both counts of the same position: `units` for the offset a
// record written before the fix carries, and `bytes` for what the prune reads.
import fs from 'node:fs';
import type { ParentRecord } from './types.ts';

/** A spool read position, counted both ways so an older record can be recovered. */
export interface SpoolPosition {
  /** Bytes behind the position, the unit of the spool's size on disk. */
  bytes: number;
  /** UTF-16 code units behind the position, the unit of `ParentRecord.spoolOffset`. */
  units: number;
}

/**
 * Where `units` code units of `buffer` end. A position past the end of the
 * buffer covers all of it, which is what a spool that shrank leaves behind.
 */
export function positionBehind(buffer: Buffer, units: number): SpoolPosition {
  const text = buffer.toString('utf8');
  const covered = Math.min(Math.max(0, units), text.length);
  return { bytes: Buffer.byteLength(text.slice(0, covered), 'utf8'), units: covered };
}

/**
 * The parent's read position in its spool. A record this release wrote keeps
 * the pair beside `spoolOffset`, and the pair answers while that offset still
 * names the same place: an older daemon moving the offset forward knows
 * nothing of the pair and would leave it stale. Otherwise the position comes
 * from the spool itself, so a record from before the fix recovers the bytes
 * behind the units it read (issue #477).
 */
export function readPosition(file: string, record: ParentRecord): SpoolPosition {
  const units = record.spoolOffset ?? 0;
  if (units <= 0) return { bytes: 0, units: 0 };
  const stored = record.spoolRead;
  if (stored && stored.units === units) return { bytes: stored.bytes, units: stored.units };
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch {
    return { bytes: 0, units: 0 };
  }
  return positionBehind(buffer, units);
}
