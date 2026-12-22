// Tier 1: two records of one parent for one session in one pane become one
// (src/core/duplicates.ts), and two parents that hold one pane still disagree.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { authorityLines } from '../../src/core/authority.ts';
import { joinDuplicates } from '../../src/core/duplicates.ts';
import { bellwetherHome, promptPath } from '../../src/core/paths.ts';
import { claimantOf } from '../../src/core/pane-claims.ts';
import { emptyParent, listParents, readParent, saveParent } from '../../src/core/registry.ts';
import { store } from '../../src/core/store/index.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { isolate } from '../fixtures/isolated.ts';

const PANE = 'w9P:p2';
const SESSION = '3f1c2a9e-0000-4000-8000-000000000001';

/** The older record: spawned on 12-13, and restarted at 03:54 into the pane the newer one holds. */
function older(extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = '2026-12-13T09:00:00.000Z';
  return { id: 'c-older', name: 'triage', kind: 'claude', harness: 'claude-code', paneId: PANE, host: 'local', origin: 'spawn', startedAt: at, restartedAt: '2026-12-21T03:54:00.000Z', launchedAt: '2026-12-21T03:54:00.000Z', lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: SESSION }, ...extra };
}

/** The newer record: adopted that night, and back in its pane two seconds after the older one's restart. */
function newer(extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = '2026-12-21T03:37:00.000Z';
  return { ...older(), id: 'c-newer', origin: 'adopt', startedAt: at, resumedAt: '2026-12-21T03:54:02.000Z', restartedAt: undefined, launchedAt: undefined, ...extra };
}

function parentWith(session: string, ...children: ChildRecord[]): string {
  return saveParent({ ...emptyParent('pi', session, '/work', { host: 'local' }), children }).id;
}

const failures = (): string[] => authorityLines(listParents(), []).filter((line) => line.startsWith('fail'));

test('the pair a restart after an adoption left becomes one record, and doctor\'s authority check passes', (t) => {
  isolate(t, 'bellwether-duplicates-');
  const id = parentWith('p', newer(), older());
  assert.equal(failures().length, 1);
  assert.throws(() => claimantOf(PANE), /held by two sources of authority/);
  const lines: string[] = [];
  assert.equal(joinDuplicates((line) => lines.push(line)), 1);
  assert.deepEqual(readParent(id)?.children.map((child) => child.id), ['c-older'], 'the running harness carries the id of the last launch');
  assert.deepEqual(failures(), []);
  assert.deepEqual(claimantOf(PANE), { where: 'here', parentId: id, childId: 'c-older', name: 'triage' });
  assert.match(lines.join('\n'), /child c-newer \(triage\) joined child c-older/);
  assert.equal(joinDuplicates(), 0, 'a second start finds nothing');
});

test('the record whose id the last launch gave the harness stays, and with no launch the older one does', (t) => {
  isolate(t, 'bellwether-duplicates-');
  const relaunched = parentWith('p1', older(), newer({ restartedAt: '2026-12-21T05:00:00.000Z' }));
  const adopted = parentWith('p2', newer({ paneId: 'w1:p7' }), older({ paneId: 'w1:p7', origin: 'adopt', launchedAt: undefined, restartedAt: undefined }));
  assert.equal(joinDuplicates(), 2);
  assert.deepEqual(readParent(relaunched)?.children.map((child) => child.id), ['c-newer']);
  assert.deepEqual(readParent(adopted)?.children.map((child) => child.id), ['c-older']);
});

test('unread messages, briefs, events and reports of the record that goes reach the one that stays', (t) => {
  isolate(t, 'bellwether-duplicates-');
  const at = '2026-12-21T03:50:00.000Z';
  fs.mkdirSync(path.dirname(promptPath('c-older')), { recursive: true });
  fs.writeFileSync(promptPath('c-older'), 'first task');
  fs.writeFileSync(promptPath('c-newer', 2), 'second task');
  const many = Array.from({ length: 20 }, (_, n) => ({ id: `m-${n}`, at: `2026-12-21T04:00:${String(n).padStart(2, '0')}.000Z`, path: 'session' as const, preview: 'x', via: 'channel', readAt: at }));
  const id = parentWith('p',
    older({ messages: many, briefs: [{ n: 1, file: promptPath('c-older'), at: '2026-12-13T09:00:00.000Z' }] }),
    newer({ name: 'triage-2', messages: [{ id: 'm-held', at, path: 'session', preview: 'go', text: 'go', from: 'parent', held: 'not connected', brief: 2 }], briefs: [{ n: 2, file: promptPath('c-newer', 2), at }] }));
  const event = store().offerOutbox(id, { childId: 'c-newer', name: 'triage-2', kind: 'claude', paneId: PANE, event: 'report', text: 'unread', at }).entry;
  store().appendReport({ parentId: id, childId: 'c-newer', childName: 'triage-2', status: 'done', text: 'finished' });

  assert.equal(joinDuplicates(), 1);

  const child = readParent(id)?.children[0] as ChildRecord;
  assert.deepEqual(child.briefs?.map((brief) => [brief.n, brief.file]), [[1, promptPath('c-older')], [2, promptPath('c-older', 2)]]);
  assert.equal(fs.readFileSync(promptPath('c-older', 2), 'utf8'), 'second task');
  const held = child.messages?.find((message) => message.id === 'm-held');
  assert.equal(held?.text, 'go', 'an unread message stays past the bound on kept messages');
  assert.equal(held?.brief, 2);
  assert.deepEqual(store().outbox(id).map((entry) => [entry.receipt, entry.childId, entry.read]), [[event.receipt, 'c-older', false]]);
  const reports = store().reportsSince(id, store().reportCursor(id))?.reports ?? [];
  assert.deepEqual(reports.filter((report) => report.childId === 'c-older').map((report) => report.text), ['finished']);
});

test('two parents that hold one pane, and records that differ in pane, session or life, stay as they are', (t) => {
  isolate(t, 'bellwether-duplicates-');
  parentWith('p1', older());
  parentWith('p2', newer());
  parentWith('p3', older({ paneId: 'w1:p1' }), newer({ paneId: 'w1:p2' }));
  parentWith('p4', older({ paneId: 'w1:p3', exitedAt: '2026-12-20T00:00:00.000Z' }), newer({ paneId: 'w1:p3' }));
  parentWith('p5', older({ paneId: 'w1:p4' }), newer({ paneId: 'w1:p4', session: { kind: 'id', value: 'another' } }));
  const before = listParents().map((parent) => parent.children);
  assert.equal(joinDuplicates(), 0);
  assert.deepEqual(listParents().map((parent) => parent.children), before);
  assert.equal(failures().length, 2, 'the two parents, and the two sessions in one pane, are still refused');
});

test('a pair with an act in progress waits, and the log says why', (t) => {
  isolate(t, 'bellwether-duplicates-');
  const id = parentWith('p', older(), newer({ retireRequestedAt: '2026-12-21T04:00:00.000Z' }));
  const lines: string[] = [];
  assert.equal(joinDuplicates((line) => lines.push(line)), 0);
  assert.equal(readParent(id)?.children.length, 2);
  assert.match(lines.join('\n'), /c-newer was not joined into child c-older .*waits on its retirement/);
});

test('a daemon joins the pairs on disk at its start', async (t) => {
  isolate(t, 'bellwether-duplicates-');
  const id = parentWith('p', older(), newer());
  const home = bellwetherHome();
  const daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), home, pruneEveryMs: false });
  t.after(() => daemon.close());
  assert.deepEqual(readParent(id)?.children.map((child) => child.id), ['c-older']);
});
