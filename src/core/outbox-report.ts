// The outbox as `bellwether doctor` reports it (issue #427, face 3). One unread
// number mixed three different facts: events a parent was given and never
// stamped read, events nobody delivered while a parent could still hear them,
// and events waiting for a parent that no session of it runs. A reader could
// not tell a stale event from an undelivered one, and could not trust the
// number while an entry a newer state replaced still read as undelivered.
//
// So each entry is judged by the fields it carries, and the three counts are
// reported separately, each with the age of its oldest entry. An entry a newer
// state superseded is counted on its own and stays out of the three. An entry
// that carries a delivery and no read is what a `bellwether watch` parent
// leaves: it prints each event and never stamps a read, so the entry replays
// on every hello of that parent id, and its delivery age is what a person
// needs to see.
import fs from 'node:fs';
import path from 'node:path';
import { outboxDir } from './paths.ts';
import type { OutboxEntry } from './types.ts';

/** How one outbox entry stands, from the fields it carries. */
export type OutboxStanding = 'superseded' | 'delivered' | 'settled' | 'undelivered';

/**
 * How an entry stands. A superseded entry counts as read and carries the newer
 * state that replaced it, and the file keeps no delivery time for it. A read
 * entry with a delivery time was settled by a parent that reports reads. An
 * entry that carries a delivery and no read was given to a parent that never
 * stamps one. Anything else is undelivered.
 */
export function standingOf(entry: Pick<OutboxEntry, 'read' | 'deliveredAt' | 'supersededBy'>): OutboxStanding {
  if (entry.supersededBy !== undefined) return 'superseded';
  if (entry.read) return 'settled';
  if (entry.deliveredAt !== undefined) return 'delivered';
  return 'undelivered';
}

/** One group of entries, and the age of the oldest it holds. */
export interface OutboxGroup {
  count: number;
  /** The outbox files, which are the parent ids, that hold one of these. */
  parents: string[];
  /** The oldest time the group measures: a delivery for the delivered group, an event otherwise. */
  oldest?: string;
}

/** What every outbox file under the home holds, split by what became of each entry. */
export interface OutboxReport {
  /** Every outbox file under the home, including one whose parent record is gone. */
  files: number;
  /** Given to a parent that never stamped a read, so these replay on every hello. */
  delivered: OutboxGroup;
  /** Never delivered, and a session of that parent is connected now. */
  attached: OutboxGroup;
  /** Never delivered, and no session of that parent is connected. */
  away: OutboxGroup;
  /** Replaced by a newer state before any delivery, and out of the three counts. */
  superseded: OutboxGroup;
  /** Read with a delivery time, so nothing waits on them. */
  settled: number;
  /** No daemon listed its sessions, so whether a parent is attached cannot be told. */
  connectedUnknown: boolean;
}

export interface OutboxReportInput {
  /** The parents with a session connected to the daemon now. */
  connected: ReadonlySet<string>;
  now: number;
  /** No daemon listed its sessions, so every parent counts as away unless this says so. */
  connectedUnknown?: boolean;
  /** The directory of outbox files. Defaults to the home's. */
  dir?: string;
}

function emptyGroup(): OutboxGroup {
  return { count: 0, parents: [] };
}

/** Every outbox file under the home, by the name of its parent, which is the file name. */
function outboxFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -'.json'.length)).sort();
  } catch {
    return [];
  }
}

/** The entries one outbox file holds, or none when it cannot be read. */
function entriesOf(file: string): OutboxEntry[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? (parsed as OutboxEntry[]) : [];
  } catch {
    return [];
  }
}

/** Add one entry to a group, keeping its parent and the oldest time it measures. */
function add(group: OutboxGroup, parent: string, at: string | undefined): void {
  group.count += 1;
  if (!group.parents.includes(parent)) group.parents.push(parent);
  const time = at === undefined ? Number.NaN : Date.parse(at);
  if (!Number.isFinite(time)) return;
  const oldest = group.oldest === undefined ? Number.NaN : Date.parse(group.oldest);
  if (!Number.isFinite(oldest) || time < oldest) group.oldest = at;
}

/**
 * Read every outbox file and count what waits in them, by what became of each
 * entry. `bellwether watch` never stamps a read, so the entries it was given
 * stay delivered and unread, and they are counted as delivered rather than
 * hidden among the undelivered.
 */
