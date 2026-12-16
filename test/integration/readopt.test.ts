// Tier 2: a parent takes a freed peer back as its child (issue #801). A
// freeing leaves the agent as a peer with a peer address, and a parent that
// needs to fix something in it adopts it back as a child under the same id,
// restarts it, and frees it again once it is healthy. The freeing removed the
// launch files a later start needs, so an adoption writes them again. Every
// refusal that names a freed peer gives that path, and none of them answers a
// dialog.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { bellwetherHome, claudeSettingsPath, mcpConfigPath } from '../../src/core/paths.ts';
import { emptyParent, mutateParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { addPeer, readPeerBook } from '../../src/core/peers.ts';
import { hostName, childStartFiles } from '../../src/core/spawn.ts';
import { store } from '../../src/core/store/index.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const PANE = 'w1:p3';
const SESSION = 'sess-cookie';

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

/** The folder a case's child runs in, which has to exist on this machine. */
function folder(name: string): string {
  const dir = path.join(bellwetherHome(), 'folders', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function parent(session: string): string {
  return saveParent(emptyParent('claude-code', session, folder('work'), { workspaceId: 'w1', host: hostName() })).id;
}

const AT = new Date(Date.now() - 3_600_000).toISOString();

function worker(extra: Partial<ChildRecord> = {}): ChildRecord {
  return {
    id: 'child-cookie',
    name: 'cookie',
    kind: 'claude',
    harness: 'claude-code',
    paneId: PANE,
    tabId: 'w1:t3',
    workspaceId: 'w1',
    host: LOCAL_HOST,
    origin: 'spawn',
    cwd: folder('repo'),
    startedAt: AT,
    lastStatus: 'idle',
    statusChangedAt: AT,
    lastBusyAt: AT,
    session: { kind: 'id', value: SESSION },
    depth: 1,
    ...extra,
  };
}

function liveCookie(world: FakeWorld): void {
  world.add({
    pane_id: PANE,
    tab_id: 'w1:t3',
    agent: 'claude',
    name: 'cookie',
    agent_status: 'idle',
    agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION },
    foreground: 'program',
    screen: CLAUDE_EMPTY,
  });
}

interface Ctx {
  tool: (name: string, args: Record<string, unknown>, caller?: { paneId?: string; childId?: string }) => Promise<string>;
  watcher: Watcher;
}

function context(id: string, rig: Rig): Ctx {
  const watcher = new Watcher({ client: rig.client, parentId: id, onEntries: () => {} });
  const ctx: ToolContext = {
    client: rig.client,
    clientFor: async (host) => {
      if (host === LOCAL_HOST) return rig.client;
      throw new Error(`herdr has no saved machine ${host}`);
    },
    parentId: id,
    watcher,
    restart: { waitTimeoutMs: 300, startupTimeoutMs: 3_000, redrawMs: 10, sessionReportMs: 600 },
  };
  return { tool: (name, args, caller) => runBellwetherTool(ctx, name, args, caller), watcher };
}

function children(id: string): ChildRecord[] {
  return readParent(id)?.children ?? [];
}

async function freed(space: { tool: Ctx['tool'] }, target = 'cookie'): Promise<void> {
  const reply = await space.tool('agent_free', { child: target });
  assert.match(reply, /is free/);
}

test('a restart of a freed peer explains the rule and names the adopt-then-free path (issue #801)', async (t) => {
  isolate(t, 'bellwether-readopt-');
  const rig = await herdr(t);
  const id = parent('readopt-refusal');
  upsertChild(id, worker());
  liveCookie(rig.world);
  const space = context(id, rig);
  await freed(space);

  await assert.rejects(space.tool('agent_restart', { target: 'cookie' }), /cookie is your peer, not your child, because this session freed it .*Adopt it back with agent_adopt to restart it, then free it again once it is healthy/s);
  await assert.rejects(space.tool('agent_restart', { target: 'cookie', via: 'none' }), /Adopt it back with agent_adopt to restart it, then free it again once it is healthy/s);
  await assert.rejects(space.tool('agent_spawn', { resume: 'cookie' }), /Adopt it back with agent_adopt/s);
});

test('adopting a freed peer makes it this session\'s child again under the same id, with its history and its launch files (issue #801)', async (t) => {
  const { root } = isolate(t, 'bellwether-readopt-');
  const rig = await herdr(t);
  const id = parent('readopt-back');
  upsertChild(id, worker());
  liveCookie(rig.world);
  const space = context(id, rig);
  // A spawned child has its launch files, and the freeing removed them.
  await childStartFiles(readParent(id) as ParentRecord, worker(), undefined);
  assert.ok(fs.existsSync(mcpConfigPath('child-cookie')), 'the MCP config exists before the free');
  assert.ok(fs.existsSync(claudeSettingsPath('child-cookie')), 'and so do the settings');
  await freed(space);
  fs.rmSync(mcpConfigPath('child-cookie'), { force: true });
  fs.rmSync(claudeSettingsPath('child-cookie'), { force: true });

  const reply = await space.tool('agent_adopt', { target: PANE });

  assert.match(reply, /Adopted cookie back, as the same child child-cookie/);
  const child = children(id).find((entry) => entry.id === 'child-cookie');
  assert.ok(child, 'the child is in the registry again under its own id');
  assert.equal(child.name, 'cookie');
  assert.equal(child.session?.value, SESSION);
  assert.equal(readParent(id)?.freed?.length ?? 0, 0, 'the freed entry is gone');
  assert.deepEqual(store().knowledge(`claude:${SESSION}`)?.childIds, ['child-cookie'], 'its history names the same child id');
  assert.ok(fs.existsSync(mcpConfigPath('child-cookie')), 'the adoption wrote the MCP config again');
  assert.ok(fs.existsSync(claudeSettingsPath('child-cookie')), 'and the settings');

  // A restart now starts it with that id and those files, on the same session.
  const restarted = await space.tool('agent_restart', { target: 'cookie' });
  assert.match(restarted, /Restarted cookie/);
  assert.match(String(rig.world.panes.get(PANE)?.typed), /--mcp-config=.*child-cookie/);
  assert.match(String(rig.world.panes.get(PANE)?.typed), /--settings=.*child-cookie/);
  assert.equal(children(id).find((entry) => entry.id === 'child-cookie')?.session?.value, SESSION);
  assert.ok(root);
});

test('a freed id never goes to another session at the same pane or name (issue #801)', async (t) => {
  isolate(t, 'bellwether-readopt-');
  const rig = await herdr(t);
  const id = parent('readopt-other-session');
  upsertChild(id, worker());
  liveCookie(rig.world);
  const space = context(id, rig);
  await freed(space);
  const pane = rig.world.panes.get(PANE);
  assert.ok(pane);
  pane.agent_session = { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-other' };

  await assert.rejects(space.tool('agent_adopt', { target: PANE }), /was freed with harness session sess-cookie, and herdr reports sess-other for pane w1:p3 .*another agent, so Bellwether adopted nothing/s);
  assert.equal(children(id).length, 0, 'no child took the freed id');
  assert.equal(readParent(id)?.freed?.[0]?.id, 'child-cookie', 'and the freed entry stays for its real session');
});

test('a freeing that recorded no session reuses no id (issue #801)', async (t) => {
  isolate(t, 'bellwether-readopt-');
  const rig = await herdr(t);
  const id = parent('readopt-no-session');
  upsertChild(id, worker());
  liveCookie(rig.world);
  const space = context(id, rig);
  await freed(space);
  mutateParent(id, (record) => { if (record.freed?.[0]) delete record.freed[0].session; });

  await assert.rejects(space.tool('agent_adopt', { target: PANE }), /was freed without a harness session on its record, so Bellwether cannot prove that pane w1:p3 .*will not give that child id to another session/s);
  assert.equal(children(id).length, 0, 'nothing was adopted');
  assert.equal(readParent(id)?.freed?.length, 1, 'and the freeing stays recorded');
});

test('adopting back ends the pair\'s peer link on both sides and keeps every other link (issue #801)', async (t) => {
  isolate(t, 'bellwether-readopt-');
  const rig = await herdr(t);
  const id = parent('readopt-peer-link');
  upsertChild(id, worker());
  liveCookie(rig.world);
  addPeer({ address: id, name: 'caller' }, { address: 'child-other', name: 'other', token: 'token-other', since: AT, relation: 'peer', host: LOCAL_HOST });
  const space = context(id, rig);
  await freed(space);
  assert.ok(readPeerBook(id)?.peers.some((entry) => entry.address === 'child-cookie'), 'the freeing wrote the pair into this session\'s book');
  assert.ok(readPeerBook('child-cookie')?.peers.some((entry) => entry.address === id), 'and into the freed child\'s book');

  await space.tool('agent_adopt', { target: PANE });

  assert.equal(readPeerBook(id)?.peers.some((entry) => entry.address === 'child-cookie'), false, 'the former parent no longer holds the pair');
  assert.equal(readPeerBook('child-cookie')?.peers.some((entry) => entry.address === id), false, 'and the child no longer holds it');
  assert.ok(readPeerBook(id)?.peers.some((entry) => entry.address === 'child-other'), 'every other peer link stays');
  await assert.rejects(space.tool('peer_send', { to: 'cookie', text: 'Still there?' }), /no address|cannot reach|does not hold|hold no/i);
});

test('a session adopted back after its freeing is told who holds it when it raises its own depth (issue #796)', async (t) => {
  isolate(t, 'bellwether-readopt-');
  const rig = await herdr(t);
  const id = parent('readopt-depth');
  upsertChild(id, worker());
  liveCookie(rig.world);
  const space = context(id, rig);
  await freed(space);
  await space.tool('agent_adopt', { target: PANE });
  // The freeing stays on the child's own book after the adoption, which is how a session comes to think it is still free.
  assert.ok(readPeerBook('child-cookie')?.freed, 'the book keeps the old freeing');

  // The child's own session, as its adapter calls the daemon.
  const own = saveParent(emptyParent('claude-code', SESSION, folder('repo'), { host: hostName(), depth: 1, childId: 'child-cookie' })).id;
  const self = context(own, rig);
  const refusal = await self.tool('agent_patch', { depth: { levels: 1 } }, { childId: 'child-cookie', paneId: PANE }).then(
    () => assert.fail('a held session raised its own ceiling'),
    (error: Error) => error.message,
  );
  assert.match(refusal, /^Field depth, from this session about itself: refused\. A ceiling is a parent's grant to a child/);
  assert.match(refusal, new RegExp(`This session has one: claude-code session readopt-depth \\(${id}\\) holds it as cookie, and adopted it at \\S+, after it freed it at \\S+`));
  assert.match(refusal, /Ask with agent_request_depth/);
  assert.equal(children(id).find((entry) => entry.id === 'child-cookie')?.maxDepth, undefined, 'nothing changed');
});
