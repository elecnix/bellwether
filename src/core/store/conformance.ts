// The conformance suite: one case for each promise docs/storage.md declares,
// run against every backend. A case fails when its backend breaks the promise,
// which is what makes the suite mean something; the test that runs this file
// also runs it against backends with one fault each, and requires exactly the
// cases that promise covers to fail.
//
// Three promises are about a process that stops inside a call, and a case
// reaches that through `StoreHarness.crashing`, which the fixture answers with
// a store whose file changes stop at a chosen one. A backend that commits a
// call by other means supplies the same hook: what matters is that the case
// stops the call at each step it can, not how the backend writes.
import assert from 'node:assert/strict';
import type { ArchivedChild } from '../archived-types.ts';
import { emptyParent } from '../registry.ts';
import type { ChildRecord, OutboxEntry, ParentRecord, SpoolReport } from '../types.ts';
import type { Store, SpoolCursor } from './interface.ts';
import { newKnowledgeEntry, type KnowledgeDraft, type KnowledgeEntry } from '../knowledge.ts';
import { findKnowledge, searchKnowledge } from './rules.ts';
import type { JobRecord } from '../schedule-types.ts';
import type { JournalEntry, WorkflowRecord } from '../workflow-types.ts';
import type { AttachedPlugin, WatchRecord } from '../watch-types.ts';
import type { WatchEventDraft } from './interface.ts';

/** The promises of docs/storage.md, as the suite names them. */
export type PromiseName = 'ordering' | 'atomicity' | 'visibility' | 'crash' | 'once' | 'no-stale-write' | 'groups' | 'lifecycle';

/**
 * What a fixture gives the cases. A case calls `fresh` for a home of its own,
 * then reads and writes only through the stores this harness opens on it.
 */
export interface StoreHarness {
  /** A new empty home and a store opened on it. */
  fresh(): Store;
  /** Another store on the home the last call named, as a second process opens it. */
  second(): Store;
  /** The same home, opened again after a crash, as the next daemon would. */
  reopen(): Store;
  /** The same home, with the process stopping at its `at`th file change, counting from zero. */
  crashing(at: number, options?: { tear?: boolean }): Store;
  /**
   * Run `read` while the next call writes. A backend that commits by a temp
   * file and a rename never opens that moment, so it never calls `read`; one
   * that writes in place calls it, and the case then meets the record halfway.
   */
  duringWrite?(read: () => void): void;
  /** Remove every home this harness made. */
  cleanup(): void;
}

export interface StoreCase {
  name: string;
  promise: PromiseName;
  /** The backend that does not keep this promise, and why, when a case is about what docs/storage.md calls a defect there. */
  unkept?: { backend: string; why: string };
  run(harness: StoreHarness): void;
}

/** A parent record with no children, as a session's first hello writes it. */
export function parentRecord(id: string, extra: Partial<ParentRecord> = {}): ParentRecord {
  return emptyParent('pi', `session-${id}`, '/tmp/work', { schema: 2, id, host: 'local', depth: 0, updatedAt: new Date(0).toISOString(), ...extra });
}

/**
 * A child record with the fields the store itself reads. A case that needs
 * another field passes it, and the ownership gates keep this file from naming
 * one of theirs: a record a case builds is no proof that a module may write
 * that field.
 */
export function childRecord(id: string, extra: Partial<ChildRecord> = {}): ChildRecord {
  return { id, name: `child-${id}`, kind: 'pi', harness: 'pi', ...extra } as ChildRecord;
}

function event(childId: string, at: string, text = 'text'): Omit<OutboxEntry, 'receipt' | 'read'> {
  return { childId, name: `child-${childId}`, kind: 'pi', paneId: 'w1:p1', event: 'idle', text, at };
}

function report(parentId: string, receipt?: string, text = 'a report'): Omit<SpoolReport, 'at' | 'seq'> & { at?: string; seq?: number } {
  return { parentId, childId: 'c1', childName: 'child-c1', status: 'progress', text, seq: 1, ...(receipt ? { receipt } : {}) };
}

/** One entry, as the daemon writes it when it first learns a session. */
export function knowledgeEntry(key = 'pi:session-1', extra: Partial<KnowledgeEntry> = {}): KnowledgeDraft {
  const [kind, session] = key.split(':') as [string, string];
  const entry = newKnowledgeEntry({ kind, session, host: 'local', cwd: '/tmp/work' });
  return { ...entry, ...extra };
}

const EMPTY_CURSOR: SpoolCursor = { bytes: 0, units: 0 };

/** A job record as cron_add writes it, with a synthetic owner, brief and path. */
export function jobRecord(id: string, extra: Partial<JobRecord> = {}): JobRecord {
  const at = new Date(0).toISOString();
  return {
    version: 1,
    id,
    name: `job-${id}`,
    owner: 'pi-session-owner',
    createdAt: at,
    schedule: { every: '1h' },
    until: '2026-12-31T23:59:00.000Z',
    spawn: { kind: 'pi', cwd: '/tmp/work' },
    brief: 'Triage what arrived.',
    retireWhen: 'nothing is left',
    tickText: 'Triage what arrived.',
    current: null,
    pending: null,
    nextDueAt: '2026-01-01T01:00:00.000Z',
    unreadTick: null,
    hold: null,
    coalesced: 0,
    spawnsWithoutReport: 0,
    state: 'active',
    history: [],
    ...extra,
  };
}

/** A workflow record as a start writes it, with a synthetic owner and script hash. */
export function workflowRecord(id: string, extra: Partial<WorkflowRecord> = {}): WorkflowRecord {
  const at = new Date(0).toISOString();
  return { id, ownerId: 'pi-session-owner', holderId: `workflow-${id}`, scriptHash: 'example-hash', script: 'return 1;', cwd: '/tmp/work', budget: { maxSteps: 4, maxConcurrent: 2 }, createdAt: at, workflowState: 'running', workflowStateAt: at, runnerCrashes: [], ...extra };
}

/** A journal entry that marks a place, with a synthetic hash. */
function dispatchEntry(call: number): JournalEntry {
  return { type: 'dispatch', at: new Date(0).toISOString(), place: { call, hash: `example-${call}`, attempt: 1 }, kind: 'agent' };
}

