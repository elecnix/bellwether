// Tier 1: a job has one writer (docs/design/scheduled-spawns.md, "Repository
// rules the work follows"). The fields that say when a job comes due, what it
// last wrote and which agent it holds are written only in
// src/core/schedules.ts, through its transitions, and kept by the store. These
// cases fail on a write anywhere else. The typecheck holds the other half:
// JobRecord declares each field readonly.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { JOB_FIELD_NAMES } from '../../src/core/schedules.ts';
import { ownerScanner } from '../fixtures/field-owner.ts';

const OWNER = path.join('src', 'core', 'schedules.ts');

/** Writes of a field of the same name on another kind of object, keyed by file and receiver. */
const NOT_A_JOB: Record<string, string> = {
  'src/core/depth.ts mine': 'a depth request on a child record, whose state is the request family\'s (src/core/depth.ts)',
  'src/core/depth.ts request': 'a depth request, not a job',
  'src/core/secrets.ts request': 'a secret request, not a job',
  'src/core/secrets.ts grant': 'a secret grant\'s end, not a job\'s',
  'src/core/topology.ts TopologyChild': 'a type name read for the state of the child it describes',
  'src/core/watch-protocol.ts this': 'the bytes a frame parser has not read yet, not a job\'s pending spawn',
  'src/daemon/relay-links.ts link': 'a relay link\'s state, not a job\'s',
};

const SCANNER = ownerScanner({ owner: OWNER, fields: JOB_FIELD_NAMES, notMine: NOT_A_JOB, literalTypes: ['JobRecord', 'JobTick', 'JobCurrent', 'JobPending', 'JobHistoryEntry'] });

test('the scan flags each way a module could write a job field without the owner', () => {
  const rules = (source: string): string[] => SCANNER.scanSource('src/daemon/example.ts', source).map((finding) => finding.rule);
  assert.deepEqual(rules("record.nextDueAt = '2026-12-05T00:00:00.000Z';"), ['write']);
  assert.deepEqual(rules("record.state = 'paused';"), ['write']);
  assert.deepEqual(rules('delete record.pending;'), ['write']);
  assert.deepEqual(rules("(job as { pending?: unknown }).pending = pending;"), ['write'], 'a cast past readonly');
  assert.deepEqual(rules("Object.assign(job, { coalesced: 2 });"), ['assign']);
  assert.deepEqual(rules("Reflect.set(job, 'history', []);"), ['assign']);
  assert.deepEqual(rules("const record: JobRecord = { ...job, history: [] };"), ['literal']);
  assert.deepEqual(rules("store.putJob({ ...record, coalesced: 3 } as JobRecord);"), ['literal']);
  assert.deepEqual(rules("const next = { ...record, history: [] };"), ['copy']);
});

test('the scan covers the hold a tick leaves and the mark a spawn writes', () => {
  const rules = (source: string): string[] => SCANNER.scanSource('src/core/schedule-tick.ts', source).map((finding) => finding.rule);
  assert.deepEqual(rules("record.hold = { ticks: 1, since: at, told: false };"), ['write'], 'a hold is the owner\'s');
  assert.deepEqual(rules("record.pending = { tick: 2, startedAt: at };"), ['write'], 'so is the mark a spawn writes');
  assert.deepEqual(rules("record.unreadTick = 't-j-1-2';"), ['write'], 'and the id a tick message keeps');
  assert.deepEqual(rules("record.spawnsWithoutReport = 0;"), ['write'], 'and the crash loop\'s count');
});

test('the scan leaves reads and the owner alone', () => {
  const rules = (source: string, file = 'src/daemon/example.ts'): string[] => SCANNER.scanSource(file, source).map((finding) => finding.rule);
  assert.deepEqual(rules("if (record.state === 'active') lines.push(line);"), []);
  assert.deepEqual(rules("record.state = 'paused';", OWNER), []);
});

test('no file but src/core/schedules.ts writes a job field', () => {
  assert.deepEqual(
    SCANNER.scanAll().map((finding) => `${finding.file}:${finding.line} ${finding.rule}: ${finding.text}`),
    [],
    'call a transition in src/core/schedules.ts instead. A field of the same name on another kind of object goes in NOT_A_JOB with the reason.',
  );
});

test('every exemption still names a write the scan would otherwise flag', () => {
  assert.deepEqual(SCANNER.staleExemptions(), [], 'these exemptions no longer name a job write, so remove them');
});
