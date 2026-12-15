// Tier 1: the worktree a workflow step builds from its base (issue #717). A
// scratch repository stands in for the step's machine. The call is idempotent
// for one place, refuses a repository that moved off the base, refuses a path
// or a branch that belongs to someone else, and never clones.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bellwetherHome } from '../../src/core/paths.ts';
import { ensureWorktree, repoBaseAt, WorktreeRefused } from '../../src/core/repo-base.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function repository(): { repo: string; base: string; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-worktree-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'file.txt'), 'one\n');
  git(repo, 'add', 'file.txt');
  git(repo, 'commit', '-q', '-m', 'one');
  return { repo, base: git(repo, 'rev-parse', 'HEAD'), root: path.join(root, 'worktrees') };
}

test('a worktree is built once from the recorded base, and the same place returns it without a second one', () => {
  const { repo, base, root } = repository();
  const ask = { cwd: repo, base, workflow: 'wf_abc', place: '0:aaaaaaaaaa:1', root };
  const first = ensureWorktree(ask);
  assert.equal(first.created, true);
  assert.equal(git(first.dir, 'rev-parse', 'HEAD'), base);
  assert.equal(git(first.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), first.branch);
  const again = ensureWorktree(ask);
  assert.deepEqual(again, { ...first, created: false });
  assert.equal(fs.readdirSync(path.join(root, 'wf_abc')).length, 1, 'one worktree for the place');
});

test('a repository ahead of the base still holds it, so the worktree builds; a base it lacks is refused and nothing is built', () => {
  const { repo, base, root } = repository();
  fs.writeFileSync(path.join(repo, 'file.txt'), 'two\n');
  git(repo, 'commit', '-q', '-am', 'two');
  const built = ensureWorktree({ cwd: repo, base, workflow: 'wf_abc', place: '0:aaaaaaaaaa:1', root });
  assert.equal(git(built.dir, 'rev-parse', 'HEAD'), base, 'the worktree stands at the base, not at the branch tip');
  assert.throws(() => ensureWorktree({ cwd: repo, base: 'b'.repeat(40), workflow: 'wf_abc2', place: '0:bbbbbbbbbb:1', root }), (error: unknown) => error instanceof WorktreeRefused && /does not hold the workflow's base commit .* never fetches/.test(error.message));
  assert.equal(fs.existsSync(path.join(root, 'wf_abc2')), false);
});

test('a worktree another repository made at the same path, branch and commit is refused', () => {
  const { repo, base, root } = repository();
  const ask = { cwd: repo, base, workflow: 'wf_abc', place: '0:aaaaaaaaaa:1', root };
  const made = ensureWorktree(ask);
  // A clone holds the same commit and can carry the same branch name: only the repository tells them apart.
  const clone = `${repo}-clone`;
  git(path.dirname(repo), 'clone', '-q', repo, clone);
  execFileSync('git', ['-C', made.dir, 'worktree', 'remove', '--force', made.dir]);
  execFileSync('git', ['-C', repo, 'branch', '-D', made.branch]);
  const foreign = execFileSync('git', ['-C', clone, 'worktree', 'add', '-b', made.branch, made.dir, base], { encoding: 'utf8' });
  assert.equal(typeof foreign, 'string');
  assert.throws(() => ensureWorktree(ask), (error: unknown) => error instanceof WorktreeRefused && /already holds another worktree/.test(error.message));
});

test('a directory that is not in a repository is refused by name, and Bellwether clones nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-notrepo-'));
  assert.throws(() => ensureWorktree({ cwd: dir, base: 'a'.repeat(40), workflow: 'wf_abc', place: '0:aaaaaaaaaa:1' }), /not in a git repository .* clones nothing/);
});

test('a workflow start records the repository and its commit, and reads nothing when the folder is not one', () => {
  const { repo, base } = repository();
  // git reports the worktree root with its links resolved, as macOS resolves /tmp to /private/tmp.
  assert.deepEqual(repoBaseAt(repo), { repo: fs.realpathSync(repo), commit: base });
  assert.equal(repoBaseAt(fs.mkdtempSync(path.join(os.tmpdir(), 'bw-notrepo2-'))), undefined);
});

test("a root under the Bellwether home, and a plain directory at the place's path, are each refused by a sentence", () => {
  const { repo, base } = repository();
  const underHome = path.join(bellwetherHome(), 'worktrees');
  assert.throws(() => ensureWorktree({ cwd: repo, base, workflow: 'wf_abc', place: '0:aaaaaaaaaa:1', root: underHome }), /sits under the Bellwether home/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-worktree-root-'));
  const ask = { cwd: repo, base, workflow: 'wf_abc', place: '0:aaaaaaaaaa:1', root };
  // The same workflow and place name the same path: a plain directory there is refused before git speaks.
  const plain = path.join(root, 'wf_abc', '0-aaaaaaaaaa-1-effcd83ec246');
  fs.mkdirSync(plain, { recursive: true });
  assert.throws(() => ensureWorktree(ask), /already exists and is not a git worktree/);
});
