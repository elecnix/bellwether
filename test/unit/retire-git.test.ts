// Tier 1: the real retirement operations against a real git repository in a
// scratch directory. gh is stubbed, because a pull request lives on GitHub; git
// and the process table are real.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { worktreesAtRisk } from '../../src/core/move-leftovers.ts';
import { claimCovers, crossingClaim, mainWorktreeAt, realRetireOps, retireForRelay, runCommand, workChecks, type Runner } from '../../src/core/retire.ts';

const GIT = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'init.defaultBranch=main'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A repository with one commit on main, and a linked worktree on branch feat with one more. */
function repository(t: test.TestContext): { root: string; repo: string; feat: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-retire-git-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'a');
  const feat = path.join(root, 'feat');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat', feat);
  fs.writeFileSync(path.join(feat, 'b.txt'), 'b\n');
  git(feat, 'add', 'b.txt');
  git(feat, 'commit', '-q', '-m', 'b');
  return { root, repo, feat };
}

/** gh answers with these pull requests; git runs for real. */
function withPrs(prs: { number: number; state: string; headRefOid: string }[]): Runner {
  return (command, args, cwd) => (command === 'gh' ? Promise.resolve({ code: 0, stdout: JSON.stringify(prs), stderr: '' }) : runCommand(command, args, cwd));
}

test('a claim covers the worktree it was made for and every folder in it, and no other directory (issue #939)', (t) => {
  const { root, repo, feat } = repository(t);
  const sub = path.join(feat, 'sub');
  fs.mkdirSync(sub);
  assert.equal(claimCovers({ host: LOCAL_HOST, cwd: feat }, feat), true);
  assert.equal(claimCovers({ host: LOCAL_HOST, cwd: feat }, sub), true);
  assert.equal(claimCovers({ host: LOCAL_HOST, cwd: sub }, feat), true, 'the worktree a claimed folder sits in');
  assert.equal(claimCovers({ host: LOCAL_HOST, cwd: feat }, repo), false);
  // A worktree inside the claimed one is another worktree.
  const nested = path.join(feat, 'nested');
  git(repo, 'worktree', 'add', '-q', '-b', 'nested', nested);
  assert.equal(claimCovers({ host: LOCAL_HOST, cwd: feat }, nested), false);
  // A claimed folder that is no worktree, with the shared checkout inside it.
  assert.equal(claimCovers({ host: LOCAL_HOST, cwd: root }, repo), false);
  // A claimed directory that is gone proves nothing about the repository around it.
  assert.equal(claimCovers({ host: LOCAL_HOST, cwd: path.join(repo, 'gone') }, repo), false);
  assert.equal(claimCovers({ host: LOCAL_HOST }, repo), false);
  // Another machine's disk is out of sight, so a path below the claimed one counts.
  assert.equal(claimCovers({ host: 'box', cwd: '/w/feat' }, '/w/feat/sub'), true);
  assert.equal(claimCovers({ host: 'box', cwd: '/w/feat' }, '/w/main'), false);
});

test('a claim does not come back to a worktree the child left as not its own, though the folder it left is gone from the branch there (issue #939)', async (t) => {
  const { feat } = repository(t);
  const claimed = { ownsWorktree: true, departures: [{ host: LOCAL_HOST, at: '2026-12-24T00:00:00.000Z', cwd: path.join(feat, 'packages') }] };
  assert.equal((await crossingClaim(claimed, { host: LOCAL_HOST, dir: feat })).kept, false, `the claim comes back to ${feat}`);
});

test('a worktree the child left as not its own counts as shared, and one nested in it does not (issue #939)', async (t) => {
  const { feat } = repository(t);
  assert.equal(await mainWorktreeAt(feat), undefined, 'git shows a linked worktree');
  assert.equal((await mainWorktreeAt(feat, [feat]))?.worktree, feat);
  const nested = path.join(feat, 'nested');
  git(feat, 'worktree', 'add', '-q', '-b', 'nested', nested);
  assert.equal(await mainWorktreeAt(nested, [feat]), undefined, 'a linked worktree inside it is another worktree');
});

