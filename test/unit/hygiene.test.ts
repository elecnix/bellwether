// The keep-or-prune rules for the state under the Bellwether home, and the
// prune that applies them. Each case runs in a scratch home of its own and
// takes its clock as an argument.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CHILDLESS_PARENT_IDLE_MS, EXITED_CHILD_GRACE_MS, ORPHAN_FILE_GRACE_MS, PARENT_WITH_CHILDREN_IDLE_MS, childFileFacts, childFileVerdict, childVerdict, describeState, parentFacts, parentVerdict, pruneState, readLastPrune, rotateLogs, type ChildFacts, type ChildFileFacts, type ParentFacts } from '../../src/core/hygiene.ts';
import { withChildLock } from '../../src/core/child-lock.ts';
import { archivedChildPath, exitedDir, exitedIndexPath } from '../../src/core/paths.ts';
import { archiveChild, archivedRecord, exitedIndex } from '../../src/core/exited.ts';
import { Outbox } from '../../src/core/outbox.ts';
import { mcpConfigPath, outboxPath, promptPath, registryPath, relayChildPath, spoolPath } from '../../src/core/paths.ts';
import { emptyParent, listParents, parentId, readParent, saveParent } from '../../src/core/registry.ts';
import { restartPhase, teleportPhase } from '../../src/core/requests.ts';
import { retirementPending, retireLogPath } from '../../src/core/retire.ts';
import { readPeerBook } from '../../src/core/peers.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';

const NOW = Date.parse('2026-11-27T12:00:00Z');
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function child(id: string, exitedAt?: number): ChildRecord {
  const at = iso(NOW - 10 * DAY);
  return { id, name: id, kind: 'pi', harness: 'pi', paneId: `w1:${id}`, host: 'local', startedAt: at, lastStatus: 'idle', statusChangedAt: at, depth: 1, lastBusyAt: at, ...(exitedAt === undefined ? {} : { exitedAt: iso(exitedAt) }) };
}

function record(session: string, children: ChildRecord[], updatedAt: number): ParentRecord {
  return { ...emptyParent('pi', session, '/tmp', { children }), updatedAt: iso(updatedAt) };
}

function facts(parent: ParentRecord, extra: Partial<ParentFacts> = {}): ParentFacts {
  return { record: parent, connected: false, unread: 0, spoolUnread: false, ...extra };
}

function file(extra: Partial<ChildFileFacts>): ChildFileFacts {
  return { childId: 'fake-child', mtimeMs: NOW - 2 * HOUR, live: false, known: false, relayed: false, ...extra };
}

function scratch(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-hygiene-'));
  process.env['BELLWETHER_HOME'] = root;
  return root;
}

/** Save a record as written at `updatedAt`, which saveParent would stamp with the real clock. */
function persist(parent: ParentRecord): void {
  const updatedAt = parent.updatedAt;
  saveParent(parent);
  fs.writeFileSync(registryPath(parent.id), `${JSON.stringify({ ...parent, updatedAt }, null, 2)}\n`);
}

function write(target: string, text = 'x', mtime?: number): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  if (mtime !== undefined) fs.utimesSync(target, new Date(mtime), new Date(mtime));
}

test('a live parent with a live child is kept, however long ago it last changed', () => {
  const parent = record('live-parent', [child('fake-running')], NOW - 30 * DAY);
  const verdict = parentVerdict(facts(parent), NOW);
  assert.equal(verdict.prune, false);
  assert.match(verdict.reason, /1 child still running/);
});

test("a workflow's record is never pruned as a quiet session, however long it has been quiet", () => {
  const { harness: _harness, session: _session, ...rest } = record('fake-workflow-holder', [child('fake-step', NOW - 30 * DAY)], NOW - 30 * DAY);
  const parent = { ...rest, id: 'workflow-fake-1', holder: 'workflow', workflowId: 'fake-1' } as ParentRecord;
  const verdict = parentVerdict(facts(parent), NOW);
  assert.equal(verdict.prune, false);
  assert.match(verdict.reason, /a workflow holds it/);
});

