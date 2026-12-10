// The commit a workflow builds its worktrees from (docs/design/workflows.md,
// "A workflow is a holder", issue #717). The workflow records it once at its
// start, so a step replayed after a restart builds from the same commit and
// never from wherever the branch has moved. Nothing is cloned or fetched: a
// machine that lacks the repository refuses the step by name.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { bellwetherHome } from './paths.ts';
import { toolPath } from './tool-path.ts';

/** A repository and the commit a workflow's worktrees start at. */
export interface RepoBase {
  /** The repository's worktree root, as git reports it. */
  repo: string;
  commit: string;
}

/**
 * The base at a directory, or nothing when it is not in a repository, the
 * repository has no commit yet, or git cannot run. A workflow may run without
 * one; a step that asks for a worktree then refuses by name.
 */
export function repoBaseAt(cwd: string): RepoBase | undefined {
  const git = toolPath('git');
  const top = spawnSync(git, ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) return undefined;
  const head = spawnSync(git, ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (head.status !== 0) return undefined;
  const repo = top.stdout.trim();
  const commit = head.stdout.trim();
  return repo && commit ? { repo, commit } : undefined;
}

/** What a step's worktree is, once its machine holds it. */
export interface EnsuredWorktree {
  dir: string;
  branch: string;
  /** Whether this call created it, or found the one an earlier call made. */
  created: boolean;
}

/** A refusal that names the directory, the branch or the commit that stands in the way. */
export class WorktreeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorktreeRefused';
  }
}

/**
 * Make sure the worktree a step builds from exists, and return it. It is
 * idempotent for one place: the same directory and branch come back when they
 * match the recorded base, so a retry after a lost answer finds one worktree,
 * and anything else at that path or on that branch is refused rather than
 * overwritten. Bellwether never clones: the directory's repository must hold
 * the base commit already.
 */
export function ensureWorktree(ask: { cwd: string; base: string; workflow: string; place: string; root?: string }): EnsuredWorktree {
  const git = toolPath('git');
  const run = (cwd: string, args: string[]): { ok: boolean; out: string } => {
    const result = spawnSync(git, ['-C', cwd, ...args], { encoding: 'utf8' });
    return { ok: result.status === 0, out: result.stdout.trim() };
  };
  const top = run(ask.cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new WorktreeRefused(`${ask.cwd} is not in a git repository on this machine, and Bellwether clones nothing. Point the step at a directory whose machine already holds the repository.`);
  const repo = top.out;
  const head = run(repo, ['rev-parse', 'HEAD']);
  if (!head.ok || head.out !== ask.base) throw new WorktreeRefused(`the repository at ${repo} stands at ${head.ok ? head.out : 'no commit'}, and the workflow's base is ${ask.base}. Check that repository out at the base, or start the workflow again.`);
  const root = ask.root ?? path.join(bellwetherHome(), 'worktrees');
  // A place carries colons and a 64-character hash; the path and the branch both take a slug of it.
  const slug = ask.place.replace(/[^A-Za-z0-9]+/g, '-');
  const dir = path.join(root, ask.workflow, slug);
  const branch = `bellwether/${ask.workflow}/${slug}`;
  if (dir === repo || path.resolve(dir).startsWith(`${path.resolve(repo)}${path.sep}`)) throw new WorktreeRefused(`the worktree ${dir} would sit inside the repository ${repo}, and Bellwether builds a step's worktree outside it.`);
  const here = run(dir, ['rev-parse', 'HEAD']);
  if (here.ok) {
    const branchHere = run(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (here.out === ask.base && branchHere.out === branch) return { dir, branch, created: false };
    throw new WorktreeRefused(`${dir} already holds another worktree (at ${here.out}, on ${branchHere.out || 'no branch'}), and Bellwether doesn't replace it.`);
  }
  if (run(repo, ['rev-parse', '--verify', `refs/heads/${branch}`]).ok) throw new WorktreeRefused(`branch ${branch} exists and is not this step's worktree, and Bellwether doesn't reuse it.`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const added = spawnSync(git, ['-C', repo, 'worktree', 'add', '-b', branch, dir, ask.base], { encoding: 'utf8' });
  if (added.status !== 0) throw new WorktreeRefused(`git could not build the worktree ${dir} from ${ask.base}: ${(added.stderr || added.stdout).trim()}`);
  return { dir, branch, created: true };
}
