// Tier 2: a child asks to be retired, and the daemon's watcher cleans up after
// it once herdr reports the pane gone. herdr is the fake socket, git is the
// fake in test/fixtures/fake-git.ts, and the home is a scratch directory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { adoptedParentOf } from '../../src/core/adopted-session.ts';
import { childLockPath } from '../../src/core/child-lock.ts';
import { HerdrApiError, HerdrClient } from '../../src/core/herdr-client.ts';
import { emptyParent, parentId, readParent, saveParent, updateChild } from '../../src/core/registry.ts';
import { childOfCaller } from '../../src/core/report.ts';
import { RETIRE_TOOL, keepRetirement, retireLine, retireLogPath } from '../../src/core/retire.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord, DialogDecision, ParentRecord } from '../../src/core/types.ts';
import { runBellwetherTool, toolsFor, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeGit, type FakeGit } from '../fixtures/fake-git.ts';
import { runEnds, sessionSeen } from '../../src/core/incarnation.ts';
import { backInPane } from '../../src/core/adopt.ts';
import { addPeer } from '../../src/core/peers.ts';
import { store } from '../../src/core/store/index.ts';
import { startWorkflow } from '../../src/core/workflows.ts';

const WORKTREE = '/work/x/feat-x';
const MAIN = '/work/x/main';
const REPO = '/repos/x.git';
const PANE = 'w1:p5';
const TAB = 'w1:t5';
/** The harness session the retiring child runs in, which keys its own registry. */
const OWN_SESSION = 'session-of-c-retire';

async function until<T>(what: string, check: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface World {
  herdr: FakeHerdr;
  git: FakeGit;
  parentId: string;
  /** The panes herdr lists, by pane id, with their tab. */
  panes: Map<string, string>;
  watcher(): Watcher;
  ctx(watcher: Watcher): ToolContext;
  child(): ChildRecord;
  /**
   * The retiring child's own registry: the parent record that holds the
   * children it spawned, keyed by its session. This is the record a
   * disposition moves children out of.
   */
  own(): ParentRecord;
  /** Save the retiring child's own registry with the children named, as a session that spawned them would. */
  holds(ids: readonly string[]): ParentRecord;
  /** Take the pane out of herdr and send pane_exited, as herdr does when the child quits. */
  exit(): void;
  log(): Record<string, unknown>[];
  /** Run once, right after herdr answers the next pane.list, so a test can change herdr while an answer is in flight. */
  afterList: (() => void) | undefined;
}

async function world(t: test.TestContext, overrides: Partial<ChildRecord> = {}): Promise<World> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-retire-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  const panes = new Map<string, string>([[PANE, TAB]]);
  const list = (): Record<string, unknown>[] => [...panes].map(([pane_id, tab_id]) => ({ pane_id, tab_id, workspace_id: 'w1', agent: 'claude', agent_status: 'idle' }));
  const herdr = await startFakeHerdr({
    respond: (request) => {
      if (request.method === 'pane.list') {
        const answer = { result: { type: 'pane_list', panes: list() } };
        const after = result.afterList;
        result.afterList = undefined;
        after?.();
        return answer;
      }
      if (request.method === 'session.snapshot') return { result: { type: 'session_snapshot', snapshot: { panes: list(), agents: list() } } };
      return undefined;
    },
  });
  const git = fakeGit();
  git.add(WORKTREE, { repo: REPO, branch: 'feat/x' });
  git.add(MAIN, { repo: REPO, branch: 'main', main: 'it has the default branch main checked out' });
  const long = new Date(Date.now() - 60_000).toISOString();
  const parent = emptyParent('claude-code', `retire-${path.basename(home)}`, '/work', { paneId: 'w1:p1' });
  // The spawn declared the worktree, as a parent that makes one for its child does, unless a case says otherwise (issues #341, #328).
  parent.children.push({ id: 'c-retire', name: 'feat-x', kind: 'claude', harness: 'claude-code', session: { kind: 'id', value: OWN_SESSION }, paneId: PANE, tabId: TAB, host: 'local', origin: 'spawn', cwd: WORKTREE, startedAt: long, lastStatus: 'idle', statusChangedAt: long, lastBusyAt: long, depth: 1, ownsWorktree: true, ...overrides });
  saveParent(parent);
  const client = new HerdrClient({ socketPath: herdr.socketPath });
  const watchers: Watcher[] = [];
  t.after(async () => {
    for (const watcher of watchers) watcher.stop();
    await herdr.stop();
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const result: World = {
    afterList: undefined,
    herdr,
    git,
    parentId: parent.id,
    panes,
    watcher() {
      const watcher = new Watcher({ client, clientFor: async () => client, parentId: parent.id, onEntries: () => {}, tickMs: 60_000, screenPollMs: 0, retireOps: git, retireBusyRetries: 0 });
      watchers.push(watcher);
      return watcher;
    },
    ctx: (watcher) => ({ client, clientFor: async () => client, parentId: parent.id, watcher, retireOps: git }),
    child: () => readParent(parent.id)?.children.find((entry) => entry.id === 'c-retire') as ChildRecord,
    own: () => readParent(parentId('claude-code', OWN_SESSION)) as ParentRecord,
    holds(ids) {
      const own = emptyParent('claude-code', OWN_SESSION, WORKTREE, { depth: 1, childId: 'c-retire' });
      own.children = ids.map((id) => ({ id, name: id, kind: 'claude', harness: 'claude-code', paneId: `w1:${id}`, tabId: `w1:t-${id}`, host: 'local', origin: 'spawn', cwd: WORKTREE, startedAt: long, lastStatus: 'idle', statusChangedAt: long, lastBusyAt: long, depth: 2 }));
      saveParent(own);
      return own;
    },
    exit() {
      panes.delete(PANE);
      herdr.send({ event: 'pane_exited', data: { pane_id: PANE, exit_code: 0 } });
    },
    log: () => (fs.existsSync(retireLogPath()) ? fs.readFileSync(retireLogPath(), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : []),
  };
  return result;
}

const caller = { childId: 'c-retire', paneId: PANE };

/** Start a watcher, wait for its subscription, and have the child ask to be retired. */
async function requested(w: World, extra: Record<string, unknown> = {}): Promise<{ watcher: Watcher; text: string }> {
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await runBellwetherTool(w.ctx(watcher), RETIRE_TOOL, { reason: 'merged', ...extra }, caller);
  return { watcher, text };
}

test('a clean, merged child that asks to be retired is removed once its pane is gone, and its record says so', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const { watcher, text } = await requested(w);
  assert.match(text, /Retirement requested for feat-x: \/work\/x\/feat-x on branch feat\/x\. Nothing has been removed\./);
  assert.match(text, /Passed now: the worktree is clean; no stash on the branch; branch feat\/x is merged into origin\/main; no other live child stands in it\./);
  assert.doesNotMatch(text, /Failing now/);
  assert.ok(w.child().retireRequestedAt);
  assert.deepEqual(w.child().retireIntent, { worktree: WORKTREE, repo: REPO, branch: 'feat/x', head: 'abc123def456', defaultBranch: 'origin/main', reason: 'merged' });
  assert.deepEqual(w.git.calls, [], 'the request removes nothing');

  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  const child = w.child();
  assert.equal(child.retireOutcome, 'removed');
  assert.ok(child.retiredAt);
  assert.equal(child.retireReason, undefined);
  assert.equal(child.retireStage, 'branch-deleted');
  assert.deepEqual(child.retireHead, { sha: 'abc123def456', branch: 'feat/x' }, 'the head the removal took, which a resume on request rebuilds the worktree at');
  assert.deepEqual(w.git.calls, [`worktree remove ${WORKTREE}`, 'branch -D feat/x']);
  assert.equal(w.git.worktrees.has(WORKTREE), false);
  assert.equal(w.git.worktrees.has(MAIN), true, 'the main worktree stays');
  const log = w.log();
  assert.equal(log.length, 1);
  assert.equal(log[0]?.['outcome'], 'removed');
  assert.equal(log[0]?.['worktree'], WORKTREE);
});


/** The children a retirement must dispose of: two live grandchildren of this session. */
const GRANDCHILDREN = ['gc-a', 'gc-b'];

test('a retirement that would leave two children behind is refused, naming them and the two dispositions', async (t) => {
  const w = await world(t);
  w.holds(GRANDCHILDREN);
  await assert.rejects(requested(w), (error: unknown) => {
    const text = (error as Error).message;
    assert.match(text, /feat-x holds 2 children \(gc-a \(child gc-a\), gc-b \(child gc-b\)\), and a retirement must name what happens to them/);
    assert.match(text, new RegExp(`children: "adopted:${w.parentId}"`));
    assert.match(text, /children: "freed"/);
    assert.match(text, /Nothing was written/);
    return true;
  });
  assert.equal(w.child().retireRequestedAt, undefined, 'nothing was written');
  assert.deepEqual(w.own().children.map((entry) => entry.id), GRANDCHILDREN, 'both children stay where they are');
});

test('a retirement with children: "freed" frees each child, and its record says so', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  w.holds(GRANDCHILDREN);
  const { text } = await requested(w, { children: 'freed' });
  assert.match(text, /Its 2 children were freed: gc-a \(child gc-a\), gc-b \(child gc-b\)/);
  const own = w.own();
  assert.deepEqual(own.children, [], 'both left the register of children');
  assert.deepEqual((own.freed ?? []).map((entry) => entry.id).sort(), GRANDCHILDREN, 'both are freed');
  assert.deepEqual(w.child().childrenDisposition?.kind, 'freed');
  assert.deepEqual(w.child().childrenDisposition?.childIds, GRANDCHILDREN);
});

test('a retirement frees a child that already exited, which no session would answer', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const own = w.holds([GRANDCHILDREN[0] as string]);
  const gone = new Date(Date.now() - 60_000).toISOString();
  own.children[0] = { ...(own.children[0] as ChildRecord), exitedAt: gone, paneEnd: { pane: 'w1:gc-a', how: 'exited', at: gone } };
  saveParent(own);
  const { text } = await requested(w, { children: 'freed' });
  assert.match(text, /Its 1 child was freed: gc-a \(child gc-a\)/);
  assert.deepEqual(w.own().children, []);
  assert.deepEqual((w.own().freed ?? []).map((entry) => entry.id), [GRANDCHILDREN[0]]);
});

