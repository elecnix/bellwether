// A retired agent's worktree, brought back for a resume on request
// (docs/design/watch-plugins.md, "Resume on request", "Authority").
// Retirement removes a worktree only once its work is on a remote branch or in
// a merged pull request, so an agent that gets an answer after it retired
// usually has none. The resume recreates it at the head SHA retirement
// recorded: from the branch when the remote still has it, and otherwise from
// `refs/pull/<n>/head`, on a fresh local branch named after the old one.
import { toolPath } from './machine-binaries.ts';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** What retirement recorded about the worktree it removed. */
export interface RecordedHead {
  repo: string;
  worktree: string;
  branch: string;
  sha: string;
  /** The pull request whose head was this SHA, when retirement found one. */
  pr?: number;
}

/** Runs git in a repository and answers its standard output, or throws. A test passes its own. */
export type Git = (repo: string, args: string[]) => Promise<string>;

export const systemGit: Git = async (repo, args) => (await run(toolPath('git'), ['-C', repo, ...args], { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })).stdout;

/** A refusal that names the SHA nothing could bring back. */
export class WorktreeUnrecoverable extends Error {
  constructor(sha: string, why: string) {
    super(`worktree unrecoverable: ${sha} (${why})`);
    this.name = 'WorktreeUnrecoverable';
  }
}

async function holds(git: Git, repo: string, sha: string): Promise<boolean> {
  try {
    await git(repo, ['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function fetched(git: Git, repo: string, ref: string): Promise<boolean> {
  try {
    await git(repo, ['fetch', '--quiet', 'origin', ref]);
    return true;
  } catch {
    return false;
  }
}

async function localBranchExists(git: Git, repo: string, branch: string): Promise<boolean> {
  try {
    await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Recreate a removed worktree at its recorded head. A worktree still on disk
 * is left as it is. The answer says where the commit came from and which
 * local branch now holds it.
 */
export async function recoverWorktree(head: RecordedHead, git: Git = systemGit): Promise<{ recreated: boolean; from?: string; branch?: string }> {
  if (fs.existsSync(head.worktree)) return { recreated: false };
  let from: string | undefined;
  if (await holds(git, head.repo, head.sha)) from = 'the repository';
  if (!from && (await fetched(git, head.repo, head.branch)) && (await holds(git, head.repo, head.sha))) from = `branch ${head.branch}`;
  if (!from && head.pr !== undefined && (await fetched(git, head.repo, `refs/pull/${head.pr}/head`)) && (await holds(git, head.repo, head.sha))) from = `refs/pull/${head.pr}/head`;
  if (!from) throw new WorktreeUnrecoverable(head.sha, head.pr !== undefined ? `neither branch ${head.branch} nor refs/pull/${head.pr}/head holds it` : `branch ${head.branch} does not hold it, and retirement recorded no pull request`);
  // The old branch may still exist here, as another agent's or a person's, so a taken name gets the SHA as a suffix rather than moving that branch.
  const branch = (await localBranchExists(git, head.repo, head.branch)) ? `${head.branch}-resumed-${head.sha.slice(0, 7)}` : head.branch;
  await git(head.repo, ['worktree', 'add', '-b', branch, head.worktree, head.sha]);
  return { recreated: true, from, branch };
}
