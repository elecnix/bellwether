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
import { startWorkflow } from '../../src/core/workflows.ts';
import type { WorkflowRecord } from '../../src/core/workflow-types.ts';
import { DEFAULT_CAPS, WorkflowTools, machineCaps, type ToolEngine } from '../../src/daemon/workflow-tools.ts';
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
  assert.throws(() => tools.start(ownerId, {}, { script: 'return 1;', machine: 'far' }), /#717/);
  assert.throws(() => tools.start(ownerId, {}, { script: 'return 1;', isolation: 'worktree' }), /#717/);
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