test('a retirement with children: "adopted" hands both to the grandparent, and the tree shows them once', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  w.holds(GRANDCHILDREN);
  const { text } = await requested(w, { children: `adopted:${w.parentId}` });
  assert.match(text, new RegExp(`Its 2 children went to the claude-code session ${w.parentId} \\(their grandparent\\)`));
  const grandparent = readParent(w.parentId) as ParentRecord;
  assert.deepEqual(grandparent.children.map((entry) => entry.id).sort(), ['c-retire', ...GRANDCHILDREN].sort());
  assert.equal(grandparent.children.filter((entry) => entry.id === 'gc-a').length, 1, 'the tree shows gc-a once');
  assert.deepEqual(w.own().children, [], 'the retiring session holds no children after it');
  const disposition = w.child().childrenDisposition;
  assert.equal(disposition?.kind, 'adopted');
  assert.equal(disposition?.kind === 'adopted' ? disposition.to : undefined, w.parentId);
  assert.deepEqual(disposition?.childIds, GRANDCHILDREN);
  const adopted = grandparent.children.find((entry) => entry.id === 'gc-a') as ChildRecord;
  assert.equal(adopted.depth, 1, 'the grandparent is one generation up');
  assert.equal(adopted.origin, 'adopt', 'the grandparent did not start it');
});

test('children: "adopted" names the grandparent, so one word accepts the default', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  w.holds(GRANDCHILDREN);
  const { text } = await requested(w, { children: 'adopted' });
  assert.match(text, /Its 2 children went to the claude-code session/);
  assert.deepEqual(readParent(w.parentId)?.children.map((entry) => entry.id).sort(), ['c-retire', ...GRANDCHILDREN].sort());
});

test('an adoption to a session that has exited is refused, with the reason', async (t) => {
  const w = await world(t);
  w.holds(GRANDCHILDREN);
  // A peer of the retiring child, whose own registry says its pane closed.
  const gone = emptyParent('claude-code', 'session-gone', '/work', { paneId: 'w1:p7' });
  gone.paneEnd = { pane: 'w1:p7', how: 'exited', at: new Date(Date.now() - 60_000).toISOString() };
  saveParent(gone);
  addPeer({ address: 'c-retire', name: 'feat-x' }, { address: gone.id, name: gone.id, token: 't'.repeat(64), since: new Date().toISOString(), relation: 'freed-child', host: 'local', registryId: gone.id });
  await assert.rejects(requested(w, { children: `adopted:${gone.id}` }), (error: unknown) => {
    const text = (error as Error).message;
    assert.match(text, new RegExp(`${gone.id} cannot take feat-x's children: its pane w1:p7 exited at`));
    assert.match(text, /Nothing was written/);
    return true;
  });
  assert.deepEqual(w.own().children.map((entry) => entry.id), GRANDCHILDREN);
});

test('an adoption to the retiring session itself is refused, with the reason', async (t) => {
  const w = await world(t);
  w.holds(GRANDCHILDREN);
  await assert.rejects(requested(w, { children: 'adopted:c-retire' }), /feat-x cannot adopt its own children: "c-retire" is the retiring session itself\. Nothing was written\./);
  assert.deepEqual(w.own().children.map((entry) => entry.id), GRANDCHILDREN);
});

test('a children value that is neither disposition is refused, naming both', async (t) => {
  const w = await world(t);
  w.holds(GRANDCHILDREN);
  await assert.rejects(requested(w, { children: 'orphaned' }), /children takes "freed", or "adopted" for your parent \(the grandparent\) or "adopted:<peer address>", and "orphaned" is none of them\. Nothing was written\./);
});

test('a retirement with no children needs no disposition', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const { text } = await requested(w);
  assert.doesNotMatch(text, /children/);
  assert.equal(w.child().childrenDisposition, undefined);
});

test('a pull request merged by squash counts as safe', async (t) => {
  const w = await world(t);
  w.git.mergedPrs.add(`${REPO}:feat/x`);
  const { watcher } = await requested(w);
  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'removed');
});

test('a dirty worktree is refused, recorded, and left untouched', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  w.git.worktrees.get(WORKTREE)?.dirty.push(' M src/a.ts', '?? notes.md');
  const { watcher, text } = await requested(w);
  assert.match(text, /Failing now: the worktree has 2 uncommitted path\(s\): {2}M src\/a\.ts, \?\? notes\.md\. Fix these before you exit/);
  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  const child = w.child();
  assert.equal(child.retireOutcome, 'refused');
  assert.match(child.retireReason ?? '', /^condition 2 \(clean\): \/work\/x\/feat-x has 2 uncommitted path\(s\).*Commit or discard them/);
  assert.deepEqual(w.git.calls, []);
  assert.equal(w.git.worktrees.has(WORKTREE), true);
  assert.equal(w.git.branches.has(`${REPO}:feat/x`), true);
  assert.equal(w.log()[0]?.['outcome'], 'refused');
});

test('a stash left on the branch is refused', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  w.git.stashList.set(`${REPO}:feat/x`, ['On feat/x: half done']);
  const { watcher } = await requested(w);
  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.match(w.child().retireReason ?? '', /^condition 2 \(stash\): 1 stash entry on feat\/x/);
  assert.deepEqual(w.git.calls, []);
});

test('an unmerged and unpushed branch is refused, naming the reason', async (t) => {
  const w = await world(t);
  const { watcher, text } = await requested(w);
  assert.match(text, /Failing now: branch feat\/x has 1 commit\(s\) on no remote, is not merged into origin\/main/);
  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  const child = w.child();
  assert.equal(child.retireOutcome, 'refused');
  assert.match(child.retireReason ?? '', /^condition 3 \(work is safe\): branch feat\/x has 1 commit\(s\) on no remote, is not merged into origin\/main, and no merged pull request has its tip.*Push the branch or merge it/);
  assert.deepEqual(w.git.calls, []);
  assert.equal(w.git.worktrees.has(WORKTREE), true);
});

