// Tier 2: the herdr session a child on another machine opens in (issue #504).
// That machine's own machine file wins; the parent's saved profile counts only
// when the far file records none or that machine's Bellwether is too old to
// say; and a parent's live children on a machine hold their session for every
// new spawn there. The far machine is a home of its own behind the fake ssh,
// whose real CLI answers `machine herdr --print`, and a fake herdr there
// bridges each session name to a fake herdr server of its own.
// The fake harness registers itself on import, ahead of the modules that list the kinds a daemon serves.
import { FAKE_KIND } from '../fixtures/fake-harness.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { machineClients, pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import type { RemoteOps } from '../../src/core/remote.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { installFakeSsh, type FakeMachine } from '../fixtures/fake-ssh.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';
import { childRecord } from '../fixtures/two-machines.ts';

const HOST = 'far-box';

interface Room {
  sessions: Record<'a' | 'b', FakeHerdr>;
  parentId: string;
  tool: (name: string, args: Record<string, unknown>) => Promise<string>;
}

async function room(t: test.TestContext, options: { profileSession?: string; farFile?: string; farTooOld?: boolean; liveChildIn?: 'a' | 'b' }): Promise<Room> {
  const { root } = isolate(t, 'bellwether-far-herdr-');
  const userHome = path.join(root, 'far');
  const machine: FakeMachine = { home: path.join(userHome, '.bellwether'), userHome, ...(options.farTooOld ? { env: { FAKE_BELLWETHER_LACKS: 'machine' } } : {}) };
  fs.mkdirSync(machine.home, { recursive: true });
  installFakeSsh(t, root, { [HOST]: machine });
  const sessions = {} as Record<'a' | 'b', FakeHerdr>;
  for (const name of ['a', 'b'] as const) {
    const world = fakeWorld('w1');
    const fake = await startFakeHerdr({ socketPath: path.join(root, `${name}.sock`), respond: (request) => world.respond(request) });
    world.emit = (frame) => fake.send(frame);
    sessions[name] = fake;
    t.after(() => fake.stop());
  }
  fs.writeFileSync(path.join(userHome, 'herdr-sessions.json'), JSON.stringify({ a: sessions.a.socketPath, b: sessions.b.socketPath, default: sessions.a.socketPath }));
  if (options.farFile) {
    const file = path.join(userHome, '.config', 'bellwether', 'machine.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ herdr: { session: options.farFile } }));
  }
  const near = await startFakeHerdr({ socketPath: path.join(root, 'near.sock') });
  t.after(() => near.stop());
  const profiles: MachineProfile[] = [{ id: HOST, label: HOST, target: HOST, session: options.profileSession ?? 'default', sessionNamed: options.profileSession !== undefined, enabled: true }];
  const local = new HerdrClient({ socketPath: near.socketPath });
  const clientFor = machineClients(local, async (label) => pickMachine(profiles, label));
  const parent = emptyParent('claude-code', `far-parent-${path.basename(root)}`, root, { paneId: 'w1:p0', workspaceId: 'w1', herdrSocket: near.socketPath });
  if (options.liveChildIn) parent.children.push(childRecord({ id: 'child-there', name: 'there', host: HOST, paneHerdr: options.liveChildIn, paneId: 'w1:p9' }));
  saveParent(parent);
  const watcher = new Watcher({ client: local, clientFor, parentId: parent.id, onEntries: () => {} });
  const remote = { register: async () => ({ mcpConfig: '/far/mcp.json' }), cleanup: async () => {} } as unknown as RemoteOps;
  const ctx: ToolContext = { client: local, clientFor, parentId: parent.id, watcher, remote };
  return { sessions, parentId: parent.id, tool: (name, args) => runBellwetherTool(ctx, name, args) };
}

const opened = (fake: FakeHerdr): number => fake.requests.filter((request) => request.method === 'tab.create').length;

test('the far machine\'s file names session b and the profile names none, so the child opens in b and its record keeps b', async (t) => {
  const space = await room(t, { farFile: 'b' });
  await space.tool('agent_spawn', { kind: FAKE_KIND, name: 'worker', prompt: 'Work.', machine: HOST });
  assert.equal(opened(space.sessions.b), 1);
  assert.equal(opened(space.sessions.a), 0);
  assert.equal(readParent(space.parentId)?.children.find((child) => child.name === 'worker')?.paneHerdr, 'b');
});

test('a profile that names session a explicitly loses to the far file\'s b, and the reply names both and the command', async (t) => {
  const space = await room(t, { farFile: 'b', profileSession: 'a' });
  const reply = await space.tool('agent_spawn', { kind: FAKE_KIND, name: 'worker', prompt: 'Work.', machine: HOST });
  assert.equal(opened(space.sessions.b), 1);
  assert.equal(opened(space.sessions.a), 0);
  assert.match(reply, /saved herdr profile names session a, and that machine's .*machine\.json records session b, which wins.*bellwether machine herdr --session a/, reply);
});

test('a far machine too old to say which session it watches leaves the profile\'s session', async (t) => {
  const space = await room(t, { farFile: 'b', profileSession: 'a', farTooOld: true });
  await space.tool('agent_spawn', { kind: FAKE_KIND, name: 'worker', prompt: 'Work.', machine: HOST });
  assert.equal(opened(space.sessions.a), 1);
  assert.equal(opened(space.sessions.b), 0);
});

test('a parent whose live child there sits in a keeps a for a new spawn, though the far file now records b, and the reply says why', async (t) => {
  const space = await room(t, { farFile: 'b', liveChildIn: 'a' });
  const reply = await space.tool('agent_spawn', { kind: FAKE_KIND, name: 'worker', prompt: 'Work.', machine: HOST });
  assert.equal(opened(space.sessions.a), 1);
  assert.equal(opened(space.sessions.b), 0);
  assert.match(reply, /opened in herdr session a on machine far-box, where this session's other children there live/, reply);
});
