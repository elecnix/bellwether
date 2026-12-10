// The parent's spool read position, against a spool whose text is not plain
// ASCII. The watcher records how far it read, and the prune compares that
// position with the spool's size on disk, so the two must name the same unit
// (issue #477).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { parentFacts, pruneState } from '../../src/core/hygiene.ts';
import { Outbox } from '../../src/core/outbox.ts';
import { registryPath, spoolPath } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { writeReport } from '../../src/core/report.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';

const DAY = 24 * 60 * 60_000;

/** Save a record as written at `updatedAt`, which saveParent would stamp with the real clock. */
function persist(parent: ParentRecord): void {
  const updatedAt = parent.updatedAt;
  saveParent(parent);
  fs.writeFileSync(registryPath(parent.id), `${JSON.stringify({ ...parent, updatedAt }, null, 2)}\n`);
}

function exitedChild(id: string, at: number): ChildRecord {
  const stamp = new Date(at).toISOString();
  return { id, name: id, kind: 'pi', harness: 'pi', paneId: `w1:${id}`, host: 'local', startedAt: stamp, lastStatus: 'idle', statusChangedAt: stamp, depth: 1, lastBusyAt: stamp, exitedAt: stamp };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

async function watch(parentId: string, tickMs = 20): Promise<{ stop: () => Promise<void> }> {
  const fake = await startFakeHerdr();
  const client = new HerdrClient({ socketPath: fake.socketPath });
  const watcher = new Watcher({ client, parentId, tickMs, screenPollMs: 0, onEntries: () => {} });
  watcher.start();
  return {
    stop: async (): Promise<void> => {
      watcher.stop();
      await fake.stop();
    },
  };
}

test('a parent that read a spool with non-ASCII text is quiet enough to prune', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-spool-offset-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  const at = Date.now() - 10 * DAY;
  const parent = emptyParent('pi', `spool-${Math.random().toString(36).slice(2)}`, home, { children: [exitedChild('fake-kid', at)] });
  persist(parent);
  // A report the record lists no child for, so reading it offers nothing to the parent and the prune sees only the spool position.
  writeReport({ parentId: parent.id, childId: 'fake-unknown', childName: 'fake-unknown', status: 'progress', text: 'the café is open ✓' });
  const content = fs.readFileSync(spoolPath(parent.id));
  assert.ok(content.length > content.toString('utf8').length, 'the fixture spool must hold a character outside ASCII');

  const rig = await watch(parent.id);
  try {
    await until('the watcher to record how far it read', () => readParent(parent.id)?.spoolOffset !== undefined);
  } finally {
    await rig.stop();
  }

  const record = readParent(parent.id);
  assert.ok(record);
  assert.equal(parentFacts(record, new Set()).spoolUnread, false, 'the parent read every byte of its spool');
  // The watcher just wrote the record, so put its own quiet period back before the prune reads it.
  persist({ ...record, updatedAt: new Date(at).toISOString() });
  const summary = await pruneState({ connected: new Set(), now: Date.now() });
  assert.equal(summary.parents.removed, 1);
  assert.equal(fs.existsSync(registryPath(parent.id)), false);

  if (previous === undefined) delete process.env['BELLWETHER_HOME'];
  else process.env['BELLWETHER_HOME'] = previous;
  fs.rmSync(home, { recursive: true, force: true });
});

test('a report appended after a non-ASCII one is read once, and the record keeps the position in bytes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-spool-resume-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  const at = Date.now() - 10 * DAY;
  const child = exitedChild('fake-kid', at);
  const parent = emptyParent('pi', `spool-${Math.random().toString(36).slice(2)}`, home, { children: [child] });
  persist(parent);
  writeReport({ parentId: parent.id, childId: child.id, childName: child.name, status: 'progress', text: 'the café is open ✓' });

  const rig = await watch(parent.id);
  try {
    await until('the first report', () => readParent(parent.id)?.children[0]?.lastReport?.text === 'the café is open ✓');
    writeReport({ parentId: parent.id, childId: child.id, childName: child.name, status: 'done', text: 'finished' });
    await until('the second report', () => readParent(parent.id)?.children[0]?.lastReport?.text === 'finished');
    await sleep(100);
  } finally {
    await rig.stop();
  }

  const record = readParent(parent.id);
  assert.ok(record);
  assert.deepEqual(Outbox.load(parent.id).pending().map((entry) => entry.event), ['report', 'report']);
  const content = fs.readFileSync(spoolPath(parent.id));
  assert.deepEqual(record.spoolRead, { bytes: content.length, units: content.toString('utf8').length });

  if (previous === undefined) delete process.env['BELLWETHER_HOME'];
  else process.env['BELLWETHER_HOME'] = previous;
  fs.rmSync(home, { recursive: true, force: true });
});
