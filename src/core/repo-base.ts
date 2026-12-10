// The commit a workflow builds its worktrees from (docs/design/workflows.md,
// "A workflow is a holder", issue #717). The workflow records it once at its
// start, so a step replayed after a restart builds from the same commit and
// never from wherever the branch has moved. Nothing is cloned or fetched: a
// machine that lacks the repository refuses the step by name.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  // The machine must already hold the base commit. It may hold later work too: a worktree adds from the base wherever the branch stands.
  if (!run(repo, ['cat-file', '-e', `${ask.base}^{commit}`]).ok) throw new WorktreeRefused(`the repository at ${repo} does not hold the workflow's base commit ${ask.base}, and Bellwether never fetches. Bring that commit to this machine, or start the workflow again.`);
  const root = ask.root ?? path.join(path.dirname(repo), '.bellwether-worktrees');
  // A place carries colons and a 64-character hash; the path and the branch both take a slug of it and a short hash, so two places never share either.
  const slug = ask.place.replace(/[^A-Za-z0-9]+/g, '-');
  const short = createHash('sha256').update(ask.place).digest('hex').slice(0, 12);
  const dir = path.join(root, ask.workflow, `${slug.slice(0, 48)}-${short}`);
  const branch = `bellwether/${ask.workflow}/${slug.slice(0, 40)}-${short}`;
  if (path.resolve(dir).startsWith(`${path.resolve(repo)}${path.sep}`) || path.resolve(dir) === path.resolve(repo)) throw new WorktreeRefused(`the worktree ${dir} would sit inside the repository ${repo}, and Bellwether builds a step's worktree outside it.`);
  // Never under the daemon's own home, whatever repository sits inside it: a home cleanup would strand the step's work.
  const home = path.resolve(bellwetherHome());
  if (path.resolve(root) === home || path.resolve(root).startsWith(`${home}${path.sep}`)) throw new WorktreeRefused(`the worktree root ${root} sits under the Bellwether home ${home}, and a step's harness writes in its worktree. Point the step at a repository outside the home.`);
  if (!writable(root)) throw new WorktreeRefused(`the worktree root ${root} is not writable on this machine, and a step's harness writes in its worktree.`);
  const here = run(dir, ['rev-parse', 'HEAD']);
  if (!here.ok && fs.existsSync(dir)) throw new WorktreeRefused(`${dir} already exists and is not a git worktree, and Bellwether doesn't replace it.`);
  if (here.ok) {
    const branchHere = run(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const commonHere = run(dir, ['rev-parse', '--git-common-dir']);
    const commonRepo = run(repo, ['rev-parse', '--git-common-dir']);
    if (here.out === ask.base && branchHere.out === branch && sameRepository(commonHere.out, dir, commonRepo.out, repo)) return { dir, branch, created: false };
    throw new WorktreeRefused(`${dir} already holds another worktree (at ${here.out}, on ${branchHere.out || 'no branch'}), and Bellwether doesn't replace it.`);
  }
  if (run(repo, ['rev-parse', '--verify', `refs/heads/${branch}`]).ok) throw new WorktreeRefused(`branch ${branch} exists and is not this step's worktree, and Bellwether doesn't reuse it.`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const added = spawnSync(git, ['-C', repo, 'worktree', 'add', '-b', branch, dir, ask.base], { encoding: 'utf8' });
  if (added.status !== 0) throw new WorktreeRefused(`git could not build the worktree ${dir} from ${ask.base}: ${(added.stderr || added.stdout).trim()}`);
  return { dir, branch, created: true };
}

/** Two git common directories name one repository, whether git printed a relative path or an absolute one, and each is read from the directory git ran in. */
function sameRepository(here: string, hereFrom: string, repo: string, repoFrom: string): boolean {
  if (!here || !repo) return false;
  const resolve = (value: string, from: string): string => path.resolve(path.isAbsolute(value) ? value : path.join(from, value));
  try {
    return fs.realpathSync(resolve(here, hereFrom)) === fs.realpathSync(resolve(repo, repoFrom));
  } catch {
    return resolve(here, hereFrom) === resolve(repo, repoFrom);
  }
}

/** Whether a directory can take a worktree: the directory itself when it exists, and otherwise its nearest existing ancestor. */
function writable(dir: string): boolean {
  let at = path.resolve(dir);
  while (!fs.existsSync(at)) {
    const up = path.dirname(at);
    if (up === at) return false;
    at = up;
  }
  try {
    fs.accessSync(at, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
