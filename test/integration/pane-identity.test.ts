// Tier 2: the pane and tab ids a record names. herdr reuses a closed pane's or
// tab's id for the next one it opens, so every act on one must find the child's
// session there: a release sends no keys to a working child or a stranger's
// pane, and a read or a stop finds the same check (2026-12-07).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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

function worker(extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = new Date(Date.now() - 60_000).toISOString();
  return {
    id: 'child-worker',
    name: 'worker',
    kind: 'claude',
    harness: 'claude-code',
    paneId: 'w1:p3',
    tabId: 'w1:t3',
    workspaceId: 'w1',
    host: LOCAL_HOST,
    origin: 'spawn',
    cwd: bellwetherHome(),
    startedAt: at,
    lastStatus: 'idle',
    statusChangedAt: at,
    lastBusyAt: at,
    session: { kind: 'id', value: 'sess-1' },
    depth: 1,
    ...extra,
  };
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

const sent = (rig: Rig): number => rig.fake.requests.filter((request) => request.method === 'agent.send_keys').length;

test('a release aimed at a working child is refused, and says what it measured', async (t) => {
  isolate(t, 'bellwether-keys-');
  const rig = await herdr(t);
  const id = parent('keys-working');
  const transcript = path.join(bellwetherHome(), 'sess-1.jsonl');
  fs.writeFileSync(transcript, '{"type":"user","message":"work"}\n');
  upsertChild(id, worker({ lastStatus: 'working', transcript }));
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', label: 'worker', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-1' }, cwd: bellwetherHome(), screen: CLAUDE_EMPTY });

  await assert.rejects(tool(id, rig)('agent_send', { child: 'worker', keys: ['Escape'] }), (error: Error) => {
    assert.match(error.message, /worker is working, and Bellwether sends no keys to a child mid-turn/);
    assert.match(error.message, /herdr reports working/, 'the refusal says what herdr reported');
    assert.match(error.message, /quiet for 1m/, 'and how long it has been quiet');
    assert.match(error.message, /transcript is \d+ bytes/, 'and what its transcript measures');
    return true;
  });
  assert.equal(sent(rig), 0, 'nothing was sent to the pane');
});

test('a release to a pane another session took is refused, naming that session', async (t) => {
  isolate(t, 'bellwether-keys-');
  const rig = await herdr(t);
  const id = parent('keys-reused');
  upsertChild(id, worker());
  // herdr reused the pane id for another session after this child's pane closed.
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'someone-else', label: 'someone-else', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'another-session' }, screen: CLAUDE_EMPTY });

  await assert.rejects(tool(id, rig)('agent_send', { child: 'worker', keys: ['Escape'] }), /worker's record names pane w1:p3, and herdr reports session another-session there, so Bellwether sent no keys: another session holds that pane\./);
  assert.equal(sent(rig), 0, 'nothing was sent to the pane');
  assert.equal(readParent(id)?.children[0]?.paneId, 'w1:p3', 'and the record is left as it was');
});

test('a release to an idle child goes to its pane', async (t) => {
  isolate(t, 'bellwether-keys-');
  const rig = await herdr(t);
  const id = parent('keys-idle');
  upsertChild(id, worker());
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', label: 'worker', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-1' }, screen: CLAUDE_EMPTY });

  assert.equal(await tool(id, rig)('agent_send', { child: 'worker', keys: ['Escape'] }), 'Sent Escape to worker.');
  assert.equal(sent(rig), 1);
});

test('a read of a pane another session took is refused, naming that session', async (t) => {
  isolate(t, 'bellwether-keys-');
  const rig = await herdr(t);
  const id = parent('read-reused');
  upsertChild(id, worker());
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'someone-else', label: 'someone-else', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'another-session' }, screen: CLAUDE_EMPTY });

  await assert.rejects(tool(id, rig)('agent_read', { child: 'worker', lines: 5 }), /worker's record names pane w1:p3, and herdr reports session another-session there, so Bellwether read nothing: another session holds it\./);
  assert.equal(rig.fake.requests.filter((request) => request.method === 'pane.read').length, 0, 'the pane was not read');
});

test('a stop of a tab another session took is refused, and closes nothing', async (t) => {
  isolate(t, 'bellwether-keys-');
  const rig = await herdr(t);
  const id = parent('stop-reused');
  upsertChild(id, worker());
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'someone-else', label: 'someone-else', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'another-session' }, screen: CLAUDE_EMPTY });

  await assert.rejects(tool(id, rig)('agent_stop', { child: 'worker' }), /worker's record names tab w1:t3, and herdr reports session another-session there, so Bellwether closed nothing: another session holds it\./);
  assert.equal(rig.fake.requests.filter((request) => request.method === 'tab.close' || request.method === 'pane.close').length, 0, 'nothing was closed');
});
