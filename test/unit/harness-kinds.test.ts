// Tier 1, issue #712: src/core/harnesses/kinds.ts is the only declaration of
// a harness's kind, record name, label and first release. An adapter reads the
// kinds from there without loading the entries, so the two lists must never
// drift apart, and no entry may declare those four fields again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { descriptors } from '../../src/core/harnesses/kinds.ts';
import { harnesses } from '../../src/core/harnesses/index.ts';

const harnessDir = path.resolve(import.meta.dirname, '../../src/core/harnesses');

test('every descriptor has exactly one entry and every entry exactly one descriptor, in the same order', () => {
  assert.deepEqual(harnesses().map((entry) => entry.kind), descriptors().map((descriptor) => descriptor.kind));
  for (const descriptor of descriptors()) {
    const entries = harnesses().filter((entry) => entry.kind === descriptor.kind);
    assert.equal(entries.length, 1, `${descriptor.kind} has ${entries.length} entries`);
    const entry = entries[0]!;
    assert.deepEqual({ kind: entry.kind, harness: entry.harness, label: entry.label, since: entry.since }, { kind: descriptor.kind, harness: descriptor.harness, label: descriptor.label, since: descriptor.since });
  }
});

test('an entry takes its kind, record name, label and first release from its descriptor and declares none of them', () => {
  const entryFiles = fs.readdirSync(harnessDir).filter((name) => name.endsWith('.ts') && !['index.ts', 'kinds.ts', 'types.ts', 'shared.ts'].includes(name) && !name.endsWith('-store.ts'));
  assert.ok(entryFiles.length >= descriptors().length);
  for (const name of entryFiles) {
    const text = fs.readFileSync(path.join(harnessDir, name), 'utf8');
    const entry = /export const \w+: HarnessEntry = \{\n([\s\S]*?)\n\};/.exec(text);
    assert.ok(entry, `${name} declares no HarnessEntry`);
    assert.match(entry[1]!, /^ {2}\.\.\.[A-Z]+,$/m, `${name} does not spread its descriptor`);
    for (const field of ['kind', 'harness', 'label', 'since']) {
      assert.doesNotMatch(entry[1]!, new RegExp(`^ {2}${field}:`, 'm'), `${name} declares ${field} itself, beside its descriptor`);
    }
  }
});