/** A watch record as watch_add writes it, with synthetic names. */
export function watchRecord(id: string, extra: Partial<WatchRecord> = {}): WatchRecord {
  const at = new Date(0).toISOString();
  return { id, name: `watch-${id}`, ownerId: 'pi-session-owner', plugin: 'example-plugin', source: 'package', params: {}, since: 'now', watchState: 'starting', watchStateAt: at, createdAt: at, pluginRestarts: 0, pluginExits: [], ...extra };
}

/** An attached plugin's grant as `bellwether plugin grant` writes it, with a synthetic name. */
export function attachedPlugin(name: string, extra: Partial<AttachedPlugin> = {}): AttachedPlugin {
  const at = new Date(0).toISOString();
  return { name, visibility: 'machine', tokenSha256: 'a'.repeat(64), grantedAt: at, connectionState: 'never', connectionSince: at, declaredTools: {}, messageRefusals: 0, ...extra };
}

/** One event as a plugin emits it, before the store stamps it. */
function watchEvent(id: string, extra: Partial<WatchEventDraft> = {}): WatchEventDraft {
  return { id, at: '2026-01-01T00:00:00.000Z', kind: 'example', text: `text of ${id}`, bytes: 10, ...extra };
}

function eventIds(events: readonly { id: string }[]): string[] {
  return events.map((entry) => entry.id);
}

function archiveIds(entries: readonly ArchivedChild[]): string[] {
  return entries.map((entry) => entry.id).sort();
}