test('inspect tells a main worktree from a linked one, in a plain and a bare repository', async (t) => {
  const { root, repo, feat } = repository(t);
  const ops = realRetireOps({ run: withPrs([]) });
  const main = await ops.inspect(repo);
  assert.ok(!('error' in main));
  assert.equal(main.main, 'its git directory is the repository itself');
  const linked = await ops.inspect(path.join(feat));
  assert.ok(!('error' in linked));
  assert.equal(linked.main, undefined);
  assert.equal(linked.branch, 'feat');
  assert.equal(linked.repo, path.join(repo, '.git'));
  assert.equal(linked.defaultBranch, 'main');
  // A subdirectory resolves to its worktree root.
  fs.mkdirSync(path.join(feat, 'sub'));
  const nested = await ops.inspect(path.join(feat, 'sub'));
  assert.ok(!('error' in nested));
  assert.equal(nested.worktree, feat);

  // The bare layout this machine uses: ~/Source/git-root/x.git with worktrees beside it.
  const bare = path.join(root, 'x.git');
  git(root, 'clone', '-q', '--bare', repo, bare);
  const bareMain = path.join(root, 'x', 'main');
  const bareFeat = path.join(root, 'x', 'feat2');
  git(root, `--git-dir=${bare}`, 'worktree', 'add', '-q', bareMain, 'main');
  git(root, `--git-dir=${bare}`, 'worktree', 'add', '-q', '-b', 'feat2', bareFeat);
  const checkedOutMain = await ops.inspect(bareMain);
  assert.ok(!('error' in checkedOutMain));
  assert.equal(checkedOutMain.main, 'it has the default branch main checked out');
  const other = await ops.inspect(bareFeat);
  assert.ok(!('error' in other));
  assert.equal(other.main, undefined);
  assert.equal(other.repo, bare);

  const outside = await ops.inspect(root);
  assert.ok('error' in outside);
});

test('dirty and stash are read from git', async (t) => {
  const { repo, feat } = repository(t);
  const ops = realRetireOps({ run: withPrs([]) });
  const gitDir = path.join(repo, '.git');
  assert.deepEqual(await ops.dirty(feat), []);
  fs.writeFileSync(path.join(feat, 'c.txt'), 'c\n');
  assert.deepEqual(await ops.dirty(feat), ['?? c.txt']);
  git(feat, 'stash', 'push', '-q', '-u', '-m', 'half done');
  assert.deepEqual(await ops.dirty(feat), []);
  assert.deepEqual(await ops.stashes(gitDir, 'feat'), ['On feat: half done']);
  assert.deepEqual(await ops.stashes(gitDir, 'main'), []);
});

test('safety: unmerged and unpushed is unsafe, an open pull request is unsafe, merged either way is safe', async (t) => {
  const { repo, feat } = repository(t);
  const gitDir = path.join(repo, '.git');
  const tip = git(feat, 'rev-parse', 'HEAD');
  const ask = (prs: { number: number; state: string; headRefOid: string }[]) => realRetireOps({ run: withPrs(prs) }).safety({ repo: gitDir, worktree: feat, branch: 'feat' });

  const none = await ask([]);
  assert.equal(none.safe, false);
  assert.match(none.how, /^branch feat has 2 commit\(s\) on no remote, is not merged into main, and no merged pull request has its tip/);
  const stale = await ask([{ number: 3, state: 'MERGED', headRefOid: 'deadbeef' }]);
  assert.equal(stale.safe, false, 'a merged pull request for an older tip does not cover new commits');
  const open = await ask([{ number: 4, state: 'OPEN', headRefOid: tip }]);
  assert.deepEqual(open, { safe: false, how: 'branch feat has 2 commit(s) on no remote, and pull request #4 is still open' });
  const squashed = await ask([{ number: 5, state: 'MERGED', headRefOid: tip }]);
  assert.deepEqual(squashed, { safe: true, how: 'branch feat is pushed and pull request #5 is merged', sha: tip, pr: 5 }, 'the tip and the pull request go on the record, for a resume on request');

  git(repo, 'merge', '-q', '--ff-only', 'feat');
  assert.deepEqual(await ask([]), { safe: true, how: 'branch feat is merged into main', sha: tip });
});

test('busy names a process whose working directory is inside the worktree', async (t) => {
  const { feat } = repository(t);
  const ops = realRetireOps({ run: withPrs([]) });
  // A shared CI runner can already have a process whose working directory is
  // inside a freshly created worktree, so the case does not assert an empty
  // machine. It asserts the one thing it is for: a process this test starts,
  // with its working directory inside the worktree, is one of the answers.
  fs.mkdirSync(path.join(feat, 'deep'));
  const sleeper = spawn('sleep', ['30'], { cwd: path.join(feat, 'deep'), stdio: 'ignore' });
  t.after(() => sleeper.kill());
  await new Promise((resolve) => sleeper.once('spawn', resolve));
  const pids = await ops.busy(feat);
  assert.ok(pids?.includes(sleeper.pid as number), `expected ${sleeper.pid} in ${JSON.stringify(pids)}`);
});

