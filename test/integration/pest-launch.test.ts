// Tier 2: a pest child, which runs on pest's own server and has no pane,
// against a fake `rattle-agent` (test/fixtures/fake-pest.ts) and the fake
// herdr. The spawn creates the session under the id Bellwether chose and
// starts the server, without a tab. The watcher reads the session's turns from
// pest's status, woken by changes in its folder, and wakes the parent at the
// turn's end. agent_send goes through pest's deliver command and is read once
// pest's receipt says so, agent_read gives pest's last answer, and agent_stop
// stops the session. herdr is never asked to open, read or close anything.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { mcpConfigPath, promptPath } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { restartChild } from '../../src/core/restart.ts';
import { spawnBrief, spawnChild } from '../../src/core/spawn.ts';
import { spawnResume } from '../../src/core/spawn-resume.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { fakePest, pestAnswers, pestWorks, type FakePest } from '../fixtures/fake-pest.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';
import { until } from '../fixtures/until.ts';

interface Room {
  fake: FakeHerdr;
  client: HerdrClient;
  parentId: string;
  cwd: string;
  pest: FakePest;
}

async function room(t: test.TestContext): Promise<Room> {
  const { root } = isolate(t, 'bellwether-pest-');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const pest = fakePest(t, root);
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  const parent = emptyParent('claude-code', `pest-${path.basename(root)}`, root, { workspaceId: 'w1' });
  const parentId = saveParent(parent).id;
  return { fake, client: new HerdrClient({ socketPath: fake.socketPath }), parentId, cwd, pest };
}

function record(parentId: string, childId: string): ChildRecord | undefined {
  return readParent(parentId)?.children.find((child) => child.id === childId);
}

/** Whether the fake herdr was asked to open, start, read, type into or close anything. */
function herdrActs(fake: FakeHerdr): string[] {
  return fake.requests.map((request) => request.method).filter((method) => /^(tab\.|workspace\.create|agent\.start|agent\.prompt|pane\.(read|close|send))/.test(method));
}

test('a pest spawn creates the session on pest\'s server under the id Bellwether chose, with no tab', async (t) => {
  const space = await room(t);
  const { child, harnessNote, briefNote } = await spawnChild(space.client, readParent(space.parentId)!, { kind: 'pest', name: 'tern', prompt: 'line one\nline two', cwd: space.cwd, model: 'example-model' });

  const session = `bw-${child.id}`;
  assert.deepEqual(child.session, { kind: 'id', value: session });
  assert.equal(child.paneId, '');
  assert.equal(child.store, space.pest.state);
  assert.deepEqual(herdrActs(space.fake), [], 'the spawn asked herdr for a pane');

  const created = space.pest.calls().find((call) => call[0] === 'new');
  assert.deepEqual(created, ['new', '--state', space.pest.state, '--id', session, '--name', 'tern', '--model', 'example-model', '--cwd', space.cwd, '--mcp-config', mcpConfigPath(child.id), '--prompt-file', promptPath(child.id)]);
  assert.equal(space.pest.meta(session)['prompt'], spawnBrief('line one\nline two'));
  assert.equal(fs.statSync(promptPath(child.id)).mode & 0o777, 0o600);
  // The spawn started the server, which now holds the state folder.
  assert.ok(space.pest.calls().some((call) => call[0] === 'serve'), 'no server was started');
  assert.ok(fs.existsSync(path.join(space.pest.state, 'serve.pid')));

  // pest's MCP client starts Bellwether's child server with what a tab would carry.
  const config = JSON.parse(fs.readFileSync(mcpConfigPath(child.id), 'utf8')) as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> };
  const server = config.mcpServers['bellwether'];
  assert.deepEqual(server?.args.slice(-6), ['--child', child.id, '--harness', 'pest', '--session', session]);
  assert.equal(server?.env['BELLWETHER_PARENT'], space.parentId);
  assert.equal(server?.env['BELLWETHER_CHILD'], child.id);
  assert.equal(server?.env['BELLWETHER_HARNESS'], 'pest');
  assert.equal(server?.env['BELLWETHER_HOME'], process.env['BELLWETHER_HOME']);
  assert.equal(fs.statSync(mcpConfigPath(child.id)).mode & 0o777, 0o600);

  const saved = record(space.parentId, child.id);
  assert.equal(saved?.harness, 'pest');
  assert.equal(saved?.briefs?.[0]?.delivery?.path, 'launch');
  assert.ok(saved?.harnessSeenAt);
  assert.match(briefNote ?? '', /first prompt/);
  assert.match(harnessNote ?? '', /no pane/);
});

