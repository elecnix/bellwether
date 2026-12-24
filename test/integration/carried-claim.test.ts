// Tier 2: what a move or a teleport does with a child's `owns_worktree` claim
// (issue #939). The claim says that retirement may remove the directory the
// child runs in, and it was made for the directory the child leaves. The
// machine that holds the destination judges it before the source changes: a
// linked worktree keeps the claim, a repository's main worktree drops it, and
// so does a directory nobody could check. The place the child left stays the
// child's either way.
//
// The repositories are real, because the answer is git's. `box` is the second
// machine of two-machines.ts, whose own CLI answers over the fake ssh.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { adoptPane } from '../../src/core/adopt.ts';
import { heldByAdoption } from '../../src/core/authority.ts';
import { runEnds } from '../../src/core/incarnation.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { moveChild, type MoveDeps } from '../../src/core/move.ts';
import { emptyParent, readParent, saveParent, updateChild } from '../../src/core/registry.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { realRetireOps, reapChild, retireOnStop } from '../../src/core/retire.ts';
import type { Inbox } from '../../src/core/send.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { harnessStart } from '../fixtures/fake-herdr.ts';
import { until } from '../fixtures/until.ts';
import { claudeHere, dir, harness, twoMachines, type Machine, type TwoMachines } from '../fixtures/two-machines.ts';

const GIT = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

interface Repo {
  /** A linked worktree that holds the default branch, which is the one sign that it is the shared checkout. */
  shared: string;
  /** A linked worktree on a pushed branch of its own, made for a child. */
  feat: string;
}

/** A bare repository on a machine with two linked worktrees, whose work is all on its remote. */
function repository(m: Machine): Repo {
  const base = fs.realpathSync(dir(m.user, 'src'));
  const origin = path.join(base, 'origin.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  const seed = path.join(base, 'seed');
  git(base, 'clone', '-q', origin, seed);
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'start');
  git(seed, 'push', '-q', 'origin', 'HEAD:main');
  const shared = path.join(base, 'x', 'shared');
  const feat = path.join(base, 'x', 'feat');
  git(seed, 'checkout', '-q', '--detach');
  git(seed, 'fetch', '-q', 'origin');
  git(seed, 'remote', 'set-head', 'origin', 'main');
  git(seed, 'worktree', 'add', '-q', '-B', 'main', shared, 'origin/main');
  git(seed, 'worktree', 'add', '-q', '-b', 'feat', feat, 'origin/main');
  git(feat, 'commit', '-q', '--allow-empty', '-m', 'work');
  git(feat, 'push', '-q', '-u', 'origin', 'feat');
  return { shared, feat };
}

/** A session that takes each push at once, with a read receipt and a turn that herdr reports. */
function takingInbox(w: TwoMachines, pushes: string[]): Inbox {
  const reads = new Map<string, string>();
  const inbox: Inbox = async (_parentId, child, message) => {
    pushes.push(message.text);
    setTimeout(() => {
      reads.set(message.id, new Date().toISOString());
      const m = child.host === 'box' ? w.box : w.here;
      m.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: child.paneId, agent_status: 'working' } });
    }, 10).unref();
    return { delivered: true, via: 'claude-channel' };
  };
  inbox.read = (_parentId, _childId, messageId, signal) =>
    new Promise<string>((resolve, reject) => {
      const timer = setInterval(() => {
        const at = reads.get(messageId);
        if (!at) return;
        clearInterval(timer);
        resolve(at);
      }, 5);
      signal.addEventListener('abort', () => {
        clearInterval(timer);
        reject(new Error('aborted'));
      }, { once: true });
    });
  inbox.turnWaitMs = 300;
  return inbox;
}

interface Bench {
  w: TwoMachines;
  here: Repo;
  box: Repo;
  ctx: ToolContext;
  jobs: Promise<void>[];
  pushes: string[];
}

