// Tier 1: reading the registry costs what changed, not what is on disk
// (issue #448). `listParents` parses every record on each call, and the
// daemon and the tools call it on many paths, so one unchanged home should be
// parsed once and read again from what the parse kept. A record that changes,
// by a save here or by a write from another process, is parsed again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registryPath } from '../../src/core/paths.ts';
import { emptyParent, listParents, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord } from '../../src/core/types.ts';

function scratch(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-registry-cache-'));
  process.env['BELLWETHER_HOME'] = root;
  return root;
}

function child(id: string): ChildRecord {
  const at = new Date(0).toISOString();
  return { id, name: id, kind: 'pi', harness: 'pi', paneId: `w1:${id}`, host: 'local', startedAt: at, lastStatus: 'unknown', statusChangedAt: at, lastBusyAt: at, depth: 1 };
}

/** How many JSON documents a block of code parses, with JSON.parse counting every call. */
function parsedBy<T>(work: () => T): { value: T; parses: number } {
  const original = JSON.parse;
  let parses = 0;
  JSON.parse = ((text: string, reviver?: (key: string, value: unknown) => unknown) => {
    parses += 1;
    return reviver === undefined ? original(text) : original(text, reviver);
  }) as typeof JSON.parse;
  try {
    return { value: work(), parses };
  } finally {
    JSON.parse = original;
  }
}

test('a second read of an unchanged home parses nothing again', () => {
  scratch();
  for (let index = 0; index < 6; index += 1) {
    const parent = emptyParent('pi', `session-${index}`, '/work');
    saveParent(parent);
    for (let childIndex = 0; childIndex < 4; childIndex += 1) upsertChild(parent.id, child(`c-${index}-${childIndex}`));
  }
  const cold = parsedBy(() => listParents());
  assert.equal(cold.value.length, 6);
  assert.ok(cold.parses >= 6, `the cold read parsed ${cold.parses} documents`);
  const warm = parsedBy(() => listParents());
  assert.deepEqual(warm.value.map((record) => record.id).sort(), cold.value.map((record) => record.id).sort(), 'the warm read answers the same records');
  assert.equal(warm.parses, 0, 'the warm read parses nothing, because no file changed');
});

test('a save here and a write from another process are both read as they are now', () => {
  scratch();
  const parent = saveParent(emptyParent('pi', 'session-live', '/work'));
  assert.equal(readParent(parent.id)?.children.length, 0);
  parsedBy(() => readParent(parent.id));
  upsertChild(parent.id, child('c-1'));
  assert.deepEqual(readParent(parent.id)?.children.map((entry) => entry.id), ['c-1'], 'a save through this process shows at the next read');
  // Another process, such as a daemon of an older release on the same home, writes the file behind this reader's back.
  const file = registryPath(parent.id);
  const written = JSON.parse(fs.readFileSync(file, 'utf8')) as { children: ChildRecord[]; updatedAt: string };
  written.children.push(child('c-2'));
  written.updatedAt = new Date(Date.now() + 1000).toISOString();
  fs.writeFileSync(file, `${JSON.stringify(written, null, 2)}\n`);
  assert.deepEqual(readParent(parent.id)?.children.map((entry) => entry.id).sort(), ['c-1', 'c-2'], 'a write from outside shows at the next read');
});

test('the records a reader gets are its own, so a change it makes but does not save reaches no one else', () => {
  scratch();
  const parent = saveParent(emptyParent('pi', 'session-own', '/work'));
  upsertChild(parent.id, child('c-1'));
  const first = readParent(parent.id) as { children: ChildRecord[] };
  first.children.push(child('c-dry-run'));
  const again = readParent(parent.id);
  assert.deepEqual(again?.children.map((entry) => entry.id), ['c-1'], 'the unsaved change stayed with the reader that made it');
});
