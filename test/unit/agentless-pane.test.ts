// Tier 1: a child whose pane herdr lists with no agent and no session (issue
// #735). The scheduled tick and agent_send reach such a child through the one
// send function, messageChild, so they give the same outcome and the same
// sentence for every harness kind the registry lists. herdr 0.9.5 answers
// agent.prompt on a pane where it detects no agent with agent_not_found,
// whether a program or the shell holds the foreground, and the stub here
// answers the same way. A pane back at its shell reads as ended before anything
// is sent, and a job that herdr refuses holds and tells its owner once.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HerdrApiError, type HerdrClient, type HerdrPane } from '../../src/core/herdr-client.ts';
import { agentKinds, harnessFor } from '../../src/core/harnesses/index.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { addJob, recordTick } from '../../src/core/schedules.ts';
import { readLiveness, runJobTick } from '../../src/core/schedule-tick.ts';
import { openStore } from '../../src/core/store/index.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { scheduleDeps } from '../../src/daemon/schedule-act.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import type { JobRecord } from '../../src/core/schedule-types.ts';

const AT = Date.parse('2026-12-04T15:00:00.000Z');
const HOUR = 3_600_000;
const PANE = 'w1:c-1';

/** What runs in the foreground of the child's pane, as pane.process_info reports it. */
type Front = 'program' | 'shell';

interface Stub {
  client: HerdrClient;
  prompts: string[];
}

/** One herdr that lists the child's pane with no agent and no session, and answers agent.prompt as herdr 0.9.5 does. */
function herdrWithoutAgent(front: Front): Stub {
  const prompts: string[] = [];
  const pane = { paneId: PANE, workspaceId: 'w1', tabId: 'w1:t1', terminalId: 'term-1', agentStatus: 'unknown' } as HerdrPane;
  const client = {
    paneList: async () => [pane],
    agentList: async () => [],
    workspaceList: async () => [],
    // An agent the stub cannot name: agent.get answers as herdr does for a
    // pane it lists with no agent, and the screen has nothing on it (issue #821).
    paneRead: async () => ({ styled: true, lines: [], plain: '', content: '', box: { state: 'EMPTY', text: '' } }),
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === 'agent.get') throw new HerdrApiError('agent_not_found', `agent target ${String(params['target'])} not found`);
      if (method !== 'pane.process_info') throw new Error(`the stub has no ${method}`);
      return { type: 'pane_process_info', process_info: { pane_id: params['pane_id'], shell_pid: 900_000, foreground_process_group_id: front === 'shell' ? 900_000 : 900_001 } };
    },
    agentPrompt: async (target: string, text: string) => {
      prompts.push(text);
      throw new HerdrApiError('agent_not_found', `agent target ${target} not found`);
    },
  } as unknown as HerdrClient;
  return { client, prompts };
}

let owners = 0;
function ownerWith(kind: string): { ownerId: string; child: ChildRecord } {
  owners += 1;
  const ownerId = saveParent(emptyParent('pi', `agentless-owner-${owners}`, '/work', { host: 'local' })).id;
  const at = new Date(AT - HOUR).toISOString();
  const child: ChildRecord = { id: 'c-1', name: `worker-${kind}`, kind, harness: kind, paneId: PANE, host: 'local', origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: `${kind}-session-1` } };
  upsertChild(ownerId, child);
  return { ownerId, child };
}

function jobFor(store: ReturnType<typeof openStore>, ownerId: string): JobRecord {
  const job = addJob(store, { name: 'nightly-triage', owner: ownerId, schedule: { every: '1h' }, until: '2026-12-31T23:59:00.000Z', spawn: { kind: 'pi', cwd: '/work/main' }, brief: 'Triage.', retireWhen: 'nothing is left', tickText: 'Triage what arrived.' }, AT - HOUR);
  return store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }))!;
}

/** The daemon's way into a session, for a session that is not connected: it answers that the push did not land. */
const notConnected = (async () => ({ delivered: false, reason: 'its session is not connected to this daemon' })) as never;

function scratch(): string {
  return fs.mkdtempSync(path.join(process.env['TMPDIR'] ?? '/tmp', 'bellwether-agentless-'));
}