test('a process still working inside the worktree is refused, naming it', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  w.git.worktrees.get(WORKTREE)?.busy.push(4242);
  const { watcher } = await requested(w);
  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.match(w.child().retireReason ?? '', /^condition 4 \(no process inside\): process\(es\) 4242 have their working directory in \/work\/x\/feat-x/);
  assert.deepEqual(w.git.calls, []);
});

test("a worktree that another parent's live child stands in is refused, naming that child, and nothing is removed (issue #189)", async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  // Another session's child runs in a folder inside the worktree, with no process the table shows there.
  const other = emptyParent('pi', `other-${path.basename(w.parentId)}`, '/work', { paneId: 'w1:p8' });
  const long = new Date(Date.now() - 60_000).toISOString();
  other.children.push({ id: 'c-tenant', name: 'scratch-kid', kind: 'pi', harness: 'pi', paneId: 'w1:p9', tabId: 'w1:t9', host: 'local', origin: 'spawn', cwd: `${WORKTREE}/scratchpad`, startedAt: long, lastStatus: 'working', statusChangedAt: long, lastBusyAt: long, depth: 1 });
  saveParent(other);
  const { watcher, text } = await requested(w);
  assert.match(text, /Failing now: .*live child scratch-kid \(child c-tenant in pane w1:p9, of the pi session other-[^)]+\) at \/work\/x\/feat-x\/scratchpad still stands in it/);
  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'refused');
  assert.match(w.child().retireReason ?? '', /^condition 4 \(no live child inside\): live child scratch-kid \(child c-tenant in pane w1:p9, of the pi session other-[^)]+\) at \/work\/x\/feat-x\/scratchpad still stands in \/work\/x\/feat-x/);
  assert.deepEqual(w.git.calls, [], 'nothing removed while a live child stands in the worktree');
  assert.ok(w.git.worktrees.has(WORKTREE));
});

test('a child that stood in the worktree and has exited no longer holds it', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const long = new Date(Date.now() - 60_000).toISOString();
  const record = readParent(w.parentId);
  assert.ok(record);
  record.children.push({ id: 'c-gone', name: 'gone-kid', kind: 'pi', harness: 'pi', paneId: 'w1:p9', tabId: 'w1:t9', host: 'local', origin: 'spawn', cwd: WORKTREE, startedAt: long, lastStatus: 'idle', statusChangedAt: long, lastBusyAt: long, depth: 1, exitedAt: long });
  saveParent(record);
  const { watcher } = await requested(w);
  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'removed');
});

test('a child whose pane is still alive gets no cleanup', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const { watcher } = await requested(w);
  // No exit event: the child asked, but it still runs.
  await new Promise((resolve) => setTimeout(resolve, 200));
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, undefined);
  watcher.stop();

  // A record marked exited while herdr still lists the tab is not gone either.
  updateChild(w.parentId, 'c-retire', (entry) => {
    runEnds(entry, { at: new Date().toISOString() });
  });
  w.panes.delete(PANE);
  w.panes.set('w1:p6', TAB);
  const restarted = w.watcher();
  restarted.start();
  await restarted.retirements();
  assert.equal(w.child().retireOutcome, undefined, 'still pending, not refused');
  assert.ok(w.child().retireRequestedAt);
  assert.deepEqual(w.git.calls, []);
  assert.deepEqual(w.log(), []);
});