/** A child in its own claimed worktree on this machine, and a repository on each machine. */
async function bench(t: test.TestContext, respond: Parameters<typeof twoMachines>[1] = {}, extra: Partial<ChildRecord> = {}): Promise<Bench> {
  const w = await twoMachines(t, respond);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  const here = repository(w.here);
  const box = repository(w.box);
  claudeHere(w, here.feat, { extra: { ownsWorktree: true, ...extra } });
  const resolve = async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true });
  const watcher = new Watcher({ client: w.here.client, clientFor: w.deps.clientFor, parentId: w.parentId, onEntries: () => {} });
  const jobs: Promise<void>[] = [];
  const pushes: string[] = [];
  const ctx: ToolContext = {
    client: w.here.client,
    clientFor: w.deps.clientFor,
    parentId: w.parentId,
    watcher,
    remote: remoteOps(resolve),
    endpointFor: w.deps.endpointFor,
    knownHosts: w.deps.knownHosts,
    inbox: takingInbox(w, pushes),
    restart: { deferTimeoutMs: 5_000, startupTimeoutMs: 5_000, redrawMs: 20, defer: (_key, job) => jobs.push(job()) },
  };
  return { w, here, box, ctx, jobs, pushes };
}

function record(w: TwoMachines): ChildRecord {
  return readParent(w.parentId)?.children.find((entry) => entry.id === 'child-worker') as ChildRecord;
}

/** The deps of a move called without the tool, which box answers as it does for the tool. */
function moveDeps(w: TwoMachines): MoveDeps {
  const remote = remoteOps(async (label) => ({ id: label, label, target: label, session: 'default', enabled: true }));
  return { ...w.deps, remoteMainWorktree: remote.mainWorktree };
}

/** Each place the child left, and whether it is the child's to retire. */
function left(w: TwoMachines): [string, string | undefined, boolean][] {
  return (record(w).departures ?? []).map((entry) => [entry.host, entry.cwd, entry.owned === true]);
}

/** Stop the child, whose pane is gone, and run its retirement with this machine's own git. */
async function retire(w: TwoMachines): Promise<void> {
  await retireOnStop(w.parentId, record(w), realRetireOps());
  updateChild(w.parentId, 'child-worker', (entry) => runEnds(entry, { at: new Date().toISOString() }));
  await reapChild(w.parentId, 'child-worker', { ops: realRetireOps(), paneOrTabLive: async () => false, busyRetries: 0 });
}

test('a move into the main worktree of another machine drops the claim there, says why, and the worktree the child left is still retired', async (t) => {
  const { w, here, box, ctx } = await bench(t);
  const reply = await runBellwetherTool(ctx, 'agent_move', { child: 'worker', machine: 'box', cwd: box.shared });

  assert.equal(record(w).host, 'box');
  assert.equal(record(w).ownsWorktree, undefined, `the record claims ${record(w).cwd} on ${record(w).host}`);
  assert.ok(reply.includes(`${box.shared} is in the repository's main worktree ${box.shared} on machine box, which other sessions share (it has the default branch main checked out)`), reply);
  assert.deepEqual(left(w), [[LOCAL_HOST, here.feat, true]], 'the place it left keeps the word the record held for it');

  // The child switches branches there, and the one sign that marked the checkout as shared is gone.
  git(box.shared, 'switch', '-q', '-c', 'side');
  await retire(w);
  assert.equal(record(w).retireIntent?.far, undefined, 'nothing asks the other machine to remove its shared checkout');
  assert.ok(fs.existsSync(box.shared));
  assert.equal(record(w).retireOutcome, 'removed', record(w).retireReason);
  assert.equal(fs.existsSync(here.feat), false, 'the worktree the child left is retired');
});

