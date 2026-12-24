// Tier 1: whose worktree a retirement may remove (issues #341 and #328).
// Before this, the daemon read a child's recorded cwd as the child's worktree,
// whoever made it: a stop removed a directory its parent was working in
// (#341), and a child that stood in the shared main worktree was told to
// remove it by hand (#328). The spawn's claim, `ownsWorktree` on the record,
// and `owned` on a departure are the only things that say a directory is the
// child's to retire.
import assert from 'node:assert/strict';
import test from 'node:test';
import { recordDeparture } from '../../src/core/departures.ts';
import { relocated, runEnds } from '../../src/core/incarnation.ts';
import { emptyParent, readParent, saveParent, updateChild } from '../../src/core/registry.ts';
import { claimPlace, reapChild, removedWorktree, requestRetirement, retireLine, retireOnStop } from '../../src/core/retire.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { fakeGit, type FakeGit } from '../fixtures/fake-git.ts';
import { isolate } from '../fixtures/isolated.ts';

const WORKTREE = '/work/x/feat-x';
const MAIN = '/work/x/main';
const OWN = '/work/x/own';
const FAR = '/elsewhere/feat-x';
const REPO = '/repos/x.git';

interface World {
  git: FakeGit;
  parentId: string;
  child(): ChildRecord;
}

function world(t: test.TestContext, overrides: Partial<ChildRecord> = {}): World {
  isolate(t, 'bellwether-declared-');
  const git = fakeGit();
  git.add(WORKTREE, { repo: REPO, branch: 'feat/x' });
  git.add(MAIN, { repo: REPO, branch: 'main', main: 'it has the default branch main checked out' });
  git.add(OWN, { repo: REPO, branch: 'feat/own' });
  for (const branch of ['feat/x', 'feat/own']) git.merged.add(`${REPO}:${branch}`);
  const long = new Date(Date.now() - 60_000).toISOString();
  const parent = emptyParent('claude-code', `declared-${process.hrtime.bigint()}`, '/work', { paneId: 'w1:p1' });
  parent.children.push({
    id: 'c-retire', name: 'feat-x', kind: 'claude', harness: 'claude-code', paneId: 'w1:p5', tabId: 'w1:t5', host: 'local', origin: 'spawn', cwd: WORKTREE,
    startedAt: long, lastStatus: 'idle', statusChangedAt: long, lastBusyAt: long, depth: 1, ownsWorktree: true, ...overrides,
  });
  saveParent(parent);
  return { git, parentId: parent.id, child: () => readParent(parent.id)?.children[0] as ChildRecord };
}

const caller = { childId: 'c-retire', paneId: 'w1:p5' };

test('a spawn that declares the worktree lets a stop retire it', async (t) => {
  const w = await world(t);
  assert.equal(await retireOnStop(w.parentId, w.child(), w.git), undefined);
  assert.deepEqual(w.child().retireIntent, {
    worktree: WORKTREE, repo: REPO, branch: 'feat/x', head: 'abc123def456', defaultBranch: 'origin/main', reason: 'agent_stop by the parent',
  });
});