test('the main worktree of a repository is never removed, whoever asks', async (t) => {
  const w = await world(t, { cwd: MAIN });
  w.git.merged.add(`${REPO}:main`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  // The request counts, so the parent reads that the child is done, and the
  // record says why the directory stays (issues #328, #341).
  const asked = await runBellwetherTool(w.ctx(watcher), RETIRE_TOOL, {}, caller);
  assert.match(asked, /Retirement requested for feat-x: \/work\/x\/main stays in place, because \/work\/x\/main is the repository's main worktree \(it has the default branch main checked out\), and Bellwether never removes a main worktree, whoever asks\. Nothing has been removed\./);
  assert.ok(w.child().retireRequestedAt);
  assert.match(w.child().retireIntent?.kept ?? '', /never removes a main worktree/);
  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'refused');
  assert.match(w.child().retireReason ?? '', /never removes a main worktree/);
  assert.match(retireLine(w.child()) ?? '', /^Retirement left worktree \/work\/x\/main and branch main in place, because \/work\/x\/main is the repository's main worktree/);
  assert.deepEqual(w.git.calls, []);
  assert.equal(w.git.worktrees.has(MAIN), true);
  watcher.stop();

  // A record written by hand to point the cleanup at the main worktree.
  const hand = await world(t, { cwd: MAIN });
  updateChild(hand.parentId, 'c-retire', (entry) => {
    keepRetirement(entry, { retireRequestedAt: new Date().toISOString(), retireIntent: { worktree: MAIN, repo: REPO, branch: 'main', head: 'abc123def456' } });
    runEnds(entry, { at: new Date().toISOString() });
  });
  hand.panes.clear();
  const restarted = hand.watcher();
  restarted.start();
  await until('the outcome', () => hand.child().retireOutcome);
  await restarted.retirements();
  assert.equal(hand.child().retireOutcome, 'refused');
  assert.match(hand.child().retireReason ?? '', /^condition 2 \(main worktree\)/);
  assert.deepEqual(hand.git.calls, []);
  assert.equal(hand.git.worktrees.has(MAIN), true);
});

// A parent's worktree is not its child's to retire, whoever stands in it
// (issues #341 and #328). Only the spawn's claim, `owns_worktree`, puts a
// directory in retirement's hands.

test('a child in a directory its spawn did not give it keeps it, and the request records that it is done (issue #341)', async (t) => {
  const w = await world(t, { ownsWorktree: undefined });
  w.git.merged.add(`${REPO}:feat/x`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  // The request used to be refused with nothing written, and the parent never
  // learned the child was done. It now records itself and keeps the directory
  // (issues #341, #328).
  const asked = await runBellwetherTool(w.ctx(watcher), RETIRE_TOOL, {}, caller);
  assert.match(asked, /Retirement requested for feat-x: \/work\/x\/feat-x stays in place, because \/work\/x\/feat-x is not a worktree the record says is the child's to retire/);
  assert.ok(w.child().retireRequestedAt);
  assert.match(w.child().retireIntent?.kept ?? '', /may belong to another session/);
  assert.equal(w.child().retireIntent?.branch, 'feat/x');
  assert.ok(w.git.worktrees.has(WORKTREE), 'the directory the parent may be working in stays');
  assert.deepEqual(w.git.calls, []);

  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'refused');
  assert.match(retireLine(w.child()) ?? '', /^Retirement left worktree \/work\/x\/feat-x and branch feat\/x in place, because \/work\/x\/feat-x is not a worktree the record says is the child's to retire/);
  assert.deepEqual(w.git.calls, []);
  assert.ok(w.git.worktrees.has(WORKTREE));
});

test('a stopped child in the shared reference checkout is told it stays, never to remove it (issue #328)', async (t) => {
  const w = await world(t, { cwd: MAIN, ownsWorktree: undefined });
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  assert.match(text, /^Closed feat-x\. Retirement leaves \/work\/x\/main in place: it is the repository's main worktree/);
  assert.match(text, /Bellwether never removes a main worktree/);
  assert.doesNotMatch(text, /Remove it by hand/);
  assert.deepEqual(w.git.calls, []);
});

test('a child that made its own worktree is retired with it, even from the shared reference checkout (issue #341)', async (t) => {
  const own = '/work/x/own';
  const w = await world(t, { cwd: MAIN, ownsWorktree: undefined });
  w.git.add(own, { repo: REPO, branch: 'feat/own' });
  w.git.merged.add(`${REPO}:feat/own`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await runBellwetherTool(w.ctx(watcher), RETIRE_TOOL, { worktree: own, reason: 'merged' }, caller);
  assert.match(text, /Retirement requested for feat-x: \/work\/x\/own on branch feat\/own/);
  assert.equal(w.child().retireIntent?.worktree, own);
  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'removed', w.child().retireReason);
  assert.deepEqual(w.git.calls, [`worktree remove ${own}`, 'branch -D feat/own']);
  assert.ok(w.git.worktrees.has(MAIN), 'the shared checkout stays');
});

test('a daemon restarted after the worktree is removed finishes the job, and does not repeat a completed removal', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  // The first daemon dies while it deletes the branch: the call never returns.
  let release: () => void = () => {};
  w.git.override.deleteBranch = () => new Promise<void>((resolve) => (release = resolve));
  const { watcher } = await requested(w);
  w.exit();
  await until('the worktree removal', () => (w.child().retireStage === 'worktree-removed' ? true : undefined));
  watcher.stop();
  assert.deepEqual(w.git.calls, [`worktree remove ${WORKTREE}`]);
  assert.equal(w.child().retireOutcome, undefined);
  // A daemon that dies mid-removal leaves the child lock behind, naming a process
  // that no longer runs, and the next daemon takes it over (issue #211).
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const lock = childLockPath('c-retire');
  const held = JSON.parse(fs.readFileSync(lock, 'utf8')) as { purpose: string };
  assert.match(held.purpose, /retirement of feat-x/, 'the first daemon held the child lock while it removed');
  fs.writeFileSync(lock, `${JSON.stringify({ ...held, pid: dead })}\n`);

  delete w.git.override.deleteBranch;
  const second = w.watcher();
  second.start();
  await until('the outcome', () => w.child().retireOutcome);
  await second.retirements();
  assert.equal(w.child().retireOutcome, 'removed');
  assert.deepEqual(w.git.calls, [`worktree remove ${WORKTREE}`, 'branch -D feat/x'], 'the worktree is removed once');
  second.stop();

  // A third start finds nothing left to do.
  const third = w.watcher();
  third.start();
  await third.retirements();
  assert.deepEqual(w.git.calls, [`worktree remove ${WORKTREE}`, 'branch -D feat/x']);
  assert.equal(w.log().length, 1, 'one log line per outcome');
  release();
});

test('the request tool refuses when the child environment names no child record', async (t) => {
  const w = await world(t);
  const watcher = w.watcher();
  await assert.rejects(runBellwetherTool(w.ctx(watcher), RETIRE_TOOL, {}, { paneId: 'w9:p9' }), /its environment carries no BELLWETHER_CHILD, so it is not a child Bellwether spawned\. Nothing was written\./);
  await assert.rejects(runBellwetherTool(w.ctx(watcher), RETIRE_TOOL, {}, { childId: 'c-unknown' }), /child id c-unknown, which no registry on this machine holds/);
  assert.equal(w.child().retireRequestedAt, undefined);
  // The adapters offer the tool only to a session whose environment carries BELLWETHER_CHILD.
  const names = (env: { parent?: string; child?: string }): string[] => toolsFor(env).map((tool) => tool.name);
  assert.ok(!names({}).includes(RETIRE_TOOL));
  assert.ok(!names({ parent: 'pi-p' }).includes(RETIRE_TOOL));
  assert.ok(names({ parent: 'pi-p', child: 'c-1' }).includes(RETIRE_TOOL));
  assert.ok(names({ parent: 'pi-p', child: 'c-1' }).includes('parent_report'));
});

test('an adopted child and a child on another host are out of bounds', async (t) => {
  const adopted = await world(t, { origin: 'adopt' });
  await assert.rejects(runBellwetherTool(adopted.ctx(adopted.watcher()), RETIRE_TOOL, {}, caller), /feat-x was adopted, not spawned by Bellwether/);
  assert.equal(adopted.child().retireRequestedAt, undefined);

  // A record that asks anyway is refused by the cleanup, with nothing touched.
  updateChild(adopted.parentId, 'c-retire', (entry) => {
    keepRetirement(entry, { retireRequestedAt: new Date().toISOString(), retireIntent: { worktree: WORKTREE, repo: REPO, branch: 'feat/x', head: 'abc123def456' } });
    runEnds(entry, { at: new Date().toISOString() });
  });
  adopted.git.merged.add(`${REPO}:feat/x`);
  adopted.panes.clear();
  const watcher = adopted.watcher();
  watcher.start();
  await until('the outcome', () => adopted.child().retireOutcome);
  await watcher.retirements();
  assert.match(adopted.child().retireReason ?? '', /^out of bounds: feat-x was adopted/);
  assert.deepEqual(adopted.git.calls, []);
});

// Issue #256: retirement follows how the parent holds the child now, not how
// the child first came to it. A resume starts the harness in a tab Bellwether
// opened, so the parent holds the child as one it started.
test('an adopted child that a resume brought back retires as a child Bellwether started, and is out of bounds again once its session comes back under an adoption', async (t) => {
  const w = await world(t, { origin: 'adopt', resumedAt: new Date().toISOString(), launchedAt: new Date().toISOString() });
  w.git.merged.add(`${REPO}:feat/x`);
  const { watcher, text } = await requested(w);
  assert.match(text, /Retirement requested for feat-x: \/work\/x\/feat-x on branch feat\/x\. Nothing has been removed\./);
  assert.equal(w.child().origin, 'adopt', 'the record keeps how the child first came to the parent');
  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'removed', w.child().retireReason);

  // The same session, taken up again by an adoption, runs in a process Bellwether did not start.
  const again = await world(t, { origin: 'adopt', resumedAt: new Date().toISOString(), launchedAt: new Date().toISOString() });
  updateChild(again.parentId, 'c-retire', (entry) => backInPane(entry, { paneId: PANE, agentStatus: 'idle', tabId: TAB, workspaceId: 'w1' }));
  assert.equal(again.child().launchedAt, undefined);
  await assert.rejects(runBellwetherTool(again.ctx(again.watcher()), RETIRE_TOOL, {}, caller), /feat-x was adopted, not spawned by Bellwether/);
});

test('a child on another host cannot ask', async (t) => {
  const remote = await world(t, { host: 'hawthorne' });
  await assert.rejects(runBellwetherTool(remote.ctx(remote.watcher()), RETIRE_TOOL, {}, { childId: 'c-retire' }), /runs on machine hawthorne, and this daemon only cleans up after children on its own machine/);
  assert.equal(remote.child().retireRequestedAt, undefined);
});

// agent_stop and herdr's pane_closed are two notices of one fact: the parent
// closed the child's tab. Whichever lands first, the cleanup runs once, with
// no daemon restart. Issue #120.

/** Run agent_stop through a herdr client whose tab.close runs `after` once herdr answers. */
async function stop(w: World, watcher: Watcher, after: () => Promise<void> | void = () => {}, args: Record<string, unknown> = {}): Promise<string> {
  const closing = new HerdrClient({ socketPath: w.herdr.socketPath });
  const close = closing.tabClose.bind(closing);
  closing.tabClose = async (tabId) => {
    await close(tabId);
    await after();
  };
  return runBellwetherTool({ ...w.ctx(watcher), client: closing, clientFor: async () => closing }, 'agent_stop', { child: 'feat-x', ...args });
}

test('agent_stop of a child that holds children is refused without a disposition, and closes nothing', async (t) => {
  const w = await world(t);
  w.holds(GRANDCHILDREN);
  const watcher = w.watcher();
  await assert.rejects(stop(w, watcher), (error: unknown) => {
    const text = (error as Error).message;
    assert.match(text, /feat-x holds 2 children \(gc-a \(child gc-a\), gc-b \(child gc-b\)\), and closing feat-x must name what happens to them/);
    assert.match(text, /children: "adopted" to take them as your own children/);
    assert.match(text, /children: "freed"/);
    return true;
  });
  assert.equal(w.child().exitedAt, undefined, 'the child was not closed');
  assert.equal(w.panes.has(PANE), true, 'its pane still runs');
  assert.deepEqual(w.own().children.map((entry) => entry.id), GRANDCHILDREN, 'both children stay where they are');
});

test('agent_stop with children: "adopted" takes them as the caller\'s own children', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  w.holds(GRANDCHILDREN);
  const watcher = w.watcher();
  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  }, { children: 'adopted' });
  assert.match(text, new RegExp(`Its 2 children went to the claude-code session ${w.parentId} \\(their grandparent\\)`));
  const mine = readParent(w.parentId) as ParentRecord;
  assert.deepEqual(mine.children.map((entry) => entry.id).sort(), ['c-retire', ...GRANDCHILDREN].sort());
  assert.deepEqual(w.own().children, [], 'the closed child holds no children after it');
});

