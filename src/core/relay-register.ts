// What `bellwether relay-register` and `bellwether relay-cleanup` do to a relay
// record, run inside the daemon, which is the record's only writer (issue
// #486, decision 2 of docs/storage.md). The verbs run on the child's machine as
// processes of their own, started by a parent's daemon over SSH. Each used to
// read the record and replace it whole beside the daemon, so a write the daemon
// made between the two was lost: a cleanup that met the last acknowledgement
// left `unforwarded: 1` on a record whose report had arrived.
//
// The verbs now send the change to this machine's daemon, which applies it in
// one synchronous step. No acknowledgement, message or grant the daemon records
// can land between that step's read and its write, because the same process
// runs both and nothing awaits in between.
import { removeBriefAt } from './brief.ts';
import { removeChildFiles } from './mcp-config.ts';
import { RELAY_SCHEMA, listForwards, readRelayRecord, removeRelayRecord, saveRelayRecord, updateRelayRecord, type ForwardEntry, type RelayRecord } from './relay-records.ts';

/** The fields one run of a child gives its relay record, from `relay-register`. */
export interface RelayRegistration {
  childId: string;
  name: string;
  kind: string;
  parentId: string;
  cwd?: string;
  /** Where relay-register wrote this run's brief on this machine. */
  brief?: string;
  registeredAt: string;
  /** The thresholds the parent set for the child, which this machine judges it by (issue #693). */
  stuckMs?: number;
  inactiveMs?: number;
  /** The epoch this machine judges the child in, for a record written again: a later one than any the parent's record names (issue #1045). */
  judgeEpoch?: number;
}

/**
 * How many of a child's reports wait in the relay outbox. A read, a restart or
 * retirement answer, a retirement or teleport request and a peer's message wait
 * like a report, but none is one, so the count a person sees leaves them out.
 */
export function reportsWaiting(childId: string, forwards: readonly ForwardEntry[] = listForwards()): number {
  return forwards.filter((entry) => entry.childId === childId && !entry.refused && !entry.messageRead && !entry.restartAnswer && !entry.retireAnswer && !entry.retire && !entry.teleport && !entry.peer && !entry.verdict).length;
}

/**
 * The record a registration leaves, given the one this machine already holds
 * for the child id, as a resume or the resume that ends a move or a teleport
 * finds it.
 *
 * The rule: a registration overwrites only the fields that describe the new
 * run, which are its name, kind, parent, working directory, brief and start.
 * It drops `retiredAt`, because the child runs again, and the adoption fields
 * `adopted`, `paneId` and `session`, because a registered child is one a parent
 * spawned here. It counts `unforwarded` again from the reports that wait. Every
 * other field belongs to a daemon path, and it stays until that path ends it:
 * `messages` and `pushed` go by the hello's replay and the reads, so a
 * `relay-message-again` never pushes twice (issue #218); `secretGrants` and
 * `secretInstance` go when the new adapter process says hello, which ends the
 * earlier process's grants and tells the parent (issue #320); and the
 * retirement and teleport requests go when the parent's daemon takes them.
 */
export function registeredRecord(existing: RelayRecord | undefined, run: RelayRegistration, unforwarded: number): RelayRecord {
  const { retiredAt: _retired, adopted: _adopted, paneId: _pane, session: _session, unforwarded: _count, cwd: _cwd, brief: _brief, mute: _mute, ...kept } = existing ?? ({} as Partial<RelayRecord>);
  return {
    ...kept,
    schema: RELAY_SCHEMA,
    childId: run.childId,
    name: run.name,
    kind: run.kind,
    parentId: run.parentId,
    ...(run.cwd ? { cwd: run.cwd } : {}),
    ...(run.brief ? { brief: run.brief } : {}),
    registeredAt: run.registeredAt,
    ...(run.stuckMs === undefined ? {} : { stuckMs: run.stuckMs }),
    ...(run.inactiveMs === undefined ? {} : { inactiveMs: run.inactiveMs }),
    ...(run.judgeEpoch === undefined ? {} : { judgeEpoch: run.judgeEpoch }),
    ...(unforwarded > 0 ? { unforwarded } : {}),
  };
}

/** Record a child whose parent runs on another machine, keeping what the daemon holds for an earlier run of the same child id. */
export function registerRelayChild(run: RelayRegistration): RelayRecord {
  return saveRelayRecord(registeredRecord(readRelayRecord(run.childId), run, reportsWaiting(run.childId)));
}

/** What `relay-cleanup` did: the record went, or it stays retired while reports wait. */
export interface RelayCleanupAnswer {
  removed: string;
  /** How many entries still wait for the parent's daemon, when the record stays for them. */
  waiting?: number;
}

/**
 * Remove everything relay-register wrote for a child that is gone: its brief,
 * wherever it went, its MCP config and its relay record. A record whose
 * entries still wait for the parent's daemon stays, marked retired, and goes
 * with the last of them, when the daemon's relay settles it.
 */
export function cleanupRelayChild(childId: string, now: Date = new Date()): RelayCleanupAnswer {
  const record = readRelayRecord(childId);
  if (record?.brief) removeBriefAt(record.brief);
  removeChildFiles(childId);
  const waiting = listForwards().filter((entry) => entry.childId === childId && !entry.refused).length;
  if (!waiting) {
    removeRelayRecord(childId);
    return { removed: childId };
  }
  updateRelayRecord(childId, (relay) => {
    relay.retiredAt = now.toISOString();
  });
  return { removed: childId, waiting };
}
