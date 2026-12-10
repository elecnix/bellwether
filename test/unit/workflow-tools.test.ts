// Tier 1: the three workflow tools (docs/design/workflows.md, "The tools"),
// over a real store in a scratch home with a stand-in engine. They take the
// lower of the machine's caps and the request's, refuse what #717 and #718 add,
// refuse a step that would start a workflow of its own, and list and stop only
// the caller's own workflows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emptyParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { store } from '../../src/core/store/index.ts';
import { endWorkflow, startWorkflow } from '../../src/core/workflows.ts';
import type { WorkflowRecord } from '../../src/core/workflow-types.ts';
import { configPath } from '../../src/core/channel-config.ts';
import { DEFAULT_CAPS, WorkflowTools, capsPath, machineCaps, type ToolEngine } from '../../src/daemon/workflow-tools.ts';
import { childRecord } from '../fixtures/two-machines.ts';

let owners = 0;
function owner(): string {
  owners += 1;
  return saveParent(emptyParent('claude-code', `wf-tools-owner-${process.pid}-${owners}`, '/work')).id;
}

/** An engine that writes the record the real one would, and remembers what it was asked. */
function engine(): ToolEngine & { started: Parameters<ToolEngine['start']>[0][]; stopped: string[] } {
  const started: Parameters<ToolEngine['start']>[0][] = [];
  const stopped: string[] = [];
  return {
    started,
    stopped,
    start: (request) => {
      started.push(request);
      return startWorkflow(store(), { ownerId: request.ownerId, script: request.script, cwd: request.cwd, budget: request.budget, host: 'local', ownerDepth: 0, ...(request.name ? { name: request.name } : {}), ...(request.args === undefined ? {} : { args: request.args }) });
    },
    stop: async (id) => {
      stopped.push(id);
      return store().workflow(id);
    },
    phaseOf: () => 'searching',
  };
}

function caps(file: string, text: string): string {
  fs.writeFileSync(file, text);
  return file;
}

test('a start takes the lower of the machine cap and the requested one, and names the id and the budget', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-caps-'));
  const fake = engine();
  const tools = new WorkflowTools({ store: store(), engine: fake, caps: () => machineCaps(caps(path.join(dir, 'workflows.json'), '{"maxSteps": 6, "maxConcurrent": 2, "wallMinutes": 30}')) });
  const ownerId = owner();
  const text = tools.start(ownerId, {}, { script: 'return 1;', args: { topic: 'x' }, max_steps: 10, max_concurrent: 1 });
  assert.deepEqual(fake.started[0]?.budget, { maxSteps: 6, maxConcurrent: 1, wallMs: 30 * 60_000 });
  assert.deepEqual(fake.started[0]?.args, { topic: 'x' });
  assert.equal(fake.started[0]?.cwd, '/work', "the owner's directory by default");
  assert.match(text, /^Started workflow wf_[0-9a-f]+/);
  assert.match(text, /6 steps, 1 at once, 30 minutes/);
});

test('a machine without a caps file gives the defaults, and a malformed one is refused by name', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-caps-'));
  assert.deepEqual(machineCaps(path.join(dir, 'absent.json')), DEFAULT_CAPS);
  assert.throws(() => machineCaps(caps(path.join(dir, 'bad.json'), '{"maxSteps": -2}')), /maxSteps .* whole number/);
  assert.throws(() => machineCaps(caps(path.join(dir, 'broken.json'), '{nope')), /bad\.json|broken\.json/);
});