test('remove and delete leave neither the worktree nor the branch, and git agrees', async (t) => {
  const { repo, feat } = repository(t);
  const gitDir = path.join(repo, '.git');
  const ops = realRetireOps({ run: withPrs([]) });
  assert.equal(await ops.worktreeExists(gitDir, feat), true);
  assert.equal(await ops.branchExists(gitDir, 'feat'), true);
  await ops.removeWorktree(gitDir, feat);
  assert.equal(fs.existsSync(feat), false);
  assert.equal(await ops.worktreeExists(gitDir, feat), false);
  await ops.deleteBranch(gitDir, 'feat');
  assert.equal(await ops.branchExists(gitDir, 'feat'), false);
  assert.doesNotMatch(git(repo, 'worktree', 'list'), /feat/);
});

test('git refuses to remove a dirty worktree, and the error comes back', async (t) => {
  const { repo, feat } = repository(t);
  const ops = realRetireOps({ run: withPrs([]) });
  fs.writeFileSync(path.join(feat, 'b.txt'), 'changed\n');
  await assert.rejects(ops.removeWorktree(path.join(repo, '.git'), feat), /--force/);
  assert.equal(fs.existsSync(feat), true);
});

/**
 * The layout this machine uses (issue #599): an origin, a bare clone of it at
 * x.git that tracks origin's branches, and a linked worktree beside it on
 * branch feat, cut from origin/main and never committed to.
 */
function bareLayout(t: test.TestContext): { root: string; origin: string; bare: string; feat: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-retire-bare-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin');
  fs.mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(origin, 'a.txt'), 'a\n');
  git(origin, 'add', 'a.txt');
  git(origin, 'commit', '-q', '-m', 'a');
  const bare = path.join(root, 'x.git');
  git(root, 'clone', '-q', '--bare', origin, bare);
  git(root, `--git-dir=${bare}`, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  git(root, `--git-dir=${bare}`, 'fetch', '-q', 'origin');
  const feat = path.join(root, 'x', 'feat');
  git(root, `--git-dir=${bare}`, 'worktree', 'add', '-q', '-b', 'feat', feat, 'origin/main');
  return { root, origin, bare, feat };
}

/** A commit of feat's own, pushed to origin, so the work exists there too. */
function commitAndPush(feat: string, file = 'b.txt'): string {
  fs.writeFileSync(path.join(feat, file), `${file}\n`);
  git(feat, 'add', file);
  git(feat, 'commit', '-q', '-m', file);
  git(feat, 'push', '-q', 'origin', 'feat');
  return git(feat, 'rev-parse', 'HEAD');
}

const relayAsk = (dir: string) => ({ parentId: 'p-599', childId: 'c-599', dir, requestId: 'r-599' });
const retireDeps = () => ({ ops: realRetireOps({ run: withPrs([]) }), busyRetries: 0, busyDelayMs: 0 });

test('a branch that never moved past its base refuses retirement, though git reads its tip inside the base (issue #599)', async (t) => {
  const { origin, bare, feat } = bareLayout(t);
  const ops = realRetireOps({ run: withPrs([]) });
  const tip = git(feat, 'rev-parse', 'HEAD');

  const untouched = await ops.safety({ repo: bare, worktree: feat, branch: 'feat' });
  assert.equal(untouched.safe, false, 'an untouched branch is not merged work');
  assert.equal(untouched.noOwnCommit, true);
  assert.match(untouched.how, new RegExp(`^branch feat has no commit of its own: its tip ${tip.slice(0, 12)} is a commit of origin/main`));

  const answer = await retireForRelay(relayAsk(feat), retireDeps());
  assert.equal(answer.outcome, 'refused');
  assert.match(answer.outcome === 'refused' ? answer.reason : '', /condition 3 \(work is safe\): branch feat has no commit of its own/);
  assert.equal(fs.existsSync(feat), true, 'the worktree stays');
  assert.equal(await ops.branchExists(bare, 'feat'), true, 'the branch stays');

  // Main moves on, and the untouched branch follows it by a fast-forward: it
  // moved, yet it still holds nothing of its own.
  fs.writeFileSync(path.join(origin, 'later.txt'), 'later\n');
  git(origin, 'add', 'later.txt');
  git(origin, 'commit', '-q', '-m', 'later');
  git(feat, 'fetch', '-q', 'origin');
  git(feat, 'merge', '-q', '--ff-only', 'origin/main');
  const followed = await ops.safety({ repo: bare, worktree: feat, branch: 'feat' });
  assert.equal(followed.safe, false, 'a branch that only followed its base holds no work of its own');
  assert.equal(followed.noOwnCommit, true);
});