export const CONFORMANCE: StoreCase[] = [
  // Ordering
  {
    name: 'a read returns the effect of every call before it',
    promise: 'ordering',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      assert.equal(store.parent('p1')?.id, 'p1');
      store.upsertChild('p1', childRecord('c1'));
      store.updateChild('p1', 'c1', (child) => {
        child.name = 'renamed';
      });
      assert.equal(store.parent('p1')?.children[0]?.name, 'renamed', 'the second call saw the first');
      store.offerOutbox('p1', event('c1', '2026-01-01T00:00:03.000Z'));
      store.offerOutbox('p1', event('c2', '2026-01-01T00:00:01.000Z'));
      store.offerOutbox('p1', event('c3', '2026-01-01T00:00:02.000Z'));
      // A read lists the unread entries by event time, whatever order they arrived in.
      assert.deepEqual(
        store
          .outbox('p1')
          .filter((entry) => !entry.read)
          .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
          .map((entry) => entry.childId),
        ['c2', 'c3', 'c1'],
      );
    },
  },
  {
    name: 'a report read from a cursor arrives in the order the children wrote it',
    promise: 'ordering',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      store.appendReport(report('p1', 'r1', 'first'));
      store.appendReport(report('p1', 'r2', 'second'));
      const read = store.reportsSince('p1', EMPTY_CURSOR);
      assert.deepEqual(read?.reports.map((entry) => entry.text), ['first', 'second']);
      // The same cursor again reads nothing new, and the returned cursor reads the rest.
      assert.equal(store.reportsSince('p1', read?.cursor ?? EMPTY_CURSOR), undefined);
      store.appendReport(report('p1', 'r3', 'third'));
      assert.deepEqual(store.reportsSince('p1', read?.cursor ?? EMPTY_CURSOR)?.reports.map((entry) => entry.text), ['third']);
    },
  },

  // Atomicity
  {
    name: 'a call that changes two records changes both or neither, or leaves a state its own read repairs',
    promise: 'atomicity',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      store.archiveChild('p1', childRecord('c1'), { unreadBrief: false });
      const entries = store.archived('p1');
      assert.deepEqual(archiveIds(entries), ['c1'], 'the entry and the index that names it');
      assert.equal(store.archivedRecord('p1', 'c1')?.id, 'c1', 'the record behind the entry');
      store.forgetArchived('p1', 'c1');
      assert.deepEqual(store.archived('p1'), [], 'the entry and its index both went');
    },
  },
  {
    name: 'a change function that throws leaves the record as it stood',
    promise: 'atomicity',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      store.upsertChild('p1', childRecord('c1'));
      assert.throws(() =>
        store.mutateParent('p1', (record) => {
          record.children.push(childRecord('c2'));
          throw new Error('the caller stopped halfway');
        }),
      );
      assert.deepEqual(
        store.parent('p1')?.children.map((child) => child.id),
        ['c1'],
        'nothing of the call that threw reached the record',
      );
    },
  },

  // Visibility to a second reader
  {
    name: 'a second reader sees every completed call, and never a half-written record',
    promise: 'visibility',
    run(harness) {
      const store = harness.fresh();
      const reader = harness.second();
      store.saveParent(parentRecord('p1'));
      assert.equal(reader.parent('p1')?.id, 'p1', 'a second process reads the call that completed');
      store.upsertChild('p1', childRecord('c1'));
      store.upsertChild('p1', childRecord('c2'));
      assert.deepEqual(
        reader.parent('p1')?.children.map((child) => child.id),
        ['c1', 'c2'],
        'and the call after it',
      );
    },
  },
  {
    name: 'a record read during a write is the one before the call, never a half of either',
    promise: 'visibility',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      store.upsertChild('p1', childRecord('c1'));
      const reader = harness.second();
      const before = reader.parent('p1');
      assert.ok(before, 'the record is there before the call');
      harness.duringWrite?.(() => {
        assert.deepEqual(reader.parent('p1'), before, 'a reader that meets a write sees the record as it stood before the call');
      });
      store.upsertChild('p1', childRecord('c2'));
      assert.deepEqual(
        reader.parent('p1')?.children.map((child) => child.id),
        ['c1', 'c2'],
        'and the call that finished left the record after it',
      );
    },
  },

  // Crash mid-call
  {
    name: 'a process that stops inside a call leaves the before-state or the after-state, and the next read repairs what it left',
    promise: 'crash',
    run(harness) {
      // The archive writes its entry and then its index, so a crash can land
      // between them. Whatever it leaves, the next reader must name each child
      // once, with the record behind each entry.
      for (const at of [0, 1, 2]) {
        const store = harness.fresh();
        store.saveParent(parentRecord('p1'));
        const crashing = harness.crashing(at);
        try {
          crashing.archiveChild('p1', childRecord('c1'), { unreadBrief: false });
        } catch {
          // The process stopped inside the call, which is what this case does.
        }
        const next = harness.reopen();
        const entries = next.archived('p1');
        assert.ok(entries.length <= 1, `one call archives one child, not ${entries.length}`);
        assert.deepEqual([...new Set(archiveIds(entries))], archiveIds(entries), 'the index names each child once');
        for (const entry of entries) assert.equal(next.archivedRecord('p1', entry.id)?.id, entry.id, 'each index entry has the record behind it');
      }
    },
  },
  {
    name: 'a record written during a call that stops is the one before it or the one after it',
    promise: 'crash',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      const crashing = harness.crashing(0, { tear: true });
      assert.throws(() =>
        crashing.saveParent(parentRecord('p1', { children: [childRecord('c1'), childRecord('c2')] })),
      );
      const next = harness.reopen();
      const record = next.parent('p1');
      assert.ok(record, 'the record a crash left parses');
      assert.ok(record.children.length === 0 || record.children.length === 2, `the record holds the state before the call or after it, not ${record.children.length} children`);
    },
  },
  {
    name: 'a report written after a call that stopped inside an append is readable',
    promise: 'crash',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      const crashing = harness.crashing(0, { tear: true });
      assert.throws(() => crashing.appendReport(report('p1', 'r1')));
      const next = harness.reopen();
      next.appendReport(report('p1', 'r2', 'after the crash'));
      const read = next.reportsSince('p1', EMPTY_CURSOR);
      assert.deepEqual(read?.reports.map((entry) => entry.text), ['after the crash'], 'the report written after the crash reads back');
    },
  },

  // One application. A call with a receipt, a version or a key applies once,
  // and a retry after a crash returns what the first attempt would have.
  {
    name: 'a report with a receipt applies once, and a retry says it was a duplicate',
    promise: 'once',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      const first = store.appendReport(report('p1', 'r1'));
      const again = store.appendReport(report('p1', 'r1'));
      assert.equal(first.duplicate, false);
      assert.equal(again.duplicate, true, 'the second copy is refused');
      const read = store.reportsSince('p1', EMPTY_CURSOR);
      assert.equal(read?.reports.length, 1, 'one line reached the spool');
      assert.equal(store.hasReport('p1', 'r1'), true);
    },
  },
  {
    name: 'a report whose call stopped before it was written applies once when it is tried again',
    promise: 'once',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      const crashing = harness.crashing(0);
      assert.throws(() => crashing.appendReport(report('p1', 'r1')));
      const next = harness.reopen();
      next.appendReport(report('p1', 'r1'));
      const read = next.reportsSince('p1', EMPTY_CURSOR);
      assert.equal(read?.reports.length, 1, 'the retry wrote the report once');
    },
  },
  {
    name: 'a report whose append stopped partway applies once when it is tried again',
    promise: 'once',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      const crashing = harness.crashing(0, { tear: true });
      assert.throws(() => crashing.appendReport(report('p1', 'r1', 'the retried one')));
      const next = harness.reopen();
      assert.equal(next.hasReport('p1', 'r1'), false, 'half a line holds no receipt, so the retry is taken');
      assert.equal(next.appendReport(report('p1', 'r1', 'the retried one')).duplicate, false);
      next.appendReport(report('p1', 'r2', 'the next one'));
      assert.equal(next.appendReport(report('p1', 'r1', 'the retried one')).duplicate, true, 'a second retry finds the first');
      assert.equal(next.appendReport(report('p1', 'r2', 'the next one')).duplicate, true, 'the report after the retry keeps its receipt');
      const read = next.reportsSince('p1', EMPTY_CURSOR);
      assert.deepEqual(read?.reports.map((entry) => entry.text), ['the retried one', 'the next one']);
    },
  },
  {
    name: 'a receipt read twice is read once',
    promise: 'once',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      const offered = store.offerOutbox('p1', event('c1', '2026-01-01T00:00:00.000Z'));
      assert.equal(store.markOutboxRead('p1', offered.entry.receipt, '2026-01-01T00:00:01.000Z'), true);
      assert.equal(store.markOutboxRead('p1', offered.entry.receipt, '2026-01-01T00:00:02.000Z'), false, 'the second read changes nothing');
      assert.equal(store.outbox('p1')[0]?.deliveredAt, '2026-01-01T00:00:01.000Z', 'the first read kept its time');
    },
  },

  {
    name: "a turn's idle event is taken once, after it was read and after a prune (issue #772)",
    promise: 'once',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      const turn = { paneId: 'w1:p1', seq: 3 };
      const first = store.offerOutbox('p1', { ...event('c1', '2026-01-01T00:00:00.000Z'), turn });
      assert.equal(first.duplicate, undefined);
      const again = store.offerOutbox('p1', { ...event('c1', '2026-01-01T00:00:01.000Z'), turn });
      assert.equal(again.duplicate, true, 'the same turn offered twice is taken once');
      assert.equal(again.entry.receipt, first.entry.receipt, 'and the offer answers with the entry the outbox holds');
      store.markOutboxRead('p1', first.entry.receipt, '2026-01-01T00:00:02.000Z');
      store.pruneOutbox('p1', Date.parse('2026-03-01T00:00:00.000Z'));
      assert.equal(store.offerOutbox('p1', { ...event('c1', '2026-03-01T00:00:01.000Z'), turn }).duplicate, true, 'the prune keeps what the refusal reads');
      assert.equal(store.offerOutbox('p1', { ...event('c1', '2026-03-01T00:00:02.000Z'), turn: { paneId: 'w1:p1', seq: 4 } }).duplicate, undefined, 'the next turn is taken');
      assert.equal(store.offerOutbox('p1', { ...event('c1', '2026-03-01T00:00:03.000Z'), turn: { paneId: 'w1:p2', seq: 3 } }).duplicate, undefined, 'a turn of another pane is another turn');
      assert.equal(store.offerOutbox('p1', { ...event('c2', '2026-03-01T00:00:04.000Z'), turn }).duplicate, undefined, "another child's turn is its own");
    },
  },

  // No stale write
  {
    name: 'a change function runs against the record as it stands at the call',
    promise: 'no-stale-write',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      const other = harness.second();
      store.upsertChild('p1', childRecord('c1'));
      other.upsertChild('p1', childRecord('c2'));
      store.upsertChild('p1', childRecord('c3'));
      assert.deepEqual(
        store.parent('p1')?.children.map((child) => child.id),
        ['c1', 'c2', 'c3'],
        'the third call saw the child the second one wrote',
      );
      // An update to one child keeps its sibling, which a writer holding an
      // older copy of the record would drop.
      store.updateChild('p1', 'c1', (child) => {
        child.name = 'renamed';
      });
      assert.deepEqual(
        other.parent('p1')?.children.map((child) => child.id),
        ['c1', 'c2', 'c3'],
      );
    },
  },

  // The groups
  {
    name: 'each group of calls round-trips what it stores',
    promise: 'groups',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      store.saveParent(parentRecord('p2', { releasedAt: new Date(0).toISOString(), releasedTo: 'other-machine' }));
      assert.deepEqual(
        store.parents().map((record) => record.id),
        ['p1'],
        'a tombstone a crossing left is not a live record',
      );
      assert.deepEqual(
        store.allParents().map((record) => record.id).sort(),
        ['p1', 'p2'],
        'and it is still there for doctor',
      );

      // The outbox keeps one entry per child until it is read, and settles a
      // blocked entry its child has left.
      const blocked = store.offerOutbox('p1', { ...event('c9', '2026-01-01T00:00:00.000Z'), event: 'blocked' });
      const child = childRecord('c9');
      const settled = store.settleOutbox('p1', [child]);
      assert.deepEqual(settled.map((entry) => entry.receipt), [blocked.entry.receipt]);
      assert.equal(store.outbox('p1')[0]?.read, true);

      store.putMeta('peer', 'addr-1', { schema: 1, address: 'addr-1', name: 'one', peers: [], updatedAt: '' });
      assert.equal(store.meta<{ name: string }>('peer', 'addr-1')?.name, 'one');
      assert.deepEqual(store.listMeta('peer').map((record) => record.key), ['addr-1']);
      assert.equal(store.removeMeta('peer', 'addr-1'), true);
      assert.equal(store.meta('peer', 'addr-1'), undefined);

      const relay = { schema: 1, childId: 'c1', name: 'far', kind: 'pi', parentId: 'p1', registeredAt: new Date(0).toISOString() } as never;
      store.saveRelayRecord(relay);
      assert.equal(store.relayRecord('c1')?.childId, 'c1');
      assert.equal(store.relayRecords().length, 1);
      store.updateRelayRecord('c1', (record) => {
        (record as { name: string }).name = 'renamed';
      });
      assert.equal(store.relayRecord('c1')?.name, 'renamed');
      store.removeRelayRecord('c1');
      assert.equal(store.hasRelayRecord('c1'), false);
      store.saveRelayParentList({ parentId: 'p1', childIds: ['c1'], at: new Date(0).toISOString() });
      assert.deepEqual(store.relayParentList('p1')?.childIds, ['c1']);
      assert.equal(store.relayParentLists().length, 1);
      store.removeRelayParentList('p1');
      assert.equal(store.relayParentList('p1'), undefined);
      store.saveForward({ receipt: 'f1', childId: 'c1', parentId: 'p1', status: 'progress', text: 't', at: new Date(0).toISOString() });
      assert.equal(store.forwards().length, 1);
      store.removeForward('f1');
      assert.equal(store.forwards().length, 0);
    },
  },
  {
    name: 'one child\'s outbox entries move to another, and a turn both told stays told once',
    promise: 'groups',
    run(harness) {
      const store = harness.fresh();
      const at = '2026-01-01T00:00:00.000Z';
      const idle = (childId: string, seq: number) => ({ ...event(childId, at), event: 'idle' as const, turn: { paneId: 'w1:p1', seq } });
      const own = store.offerOutbox('p1', idle('c1', 4)).entry;
      const report = store.offerOutbox('p1', { ...event('c2', at), event: 'report' }).entry;
      const same = store.offerOutbox('p1', idle('c2', 4)).entry;
      store.readdressOutbox('p1', 'c2', { id: 'c1', name: 'kept' });
      const entries = store.outbox('p1');
      assert.deepEqual([...new Set(entries.map((entry) => entry.childId))], ['c1']);
      assert.equal(entries.find((entry) => entry.receipt === report.receipt)?.name, 'kept');
      assert.deepEqual(entries.filter((entry) => !entry.read).map((entry) => entry.receipt).sort(), [own.receipt, report.receipt].sort());
      assert.equal(entries.find((entry) => entry.receipt === same.receipt)?.supersededBy, own.receipt);
      assert.equal(store.offerOutbox('p1', idle('c1', 4)).duplicate, true);
    },
  },
  {
    name: 'the outbox and the spool the prune reads are the files a person finds',
    promise: 'groups',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      store.offerOutbox('p1', event('c1', '2026-01-01T00:00:00.000Z'));
      assert.deepEqual(store.outboxIds(), ['p1']);
      assert.equal(store.hasOutbox('p1'), true);
      assert.ok(store.outboxChangedAt('p1') !== undefined);
      store.appendReport(report('p1'));
      assert.deepEqual(store.reportIds(), ['p1']);
      assert.equal(store.hasReports('p1'), true);
      assert.ok(store.reportsChangedAt('p1') !== undefined);
      assert.equal(store.unreadReports('p1', store.parent('p1') as ParentRecord), true, 'nothing read the spool yet');
      const read = store.reportsSince('p1', EMPTY_CURSOR);
      assert.equal(read?.reports.length, 1);
      store.markReportsRead('p1', read?.cursor ?? EMPTY_CURSOR);
      assert.equal(store.unreadReports('p1', store.parent('p1') as ParentRecord), false, 'the record names the place it read to');
      assert.equal(store.removeOutbox('p1'), true);
      assert.equal(store.removeReports('p1'), true);
      assert.equal(store.removeParent('p1'), true);
      assert.equal(store.parent('p1'), undefined);
    },
  },

  // Topology
  {
    name: 'a change answers what happened since a sequence number, and a snapshot names the fleet',
    promise: 'groups',
    run(harness) {
      const store = harness.fresh();
      const before = store.snapshot();
      store.saveParent(parentRecord('p1'));
      const snapshot = store.snapshot();
      assert.deepEqual(snapshot.parents.map((record) => record.id), ['p1']);
      assert.ok(snapshot.seq > before.seq, 'the snapshot names a newer sequence');
      const changes = store.changesSince(before.seq);
      assert.deepEqual(changes?.map((change) => change.parentId), ['p1']);
      assert.deepEqual(store.changesSince(snapshot.seq), [], 'nothing changed since the snapshot');
    },
  },
  {
    name: 'a listener hears each change where it commits',
    promise: 'groups',
    run(harness) {
      const store = harness.fresh();
      let heard = 0;
      const stop = store.onChange(() => {
        heard += 1;
      });
      store.saveParent(parentRecord('p1'));
      assert.equal(heard, 1);
      stop();
      store.saveParent(parentRecord('p2'));
      assert.equal(heard, 1, 'a listener that stopped hears nothing more');
    },
  },

  // Knowledge
  {
    name: 'a knowledge entry round-trips, with its description and its lineage',
    promise: 'groups',
    run(harness) {
      const store = harness.fresh();
      const entry = knowledgeEntry();
      entry.names.push('writer');
      entry.lineage.push({ kind: 'spawned', address: 'parent-1', host: 'local', at: '2026-01-01T00:00:01.000Z' });
      entry.description = { workedOn: 'the daemon', canAnswer: 'why a restart waits', wouldReread: 'src/core/restart.ts', doNotResume: 'for a release', text: 'the daemon. why a restart waits. src/core/restart.ts. for a release.', writtenAt: '2026-01-01T00:00:02.000Z', writtenBy: 'agent' };
      store.putKnowledge(entry);
      const read = store.knowledge('pi:session-1');
      assert.equal(read?.description?.workedOn, 'the daemon');
      assert.deepEqual(read?.lineage.map((relation) => relation.kind), ['spawned']);
      assert.deepEqual(read?.names, ['writer']);
      assert.equal(read?.key, 'pi:session-1', 'the key is what the file answers to, whatever its name');
    },
  },
  {
    name: 'a knowledge change applies to the entry as it stands, and a missing key answers nothing',
    promise: 'no-stale-write',
    run(harness) {
      const store = harness.fresh();
      assert.equal(store.knowledge('pi:missing'), undefined);
      assert.equal(store.removeKnowledge('pi:missing'), false);
      store.putKnowledge(knowledgeEntry());
      const changed = store.updateKnowledge('pi:session-1', (entry) => {
        entry.description = { workedOn: 'a', canAnswer: 'b', wouldReread: 'c', doNotResume: 'd', text: 'a. b. c. d.', writtenAt: '2026-01-02T00:00:00.000Z', writtenBy: 'agent' };
      });
      assert.equal(changed?.description?.workedOn, 'a');
      assert.equal(store.updateKnowledge('pi:missing', () => undefined), undefined, 'a change to nothing writes nothing');
      assert.equal(store.knowledgeEntries().length, 1, 'writing one entry twice leaves one');
    },
  },
  {
    name: 'the store stamps updatedAt itself, whatever a caller passes',
    promise: 'no-stale-write',
    run(harness) {
      const store = harness.fresh();
      const before = Date.now();
      const written = store.putKnowledge({ ...knowledgeEntry(), updatedAt: '1999-01-01T00:00:00.000Z' });
      assert.ok(Date.parse(written.updatedAt) >= before, 'the store wrote the time, not the caller');
      assert.equal(store.knowledge('pi:session-1')?.updatedAt, written.updatedAt);
      const later = store.updateKnowledge('pi:session-1', (entry) => {
        entry.names.push('renamed');
      });
      assert.ok(later && Date.parse(later.updatedAt) >= Date.parse(written.updatedAt), 'a change stamps the entry too');
    },
  },
  {
    name: 'an entry outlives the record, the archive and the prune that removed both',
    promise: 'visibility',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      store.upsertChild('p1', childRecord('c1'));
      store.putKnowledge(knowledgeEntry('pi:session-c1'));
      store.archiveChild('p1', childRecord('c1', { exitedAt: '2026-01-01T00:00:00.000Z' }), { unreadBrief: false });
      store.removeChild('p1', 'c1');
      store.expireArchived('p1', Date.parse('2026-03-01T00:00:00.000Z'));
      store.removeParent('p1');
      assert.equal(store.knowledge('pi:session-c1')?.key, 'pi:session-c1', 'the entry is still there after every record about the child has gone');
      const second = harness.second();
      assert.equal(second.knowledge('pi:session-c1')?.key, 'pi:session-c1', 'a second reader sees it too');
    },
  },
  {
    name: 'a knowledge entry a crash left half written is the before-state or the after-state',
    promise: 'crash',
    run(harness) {
      const store = harness.fresh();
      const crashing = harness.crashing(0);
      assert.throws(() => crashing.putKnowledge(knowledgeEntry()));
      const next = harness.reopen();
      assert.equal(next.knowledge('pi:session-1'), undefined, 'the crash came before the rename, so no entry exists');
      next.putKnowledge(knowledgeEntry());
      assert.equal(harness.reopen().knowledge('pi:session-1')?.key, 'pi:session-1');
    },
  },

  {
    name: 'a search answers from the entries a reader keeps after the record, its archive and its prune are gone',
    promise: 'visibility',
    run(harness) {
      const store = harness.fresh();
      const card = (session: string) => ({ kind: 'pi', session, host: 'example-host', cwd: '/work/bellwether', repo: 'bellwether', branch: 'main' });
      const description = { workedOn: 'the relay', canAnswer: 'why a link waits', wouldReread: 'relay.ts', doNotResume: 'for the CLI', text: 'the relay. why a link waits. relay.ts. for the CLI.', writtenAt: '2026-01-02T00:00:00.000Z', writtenBy: 'agent' as const };
      store.saveParent(parentRecord('p1'));
      store.upsertChild('p1', childRecord('c1'));
      store.putKnowledge(knowledgeEntry('pi:session-c1', { card: card('session-c1'), description, knownAsOf: '2026-01-01T00:00:00.000Z', transcript: { path: '/work/transcript.jsonl', checkedAt: '2026-01-03T00:00:00.000Z', present: true } }));
      store.putKnowledge(knowledgeEntry('pi:session-c2', { card: card('session-c2'), knownAsOf: '2026-06-01T00:00:00.000Z' }));
      store.archiveChild('p1', childRecord('c1', { exitedAt: '2026-01-01T00:00:00.000Z' }), { unreadBrief: false });
      store.removeChild('p1', 'c1');
      store.expireArchived('p1', Date.parse('2026-03-01T00:00:00.000Z'));
      store.removeParent('p1');
      assert.deepEqual(searchKnowledge(store.knowledgeEntries(), ['bellwether']).map((entry) => entry.key), ['pi:session-c1', 'pi:session-c2'], 'the described entry comes first, and the undescribed one is found by its repository rather than hidden');
      assert.deepEqual(searchKnowledge(store.knowledgeEntries(), ['relay']).map((entry) => entry.key), ['pi:session-c1'], 'a term from the paragraph finds it');
      assert.equal(findKnowledge(store.knowledgeEntries(), 'session-c2')?.key, 'pi:session-c2', 'a session id names the entry');
      assert.deepEqual(searchKnowledge(harness.second().knowledgeEntries(), ['kubernetes']), [], 'a second reader of the same home answers the same way');
    },
  },

  // Schedules
  {
    name: 'a job round-trips, changes against the record as it stands, and goes',
    promise: 'groups',
    run(harness) {
      const store = harness.fresh();
      store.putJob(jobRecord('j1'));
      store.putJob(jobRecord('j2', { owner: 'pi-session-other', createdAt: '2026-01-02T00:00:00.000Z' }));
      assert.deepEqual(store.job('j1'), jobRecord('j1'));
      assert.deepEqual(store.jobs().map((job) => job.id), ['j1', 'j2'], 'every job on the machine, oldest first');
      harness.second().updateJob('j1', (job) => ({ ...job, coalesced: 2, hold: { ticks: 3, since: '2026-01-01T00:00:00.000Z', told: true } }));
      const changed = store.updateJob('j1', (job) => ({ ...job, nextDueAt: '2026-01-01T02:00:00.000Z' }));
      assert.equal(changed?.coalesced, 2, 'the change ran against the record a second writer left');
      assert.deepEqual(harness.reopen().job('j1')?.hold, { ticks: 3, since: '2026-01-01T00:00:00.000Z', told: true }, 'and a hold survives the round trip');
      assert.equal(store.updateJob('missing', (job) => job), undefined);
      assert.deepEqual(store.updateJobs(['j1', 'missing', 'j2'], (job) => ({ ...job, coalesced: 7 })).map((job) => job.id), ['j1', 'j2'], 'several jobs change in one call, and a missing one is skipped');
      assert.equal(harness.reopen().job('j2')?.coalesced, 7);
      assert.equal(store.removeJob('j1'), true);
      assert.equal(store.removeJob('j1'), false, 'a second removal finds nothing');
      assert.equal(harness.reopen().job('j1'), undefined);
      assert.deepEqual(store.jobs().map((job) => job.id), ['j2']);
    },
  },
  {
    name: 'a workflow and its journal round-trip, change against the record as it stands, and go together',
    promise: 'ordering',
    run(harness) {
      const store = harness.fresh();
      store.putWorkflow(workflowRecord('w1'));
      store.putWorkflow(workflowRecord('w2', { createdAt: '2026-01-02T00:00:00.000Z' }));
      assert.deepEqual(store.workflow('w1'), workflowRecord('w1'));
      assert.deepEqual(store.workflows().map((record) => record.id), ['w1', 'w2'], 'every workflow on the machine, oldest first');
      harness.second().updateWorkflow('w1', (workflow) => ({ ...workflow, runnerCrashes: [{ at: workflow.createdAt, cause: 'memory' }] }));
      const changed = store.updateWorkflow('w1', (workflow) => ({ ...workflow, workflowState: 'stopping' }));
      assert.equal(changed?.runnerCrashes.length, 1, 'the change ran against the record a second writer left');
      store.appendJournal('w1', dispatchEntry(0));
      store.appendJournal('w1', dispatchEntry(1));
      assert.deepEqual(harness.reopen().journal('w1'), [dispatchEntry(0), dispatchEntry(1)], 'the journal reads back in order');
      assert.throws(() => store.appendJournal('missing', dispatchEntry(0)), /no workflow missing/, 'a journal needs its workflow');
      assert.equal(store.updateWorkflow('missing', (record) => record), undefined);
      assert.equal(store.removeWorkflow('w1'), true);
      assert.equal(store.removeWorkflow('w1'), false, 'a second removal finds nothing');
      assert.deepEqual(harness.reopen().journal('w1'), [], 'the journal went with the record');
      assert.deepEqual(store.workflows().map((record) => record.id), ['w2']);
    },
  },
  {
    name: 'a journal entry written after a call that stopped inside an append is readable',
    promise: 'crash',
    run(harness) {
      const store = harness.fresh();
      store.putWorkflow(workflowRecord('w1'));
      store.appendJournal('w1', dispatchEntry(0));
      const crashing = harness.crashing(0, { tear: true });
      assert.throws(() => crashing.appendJournal('w1', dispatchEntry(1)));
      const next = harness.reopen();
      next.appendJournal('w1', dispatchEntry(2));
      assert.deepEqual(next.journal('w1').map((entry) => entry.place.call), [0, 2], 'the half entry reads as nothing, and the next one stays whole');
    },
  },
  {
    name: 'a job change a crash stopped is the before-state or the after-state',
    promise: 'crash',
    run(harness) {
      for (const tear of [false, true]) {
        const store = harness.fresh();
        store.putJob(jobRecord('j1'));
        const crashing = harness.crashing(0, { tear });
        assert.throws(() => crashing.putJob(jobRecord('j1', { nextDueAt: '2026-01-01T05:00:00.000Z' })));
        const next = harness.reopen();
        assert.equal(next.job('j1')?.nextDueAt, '2026-01-01T01:00:00.000Z', `the record is the one before the call (tear ${tear})`);
        next.putJob(jobRecord('j1', { nextDueAt: '2026-01-01T05:00:00.000Z' }));
        assert.equal(harness.reopen().job('j1')?.nextDueAt, '2026-01-01T05:00:00.000Z', 'the next call commits');
      }
    },
  },
  {
    name: 'a job one reader wrote is what a second reader of the home sees',
    promise: 'visibility',
    run(harness) {
      const store = harness.fresh();
      store.putJob(jobRecord('j1'));
      const second = harness.second();
      assert.equal(second.job('j1')?.name, 'job-j1');
      second.putJob(jobRecord('j1', { state: 'paused' }));
      assert.equal(store.job('j1')?.state, 'paused', 'and the first reader sees the second one\'s write');
      assert.deepEqual(store.jobs().map((job) => job.id), ['j1']);
    },
  },

  // Watches
  {
    name: 'a watch round-trips, changes against the record as it stands, and leaves with its inbox',
    promise: 'groups',
    run(harness) {
      const store = harness.fresh();
      store.putWatch(watchRecord('w1'));
      store.putWatch(watchRecord('w2', { ownerId: 'pi-session-other' }));
      assert.equal(store.watch('w1')?.name, 'watch-w1');
      assert.deepEqual(store.watches('pi-session-owner').map((entry) => entry.id), ['w1'], 'one owner reads only its own watches');
      assert.deepEqual(store.watches().map((entry) => entry.id).sort(), ['w1', 'w2']);
      harness.second().updateWatch('w1', (watch) => ({ ...watch, pluginRestarts: 1 }));
      const changed = store.updateWatch('w1', (watch) => ({ ...watch, watchState: 'running' }));
      assert.equal(changed?.pluginRestarts, 1, 'the change ran against the record a second writer left');
      assert.equal(store.updateWatch('missing', (record) => record), undefined);
      store.appendWatchEvent('w1', watchEvent('e1'), { n: 1 });
      store.appendWatchEvent('w1', watchEvent('e2'), { n: 2 });
      store.markWatchEventRead('w1', 'e1');
      assert.equal(store.removeWatch('w1'), 1, 'the removal says how many unread events went with it');
      assert.equal(store.watch('w1'), undefined);
      assert.equal(store.watchCursor('w1'), undefined, 'the cursor went with the watch');
      assert.deepEqual(store.watchEvents('pi-session-owner'), []);
      assert.equal(store.removeWatch('w1'), undefined, 'a second removal finds nothing');
    },
  },
  {
    name: 'an event and its cursor commit in one call, and a duplicate id adds nothing',
    promise: 'once',
    run(harness) {
      const store = harness.fresh();
      store.putWatch(watchRecord('w1'));
      assert.equal(store.watchCursor('w1'), undefined, 'a new watch has committed no cursor');
      const first = store.appendWatchEvent('w1', watchEvent('e1'), { n: 1 });
      assert.equal(first.duplicate, false);
      assert.equal(first.event?.ownerId, 'pi-session-owner', 'the store stamps the owner');
      assert.equal(first.event?.watchId, 'w1');
      assert.ok(first.event?.committedAt, 'and the commit time');
      assert.deepEqual(store.watchCursor('w1'), { cursor: { n: 1 } });
      const again = store.appendWatchEvent('w1', watchEvent('e1'), { n: 9 });
      assert.equal(again.duplicate, true, 'the id is already in the inbox');
      assert.deepEqual(store.watchCursor('w1'), { cursor: { n: 1 } }, 'a duplicate leaves the cursor where its first copy put it');
      store.appendWatchEvent('w1', null, { n: 3 });
      assert.deepEqual(store.watchCursor('w1'), { cursor: { n: 3 } }, 'a cursor alone moves past what the plugin filtered out');
      store.appendWatchEvent('w1', watchEvent('h1', { origin: 'bellwether', kind: 'health' }));
      assert.deepEqual(store.watchCursor('w1'), { cursor: { n: 3 } }, 'an event without a cursor leaves the committed one');
      store.appendWatchEvent('w1', null, null);
      assert.deepEqual(store.watchCursor('w1'), { cursor: null }, 'a null cursor is a committed value');
      assert.deepEqual(eventIds(harness.second().watchEvents('pi-session-owner')), ['e1', 'h1'], 'a second reader sees both events in commit order');
    },
  },
  {
    name: 'an event with a coalesce key supersedes the unread ones that share it, and a read one stays read',
    promise: 'groups',
    run(harness) {
      const store = harness.fresh();
      store.putWatch(watchRecord('w1'));
      store.appendWatchEvent('w1', watchEvent('c1', { coalesce: 'checks' }), 1);
      store.markWatchEventRead('w1', 'c1');
      store.appendWatchEvent('w1', watchEvent('c2', { coalesce: 'checks' }), 2);
      store.appendWatchEvent('w1', watchEvent('m1'), 3);
      const third = store.appendWatchEvent('w1', watchEvent('c3', { coalesce: 'checks' }), 4);
      assert.deepEqual(third.superseded, ['c2'], 'only the unread event with the key is superseded');
      const all = store.watchEvents('pi-session-owner');
      assert.equal(all.find((entry) => entry.id === 'c2')?.coalescedInto, 'c3');
      assert.equal(all.find((entry) => entry.id === 'c1')?.coalescedInto, undefined, 'the read one keeps its read');
      assert.deepEqual(eventIds(store.watchEvents('pi-session-owner', { unread: true })), ['m1', 'c3']);
      assert.deepEqual(store.watchInboxSize('w1'), { unread: 2, bytes: 20 });
    },
  },
  {
    name: 'a queued and a read mark persist, and only the read one leaves the unread count',
    promise: 'visibility',
    run(harness) {
      const store = harness.fresh();
      store.putWatch(watchRecord('w1'));
      store.putWatch(watchRecord('w2'));
      store.appendWatchEvent('w1', watchEvent('e1'), 1);
      store.appendWatchEvent('w2', watchEvent('f1'), 1);
      assert.equal(store.markWatchEventQueued('w1', 'e1', '2026-01-01T00:00:01.000Z'), true);
      assert.equal(store.watchInboxSize('w1').unread, 1, 'a queued event is still unread');
      assert.equal(store.markWatchEventRead('w1', 'e1', '2026-01-01T00:00:02.000Z'), true);
      assert.equal(store.markWatchEventRead('w1', 'e1'), false, 'a second read changes nothing');
      assert.equal(store.markWatchEventRead('w1', 'missing'), false);
      const reopened = harness.reopen();
      const [event] = reopened.watchEvents('pi-session-owner', { watchId: 'w1' });
      assert.equal(event?.queuedAt, '2026-01-01T00:00:01.000Z');
      assert.equal(event?.readAt, '2026-01-01T00:00:02.000Z');
      assert.deepEqual(eventIds(reopened.watchEvents('pi-session-owner', { unread: true })), ['f1'], 'the owner reads the other watch\'s unread event');
    },
  },
  {
    name: 'an event a crash stopped is neither in the inbox nor in the cursor, and the next commit reads whole',
    promise: 'crash',
    run(harness) {
      for (const tear of [false, true]) {
        const store = harness.fresh();
        store.putWatch(watchRecord('w1'));
        store.appendWatchEvent('w1', watchEvent('e1'), { n: 1 });
        const crashing = harness.crashing(0, { tear });
        assert.throws(() => crashing.appendWatchEvent('w1', watchEvent('e2'), { n: 2 }));
        const next = harness.reopen();
        assert.deepEqual(eventIds(next.watchEvents('pi-session-owner')), ['e1'], `the stopped event is not in the inbox (tear ${tear})`);
        assert.deepEqual(next.watchCursor('w1'), { cursor: { n: 1 } }, 'and the cursor is the one before it, so the plugin sends it again');
        assert.equal(next.appendWatchEvent('w1', watchEvent('e2'), { n: 2 }).duplicate, false, 'the plugin sends it again and it commits');
        assert.deepEqual(eventIds(harness.reopen().watchEvents('pi-session-owner')), ['e1', 'e2'], 'a commit after a torn line reads whole');
        assert.deepEqual(harness.reopen().watchCursor('w1'), { cursor: { n: 2 } });
      }
    },
  },
  {
    name: 'a prune drops what was read a day ago and still refuses its id',
    promise: 'lifecycle',
    run(harness) {
      const store = harness.fresh();
      store.putWatch(watchRecord('w1'));
      store.appendWatchEvent('w1', watchEvent('old', { committedAt: '2026-01-01T00:00:00.000Z' }), 1);
      store.markWatchEventRead('w1', 'old', '2026-01-01T00:00:01.000Z');
      store.appendWatchEvent('w1', watchEvent('kept', { committedAt: '2026-01-01T00:00:00.000Z' }), 2);
      store.pruneWatchEvents('w1', Date.parse('2026-01-03T00:00:00.000Z'));
      assert.deepEqual(eventIds(store.watchEvents('pi-session-owner')), ['kept'], 'the unread event stays, however old');
      assert.deepEqual(store.watchCursor('w1'), { cursor: 2 }, 'the prune keeps the cursor');
      assert.equal(harness.reopen().appendWatchEvent('w1', watchEvent('old'), 3).duplicate, true, 'the id of a pruned event is still refused');
    },
  },

  // Attached plugins
  {
    name: 'an attached plugin round-trips, changes against the record as it stands, and goes',
    promise: 'groups',
    run(harness) {
      const store = harness.fresh();
      const tool = { description: 'Post a card.', schema: { type: 'object' as const, properties: {}, additionalProperties: false } };
      store.putPlugin(attachedPlugin('example-inbox', { declaredTools: { card_post: tool } }));
      store.putPlugin(attachedPlugin('example-other'));
      assert.deepEqual(store.plugins().map((entry) => entry.name), ['example-inbox', 'example-other']);
      assert.deepEqual(store.pluginTools('example-inbox'), { card_post: tool });
      harness.second().updatePlugin('example-inbox', (grant) => ({ ...grant, messageRefusals: 2 }));
      const changed = store.updatePlugin('example-inbox', (grant) => ({ ...grant, connectionState: 'connected' }));
      assert.equal(changed?.messageRefusals, 2, 'the change ran against the record a second writer left');
      assert.equal(store.updatePlugin('example-missing', (grant) => grant), undefined);
      assert.equal(store.removePlugin('example-inbox'), true);
      assert.equal(harness.reopen().plugin('example-inbox'), undefined);
      assert.deepEqual(store.pluginTools('example-inbox'), {});
    },
  },

  // Resume keys
  {
    name: 'a resume key keeps its answer under any text, lists with its own key, and goes',
    promise: 'groups',
    run(harness) {
      const store = harness.fresh();
      const key = 'card example-1/answer example-2: a key with spaces, slashes and more than a file name holds '.repeat(3);
      store.putMeta('resume', key, { outcome: 'resumed', at: '2026-01-01T00:00:00.000Z' });
      assert.deepEqual(harness.reopen().meta('resume', key), { outcome: 'resumed', at: '2026-01-01T00:00:00.000Z' });
      assert.equal(store.meta('resume', 'another key'), undefined);
      assert.deepEqual(store.listMeta('resume').map((entry) => entry.key), [key]);
      assert.equal(store.removeMeta('resume', key), true);
      assert.deepEqual(store.listMeta('resume'), []);
    },
  },

  // Lifecycle
  {
    name: 'check repairs an index a crash left short, and names what it repaired',
    promise: 'lifecycle',
    run(harness) {
      const store = harness.fresh();
      store.saveParent(parentRecord('p1'));
      const crashing = harness.crashing(1);
      assert.throws(() =>
        crashing.archiveChild('p1', childRecord('c1'), { unreadBrief: false }),
      );
      const next = harness.reopen();
      const checked = next.check();
      assert.deepEqual(checked.repaired, ['archive index of p1'], 'the index the crash left short is named');
      assert.deepEqual(archiveIds(next.archived('p1')), ['c1'], 'and the archive it repaired names the child');
      assert.deepEqual(next.check().repaired, [], 'a check on a repaired home repairs nothing');
    },
  },
];

/** Whether a case runs against a backend, and why it does not when it does not. */
export function skipReason(entry: StoreCase, backend: string): string | undefined {
  return entry.unkept?.backend === backend ? entry.unkept.why : undefined;
}