test('a start refuses what later issues add, each naming its issue, and a missing script', () => {
  const tools = new WorkflowTools({ store: store(), engine: engine(), caps: () => DEFAULT_CAPS });
  const ownerId = owner();
  assert.throws(() => tools.start(ownerId, {}, { script: 'return 1;', machine: 'far' }), /agent call/);
  assert.throws(() => tools.start(ownerId, {}, { script: 'return 1;', isolation: 'worktree' }), /agent call/);
  assert.throws(() => tools.start(ownerId, {}, { script: 'return 1;', schema: {} }), /#718/);
  assert.throws(() => tools.start(ownerId, {}, { name: 'nightly' }), /#718/);
  assert.throws(() => tools.start(ownerId, {}, {}), /needs a script/);
  assert.throws(() => tools.start(ownerId, {}, { script: 'return 1;', max_steps: 0 }), /max_steps .* whole number/);
});

test("a step cannot start a workflow, because its caps would multiply the workflow's", () => {
  const fake = engine();
  const tools = new WorkflowTools({ store: store(), engine: fake, caps: () => DEFAULT_CAPS });
  const ownerId = owner();
  tools.start(ownerId, {}, { script: 'return 1;' });
  const record = store().workflows().find((entry) => entry.ownerId === ownerId) as WorkflowRecord;
  upsertChild(record.holderId, childRecord({ id: `step-${record.id}`, name: 'step' }));
  assert.throws(() => tools.start('claude-code-step-session', { childId: `step-${record.id}` }, { script: 'return 2;' }), /step of the workflow .* cannot start a workflow/);
  assert.equal(fake.started.length, 1);
});

test("a list shows the caller's workflows with phase, steps and budget used, and the journal of one on request; another session's stay hidden", () => {
  const tools = new WorkflowTools({ store: store(), engine: engine(), caps: () => DEFAULT_CAPS });
  const mine = owner();
  const theirs = owner();
  tools.start(mine, {}, { script: 'return 1;', name: undefined, args: null });
  tools.start(theirs, {}, { script: 'return 2;' });
  const record = store().workflows().find((entry) => entry.ownerId === mine) as WorkflowRecord;
  store().appendJournal(record.id, { type: 'dispatch', place: { call: 0, hash: 'a'.repeat(64), attempt: 1 }, kind: 'agent', at: new Date().toISOString() });
  const text = tools.list(mine, {});
  assert.match(text, new RegExp(record.id));
  assert.match(text, /running, phase searching, 1 of 20 steps started/);
  assert.equal(store().workflows().filter((entry) => entry.ownerId === theirs).some((entry) => text.includes(entry.id)), false);
  assert.match(tools.list(mine, { workflow: record.id }), /dispatch call 0 attempt 1/);
  assert.throws(() => tools.list(mine, { workflow: store().workflows().find((entry) => entry.ownerId === theirs)?.id }), /no workflow/);
});

test("a stop reaches the engine for the caller's own workflow only", async () => {
  const fake = engine();
  const tools = new WorkflowTools({ store: store(), engine: fake, caps: () => DEFAULT_CAPS });
  const mine = owner();
  const theirs = owner();
  tools.start(mine, {}, { script: 'return 1;' });
  tools.start(theirs, {}, { script: 'return 2;' });
  const other = store().workflows().find((entry) => entry.ownerId === theirs) as WorkflowRecord;
  await assert.rejects(tools.stop(mine, { workflow: other.id }), /no workflow/);
  const own = store().workflows().find((entry) => entry.ownerId === mine) as WorkflowRecord;
  await tools.stop(mine, { workflow: own.id, reason: 'not needed' });
  assert.deepEqual(fake.stopped, [own.id]);
});

test("the caps file sits beside the machine's config document, and has no variable of its own", () => {
  assert.equal(capsPath({ BELLWETHER_CONFIG: '/etc/example/config.json' }), '/etc/example/workflows.json');
  assert.equal(capsPath({ XDG_CONFIG_HOME: '/home/example/.config' }), '/home/example/.config/bellwether/workflows.json');
  assert.equal(path.dirname(capsPath({ XDG_CONFIG_HOME: '/x' })), path.dirname(configPath({ XDG_CONFIG_HOME: '/x' })));
  assert.equal(capsPath({ BELLWETHER_WORKFLOWS: '/elsewhere/caps.json', XDG_CONFIG_HOME: '/x' }), '/x/bellwether/workflows.json', 'BELLWETHER_WORKFLOWS is not read');
});

test("a start refuses a label one of the caller's running workflows has, naming it; an ended one's label is free, and then means the running one", async () => {
  const fake = engine();
  const tools = new WorkflowTools({ store: store(), engine: fake, caps: () => DEFAULT_CAPS });
  const mine = owner();
  const theirs = owner();
  tools.start(mine, {}, { script: 'return 1;', label: 'nightly' });
  const first = store().workflows().find((entry) => entry.ownerId === mine) as WorkflowRecord;
  assert.throws(() => tools.start(mine, {}, { script: 'return 2;', label: 'nightly' }), new RegExp(`nightly.*${first.id}`));
  assert.equal(fake.started.length, 1, 'nothing started');
  tools.start(theirs, {}, { script: 'return 3;', label: 'nightly' });
  endWorkflow(store(), first.id, { outcome: 'done', result: null });
  tools.start(mine, {}, { script: 'return 4;', label: 'nightly' });
  const second = store().workflows().find((entry) => entry.ownerId === mine && entry.id !== first.id) as WorkflowRecord;
  await tools.stop(mine, { workflow: 'nightly' });
  assert.deepEqual(fake.stopped, [second.id], 'the label means the running workflow');
});

test('a session with no record on this machine hears what it can act on, not an internal', () => {
  const tools = new WorkflowTools({ store: store(), engine: engine(), caps: () => DEFAULT_CAPS });
  assert.throws(
    () => tools.start(`wf-tools-absent-${process.pid}`, {}, { script: 'return 1;' }),
    (error: Error) => /This session has no record on this machine/.test(error.message) && /bellwether doctor/.test(error.message) && !/registry/.test(error.message),
  );
});

test('a start is refused while its owner departs, and allowed again once the departure is released', () => {
  const fake = engine();
  const tools = new WorkflowTools({ store: store(), engine: fake, caps: () => DEFAULT_CAPS });
  const mine = owner();
  const release = tools.depart([mine]);
  assert.throws(() => tools.start(mine, {}, { script: 'return 1;' }), /is retiring or stopping.*no workflow starts/);
  assert.equal(fake.started.length, 0, 'nothing started');
  tools.start(owner(), {}, { script: 'return 2;' });
  release();
  tools.start(mine, {}, { script: 'return 3;' });
  assert.equal(fake.started.length, 2);
});

test('two departures of one owner each hold the mark, and the start waits for both to release', () => {
  const tools = new WorkflowTools({ store: store(), engine: engine(), caps: () => DEFAULT_CAPS });
  const mine = owner();
  const first = tools.depart([mine]);
  const second = tools.depart([mine]);
  first();
  first();
  assert.throws(() => tools.start(mine, {}, { script: 'return 1;' }), /retiring or stopping/);
  second();
  tools.start(mine, {}, { script: 'return 1;' });
});

test("stopping an owner's workflows holds its mark, and also stops one that started after the caller listed them", async () => {
  const fake = engine();
  const tools = new WorkflowTools({ store: store(), engine: fake, caps: () => DEFAULT_CAPS });
  const mine = owner();
  tools.start(mine, {}, { script: 'return 1;' });
  const listed = store().workflows().find((entry) => entry.ownerId === mine) as WorkflowRecord;
  // A second workflow starts after the caller listed the first, before the stop begins.
  tools.start(mine, {}, { script: 'return 2;' });
  const late = store().workflows().find((entry) => entry.ownerId === mine && entry.id !== listed.id) as WorkflowRecord;
  let during: unknown;
  const stop = fake.stop;
  fake.stop = async (id, by, reason) => {
    during = (() => {
      try {
        tools.start(mine, {}, { script: 'return 3;' });
        return 'started';
      } catch (error) {
        return (error as Error).message;
      }
    })();
    const record = await stop(id, by, reason);
    endWorkflow(store(), id, { outcome: 'stopped' });
    return record;
  };
  await tools.stopOwned([listed.id], 'its owner retired');
  assert.match(String(during), /retiring or stopping/, 'a start during the stop is refused');
  assert.deepEqual([...fake.stopped].sort(), [late.id, listed.id].sort(), 'the sweep stopped the workflow the list missed');
  tools.start(mine, {}, { script: 'return 4;' });
});

test("a far parent's hold refuses a start until it lapses by the clock, and a longer hold keeps the later end", () => {
  let now = 1_000;
  const tools = new WorkflowTools({ store: store(), engine: engine(), caps: () => DEFAULT_CAPS, now: () => now });
  const mine = owner();
  tools.hold([mine], 5_000);
  tools.hold([mine], 2_000);
  now = 5_999;
  assert.throws(() => tools.start(mine, {}, { script: 'return 1;' }), /retiring or stopping/);
  now = 6_000;
  tools.start(mine, {}, { script: 'return 1;' });
});
