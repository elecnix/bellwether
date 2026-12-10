// Tier 1: the three phases of a far departure check (issue #717), over the
// in-memory shape the daemon gives them. `check` refuses or marks the owner and
// stops nothing. `stop` refuses once the mark lapsed, and otherwise stops what
// it lists again and clears the mark. `release` clears the mark alone.
import assert from 'node:assert/strict';
import test from 'node:test';
import { answerDeparture, type DepartureDeps } from '../../src/daemon/relay-departure.ts';
import { emptyParent, saveParent } from '../../src/core/registry.ts';
import type { RelayRecord } from '../../src/core/relay-records.ts';
import { store } from '../../src/core/store/index.ts';
import { startWorkflow } from '../../src/core/workflows.ts';

let worlds = 0;

function world(): DepartureDeps & { marks: Map<string, number>; stopped: string[]; now: () => number; advance(ms: number): void; record: RelayRecord; childId: string } {
  worlds += 1;
  const session = `far-departure-session-${process.pid}-${worlds}`;
  const childId = `far-child-${process.pid}-${worlds}`;
  const own = saveParent(emptyParent('claude-code', session, '/far/work', { childId }));
  const ids = [0, 1].map((n) => startWorkflow(store(), { ownerId: own.id, script: 'return 1;', cwd: '/far/work', budget: { maxSteps: 2, maxConcurrent: 1 }, host: 'child-box', ownerDepth: 1, name: `far-${n}` }).id);
  let clock = 1_000;
  const marks = new Map<string, number>();
  const stopped: string[] = [];
  const record = { schema: 1, childId, name: 'far-reviewer', kind: 'claude', parentId: 'parent-1', session, registeredAt: new Date().toISOString() } as RelayRecord;
  return {
    now: () => clock,
    advance: (ms) => (clock += ms),
    marks,
    stopped,
    record,
    childId,
    store: store(),
    relayRecord: (asked) => (asked === childId ? record : undefined),
    stopOwned: async (byIds) => {
      stopped.push(...byIds);
      for (const id of byIds) {
        const current = store().workflow(id);
        if (current) store().updateWorkflow(id, (entry) => ({ ...entry, workflowState: 'ended', workflowStateAt: new Date().toISOString(), end: { at: new Date().toISOString(), outcome: 'stopped' } }));
      }
    },
    hold: (owners, ms) => {
      for (const owner of owners) marks.set(owner, clock + ms);
    },
    held: (owner) => (marks.get(owner) ?? 0) > clock,
    release: (owners) => {
      for (const owner of owners) marks.delete(owner);
    },
  };
}

const ask = (deps: { childId: string }, phase: 'check' | 'stop' | 'release', extra: Record<string, unknown> = {}) => ({ parentId: 'parent-1', childId: deps.childId, phase, ...extra }) as Parameters<typeof answerDeparture>[1];

test('a check refuses a stop with no disposition and stops nothing', async () => {
  const deps = world();
  const answer = await answerDeparture(deps, ask(deps, 'check', { holdMs: 50_000 }));
  assert.match('refused' in answer ? answer.refused : '', /far-reviewer owns 2 workflows that are still running: far-0 \(wf_.*\), far-1 .*workflows: "stop".*Nothing was written/);
  assert.deepEqual(deps.stopped, []);
  assert.equal(deps.marks.size, 0, 'a refusal sets no mark');
});

test('a check with stop marks the owner, stops nothing, and names what would stop; the stop then stops them once and clears the mark', async () => {
  const deps = world();
  const checked = await answerDeparture(deps, ask(deps, 'check', { holdMs: 50_000, workflows: 'stop' }));
  assert.ok(!('refused' in checked));
  assert.deepEqual('wouldStop' in checked ? checked.wouldStop.map((each) => each.name).sort() : [], ['far-0', 'far-1']);
  assert.deepEqual(deps.stopped, [], 'the check stops nothing');
  assert.equal(deps.marks.size, 1, 'the owner is marked from the check');
  const stopped = await answerDeparture(deps, ask(deps, 'stop', { workflows: 'stop' }));
  assert.ok(!('refused' in stopped));
  assert.equal(deps.stopped.length, 2);
  assert.equal(deps.marks.size, 0, 'the stop clears the mark');
  const again = await answerDeparture(deps, ask(deps, 'stop', { workflows: 'stop' }));
  assert.match('refused' in again ? again.refused : '', /check expired/, 'a second stop finds no live mark');
  assert.equal(deps.stopped.length, 2, 'and stops nothing more');
});

test('a stop after the mark lapsed refuses, naming the expired check, and stops nothing', async () => {
  const deps = world();
  await answerDeparture(deps, ask(deps, 'check', { holdMs: 50, workflows: 'stop' }));
  deps.advance(51);
  const stopped = await answerDeparture(deps, ask(deps, 'stop', { workflows: 'stop' }));
  assert.match('refused' in stopped ? stopped.refused : '', /departure check expired .* nothing was written. Call agent_stop again/);
  assert.deepEqual(deps.stopped, []);
});

test('a release clears a mark a check set, so a start is allowed again', async () => {
  const deps = world();
  await answerDeparture(deps, ask(deps, 'check', { holdMs: 50_000, workflows: 'stop' }));
  assert.equal(deps.marks.size, 1);
  const released = await answerDeparture(deps, ask(deps, 'release', { workflows: 'stop' }));
  assert.deepEqual(released, { clear: true, phase: 'release' });
  assert.equal(deps.marks.size, 0);
  assert.deepEqual(deps.stopped, []);
});