test('a dead parent with an unread event is kept', () => {
  const parent = record('dead-unread', [child('fake-exited', NOW - 30 * DAY)], NOW - 30 * DAY);
  const verdict = parentVerdict(facts(parent, { unread: 1 }), NOW);
  assert.equal(verdict.prune, false);
  assert.match(verdict.reason, /1 unread event/);
});

test('a dead parent with nothing pending is pruned once its week has passed', () => {
  const parent = record('dead-quiet', [child('fake-exited', NOW - 8 * DAY)], NOW - 8 * DAY);
  assert.equal(parentVerdict(facts(parent), NOW).prune, true);
  // A day short of the week, it stays: a resumed session finds its children by it.
  const recent = record('dead-recent', [child('fake-exited', NOW - 6 * DAY)], NOW - 6 * DAY);
  assert.equal(parentVerdict(facts(recent), NOW).prune, false);
  assert.equal(PARENT_WITH_CHILDREN_IDLE_MS, 7 * DAY);
});

test('a record that never had a child is pruned after an hour, unless its session is connected', () => {
  const parent = record('hello-only', [], NOW - CHILDLESS_PARENT_IDLE_MS - 1);
  assert.equal(parentVerdict(facts(parent), NOW).prune, true);
  assert.equal(parentVerdict(facts(parent, { connected: true }), NOW).prune, false);
  assert.equal(parentVerdict(facts(record('hello-fresh', [], NOW - 10 * 60_000)), NOW).prune, false);
});

test('a pending restart, an unread spool line or a retirement in progress keeps a quiet record', () => {
  const old = NOW - 30 * DAY;
  assert.equal(parentVerdict(facts({ ...record('restart', [], old), restartRequestedAt: iso(old) }), NOW).prune, false);
  assert.equal(parentVerdict(facts(record('spool', [], old), { spoolUnread: true }), NOW).prune, false);
  const retiring = { ...child('fake-retiring', old), retireIntent: { worktree: '/tmp/w', repo: '/tmp/r', branch: 'b', head: 'h' } } as ChildRecord;
  assert.equal(parentVerdict(facts(record('retiring', [retiring], old)), NOW).prune, false);
});

test('a child that exited recently keeps its parent, even when the record itself is older', () => {
  const parent = record('late-exit', [child('fake-exited', NOW - 2 * DAY)], NOW - 30 * DAY);
  assert.equal(parentVerdict(facts(parent), NOW).prune, false);
});

test('a brief whose child is gone is pruned, and one whose child is live is kept', () => {
  assert.equal(childFileVerdict(file({ known: true }), NOW).prune, true);
  assert.equal(childFileVerdict(file({ known: false }), NOW).prune, true);
  assert.equal(childFileVerdict(file({ known: true, live: true }), NOW).prune, false);
});

test('the brief of an exited child that never read it is kept', () => {
  assert.equal(childFileVerdict(file({ known: true, unread: true }), NOW).prune, false);
});

test('a brief no record names waits an hour, and a relayed child keeps its files', () => {
  assert.equal(childFileVerdict(file({ mtimeMs: NOW - ORPHAN_FILE_GRACE_MS + 60_000 }), NOW).prune, false);
  assert.equal(childFileVerdict(file({ relayed: true, mtimeMs: NOW - 30 * DAY }), NOW).prune, false);
});