test('the spawn reply of a pest child names its session, and no pane, tab or herdr link', async (t) => {
  const space = await room(t);
  const watcher = new Watcher({ client: space.client, parentId: space.parentId, onEntries: () => {}, tickMs: 50 });
  t.after(() => watcher.stop());
  const ctx: ToolContext = { client: space.client, clientFor: async () => space.client, parentId: space.parentId, watcher };
  const reply = await runBellwetherTool(ctx, 'agent_spawn', { kind: 'pest', name: 'tern', prompt: 'do it', cwd: space.cwd }, {});
  const child = readParent(space.parentId)?.children.find((entry) => entry.name === 'tern');
  assert.ok(child, reply);
  assert.match(reply, new RegExp(`tern started as a pest agent on pest's server, as session bw-${child.id}\\.`));
  assert.doesNotMatch(reply, /in pane|, tab |herdr link/);
});

test('a pest child wakes its parent at the end of each turn, takes a message by pest\'s inbox, answers agent_read and stops', async (t) => {
  const space = await room(t);
  const { child } = await spawnChild(space.client, readParent(space.parentId)!, { kind: 'pest', name: 'tern', prompt: 'do it', cwd: space.cwd });
  const session = `bw-${child.id}`;
  const entries: OutboxEntry[] = [];
  const watcher = new Watcher({ client: space.client, parentId: space.parentId, onEntries: (batch) => entries.push(...batch), tickMs: 50, limits: { idleMs: 150, blockedMs: 150, stuckMs: 600_000, inactiveMs: 600_000 } });
  t.after(() => watcher.stop());
  watcher.start();
  const idleTold = (text: string): boolean => entries.some((entry) => entry.childId === child.id && entry.event === 'idle' && entry.text.includes(text));

  // The first turn, on the brief: working, then idle with turn 1.
  pestWorks(space.pest, session);
  await until('the watcher to read the turn under way', () => record(space.parentId, child.id)?.lastStatus === 'working');
  pestAnswers(space.pest, session, 'The brief is done.');
  await until('the idle event of the first turn', () => idleTold('The brief is done.'));
  assert.equal(record(space.parentId, child.id)?.completionSeq, 1);

  const ctx: ToolContext = { client: space.client, clientFor: async () => space.client, parentId: space.parentId, watcher };
  const reply = await runBellwetherTool(ctx, 'agent_send', { child: 'tern', text: 'one more\nthing' }, {});
  assert.match(reply, /inbox as message m-/);
  const id = /message (m-[0-9a-f]+)/.exec(reply)?.[1] ?? '';
  const inbox = path.join(space.pest.state, 'sessions', session, 'inbox', `d-${id}`);
  const delivered = JSON.parse(fs.readFileSync(inbox, 'utf8')) as { from: string; text: string };
  assert.equal(delivered.text, 'one more\nthing');
  assert.ok(delivered.from, 'the message names no sender');
  const sent = record(space.parentId, child.id)?.messages?.find((message) => message.id === id);
  assert.equal(sent?.path, 'session');
  assert.equal(sent?.via, 'command');
  assert.equal(sent?.readAt, undefined);

  // pest takes the message into the conversation, which its receipt shows.
  pestWorks(space.pest, session);
  await until('the message to read as received', () => record(space.parentId, child.id)?.messages?.find((message) => message.id === id)?.readAt !== undefined);
  pestAnswers(space.pest, session, 'The second thing is done.');
  await until('the idle event of the second turn', () => idleTold('The second thing is done.'));

  assert.equal(await runBellwetherTool(ctx, 'agent_read', { child: 'tern' }, {}), 'The second thing is done.');
  await assert.rejects(runBellwetherTool(ctx, 'agent_send', { child: 'tern', keys: ['Enter'] }, {}), /takes no keys/);
  await assert.rejects(runBellwetherTool(ctx, 'agent_read', { child: 'tern', lines: 20 }, {}), /no screen/);

  const stopped = await runBellwetherTool(ctx, 'agent_stop', { child: 'tern' }, {});
  assert.match(stopped, /^Closed tern\./);
  assert.equal(space.pest.meta(session)['state'], 'stopped');
  assert.ok(record(space.parentId, child.id)?.exitedAt);
  assert.deepEqual(herdrActs(space.fake), [], 'a pest child made Bellwether ask herdr for a pane');
});

