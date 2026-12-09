// A report from a child whose name an earlier, stopped child also carries.
// The parent's registry keeps the stopped record, and a new spawn may reuse
// its name, so the watcher must offer the report as the live child's: its
// child id and its pane, never the stopped one's.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { Outbox } from '../../src/core/outbox.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { writeReport } from '../../src/core/report.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

function child(id: string, paneId: string, extra: Partial<ChildRecord> = {}): ChildRecord {
  const stamp = new Date().toISOString();
  return { id, name: 'fake-runner', kind: 'pi', harness: 'pi', paneId, host: 'local', startedAt: stamp, lastStatus: 'idle', statusChangedAt: stamp, depth: 1, lastBusyAt: stamp, ...extra };
}

test("a report from a child is offered as that child's, not as a stopped child of the same name", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-report-live-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  const stopped = child('fake-old', 'w1:pOld', { exitedAt: new Date().toISOString() });
  const live = child('fake-new', 'w1:pNew');
  const parent = emptyParent('pi', `report-${Math.random().toString(36).slice(2)}`, home, { children: [stopped, live] });
  saveParent(parent);
  writeReport({ parentId: parent.id, childId: live.id, childName: live.name, paneId: live.paneId, status: 'progress', text: 'halfway there' });

  const fake = await startFakeHerdr();
  const watcher = new Watcher({ client: new HerdrClient({ socketPath: fake.socketPath }), parentId: parent.id, tickMs: 20, screenPollMs: 0, onEntries: () => {} });
  watcher.start();
  try {
    await until('the report', () => Outbox.load(parent.id).pending().some((entry) => entry.event === 'report'));
  } finally {
    watcher.stop();
    await fake.stop();
  }

  const report = Outbox.load(parent.id).pending().find((entry) => entry.event === 'report');
  assert.equal(report?.childId, live.id);
  assert.equal(report?.paneId, live.paneId);
  const record = readParent(parent.id);
  assert.equal(record?.children.find((entry) => entry.id === live.id)?.lastReport?.text, 'halfway there');
  assert.equal(record?.children.find((entry) => entry.id === stopped.id)?.lastReport, undefined);

  if (previous === undefined) delete process.env['BELLWETHER_HOME'];
  else process.env['BELLWETHER_HOME'] = previous;
  fs.rmSync(home, { recursive: true, force: true });
});