test('agent_stop first, pane_closed second: a child that asked to be retired is retired without a daemon restart', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const { watcher } = await requested(w);
  // herdr answers tab.close before it drops the pane from its list, so the stop's own attempt waits.
  const text = await stop(w, watcher);
  assert.equal(text, 'Closed feat-x. Retirement pending: Bellwether removes worktree /work/x/feat-x and branch feat/x once herdr no longer lists the pane, if it can still prove the work merged. agent_list and retire.log show the outcome.');
  await watcher.retirements();
  assert.ok(w.child().exitedAt, 'the stop marks the child exited');
  assert.equal(w.child().retireOutcome, undefined, 'the pane is still listed, so nothing is removed yet');
  assert.deepEqual(w.git.calls, []);

  w.panes.delete(PANE);
  w.herdr.send({ event: 'pane_closed', data: { pane_id: PANE, tab_id: TAB } });
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'removed');
  assert.deepEqual(w.git.calls, [`worktree remove ${WORKTREE}`, 'branch -D feat/x']);
  assert.deepEqual(w.log().map((line) => line['outcome']), ['removed'], 'retire.log gets one line');
});

test('agent_stop alone retires the child when herdr drops the pane at once and no pane_closed reaches the watcher', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const { watcher } = await requested(w);
  await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'removed');
  assert.deepEqual(w.log().map((line) => line['outcome']), ['removed']);

  // A late pane_closed finds the work done: no second removal, no second line.
  w.herdr.send({ event: 'pane_closed', data: { pane_id: PANE, tab_id: TAB } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await watcher.retirements();
  assert.deepEqual(w.git.calls, [`worktree remove ${WORKTREE}`, 'branch -D feat/x']);
  assert.equal(w.log().length, 1);
});

test('pane_closed first, agent_stop second: the child is retired once, and the stop does not wait for anything', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const { watcher } = await requested(w);
  // herdr's event for the close reaches the watcher before tab.close answers the stop.
  await stop(w, watcher, async () => {
    w.panes.delete(PANE);
    w.herdr.send({ event: 'pane_closed', data: { pane_id: PANE, tab_id: TAB } });
    await until('the watcher to see the close', () => w.child().exitedAt);
  });
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'removed');
  assert.deepEqual(w.git.calls, [`worktree remove ${WORKTREE}`, 'branch -D feat/x']);
  assert.deepEqual(w.log().map((line) => line['outcome']), ['removed'], 'retire.log gets one line');
});

// A parent's agent_stop is a retirement too: the child never has to remove
// the directory its harness runs every command from. Issue #143.

test('agent_stop retires a child that never asked, once its branch is merged, and the stop line says so', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  assert.equal(text, 'Closed feat-x. Retired: removed worktree /work/x/feat-x and branch feat/x, because branch feat/x is merged into origin/main.');
  const child = w.child();
  assert.equal(child.retireOutcome, 'removed');
  assert.equal(child.retireProof, 'branch feat/x is merged into origin/main');
  assert.equal(child.retireIntent?.reason, 'agent_stop by the parent');
  assert.deepEqual(w.git.calls, [`worktree remove ${WORKTREE}`, 'branch -D feat/x']);
  assert.ok(w.git.calls.every((call) => !call.includes('--force')), 'no case runs git worktree remove --force');
  assert.deepEqual(w.log().map((line) => [line['outcome'], line['proof']]), [['removed', 'branch feat/x is merged into origin/main']]);
  const listed = await runBellwetherTool(w.ctx(watcher), 'agent_list', {});
  assert.equal(listed.split('\n')[1]?.split('\t')[3], 'exited, retired');
  // The worktree is gone because Bellwether removed it, so agent_read gives the retire line, not a warning.
  w.git.override.inspect = async () => ({ error: 'unreachable' });
  const read = await runBellwetherTool(w.ctx(watcher), 'agent_read', { child: 'feat-x' }).catch((error: unknown) => String(error));
  assert.match(read, /^Retired: removed worktree \/work\/x\/feat-x and branch feat\/x, because branch feat\/x is merged into origin\/main\./);
  // A resume would start the child where nothing is left, so it is refused by name.
  updateChild(w.parentId, 'c-retire', (entry) => {
    sessionSeen(entry, { kind: 'id', value: 'session-feat-x' });
  });
  await assert.rejects(runBellwetherTool(w.ctx(watcher), 'agent_spawn', { resume: 'feat-x' }), /feat-x's working directory \/work\/x\/feat-x no longer exists: retirement removed it at .*, so Bellwether refused to resume the child there\./);
});

test('a branch whose commits are all on the remote counts as merged', async (t) => {
  const w = await world(t);
  w.git.onRemote.add(`${REPO}:feat/x`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  assert.equal(text, 'Closed feat-x. Retired: removed worktree /work/x/feat-x and branch feat/x, because every commit on branch feat/x is on a remote branch.');
  assert.deepEqual(w.git.calls, [`worktree remove ${WORKTREE}`, 'branch -D feat/x']);
});

test('agent_stop leaves a worktree whose branch has unpushed commits, and the stop line says why', async (t) => {
  const w = await world(t);
  w.git.unpushed.set(`${REPO}:feat/x`, 2);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  assert.equal(text, 'Closed feat-x. Retirement left worktree /work/x/feat-x and branch feat/x in place, because Bellwether could not prove the work merged: branch feat/x has 2 commit(s) on no remote, is not merged into origin/main, and no merged pull request has its tip abc123def456, so its work may exist nowhere else. Push the branch or merge it, then remove the worktree and the branch by hand.');
  assert.equal(w.child().retireOutcome, 'refused');
  assert.deepEqual(w.git.calls, []);
  assert.equal(w.git.worktrees.has(WORKTREE), true);
  assert.equal(w.git.branches.has(`${REPO}:feat/x`), true);
  assert.deepEqual(w.log().map((line) => line['outcome']), ['refused']);
});

test('agent_stop leaves a working directory that is not a git worktree, and a main worktree, and says so', async (t) => {
  const plain = await world(t, { cwd: '/work/notes' });
  plain.git.dirs.add('/work/notes');
  const watcher = plain.watcher();
  watcher.start();
  await plain.herdr.waitFor('events.subscribe');
  const text = await stop(plain, watcher, () => {
    plain.panes.delete(PANE);
  });
  assert.equal(text, 'Closed feat-x. Its working directory /work/notes is not a git worktree, so retirement leaves it in place.');
  assert.equal(plain.child().retireRequestedAt, undefined);
  assert.deepEqual(plain.log(), []);

  const main = await world(t, { cwd: MAIN });
  const mainWatcher = main.watcher();
  mainWatcher.start();
  await main.herdr.waitFor('events.subscribe');
  const mainText = await stop(main, mainWatcher, () => {
    main.panes.delete(PANE);
  });
  assert.equal(mainText, "Closed feat-x. Retirement leaves /work/x/main in place: it is the repository's main worktree (it has the default branch main checked out), and Bellwether never removes a main worktree.");
  assert.deepEqual(main.git.calls, []);
});

test('a child whose working directory is gone is named by agent_read and request_retirement, and agent_stop still closes it', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  // The child removed its own worktree: the directory and the worktree entry are gone, the record still names it.
  w.git.worktrees.delete(WORKTREE);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const gone = "feat-x's working directory /work/x/feat-x no longer exists. A harness that starts each command there, as pi does, now fails every shell command; the child's Bellwether tools still work, so it can still call parent_report, and agent_stop still closes it.";

  const read = await runBellwetherTool(w.ctx(watcher), 'agent_read', { child: 'feat-x' });
  assert.equal(read.split('\n')[0], gone);

  await assert.rejects(runBellwetherTool(w.ctx(watcher), RETIRE_TOOL, {}, caller), (error: Error) => {
    assert.equal(error.message, 'The worktree check failed: Your working directory /work/x/feat-x no longer exists, so a harness that starts each command there fails every shell command, and there is no worktree left to retire. Call parent_report, which needs no shell, to tell your parent, and ask it to close you with agent_stop. Nothing was written.');
    return true;
  });
  assert.equal(w.child().retireRequestedAt, undefined);

  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  assert.equal(text, "Closed feat-x. feat-x's working directory /work/x/feat-x no longer exists, so retirement had no worktree left to remove.");
  assert.ok(w.child().exitedAt);
  assert.deepEqual(w.git.calls, []);
});

