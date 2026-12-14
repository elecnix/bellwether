// The watch field of agent_patch changes how closely the watcher follows a live child: its stuck
// and inactivity thresholds. The change goes on the child record, the next
// classifier pass reads it, and nothing restarts. A watcher that starts again,
// as a restarted daemon's does, reads the same record. The clock is fake and
// the herdr client is a stub, so no timer runs and no socket opens.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { HerdrClient } from '../../src/core/herdr-client.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { adoptPane } from '../../src/core/adopt.ts';
import { runBellwetherTool, toolsFor, type ToolContext } from '../../src/integrations/tools.ts';
import { FEATURES } from '../../src/daemon/features.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { typedLaunchStub } from '../fixtures/typed-launch.ts';
import { parseScreen } from '../../src/core/screen.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-watch-settings-'));
process.env['BELLWETHER_HOME'] = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const MINUTE = 60_000;

function stubClient() {
  const launch = typedLaunchStub();
  let tabs = 0;
  /** The panes this stub made, which herdr lists while their harness runs. */
  const panes: string[] = [];
  const stub = {
    screen: 'quiet',
    tabCreate: async () => {
      tabs += 1;
      panes.push(`w1:p${tabs}`);
      return { tabId: `tab-${tabs}`, paneId: `w1:p${tabs}` };
    },
    sendInput: launch.sendInput,
    agentRename: launch.agentRename,
    agentList: async () => [],
    tabClose: async () => undefined,
    subscribe: launch.subscribe,
    // Every pane the spawn made runs, so the watcher's pane check before an
    // alert finds it, as it would with a real herdr.
    request: async (method: string) => (method === 'pane.list' ? { panes: panes.map((pane_id) => ({ pane_id })) } : {}),
    snapshot: async () => ({}),
    paneRead: async () => parseScreen(stub.screen, 'ansi'),
  };
  return stub;
}

function watcherFor(parentId: string, stub: ReturnType<typeof stubClient>, clock: { now: number }): Watcher {
  return new Watcher({ client: stub as unknown as HerdrClient, parentId, now: () => clock.now, screenPollMs: 1, tickMs: 1_000_000, onEntries: () => {} });
}

async function evaluate(watcher: Watcher): Promise<void> {
  await (watcher as unknown as { evaluate(): Promise<void> }).evaluate();
}

function eventsFor(watcher: Watcher, childId: string, event: string): OutboxEntry[] {
  return watcher.outboxEntries().filter((entry) => entry.childId === childId && entry.event === event);
}

let parents = 0;

/** A parent with two children spawned at the default thresholds, and the context its tools run in. */
async function twoChildren(): Promise<{ parentId: string; stub: ReturnType<typeof stubClient>; close: ChildRecord; plain: ChildRecord; ctx: (watcher: Watcher) => ToolContext }> {
  parents += 1;
  const parent = saveParent(emptyParent('pi', `watch-settings-${parents}`, '/work'));
  const stub = stubClient();
  await spawnChild(stub as unknown as HerdrClient, parent, { kind: 'pi', name: 'close' });
  await spawnChild(stub as unknown as HerdrClient, readParent(parent.id)!, { kind: 'pi', name: 'plain' });
  const [close, plain] = readParent(parent.id)!.children;
  assert.ok(close && plain);
  return { parentId: parent.id, stub, close, plain, ctx: (watcher) => ({ client: stub as unknown as HerdrClient, parentId: parent.id, watcher }) };
}

const child = (parentId: string, id: string): ChildRecord | undefined => readParent(parentId)?.children.find((entry) => entry.id === id);

test('every session gets agent_patch, and the feature table names it', () => {
  assert.ok(toolsFor({}).some((tool) => tool.name === 'agent_patch'));
  assert.ok(FEATURES.some((feature) => feature.name === 'agent_patch' && feature.kind === 'tool'));
  assert.ok(FEATURES.some((feature) => feature.name === 'agent_adopt.inactive_minutes' && feature.kind === 'argument'));
});

test('the watch field of agent_patch on a live child changes its thresholds at the next pass, and leaves its sibling at the default', async () => {
  const { parentId, stub, close, plain, ctx } = await twoChildren();
  const base = Math.max(Date.parse(close.lastBusyAt), Date.parse(plain.lastBusyAt));
  const clock = { now: base };
  const watcher = watcherFor(parentId, stub, clock);
  await evaluate(watcher);

  const reply = await runBellwetherTool(ctx(watcher), 'agent_patch', { agent: 'close', watch: { inactive_minutes: 1, stuck_minutes: 3 } });
  assert.match(reply, /close/);
  assert.match(reply, /inactive after 1 min/);
  assert.match(reply, /stuck after 3 min/);
  assert.match(reply, /It was stuck after 10 min, inactive after 5 min\./);
  assert.equal(child(parentId, close.id)?.inactiveMs, MINUTE);
  assert.equal(child(parentId, close.id)?.stuckMs, 3 * MINUTE);
  assert.equal(child(parentId, plain.id)?.inactiveMs, 5 * MINUTE, 'the sibling keeps the default');
  assert.equal(child(parentId, plain.id)?.stuckMs, undefined);

  // The same watcher, which nothing restarted, reads the new threshold.
  clock.now = base + MINUTE;
  await evaluate(watcher);
  assert.equal(eventsFor(watcher, close.id, 'inactive').length, 1, 'the close child is reported at one minute');
  assert.equal(eventsFor(watcher, plain.id, 'inactive').length, 0, 'the plain child produces nothing extra');

  clock.now = base + 5 * MINUTE;
  await evaluate(watcher);
  assert.equal(eventsFor(watcher, plain.id, 'inactive').length, 1, 'the plain child is reported at the default five minutes');
});

