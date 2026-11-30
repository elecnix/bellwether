// Tier 2: a parent record that spawned a fleet. The prune moves each exited
// child into the parent's archive once nothing waits on it, the record keeps
// the live child alone, and a resume by name still finds an archived one
// (issue #447).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { archivedRecord, exitedIndex } from '../../src/core/exited.ts';
import { describeState, readLastPrune } from '../../src/core/hygiene.ts';
import { promptPath, registryPath } from '../../src/core/paths.ts';
import { emptyParent, listParents, readParent, saveParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import { resumableChild } from '../../src/core/resume.ts';
import { statusChanged } from '../../src/core/turn.ts';
import type { ChildRecord } from '../../src/core/types.ts';

const HOUR = 60 * 60_000;

const recordingFactory: ServiceFactory = (parent, id) => {
  if (!readParent(id)) saveParent(emptyParent(parent.harness, parent.session, parent.cwd, { host: parent.host, depth: parent.depth }));
  const service: ParentService = { tool: async () => 'ok', markRead: () => {}, onEvents: () => {}, pending: () => [], watchPane: () => () => {}, stop: () => {} };
  return service;
};

function child(id: string, exitedAt?: string): ChildRecord {
  const at = exitedAt ?? new Date(Date.now() - HOUR).toISOString();
  return { id, name: id, kind: 'pi', harness: 'pi', paneId: `w1:${id}`, host: 'local', cwd: '/tmp', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: `session-${id}` }, ...(exitedAt ? { exitedAt } : {}) };
}

async function until(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('the condition never became true');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a record that spawned forty children keeps its live one, and the exited ones wait in its archive', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-shrink-'));
  const previousHome = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = root;
  let clock = Date.now();
  const daemon = await startDaemon({ socketPath: path.join(root, 'daemon.sock'), home: root, factory: recordingFactory, idleCheckMs: 10, idleMs: 60 * 60_000, pruneEveryMs: 1, pruneDelayMs: 0, now: () => clock });
  try {
    // The clock stands still, so a prune that runs before the record exists would hold every later one back. Let it run once first, then move the clock on after the record is written.
    await until(() => readLastPrune() !== undefined);
    const client = await DaemonClient.connect({ harness: 'pi', session: 'fleet', cwd: '/tmp', host: 'machine', depth: 0, herdrSocket: '/tmp/herdr.sock' }, { home: root, spawn: false });
    const id = client.parentId;
    const exitedAt = new Date(clock - 2 * HOUR).toISOString();
    upsertChild(id, child('fake-live'));
    for (let index = 0; index < 40; index += 1) {
      const name = `fake-exited-${index}`;
      upsertChild(id, child(name, exitedAt));
      fs.mkdirSync(path.dirname(promptPath(name)), { recursive: true });
      fs.writeFileSync(promptPath(name), 'the task');
    }
    clock += 1000;
    const before = fs.statSync(registryPath(id)).size;
    // What one update of the live child costs while the record holds forty dead entries.
    const started = performance.now();
    for (let index = 0; index < 20; index += 1) updateChild(id, 'fake-live', (entry) => statusChanged(entry, new Date(clock + index).toISOString()));
    const beforeMs = performance.now() - started;

    await until(() => readParent(id)?.children.length === 1);
    assert.deepEqual(readParent(id)?.children.map((entry) => entry.id), ['fake-live'], 'only the child that runs stays');
    const after = fs.statSync(registryPath(id)).size;
    assert.ok(after < before / 4, `the record fell from ${before} to ${after} bytes`);
    assert.equal(exitedIndex(id).length, 40, 'every exited child waits in the archive');

    const startedAfter = performance.now();
    for (let index = 0; index < 20; index += 1) updateChild(id, 'fake-live', (entry) => statusChanged(entry, new Date(clock + 1000 + index).toISOString()));
    const afterMs = performance.now() - startedAfter;
    assert.ok(afterMs < beforeMs, `twenty updates took ${beforeMs.toFixed(1)} ms with the dead entries and ${afterMs.toFixed(1)} ms without`);

    // The promise is kept: a resume by name finds the child and puts its record back under the same id.
    const found = resumableChild(readParent(id)!, 'fake-exited-7');
    assert.equal(found?.id, 'fake-exited-7');
    assert.equal(found?.session?.value, 'session-fake-exited-7', 'with the session a resume reopens');
    assert.equal(exitedIndex(id).length, 39, 'and the archive lets it go');

    // The briefs of archived children stay for their resume, and an MCP configuration did not exist to keep.
    assert.equal(fs.existsSync(promptPath('fake-exited-8')), true);
    assert.equal(readLastPrune()?.archived?.removed, 0, 'nothing has outlived the week yet');
    const lines = describeState({ connected: new Set([id]), now: clock });
    assert.ok(lines.some((line) => /39 archived children/.test(line)), lines.join('\n'));
    await client.close();
  } finally {
    await daemon.close();
    if (previousHome === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a record whose last archived child went leaves after its childless hour, as it did before the archive', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-shrink-'));
  const previousHome = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = root;
  let clock = Date.now();
  const daemon = await startDaemon({ socketPath: path.join(root, 'daemon.sock'), home: root, factory: recordingFactory, idleCheckMs: 10, idleMs: 60 * 60_000, pruneEveryMs: 1, pruneDelayMs: 0, now: () => clock });
  try {
    await until(() => readLastPrune() !== undefined);
    const client = await DaemonClient.connect({ harness: 'pi', session: 'short-lived', cwd: '/tmp', host: 'machine', depth: 0, herdrSocket: '/tmp/herdr.sock' }, { home: root, spawn: false });
    const id = client.parentId;
    upsertChild(id, child('fake-gone', new Date(clock - 2 * HOUR).toISOString()));
    clock += 1000;
    await client.close();
    await until(() => exitedIndex(id).length === 1, 10_000);
    assert.deepEqual(readParent(id)?.children, []);

    // A week and an hour on, the archived child goes, and the record follows an hour later.
    clock += 7 * 24 * HOUR + HOUR;
    await until(() => exitedIndex(id).length === 0, 10_000);
    assert.equal(readParent(id), undefined, 'the record went with its last archived child');
    assert.ok(listParents().every((record) => record.id !== id));
  } finally {
    await daemon.close();
    if (previousHome === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
