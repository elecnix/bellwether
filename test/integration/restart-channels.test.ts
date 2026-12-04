// Tier 2: the channels a restart adds, removes or keeps, against the fake
// herdr socket (issue #561). A user-level list in Bellwether's home reaches
// every session Bellwether starts or restarts, a restart adds or removes an
// entry for one target and the record keeps that decision, and a harness
// whose launch takes no channel is refused by name. A pi case proves what pi
// can and cannot do, and says it in the reply rather than approximating it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { configPath } from '../../src/core/channel-config.ts';
import { harnessKindsFor } from '../../src/core/channels.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { registryPath } from '../../src/core/paths.ts';
import { piExtensionEntry } from '../../src/core/pi-extension.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { hostName } from '../../src/core/spawn.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import type { RestartHooks } from '../../src/core/restart.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { startFakeHerdr, harnessStarts, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const OWN = 'server:bellwether';
const PLUGIN = 'plugin:bellwether@elecnix-plugins';
const SESSION_1 = { agent: 'claude', kind: 'id' as const, source: 'herdr:claude', value: 'sess-1' };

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

function parent(session: string, extra: Partial<ReturnType<typeof emptyParent>> = {}): string {
  return saveParent(emptyParent('claude-code', session, '/work', { workspaceId: 'w1', host: hostName(), ...extra })).id;
}

function worker(extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = new Date(Date.now() - 3_600_000).toISOString();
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
    cwd: '/work/repo',
    startedAt: at,
    lastStatus: 'idle',
    statusChangedAt: at,
    lastBusyAt: at,
    session: { kind: 'id', value: 'sess-1' },
    depth: 1,
    ...extra,
  };
}

function live(world: FakeWorld, extra: Partial<Parameters<FakeWorld['add']>[0]> = {}): void {
  world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: SESSION_1, ...extra });
}

/** The tool as the daemon calls it, with the short waits and dialog times a test needs. */
function context(id: string, rig: Rig): { tool: (name: string, args: Record<string, unknown>) => Promise<string> } {
  const watcher = new Watcher({ client: rig.client, parentId: id, onEntries: () => {} });
  const hooks: RestartHooks = { waitTimeoutMs: 300, deferTimeoutMs: 2_000, startupTimeoutMs: 3_000, redrawMs: 10, sessionReportMs: 600 };
  const ctx: ToolContext = { client: rig.client, clientFor: async () => rig.client, parentId: id, watcher, restart: hooks };
  return { tool: (name, args) => runBellwetherTool(ctx, name, args) };
}

/** Every channel entry a Claude Code launch names. */
function channelFlags(fake: FakeHerdr): string[] {
  return (harnessStarts(fake).at(-1)?.args ?? []).filter((arg) => arg.startsWith('--dangerously-load-development-channels=')).map((arg) => arg.slice('--dangerously-load-development-channels='.length));
}

/**
 * The machine's channel list, one entry per harness that loads it, which is
 * what the 0.1.25 migration filed (issue #572).
 */