test('a pane_closed that lands while the stop is still checking the pane gets the cleanup a second look', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const { watcher } = await requested(w);
  // The stop's pass reads the pane as listed; herdr drops it and sends the event before that pass ends.
  w.afterList = () => {
    w.panes.delete(PANE);
    w.herdr.send({ event: 'pane_closed', data: { pane_id: PANE, tab_id: TAB } });
  };
  await stop(w, watcher);
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'removed');
  assert.deepEqual(w.log().map((line) => line['outcome']), ['removed']);
});

// herdr reuses a pane id once its agent ends. A retired child keeps its old
// pane id on its record, and a session adopted later in that pane must answer
// to its adopter by every route: the report routing and the adopted-session
// lookup agree, and neither picks the retired child. Issue #143 with #152.
test('a retired child and a session adopted later in the same pane id agree on the adopter as the parent', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  assert.equal(w.child().retireOutcome, 'removed');
  assert.equal(w.child().paneId, PANE, 'the retired record keeps its old pane id');

  const adopter = emptyParent('claude-code', `adopter-${path.basename(w.parentId)}`, '/work', { paneId: 'w1:p2' });
  const long = new Date(Date.now() - 60_000).toISOString();
  adopter.children.push({ id: 'c-adopted', name: 'by-hand', kind: 'pi', harness: 'pi', paneId: PANE, host: 'local', origin: 'adopt', cwd: '/work/other', startedAt: long, lastStatus: 'idle', statusChangedAt: long, lastBusyAt: long, depth: 1, session: { kind: 'path', value: '/sessions/by-hand.jsonl' } });
  saveParent(adopter);

  assert.deepEqual(adoptedParentOf({ paneId: PANE, session: 'by-hand' }), { parentId: adopter.id, childId: 'c-adopted', name: 'by-hand', where: 'here' });
  const routed = childOfCaller({ paneId: PANE });
  assert.equal(routed?.parent.id, adopter.id);
  assert.equal(routed?.child.id, 'c-adopted');

  // The adopted session gets parent_report but never request_retirement, and asking anyway writes nothing.
  await assert.rejects(runBellwetherTool(w.ctx(watcher), RETIRE_TOOL, {}, { paneId: PANE }), /carries no BELLWETHER_CHILD/);
  assert.equal(readParent(adopter.id)?.children[0]?.retireRequestedAt, undefined);
});

test('a read declined just before retirement reaches the parent with the exit, and the retired record keeps it', async (t) => {
  // The watcher declined a read, and the child asked to be retired before any event carried the decline.
  const declined: DialogDecision = {
    dialog: 'outside-read',
    name: 'the question about a read outside the working directories',
    question: 'Allow this read outside the working directories?',
    answer: 'No, and ask again next time',
    decided: 'declined the read, which is outside the directories its launch allowed, and saved nothing to the settings',
    keys: ['3'],
    at: new Date().toISOString(),
    by: 'watcher',
    outcome: 'declined',
    path: '/srv/example-other/eslint.config.js',
  };
  const w = await world(t, { decisions: [declined] });
  w.git.merged.add(`${REPO}:feat/x`);
  const { watcher } = await requested(w);

  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'removed');
  assert.equal(w.git.worktrees.has(WORKTREE), false, 'the worktree is gone');

  // The exit event carries the decline, once.
  const exited = await until('the exit event', () => watcher.outboxEntries().find((entry) => entry.event === 'exited'));
  assert.match(exited.text, /Bellwether declined feat-x \([^)]*\)'s read of \/srv\/example-other\/eslint\.config\.js/);
  // The record outlives the worktree: the decision is still there, marked told.
  const kept = w.child().decisions;
  assert.equal(kept?.length, 1);
  assert.equal(kept?.[0]?.outcome, 'declined');
  assert.equal(kept?.[0]?.path, '/srv/example-other/eslint.config.js');
  assert.equal(kept?.[0]?.told, true);
});

// A parent's stop of a moved child retires the worktree the child left on the
// parent's machine, as the child's own request does (issue #243). The child's
// host is the machine it moved to, so the stop must not treat the whole child
// as out of bounds: the worktree it left here and its proofs are here.

const FAR = '/far/x/feat-x';
const movedAway = (): Partial<ChildRecord> => ({ host: 'hawthorne', cwd: FAR, departures: [{ host: 'local', at: new Date(Date.now() - 60_000).toISOString(), cwd: WORKTREE, verb: 'move', owned: true }], movedFrom: { host: 'local', at: new Date(Date.now() - 60_000).toISOString(), cwd: WORKTREE, verb: 'move', owned: true } });

