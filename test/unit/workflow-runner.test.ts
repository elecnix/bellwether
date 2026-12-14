// Tier 1: a workflow's runner (docs/design/workflows.md, "The runner" and "The
// script's surface"). Each case starts the runner as the daemon does, a child
// process speaking frames on its pipes, and plays the daemon's side: it sends
// `init`, answers each `call`, and reads what comes back.
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import test from 'node:test';
import { entryFile } from '../../src/core/layout.ts';
import type { FromRunner, ToRunner } from '../../src/workflows/protocol.ts';

const RUNNER = entryFile('workflows/runner');

interface Run {
  child: ChildProcessWithoutNullStreams;
  frames: FromRunner[];
  send: (frame: ToRunner) => void;
  next: (match: (frame: FromRunner) => boolean, ms?: number) => Promise<FromRunner>;
  exited: Promise<number | null>;
  stderr: () => string;
}

function startRunner(script: string, args: unknown = {}): Run {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', RUNNER], { stdio: ['pipe', 'pipe', 'pipe'] });
  const frames: FromRunner[] = [];
  const waiters: { match: (frame: FromRunner) => boolean; resolve: (frame: FromRunner) => void }[] = [];
  let seen = 0;
  let buffered = '';
  let errors = '';
  child.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString('utf8')));
  child.stdout.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    let at = buffered.indexOf('\n');
    while (at >= 0) {
      const frame = JSON.parse(buffered.slice(0, at)) as FromRunner;
      buffered = buffered.slice(at + 1);
      at = buffered.indexOf('\n');
      frames.push(frame);
      for (const waiter of [...waiters]) {
        if (waiter.match(frame)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(frame);
        }
      }
    }
  });
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  const send = (frame: ToRunner): void => void child.stdin.write(`${JSON.stringify(frame)}\n`);
  const next = (match: (frame: FromRunner) => boolean, ms = 10_000): Promise<FromRunner> => {
    const found = frames.slice(seen).find(match);
    if (found) {
      seen = frames.indexOf(found) + 1;
      return Promise.resolve(found);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for a frame; frames so far ${JSON.stringify(frames.filter((frame) => frame.type !== 'heartbeat'))}; stderr ${errors}`)), ms);
      waiters.push({
        match,
        resolve: (frame) => {
          clearTimeout(timer);
          seen = frames.indexOf(frame) + 1;
          resolve(frame);
        },
      });
    });
  };
  send({ type: 'init', workflowId: 'wf_test', script, args, budget: { maxSteps: 5, maxConcurrent: 2 } });
  return { child, frames, send, next, exited, stderr: () => errors };
}

const isCall = (frame: FromRunner): frame is Extract<FromRunner, { type: 'call' }> => frame.type === 'call';
const isEnd = (frame: FromRunner): boolean => frame.type === 'return' || frame.type === 'throw';

/** The hash the runner gives a call: SHA-256 of the kind and its arguments, keys sorted. */
function hashOf(kind: string, args: Record<string, unknown>): string {
  const sorted = (value: unknown): unknown => (Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, sorted((value as Record<string, unknown>)[key])])) : value);
  return crypto.createHash('sha256').update(JSON.stringify([kind, sorted(args)])).digest('hex');
}

/** Answer every call in issue order with a value built from it, and return the calls and the end. */
async function playOut(run: Run, answer: (call: Extract<FromRunner, { type: 'call' }>) => ToRunner): Promise<{ calls: Extract<FromRunner, { type: 'call' }>[]; end: FromRunner }> {
  const calls: Extract<FromRunner, { type: 'call' }>[] = [];
  for (;;) {
    const frame = await run.next((candidate) => isCall(candidate) || isEnd(candidate));
    if (isCall(frame)) {
      calls.push(frame);
      run.send(answer(frame));
      continue;
    }
    return { calls, end: frame };
  }
}

test('two agent calls in a row are numbered 0 and 1 with their hashes, and the return value arrives', async () => {
  const run = startRunner("const a = await agent('first task', { name: 'one' }); const b = await agent('second task'); return { a, b, given: args.topic };", { topic: 'tests' });
  const { calls, end } = await playOut(run, (call) => ({ type: 'result', request: call.request, ok: true, value: `done ${call.call}` }));
  assert.deepEqual(calls.map((call) => [call.call, call.kind]), [[0, 'agent'], [1, 'agent']]);
  assert.equal(calls[0]?.hash, hashOf('agent', { prompt: 'first task', name: 'one' }));
  assert.equal(calls[1]?.hash, hashOf('agent', { prompt: 'second task' }));
  assert.deepEqual(calls[0]?.args, { prompt: 'first task', name: 'one' });
  assert.deepEqual(end, { type: 'return', value: { a: 'done 0', b: 'done 1', given: 'tests' } });
  assert.equal(await run.exited, 0);
});

test('parallel numbers its calls in the order the script issues them, the same on every run', async () => {
  const script = "const results = await parallel(['x', 'y', 'z'], (item) => agent(`task ${item}`)); return results;";
  const runOnce = async (reverse: boolean): Promise<{ numbers: [number, string][]; end: FromRunner }> => {
    const run = startRunner(script);
    const calls: Extract<FromRunner, { type: 'call' }>[] = [];
    while (calls.length < 3) calls.push((await run.next(isCall)) as Extract<FromRunner, { type: 'call' }>);
    // Answer in another order than issued: the numbers stay the issue order.
    for (const call of reverse ? [...calls].reverse() : calls) run.send({ type: 'result', request: call.request, ok: true, value: call.args.prompt });
    const end = await run.next(isEnd);
    return { numbers: calls.map((call) => [call.call, call.hash]), end };
  };
  const first = await runOnce(false);
  const second = await runOnce(true);
  assert.deepEqual(first.numbers, second.numbers, 'the same places on every run');
  assert.deepEqual(first.numbers.map(([n]) => n), [0, 1, 2]);
  assert.equal(first.numbers[0]?.[1], hashOf('agent', { prompt: 'task x' }));
  assert.deepEqual(second.end, { type: 'return', value: ['task x', 'task y', 'task z'] });
});

test('pipeline passes each item through its stages in order, items side by side', async () => {
  const run = startRunner("return await pipeline(['a', 'b'], (item) => agent(`draft ${item}`), (draft) => agent(`review ${draft}`));");
  const { calls, end } = await playOut(run, (call) => ({ type: 'result', request: call.request, ok: true, value: call.args.prompt.toUpperCase() }));
  assert.deepEqual(calls.slice(0, 2).map((call) => call.args.prompt), ['draft a', 'draft b'], 'both items start their first stage');
  assert.deepEqual(calls.slice(2).map((call) => call.args.prompt).sort(), ['review DRAFT A', 'review DRAFT B']);
  assert.deepEqual(end, { type: 'return', value: ['REVIEW DRAFT A', 'REVIEW DRAFT B'] });
});

test('a failed step reads as null, hints come back as the daemon read them, and phase and log reach the daemon', async () => {
  const run = startRunner("phase('gather'); log('starting'); const got = await agent('may fail'); const heard = await hints(); return { got, heard };");
  const { calls, end } = await playOut(run, (call) => (call.kind === 'agent' ? { type: 'result', request: call.request, ok: false, error: 'the step exited without a result' } : { type: 'result', request: call.request, ok: true, value: ['look at the tests'] }));
  assert.deepEqual(calls.map((call) => [call.call, call.kind]), [[0, 'agent'], [1, 'hint']]);
  assert.equal(calls[1]?.hash, hashOf('hint', {}));
  assert.deepEqual(end, { type: 'return', value: { got: null, heard: ['look at the tests'] } });
  assert.ok(run.frames.some((frame) => frame.type === 'phase' && frame.name === 'gather'));
  assert.ok(run.frames.some((frame) => frame.type === 'log' && frame.text === 'starting'));
});

test('the realm has no clock, no randomness, no module loader, no process and no timers', async () => {
  for (const [expression, absent] of [
    ['Date.now()', /clock/],
    ['new Date()', /clock/],
    ['Math.random()', /random/],
    ["require('fs')", /require/],
    ['process.env', /process/],
    ['setTimeout(() => {}, 1)', /setTimeout/],
  ] as const) {
    const run = startRunner(`return ${expression};`);
    const end = await run.next(isEnd);
    assert.equal(end.type, 'throw', expression);
    assert.match((end as { error: string }).error, absent, expression);
    assert.notEqual(await run.exited, 0);
  }
});

test('a script that throws sends throw with its message, and the runner exits non-zero', async () => {
  const run = startRunner("await agent('one'); throw new Error('the board is empty');");
  const { end } = await playOut(run, (call) => ({ type: 'result', request: call.request, ok: true, value: 1 }));
  assert.deepEqual(end, { type: 'throw', error: 'the board is empty' });
  assert.equal(await run.exited, 1);
});

test('a return value JSON cannot carry ends as a throw that says so', async () => {
  const run = startRunner('return () => 1;');
  const end = await run.next(isEnd);
  assert.equal(end.type, 'throw');
  assert.match((end as { error: string }).error, /JSON/);
});

test('the options a later issue adds are refused by name', async () => {
  for (const [option, issue] of [['schema', '#718']] as const) {
    const run = startRunner(`return await agent('x', { ${option}: 'value' });`);
    const end = await run.next(isEnd);
    assert.equal(end.type, 'throw', option);
    assert.match((end as { error: string }).error, new RegExp(`${option}.*${issue}`), option);
  }
});

test("a step's machine reaches the daemon with its call, so the step runs there (issue #717)", async () => {
  const run = startRunner("return await agent('x', { machine: 'child-box' });");
  const call = (await run.next(isCall)) as Extract<FromRunner, { type: 'call' }>;
  assert.equal(call.kind, 'agent');
  assert.equal((call.args as { machine?: string }).machine, 'child-box');
  run.send({ type: 'result', request: call.request, ok: true, value: 'there' });
  const end = await run.next(isEnd);
  assert.deepEqual(end, { type: 'return', value: 'there' });
});

test("a step's isolation reaches the daemon with its call, and any other value is refused (issue #717)", async () => {
  const run = startRunner("return await agent('x', { isolation: 'worktree' });");
  const call = (await run.next(isCall)) as Extract<FromRunner, { type: 'call' }>;
  assert.equal((call.args as { isolation?: string }).isolation, 'worktree');
  run.send({ type: 'result', request: call.request, ok: true, value: 'in a worktree' });
  const end = await run.next(isEnd);
  assert.deepEqual(end, { type: 'return', value: 'in a worktree' });
  const bad = startRunner("return await agent('x', { isolation: 'container' });");
  const ended = await bad.next(isEnd);
  assert.equal(ended.type, 'throw');
  assert.match((ended as { error: string }).error, /isolation option takes 'worktree'/);
});

test('a script in a loop that never yields stops the heartbeat', async () => {
  const run = startRunner("await agent('before the loop'); while (true) {}");
  const call = (await run.next(isCall)) as Extract<FromRunner, { type: 'call' }>;
  await run.next((frame) => frame.type === 'heartbeat', 5_000);
  run.send({ type: 'result', request: call.request, ok: true, value: 0 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const before = run.frames.length;
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  assert.equal(run.frames.slice(before).filter((frame) => frame.type === 'heartbeat').length, 0, 'no heartbeat while the loop runs');
  run.child.kill('SIGKILL');
  await run.exited;
});

test('the runner exits when its standard input closes, and on stop', async () => {
  const closed = startRunner("await agent('waits forever');");
  await closed.next(isCall);
  closed.child.stdin.end();
  assert.equal(await closed.exited, 0);
  const stopped = startRunner("await agent('waits forever');");
  await stopped.next(isCall);
  stopped.send({ type: 'stop' });
  assert.equal(await stopped.exited, 0);
});