test('work of its own on a remote or merged in still proves retirement, in the bare layout', async (t) => {
  const { origin, bare, feat } = bareLayout(t);
  const ops = realRetireOps({ run: withPrs([]) });

  // Proof 2: a commit of its own that sits on a remote branch.
  const tip = commitAndPush(feat);
  git(feat, 'fetch', '-q', 'origin');
  assert.deepEqual(await ops.safety({ repo: bare, worktree: feat, branch: 'feat' }), { safe: true, how: 'every commit on branch feat is on a remote branch', sha: tip });

  // Proof 1 through a merge commit: the tip sits off the base's first-parent line.
  git(origin, 'merge', '-q', '--no-ff', '-m', 'merge feat', 'feat');
  git(feat, 'fetch', '-q', 'origin');
  assert.deepEqual(await ops.safety({ repo: bare, worktree: feat, branch: 'feat' }), { safe: true, how: 'branch feat is merged into origin/main', sha: tip });

  // Proof 1 through a fast-forward: the tip sits on the base's first-parent
  // line, and the branch's reflog shows the commit was made on it.
  git(feat, 'merge', '-q', '--ff-only', 'origin/main');
  const second = commitAndPush(feat, 'c.txt');
  git(origin, 'merge', '-q', '--ff-only', 'feat');
  git(feat, 'fetch', '-q', 'origin');
  assert.deepEqual(await ops.safety({ repo: bare, worktree: feat, branch: 'feat' }), { safe: true, how: 'branch feat is merged into origin/main', sha: second });

  const answer = await retireForRelay(relayAsk(feat), retireDeps());
  assert.equal(answer.outcome, 'removed', JSON.stringify(answer));
  assert.equal(fs.existsSync(feat), false);
});

// Why a spawn refuses the claim rather than leaving it to retirement (issue
// #902): retirement judges the directory as it stands then. A shared checkout
// that only its default branch marks as main stops reading as main once the
// child switches it to a branch of its own, and nothing else says it is shared.
test('a shared checkout that only its branch marks as main is removed once the child switched that branch', async (t) => {
  const { root, bare } = bareLayout(t);
  const ops = realRetireOps({ run: withPrs([]) });
  const shared = path.join(root, 'x', 'shared');
  git(root, `--git-dir=${bare}`, 'worktree', 'add', '-q', shared, 'main');
  const before = await ops.inspect(shared);
  assert.ok(!('error' in before));
  assert.equal(before.main, 'it has the default branch main checked out');
  const kept = await retireForRelay(relayAsk(shared), retireDeps());
  assert.equal(kept.outcome, 'refused', 'on its default branch it stays');

  git(shared, 'switch', '-q', '-c', 'task');
  fs.writeFileSync(path.join(shared, 'task.txt'), 'task\n');
  git(shared, 'add', 'task.txt');
  git(shared, 'commit', '-q', '-m', 'task');
  git(shared, 'push', '-q', 'origin', 'task');
  git(shared, 'fetch', '-q', 'origin');
  const answer = await retireForRelay(relayAsk(shared), retireDeps());
  assert.equal(answer.outcome, 'removed', JSON.stringify(answer));
  assert.equal(fs.existsSync(shared), false);
});

test('uncommitted changes refuse retirement whatever the branch shows (issue #599)', async (t) => {
  const { origin, bare, feat } = bareLayout(t);
  const ops = realRetireOps({ run: withPrs([]) });
  commitAndPush(feat);
  git(feat, 'fetch', '-q', 'origin');
  assert.equal((await ops.safety({ repo: bare, worktree: feat, branch: 'feat' })).safe, true, 'the branch itself is proven');
  fs.writeFileSync(path.join(feat, 'half.txt'), 'half\n');
  const answer = await retireForRelay(relayAsk(feat), retireDeps());
  assert.equal(answer.outcome, 'refused');
  assert.match(answer.outcome === 'refused' ? answer.reason : '', /^condition 2 \(clean\): .* has 1 uncommitted path\(s\): \?\? half\.txt/);
  assert.equal(fs.existsSync(path.join(feat, 'half.txt')), true);
});

