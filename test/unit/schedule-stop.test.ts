// Tier 1: the checks the stop an hour after a job's until runs before it
// closes an agent (issue #631). The stop is never forced: an agent whose work a
// person calling agent_stop would be refused over stays running, and the
// answer names the check that refused.
import assert from 'node:assert/strict';
import test from 'node:test';
import { stopRefusal } from '../../src/core/schedule-end.ts';
import type { RetireOps, WorktreeFacts } from '../../src/core/retire.ts';
import type { ChildRecord } from '../../src/core/types.ts';

function child(extra: Partial<ChildRecord> = {}): ChildRecord {
  return { id: 'c-1', name: 'nightly-triage-1', kind: 'pi', harness: 'pi', paneId: 'w1:p1', host: 'local', origin: 'spawn', startedAt: '2026-12-04T15:00:00.000Z', lastStatus: 'idle', statusChangedAt: '2026-12-04T15:00:00.000Z', lastBusyAt: '2026-12-04T15:00:00.000Z', depth: 1, cwd: '/work/tree', ...extra } as ChildRecord;
}

function ops(options: { facts?: Partial<WorktreeFacts> | { error: string }; dirty?: string[]; safe?: boolean; open?: number; exists?: boolean } = {}): RetireOps {
  const facts = options.facts ?? {};
  return {
    inspect: async () => ('error' in facts ? facts : { worktree: '/work/tree', repo: '/work/repo.git', branch: 'feat-x', head: 'a'.repeat(40), defaultBranch: 'origin/main', ...facts }),
    dirty: async () => options.dirty ?? [],
    stashes: async () => [],
    safety: async () => ({ safe: options.safe ?? true, how: options.safe === false ? 'branch feat-x has 2 commit(s) on no remote' : 'every commit on branch feat-x is on a remote branch' }),
    openPullRequest: async () => options.open,
    dirExists: () => options.exists ?? true,
    busy: async () => [],
    worktreeExists: async () => true,
    branchExists: async () => true,
    removeWorktree: async () => {},
    deleteBranch: async () => {},
  };
}

test('a clean, pushed worktree with no open pull request lets the stop close the agent', async () => {
  assert.equal(await stopRefusal(child(), ops()), undefined);
  assert.equal(await stopRefusal(child(), ops({ facts: { error: 'not a git worktree' } })), undefined, 'a directory git does not know holds no work the stop could lose');
  assert.equal(await stopRefusal(child(), ops({ exists: false })), undefined);
});

test('a dirty worktree, unpushed commits, an open pull request or a turn in progress each leave the agent running, by name', async () => {
  assert.match(await stopRefusal(child(), ops({ dirty: [' M a.ts', '?? b.ts'] })) ?? '', /^its worktree \/work\/tree has 2 uncommitted path\(s\): M a\.ts, \?\? b\.ts$/);
  assert.match(await stopRefusal(child(), ops({ safe: false })) ?? '', /^branch feat-x has 2 commit\(s\) on no remote$/);
  assert.match(await stopRefusal(child(), ops({ open: 42 })) ?? '', /^pull request #42 from branch feat-x is still open$/);
  assert.match(await stopRefusal(child({ lastStatus: 'working' }), ops()) ?? '', /^it is working, and the stop never forces$/);
  assert.match(await stopRefusal(child({ lastStatus: 'blocked' }), ops()) ?? '', /^it is blocked, and the stop never forces$/);
});

test('a main worktree is judged by its changes alone, and an agent on another machine is left to its owner', async () => {
  assert.equal(await stopRefusal(child(), ops({ facts: { main: 'the first worktree of the repository', branch: 'main' }, safe: false })), undefined, 'the default branch of a main worktree is no branch of the agent\'s');
  assert.match(await stopRefusal(child(), ops({ facts: { main: 'the first worktree', branch: 'main' }, dirty: [' M a.ts'] })) ?? '', /uncommitted/);
  assert.match(await stopRefusal(child({ host: 'example-far' }), ops()) ?? '', /^it runs on machine example-far, whose worktree this daemon cannot judge$/);
});