function writeList(...entries: string[]): string {
  const file = configPath();
  const harnesses: Record<string, { channels: string[] }> = {};
  for (const entry of entries) {
    for (const kind of harnessKindsFor(entry)) {
      (harnesses[kind] ??= { channels: [] }).channels.push(entry);
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ harnesses }, null, 2)}\n`);
  return file;
}

function children(id: string): ChildRecord[] {
  return readParent(id)?.children ?? [];
}

test('a user list with one channel and a session that reported another loads both, and a restart of that session keeps both', async (t) => {
  isolate(t, 'bellwether-restart-channels-');
  const rig = await herdr(t);
  const id = parent('restart-channels-user');
  upsertChild(id, worker({ channels: ['server:example-standup', OWN] }));
  live(rig.world);
  const file = writeList('server:example-inbox');
  assert.ok(fs.existsSync(file), 'the case writes the user list itself');

  await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.deepEqual(channelFlags(rig.fake), ['server:example-standup', 'server:example-inbox', OWN], 'the entry the session reported, the entry the list gives, and Bellwether\'s own server last');
  assert.deepEqual(children(id)[0]?.channelPlan?.listed, ['server:example-inbox'], 'the record says which entry the user list gave this launch');

  await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.deepEqual(channelFlags(rig.fake), ['server:example-standup', 'server:example-inbox', OWN], 'the second restart keeps both');
});

test('a restart that removes a channel drops that entry and leaves the rest', async (t) => {
  isolate(t, 'bellwether-restart-channels-');
  const rig = await herdr(t);
  const id = parent('restart-channels-remove');
  upsertChild(id, worker({ channels: ['server:example-standup', OWN] }));
  live(rig.world);
  writeList('server:example-inbox');

  const reply = await context(id, rig).tool('agent_restart', { target: 'worker', remove_channels: ['server:example-inbox'] });
  assert.deepEqual(channelFlags(rig.fake), ['server:example-standup', OWN], 'the removed entry goes and the rest stay');
  assert.match(reply, /The launch removed server:example-inbox\./, 'the reply names what it removed');
  assert.match(reply, /The launch line names --dangerously-load-development-channels=server:example-standup --dangerously-load-development-channels=server:bellwether\./, 'the reply names the launch line it built');

  // A later restart, naming no change, still leaves it out.
  await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.deepEqual(channelFlags(rig.fake), ['server:example-standup', OWN], 'the record keeps the removal');
});

test('what a restart adds stays on the child\'s record across a daemon restart', async (t) => {
  const { home } = isolate(t, 'bellwether-restart-channels-');
  const rig = await herdr(t);
  const id = parent('restart-channels-keep');
  upsertChild(id, worker({ channels: [OWN] }));
  live(rig.world);

  await context(id, rig).tool('agent_restart', { target: 'worker', add_channels: ['server:example-inbox'] });
  assert.deepEqual(channelFlags(rig.fake), ['server:example-inbox', OWN]);
  // The record on disk, which is all a daemon that starts later reads.
  const onDisk = JSON.parse(fs.readFileSync(registryPath(id), 'utf8')) as { children: ChildRecord[] };
  assert.deepEqual(onDisk.children[0]?.channelPlan?.added, ['server:example-inbox'], 'the added entry is in the registry file, not in a process');

  // A daemon that starts on this home reads that record and serves the child it names.
  const daemon = await startDaemon({ socketPath: `${home}/daemon.sock`, home, idleMs: 300_000 });
  await daemon.close();

  await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.deepEqual(channelFlags(rig.fake), ['server:example-inbox', OWN], 'a restart after the daemon came and went still loads it');
});

test('an entry that duplicates or contradicts Bellwether\'s own is refused, and nothing closes', async (t) => {
  isolate(t, 'bellwether-restart-channels-');
  const rig = await herdr(t);
  const id = parent('restart-channels-refused');
  upsertChild(id, worker({ channels: [OWN] }));
  live(rig.world);
  const tool = context(id, rig).tool;

  await assert.rejects(
    tool('agent_restart', { target: 'worker', add_channels: [OWN] }),
    /worker \(child child-worker\) was not restarted: server:bellwether names Bellwether itself, and Bellwether puts `server:bellwether` on every Claude Code child's launch line/,
    'the child\'s own server entry is refused with a sentence',
  );
  await assert.rejects(tool('agent_restart', { target: 'worker', add_channels: [PLUGIN] }), /a second copy loads the same adapter twice/, 'the Bellwether plugin is refused too');
  await assert.rejects(tool('agent_restart', { target: 'worker', remove_channels: [OWN] }), /carries this session's events and messages/, 'Bellwether\'s own channel cannot be removed');
  await assert.rejects(tool('agent_restart', { target: 'worker', remove_channels: ['server:example-absent'] }), /is not on this Claude Code session's launch line, so a restart has nothing to remove/, 'a channel the line never named cannot be removed');
  assert.equal(harnessStarts(rig.fake).length, 0, 'no harness started');
  assert.equal(rig.world.panes.get('w1:p3')?.agent, 'claude', 'the child still runs in its pane');
  assert.equal(children(id)[0]?.channelPlan?.added, undefined, 'the record took none of the refused changes');
});

test('a pi child\'s restart names the extensions it was started with, and says what pi cannot remove', async (t) => {
  isolate(t, 'bellwether-restart-channels-');
  const rig = await herdr(t);
  const id = parent('restart-channels-pi');
  const session = '/sessions/2026-11-27T00-00-00_pi-child.jsonl';
  upsertChild(id, worker({ kind: 'pi', harness: 'pi', session: { kind: 'path', value: session }, channels: ['extension:/work/repo/review.ts'] }));
  live(rig.world, { agent: 'pi', agent_session: { agent: 'pi', kind: 'path', source: 'herdr:pi', value: session } });
  writeList('extension:builtin:mcp');

  const reply = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.deepEqual(
    harnessStarts(rig.fake).at(-1)?.args,
    ['-e', piExtensionEntry(), '-e', '/work/repo/review.ts', '-e', 'builtin:mcp', '--approve', '--session', session],
    'Bellwether\'s own extension, the one the session reported, and the one the list gives',
  );
  assert.match(reply, /The launch line names -e \/work\/repo\/review\.ts -e builtin:mcp\./, 'the reply names the extensions its line carries');

  const removed = await context(id, rig).tool('agent_restart', { target: 'worker', remove_channels: ['extension:/work/repo/review.ts'] });
  assert.match(removed, /The launch removed extension:\/work\/repo\/review\.ts\./);
  assert.match(removed, /An extension pi's own settings list, in `extensions` or in a package it installed, loads in every pi session whatever its launch line names/, 'the reply says what pi cannot take off rather than claiming it did');

  await assert.rejects(
    context(id, rig).tool('agent_restart', { target: 'worker', add_channels: ['server:example-inbox'] }),
    /not a pi entry, which reads as `extension:<source>`/,
    'a Claude Code channel is refused for a pi target, in pi\'s own form',
  );
});

test('a harness whose launch takes no channel is refused by name, and nothing closes', async (t) => {
  isolate(t, 'bellwether-restart-channels-');
  const rig = await herdr(t);
  const id = parent('restart-channels-codex');
  upsertChild(id, worker({ kind: 'codex', harness: 'codex', channels: undefined }));
  live(rig.world, { agent: 'codex' });

  await assert.rejects(
    context(id, rig).tool('agent_restart', { target: 'worker', add_channels: ['server:example-inbox'] }),
    /was not restarted: Codex takes no channel on its launch line, so Bellwether cannot add or remove one for a codex target/,
  );
  assert.equal(harnessStarts(rig.fake).length, 0);
  assert.equal(rig.world.panes.get('w1:p3')?.agent, 'codex', 'the child still runs');
});

test('a restart names the inbox channel this machine has enabled, on the line the child receives', async (t) => {
  isolate(t, 'bellwether-restart-channels-');
  const rig = await herdr(t);
  const id = parent('restart-channels-inbox');
  upsertChild(id, worker({ channels: [OWN] }));
  live(rig.world);
  // Claude Code's own record: the person turned the inbox plugin on, and the
  // machine's list names nothing (issue #635).
  const settings = path.join(process.env['CLAUDE_CONFIG_DIR'] as string, 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, `${JSON.stringify({ enabledPlugins: { 'your-attention@elecnix-plugins': true } })}\n`);
  t.after(() => fs.rmSync(settings, { force: true }));

  const reply = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.deepEqual(channelFlags(rig.fake), ['plugin:your-attention@elecnix-plugins', OWN], 'the inbox channel comes first and Bellwether\'s own server stays last');
  assert.match(reply, /The launch line names --dangerously-load-development-channels=plugin:your-attention@elecnix-plugins --dangerously-load-development-channels=server:bellwether\./, 'the reply names the line it built');
  assert.equal(children(id)[0]?.channelPlan, undefined, 'the record keeps no plan for an entry the machine enables');

  // A removal the person asks for takes it off, and later restarts keep it off.
  const removed = await context(id, rig).tool('agent_restart', { target: 'worker', remove_channels: ['plugin:your-attention@elecnix-plugins'] });
  assert.deepEqual(channelFlags(rig.fake), [OWN], 'the entry the person removed goes');
  assert.match(removed, /The launch removed plugin:your-attention@elecnix-plugins\./);
  await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.deepEqual(channelFlags(rig.fake), [OWN], 'the record keeps the removal');
});