test('a stash refuses retirement whatever the branch shows, in the bare layout where git stash list needs a work tree (issue #599)', async (t) => {
  const { origin, bare, feat } = bareLayout(t);
  const ops = realRetireOps({ run: withPrs([]) });
  commitAndPush(feat);
  git(feat, 'fetch', '-q', 'origin');
  fs.writeFileSync(path.join(feat, 'half.txt'), 'half\n');
  git(feat, 'stash', 'push', '-q', '-u', '-m', 'half done');
  assert.deepEqual(await ops.dirty(feat), []);
  assert.deepEqual(await ops.stashes(bare, 'feat'), ['On feat: half done'], 'the stash is read from the bare repository');
  assert.deepEqual(await ops.stashes(bare, 'main'), []);
  const answer = await retireForRelay(relayAsk(feat), retireDeps());
  assert.equal(answer.outcome, 'refused');
  assert.match(answer.outcome === 'refused' ? answer.reason : '', /^condition 2 \(stash\): 1 stash entry on feat \(On feat: half done\)/);
  assert.equal(fs.existsSync(feat), true);
});

test('a move leaves nothing at risk in a branch with no commit of its own, while retirement still keeps it', async (t) => {
  const { feat } = bareLayout(t);
  const ops = realRetireOps({ run: withPrs([]) });
  const facts = await ops.inspect(feat);
  assert.ok(!('error' in facts) && facts.branch);
  const retire = await workChecks(ops, { ...facts, branch: facts.branch });
  assert.equal(retire.failing.length, 1);
  assert.match(retire.failing[0] ?? '', /^branch feat has no commit of its own/);
  assert.deepEqual(await worktreesAtRisk([feat], [], ops), [], 'nothing of its own can stay behind');

  fs.writeFileSync(path.join(feat, 'b.txt'), 'b\n');
  git(feat, 'add', 'b.txt');
  git(feat, 'commit', '-q', '-m', 'b');
  const risks = await worktreesAtRisk([feat], [], ops);
  assert.equal(risks.length, 1, 'an unpushed commit of its own is at risk');
  assert.match(risks[0]?.risks.join('; ') ?? '', /branch feat has 1 commit\(s\) on no remote/);
});

test('a stash git cannot read refuses retirement and says so, rather than counting an entry', async (t) => {
  const { feat } = bareLayout(t);
  commitAndPush(feat);
  git(feat, 'fetch', '-q', 'origin');
  fs.writeFileSync(path.join(feat, 'half.txt'), 'half\n');
  git(feat, 'stash', 'push', '-q', '-u', '-m', 'half done');
  const broken: Runner = (command, args, cwd) =>
    command === 'git' && args.includes('--walk-reflogs') && args.includes('refs/stash') ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: bad object refs/stash\n' }) : withPrs([])(command, args, cwd);
  const ops = realRetireOps({ run: broken });
  const facts = await ops.inspect(feat);
  assert.ok(!('error' in facts) && facts.branch);
  assert.deepEqual(await ops.stashes(facts.repo, 'feat'), { error: 'fatal: bad object refs/stash' });

  const unreadable = /git could not read the stash of .*x\.git, so Bellwether cannot tell whether branch feat has a stash: fatal: bad object refs\/stash/;
  const checks = await workChecks(ops, { ...facts, branch: facts.branch });
  assert.ok(checks.failing.some((line) => unreadable.test(line)), JSON.stringify(checks.failing));
  assert.ok(!checks.failing.some((line) => /stash entr/.test(line)), 'no entry is counted');

  const answer = await retireForRelay(relayAsk(feat), { ops, busyRetries: 0, busyDelayMs: 0 });
  assert.equal(answer.outcome, 'refused');
  const reason = answer.outcome === 'refused' ? answer.reason : '';
  assert.match(reason, /^condition 2 \(stash\): /);
  assert.match(reason, unreadable);
  assert.doesNotMatch(reason, /stash entr/);
  assert.equal(fs.existsSync(feat), true);
});