test('a session pest stops on its own is the child\'s exit', async (t) => {
  const space = await room(t);
  const { child } = await spawnChild(space.client, readParent(space.parentId)!, { kind: 'pest', name: 'gone', prompt: 'do it', cwd: space.cwd });
  const entries: OutboxEntry[] = [];
  const watcher = new Watcher({ client: space.client, parentId: space.parentId, onEntries: (batch) => entries.push(...batch), tickMs: 50, limits: { idleMs: 150, blockedMs: 150, stuckMs: 600_000, inactiveMs: 600_000 } });
  t.after(() => watcher.stop());
  watcher.start();
  await until('the watcher to watch the session', () => space.pest.calls().some((call) => call[0] === 'status'));
  const meta = space.pest.meta(`bw-${child.id}`);
  fs.writeFileSync(path.join(space.pest.state, 'sessions', `bw-${child.id}`, 'meta'), JSON.stringify({ ...meta, state: 'stopped' }));
  await until('the exit event', () => entries.some((entry) => entry.childId === child.id && entry.event === 'exited'));
  assert.ok(record(space.parentId, child.id)?.exitedAt);
});

test('a pest spawn on another machine, through a route, with a provider, a key file, a workspace or no cwd is refused before any record', async (t) => {
  const space = await room(t);
  const parent = readParent(space.parentId)!;
  const base = { kind: 'pest', name: 'no', prompt: 'x', cwd: space.cwd };
  await assert.rejects(spawnChild(space.client, parent, { ...base, host: 'example-host' }), /this machine only/);
  await assert.rejects(spawnChild(space.client, parent, { ...base, via: 'example-router' }), /Drop via/);
  await assert.rejects(spawnChild(space.client, parent, { ...base, provider: 'example-provider' }), /Drop provider/);
  await assert.rejects(spawnChild(space.client, parent, { ...base, keyFile: path.join(space.cwd, 'key') }), /Drop key_file/);
  await assert.rejects(spawnChild(space.client, parent, { ...base, workspace: 'new' }), /Drop workspace/);
  await assert.rejects(spawnChild(space.client, parent, { kind: 'pest', name: 'no', prompt: 'x' }), /needs cwd/);
  assert.deepEqual(readParent(space.parentId)?.children, []);
  assert.equal(space.pest.calls().length, 0);
});

test('a pest spawn whose session pest refuses leaves no record and no files', async (t) => {
  const space = await room(t);
  // A state folder that is a file makes every command fail.
  fs.writeFileSync(path.join(path.dirname(space.pest.state), 'not-a-folder'), '');
  process.env['PEST_STATE'] = path.join(path.dirname(space.pest.state), 'not-a-folder');
  await assert.rejects(spawnChild(space.client, readParent(space.parentId)!, { kind: 'pest', name: 'broken', prompt: 'x', cwd: space.cwd }), /broken was not started: rattle-agent exited/);
  assert.deepEqual(readParent(space.parentId)?.children, []);
  assert.deepEqual(fs.readdirSync(path.dirname(mcpConfigPath('x'))).filter((name) => name.endsWith('.json')), []);
});

test('a restart or a resume of a pest child is refused by name, and herdr is not asked', async (t) => {
  const space = await room(t);
  const { child } = await spawnChild(space.client, readParent(space.parentId)!, { kind: 'pest', name: 'stay', prompt: 'do it', cwd: space.cwd });
  await assert.rejects(restartChild(space.client, space.parentId, child.id), /stay cannot be restarted: it is a pest child/);
  await assert.rejects(spawnResume(async () => space.client, space.parentId, { target: child.id }), /stay cannot be resumed: it is a pest child/);
  assert.deepEqual(herdrActs(space.fake), []);
});