test('a prune removes stale records with their outbox and spool, and the files of children that are gone', async () => {
  const root = scratch();
  const old = NOW - 8 * DAY;
  // fake-done reported after its brief, so it read it; fake-stillborn exited with nothing to show it did (issue #132).
  const done = { ...child('fake-done', old), lastReport: { status: 'done' as const, text: 'done', at: iso(NOW - 9 * DAY), seq: 1 } };
  const live = record('live-parent', [child('fake-live'), done, child('fake-stillborn', old)], old);
  // Its spool holds one line the parent has read.
  const dead = { ...record('dead-parent', [child('fake-dead-child', old)], old), spoolOffset: 1 };
  const unread = record('unread-parent', [child('fake-unread-child', old)], old);
  const hello = record('hello-only', [], NOW - 2 * HOUR);
  for (const parent of [live, dead, unread, hello]) persist(parent);
  write(spoolPath(dead.id));
  Outbox.load(dead.id).save(dead.id);
  const box = Outbox.load(unread.id);
  box.offer({ childId: 'fake-unread-child', name: 'fake-unread-child', kind: 'pi', paneId: 'w1:p1', event: 'exited', text: 'exited', at: iso(old) });
  box.save(unread.id);
  for (const id of ['fake-live', 'fake-done', 'fake-dead-child', 'fake-stillborn']) {
    write(promptPath(id), 'brief', old);
    write(mcpConfigPath(id), '{}', old);
  }
  write(promptPath('fake-stillborn', 2), 'continue', old);
  write(promptPath('fake-done', 2), 'next', old);
  write(promptPath('fake-relayed'), 'brief', old);
  write(relayChildPath('fake-relayed'), '{}');
  write(promptPath('fake-spawning'), 'brief', NOW - 60_000);

  const summary = await pruneState({ connected: new Set(), now: NOW });

  assert.equal(fs.existsSync(registryPath(live.id)), true);
  assert.equal(fs.existsSync(registryPath(unread.id)), true);
  assert.equal(fs.existsSync(registryPath(dead.id)), false);
  assert.equal(fs.existsSync(registryPath(hello.id)), false);
  assert.equal(fs.existsSync(outboxPath(dead.id)), false);
  assert.equal(fs.existsSync(spoolPath(dead.id)), false);
  assert.equal(fs.existsSync(outboxPath(unread.id)), true);
  assert.equal(fs.existsSync(promptPath('fake-live')), true);
  assert.equal(fs.existsSync(mcpConfigPath('fake-live')), true);
  assert.equal(fs.existsSync(promptPath('fake-done')), false);
  assert.equal(fs.existsSync(promptPath('fake-done', 2)), false, 'a numbered brief goes with its child');
  assert.equal(fs.existsSync(promptPath('fake-stillborn')), true, 'an unread brief stays for the resume that hands it over');
  assert.equal(fs.existsSync(promptPath('fake-stillborn', 2)), true);
  assert.equal(fs.existsSync(mcpConfigPath('fake-stillborn')), false, 'its MCP configuration goes');
  assert.equal(fs.existsSync(mcpConfigPath('fake-dead-child')), false);
  assert.equal(fs.existsSync(promptPath('fake-relayed')), true);
  assert.equal(fs.existsSync(promptPath('fake-spawning')), true);
  assert.deepEqual(summary.parents, { total: 4, removed: 2 });
  assert.deepEqual(summary.briefs, { total: 8, removed: 3 });
  assert.equal(readLastPrune()?.at, iso(NOW));
  fs.rmSync(root, { recursive: true, force: true });
});

