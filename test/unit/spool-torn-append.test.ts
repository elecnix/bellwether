// A spool append that stops partway leaves half a line. The next report starts
// a line of its own, and the reader names what the half line held, so a person
// can find the report that never reached the parent (issue #485).
import assert from 'node:assert/strict';
import test from 'node:test';
import { parentRecord } from '../../src/core/store/conformance.ts';
import { unreadableSpoolLine } from '../../src/core/report.ts';
import { FilesHarness } from '../fixtures/store-harness.ts';

const EMPTY = { bytes: 0, units: 0 };

test('a half line an append left is reported with its place in the spool and the child it names', () => {
  const harness = new FilesHarness();
  try {
    const store = harness.fresh();
    store.saveParent(parentRecord('p1'));
    assert.throws(() => harness.crashing(0, { tear: true }).appendReport({ parentId: 'p1', childId: 'c1', childName: 'child-c1', status: 'done', text: 'the lost report '.repeat(20), receipt: 'r-lost', seq: 1 }));
    const next = harness.reopen();
    next.appendReport({ parentId: 'p1', childId: 'c2', childName: 'child-c2', status: 'progress', text: 'the next report', receipt: 'r-next', seq: 2 });
    const read = next.reportsSince('p1', EMPTY);
    assert.deepEqual(read?.reports.map((entry) => entry.text), ['the next report'], 'the next report reads back on a line of its own');
    assert.equal(read?.unreadable.length, 1, 'the half line is the one unreadable line');
    const [line] = read?.unreadable ?? [];
    assert.equal(line?.offset, 0, 'it starts where the spool starts');
    assert.ok((line?.length ?? 0) > 0, 'it has the bytes the append wrote');
    assert.equal(line?.childId, 'c1');
    assert.equal(line?.childName, 'child-c1');
    assert.equal(line?.status, 'done');
    assert.equal(read?.cursor.bytes, (line?.length ?? 0) + 1 + Buffer.byteLength(`${JSON.stringify(read?.reports[0])}\n`), 'the cursor passes both lines');
  } finally {
    harness.cleanup();
  }
});

test('a byte range counts bytes, so a half line after a report with accents starts where the bytes say', () => {
  const harness = new FilesHarness();
  try {
    const store = harness.fresh();
    store.saveParent(parentRecord('p1'));
    const first = store.appendReport({ parentId: 'p1', childId: 'c1', childName: 'child-c1', status: 'progress', text: 'déjà lu', seq: 1 }).report;
    assert.throws(() => harness.crashing(0, { tear: true }).appendReport({ parentId: 'p1', childId: 'c2', childName: 'child-c2', status: 'done', text: 'lost', seq: 2 }));
    const read = harness.reopen().reportsSince('p1', EMPTY);
    assert.equal(read?.unreadable[0]?.offset, Buffer.byteLength(`${JSON.stringify(first)}\n`));
    assert.equal(read?.unreadable[0]?.childId, 'c2');
  } finally {
    harness.cleanup();
  }
});

test('the log line for an unreadable spool line gives the file, the bytes and what the line still names', () => {
  const text = unreadableSpoolLine('/home/x/.bellwether/spool/p1.jsonl', { offset: 120, length: 64, childId: 'c1', childName: 'child-c1', status: 'done', receipt: 'r1' });
  assert.match(text, /spool\/p1\.jsonl/);
  assert.match(text, /bytes 120 to 184/);
  assert.match(text, /child c1 \(child-c1\)/);
  assert.match(text, /status done/);
  assert.match(text, /receipt r1/);
  const bare = unreadableSpoolLine('/s/p1.jsonl', { offset: 0, length: 3 });
  assert.match(bare, /names no child/);
});
