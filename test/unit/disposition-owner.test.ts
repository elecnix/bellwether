// Tier 1: the disposition family has one writer. What a retirement does with
// the children its session holds is one field, `childrenDisposition`, and a
// record may only carry it through the module that decides and applies it.
// These cases fail on a write or a copy anywhere else.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { DISPOSITION_FIELDS } from '../../src/core/disposition.ts';
import { ownerScanner } from '../fixtures/field-owner.ts';

const OWNER = path.join('src', 'core', 'disposition.ts');

/** Fields of the same name on objects that are not child records. */
const NOT_A_CHILD: Record<string, string> = {};

const SCANNER = ownerScanner({ owner: OWNER, fields: DISPOSITION_FIELDS, notMine: NOT_A_CHILD, literalTypes: ['ChildRecord'] });

test('the scan flags each way a module could write a disposition without the owner', () => {
  const rules = (source: string): string[] => SCANNER.scanSource('src/core/example.ts', source).map((finding) => finding.rule);
  assert.deepEqual(rules("entry.childrenDisposition = { kind: 'freed' };"), ['write']);
  assert.deepEqual(rules('delete entry.childrenDisposition;'), ['write']);
  assert.deepEqual(rules("Object.assign(entry, { childrenDisposition: { kind: 'freed' } });"), ['assign']);
  assert.deepEqual(rules("upsertChild(id, { ...child, childrenDisposition: undefined });"), ['copy']);
  assert.deepEqual(rules("const child: ChildRecord = { id, name, childrenDisposition: undefined };"), ['literal']);
});

test('the scan leaves reads and the owner alone', () => {
  const rules = (source: string, file = 'src/core/example.ts'): string[] => SCANNER.scanSource(file, source).map((finding) => finding.rule);
  assert.deepEqual(rules('const disposed = child.childrenDisposition;'), []);
  assert.deepEqual(rules('if (child.childrenDisposition) return;'), []);
  assert.deepEqual(rules("entry.childrenDisposition = { kind: 'freed' };", OWNER), []);
});

test('no file but src/core/disposition.ts writes a disposition', () => {
  assert.deepEqual(
    SCANNER.scanAll().map((finding) => `${finding.file}:${finding.line} ${finding.rule}: ${finding.text}`),
    [],
    'a retirement disposes of its children through src/core/disposition.ts, which decides the plan and applies it',
  );
});