test("agent_stop of a moved child retires the worktree it left on the parent's machine, and names the one on the far machine (issue #243)", async (t) => {
  const w = await world(t, movedAway());
  w.git.merged.add(`${REPO}:feat/x`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  const child = w.child();
  assert.equal(child.retireIntent?.worktree, WORKTREE);
  assert.equal(child.retireIntent?.movedAway, 'hawthorne');
  assert.equal(child.retireIntent?.reason, 'agent_stop by the parent');
  // The child's worktree on hawthorne stays, so the record must not say the retirement removed everything (issue #273).
  assert.equal(child.retireOutcome, 'partial');
  assert.deepEqual(w.git.calls, [`worktree remove ${WORKTREE}`, 'branch -D feat/x']);
  assert.ok(text.startsWith('Closed feat-x. Retired in part: removed worktree /work/x/feat-x and branch feat/x'), text);
  assert.ok(text.includes(`${FAR}`) && text.includes('hawthorne'), `the stop names the worktree left on the far machine: ${text}`);
  assert.equal(child.departures, undefined, 'the retired place leaves the list');
});

test('agent_stop of a moved child leaves the worktree it left here when its work is not safe, and says why (issue #243)', async (t) => {
  const w = await world(t, movedAway());
  w.git.unpushed.set(`${REPO}:feat/x`, 1);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  assert.equal(w.child().retireOutcome, 'refused');
  assert.deepEqual(w.git.calls, []);
  assert.match(text, /Retirement left worktree \/work\/x\/feat-x and branch feat\/x in place, because Bellwether could not prove the work merged/);
});

test('agent_stop of a child that only ever ran on another machine asks for its far worktree, and without a relay refuses it by machine and directory (issues #243, #242)', async (t) => {
  const w = await world(t, { host: 'hawthorne', cwd: FAR });
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  assert.equal(w.child().retireIntent?.worktree, undefined);
  const far = w.child().retireIntent?.far?.[0];
  assert.equal(far?.outcome, 'refused');
  assert.ok(far?.refusal?.includes(FAR) && far.refusal.includes('hawthorne'), far?.refusal);
  assert.deepEqual(w.git.calls, [], 'nothing is removed on a guess');
  assert.ok(text.includes(FAR) && text.includes('hawthorne'), text);
});

test('a far worktree that this daemon could not read is refused without an instruction to remove it (issue #328)', async (t) => {
  // The child's directory is on hawthorne, where this daemon cannot look, so it cannot tell a child's
  // worktree from the shared checkout the fleet keeps. It must not put a path in a removal sentence.
  const w = await world(t, { host: 'hawthorne', cwd: FAR });
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  assert.doesNotMatch(text, /Remove it by hand/i, `no instruction to delete a directory nothing here read: ${text}`);
  assert.doesNotMatch(text, /remove it|delete it/i, text);
  assert.match(text, /stays in place/, text);
  assert.match(text, /removes nothing it has not read/, text);
  // The record keeps the same refusal, so agent_list and retire.log do not instruct either.
  const far = w.child().retireIntent?.far?.[0];
  assert.doesNotMatch(far?.refusal ?? '', /Remove it by hand/i, far?.refusal);
  assert.match(far?.refusal ?? '', /removes nothing it has not read/, far?.refusal);
  const line = w.log().find((entry) => entry['far']);
  assert.doesNotMatch(String(line?.['reason'] ?? ''), /Remove it by hand/i);
});

// A child that crossed machines and came back has a worktree on the machine it
// left, where this daemon cannot take a proof. Whichever path retires it, the
// record, retire.log and the reply name that worktree, and none of them says
// the retirement removed everything (issue #273).

const LEFT_FAR = '/far/x/practice-tele';
const crossedBack = (): Partial<ChildRecord> => ({ departures: [{ host: 'vandenberg', at: new Date(Date.now() - 60_000).toISOString(), cwd: LEFT_FAR, verb: 'teleport', owned: true }] });

test('agent_stop of a child that teleported here never writes removed while the worktree it left on another machine stays, and names it in the reply, the record and retire.log (issue #273)', async (t) => {
  const w = await world(t, crossedBack());
  w.git.merged.add(`${REPO}:feat/x`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  const child = w.child();
  assert.deepEqual(w.git.calls, [`worktree remove ${WORKTREE}`, 'branch -D feat/x'], 'the worktree here goes');
  assert.notEqual(child.retireOutcome, 'removed', 'the record must not claim a removal that left a worktree in place');
  assert.equal(child.retireOutcome, 'partial');
  // No relay reaches vandenberg here, so the daemon there is never asked, and the refusal names the machine and the directory (issue #242).
  assert.deepEqual(child.retireIntent?.far?.map((item) => [item.host, item.worktree, item.outcome]), [['vandenberg', LEFT_FAR, 'refused']], 'the record names the worktree that stays');
  assert.match(child.retireIntent?.far?.[0]?.refusal ?? '', /^\/far\/x\/practice-tele on vandenberg stays in place/);
  assert.ok(text.includes(LEFT_FAR) && text.includes('vandenberg'), `the reply names the worktree on vandenberg: ${text}`);
  assert.match(text, /Retired in part: removed worktree \/work\/x\/feat-x and branch feat\/x/);
  assert.equal(text.split(LEFT_FAR).length - 1, 1, `the reply names the far worktree once: ${text}`);
  const log = w.log().filter((line) => !line['far']);
  assert.deepEqual(log.map((line) => line['outcome']), ['partial'], 'retire.log has no removed line');
  assert.deepEqual(log[0]?.['stays'], [{ host: 'vandenberg', worktree: LEFT_FAR }]);
  assert.deepEqual(w.log().filter((line) => line['far']).map((line) => [line['host'], line['worktree'], line['outcome']]), [['vandenberg', LEFT_FAR, 'refused']]);
});

test("a child's own request_retirement after a teleport here ends partial, not removed, and names the worktree on the machine it left (issue #273)", async (t) => {
  const w = await world(t, crossedBack());
  w.git.merged.add(`${REPO}:feat/x`);
  const { watcher, text: asked } = await requested(w);
  assert.ok(asked.includes(LEFT_FAR), asked);
  w.exit();
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'partial');
  assert.deepEqual(w.log().filter((line) => !line['far']).map((line) => line['outcome']), ['partial']);
  const listed = await runBellwetherTool(w.ctx(watcher), 'agent_list', {});
  assert.match(listed, /retired in part/);
  assert.doesNotMatch(listed, /, retired\t/);
});

test('a child with no worktree on another machine still ends removed (issue #273)', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  });
  assert.equal(w.child().retireOutcome, 'removed');
  assert.equal(w.child().retireIntent?.far, undefined);
  assert.deepEqual(w.log().map((line) => line['outcome']), ['removed']);
  assert.match(text, /^Closed feat-x\. Retired: removed worktree/);
});

// A pane herdr closed with no event reaching the watcher leaves a record that
// still names a tab herdr no longer has. agent_stop then asked herdr to close
// that tab, herdr answered tab_not_found, and the stop failed with the record
// still live, so nobody could ever close the child.
test('agent_stop closes a child whose tab herdr no longer has, and retires it once the pane is gone', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const closing = new HerdrClient({ socketPath: w.herdr.socketPath });
  closing.tabClose = async () => {
    throw new HerdrApiError('tab_not_found', `tab ${TAB} not found`);
  };
  // herdr dropped the pane and the tab, and no event reached the watcher.
  w.panes.delete(PANE);
  const text = await runBellwetherTool({ ...w.ctx(watcher), client: closing, clientFor: async () => closing }, 'agent_stop', { child: 'feat-x' });
  assert.match(text, /^Closed feat-x\./, text);
  assert.match(text, /Its tab was already gone from herdr/, text);
  assert.ok(w.child().exitedAt, 'the stop marks the child exited');
  await until('the outcome', () => w.child().retireOutcome);
  await watcher.retirements();
  assert.equal(w.child().retireOutcome, 'removed', w.child().retireReason);
  assert.deepEqual(w.git.calls, [`worktree remove ${WORKTREE}`, 'branch -D feat/x']);
});

test('agent_stop still fails on a herdr error that is not a missing tab', async (t) => {
  const w = await world(t);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const closing = new HerdrClient({ socketPath: w.herdr.socketPath });
  closing.tabClose = async () => {
    throw new HerdrApiError('internal_error', 'the tab server fell over');
  };
  await assert.rejects(runBellwetherTool({ ...w.ctx(watcher), client: closing, clientFor: async () => closing }, 'agent_stop', { child: 'feat-x' }), /the tab server fell over/);
  assert.equal(w.child().exitedAt, undefined, 'nothing was marked');
});

// A parent whose children ran on another machine could never be retired once
// those children were gone: its record kept them, and freeing one asked that
// machine to record the freeing, where it answered that it held no running
// child for it any more.
test('agent_stop with children: "freed" frees a child on another machine that has exited, though that machine holds no running record', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const own = w.holds([GRANDCHILDREN[0] as string]);
  const gone = new Date(Date.now() - 60_000).toISOString();
  own.children[0] = { ...(own.children[0] as ChildRecord), host: 'far-box', exitedAt: gone, paneEnd: { pane: 'w1:gc-a', how: 'exited', at: gone } };
  saveParent(own);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const refused = async (): Promise<never> => {
    throw new Error('machine far-box holds no running child gc-a for parent whatever');
  };
  const remote = { free: refused } as unknown as NonNullable<ToolContext['remote']>;
  const ctx: ToolContext = { ...w.ctx(watcher), remote };
  const text = await runBellwetherTool(ctx, 'agent_stop', { child: 'feat-x', children: 'freed' });
  assert.match(text, /Its 1 child was freed: gc-a \(child gc-a\)/, text);
  assert.deepEqual(w.own().children, []);
  assert.deepEqual((w.own().freed ?? []).map((entry) => entry.id), [GRANDCHILDREN[0]]);
});

test('agent_stop with children: "adopted" takes a child on another machine that has exited as the caller\'s own', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const own = w.holds([GRANDCHILDREN[0] as string]);
  const gone = new Date(Date.now() - 60_000).toISOString();
  own.children[0] = { ...(own.children[0] as ChildRecord), host: 'far-box', exitedAt: gone, paneEnd: { pane: 'w1:gc-a', how: 'exited', at: gone } };
  saveParent(own);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await stop(w, watcher, () => {
    w.panes.delete(PANE);
  }, { children: 'adopted' });
  assert.match(text, /Its 1 child went to the claude-code session/, text);
  const mine = readParent(w.parentId) as ParentRecord;
  assert.deepEqual(mine.children.map((entry) => entry.id).sort(), ['c-retire', GRANDCHILDREN[0]].sort());
});

