// Tier 1: a typed message whose herdr request fails (issue #234). An error
// from messageChild never leaves the child record silent. A request that
// never reached herdr is recorded as undelivered, and its error says so,
// so the caller may send again. The isolation preload gives this file a
// scratch home for the registry.
import assert from 'node:assert/strict';
import test from 'node:test';
import { HerdrApiError, type HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { messageChild, notListedYet } from '../../src/core/send.ts';
import type { ChildRecord } from '../../src/core/types.ts';

/** A pane with no dialog and no box: the gate reads it before herdr types (issue #821). */
const READY_SCREEN = async () => ({ styled: true, lines: [], plain: '', content: '', box: undefined });

function codexChild(parentId: string): ChildRecord {
  const at = new Date().toISOString();
  const child: ChildRecord = { id: 'child-coder', name: 'coder', kind: 'codex', harness: 'codex', paneId: 'w7R:p2', host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1 };
  upsertChild(parentId, child);
  return child;
}

test('a message whose herdr socket refuses the connection is recorded as undelivered, and the error says sending again enters it once (issue #234)', async () => {
  const parentId = saveParent(emptyParent('pi', 'send-unreachable', '/work', {})).id;
  const child = codexChild(parentId);
  const refused = Object.assign(new Error('connect ECONNREFUSED /run/herdr.sock'), { code: 'ECONNREFUSED' });
  const herdr = { paneRead: READY_SCREEN, agentPrompt: async () => Promise.reject(refused) } as unknown as HerdrClient;
  await assert.rejects(messageChild({ herdr, parentId, from: 'your parent', child, text: 'Run the tests again.' }), /^Error: herdr was not reachable, so nothing was typed into coder's pane: connect ECONNREFUSED \/run\/herdr\.sock\. Message m-[0-9a-f]{8} is on the record as undelivered, and sending it again enters it once\.$/);
  const [message] = readParent(parentId)?.children[0]?.messages ?? [];
  assert.equal(message?.path, 'keystrokes');
  assert.equal(message?.undelivered, 'herdr was not reachable, so nothing was typed: connect ECONNREFUSED /run/herdr.sock');
  assert.equal(message?.typedInDoubt, undefined);
});

test('a message whose herdr request times out is recorded as possibly typed (issue #234)', async () => {
  const parentId = saveParent(emptyParent('pi', 'send-timeout', '/work', {})).id;
  const child = codexChild(parentId);
  const herdr = { paneRead: READY_SCREEN, agentPrompt: async () => Promise.reject(new Error('herdr agent.prompt timed out after 12000ms')) } as unknown as HerdrClient;
  await assert.rejects(messageChild({ herdr, parentId, from: 'your parent', child, text: 'Run the tests again.' }), /^Error: herdr may have typed message m-[0-9a-f]{8} into coder's pane: its agent\.prompt failed after the request left, with herdr agent\.prompt timed out after 12000ms\./);
  const [message] = readParent(parentId)?.children[0]?.messages ?? [];
  assert.equal(message?.typedInDoubt, 'herdr agent.prompt timed out after 12000ms');
  assert.equal(message?.undelivered, undefined);
});

test('a message herdr refuses because it sees no agent in the pane is a refusal, never a message in doubt (herdr 0.9.5 answers agent_not_found)', async () => {
  const parentId = saveParent(emptyParent('pi', 'send-no-agent', '/work', {})).id;
  const child = codexChild(parentId);
  const herdr = { paneRead: READY_SCREEN, agentPrompt: async (target: string) => Promise.reject(new HerdrApiError('agent_not_found', `agent target ${target} not found`)) } as unknown as HerdrClient;
  await assert.rejects(messageChild({ herdr, parentId, from: 'your parent', child, text: 'Run the tests again.' }), /^AgentNotInPane: herdr sees no agent in coder's pane w7R:p2, so nothing was typed: herdr agent target w7R:p2 not found\. Message m-[0-9a-f]{8} is on the record as undelivered\.$/);
  const [message] = readParent(parentId)?.children[0]?.messages ?? [];
  assert.equal(message?.path, 'keystrokes');
  assert.equal(message?.undelivered, 'herdr sees no agent in the pane, so nothing was typed: herdr agent target w7R:p2 not found');
  assert.equal(message?.typedInDoubt, undefined, 'herdr refused by name, so nothing is in doubt');
});

// herdr's agent_not_found means "not yet" only inside a start's bound, and the refusal everywhere else (issue #735).
test('agent_not_found waits only for a run inside its start bound, and refuses a run herdr listed before', () => {
  const now = Date.parse('2026-12-10T05:00:00Z');
  const refused = new HerdrApiError('agent_not_found', 'agent target w7R:p2 not found');
  assert.equal(notListedYet(refused, {}, { detectWithinMs: 30_000 }, now), 30_000, 'a start passes its own bound');
  assert.equal(notListedYet(refused, { startingUntil: new Date(now + 10_000).toISOString() }, {}, now), 10_000, 'a send while the record holds its start waits for the rest of it');
  assert.equal(notListedYet(refused, { startingUntil: new Date(now - 1).toISOString() }, {}, now), undefined, 'a start that ended is a run herdr listed, so the refusal is immediate');
  assert.equal(notListedYet(refused, {}, {}, now), undefined, 'agent_send and a tick to a settled run refuse at once');
  assert.equal(notListedYet(new HerdrApiError('timeout', 'slow'), {}, { detectWithinMs: 30_000 }, now), undefined, 'any other answer is not a wait');
});

// startingUntil lives on the registry record, so a daemon that restarts inside a start reads the same bound (issue #735).
test('a daemon that restarts inside a start reads the bound from the record, and still waits', () => {
  const now = Date.now();
  const parentId = saveParent(emptyParent('pi', 'send-restart-in-start', '/work', {})).id;
  const child = codexChild(parentId);
  upsertChild(parentId, { ...child, startingUntil: new Date(now + 20_000).toISOString() });
  // A new daemon holds nothing in memory: it reads the child from the registry file.
  const reread = readParent(parentId)!.children.find((entry) => entry.id === child.id)!;
  const left = notListedYet(new HerdrApiError('agent_not_found', `agent target ${child.paneId} not found`), reread, {}, now);
  assert.ok(left !== undefined && left > 19_000 && left <= 20_000, `the record keeps the start's bound across the restart, ${left} ms left`);
});
