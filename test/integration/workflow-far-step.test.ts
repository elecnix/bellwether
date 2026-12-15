// Tier 2: a workflow's step on another machine (docs/design/workflows.md,
// "A workflow is a holder", issue #717). The step's call carries `machine`, and
// the daemon's workflow host places it with the same lookups agent_spawn uses:
// that machine's herdr, the registration that lets the child report, and its
// route file. The child record lands here, under the workflow's record, with
// its host, while nothing opens in this machine's herdr.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { bellwetherHome } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { openStore } from '../../src/core/store/index.ts';
import { startWorkflow } from '../../src/core/workflows.ts';
import { workflowHost } from '../../src/daemon/workflow-host.ts';
import { harnessStarts, startFakeHerdr, takesTypedLine } from '../fixtures/fake-herdr.ts';
import { FAKE_KIND } from '../fixtures/fake-harness.ts';
import type { ChildRecord } from '../../src/core/types.ts';

async function until(predicate: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`${what} never happened`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("a step that names a machine starts there, and its record under the workflow's names that host", async (t) => {
  const home = bellwetherHome();
  fs.mkdirSync(home, { recursive: true });
  const store = openStore(home);
  const here = await startFakeHerdr();
  let there: Awaited<ReturnType<typeof startFakeHerdr>> | undefined;
  there = await startFakeHerdr({
    respond: (request) => {
      // The brief typed into the far pane counts as taken once the harness reports a turn, as the real spawn requires.
      if (takesTypedLine(request, (pane) => there?.send({ event: 'pane_agent_status_changed', data: { pane_id: pane ?? 'w1:p1', agent_status: 'working' } }))) return undefined;
      return undefined;
    },
  });
  t.after(async () => {
    await here.stop();
    await there?.stop();
  });
  const owner = saveParent(emptyParent('pi', `workflow-far-owner-${process.pid}`, home, { workspaceId: 'w1', herdrSocket: here.socketPath }));
  const record = startWorkflow(store, { ownerId: owner.id, script: 'return 1;', cwd: home, budget: { maxSteps: 2, maxConcurrent: 1 }, host: 'local', ownerDepth: 0, herdr: here.socketPath, name: 'far' });
  const holder = readParent(record.holderId);
  assert.ok(holder);
  const registered: { holderId: string; host: string }[] = [];
  const host = workflowHost({
    store,
    log: () => {},
    now: Date.now,
    herdrAt: (socketPath) => new HerdrClient({ socketPath }),
    far: {
      clientFor: async (machine) => {
        assert.equal(machine, 'child-box');
        return new HerdrClient({ socketPath: there.socketPath });
      },
      registerRemote: async (parent, child: ChildRecord) => {
        registered.push({ holderId: parent.id, host: child.host ?? '' });
        return {} as never;
      },
    },
    holderService: () => ({ tool: async () => '' }) as never,
    closeHolderService: () => {},
  });
  const step = await host.spawnStep(holder, { prompt: 'Look there.', name: 'far-step', cwd: '/far/work', harness: FAKE_KIND, machine: 'child-box', place: { call: 0, hash: 'a'.repeat(64), attempt: 1 } }, () => {});
  assert.equal(step.host, 'child-box', "the step's record names the machine it runs on");
  assert.equal(readParent(record.holderId)?.children.find((child) => child.id === step.id)?.host, 'child-box', "the workflow's record holds it here, with its host");
  await until(() => harnessStarts(there).length === 1, 'the step start on the far machine');
  assert.deepEqual(harnessStarts(here), [], "this machine's herdr opened no tab");
  assert.deepEqual(registered.map((entry) => entry.holderId), [record.holderId], "the registration names the workflow's record as the parent");
});

test("a step with isolation worktree builds one from the workflow's base on its machine, and a retry finds it", async (t) => {
  const home = bellwetherHome();
  fs.mkdirSync(home, { recursive: true });
  const store = openStore(home);
  // The step's machine holds the repository at the base the workflow recorded.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-wf-worktree-'));
  execFileSync('git', ['-C', scratch, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', scratch, 'config', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', scratch, 'config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(scratch, 'file.txt'), 'one\n');
  execFileSync('git', ['-C', scratch, 'add', 'file.txt']);
  execFileSync('git', ['-C', scratch, 'commit', '-q', '-m', 'one']);
  const base = execFileSync('git', ['-C', scratch, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  let herdr: Awaited<ReturnType<typeof startFakeHerdr>> | undefined;
  herdr = await startFakeHerdr({
    respond: (request) => {
      if (takesTypedLine(request, (pane) => herdr?.send({ event: 'pane_agent_status_changed', data: { pane_id: pane ?? 'w1:p1', agent_status: 'working' } }))) return undefined;
      return undefined;
    },
  });
  t.after(async () => {
    await herdr?.stop();
  });
  const owner = saveParent(emptyParent('pi', `workflow-wt-owner-${process.pid}`, home, { workspaceId: 'w1', herdrSocket: herdr.socketPath }));
  const record = startWorkflow(store, { ownerId: owner.id, script: 'return 1;', cwd: scratch, budget: { maxSteps: 2, maxConcurrent: 2 }, host: 'local', ownerDepth: 0, herdr: herdr.socketPath, name: 'isolated', base: { repo: scratch, commit: base } });
  const holder = readParent(record.holderId);
  assert.ok(holder);
  const host = workflowHost({
    store,
    log: () => {},
    now: Date.now,
    herdrAt: (socketPath) => new HerdrClient({ socketPath }),
    holderService: () => ({ tool: async () => '' }) as never,
    closeHolderService: () => {},
  });
  const place = { call: 0, hash: 'b'.repeat(64), attempt: 1 };
  const first = await host.spawnStep(holder, { prompt: 'Work.', name: 'wt-step', cwd: scratch, harness: FAKE_KIND, isolation: 'worktree', place }, () => {});
  assert.equal(first.ownsWorktree, true, 'the workflow owns the worktree');
  // The root sits beside the repository as git reports it, with links resolved, as macOS resolves /tmp to /private/tmp.
  assert.ok(first.cwd?.startsWith(path.join(path.dirname(fs.realpathSync(scratch)), '.bellwether-worktrees')), `the worktree sits outside the repository and the home: ${first.cwd}`);
  assert.equal(execFileSync('git', ['-C', first.cwd as string, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), base);
  // A retry at the same place after a lost answer finds the same worktree and builds no second one.
  const again = await host.spawnStep(holder, { prompt: 'Work.', name: 'wt-step', cwd: scratch, harness: FAKE_KIND, isolation: 'worktree', place }, () => {});
  assert.equal(again.cwd, first.cwd, 'the retry built no second worktree');
  assert.equal(fs.readdirSync(path.join(path.dirname(scratch), '.bellwether-worktrees', record.id)).length, 1);
});
