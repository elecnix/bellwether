// Tier 2: a turn end is an event, not a threshold. The idle event follows
// herdr's own turn signal within the settle time, whatever a child's watch
// thresholds say, and the watch field of agent_patch changes only the two backstops: stuck for a
// turn that went quiet, and inactive for a child whose screen never moved.
// The watcher runs on a fake herdr with a real clock, and the thresholds are
// short enough to reach inside a test.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { runBellwetherTool } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { paneReadAnswer } from '../fixtures/ghost-screens.ts';

const PANE = 'w1:p1';
const LIMITS = { idleMs: 300, blockedMs: 100, stuckMs: 60_000 };

/** One child pane whose herdr status and turn number a case moves by hand. */
class Pane {
  status = 'working';
  seq: number | undefined = 4;
  stateSeq = 1;
  screen = '';
  fake!: FakeHerdr;
  respond = (request: RecordedRequest): { result: unknown } | undefined => {
    if (request.method === 'pane.read') return { result: paneReadAnswer(request.params, this.screen, PANE) };
    if (request.method === 'agent.get') return { result: { type: 'agent_info', agent: this.info() } };
    if (request.method === 'agent.list') return { result: { type: 'agent_list', agents: [this.info()] } };
    if (request.method === 'session.snapshot') return { result: { type: 'session_snapshot', snapshot: { panes: [], agents: [this.info()] } } };
    if (request.method === 'pane.list') return { result: { type: 'pane_list', panes: [{ pane_id: PANE }] } };
    return undefined;
  };
  private info(): Record<string, unknown> {
    return { pane_id: PANE, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-1', agent: 'pi', name: 'kid', agent_status: this.status, completion_seq: this.seq ?? null, state_change_seq: this.stateSeq };
  }
  /** herdr's status event. A turn that ends carries its number, as herdr sends it. */
  set(status: string, options: { endsTurn?: boolean; screen?: string } = {}): void {
    if (options.screen !== undefined) this.screen = options.screen;
    if (options.endsTurn && this.seq !== undefined) this.seq += 1;
    this.status = status;
    this.stateSeq += 1;
    this.fake.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, workspace_id: 'w1', agent_status: status, completion_seq: this.seq ?? null, state_change_seq: this.stateSeq } });
  }
}

interface Rig {
  pane: Pane;
  parentId: string;
  childId: string;
  published: OutboxEntry[];
  record(): ChildRecord | undefined;
  tool(name: string, args: Record<string, unknown>): Promise<string>;
  settle(): Promise<void>;
  stop(): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

async function rig(t: test.TestContext): Promise<Rig> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-watch-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  const pane = new Pane();
  const fake = await startFakeHerdr({ respond: pane.respond });
  pane.fake = fake;
  const client = new HerdrClient({ socketPath: fake.socketPath });
  const parent = saveParent(emptyParent('claude-code', `watch-${Math.random().toString(36).slice(2)}`, home, { workspaceId: 'w1' }));
  const at = new Date().toISOString();
  const child: ChildRecord = { id: 'c0ffee03', name: 'kid', kind: 'pi', harness: 'pi', paneId: PANE, tabId: 'w1:t1', host: 'local', startedAt: at, lastStatus: pane.status as ChildRecord['lastStatus'], statusChangedAt: at, lastBusyAt: at, depth: 1, harnessSeenAt: at, completionSeq: pane.seq };
  const record = readParent(parent.id)!;
  record.children.push(child);
  saveParent(record);
  const published: OutboxEntry[] = [];
  const watcher = new Watcher({
    client,
    parentId: parent.id,
    limits: LIMITS,
    tickMs: 15,
    screenPollMs: 0,
    onEntries: (entries) => {
      for (const entry of entries) if (!entry.read && !published.some((seen) => seen.receipt === entry.receipt)) published.push(entry);
    },
  });
  watcher.start();
  t.after(async () => {
    watcher.stop();
    await fake.stop();
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return {
    pane,
    parentId: parent.id,
    childId: child.id,
    published,
    record: () => readParent(parent.id)?.children.find((entry) => entry.id === child.id),
    tool: (name, args) => runBellwetherTool({ client, parentId: parent.id, watcher }, name, args),
    settle: () => sleep(400),
    stop: async () => {},
  };
}

test('a turn end reaches the parent as an idle event, not at any threshold', async (t) => {
  const r = await rig(t);
  await r.settle();
  r.pane.set('idle', { endsTurn: true, screen: 'the answer\n>' });
  await until('the idle event', () => r.published.some((entry) => entry.event === 'idle'));
  assert.deepEqual(r.published.map((entry) => entry.event), ['idle']);
  assert.match(r.published[0]!.text, /the answer/);
});

test('a child watched closely for its quiet turns still reports each turn end at once, and only then', async (t) => {
  const r = await rig(t);
  await r.settle();
  const reply = await r.tool('agent_patch', { agent: 'kid', watch: { inactive_minutes: 1, stuck_minutes: 1 } });
  assert.match(reply, /stuck after 1 min, inactive after 1 min/);
  assert.equal(r.record()?.inactiveMs, 60_000);
  assert.equal(r.record()?.stuckMs, 60_000);

  // The first turn ends: one event, at the settle time, well inside the minute.
  r.pane.set('idle', { endsTurn: true, screen: 'first answer\n>' });
  await until('the first idle event', () => r.published.length === 1);
  assert.equal(r.published[0]!.event, 'idle');

  // Nothing between turns: a quiet child that is idle raises no inactive event
  // while it waits, because its idle status is activity of its own.
  await r.settle();
  assert.deepEqual(r.published.map((entry) => entry.event), ['idle']);

  // The next turn ends in the same way, with one more event.
  r.pane.set('working');
  await r.settle();
  r.pane.set('idle', { endsTurn: true, screen: 'second answer\n>' });
  await until('the second idle event', () => r.published.length === 2);
  assert.deepEqual(r.published.map((entry) => entry.event), ['idle', 'idle']);
  assert.match(r.published[1]!.text, /second answer/);
});
