// Tier 1: watches have one writer (docs/design/watch-plugins.md, "One owner
// module"). The fields that say where a watch stands and what became of each
// event in its inbox are written only in src/core/watches.ts, through its
// transitions, and kept by the store. These cases fail on a write anywhere
// else. The typecheck holds the other half: WatchRecord and WatchEvent declare
// each field readonly.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { WATCH_FIELD_NAMES } from '../../src/core/watches.ts';
import { ownerScanner } from '../fixtures/field-owner.ts';

const OWNER = path.join('src', 'core', 'watches.ts');

/** Writes of a field of the same name on another kind of object, keyed by file and receiver. */
const NOT_A_WATCH: Record<string, string> = {};

const SCANNER = ownerScanner({ owner: OWNER, fields: WATCH_FIELD_NAMES, notMine: NOT_A_WATCH, literalTypes: ['WatchRecord', 'WatchEvent'] });

test('the scan flags each way a module could write a watch field without the owner', () => {
  const rules = (source: string): string[] => SCANNER.scanSource('src/daemon/example.ts', source).map((finding) => finding.rule);
  assert.deepEqual(rules("record.watchState = 'running';"), ['write']);
  assert.deepEqual(rules('delete record.watchStateReason;'), ['write']);
  assert.deepEqual(rules('(event as { queuedAt?: string }).queuedAt = at;'), ['write'], 'a cast past readonly');
  assert.deepEqual(rules('Object.assign(record, { pluginRestarts: 2 });'), ['assign']);
  assert.deepEqual(rules("const record: WatchRecord = { id, watchState: 'running' };"), ['literal']);
  assert.deepEqual(rules("store.putWatch({ ...record, watchState: 'running' } as WatchRecord);"), ['literal']);
});

test('the scan leaves reads and the owner alone', () => {
  const rules = (source: string, file = 'src/daemon/example.ts'): string[] => SCANNER.scanSource(file, source).map((finding) => finding.rule);
  assert.deepEqual(rules("if (record.watchState === 'failing') lines.push(line);"), []);
  assert.deepEqual(rules("record.watchState = 'running';", OWNER), []);
});

test('no file but src/core/watches.ts writes a watch field', () => {
  assert.deepEqual(
    SCANNER.scanAll().map((finding) => `${finding.file}:${finding.line} ${finding.rule}: ${finding.text}`),
    [],
    'call a transition in src/core/watches.ts instead. A field of the same name on another kind of object goes in NOT_A_WATCH with the reason.',
  );
});

test('every exemption still names a write the scan would otherwise flag', () => {
  assert.deepEqual(SCANNER.staleExemptions(), [], 'these exemptions no longer name a watch write, so remove them');
});