test('a record from before the byte offset counts is pruned once its spool reads clear', async () => {
  const root = scratch();
  const old = NOW - 8 * DAY;
  const parent = record('stuck-parent', [child('fake-stuck-child', old)], old);
  const text = '{"text":"café ✓"}\n';
  // An older release counted the spool offset in code units, and these bytes take more than that.
  const legacy = { ...parent, spoolOffset: text.length };
  persist(legacy);
  write(spoolPath(legacy.id), text);
  assert.equal(parentFacts(readParent(legacy.id) ?? legacy, new Set()).spoolUnread, false);
  assert.equal((await pruneState({ connected: new Set(), now: NOW })).parents.removed, 1);
  assert.equal(fs.existsSync(registryPath(legacy.id)), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a dry run reports what would go and removes nothing', async () => {
  const root = scratch();
  persist(record('hello-only', [], NOW - 2 * HOUR));
  const summary = await pruneState({ connected: new Set(), now: NOW, dryRun: true });
  assert.equal(summary.parents.removed, 1);
  assert.equal(fs.readdirSync(path.join(root, 'parents')).length, 1);
  assert.equal(readLastPrune(), undefined);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a log past its cap moves to <name>.1 and starts again with a line that says where', () => {
  const root = scratch();
  const log = path.join(root, 'retire.log');
  write(log, `${'{"line":1}\n'.repeat(20)}`);
  write(path.join(root, 'move.log'), '{"line":1}\n');
  assert.deepEqual(rotateLogs(NOW, 100), ['retire.log']);
  assert.equal(fs.readFileSync(`${log}.1`, 'utf8').split('\n').filter(Boolean).length, 20);
  const fresh = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(fresh.length, 1);
  assert.match(JSON.parse(fresh[0] ?? '{}').rotated, /retire\.log\.1/);
  assert.equal(fs.existsSync(path.join(root, 'move.log.1')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the pass gives up a retirement no session can run, keeps one a connected session can still run, and says why', async () => {
  const root = scratch();
  const old = NOW - 2 * HOUR;
  const retiring = (id: string, far = false): ChildRecord => ({
    ...child(id, old),
    retireRequestedAt: iso(old),
    retireIntent: { worktree: `/tmp/${id}-worktree`, repo: '/tmp/fake-repo', branch: 'fake-branch', head: 'f'.repeat(40), ...(far ? { far: [{ host: 'fake-box', worktree: `/tmp/${id}-far` }] } : {}) },
  });
  const orphan = record('dead-session', [retiring('fake-orphan', true)], old);
  const owned = record('live-session', [retiring('fake-live-retirement')], old);
  persist(orphan);
  persist(owned);
  const lines: string[] = [];

  const summary = await pruneState({ connected: new Set([owned.id]), now: NOW, log: (line) => lines.push(line) });

  // Once nothing waits on it, the archived record holds what the pass gave up on (issue #447).
  assert.deepEqual(readParent(orphan.id)?.children.map((entry) => entry.id), [], 'the child left the record');
  const after = archivedRecord(orphan.id, 'fake-orphan') as ChildRecord;
  assert.ok(after, 'its whole record waits in the archive');
  assert.equal(retirementPending(after), false, 'the request is over');
  assert.equal(after.retireOutcome, 'refused');
  assert.match(after.retireReason ?? '', /no session that could run it was connected once it outlived its bound 2026-11-27T11:00:00\.000Z/, 'the reason names the bound nobody met');
  assert.equal(after.retireIntent?.far?.[0]?.outcome, 'refused', 'the worktree on the other machine is no longer waited for');
  assert.match(lines.join('\n'), new RegExp(`^prune: retirement of fake-orphan \\(child fake-orphan of ${orphan.id}\\): gave it up, because no session that could run it was connected`, 'm'));
  assert.equal(summary.givenUp, 1);
  assert.equal(retirementPending(readParent(owned.id)?.children[0] as ChildRecord), true, 'a connected session still owns its request');
  fs.rmSync(root, { recursive: true, force: true });
});

test('the pass gives up a restart and a teleport no session can end, which doctor then reports without failing', async () => {
  const root = scratch();
  const old = NOW - 2 * HOUR;
  const late = iso(NOW - HOUR);
  const stuck = { ...child('fake-stuck'), restartRequestedAt: iso(old), restartWait: { paneId: 'w1:p1', until: late } };
  const asked = { ...child('fake-asked'), teleportRequest: { at: iso(old), machine: 'fake-box', wait: { paneId: 'w1:p2', until: late } } };
  const parent = { ...record('dead-again', [stuck, asked], old), restartRequestedAt: iso(old), restartWait: { paneId: 'w1:p0', until: late } };
  persist(parent);
  const lines: string[] = [];

  await pruneState({ connected: new Set(), now: NOW, log: (line) => lines.push(line) });

  const after = readParent(parent.id) as ParentRecord;
  assert.equal(restartPhase(after), 'stalled', "the session's own restart is over");
  assert.match(after.restartStalled?.reason ?? '', /no session that could run it was connected once it outlived its bound/);
  const stuckAfter = after.children.find((entry) => entry.id === 'fake-stuck') as ChildRecord;
  assert.equal(restartPhase(stuckAfter), 'stalled', "the child's restart is over");
  const askedAfter = after.children.find((entry) => entry.id === 'fake-asked') as ChildRecord;
  assert.equal(teleportPhase(askedAfter), 'stalled', 'the teleport is over');
  assert.match(askedAfter.teleportStalled?.reason ?? '', /nothing would ever carry it out/);
  assert.match(lines.join('\n'), /^prune: restart of session pi-dead-again: gave it up, because no session/m);
  assert.match(lines.join('\n'), /^prune: restart of fake-stuck \(child fake-stuck of pi-dead-again\): gave it up/m);
  assert.match(lines.join('\n'), /^prune: teleport of fake-asked \(child fake-asked of pi-dead-again\): gave it up/m);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a dry run counts the requests it would give up and changes no record', async () => {
  const root = scratch();
  const old = NOW - 2 * HOUR;
  const retiring = { ...child('fake-dry', old), retireRequestedAt: iso(old), retireIntent: { worktree: '/tmp/fake-dry-worktree', repo: '/tmp/fake-repo', branch: 'fake-branch', head: 'f'.repeat(40) } };
  const parent = record('dry', [retiring], old);
  persist(parent);
  const before = fs.readFileSync(registryPath(parent.id), 'utf8');

  const summary = await pruneState({ connected: new Set(), now: NOW, dryRun: true });

  assert.equal(summary.givenUp, 1, 'the preview says what the next pass would do');
  assert.equal(fs.readFileSync(registryPath(parent.id), 'utf8'), before, 'and writes nothing');
  assert.equal(fs.existsSync(retireLogPath()), false, 'not even the retirement log');
  fs.rmSync(root, { recursive: true, force: true });
});

test('doctor counts the records, the stale ones, the briefs and the last prune', async () => {
  const root = scratch();
  persist(record('live-parent', [child('fake-live')], NOW - 8 * DAY));
  persist(record('hello-only', [], NOW - 2 * HOUR));
  write(promptPath('fake-live'));
  write(promptPath('fake-gone'), 'brief', NOW - 2 * HOUR);
  const before = describeState({ connected: new Set(), now: NOW });
  assert.match(before[0] ?? '', /2 parent records, 1 stale; 2 \(1 for children that are gone\) briefs/);
  assert.match(before.at(-1) ?? '', /prune: none yet/);
  await pruneState({ connected: new Set(), now: NOW });
  const after = describeState({ connected: new Set(), now: NOW });
  assert.match(after[0] ?? '', /1 parent record, 0 stale; 1 briefs/);
  assert.match(after.at(-1) ?? '', /prune: last ran 2026-11-27T12:00:00.000Z, removed 1 parent records, 1 briefs/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('doctor names the requests the last prune gave up', async () => {
  const root = scratch();
  const old = NOW - 2 * HOUR;
  persist(record('orphan', [{ ...child('fake-orphan', old), retireRequestedAt: iso(old), retireIntent: { worktree: '/tmp/fake-worktree', repo: '/tmp/fake-repo', branch: 'fake-branch', head: 'f'.repeat(40) } }], old));
  await pruneState({ connected: new Set(), now: NOW });
  const state = describeState({ connected: new Set(), now: NOW });
  assert.match(state.at(-1) ?? '', /prune: last ran 2026-11-27T12:00:00.000Z, removed nothing, gave up 1 request/);
  fs.rmSync(root, { recursive: true, force: true });
});


function childFacts(extra: Partial<ChildFacts> = {}): ChildFacts {
  return { waits: false, drainedAt: 0, unread: false, locked: false, ...extra };
}

test('an exited child is archived after the grace, and the record keeps its live children', async () => {
  scratch();
  const id = 'parent-archive';
  const live = child('fake-live');
  const exited = child('fake-exited', NOW - 2 * HOUR);
  persist(record('archive-run', [live, exited], NOW - 3 * HOUR));
  const summary = await pruneState({ connected: new Set(), now: NOW });
  const stored = readParent(parentId('pi', 'archive-run'));
  assert.deepEqual(stored?.children.map((entry) => entry.id), ['fake-live'], 'the exited child left the record');
  assert.deepEqual(exitedIndex(parentId('pi', 'archive-run')).map((entry) => entry.id), ['fake-exited']);
  assert.equal(fs.existsSync(archivedChildPath(parentId('pi', 'archive-run'), 'fake-exited')), true, 'its whole record waits in the archive');
  assert.equal(summary.parents.removed, 0, 'the record stays while it has a live child');
  // The record file now describes one child, however many it spawned.
  const bytes = fs.statSync(registryPath(parentId('pi', 'archive-run'))).size;
  assert.ok(bytes < 1200, `the record is ${bytes} bytes`);
});

test('the prune frees the children a parent record still holds, so none points at a record that is gone', async () => {
  const root = scratch();
  const old = NOW - 8 * DAY;
  const parent = record('dead-with-children', [child('fake-held-child', old)], old);
  persist(parent);
  const lines: string[] = [];
  await pruneState({ connected: new Set(), now: NOW, log: (line) => lines.push(line) });
  assert.equal(fs.existsSync(registryPath(parent.id)), false, 'the record goes');
  const book = readPeerBook('fake-held-child');
  assert.ok(book?.freed, 'the child keeps the peer book a freeing writes, which outlives the record');
  assert.equal(book?.freed?.by, parent.id, 'the record that went is named as the one that freed it');
  assert.ok(lines.some((line) => /^free: pi-dead-with-children freed fake-held-child/.test(line)), lines.join('\n'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('the prune keeps a parent record whose child it cannot free, and says why', async () => {
  const root = scratch();
  const old = NOW - 8 * DAY;
  // The child's lock is held, as a resume or a restart holds it while it brings
  // the child back, so the freeing cannot run and the record that names the
  // child stays (an exited far child is freed whose lock is free).
  const far = { ...child('fake-far-child', old), host: 'other-box' };
  const parent = record('dead-with-far-child', [far], old);
  persist(parent);
  const lines: string[] = [];
  await withChildLock('fake-far-child', 'fake-far-child', 'resume of fake-far-child', async () => {
    await pruneState({ connected: new Set(), now: NOW, log: (line) => lines.push(line) });
  });
  assert.equal(fs.existsSync(registryPath(parent.id)), true, 'a record is never removed with a child record it could not dispose of');
  assert.ok(lines.some((line) => /^prune: parent pi-dead-with-far-child: kept, because its child fake-far-child/.test(line)), lines.join('\n'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('the prune frees an exited child on another machine and removes the record it pointed at ', async () => {
  const root = scratch();
  const old = NOW - 8 * DAY;
  // Its own machine dropped its relay record at the exit, so a freeing that
  // asked that machine used to stop there and the parent record stayed forever.
  const far = { ...child('fake-far-child', old), host: 'other-box' };
  const parent = record('dead-with-far-child', [far], old);
  persist(parent);
  const lines: string[] = [];
  await pruneState({ connected: new Set(), now: NOW, log: (line) => lines.push(line) });
  assert.equal(fs.existsSync(registryPath(parent.id)), false, 'the record went with every child it held');
  assert.ok(lines.some((line) => /^free: pi-dead-with-far-child freed fake-far-child \(fake-far-child\) on machine other-box/.test(line)), lines.join('\n'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('an exited child that holds live children of its own is not archived, because a resume would lose them', () => {
  scratch();
  const settled = child('fake-parent', NOW - 2 * HOUR);
  assert.equal(childVerdict(settled, childFacts({ children: 2 }), NOW).prune, false);
  assert.match(childVerdict(settled, childFacts({ children: 2 }), NOW).reason, /it holds 2 children that still run/);
});

test('a child under the grace stays in the record, and so does one something still waits on', () => {
  const recent = child('fake-recent', NOW - EXITED_CHILD_GRACE_MS / 2);
  assert.equal(childVerdict(recent, childFacts(), NOW).prune, false);
  assert.match(childVerdict(recent, childFacts(), NOW).reason, /under the 1 h/);
  const settled = child('fake-settled', NOW - 2 * HOUR);
  assert.equal(childVerdict(settled, childFacts(), NOW).prune, true);
  assert.equal(childVerdict(settled, childFacts({ waits: true }), NOW).prune, false, 'a retirement or a request in flight keeps it');
  assert.equal(childVerdict(settled, childFacts({ unread: true }), NOW).prune, false, 'an event no delivery reached keeps it');
  assert.equal(childVerdict(settled, childFacts({ locked: true }), NOW).prune, false, 'a call holding its lock keeps it');
  const running = child('fake-running');
  assert.equal(childVerdict(running, childFacts(), NOW).prune, false, 'a live child never leaves');
});

test('a child on another machine waits for the drain that follows its exit', () => {
  const exitedAt = NOW - 2 * HOUR;
  const far = { ...child('fake-far', exitedAt), host: 'other-box' };
  assert.equal(childVerdict(far, childFacts({ drainedAt: 0 }), NOW).prune, false, 'no drain since it exited');
  assert.equal(childVerdict(far, childFacts({ drainedAt: exitedAt - HOUR }), NOW).prune, false, 'a drain from before its exit is not enough');
  assert.equal(childVerdict(far, childFacts({ drainedAt: exitedAt + 60_000 }), NOW).prune, true, 'the drain after its exit collected what it wrote last');
});

test('a child whose lock a resume holds is not archived from under it', async () => {
  scratch();
  const id = parentId('pi', 'locked-run');
  persist(record('locked-run', [child('fake-locked', NOW - 2 * HOUR)], NOW - 3 * HOUR));
  await withChildLock('fake-locked', 'fake-locked', 'resume of fake-locked', async () => {
    await pruneState({ connected: new Set(), now: NOW });
    assert.deepEqual(readParent(id)?.children.map((entry) => entry.id), ['fake-locked'], 'the record still names it while its lock is held');
    assert.deepEqual(exitedIndex(id), []);
  });
  await pruneState({ connected: new Set(), now: NOW });
  assert.deepEqual(readParent(id)?.children, [], 'and the next pass archives it');
  assert.deepEqual(exitedIndex(id).map((entry) => entry.id), ['fake-locked']);
});

test('an exited child with an unread outbox entry stays until a delivery reaches it', async () => {
  scratch();
  const id = parentId('pi', 'unread-run');
  persist(record('unread-run', [child('fake-unread', NOW - 2 * HOUR)], NOW - 3 * HOUR));
  const outbox = Outbox.load(id);
  outbox.offer({ childId: 'fake-unread', name: 'fake-unread', kind: 'pi', paneId: 'w1:fake-unread', event: 'exited', text: 'done', at: iso(NOW - 2 * HOUR) });
  outbox.save(id);
  await pruneState({ connected: new Set(), now: NOW });
  assert.deepEqual(readParent(id)?.children.map((entry) => entry.id), ['fake-unread']);
  const reached = Outbox.load(id);
  for (const entry of reached.pending()) reached.markRead(entry.receipt);
  reached.save(id);
  await pruneState({ connected: new Set(), now: NOW });
  assert.deepEqual(exitedIndex(id).map((entry) => entry.id), ['fake-unread'], 'once nothing unread names it, the archive takes it');
});

test('the child file rule reads an archived child as known, so its unread brief stays for the resume', () => {
  scratch();
  const id = parentId('pi', 'brief-run');
  persist(record('brief-run', [], NOW - 3 * HOUR));
  const exited = child('fake-briefed', NOW - 2 * HOUR);
  write(promptPath('fake-briefed'), 'the task');
  archiveChild(id, exited, { unreadBrief: true });
  const facts = childFileFacts(listParents(), NOW).find((entry) => entry.file === promptPath('fake-briefed'))?.facts;
  assert.equal(facts?.known, true);
  assert.equal(facts?.unread, true);
  assert.equal(childFileVerdict(facts!, NOW).prune, false, 'the brief an archived child never read waits for its resume');
});

test('an archive entry goes after its week, and the parent record goes after the week that follows', async () => {
  scratch();
  const id = parentId('pi', 'old-run');
  // The child exited before the record went quiet, so the pass has nothing to give up and leaves the record's own clock alone.
  const old = { ...child('fake-old', NOW - 2 * HOUR), lastBusyAt: iso(NOW - 3 * HOUR), statusChangedAt: iso(NOW - 3 * HOUR) };
  const archivedAt = iso(NOW - 8 * DAY);
  fs.mkdirSync(exitedDir(id), { recursive: true, mode: 0o700 });
  fs.writeFileSync(archivedChildPath(id, 'fake-old'), `${JSON.stringify({ entry: { id: 'fake-old', name: 'fake-old', kind: 'pi', host: 'local', cwd: '/tmp', exitedAt: old.exitedAt, archivedAt }, child: old })}\n`);
  fs.writeFileSync(exitedIndexPath(id), `${JSON.stringify({ entries: [{ id: 'fake-old', name: 'fake-old', kind: 'pi', host: 'local', cwd: '/tmp', exitedAt: old.exitedAt, archivedAt }] })}\n`);
  fs.writeFileSync(registryPath(id), `${JSON.stringify(record('old-run', [], NOW - 30 * 60_000), null, 2)}\n`);
  const quietHalfHour = parentFacts(readParent(id)!, new Set());
  assert.equal(parentVerdict({ ...quietHalfHour, archived: false }, NOW).prune, false, 'with no archive, a record half an hour quiet is under the childless hour');
  assert.equal(parentVerdict({ ...quietHalfHour, archived: true }, NOW).prune, false, 'and under the week while the archive holds a child');
  fs.writeFileSync(registryPath(id), `${JSON.stringify({ ...record('old-run', [], NOW - 3 * HOUR) }, null, 2)}\n`);
  const quietThreeHours = parentFacts(readParent(id)!, new Set());
  assert.equal(parentVerdict({ ...quietThreeHours, archived: false }, NOW).prune, true, 'past the hour with nothing in its archive, it goes');
  assert.equal(parentVerdict({ ...quietThreeHours, archived: true }, NOW).prune, false, 'while the archive holds a child, the week applies');
  const dbg: string[] = [];
  const summary = await pruneState({ connected: new Set(), now: NOW, log: (line) => dbg.push(line) });
  console.log('DBG', JSON.stringify(dbg), JSON.stringify(readParent(id)));
  assert.deepEqual(exitedIndex(id), [], 'the week-old entry went');
  assert.equal(summary.archived?.removed, 1);
  assert.equal(readParent(id), undefined, 'and the record, a week and a month quiet with nothing in its archive, went too');
});

test('a dry run says what it would archive and moves nothing', async () => {
  scratch();
  const id = parentId('pi', 'dry-run');
  persist(record('dry-run', [child('fake-dry', NOW - 2 * HOUR)], NOW - 3 * HOUR));
  const lines: string[] = [];
  const summary = await pruneState({ connected: new Set(), now: NOW, dryRun: true, log: (line) => lines.push(line) });
  assert.deepEqual(readParent(id)?.children.map((entry) => entry.id), ['fake-dry']);
  assert.deepEqual(exitedIndex(id), []);
  assert.ok(summary.parents.total >= 1);
  assert.ok(lines.some((line) => /archived, because it exited 2 h ago/.test(line)), lines.join('\n'));
});

test('the prune archives by the drain the daemon reads from its live links', async () => {
  scratch();
  const id = parentId('pi', 'far-run');
  const exitedAt = NOW - 2 * HOUR;
  persist(record('far-run', [{ ...child('fake-far', exitedAt), host: 'other-box' }], NOW - 3 * HOUR));
  await pruneState({ connected: new Set(), now: NOW, drainedAt: () => 0 });
  assert.deepEqual(readParent(id)?.children.map((entry) => entry.id), ['fake-far'], 'no drain since it exited, so it stays');
  await pruneState({ connected: new Set(), now: NOW, drainedAt: (host) => (host === 'other-box' ? exitedAt + 60_000 : 0) });
  assert.deepEqual(exitedIndex(id).map((entry) => entry.id), ['fake-far']);
});

test('doctor counts the archived children and what the last prune archived', async () => {
  scratch();
  const id = parentId('pi', 'doctor-run');
  persist(record('doctor-run', [child('fake-doc', NOW - 2 * HOUR)], NOW - 3 * HOUR));
  await pruneState({ connected: new Set(), now: NOW });
  const lines = describeState({ connected: new Set(), now: NOW });
  assert.ok(lines.some((line) => /1 archived child/.test(line)), lines.join('\n'));
});
