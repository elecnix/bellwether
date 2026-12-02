// Tier 1: attached plugins have one writer (docs/design/watch-plugins.md,
// "Owner modules"). The hash of a grant's token, the state of its connection,
// its declared tools and what became of its messages are written only in
// src/core/plugins.ts, through its transitions, and kept by the store. These
// cases fail on a write anywhere else. The typecheck holds the other half:
// AttachedPlugin declares each field readonly.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { PLUGIN_FIELD_NAMES } from '../../src/core/plugins.ts';
import { ownerScanner } from '../fixtures/field-owner.ts';

const OWNER = path.join('src', 'core', 'plugins.ts');

/** Writes of a field of the same name on another kind of object, keyed by file and receiver. */
const NOT_A_PLUGIN: Record<string, string> = {};

const SCANNER = ownerScanner({ owner: OWNER, fields: PLUGIN_FIELD_NAMES, notMine: NOT_A_PLUGIN, literalTypes: ['AttachedPlugin'] });

test('the scan flags each way a module could write an attached plugin field without the owner', () => {
  const rules = (source: string): string[] => SCANNER.scanSource('src/daemon/example.ts', source).map((finding) => finding.rule);
  assert.deepEqual(rules("record.connectionState = 'connected';"), ['write']);
  assert.deepEqual(rules('delete record.connectionPid;'), ['write']);
  assert.deepEqual(rules('Object.assign(record, { declaredTools: {} });'), ['assign']);
  assert.deepEqual(rules("const record: AttachedPlugin = { name, tokenSha256: hash };"), ['literal']);
});

test('no file but src/core/plugins.ts writes an attached plugin field', () => {
  assert.deepEqual(
    SCANNER.scanAll().map((finding) => `${finding.file}:${finding.line} ${finding.rule}: ${finding.text}`),
    [],
    'call a transition in src/core/plugins.ts instead. A field of the same name on another kind of object goes in NOT_A_PLUGIN with the reason.',
  );
});

test('every exemption still names a write the scan would otherwise flag', () => {
  assert.deepEqual(SCANNER.staleExemptions(), [], 'these exemptions no longer name a attached plugin write, so remove them');
});
