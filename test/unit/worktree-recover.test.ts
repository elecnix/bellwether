// Tier 1: a retired agent's worktree comes back at its recorded head, against
// real git in scratch repositories (docs/design/watch-plugins.md, "Authority").
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recoverWorktree, WorktreeUnrecoverable } from '../../src/core/worktree-recover.ts';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.invalid', GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.invalid' } }).trim();

/** An origin with a commit on a branch and the same commit under a pull request ref, and a clone that has neither. */
function repos(): { origin: string; clone: string; sha: string; root: string } {
  // Under the preload's root, which goes when the process exits, even after a failure.
  const root = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'recover-'));
  const origin = path.join(root, 'origin');
  fs.mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(origin, 'a.txt'), 'a\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'base');
  const clone = path.join(root, 'clone');
  execFileSync('git', ['clone', '-q', origin, clone]);
  git(origin, 'checkout', '-q', '-b', 'example-work');
  fs.writeFileSync(path.join(origin, 'b.txt'), 'b\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'work');
  const sha = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'update-ref', 'refs/pull/7/head', sha);
  git(origin, 'checkout', '-q', 'main');
  return { origin, clone, sha, root };
}

test('a worktree comes back at its SHA from the branch the remote still has, on a branch named after the old one', async () => {
  const { clone, sha, root } = repos();
  const worktree = path.join(root, 'wt');
  const answer = await recoverWorktree({ repo: clone, worktree, branch: 'example-work', sha });
  assert.deepEqual(answer, { recreated: true, from: 'branch example-work', branch: 'example-work' });
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), sha);
  assert.equal(fs.readFileSync(path.join(worktree, 'b.txt'), 'utf8'), 'b\n');
});

test('a branch the remote deleted comes back from the pull request ref, and a taken local name gets a suffix', async () => {
  const { origin, clone, sha, root } = repos();
  git(origin, 'branch', '-q', '-D', 'example-work');
  git(clone, 'branch', '-q', 'example-work');
  const worktree = path.join(root, 'wt');
  const answer = await recoverWorktree({ repo: clone, worktree, branch: 'example-work', sha, pr: 7 });
  assert.deepEqual(answer, { recreated: true, from: 'refs/pull/7/head', branch: `example-work-resumed-${sha.slice(0, 7)}` });
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), sha);
});

test('a SHA neither ref holds is refused by name, and a worktree on disk is left alone', async () => {
  const { origin, clone, sha, root } = repos();
  git(origin, 'branch', '-q', '-D', 'example-work');
  git(origin, 'update-ref', '-d', 'refs/pull/7/head');
  git(origin, 'reflog', 'expire', '--expire=now', '--all');
  git(origin, 'gc', '-q', '--prune=now');
  await assert.rejects(recoverWorktree({ repo: clone, worktree: path.join(root, 'wt'), branch: 'example-work', sha, pr: 7 }), (error: Error) => error instanceof WorktreeUnrecoverable && error.message.startsWith(`worktree unrecoverable: ${sha}`));
  assert.deepEqual(await recoverWorktree({ repo: clone, worktree: clone, branch: 'main', sha }), { recreated: false });
});