test('a linked worktree at the destination keeps the claim, a move from there into the main worktree of this machine drops it, and coming back to an owned place takes it up again', async (t) => {
  const { w, here, box, ctx } = await bench(t);
  const there = await runBellwetherTool(ctx, 'agent_move', { child: 'worker', machine: 'box', cwd: box.feat });
  assert.equal(record(w).ownsWorktree, true, 'a linked worktree is the child\'s, as at a spawn');
  assert.doesNotMatch(there, /main worktree/);

  // The tool asks herdr's saved machines for a child list to hand on, which a child on box has no fixture for, so this hop calls the move itself.
  const back = await moveChild(moveDeps(w), w.parentId, { child: 'worker', machine: 'local', cwd: here.shared });
  assert.equal(record(w).host, LOCAL_HOST);
  assert.equal(record(w).ownsWorktree, undefined, `the record claims ${record(w).cwd} on ${record(w).host}`);
  assert.ok(back.claimDropped?.includes(`${here.shared} is in the repository's main worktree ${here.shared}, which other sessions share (it has the default branch main checked out)`), back.claimDropped);
  assert.deepEqual(left(w), [[LOCAL_HOST, here.feat, true], ['box', box.feat, true]]);

  const again = await runBellwetherTool(ctx, 'agent_move', { child: 'worker', machine: 'box', cwd: box.feat });
  assert.equal(record(w).ownsWorktree, true, 'the worktree it left on box was its own, and it runs there again');
  assert.doesNotMatch(again, /in place/);
  assert.deepEqual(left(w), [[LOCAL_HOST, here.feat, true], [LOCAL_HOST, here.shared, false]], 'the shared checkout it passed through was never its own');
});

