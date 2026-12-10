// Tier 1: the daemon's side of a workflow (docs/design/workflows.md), with a
// stand-in runner and stand-in steps over a real store in a scratch home. The
// cases count spawns: a runner crash and a daemon restart each replay the
// script, and no settled step starts again.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import { store } from '../../src/core/store/index.ts';
import { replayOf } from '../../src/core/workflows.ts';
import type { ChildRecord, OutboxEntry, ParentRecord } from '../../src/core/types.ts';
import type { WorkflowRecord } from '../../src/core/workflow-types.ts';
import { WorkflowEngine, type EngineDeps } from '../../src/daemon/workflow-engine.ts';
import type { RunnerStart } from '../../src/daemon/workflow-supervisor.ts';
import { callHash } from '../../src/workflows/runner.ts';
import type { ToRunner } from '../../src/workflows/protocol.ts';
import { childRecord } from '../fixtures/two-machines.ts';

type Result = Extract<ToRunner, { type: 'result' }>;

interface Rig {
  engine: WorkflowEngine;
  deps: EngineDeps;
  spawns: string[];
  stopped: string[];
  notices: { receipt: string; text: string }[];
  starts: RunnerStart[];
  running: Set<string>;
  /** Give the engine an event about a step, as the holder's watcher would. */
  event(childId: string, event: OutboxEntry['event'], text: string): void;
  refusal?: string;
}

let owners = 0;
function ownerId(): string {
  owners += 1;
  return `claude-code-owner-${process.pid}-${owners}`;
}

function rig(shared?: Pick<Rig, 'spawns' | 'stopped' | 'notices'>, far?: { host: string; paneHerdr: string }): Rig {
  const listeners = new Map<string, (entries: OutboxEntry[]) => void>();
  const out: Rig = {
    spawns: shared?.spawns ?? [],
    stopped: shared?.stopped ?? [],
    notices: shared?.notices ?? [],
    starts: [],
    running: new Set(),
    event: (childId: string, event: OutboxEntry['event'], text: string) => {
      for (const listener of listeners.values()) listener([{ receipt: `r-${childId}-${event}`, childId, name: childId, kind: 'claude', paneId: '', event, text, at: new Date().toISOString(), read: false }]);
    },
  } as unknown as Rig;
  out.deps = {
    store: store(),
    log: () => undefined,
    now: () => Date.now(),
    runner: {
      start: (start) => {
        out.starts.push(start);
        out.running.add(start.workflowId);
      },
      stop: async (id) => {
        out.running.delete(id);
      },
      isRunning: (id) => out.running.has(id),
    },
    spawnStep: async (holder: ParentRecord, call, beforeRecord) => {
      const child = childRecord({ id: `step-${call.name}`, name: call.name, paneId: `w9:${call.name}`, ...(far ? { host: far.host, paneHerdr: far.paneHerdr } : {}) });
      beforeRecord(child);
      upsertChild(holder.id, child);
      out.spawns.push(call.name);
      return child;
    },
    stopStep: async (holder, child: ChildRecord) => {
      out.stopped.push(child.name);
      upsertChild(holder.id, childRecord({ id: child.id, name: child.name, paneId: child.paneId, exitedAt: new Date().toISOString() }));
    },
    ownerRefusal: () => out.refusal,
    watchSteps: (holderId, onEntries) => {
      listeners.set(holderId, onEntries);
      return () => listeners.delete(holderId);
    },
    notifyOwner: (_record: WorkflowRecord, receipt, text) => out.notices.push({ receipt, text }),
    ownerPlace: () => ({ host: 'local', depth: 0 }),
    restartDelay: () => 0,
  };
  out.engine = new WorkflowEngine(out.deps);
  return out;
}

/** Play one agent call as the runner would, and wait for its answer. */
function call(r: Rig, id: string, index: number, prompt: string): Promise<Result> {
  const args = { prompt };
  const answer = new Promise<Result>((resolve) => r.engine.handlers.onCall(id, { type: 'call', request: `r${index}-${Math.random()}`, call: index, hash: callHash('agent', args), kind: 'agent', args }, resolve));
  // A call nobody answers fails the case within 2 s, rather than holding the file to its timeout.
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`call ${index} got no answer`)), 2_000);
    timer.unref();
  });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