export function outboxReport(input: OutboxReportInput): OutboxReport {
  const dir = input.dir ?? outboxDir();
  const files = outboxFiles(dir);
  const report: OutboxReport = { files: files.length, delivered: emptyGroup(), attached: emptyGroup(), away: emptyGroup(), superseded: emptyGroup(), settled: 0, connectedUnknown: input.connectedUnknown === true };
  for (const parent of files) {
    for (const entry of entriesOf(path.join(dir, `${parent}.json`))) {
      const standing = standingOf(entry);
      if (standing === 'settled') report.settled += 1;
      else if (standing === 'superseded') add(report.superseded, parent, entry.at);
      else if (standing === 'delivered') add(report.delivered, parent, entry.deliveredAt ?? entry.at);
      else if (input.connected.has(parent)) add(report.attached, parent, entry.at);
      else add(report.away, parent, entry.at);
    }
  }
  return report;
}

/** How long ago a time was, in the unit a person reads at that distance. */
export function ageText(at: string, now: number): string | undefined {
  const then = Date.parse(at);
  if (!Number.isFinite(then)) return undefined;
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return 'under a minute old';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} old`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} old`;
  return `${Math.round(hours / 24)} days old`;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Where a count lives, when it is worth naming: one parent's file, or how many hold one. */
function whereOf(group: OutboxGroup): string {
  if (group.parents.length === 1) return `, in ${group.parents[0]}`;
  if (group.parents.length > 1) return `, in ${plural(group.parents.length, 'outbox file')}`;
  return '';
}

/** The age of a group's oldest entry, with its time, for a line that has one. */
function oldestOf(group: Pick<OutboxGroup, 'oldest'>, what: string, now: number): string {
  if (group.oldest === undefined) return '';
  const age = ageText(group.oldest, now);
  return `, ${what} ${group.oldest}${age ? `, ${age}` : ''}`;
}

/**
 * Doctor's lines for the outbox: the three counts each with an age, and one
 * line for the entries a newer state superseded. When no daemon listed its
 * sessions, the undelivered count appears on one line that says the split
 * cannot be told, rather than claiming that no parent runs.
 */
export function outboxReportLines(input: OutboxReportInput): string[] {
  const report = outboxReport(input);
  const now = input.now;
  if (!report.files) return ['ok    outbox: no outbox file under this home'];
  const total = report.delivered.count + report.attached.count + report.away.count;
  const superseded = report.superseded.count ? [`info  outbox: ${plural(report.superseded.count, 'entry', 'entries')} superseded by a newer state, and left out of these counts`] : [];
  if (!total) {
    const read = report.settled ? `, and ${plural(report.settled, 'read entry', 'read entries')}` : '';
    return [`ok    outbox: nothing waits, in ${plural(report.files, 'outbox file')}${read}`, ...superseded];
  }
  const lines = [
    report.delivered.count
      ? `warn  outbox: ${report.delivered.count} delivered and unread, which a parent that never stamps a read leaves${oldestOf(report.delivered, 'the oldest delivery', now)}${whereOf(report.delivered)}`
      : 'ok    outbox: nothing delivered and unread',
  ];
  const undelivered = sumGroup([report.attached, report.away]);
  if (report.connectedUnknown && undelivered.count) {
    lines.push(`info  outbox: ${undelivered.count} undelivered, and no daemon listed its sessions, so whether a parent session is attached cannot be told${oldestOf(undelivered, 'the oldest event', now)}${whereOf(undelivered)}`);
  } else {
    lines.push(
      report.attached.count
        ? `info  outbox: ${report.attached.count} undelivered, and a parent session is connected${oldestOf(report.attached, 'the oldest event', now)}${whereOf(report.attached)}`
        : 'ok    outbox: nothing undelivered with a parent session connected (the daemon pushes to one at once)',
      report.away.count
        ? `warn  outbox: ${report.away.count} undelivered, and no parent session is connected${oldestOf(report.away, 'the oldest event', now)}${whereOf(report.away)}`
        : 'ok    outbox: nothing undelivered with no parent session connected',
    );
  }
  return [...lines, ...superseded];
}

/** Two groups as one, for the line that cannot split them. */
function sumGroup(groups: readonly OutboxGroup[]): { count: number; parents: string[]; oldest?: string } {
  const total: { count: number; parents: string[]; oldest?: string } = { count: 0, parents: [] };
  for (const group of groups) {
    total.count += group.count;
    for (const parent of group.parents) if (!total.parents.includes(parent)) total.parents.push(parent);
    if (group.oldest === undefined) continue;
    const time = Date.parse(group.oldest);
    const oldest = total.oldest === undefined ? Number.NaN : Date.parse(total.oldest);
    if (!Number.isFinite(oldest) || time < oldest) total.oldest = group.oldest;
  }
  return total;
}