test('a child in a directory its spawn did not declare keeps it, and the stop says why (issue #341)', async (t) => {
  const w = await world(t, { ownsWorktree: undefined });
  const line = await retireOnStop(w.parentId, w.child(), w.git);
  assert.match(line ?? '', /^Retirement leaves \/work\/x\/feat-x in place: nothing on the child's record says that worktree is its to retire/);
  assert.match(line ?? '', /passes owns_worktree/);
  assert.doesNotMatch(line ?? '', /Remove it by hand/);
  assert.equal(w.child().retireIntent, undefined, 'nothing was written');
  assert.equal(w.child().retireRequestedAt, undefined);
});

test('a child in the shared reference checkout is never handed to a person to remove (issue #328)', async (t) => {
  const w = await world(t, { cwd: MAIN, ownsWorktree: undefined });
  const line = await retireOnStop(w.parentId, w.child(), w.git);
  assert.match(line ?? '', /^Retirement leaves \/work\/x\/main in place: it is the repository's main worktree \(it has the default branch main checked out\), and Bellwether never removes a main worktree\./);
  assert.doesNotMatch(line ?? '', /Remove it by hand/);
  assert.equal(w.child().retireIntent, undefined);
});

test('a child on another machine in a directory its spawn did not declare gets no removal instruction (issue #328)', async (t) => {
  const w = await world(t, { host: 'hawthorne', cwd: FAR, ownsWorktree: undefined });
  const line = await retireOnStop(w.parentId, w.child(), w.git);
  assert.match(line ?? '', /\/elsewhere\/feat-x on hawthorne/);
  assert.match(line ?? '', /nothing on the child's record says that worktree is its to retire/);
  assert.doesNotMatch(line ?? '', /Remove it by hand/);
  assert.equal(w.child().retireIntent, undefined, 'the record asks no daemon to retire anything');
});

test('a child in the shared reference checkout retires the worktree it made itself, when it names it (issue #341)', async (t) => {
  const w = await world(t, { cwd: MAIN, ownsWorktree: undefined });
  const text = await requestRetirement(caller, w.git, 'merged', OWN);
  assert.match(text, /^Retirement requested for feat-x: \/work\/x\/own on branch feat\/own\. Nothing has been removed\./);
  assert.equal(w.child().retireIntent?.worktree, OWN);
  assert.equal(w.child().cwd, MAIN, 'the record still says where the child ran');
});

test('request_retirement records the directory the child stands in when its spawn did not give it, and keeps it (issues #341, #328)', async (t) => {
  const w = await world(t, { ownsWorktree: undefined });
  const text = await requestRetirement(caller, w.git);
  assert.match(text, /Retirement requested for feat-x: \/work\/x\/feat-x stays in place, because \/work\/x\/feat-x is not a worktree the record says is the child's to retire/);
  assert.ok(w.child().retireRequestedAt, 'the request is on the record');
  assert.match(w.child().retireIntent?.kept ?? '', /may belong to another session/);
  assert.deepEqual(w.git.calls, [], 'nothing was removed');
  // A named worktree is still the child's own, and its request records a removal.
  await assert.rejects(requestRetirement(caller, w.git, undefined, 'feat-x'), /takes an absolute path/);
});

test('request_retirement takes a worktree only as an absolute path', async (t) => {
  const w = await world(t, { cwd: MAIN, ownsWorktree: undefined });
  await assert.rejects(requestRetirement(caller, w.git, undefined, 'own'), /takes an absolute path, and own is not one\. Nothing was written\./);
});

test('a departure keeps whether the record said the place was the child\'s (issue #341)', () => {
  const record = { id: 'c', name: 'x', host: 'local', cwd: '/a/feat', ownsWorktree: true } as ChildRecord;
  relocated(record, { host: 'b', cwd: '/b/feat' });
  claimPlace(record, false);
  recordDeparture(record, { host: 'local', at: '2026-11-29T00:00:00.000Z', cwd: '/a/feat', verb: 'move' }, true);
  assert.equal(record.departures?.[0]?.owned, true, 'the place it left was the child\'s to retire, whatever the record claims now');

  const undeclared = { id: 'c2', name: 'y', host: 'local', cwd: '/a/feat' } as ChildRecord;
  relocated(undeclared, { host: 'b', cwd: '/b/feat' });
  recordDeparture(undeclared, { host: 'local', at: '2026-11-29T00:00:00.000Z', cwd: '/a/feat', verb: 'move' }, false);
  assert.equal(undeclared.departures?.[0]?.owned, undefined, 'a place no record declared is not');
});

test('a session outside any git worktree whose record claims none retires, and its directory stays (issue #639)', async (t) => {
  const w = await world(t, { cwd: '/work', ownsWorktree: undefined });
  w.git.dirs.add('/work');
  const text = await requestRetirement(caller, w.git, 'done');
  assert.match(text, /^Retirement requested for feat-x: Your working directory \/work is not a git worktree, so retirement leaves it in place\. Nothing has been removed\./);
  assert.ok(w.child().retireRequestedAt, 'the request is on the record');
  assert.deepEqual(w.child().retireIntent, { reason: 'done', kept: 'Its working directory /work is not a git worktree, so retirement leaves it in place.' });
  assert.deepEqual(w.git.calls, [], 'nothing was removed');
  // agent_stop says the same of the same directory.
  assert.equal(await retireOnStop(w.parentId, { ...w.child(), retireRequestedAt: undefined, retireIntent: undefined }, w.git), 'Its working directory /work is not a git worktree, so retirement leaves it in place.');
});

test('a refusal names the check that failed: the session, the worktree or the branch (issue #639)', async (t) => {
  const w = await world(t, { cwd: '/work', ownsWorktree: true });
  w.git.dirs.add('/work');
  await assert.rejects(requestRetirement({ childId: 'c-unknown', paneId: 'w9:p9' }, w.git), /^RetireRefused: The session check failed: /);
  await assert.rejects(requestRetirement(caller, w.git), /^RetireRefused: The worktree check failed: \/work is not a git worktree Bellwether can retire/, 'a directory the spawn claimed as a worktree and is none');
  w.git.add('/work/x/detached', { repo: REPO });
  await assert.rejects(requestRetirement(caller, w.git, undefined, '/work/x/detached'), /^RetireRefused: The branch check failed: \/work\/x\/detached has no branch checked out/);
});

test('a stop of a child whose directory is gone retires the worktree it left, and never takes it for the one it ran in (issue #939)', async (t) => {
  const at = '2026-12-24T00:00:00.000Z';
  const w = world(t, { cwd: '/w/gone', departures: [{ host: 'local', at, cwd: OWN, owned: true }] });
  assert.equal(await retireOnStop(w.parentId, w.child(), w.git), undefined);
  assert.match(retireLine(w.child()) ?? '', /\/w\/gone no longer exists.* Bellwether removes the worktree it left/);
  updateChild(w.parentId, 'c-retire', (entry) => runEnds(entry, { at }));
  await reapChild(w.parentId, 'c-retire', { ops: w.git, paneOrTabLive: async () => false, busyRetries: 0 });
  assert.equal(w.git.dirExists(OWN), false, 'the worktree it left is retired');
  assert.equal(w.child().departures, undefined, 'and is no longer listed');
  assert.equal(removedWorktree(w.child()), undefined, 'a resume is not told that retirement removed the directory it ran in');
  assert.equal(w.child().retireHead, undefined, 'and rebuilds no other worktree in its place');
  assert.match(retireLine(w.child()) ?? '', /Also removed worktree/);
});

test('a kept worktree with no branch names none in the outcome', async (t) => {
  const at = '2026-12-24T00:00:00.000Z';
  const w = world(t, { departures: [{ host: 'local', at, cwd: OWN, owned: true }] });
  w.git.add(WORKTREE, { repo: REPO, branch: undefined });
  await retireOnStop(w.parentId, w.child(), w.git);
  updateChild(w.parentId, 'c-retire', (entry) => runEnds(entry, { at }));
  await reapChild(w.parentId, 'c-retire', { ops: w.git, paneOrTabLive: async () => false, busyRetries: 0 });
  assert.equal(w.git.dirExists(OWN), false);
  assert.doesNotMatch(retireLine(w.child()) ?? '', /undefined/);
});

test('a stop retires each worktree left that still exists, whichever of the others are gone (issue #939)', async (t) => {
  const at = '2026-12-24T00:00:00.000Z';
  const second = '/work/x/second';
  // The newest place left is gone, so it is the first one the stop meets.
  const w = world(t, { cwd: '/w/gone', departures: [OWN, '/w/older', second, '/w/newest'].map((cwd) => ({ host: 'local', at, cwd, owned: true as const })) });
  w.git.add(second, { repo: REPO, branch: 'feat/second' });
  w.git.merged.add(`${REPO}:feat/second`);
  await retireOnStop(w.parentId, w.child(), w.git);
  assert.deepEqual(w.child().retireIntent?.left?.map((item) => item.worktree), [second, OWN]);
  assert.equal(w.child().retireIntent?.worktree, undefined);
  updateChild(w.parentId, 'c-retire', (entry) => runEnds(entry, { at }));
  await reapChild(w.parentId, 'c-retire', { ops: w.git, paneOrTabLive: async () => false, busyRetries: 0 });
  assert.deepEqual([OWN, second].map((dir) => w.git.dirExists(dir)), [false, false]);
  assert.equal(w.child().departures, undefined);
  assert.equal(removedWorktree(w.child()), undefined);
});
