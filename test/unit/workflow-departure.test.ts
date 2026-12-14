// Tier 1: what an owner's departure does with its workflows
// (docs/design/workflows.md, "Changes to the owner"). A retirement or a stop
// names "stop" or is refused; a move or a teleport waits, because a workflow
// stays on its owner's machine.
import assert from 'node:assert/strict';
import test from 'node:test';
import { orderRefusals, workflowsLeftBehind, PREFLIGHT_ORDER } from '../../src/core/move-plan.ts';
import { emptyParent, saveParent } from '../../src/core/registry.ts';
import { probeMachine } from '../../src/core/session-state.ts';
import { store } from '../../src/core/store/index.ts';
import { endWorkflow, startWorkflow } from '../../src/core/workflows.ts';
import { runningWorkflowsOfSession, stoppedLine, workflowDepartureRefusal } from '../../src/core/workflow-departure.ts';

function ownerWith(session: string, names: string[]): string[] {
  const own = saveParent(emptyParent('claude-code', session, '/work', { depth: 1, childId: `child-of-${session}` }));
  return names.map((name) => startWorkflow(store(), { ownerId: own.id, script: `return "${name}";`, cwd: '/work', budget: { maxSteps: 2, maxConcurrent: 1 }, host: 'local', ownerDepth: 1, name }).id);
}

test("a session's running workflows are found by its harness session, and an ended one is not", () => {
  const [first, second] = ownerWith('dep-session-a', ['one', 'two']) as [string, string];
  ownerWith('dep-session-b', ['other']);
  endWorkflow(store(), second, { outcome: 'done', result: null });
  assert.deepEqual(runningWorkflowsOfSession(store(), 'dep-session-a', ['child-of-dep-session-a']), [{ id: first, name: 'one' }]);
  assert.deepEqual(runningWorkflowsOfSession(store(), 'no-such-session', ['no-such-child']), []);
});

test('a departure goes on with no workflow or with "stop", and is refused otherwise, naming each workflow', () => {
  const running = [{ id: 'wf_1', name: 'nightly' }, { id: 'wf_2' }];
  assert.equal(workflowDepartureRefusal('feat-x', [], undefined, 'agent_stop'), undefined);
  assert.equal(workflowDepartureRefusal('feat-x', running, 'stop', 'agent_stop'), undefined);
  assert.match(workflowDepartureRefusal('feat-x', running, undefined, 'agent_stop') ?? '', /feat-x owns 2 workflows that are still running: nightly \(wf_1\), wf_2\. .*workflows: "stop" to agent_stop.*Nothing was written/);
  assert.match(workflowDepartureRefusal('feat-x', running, 'keep', 'request_retirement') ?? '', /request_retirement takes workflows: "stop", not "keep"/);
  assert.match(stoppedLine(running), /Its 2 workflows stopped, with every step they started: nightly \(wf_1\), wf_2/);
});

test("a move's probe lists the child's running workflows, and the preflight refuses last, naming each", async () => {
  const [id] = ownerWith('dep-session-c', ['search']) as [string];
  const probe = await probeMachine({ harnesses: [], workflowsOf: { childId: 'child-of-dep-session-c', session: 'dep-session-c' } });
  assert.deepEqual(probe.workflows, [{ id, name: 'search' }]);
  const refusal = workflowsLeftBehind('feat-x', 'this machine', probe.workflows ?? []);
  assert.equal(refusal?.check, 'workflows');
  assert.match(refusal?.text ?? '', new RegExp(`feat-x owns a workflow that is still running on this machine: search \\(${id}\\)\\. A workflow stays on its owner's machine`));
  assert.equal(workflowsLeftBehind('feat-x', 'this machine', []), undefined);
  assert.equal(PREFLIGHT_ORDER.at(-1), 'workflows');
  assert.deepEqual(orderRefusals([refusal as NonNullable<typeof refusal>, { check: 'state', text: 'busy' }]).map((one) => one.check), ['state', 'workflows']);
});
