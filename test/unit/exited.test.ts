// The archive of exited children (issue #447). A child leaves its parent's
// record after a grace, and its whole record waits under the parent's own
// directory so a resume by name still finds it for a week. Each case runs in a
// scratch home of its own.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { childLockPath, withChildLock } from '../../src/core/child-lock.ts';
import { ARCHIVED_CHILD_HORIZON_MS, archivedByAgentName, archivedExpired, archivedRecord, archiveChild, exitedIndex, expireArchived, findArchived, forgetArchived } from '../../src/core/exited.ts';
import { archivedChildPath, exitedDir, exitedIndexPath } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { resumableChild } from '../../src/core/resume.ts';
import type { ChildRecord } from '../../src/core/types.ts';

const NOW = Date.parse('2026-11-30T12:00:00Z');
const HOUR = 60 * 60_000;

function scratch(): void {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-exited-'));
}

function child(id: string, extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = new Date(NOW - 2 * HOUR).toISOString();
  return { id, name: `name-${id}`, kind: 'pi', harness: 'pi', paneId: `w1:${id}`, host: 'local', cwd: '/work', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, exitedAt: at, session: { kind: 'id', value: `pi-session-${id}` }, briefs: [{ n: 1, file: `/tmp/${id}.md`, at }], ...extra };
}

function parent(session: string): string {
  const record = emptyParent('pi', session, '/work');
  saveParent(record);
  return record.id;
}

test('an archived child is out of the record, in the index, and found again by id, name, session or the name it gave itself', () => {
  scratch();
  const id = parent('parent-1');
  const exited = child('c-1', { agentName: 'itself' });
  archiveChild(id, exited, { unreadBrief: true });

  const index = exitedIndex(id);
  assert.equal(index.length, 1);
  assert.deepEqual(
    { id: index[0]?.id, name: index[0]?.name, host: index[0]?.host, cwd: index[0]?.cwd, session: index[0]?.session?.value, unreadBrief: index[0]?.unreadBrief },
    { id: 'c-1', name: 'name-c-1', host: 'local', cwd: '/work', session: 'pi-session-c-1', unreadBrief: true },
  );
  assert.equal(findArchived(id, 'c-1')?.id, 'c-1');
  assert.equal(findArchived(id, 'name-c-1')?.id, 'c-1');
  assert.equal(findArchived(id, 'w1:c-1')?.id, 'c-1');
  assert.equal(findArchived(id, 'pi-session-c-1')?.id, 'c-1');
  assert.deepEqual(archivedByAgentName(id, 'itself').map((entry) => entry.id), ['c-1']);
  assert.equal(findArchived(id, 'nobody'), undefined);
});

test('the archive keeps the whole record, so a resume has its briefs, route and worktree claim', () => {
  scratch();
  const id = parent('parent-2');
  const exited = child('c-2', { ownsWorktree: true, route: { name: 'example-router', tier: 'example-tier' }, briefs: [{ n: 1, file: '/tmp/c-2.md', at: new Date(NOW - 3 * HOUR).toISOString() }] });
  archiveChild(id, exited, { unreadBrief: true });
  const kept = archivedRecord(id, 'c-2');
  assert.deepEqual(kept?.briefs, exited.briefs);
  assert.equal(kept?.route?.name, 'example-router');
  assert.equal(kept?.ownsWorktree, true);
});

test('a resume by name puts an archived child back in the record, under the same id, and the archive lets it go', () => {
  scratch();
  const id = parent('parent-3');
  archiveChild(id, child('c-3'), { unreadBrief: false });
  const stored = readParent(id);
  assert.deepEqual(stored?.children, [], 'the record holds no exited child');

  const found = resumableChild(stored!, 'name-c-3');
  assert.equal(found?.id, 'c-3');
  assert.equal(fs.existsSync(archivedChildPath(id, 'c-3')), false, 'the archive entry went with it');
  assert.deepEqual(exitedIndex(id), []);
  // Under the lock the resume takes, the record now holds the child, so the resume that follows finds it there.
  const again = resumableChild(stored!, 'c-3');
  assert.equal(again?.id, 'c-3', 'the child is back in the record');
  assert.deepEqual(readParent(id)?.children.map((entry) => entry.id), ['c-3'], 'and in the saved record');
  assert.equal(again?.exitedAt, child('c-3').exitedAt, 'still the exited child its session can resume');
});

test('an archive entry goes once its week has passed, and the index says so', () => {
  scratch();
  const id = parent('parent-4');
  // An entry the prune wrote a week and an hour ago, as it lies on disk now.
  const old = child('old');
  const archivedAt = new Date(NOW - ARCHIVED_CHILD_HORIZON_MS - HOUR).toISOString();
  fs.mkdirSync(exitedDir(id), { recursive: true, mode: 0o700 });
  fs.writeFileSync(archivedChildPath(id, 'old'), `${JSON.stringify({ entry: { id: 'old', name: 'name-old', kind: 'pi', host: 'local', cwd: '/work', exitedAt: old.exitedAt, archivedAt }, child: old })}\n`);
  fs.writeFileSync(exitedIndexPath(id), `${JSON.stringify({ entries: [{ id: 'old', name: 'name-old', kind: 'pi', host: 'local', cwd: '/work', exitedAt: old.exitedAt, archivedAt }] })}\n`);
  archiveChild(id, child('young'), { unreadBrief: false });
  assert.equal(archivedExpired({ exitedAt: new Date(NOW - ARCHIVED_CHILD_HORIZON_MS - HOUR).toISOString(), archivedAt: new Date(NOW - ARCHIVED_CHILD_HORIZON_MS - HOUR).toISOString() }, NOW), true);
  assert.deepEqual(expireArchived(id, NOW), ['old']);
  assert.deepEqual(exitedIndex(id).map((entry) => entry.id), ['young']);
  assert.equal(fs.existsSync(archivedChildPath(id, 'old')), false);
  assert.equal(fs.existsSync(archivedChildPath(id, 'young')), true);
});

test('an index that is missing or behind is rebuilt from the entries, so it never hides a child', () => {
  scratch();
  const id = parent('parent-5');
  archiveChild(id, child('c-5'), { unreadBrief: false });
  fs.rmSync(exitedIndexPath(id));
  assert.deepEqual(exitedIndex(id).map((entry) => entry.id), ['c-5'], 'read from the entry files');
  assert.equal(fs.existsSync(exitedIndexPath(id)), true, 'and written again');
  // An entry written by another daemon after the index was read is found too.
  archiveChild(id, child('c-6'), { unreadBrief: false });
  fs.writeFileSync(exitedIndexPath(id), `${JSON.stringify({ entries: exitedIndex(id).filter((entry) => entry.id !== 'c-6') })}\n`);
  assert.deepEqual(exitedIndex(id).map((entry) => entry.id).sort(), ['c-5', 'c-6']);
});

test('a held lock and a taken archive entry cannot both name one child', async () => {
  scratch();
  const id = parent('parent-6');
  archiveChild(id, child('c-7'), { unreadBrief: false });
  await withChildLock('c-7', 'name-c-7', 'resume of c-7', async () => {
    assert.equal(fs.existsSync(childLockPath('c-7')), true);
    // The resume that holds the lock is the one that takes the entry.
    const found = resumableChild({ ...emptyParent('pi', 'parent-6', '/work'), id, children: [] }, 'c-7');
    assert.equal(found?.id, 'c-7');
    assert.deepEqual(exitedIndex(id), []);
  });
});
