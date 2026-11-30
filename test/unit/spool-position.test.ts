// The spool read position: a record written before issue #477 names it in
// UTF-16 code units alone, and the position this machine reads must be in
// bytes, because the prune compares it with the spool's size on disk.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { positionBehind, readPosition } from '../../src/core/spool-position.ts';
import type { ParentRecord } from '../../src/core/types.ts';

function home(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-spool-position-'));
}

function record(extra: Partial<ParentRecord> = {}): ParentRecord {
  return { schema: 2, id: 'fake-parent', harness: 'pi', session: 'fake-parent', host: 'local', cwd: '/tmp', depth: 0, children: [], updatedAt: new Date().toISOString(), ...extra };
}

test('the position counts the bytes of the text it covers', () => {
  const text = 'café ✓\n';
  const buffer = Buffer.from(text, 'utf8');
  assert.equal(text.length, 7);
  assert.equal(buffer.length, 10);
  assert.deepEqual(positionBehind(buffer, 7), { bytes: 10, units: 7 });
  assert.deepEqual(positionBehind(buffer, 5), { bytes: 6, units: 5 });
  assert.deepEqual(positionBehind(buffer, 0), { bytes: 0, units: 0 });
});

test('a record from before the fix recovers a byte position from the units it read', () => {
  const root = home();
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = root;
  const text = '{"text":"the café is open ✓"}\n{"text":"done"}\n';
  const file = path.join(root, 'spool.jsonl');
  fs.writeFileSync(file, text);
  assert.equal(record({ spoolOffset: text.length }).spoolOffset, text.length);
  assert.deepEqual(readPosition(file, record({ spoolOffset: text.length })), { bytes: Buffer.byteLength(text), units: text.length });
  assert.deepEqual(readPosition(file, record()), { bytes: 0, units: 0 });
  assert.deepEqual(readPosition(path.join(root, 'absent.jsonl'), record({ spoolOffset: 4 })), { bytes: 0, units: 0 });
  process.env['BELLWETHER_HOME'] = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

test('a pair an older daemon left beside an offset it moved is not trusted', () => {
  const root = home();
  const text = 'éé\n';
  const file = path.join(root, 'spool.jsonl');
  fs.writeFileSync(file, text);
  // The older daemon moved the units forward and knew nothing of the pair this release writes.
  const stale = record({ spoolOffset: text.length, spoolRead: { bytes: 1, units: 1 } });
  assert.deepEqual(readPosition(file, stale), { bytes: Buffer.byteLength(text), units: text.length });
  fs.rmSync(root, { recursive: true, force: true });
});

test('an offset past the end of a spool that shrank reads the whole file', () => {
  const root = home();
  const file = path.join(root, 'spool.jsonl');
  fs.writeFileSync(file, 'é');
  assert.deepEqual(readPosition(file, record({ spoolOffset: 40 })), { bytes: 2, units: 1 });
  fs.rmSync(root, { recursive: true, force: true });
});