test('a machine that cannot judge the directory costs the child its claim, and the reply says that nobody could check it', async (t) => {
  const { w, here, box, ctx } = await bench(t);
  process.env['FAKE_BELLWETHER_LACKS'] = 'relay-worktree';
  t.after(() => {
    delete process.env['FAKE_BELLWETHER_LACKS'];
  });
  const reply = await runBellwetherTool(ctx, 'agent_move', { child: 'worker', machine: 'box', cwd: box.feat });
  assert.equal(record(w).host, 'box', 'the move goes on');
  assert.equal(record(w).ownsWorktree, undefined, `the record claims ${record(w).cwd} on ${record(w).host}, which nobody checked`);
  assert.match(reply, /could not check that .* is not a repository's main worktree: .*relay-worktree came with Bellwether 0\.1\.48/);
  assert.deepEqual(left(w), [[LOCAL_HOST, here.feat, true]]);
});

test('a child with no claim asks nothing about the destination', async (t) => {
  const { w, box, ctx } = await bench(t, {}, { ownsWorktree: undefined });
  const reply = await runBellwetherTool(ctx, 'agent_move', { child: 'worker', machine: 'box', cwd: box.shared });
  assert.equal(w.ssh.remoteCalls().some((call) => call.argv[0] === 'relay-worktree'), false);
  assert.doesNotMatch(reply, /main worktree/);
  assert.equal(record(w).ownsWorktree, undefined);
});

test('a move that fails at the destination gives the child back the claim it had, and the question came before the copy', async (t) => {
  let asked: ChildRecord | undefined;
  const b = await bench(t, {
    box: (_world, request) => {
      if (harnessStart(request) === undefined) return undefined;
      asked = record(b.w);
      return { error: { code: 'agent_start_failed', message: 'claude would not start' } };
    },
  });
  const { w, here, box, ctx } = b;
  await assert.rejects(runBellwetherTool(ctx, 'agent_move', { child: 'worker', machine: 'box', cwd: box.shared }), /rolled it back/);
  assert.equal(asked?.cwd, box.shared);
  assert.equal(asked?.ownsWorktree, undefined, 'the record never claims the shared checkout, even while the crossing runs');
  assert.equal(record(w).cwd, here.feat);
  assert.equal(record(w).ownsWorktree, true);
  assert.equal(record(w).departures, undefined);
  const calls = w.ssh.remoteCalls().map((call) => call.argv[0] ?? '');
  const question = calls.indexOf('relay-worktree');
  const copy = calls.indexOf('move-import');
  assert.ok(question >= 0 && copy > question, calls.join(', '));
});

test('a teleport drops the claim the same way, and both the reply and the child\'s notice say so', async (t) => {
  const { w, here, box, ctx, pushes } = await bench(t);
  const reply = await runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', machine: 'box', cwd: box.shared });
  assert.equal(record(w).host, 'box');
  assert.equal(record(w).ownsWorktree, undefined, `the record claims ${record(w).cwd} on ${record(w).host}`);
  assert.ok(reply.includes(`${box.shared} is in the repository's main worktree`), reply);
  assert.match(pushes[0] ?? '', /Retirement will leave .*\/x\/shared in place/);
  assert.deepEqual(left(w), [[LOCAL_HOST, here.feat, true]]);
});

test('a child that comes back to a shared checkout it switched away from the default branch still claims nothing there', async (t) => {
  const { w, here, box, ctx } = await bench(t);
  await runBellwetherTool(ctx, 'agent_move', { child: 'worker', machine: 'box', cwd: box.shared });
  git(box.shared, 'switch', '-q', '-c', 'side');
  await moveChild(moveDeps(w), w.parentId, { child: 'worker', machine: 'local', cwd: here.feat });
  assert.equal(record(w).ownsWorktree, true, 'it is back in its own worktree');
  const reply = await runBellwetherTool(ctx, 'agent_move', { child: 'worker', machine: 'box', cwd: box.shared });
  assert.equal(record(w).ownsWorktree, undefined, `the record claims ${record(w).cwd} on ${record(w).host}`);
  assert.match(reply, /the child left it before as a directory that was not its own/);

  // A folder of that checkout is the same checkout, and only box can tell.
  await moveChild(moveDeps(w), w.parentId, { child: 'worker', machine: 'local', cwd: here.feat });
  const packages = dir(box.shared, 'packages');
  await runBellwetherTool(ctx, 'agent_move', { child: 'worker', machine: 'box', cwd: packages });
  assert.equal(record(w).ownsWorktree, undefined, `the record claims ${record(w).cwd} on ${record(w).host}`);

  // A linked worktree nested in it is a worktree of its own.
  await moveChild(moveDeps(w), w.parentId, { child: 'worker', machine: 'local', cwd: here.feat });
  const nested = path.join(box.shared, 'nested');
  git(box.shared, 'worktree', 'add', '-q', '-b', 'nested', nested);
  await runBellwetherTool(ctx, 'agent_move', { child: 'worker', machine: 'box', cwd: nested });
  assert.equal(record(w).ownsWorktree, true, 'a linked worktree keeps the claim, wherever it sits');
});

test('a child that comes back to a folder of its own worktree takes the claim up again', async (t) => {
  const { w, here, box, ctx } = await bench(t);
  await runBellwetherTool(ctx, 'agent_move', { child: 'worker', machine: 'box', cwd: box.shared });
  await moveChild(moveDeps(w), w.parentId, { child: 'worker', machine: 'local', cwd: dir(here.feat, 'docs') });
  await retire(w);
  assert.equal(record(w).retireOutcome, 'removed', record(w).retireReason);
  assert.equal(fs.existsSync(here.feat), false, 'the worktree is still the child\'s to retire');
});

test('a stop in the shared checkout still retires each worktree the child left, here and on the other machine', async (t) => {
  const { w, here, box, ctx } = await bench(t);
  await runBellwetherTool(ctx, 'agent_move', { child: 'worker', machine: 'box', cwd: box.feat });
  await moveChild(moveDeps(w), w.parentId, { child: 'worker', machine: 'local', cwd: here.shared });
  await retire(w);
  const intent = record(w).retireIntent;
  assert.deepEqual(intent?.far?.map((entry) => [entry.host, entry.worktree]), [['box', box.feat]], 'the stop asks box for the worktree left there');
  assert.equal(fs.existsSync(here.feat), false, 'the worktree left here is retired');
  assert.ok(fs.existsSync(here.shared));
  assert.match(intent?.kept ?? '', /main worktree/);
});

/** herdr reports the child's turn over, once the deferred act has subscribed to its pane. */
async function endTurn(w: TwoMachines): Promise<void> {
  const seen = (): boolean => w.here.herdr.requests.some((request) => request.method === 'events.subscribe' && JSON.stringify(request.params).includes('w1:p3'));
  await until('a subscription for the pane', seen);
  w.here.world.panes.get('w1:p3')!.agent_status = 'idle';
  w.here.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p3', agent_status: 'idle' } });
}

test('a teleport that waited for the child\'s turn drops the claim, and the parent hears it with how the teleport ended', async (t) => {
  const { w, box, ctx, jobs } = await bench(t, {}, { lastStatus: 'working' });
  w.here.world.panes.get('w1:p3')!.agent_status = 'working';
  await runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', machine: 'box', cwd: box.shared });
  assert.equal(record(w).ownsWorktree, true, 'nothing changes while it waits');
  await endTurn(w);
  await jobs[0];
  assert.equal(record(w).host, 'box');
  assert.equal(record(w).ownsWorktree, undefined, `the record claims ${record(w).cwd} on ${record(w).host}`);
  assert.ok(record(w).teleportTell?.text.includes(`${box.shared} is in the repository's main worktree`), JSON.stringify(record(w).teleportTell));
});

test('a child that teleports itself into a main worktree loses the claim, and its notice says so', async (t) => {
  const { w, here, box, ctx, jobs, pushes } = await bench(t, {}, { lastStatus: 'working' });
  w.here.world.panes.get('w1:p3')!.agent_status = 'working';
  const own = saveParent(emptyParent('claude-code', 'sess-1', here.feat, { paneId: 'w1:p3', childId: 'child-worker', depth: 1 })).id;
  await runBellwetherTool({ ...ctx, parentId: own }, 'agent_teleport', { machine: 'box', cwd: box.shared }, { childId: 'child-worker', paneId: 'w1:p3' });
  await endTurn(w);
  await jobs[0];
  assert.equal(record(w).host, 'box');
  assert.equal(record(w).ownsWorktree, undefined, `the record claims ${record(w).cwd} on ${record(w).host}`);
  assert.match(pushes[0] ?? '', /Retirement will leave .*\/x\/shared in place/);
});

/** The session of an exited child, reopened by hand in pane w1:p8 from `cwd`, and adopted again. */
async function reopened(t: test.TestContext, cwd: (repo: Repo) => string): Promise<{ w: TwoMachines; here: Repo; ctx: ToolContext }> {
  const { w, here, ctx } = await bench(t, {}, { exitedAt: new Date(Date.now() - 60_000).toISOString() });
  w.here.world.panes.delete('w1:p3');
  w.here.world.add({ pane_id: 'w1:p8', tab_id: 'w1:t8', cwd: cwd(here), agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-1' } });
  const parent = readParent(w.parentId);
  assert.ok(parent);
  const result = await adoptPane(w.here.client, parent, { target: 'w1:p8' });
  assert.equal(result.revived, true, 'the same child comes back');
  assert.equal(record(w).cwd, cwd(here));
  return { w, here, ctx };
}

test('a session a person reopened in the shared checkout does not carry its claim there, so retirement leaves the checkout', async (t) => {
  const { w, here, ctx } = await reopened(t, (repo) => repo.shared);
  // An adopted child's directory is never retired. The parent then resumes the child, which is one Bellwether started again.
  w.here.world.panes.delete('w1:p8');
  updateChild(w.parentId, 'child-worker', (entry) => runEnds(entry, { at: new Date().toISOString() }));
  await runBellwetherTool(ctx, 'agent_spawn', { resume: 'worker' });
  assert.equal(heldByAdoption(record(w)), false);
  git(here.shared, 'switch', '-q', '-c', 'side');
  git(here.shared, 'commit', '-q', '--allow-empty', '-m', 'side work');
  git(here.shared, 'push', '-q', '-u', 'origin', 'side');
  await retire(w);
  assert.ok(fs.existsSync(here.shared), `retirement removed the shared checkout: ${record(w).retireOutcome}`);
  assert.equal(record(w).ownsWorktree, undefined);
});

test('a session a person reopened in a folder of its own worktree keeps the claim', async (t) => {
  const { w } = await reopened(t, (repo) => dir(repo.feat, 'docs'));
  assert.equal(record(w).ownsWorktree, true);
});

/**
 * The adopted child quits in its open pane, and its session returns there from
 * `cwd`. The watcher itself hears both and brings the child back, with no
 * adoption in between. Resolves with the watcher stopped and what it logged.
 */
async function returnsInPane(t: test.TestContext, cwd: (repo: Repo) => string): Promise<{ w: TwoMachines; here: Repo; ctx: ToolContext; back: string }> {
  const { w, here, ctx } = await reopened(t, (repo) => repo.feat);
  assert.equal(record(w).ownsWorktree, true, 'the child claims its own worktree before it quits');
  const lines: string[] = [];
  const watcher = new Watcher({ client: w.here.client, clientFor: w.deps.clientFor, parentId: w.parentId, onEntries: () => {}, tickMs: 60_000, screenPollMs: 0, log: (line) => lines.push(line) });
  t.after(() => watcher.stop());
  watcher.start();
  await w.here.herdr.waitFor('events.subscribe');
  const pane = w.here.world.panes.get('w1:p8')!;
  const session = pane.agent_session;
  delete pane.agent;
  delete pane.agent_session;
  pane.agent_status = 'unknown';
  w.here.world.emit({ event: 'pane_agent_detected', data: { pane_id: 'w1:p8', workspace_id: 'w1', agent: 'claude', final_status: 'idle', released: true } });
  await until('the exit, waiting for the session', () => record(w).awaitsResume !== undefined);
  assert.equal(record(w).ownsWorktree, true, 'an exit ends no claim');
  // herdr's event names no directory, so the watcher asks herdr for the pane.
  Object.assign(pane, { agent: 'claude', agent_session: session, agent_status: 'idle', cwd: cwd(here) });
  w.here.world.emit({ event: 'pane_agent_detected', data: { pane_id: 'w1:p8', workspace_id: 'w1', agent: 'claude', agent_status: 'idle', agent_session: session } });
  const cameBack = (): string | undefined => lines.find((line) => line.includes('came back in pane w1:p8'));
  await until('the watcher to bring the child back', () => cameBack() !== undefined);
  await watcher.stop();
  assert.equal(record(w).exitedAt, undefined);
  assert.equal(record(w).cwd, cwd(here));
  return { w, here, ctx, back: cameBack() as string };
}

test('a session that returns in its pane from the shared checkout loses the claim through the watcher, so retirement leaves both directories', async (t) => {
  const { w, here, ctx, back } = await returnsInPane(t, (repo) => repo.shared);
  const claimed = record(w).ownsWorktree;
  // The parent holds the child by adoption, so a stop asks for no retirement yet.
  assert.equal(heldByAdoption(record(w)), true);
  assert.equal(await retireOnStop(w.parentId, record(w), realRetireOps()), undefined);
  assert.equal(record(w).retireIntent, undefined, 'a stop of an adopted child writes no intent');
  // A resume makes it a child Bellwether started, which a stop retires.
  w.here.world.panes.delete('w1:p8');
  updateChild(w.parentId, 'child-worker', (entry) => runEnds(entry, { at: new Date().toISOString() }));
  await runBellwetherTool(ctx, 'agent_spawn', { resume: 'worker' });
  assert.equal(heldByAdoption(record(w)), false);
  git(here.shared, 'switch', '-q', '-c', 'side');
  git(here.shared, 'commit', '-q', '--allow-empty', '-m', 'side work');
  git(here.shared, 'push', '-q', '-u', 'origin', 'side');
  await retire(w);
  assert.ok(fs.existsSync(here.shared), `retirement removed the shared checkout: ${record(w).retireOutcome}`);
  assert.ok(fs.existsSync(here.feat), `retirement removed the worktree the child worked in before: ${record(w).retireOutcome}`);
  assert.equal(claimed, undefined, `the record claims ${here.shared} once the watcher brings the child back`);
  assert.ok(back.endsWith(`, in ${here.shared}, which its worktree claim on ${here.feat} does not cover, so that claim ended`), back);
});

test('a session that returns in its pane from a folder of its own worktree keeps the claim through the watcher', async (t) => {
  const { w, back } = await returnsInPane(t, (repo) => dir(repo.feat, 'docs'));
  assert.equal(record(w).ownsWorktree, true);
  assert.doesNotMatch(back, /claim/);
});