/** Let the engine's own awaits run. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

function stepOf(r: Rig, id: string, index: number): ChildRecord {
  const record = r.deps.store.workflow(id) as WorkflowRecord;
  const state = [...replayOf(r.deps.store.journal(id)).values()].filter((entry) => entry.place.call === index).at(-1);
  const child = readParent(record.holderId)?.children.find((entry) => entry.id === state?.childId);
  assert.ok(child, `no step at call ${index}`);
  return child;
}

const budget = { maxSteps: 5, maxConcurrent: 5 };

test('a step starts as a child of the workflow, its report answers the call, and the return ends the workflow with one notice', async () => {
  const r = rig();
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget, name: 'one' });
  assert.equal(r.starts.length, 1);
  const answer = call(r, record.id, 0, 'first');
  await tick();
  assert.equal(r.spawns.length, 1);
  r.event(stepOf(r, record.id, 0).id, 'report', 'step-one reported done:\nthe first result');
  assert.deepEqual(await answer, { type: 'result', request: (await answer).request, ok: true, value: 'the first result' });
  assert.deepEqual(r.stopped, [stepOf(r, record.id, 0).name], 'a settled step retires');
  r.engine.handlers.onReturn(record.id, { all: 'done' });
  await tick();
  await tick();
  const ended = r.deps.store.workflow(record.id);
  assert.equal(ended?.workflowState, 'ended');
  assert.equal(ended?.end?.outcome, 'done');
  assert.equal(r.notices.length, 1);
  assert.equal(r.notices[0]?.receipt, `workflow-end-${record.id}`);
  assert.match(r.notices[0]?.text ?? '', /is done/);
});

test("a start records the repository and the commit its worktrees build from, read once (issue #717)", () => {
  const r = rig();
  r.deps.repoBase = (cwd) => (cwd === '/work' ? { repo: '/work', commit: 'a'.repeat(40) } : undefined);
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget });
  assert.deepEqual(r.deps.store.workflow(record.id)?.base, { repo: '/work', commit: 'a'.repeat(40) });
});

test("the end event waits for a settled step's retirement, so a kept worktree is named once (issue #717)", async () => {
  const r = rig();
  r.deps.retireWaitMs = () => 2_000;
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget });
  const answer = call(r, record.id, 0, 'isolated');
  await tick();
  const step = stepOf(r, record.id, 0);
  // The stop answers after the settle and writes the retirement outcome the end event reads.
  r.deps.stopStep = async (holder, child) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    upsertChild(holder.id, { ...child, exitedAt: new Date().toISOString(), ownsWorktree: true, cwd: '/home/.bellwether/worktrees/wf/place', retireOutcome: 'refused', retireReason: 'the worktree has unpushed commits' });
  };
  r.event(step.id, 'report', 'step-isolated reported done:\nresult');
  await answer;
  r.engine.handlers.onReturn(record.id, 'done');
  const deadline = Date.now() + 3_000;
  while (r.notices.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(r.notices.length, 1);
  assert.equal((r.notices[0]?.text ?? '').split('unpushed commits').length - 1, 1, 'the kept worktree appears once');
});

test('a runner crash replays the script: the settled step answers from the journal, the live one is reattached, and nothing spawns twice', async () => {
  const r = rig();
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget });
  const first = call(r, record.id, 0, 'first');
  await tick();
  r.event(stepOf(r, record.id, 0).id, 'report', 'one');
  await first;
  void call(r, record.id, 1, 'second');
  await tick();
  assert.equal(r.spawns.length, 2);
  r.running.delete(record.id);
  r.engine.handlers.onCrash(record.id, 'loop', 'no frame for 10 s');
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(r.starts.length, 2, 'the runner starts again');
  const again0 = await call(r, record.id, 0, 'first');
  assert.equal(again0.ok && again0.value, 'one');
  const again1 = call(r, record.id, 1, 'second');
  await tick();
  assert.equal(r.spawns.length, 2, 'the live step is reattached, not started again');
  r.event(stepOf(r, record.id, 1).id, 'report', 'two');
  const settled = await again1;
  assert.equal(settled.ok && settled.value, 'two');
});

test("a step on another machine is reattached from the workflow's record, and no second tab opens", async () => {
  // The step's record is here, under the workflow, while its pane is on child-box: a replay finds it and waits on it.
  const r = rig(undefined, { host: 'child-box', paneHerdr: 'machine:child-box' });
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget });
  void call(r, record.id, 0, 'far').catch(() => undefined);
  await tick();
  assert.equal(r.spawns.length, 1);
  const step = stepOf(r, record.id, 0);
  assert.equal(step.host, 'child-box');
  // The runner crashes while the far tab is not yet confirmed, and the replay asks for the same place.
  r.running.delete(record.id);
  r.engine.handlers.onCrash(record.id, 'loop', 'no frame for 10 s');
  await new Promise((resolve) => setTimeout(resolve, 5));
  const again = call(r, record.id, 0, 'far');
  await tick();
  assert.equal(r.spawns.length, 1, 'the far step is reattached, not started again');
  r.event(step.id, 'report', 'step-far reported done:\nfrom child-box');
  const settled = await again;
  assert.equal(settled.ok && settled.value, 'from child-box');
});

test('a daemon restart resumes the workflow in a new runner, and a step that settled before it never starts again', async () => {
  const shared = { spawns: [] as string[], stopped: [] as string[], notices: [] as { receipt: string; text: string }[] };
  const before = rig(shared);
  const record = before.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget });
  const first = call(before, record.id, 0, 'first');
  await tick();
  before.event(stepOf(before, record.id, 0).id, 'report', 'one');
  await first;
  await before.engine.drain();
  assert.equal(before.deps.store.workflow(record.id)?.workflowState, 'running', 'a drain leaves the workflow for the next daemon');

  const after = rig(shared);
  after.engine.resumeAll();
  assert.equal(after.starts.filter((start) => start.workflowId === record.id).length, 1, 'the new daemon starts a runner');
  const again = await call(after, record.id, 0, 'first');
  assert.equal(again.ok && again.value, 'one');
  assert.equal(shared.spawns.length, 1, 'one spawn across both daemons');
});

test('three crashes of one cause end the workflow as failed, with one notice', async () => {
  const r = rig();
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget });
  for (let crash = 0; crash < 3; crash += 1) {
    r.running.delete(record.id);
    r.engine.handlers.onCrash(record.id, 'memory', 'used 600 MiB');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const ended = r.deps.store.workflow(record.id);
  assert.equal(ended?.workflowState, 'ended');
  assert.equal(ended?.end?.outcome, 'failed');
  assert.equal(r.notices.length, 1);
});

test('the budget refuses a step past its cap before the record lands, and the script reads null', async () => {
  const r = rig();
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget: { maxSteps: 1, maxConcurrent: 5 } });
  void call(r, record.id, 0, 'first');
  await tick();
  const refused = await call(r, record.id, 1, 'second');
  assert.equal(refused.ok, false);
  assert.match(!refused.ok ? refused.error : '', /budget of 1/);
  assert.equal(r.spawns.length, 1);
  assert.equal(readParent(record.holderId)?.children.length, 1, 'no record for the refused step');
});

test("the owner's standing is checked at each step: a retired owner gets no new step", async () => {
  const r = rig();
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget });
  r.refusal = 'its owner is retiring';
  const refused = await call(r, record.id, 0, 'first');
  assert.equal(refused.ok, false);
  assert.equal(r.spawns.length, 0);
});

test('a stop ends the runner and every live step, then writes the end and one notice', async () => {
  const r = rig();
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget });
  const pending = call(r, record.id, 0, 'first');
  await tick();
  await r.engine.stop(record.id, 'owner', 'not needed');
  assert.equal((await pending).ok, false);
  assert.equal(r.running.has(record.id), false);
  assert.deepEqual(r.stopped, [stepOf(r, record.id, 0).name]);
  assert.equal(r.deps.store.workflow(record.id)?.end?.outcome, 'stopped');
  assert.equal(r.notices.length, 1);
});

test('a step that exits without a result runs once more, then the script reads null', async () => {
  const r = rig();
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget });
  const answer = call(r, record.id, 0, 'first');
  await tick();
  r.event(stepOf(r, record.id, 0).id, 'exited', 'gone');
  await tick();
  assert.equal(r.spawns.length, 2, 'the second attempt starts');
  r.event(stepOf(r, record.id, 0).id, 'exited', 'gone again');
  const result = await answer;
  assert.equal(result.ok, false);
  assert.equal(r.spawns.length, 2);
});

test('a daemon that finds an end without its notice writes the notice once, under the same receipt', async () => {
  const shared = { spawns: [] as string[], stopped: [] as string[], notices: [] as { receipt: string; text: string }[] };
  const before = rig(shared);
  before.deps.notifyOwner = () => {
    throw new Error('the daemon stopped before the notice');
  };
  before.engine = new WorkflowEngine(before.deps);
  const record = before.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget });
  before.engine.handlers.onReturn(record.id, 7);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(before.deps.store.workflow(record.id)?.workflowState, 'ended');
  assert.equal(before.deps.store.workflow(record.id)?.noticeAt, undefined);
  const after = rig(shared);
  after.engine.resumeAll();
  after.engine.resumeAll();
  assert.equal(shared.notices.length, 1);
  assert.equal(shared.notices[0]?.receipt, `workflow-end-${record.id}`);
});

// A spawn returns once its brief is read and a turn began, so a fast step can
// report before the journal names it as the call's step: the event then finds
// no place, and the report lives on the child's record. The idle event that
// follows must not take its place.
test('a step that reports before its spawn returns answers with its report, not with the idle event after it', async () => {
  const r = rig();
  const spawn = r.deps.spawnStep;
  r.deps.spawnStep = async (holder, step, beforeRecord) => {
    const child = await spawn(holder, step, beforeRecord);
    updateChild(holder.id, child.id, (entry) => {
      entry.lastReport = { status: 'done', text: 'the early result', at: new Date().toISOString(), seq: 1 };
    });
    r.event(child.id, 'report', `${child.name} reported done:\nthe early result`);
    return child;
  };
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget });
  const answer = call(r, record.id, 0, 'fast');
  await tick();
  r.event(stepOf(r, record.id, 0).id, 'idle', 'step went idle after 2s:\nreported');
  const result = await answer;
  assert.equal(result.ok, true);
  assert.equal(result.ok ? result.value : undefined, 'the early result');
});

test('a step reattached after a crash, whose report the engine missed, answers with that report', async () => {
  const r = rig();
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget });
  void call(r, record.id, 0, 'first').catch(() => undefined);
  await tick();
  const step = stepOf(r, record.id, 0);
  // The report reached the record while no engine read its event.
  updateChild(record.holderId, step.id, (entry) => {
    entry.lastReport = { status: 'done', text: 'found while away', at: new Date().toISOString(), seq: 1 };
  });
  r.running.delete(record.id);
  r.engine.handlers.onCrash(record.id, 'loop', 'no frame for 10 s');
  await new Promise((resolve) => setTimeout(resolve, 5));
  const again = await call(r, record.id, 0, 'first');
  assert.equal(again.ok ? again.value : undefined, 'found while away');
  assert.equal(r.spawns.length, 1, 'nothing spawns again');
});

test('a step past the wall time from the workflow start is refused, and the script reads null', async () => {
  const r = rig();
  const record = r.engine.start({ ownerId: ownerId(), script: 'return 1;', cwd: '/work', budget: { maxSteps: 5, maxConcurrent: 5, wallMs: 60_000 } });
  r.deps.now = () => Date.parse(record.createdAt) + 60_000;
  const refused = await call(r, record.id, 0, 'late');
  assert.equal(refused.ok, false);
  assert.match(!refused.ok ? refused.error : '', /wall time of 1 minutes/);
  assert.equal(r.spawns.length, 0);
});
