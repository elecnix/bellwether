// Tier 2: the child a name reaches when more than one record has that name
// (issue #473). The registry keeps an exited child with its name, so a child
// spawned again under the same name shares it. A name reaches the one live
// child that has it, an exited record answers only when no live record has
// the name, and two live children that share a name are refused by pane.
import assert from 'node:assert/strict';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { bellwetherHome } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { hostName } from '../../src/core/spawn.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';
import { CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';

interface Rig {
  fake: FakeHerdr;
  world: FakeWorld;
  client: HerdrClient;
}

async function herdr(t: test.TestContext): Promise<Rig> {
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  return { fake, world, client: new HerdrClient({ socketPath: fake.socketPath }) };
}

function parent(session: string): string {
  return saveParent(emptyParent('claude-code', session, bellwetherHome(), { workspaceId: 'w1', host: hostName() })).id;
}

function worker(id: string, paneId: string, extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = new Date(Date.now() - 60_000).toISOString();
  return {
    id,
    name: 'worker',
    kind: 'codex',
    harness: 'codex',
    paneId,
    tabId: paneId.replace(':p', ':t'),
    workspaceId: 'w1',
    host: LOCAL_HOST,
    origin: 'spawn',
    cwd: bellwetherHome(),
    startedAt: at,
    lastStatus: 'idle',
    statusChangedAt: at,
    lastBusyAt: at,
    depth: 1,
    ...extra,
  };
}

const exited = (id: string, paneId: string): ChildRecord => worker(id, paneId, { exitedAt: new Date(Date.now() - 30_000).toISOString(), lastStatus: 'done' });

function livePane(rig: Rig, paneId: string): void {
  rig.world.add({ pane_id: paneId, tab_id: paneId.replace(':p', ':t'), agent: 'codex', name: 'worker', label: 'worker', agent_status: 'idle', cwd: bellwetherHome(), screen: CLAUDE_EMPTY });
}

function tool(id: string, rig: Rig): (name: string, args: Record<string, unknown>) => Promise<string> {
  const watcher = new Watcher({ client: rig.client, parentId: id, onEntries: () => {} });
  const ctx: ToolContext = {
    client: rig.client,
    clientFor: async (host) => {
      if (host === LOCAL_HOST) return rig.client;
      throw new Error(`herdr has no saved machine ${host}`);
    },
    parentId: id,
    watcher,
    restart: { signal: new AbortController().signal },
  };
  return (name, args) => runBellwetherTool(ctx, name, args, {});
}

const prompted = (rig: Rig): string[] => rig.fake.requests.filter((request) => request.method === 'agent.prompt').map((request) => String(request.params['target'] ?? request.params['pane_id']));

test('a send by a name an exited record and a live child share goes to the live child', async (t) => {
  isolate(t, 'bellwether-name-');
  const rig = await herdr(t);
  const id = parent('name-live-first');
  // The exited record comes first in the registry, as it does after a respawn under the same name.
  upsertChild(id, exited('child-old', 'w1:p3'));
  upsertChild(id, worker('child-new', 'w1:p4'));
  livePane(rig, 'w1:p4');

  await tool(id, rig)('agent_send', { child: 'worker', text: 'hello' });
  assert.deepEqual(prompted(rig), ['w1:p4'], 'herdr typed into the live child\'s pane alone');
  const record = readParent(id);
  assert.equal(record?.children.find((child) => child.id === 'child-new')?.messages?.length, 1, 'the live child\'s record keeps the message');
  assert.equal(record?.children.find((child) => child.id === 'child-old')?.messages?.length ?? 0, 0, 'the exited record keeps none');
});

test('a name that two live children share is refused, naming both panes', async (t) => {
  isolate(t, 'bellwether-name-');
  const rig = await herdr(t);
  const id = parent('name-two-live');
  upsertChild(id, worker('child-a', 'w1:p3'));
  upsertChild(id, worker('child-b', 'w1:p4'));
  livePane(rig, 'w1:p3');
  livePane(rig, 'w1:p4');

  await assert.rejects(tool(id, rig)('agent_send', { child: 'worker', text: 'hello' }), (error: Error) => {
    assert.match(error.message, /"worker" names 2 live children: child-a in pane w1:p3 and child-b in pane w1:p4\./);
    assert.match(error.message, /Name the child by its pane or its id/);
    return true;
  });
  assert.deepEqual(prompted(rig), [], 'nothing was typed');
  // A pane id still reaches one of them.
  await tool(id, rig)('agent_send', { child: 'w1:p4', text: 'hello' });
  assert.deepEqual(prompted(rig), ['w1:p4']);
});

test('an exited record answers to its name when no live record has it', async (t) => {
  isolate(t, 'bellwether-name-');
  const rig = await herdr(t);
  const id = parent('name-exited-only');
  upsertChild(id, exited('child-older', 'w1:p2'));
  upsertChild(id, exited('child-old', 'w1:p3'));
  upsertChild(id, worker('child-other', 'w1:p5', { name: 'other' }));

  const read = await tool(id, rig)('agent_list', {});
  assert.match(read, /^worker \[name shared by 2 records\]/m, 'agent_list marks each row that shares a name');
  assert.match(read, /worker: 2 records share this name, none of them live\. A call by the name reaches the newest, child-old in pane w1:p3\./);
  assert.doesNotMatch(read, /^other \[/m, 'a name no other record has carries no mark');
});

test('agent_list marks a name a live child shares with an exited record, and says which one a call reaches', async (t) => {
  isolate(t, 'bellwether-name-');
  const rig = await herdr(t);
  const id = parent('name-list');
  upsertChild(id, exited('child-old', 'w1:p3'));
  upsertChild(id, worker('child-new', 'w1:p4'));
  livePane(rig, 'w1:p4');

  const read = await tool(id, rig)('agent_list', {});
  assert.equal(read.match(/^worker \[name shared by 2 records\]/gm)?.length, 2, 'both rows carry the mark');
  assert.match(read, /worker: 2 records share this name\. A call by the name reaches the live child, child-new in pane w1:p4\. Name a pane or an id to reach another\./);
});
