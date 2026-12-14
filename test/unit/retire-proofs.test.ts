// Tier 1: the proofs retirement accepts before it removes a worktree, run on
// the real operations against a scripted git and gh. No repository is read.
import assert from 'node:assert/strict';
import test from 'node:test';
import { realRetireOps, type Runner } from '../../src/core/retire.ts';

const REPO = '/repos/x.git';
const TIP = 'abc123def4567890';

interface Script {
  /** Whether the tip is an ancestor of the default branch. */
  ancestor?: boolean;
  /** Whether the tip sits on the default branch's first-parent line, as a commit that branch made itself. */
  onBaseLine?: boolean;
  /** The branch's reflog, as `sha<TAB>subject` lines, newest first. */
  reflog?: string[];
  /** How many of the branch's commits sit on no remote branch. */
  unpushed?: number;
  prs?: { number: number; state: string; headRefOid: string }[];
  /** gh cannot be run at all, as when the daemon's PATH lacks it (issue #551). */
  ghMissing?: boolean;
}

/** A runner that answers git and gh from the script and records every argument list. */
function scripted(script: Script): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const run: Runner = async (command, args) => {
    calls.push([command, ...args]);
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    if (command === 'gh' && script.ghMissing) return { code: 127, stdout: '', stderr: 'spawn gh ENOENT' };
    if (command === 'gh') return ok(JSON.stringify(script.prs ?? []));
    const verb = args.slice(1);
    if (verb[0] === 'rev-parse') return ok(`${TIP}\n`);
    if (verb[0] === 'merge-base') {
      // The tip against the default branch, or a reflog commit against the tip,
      // which contains only itself here.
      const inside = verb[3] === TIP ? verb[2] === TIP : script.ancestor;
      return inside ? ok() : { code: 1, stdout: '', stderr: '' };
    }
    if (verb[0] === 'rev-list' && verb[1] === '--first-parent') return ok(script.onBaseLine ? `fff000\n${TIP}\n` : 'fff000\n');
    if (verb[0] === 'rev-list') return ok(`${script.unpushed ?? 0}\n`);
    if (verb[0] === 'log' && verb[1] === '--walk-reflogs') return ok((script.reflog ?? []).join('\n'));
    return ok();
  };
  return { run, calls };
}

const ask = (script: Script) => {
  const { run, calls } = scripted(script);
  return realRetireOps({ run, proc: undefined })
    .safety({ repo: REPO, branch: 'feat', defaultBranch: 'origin/main' })
    .then((safety) => ({ safety, calls }));
};

test('proof 1: a branch whose tip the default branch contains is merged', async () => {
  const { safety } = await ask({ ancestor: true, unpushed: 3 });
  assert.deepEqual(safety, { safe: true, how: 'branch feat is merged into origin/main', sha: 'abc123def4567890' }, 'a tip off the first-parent line came in by a merge');

  const fastForwarded = await ask({ ancestor: true, onBaseLine: true, reflog: [`${TIP}\tcommit: the work`, 'base01\tbranch: Created from origin/main'] });
  assert.deepEqual(fastForwarded.safety, { safe: true, how: 'branch feat is merged into origin/main', sha: TIP }, 'a fast-forward merge of a commit made on the branch');
});

test('proof 1 refuses a branch with no commit of its own, which the default branch contains trivially (issue #599)', async () => {
  const unmoved = `branch feat has no commit of its own: its tip ${TIP.slice(0, 12)} is a commit of origin/main, and no commit on its reflog was made on it, so being inside origin/main proves nothing about its work`;
  const cut = await ask({ ancestor: true, onBaseLine: true, reflog: [`${TIP}\tbranch: Created from origin/main`] });
  assert.deepEqual(cut.safety, { safe: false, how: unmoved, sha: TIP, noOwnCommit: true });
  assert.ok(!cut.calls.some((call) => call.includes('--not') && call.includes('--remotes')), 'a remote holding the base proves nothing either');

  const noReflog = await ask({ ancestor: true, onBaseLine: true, unpushed: 0 });
  assert.deepEqual(noReflog.safety, { safe: false, how: unmoved, sha: TIP, noOwnCommit: true }, 'a bare repository may keep no reflog for the cut');

  const followed = await ask({ ancestor: true, onBaseLine: true, reflog: [`${TIP}\tmerge origin/main: Fast-forward`, 'old999\tcommit: discarded', 'base01\tbranch: Created from origin/main'] });
  assert.equal(followed.safety.noOwnCommit, true, 'a commit the tip does not contain is not merged work');

  const viaPr = await ask({ ancestor: true, onBaseLine: true, prs: [{ number: 7, state: 'MERGED', headRefOid: TIP }] });
  assert.deepEqual(viaPr.safety, { safe: true, how: 'branch feat is pushed and pull request #7 is merged', sha: TIP, pr: 7 }, 'a merged pull request that points at the tip still proves it');
});

test('proof 2: a branch whose every commit is on a remote branch is safe, and gh is not asked', async () => {
  const { safety, calls } = await ask({ unpushed: 0 });
  assert.deepEqual(safety, { safe: true, how: 'every commit on branch feat is on a remote branch', sha: 'abc123def4567890' });
  assert.ok(calls.some((call) => call.join(' ') === `git --git-dir=${REPO} rev-list --count ${TIP} --not --remotes`));
  assert.ok(!calls.some((call) => call[0] === 'gh'));
});

test('proof 3: a merged pull request whose head is the tip is safe; a closed one is not', async () => {
  const merged = await ask({ unpushed: 2, prs: [{ number: 5, state: 'MERGED', headRefOid: TIP }] });
  assert.deepEqual(merged.safety, { safe: true, how: 'branch feat is pushed and pull request #5 is merged', sha: 'abc123def4567890', pr: 5 });

  const closed = await ask({ unpushed: 2, prs: [{ number: 6, state: 'CLOSED', headRefOid: TIP }] });
  assert.deepEqual(closed.safety, { safe: false, how: 'branch feat has 2 commit(s) on no remote, and pull request #6 was closed without merging' });

  const stale = await ask({ unpushed: 2, prs: [{ number: 3, state: 'MERGED', headRefOid: 'deadbeef' }] });
  assert.equal(stale.safety.safe, false, 'a merged pull request for an older tip does not cover new commits');
});

test('no proof: unpushed commits are named by count', async () => {
  const { safety } = await ask({ unpushed: 2 });
  assert.deepEqual(safety, { safe: false, how: `branch feat has 2 commit(s) on no remote, is not merged into origin/main, and no merged pull request has its tip ${TIP.slice(0, 12)}, so its work may exist nowhere else` });
});

test('removal never passes --force to git', async () => {
  const { run, calls } = scripted({});
  await realRetireOps({ run, proc: undefined }).removeWorktree(REPO, '/work/x/feat');
  assert.deepEqual(calls[0], ['git', `--git-dir=${REPO}`, 'worktree', 'remove', '/work/x/feat']);
  assert.ok(calls.every((call) => !call.includes('--force') && !call.includes('-f')), JSON.stringify(calls));
});

test('a gh the daemon cannot run says so, and does not call the work unsafe (issue #551)', async () => {
  const { safety } = await ask({ unpushed: 2, ghMissing: true });
  assert.equal(safety.safe, false);
  assert.equal(safety.missingTool, 'gh');
  assert.match(safety.how, /gh is not installed where this daemon can find it \(spawn gh ENOENT\), so Bellwether could not look for a merged pull request on branch feat/);
  assert.doesNotMatch(safety.how, /may exist nowhere else|is not merged/);
});
