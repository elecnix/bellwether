// Tier 2: the supervisor of a workflow's runner (docs/design/workflows.md, "The
// runner"), against real processes: the scripted runner in
// test/fixtures/fake-runner.ts. A throw, a loop, a heap past its ceiling and a
// malformed frame each end only the runner, with the cause the engine counts,
// and the test process's own timers keep their time throughout.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { workflowRunnerPidPath } from '../../src/core/paths.ts';
import { processStartTime } from '../../src/daemon/process-keeper.ts';
import { restartDelay, WorkflowSupervisor, type RunnerHandlers } from '../../src/daemon/workflow-supervisor.ts';
import type { FakeRunnerArgs } from '../fixtures/fake-runner.ts';
import { fakeRunnerCommand } from '../fixtures/fake-runner.ts';

interface Seen {
  calls: string[];
  returns: unknown[];
  crashes: { cause: string; detail: string }[];
  phases: string[];
  logs: string[];
}

function harness(overrides: Partial<RunnerHandlers> = {}, options: { stallMs?: number; memoryCheckMs?: number } = {}): { supervisor: WorkflowSupervisor; seen: Map<string, Seen>; of: (id: string) => Seen } {
  const seen = new Map<string, Seen>();
  const of = (id: string): Seen => {
    let entry = seen.get(id);
    if (!entry) seen.set(id, (entry = { calls: [], returns: [], crashes: [], phases: [], logs: [] }));
    return entry;
  };
  const handlers: RunnerHandlers = {
    onCall: (id, frame, reply) => {
      of(id).calls.push(frame.args.prompt);
      reply({ type: 'result', request: frame.request, ok: true, value: 'step result' });
    },
    onPhase: (id, name) => of(id).phases.push(name),
    onLog: (id, text) => of(id).logs.push(text),
    onReturn: (id, value) => of(id).returns.push(value),
    onCrash: (id, cause, detail) => of(id).crashes.push({ cause, detail }),
    ...overrides,
  };
  const supervisor = new WorkflowSupervisor({ handlers, command: fakeRunnerCommand, stallMs: options.stallMs ?? 2_000, memoryCheckMs: options.memoryCheckMs ?? 100, stopGraceMs: 300 });
  return { supervisor, seen, of };
}

function start(supervisor: WorkflowSupervisor, workflowId: string, args: FakeRunnerArgs, memoryMb?: number): void {
  supervisor.start({ workflowId, script: '// the fake runner reads its args', args, budget: { maxSteps: 4, maxConcurrent: 2 }, ...(memoryMb ? { memoryMb } : {}) });
}