test('the tick and agent_send give the same refusal for a pane herdr lists with no agent, for every harness kind', async () => {
  // A kind whose session runs on its harness's own server has no pane for herdr to list (docs/pest.md).
  for (const kind of agentKinds().filter((name) => !harnessFor(name)?.runs)) {
    // agent_send, from the owner's session.
    const sent = ownerWith(kind);
    const toolHerdr = herdrWithoutAgent('program');
    const ctx: ToolContext = { client: toolHerdr.client, clientFor: async () => toolHerdr.client, parentId: sent.ownerId, watcher: new Watcher({ client: toolHerdr.client, parentId: sent.ownerId, onEntries: () => {} }), inbox: notConnected };
    const refused = await runBellwetherTool(ctx, 'agent_send', { child: sent.child.name, text: 'status?' }).then(() => undefined, (error: Error) => error.message);
    assert.ok(refused, `${kind}: agent_send refuses`);
    assert.match(refused, new RegExp(`^herdr sees no agent in ${sent.child.name}'s pane ${PANE}, so nothing was typed: herdr agent target ${PANE} not found\\.`), `${kind}: agent_send names the refusal`);
    const sentMessage = readParent(sent.ownerId)?.children[0]?.messages?.at(-1);
    assert.equal(sentMessage?.typedInDoubt, undefined, `${kind}: agent_send leaves nothing in doubt`);

    // The tick, through the daemon's own send path.
    const ticked = ownerWith(kind);
    const store = openStore(scratch());
    const job = jobFor(store, ticked.ownerId);
    const tickHerdr = herdrWithoutAgent('program');
    const deps = scheduleDeps({ store, log: () => {}, now: () => AT, clientFor: async () => tickHerdr.client, liveness: () => ({ connected: [], watched: [] }), inbox: notConnected });
    const outcome = await runJobTick(deps, job, { dueAt: Date.parse(job.nextDueAt), covers: 1 });
    assert.equal(outcome.action, 'held', `${kind}: the tick holds`);
    assert.ok(outcome.evidence?.includes(refused.replace(/ Message m-[0-9a-f]{8} is on the record as undelivered\.$/, '').replace(sent.child.name, ticked.child.name)), `${kind}: the tick quotes the same sentence as agent_send: ${outcome.evidence}`);
    const tickMessage = readParent(ticked.ownerId)?.children[0]?.messages?.at(-1);
    assert.equal(tickMessage?.undelivered, sentMessage?.undelivered, `${kind}: both records keep the same refusal`);
    assert.equal(tickHerdr.prompts.length, 1, `${kind}: the tick asked herdr once`);
  }
});

test('a pane back at its shell reads as ended before anything is sent, for every harness kind', async () => {
  for (const kind of agentKinds()) {
    const { ownerId } = ownerWith(kind);
    const store = openStore(scratch());
    const job = jobFor(store, ownerId);
    const herdr = herdrWithoutAgent('shell');
    const deps = scheduleDeps({ store, log: () => {}, now: () => AT, clientFor: async () => herdr.client, liveness: () => ({ connected: [], watched: [] }), inbox: notConnected });
    const verdict = await readLiveness(deps, readParent(ownerId)!, job);
    assert.equal(verdict.act, 'spawn', `${kind}: the shell in front means the harness ended`);
    assert.equal(herdr.prompts.length, 0, `${kind}: nothing was sent to the pane`);
  }
});

test('a refused tick leaves no unread tick, and three refusals over an hour tell the owner once, with the remedy', async () => {
  const { ownerId } = ownerWith('codex');
  const store = openStore(scratch());
  let job = jobFor(store, ownerId);
  const herdr = herdrWithoutAgent('program');
  const notices: { text: string; receipt: string }[] = [];
  let now = AT;
  const base = scheduleDeps({ store, log: () => {}, now: () => now, clientFor: async () => herdr.client, liveness: () => ({ connected: [], watched: [] }), inbox: notConnected });
  const deps = { ...base, notify: (notice: { text: string; receipt: string }) => notices.push({ text: notice.text, receipt: notice.receipt }) };
  for (let tick = 0; tick < 4; tick += 1) {
    now = Date.parse(job.nextDueAt);
    const outcome = await runJobTick(deps, store.job(job.id)!, { dueAt: now, covers: 1 });
    job = recordTick(store, job.id, { ...outcome, now });
    assert.equal(outcome.action, 'held', `tick ${tick + 2} holds rather than coalescing behind a refused message`);
  }
  assert.equal(herdr.prompts.length, 4, 'each tick asked herdr again, because a refused message is not unread');
  assert.equal(notices.length, 1, 'the owner heard once');
  assert.match(notices[0]!.text, /herdr lists pane w1:c-1 with no agent, so nothing can be sent to it/);
  assert.match(notices[0]!.text, /A pane still starting clears by itself at the next tick/);
  assert.match(notices[0]!.text, /agent_restart/);
});