test('the thresholds the watch field set survive a restarted watcher, because the record holds them', async () => {
  const { parentId, stub, close, plain, ctx } = await twoChildren();
  const base = Math.max(Date.parse(close.lastBusyAt), Date.parse(plain.lastBusyAt));
  const clock = { now: base };
  await runBellwetherTool(ctx(watcherFor(parentId, stub, clock)), 'agent_patch', { agent: close.id, watch: { inactive_minutes: 2 } });

  // A new watcher on the same home, as a daemon that started again builds.
  const restarted = watcherFor(parentId, stub, clock);
  clock.now = base + 2 * MINUTE;
  await evaluate(restarted);
  assert.equal(child(parentId, close.id)?.inactiveMs, 2 * MINUTE);
  assert.equal(eventsFor(restarted, close.id, 'inactive').length, 1, 'the restarted watcher reports the close child at two minutes');
  assert.equal(eventsFor(restarted, plain.id, 'inactive').length, 0);
});

test('agent_list names each child watched with thresholds other than the defaults', async () => {
  const { parentId, stub, ctx } = await twoChildren();
  const watcher = watcherFor(parentId, stub, { now: Date.now() });
  await runBellwetherTool(ctx(watcher), 'agent_patch', { agent: 'close', watch: { inactive_minutes: 1 } });
  const list = await runBellwetherTool(ctx(watcher), 'agent_list', {});
  assert.match(list, /Watch thresholds other than the defaults/);
  assert.match(list, /close: stuck after 10 min, inactive after 1 min/);
  assert.doesNotMatch(list, /plain: stuck after/);
});

test('the watch field of agent_patch keeps the one-minute floor, and states it', async () => {
  const { parentId, stub, close, ctx } = await twoChildren();
  const watcher = watcherFor(parentId, stub, { now: Date.now() });
  const reply = await runBellwetherTool(ctx(watcher), 'agent_patch', { agent: 'close', watch: { inactive_minutes: 0 } });
  assert.equal(child(parentId, close.id)?.inactiveMs, MINUTE);
  assert.match(reply, /floor/);
  const huge = await runBellwetherTool(ctx(watcher), 'agent_patch', { agent: 'close', watch: { inactive_minutes: 1_000_000 } });
  assert.equal(child(parentId, close.id)?.inactiveMs, 24 * 60 * MINUTE);
  assert.match(huge, /1440 min/);
});

test('the watch field of agent_patch with no threshold reports the current ones and changes nothing', async () => {
  const { parentId, stub, close, ctx } = await twoChildren();
  const watcher = watcherFor(parentId, stub, { now: Date.now() });
  const before = child(parentId, close.id);
  const reply = await runBellwetherTool(ctx(watcher), 'agent_patch', { agent: 'close' });
  assert.match(reply, /stuck after 10 min, inactive after 5 min/);
  assert.deepEqual(child(parentId, close.id), before);
});

test('the watch field of agent_patch refuses a value that is not a finite number of minutes, and changes nothing', async () => {
  const { parentId, stub, close, ctx } = await twoChildren();
  const watcher = watcherFor(parentId, stub, { now: Date.now() });
  await assert.rejects(runBellwetherTool(ctx(watcher), 'agent_patch', { agent: 'close', watch: { inactive_minutes: 'soon' } }), /inactive_minutes/);
  await assert.rejects(runBellwetherTool(ctx(watcher), 'agent_patch', { agent: 'close', watch: { stuck_minutes: Number.NaN } }), /stuck_minutes/);
  assert.equal(child(parentId, close.id)?.inactiveMs, 5 * MINUTE);
  assert.equal(child(parentId, close.id)?.stuckMs, undefined);
  await assert.rejects(runBellwetherTool(ctx(watcher), 'agent_patch', { agent: 'nobody', watch: { inactive_minutes: 1 } }), /No child of this session matches "nobody"/);
});

test('an adoption sets the inactivity threshold, and takes the default when it says nothing', async () => {
  // A pi pane herdr already runs, so the adoption writes a record and reads no socket.
  const adopted = async (inactiveMinutes?: number): Promise<ChildRecord | undefined> => {
    parents += 1;
    const parent = saveParent(emptyParent('claude-code', `adopt-watch-${parents}`, '/work'));
    const paneId = `w8:p${parents}`;
    const pane = { paneId, workspaceId: 'w8', tabId: 'w8:t1', agent: 'pi', name: `loner-${parents}`, agentStatus: 'idle' };
    const stub = { agentList: async () => [pane], paneList: async () => [] };
    await adoptPane(stub as unknown as HerdrClient, parent, { target: paneId, ...(inactiveMinutes === undefined ? {} : { inactiveMinutes }) });
    return readParent(parent.id)?.children[0];
  };
  assert.equal((await adopted(2))?.inactiveMs, 2 * MINUTE);
  assert.equal((await adopted())?.inactiveMs, 5 * MINUTE, 'an adoption that says nothing keeps the default');
  assert.equal((await adopted(0))?.inactiveMs, MINUTE, 'the floor holds through an adoption too');
});