async function waitFor<T>(what: string, read: () => T | undefined | false, ms = 15_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('init reaches the runner, a call reaches the engine, and its reply reaches the script', async () => {
  const { supervisor, of } = harness();
  try {
    start(supervisor, 'wf_call', { mode: 'call' });
    await waitFor('the return', () => of('wf_call').returns.length === 1);
    assert.deepEqual(of('wf_call').calls, ['do the thing']);
    assert.deepEqual(of('wf_call').returns, [{ got: 'step result' }], 'the script got the reply');
    assert.deepEqual(of('wf_call').crashes, []);
  } finally {
    await supervisor.stopAll();
  }
});

test('a return, a phase and a log reach the engine, and a clean exit after a return is no crash', async () => {
  const { supervisor, of } = harness();
  try {
    start(supervisor, 'wf_return', { mode: 'return', value: { answer: 42 } });
    await waitFor('the return', () => of('wf_return').returns.length === 1);
    assert.deepEqual(of('wf_return').returns, [{ answer: 42 }]);
    assert.deepEqual(of('wf_return').phases, ['only']);
    assert.deepEqual(of('wf_return').logs, ['returning']);
    await supervisor.stop('wf_return');
    assert.deepEqual(of('wf_return').crashes, []);
  } finally {
    await supervisor.stopAll();
  }
});

test('a script that throws ends its runner, with the cause throw and the error', async () => {
  const { supervisor, of } = harness();
  try {
    start(supervisor, 'wf_throw', { mode: 'throw' });
    await waitFor('the crash', () => of('wf_throw').crashes.length === 1);
    assert.equal(of('wf_throw').crashes[0]?.cause, 'throw');
    assert.match(of('wf_throw').crashes[0]?.detail ?? '', /the script broke/);
    assert.equal(supervisor.isRunning('wf_throw'), false);
  } finally {
    await supervisor.stopAll();
  }
});

test('a runner that sends nothing for the stall time is ended as a loop', async () => {
  const { supervisor, of } = harness({}, { stallMs: 500 });
  try {
    start(supervisor, 'wf_silent', { mode: 'silent' });
    await waitFor('the crash', () => of('wf_silent').crashes.length === 1, 5_000);
    assert.equal(of('wf_silent').crashes[0]?.cause, 'loop');
    assert.match(of('wf_silent').crashes[0]?.detail ?? '', /no frame for 500 ms/);
  } finally {
    await supervisor.stopAll();
  }
});

test('a script that never yields ends only its runner, and this process keeps its own time', async () => {
  const { supervisor, of } = harness({}, { stallMs: 800 });
  try {
    start(supervisor, 'wf_spin', { mode: 'spin' });
    const asked = Date.now();
    const fired = await new Promise<number>((resolve) => setTimeout(() => resolve(Date.now()), 200));
    assert.ok(fired - asked < 1_000, `a 200 ms timer here fired after ${fired - asked} ms while the runner spun`);
    await waitFor('the crash', () => of('wf_spin').crashes.length === 1, 5_000);
    assert.equal(of('wf_spin').crashes[0]?.cause, 'loop');
  } finally {
    await supervisor.stopAll();
  }
});

test('a runner past its memory ceiling is ended for its memory, and another runner runs on', async () => {
  const { supervisor, of } = harness({}, { stallMs: 30_000 });
  try {
    start(supervisor, 'wf_greedy', { mode: 'allocate', allocateMb: 160 }, 64);
    start(supervisor, 'wf_modest', { mode: 'idle' });
    await waitFor('the crash', () => of('wf_greedy').crashes.length === 1);
    assert.equal(of('wf_greedy').crashes[0]?.cause, 'memory');
    assert.match(of('wf_greedy').crashes[0]?.detail ?? '', /over the 64 MiB ceiling/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(supervisor.isRunning('wf_modest'), true);
    assert.deepEqual(of('wf_modest').crashes, []);
  } finally {
    await supervisor.stopAll();
  }
});

test('a frame the protocol refuses ends the runner with the cause frame', async () => {
  const { supervisor, of } = harness();
  try {
    start(supervisor, 'wf_garbage', { mode: 'garbage' });
    await waitFor('the crash', () => of('wf_garbage').crashes.length === 1);
    assert.equal(of('wf_garbage').crashes[0]?.cause, 'frame');
    assert.match(of('wf_garbage').crashes[0]?.detail ?? '', /not JSON/);
    start(supervisor, 'wf_oversize', { mode: 'oversize' });
    await waitFor('the crash', () => of('wf_oversize').crashes.length === 1);
    assert.equal(of('wf_oversize').crashes[0]?.cause, 'frame');
    assert.match(of('wf_oversize').crashes[0]?.detail ?? '', /over the 1 MiB frame limit/);
  } finally {
    await supervisor.stopAll();
  }
});

test('a stop the supervisor asked for is no crash, and a reply after the exit goes nowhere', async () => {
  let late: ((answer: { type: 'result'; request: string; ok: true; value: unknown }) => void) | undefined;
  const { supervisor, of } = harness({ onCall: (_id, frame, reply) => (late = (answer) => reply({ ...answer, request: frame.request })) });
  try {
    start(supervisor, 'wf_stop', { mode: 'call' });
    await waitFor('the call', () => late !== undefined);
    await supervisor.stop('wf_stop');
    assert.equal(supervisor.isRunning('wf_stop'), false);
    late?.({ type: 'result', request: 'r1', ok: true, value: 'too late' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(of('wf_stop').crashes, []);
    assert.deepEqual(of('wf_stop').returns, []);
  } finally {
    await supervisor.stopAll();
  }
});

test("the runner's environment holds PATH, HOME, LANG and TMPDIR, and no key or agent socket", async () => {
  const saved = { key: process.env['FOO_API_KEY'], sock: process.env['SSH_AUTH_SOCK'] };
  process.env['FOO_API_KEY'] = 'example-secret';
  process.env['SSH_AUTH_SOCK'] = '/nonexistent/agent.sock';
  const { supervisor, of } = harness();
  try {
    start(supervisor, 'wf_env', { mode: 'env' });
    await waitFor('the return', () => of('wf_env').returns.length === 1);
    const names = of('wf_env').returns[0] as string[];
    assert.ok(!names.includes('FOO_API_KEY'), 'no provider key');
    assert.ok(!names.includes('SSH_AUTH_SOCK'), 'no agent socket');
    assert.ok(names.includes('PATH'));
    assert.ok(names.every((name) => ['PATH', 'HOME', 'LANG', 'TMPDIR', 'BELLWETHER_WORKFLOW_ID'].includes(name) || /^(NODE_|__CF|LC_)/.test(name)), `only the base names: ${names.join(', ')}`);
  } finally {
    if (saved.key === undefined) delete process.env['FOO_API_KEY'];
    else process.env['FOO_API_KEY'] = saved.key;
    if (saved.sock === undefined) delete process.env['SSH_AUTH_SOCK'];
    else process.env['SSH_AUTH_SOCK'] = saved.sock;
    await supervisor.stopAll();
  }
});

test('a runner an earlier daemon left, named by its pid file, is ended before the next one starts', async () => {
  const [program, ...rest] = fakeRunnerCommand() as [string, ...string[]];
  const leftover = spawn(program, rest, { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const pid = leftover.pid as number;
  fs.mkdirSync(path.dirname(workflowRunnerPidPath('wf_leftover')), { recursive: true, mode: 0o700 });
  fs.writeFileSync(workflowRunnerPidPath('wf_leftover'), JSON.stringify({ pid, startTime: processStartTime(pid), command: fakeRunnerCommand() }), { mode: 0o600 });
  const gone = new Promise<void>((resolve) => leftover.once('exit', () => resolve()));
  const { supervisor, of } = harness();
  try {
    start(supervisor, 'wf_leftover', { mode: 'return', value: 1 });
    await gone;
    await waitFor('the new runner', () => of('wf_leftover').returns.length === 1);
  } finally {
    await supervisor.stopAll();
  }
});

test('the restart wait doubles from 1 s to a cap of 5 minutes', () => {
  assert.equal(restartDelay(1), 1_000);
  assert.equal(restartDelay(2), 2_000);
  assert.equal(restartDelay(3), 4_000);
  assert.equal(restartDelay(20), 300_000);
});