test('a child on another machine that still runs is not adopted here, and the refusal names it', async (t) => {
  const w = await world(t);
  const own = w.holds([GRANDCHILDREN[0] as string]);
  own.children[0] = { ...(own.children[0] as ChildRecord), host: 'far-box' };
  saveParent(own);
  await assert.rejects(requested(w, { children: 'adopted' }), /holds gc-a \(child gc-a\) on another machine, and an adoption moves records only between parents on one machine/);
});

// The person's answer to a card reaches the session that posted it, and a
// retirement ends that session. The gate asks the inbox for the cards the
// session still waits on, refuses while one is open, and takes the caller's
// word, `orphan_cards`, to leave them.
const OPEN_CARD = { cards: [{ id: '43f2ad814508348c', state: 'open', title: 'Ship the release?' }] };

test('request_retirement is refused while the session has an open card, and names it', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const asked: string[] = [];
  const ctx: ToolContext = {
    ...w.ctx(watcher),
    openCards: async (agent) => {
      asked.push(agent);
      return OPEN_CARD;
    },
  };
  await assert.rejects(runBellwetherTool(ctx, RETIRE_TOOL, {}, caller), /feat-x still has 1 open card it posted: 43f2ad814508348c \(open "Ship the release\?"\)\. Closing it now leaves the person's answer with no session to reach/);
  assert.equal(w.child().retireRequestedAt, undefined, 'nothing was written');
  assert.deepEqual(asked, ['claude:session-of-c-retire'], 'the gate asks for the cards of the session the record names');

  // The caller's word leaves the card, and the reply says so.
  const text = await runBellwetherTool(ctx, RETIRE_TOOL, { orphan_cards: true }, caller);
  assert.match(text, /Retirement requested for feat-x: \/work\/x\/feat-x on branch feat\/x\./);
  assert.match(text, /feat-x leaves 1 open card behind, which the person should close: 43f2ad814508348c/);
  assert.ok(w.child().retireRequestedAt);
});

test('agent_stop is refused while the child has an open card, and closes it with orphan_cards', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const ctx: ToolContext = { ...w.ctx(watcher), openCards: async () => OPEN_CARD };
  await assert.rejects(runBellwetherTool(ctx, 'agent_stop', { child: 'feat-x' }), /feat-x still has 1 open card it posted: 43f2ad814508348c/);
  assert.equal(w.child().exitedAt, undefined, 'the child was not closed');
  assert.equal(w.panes.has(PANE), true, 'its pane still runs');

  const closing = new HerdrClient({ socketPath: w.herdr.socketPath });
  const close = closing.tabClose.bind(closing);
  closing.tabClose = async (tabId) => {
    await close(tabId);
    w.panes.delete(PANE);
  };
  const text = await runBellwetherTool({ ...ctx, client: closing, clientFor: async () => closing }, 'agent_stop', { child: 'feat-x', orphan_cards: true });
  assert.match(text, /^Closed feat-x\./);
  assert.match(text, /feat-x leaves 1 open card behind, which the person should close: 43f2ad814508348c/);
  assert.ok(w.child().exitedAt);
});

test('an inbox that cannot be asked does not block a retirement, and the reply says the cards were not checked', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const ctx: ToolContext = { ...w.ctx(watcher), openCards: async () => ({ unknown: 'the inbox at http://inbox answered 500' }) };
  const text = await runBellwetherTool(ctx, RETIRE_TOOL, {}, caller);
  assert.match(text, /Retirement requested for feat-x/);
  assert.match(text, /feat-x's cards were not checked: the inbox at http:\/\/inbox answered 500\./);
});

// A session that owns running workflows names what becomes of them when it
// departs (docs/design/workflows.md, "Changes to the owner"): "stop" stops
// each one once every other check passed, and anything else is refused with
// the workflows named and nothing written.
function ownsWorkflow(w: World): { id: string; ownerId: string; stopped: string[]; held: string[]; port: NonNullable<ToolContext['workflows']> } {
  const own = w.holds([]);
  const record = startWorkflow(store(), { ownerId: own.id, script: 'return 1;', cwd: WORKTREE, budget: { maxSteps: 2, maxConcurrent: 1 }, host: 'local', ownerDepth: 1, name: 'nightly' });
  const stopped: string[] = [];
  // The owners the daemon holds as departing now: no workflow starts for them.
  const held: string[] = [];
  const port = {
    start: () => '',
    list: () => '',
    stop: async () => '',
    stopOwned: async (ids: readonly string[]) => {
      // The retirement is not recorded yet when its workflows stop, and the owner is held.
      assert.equal(w.child().retireRequestedAt, undefined);
      assert.ok(held.includes(own.id), 'the owner is held while its workflows stop');
      stopped.push(...ids);
    },
    depart: (ownerIds: readonly string[]) => {
      held.push(...ownerIds);
      return () => {
        for (const id of ownerIds) held.splice(held.indexOf(id), 1);
      };
    },
  };
  return { id: record.id, ownerId: own.id, stopped, held, port };
}

test('a retirement of a session that owns a running workflow is refused, naming it, and nothing is written', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const owned = ownsWorkflow(w);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const ctx: ToolContext = { ...w.ctx(watcher), workflows: owned.port };
  await assert.rejects(runBellwetherTool(ctx, RETIRE_TOOL, { reason: 'merged' }, caller), new RegExp(`feat-x owns a workflow that is still running: nightly \\(${owned.id}\\).*workflows: "stop".*Nothing was written`));
  await assert.rejects(runBellwetherTool(ctx, RETIRE_TOOL, { reason: 'merged', workflows: 'keep' }, caller), /takes workflows: "stop", not "keep"/);
  assert.equal(w.child().retireRequestedAt, undefined);
  assert.deepEqual(owned.stopped, []);
});

test('a retirement with workflows: "stop" stops each running workflow before it is recorded, and says so', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const owned = ownsWorkflow(w);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const text = await runBellwetherTool({ ...w.ctx(watcher), workflows: owned.port }, RETIRE_TOOL, { reason: 'merged', workflows: 'stop' }, caller);
  assert.deepEqual(owned.stopped, [owned.id]);
  assert.match(text, new RegExp(`Its workflow stopped, with every step it started: nightly \\(${owned.id}\\)`));
  assert.ok(w.child().retireRequestedAt);
  assert.deepEqual(owned.held, [], 'the hold ends once the retirement is written');
});

test('a retirement that is refused after its owner was held releases the hold', async (t) => {
  const w = await world(t);
  const owned = ownsWorkflow(w);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  // The work is on no remote branch and in no merged pull request, so the checks refuse nothing here but the hold must not outlive the call.
  await runBellwetherTool({ ...w.ctx(watcher), workflows: owned.port }, RETIRE_TOOL, { reason: 'x', workflows: 'stop' }, caller).catch(() => undefined);
  assert.deepEqual(owned.held, [], 'no hold remains');
});

test('agent_stop of a child that owns a running workflow is refused without workflows: "stop", and stops it with', async (t) => {
  const w = await world(t);
  w.git.merged.add(`${REPO}:feat/x`);
  const owned = ownsWorkflow(w);
  const watcher = w.watcher();
  watcher.start();
  await w.herdr.waitFor('events.subscribe');
  const ctx: ToolContext = { ...w.ctx(watcher), workflows: owned.port };
  await assert.rejects(runBellwetherTool(ctx, 'agent_stop', { child: 'feat-x' }), /feat-x owns a workflow that is still running.*Nothing was written/);
  assert.equal(w.child().exitedAt, undefined, 'the child still runs');
  const text = await runBellwetherTool(ctx, 'agent_stop', { child: 'feat-x', workflows: 'stop' });
  assert.deepEqual(owned.stopped, [owned.id]);
  assert.match(text, /Closed feat-x\. Its workflow stopped/);
  assert.deepEqual(owned.held, [], 'the hold ends once the stop is recorded');
});
