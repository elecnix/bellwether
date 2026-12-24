// Tier 2: an adopted session reports to the parent that adopted it (issue
// #142). A session Bellwether did not start can still hold a Bellwether
// adapter: a pi extension from pi's settings, or a Claude Code server from a
// plugin or a user-level entry. That adapter said hello with its pane and no
// child id, so the daemon offered it no parent_report. Once a parent adopts
// the pane, the daemon offers the tool over the connection the adapter
// already holds, and routes the report by the pane. A session with no
// adapter has nothing to offer it to, and the adoption says so.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import type { ChildMessage, ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { startFakeHerdr, type FakeHerdr, typedBody } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { isolate } from '../fixtures/isolated.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const channelServer = path.join(here, '..', '..', 'bin', 'bellwether-mcp.js');
const CLI = path.join(here, '..', '..', 'src', 'cli.ts');

const CLAUDE_PANE = 'w1:p7';
const CLAUDE_SESSION = '3f1c2a9e-0000-4000-8000-00000000c1a0';
const PI_PANE = 'w1:p8';
const PI_SESSION = '01a2b3c4-0000-7000-8000-0000000000p1';
const BARE_PANE = 'w1:p9';
const BARE_PI_PANE = 'w1:pB';
const BARE_PI_SESSION = '/sessions/--work--/2026-11-27T00-00-00-000Z_01a2b3c4-0000-7000-8000-00000000bare.jsonl';
const CODEX_PANE = 'w1:pA';

interface Room {
  root: string;
  home: string;
  socketPath: string;
  fake: FakeHerdr;
  world: FakeWorld;
  parentId: string;
  parent: DaemonClient;
  events: OutboxEntry[];
}

/** A daemon on a fake herdr with three hand-started agents, and a parent session that has adopted none of them yet. */
async function room(t: test.TestContext): Promise<Room> {
  const { root, home } = isolate(t, 'bellwether-adopted-');
  const world = fakeWorld('w1');
  world.add({ pane_id: CLAUDE_PANE, agent: 'claude', agent_status: 'idle', name: 'hand-claude', screen: CLAUDE_EMPTY, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: CLAUDE_SESSION } });
  world.add({ pane_id: PI_PANE, agent: 'pi', agent_status: 'idle', name: 'hand-pi', screen: CLAUDE_EMPTY, agent_session: { agent: 'pi', kind: 'path', source: 'herdr:pi', value: `/sessions/--work--/2026-11-27T00-00-00-000Z_${PI_SESSION}.jsonl` } });
  world.add({ pane_id: BARE_PANE, agent: 'claude', agent_status: 'idle', name: 'bare-claude', screen: CLAUDE_EMPTY, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'no-adapter-session' } });
  world.add({ pane_id: BARE_PI_PANE, agent: 'pi', agent_status: 'idle', name: 'bare-pi', screen: CLAUDE_EMPTY, agent_session: { agent: 'pi', kind: 'path', source: 'herdr:pi', value: BARE_PI_SESSION } });
  world.add({ pane_id: CODEX_PANE, agent: 'codex', agent_status: 'idle', name: 'hand-codex', screen: CLAUDE_EMPTY });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  const session = `parent-${path.basename(root)}`;
  const parentId = saveParent(emptyParent('claude-code', session, root, { paneId: 'w1:p0', workspaceId: 'w1' })).id;
  const parent = await DaemonClient.connect({ harness: 'claude-code', session, cwd: root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: fake.socketPath }, { socketPath, home, spawn: false });
  const events: OutboxEntry[] = [];
  parent.onEvents((entries) => events.push(...entries));
  t.after(async () => {
    await parent.close();
    await daemon.close();
    await fake.stop();
  });
  return { root, home, socketPath, fake, world, parentId, parent, events };
}

async function until<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The Claude Code server a plugin or a user-level entry loads in a session Bellwether did not start: no --child, no BELLWETHER_PARENT. */
async function handStartedClaude(t: test.TestContext, space: Room, session: string): Promise<{ client: Client; changed: string[] }> {
  const changed: string[] = [];
  const client = new Client({ name: 'claude-code', version: '0.0.0' }, { capabilities: {} });
  client.fallbackNotificationHandler = async (notification: { method: string }): Promise<void> => {
    changed.push(notification.method);
  };
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    HOME: space.root,
    BELLWETHER_HOME: space.home,
    BELLWETHER_DAEMON_SOCKET: space.socketPath,
    CLAUDE_CONFIG_DIR: process.env['CLAUDE_CONFIG_DIR'] as string,
    CLAUDE_CODE_SESSION_ID: session,
    CLAUDE_PROJECT_DIR: space.root,
    HERDR_SOCKET_PATH: space.fake.socketPath,
    HERDR_PANE_ID: CLAUDE_PANE,
  };
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [channelServer], env, stderr: 'pipe' }));
  t.after(() => client.close());
  return { client, changed };
}

interface HandPi {
  tools: Map<string, PiTool>;
  sent: { content: string; details: unknown; options: unknown }[];
  fire: (event: string, payload: unknown) => Promise<void>;
  ctx: unknown;
}

interface PiTool {
  execute: (id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown) => Promise<{ content: { text: string }[] }>;
}

/** The pi extension that pi's own settings load in a session Bellwether did not start: no BELLWETHER_CHILD, no BELLWETHER_PARENT. */
async function handStartedPi(t: test.TestContext, space: Room, session = PI_SESSION): Promise<HandPi> {
  const tools = new Map<string, PiTool>();
  const sent: HandPi['sent'] = [];
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: (tool: PiTool & { name: string }) => tools.set(tool.name, tool),
    sendMessage: (message: { content: string; details?: unknown }, options?: unknown) => sent.push({ content: message.content, details: message.details, options }),
  };
  const saved = { pane: process.env['HERDR_PANE_ID'], home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['HERDR_PANE_ID'] = PI_PANE;
  process.env['BELLWETHER_HOME'] = space.home;
  process.env['BELLWETHER_DAEMON_SOCKET'] = space.socketPath;
  t.after(() => {
    process.env['HERDR_PANE_ID'] = saved.pane;
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  const { default: bellwether } = (await import('../../src/integrations/pi/extension.ts')) as { default: (pi: unknown) => void };
  bellwether(pi);
  const ctx = { isIdle: () => true, sessionManager: { getSessionId: () => session, getCwd: () => space.root, getEntries: () => [] } };
  const fire = async (event: string, payload: unknown): Promise<void> => {
    for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
  };
  await fire('session_start', {});
  t.after(() => fire('session_shutdown', {}));
  return { tools, sent, fire, ctx };
}

/** What herdr typed into a pane: every agent.prompt it took for it. */
function typed(fake: FakeHerdr, paneId: string): string[] {
  return fake.requests.filter((request) => request.method === 'agent.prompt' && request.params['target'] === paneId).map((request) => typedBody(request.params['text']));
}

function messagesOf(space: Room, name: string): ChildMessage[] {
  return readParent(space.parentId)?.children.find((child) => child.name === name)?.messages ?? [];
}

async function toolNames(client: Client): Promise<string[]> {
  return (await client.listTools()).tools.map((tool) => tool.name);
}

test('an adopted Claude Code session whose Bellwether server is already connected gains parent_report, and its report reaches the adopter', async (t) => {
  const space = await room(t);
  const { client, changed } = await handStartedClaude(t, space, CLAUDE_SESSION);
  assert.ok(!(await toolNames(client)).includes('parent_report'), 'before the adoption, the session reports to nobody');

  const reply = await space.parent.tool('agent_adopt', { target: CLAUDE_PANE, name: 'first-mate' });
  assert.match(reply, /Its session holds a Bellwether server or extension, connected to this machine's daemon, which now offers it parent_report: a report from it reaches this session\./, reply);
  assert.doesNotMatch(reply, /cannot call parent_report/);

  await until('the server to hear the tool list changed', () => changed.includes('notifications/tools/list_changed'));
  assert.ok((await toolNames(client)).includes('parent_report'), 'Claude Code asks again, and the list has parent_report');

  const result = (await client.callTool({ name: 'parent_report', arguments: { status: 'done', text: 'Rebased and pushed.' } })) as { content: { text: string }[]; isError?: boolean };
  assert.ok(!result.isError, JSON.stringify(result));
  assert.match(result.content[0]?.text ?? '', /Reported done to .*, as first-mate\./);
  const report = await until('the report event at the adopter', () => space.events.find((entry) => entry.event === 'report'));
  assert.equal(report.paneId, CLAUDE_PANE);
  assert.match(report.text, /first-mate \(w1:p7\) reported done, sent through the parent_report tool:\nRebased and pushed\./);
});

/** Run `bellwether report` as a child's shell would, against the room's daemon. */
async function shellReport(space: Room, childId: string, text: string): Promise<void> {
  const command = await new Promise<{ code: number; stderr: string }>((resolve) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'report', '--child', childId, '--status', 'done', '--text', text], {
      env: { ...process.env, BELLWETHER_HOME: space.home, BELLWETHER_DAEMON_SOCKET: space.socketPath },
      encoding: 'utf8',
    }, (error, _stdout, stderr) => resolve({ code: error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0, stderr }));
  });
  assert.equal(command.code, 0, command.stderr);
}

test('a report through parent_report and one with the same text from the shell differ in the event and on the record, and the shell one says its session offers the tool (issue #193)', async (t) => {
  const space = await room(t);
  const { client, changed } = await handStartedClaude(t, space, CLAUDE_SESSION);
  await space.parent.tool('agent_adopt', { target: CLAUDE_PANE, name: 'first-mate' });
  await until('the server to hear the tool list changed', () => changed.includes('notifications/tools/list_changed'), 20_000);
  const child = readParent(space.parentId)?.children.find((entry) => entry.name === 'first-mate');
  assert.ok(child);
  const text = 'The check passed.';

  const result = (await client.callTool({ name: 'parent_report', arguments: { status: 'done', text } })) as { content: { text: string }[]; isError?: boolean };
  assert.ok(!result.isError, JSON.stringify(result));
  const tool = await until('the report event from the tool', () => space.events.find((entry) => entry.event === 'report'));
  assert.equal(tool.via, 'tool');
  assert.equal(tool.text, `first-mate (${CLAUDE_PANE}) reported done, sent through the parent_report tool:\n${text}`);
  const afterTool = readParent(space.parentId)?.children.find((entry) => entry.id === child.id)?.lastReport;
  assert.equal(afterTool?.via, 'tool');
  assert.equal(afterTool?.toolOffered, undefined);

  await shellReport(space, child.id, text);
  const shell = await until('the report event from the shell', () => space.events.find((entry) => entry.event === 'report' && entry.via === 'shell'));
  // The session's server is connected and offers parent_report, so the shell did not stand in for a missing tool.
  assert.equal(shell.text, `first-mate (${CLAUDE_PANE}) reported done, sent from the shell, although its session offers parent_report:\n${text}`);
  const afterShell = readParent(space.parentId)?.children.find((entry) => entry.id === child.id)?.lastReport;
  assert.equal(afterShell?.via, 'shell');
  assert.equal(afterShell?.toolOffered, true);
  assert.equal(afterShell?.text, text);
  const listed = await space.parent.tool('agent_list', {});
  assert.match(listed, /Last reports:\nfirst-mate: done at \S+, sent from the shell, although its session offers parent_report\./);
});

test('a shell report from a session with no Bellwether adapter says no connected session offers parent_report, and the record keeps it (issue #193)', async (t) => {
  const space = await room(t);
  await space.parent.tool('agent_adopt', { target: BARE_PANE, name: 'bare' });
  const child = readParent(space.parentId)?.children.find((entry) => entry.name === 'bare');
  assert.ok(child);

  await shellReport(space, child.id, 'The check passed.');
  const shell = await until('the report event from the shell', () => space.events.find((entry) => entry.event === 'report'));
  assert.equal(shell.via, 'shell');
  assert.equal(shell.text, `bare (${BARE_PANE}) reported done, sent from the shell, because no session of this child that offers parent_report is connected:\nThe check passed.`);
  const saved = readParent(space.parentId)?.children.find((entry) => entry.id === child.id)?.lastReport;
  assert.equal(saved?.via, 'shell');
  assert.equal(saved?.toolOffered, false);
});

/**
 * The Claude Code server as an interactive Claude Code starts it with the
 * Bellwether channel: under a process whose command line carries the channel
 * flag, and before a resume chooses the session, so CLAUDE_CODE_SESSION_ID
 * names the fresh one. The wrapper stands in for Claude Code, so it is the
 * server's parent process, and its pid names its sessions file.
 */
async function channelClaude(t: test.TestContext, space: Room, startedAs: string): Promise<{ client: Client; changed: string[]; notes: { method: string; params: unknown }[]; sessionsFile: string }> {
  const changed: string[] = [];
  const notes: { method: string; params: unknown }[] = [];
  const client = new Client({ name: 'claude-code', version: '0.0.0' }, { capabilities: {} });
  client.fallbackNotificationHandler = async (notification: { method: string; params?: unknown }): Promise<void> => {
    changed.push(notification.method);
    notes.push({ method: notification.method, params: notification.params });
  };
  const config = process.env['CLAUDE_CONFIG_DIR'] as string;
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    HOME: space.root,
    BELLWETHER_HOME: space.home,
    BELLWETHER_DAEMON_SOCKET: space.socketPath,
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_SESSION_ID: startedAs,
    CLAUDE_PROJECT_DIR: space.root,
    HERDR_SOCKET_PATH: space.fake.socketPath,
    HERDR_PANE_ID: CLAUDE_PANE,
    BW_CHANNEL: channelServer,
  };
  const wrapper = "const c=require('node:child_process').spawn(process.execPath,[process.env.BW_CHANNEL],{stdio:'inherit'});c.on('exit',(code)=>process.exit(code??0));process.on('SIGTERM',()=>c.kill('SIGTERM'));";
  const launcher = path.join(space.root, 'claude-launcher.cjs');
  fs.writeFileSync(launcher, wrapper);
  const transport = new StdioClientTransport({ command: process.execPath, args: [launcher, '--dangerously-load-development-channels', 'plugin:bellwether@elecnix-plugins'], env, stderr: 'pipe' });
  await client.connect(transport);
  t.after(() => client.close());
  const sessionsFile = path.join(config, 'sessions', `${transport.pid}.json`);
  t.after(() => fs.rmSync(sessionsFile, { force: true }));
  return { client, changed, notes, sessionsFile };
}

test('a Claude Code session that started with the Bellwether channel and resumed the adopted session gains parent_report and takes a message in its session, with nothing typed (issue #184)', async (t) => {
  const space = await room(t);
  const { client, changed, notes, sessionsFile } = await channelClaude(t, space, 'fresh-at-start-0002');
  await space.parent.tool('agent_adopt', { target: CLAUDE_PANE, name: 'first-mate' });
  assert.ok(!(await toolNames(client)).includes('parent_report'), 'the server still names the session Claude Code started under, which is not the adopted one');

  // The person picks the adopted session in the resume picker, and Claude Code rewrites its sessions file.
  fs.mkdirSync(path.dirname(sessionsFile), { recursive: true });
  fs.writeFileSync(sessionsFile, JSON.stringify({ pid: 1, sessionId: CLAUDE_SESSION, kind: 'interactive' }));
  await until('the server to hear the tool list changed', () => changed.includes('notifications/tools/list_changed'));
  await until('parent_report in the tool list', async () => (await toolNames(client)).includes('parent_report'));

  const reply = await space.parent.tool('agent_send', { child: 'first-mate', text: 'Stop after this commit.' });
  assert.match(reply, /^Delivered to first-mate's session as message m-[0-9a-f]{8}, through its Bellwether channel; nothing was typed into its pane\./, reply);
  const note = await until('the message as a channel notification', () => notes.find((entry) => entry.method === 'notifications/claude/channel' && JSON.stringify(entry.params).includes('Stop after this commit.')));
  assert.match(JSON.stringify(note.params), /parent-message/);
  assert.deepEqual(typed(space.fake, CLAUDE_PANE), []);
  assert.deepEqual(messagesOf(space, 'first-mate').map((message) => [message.path, message.via]), [['session', 'claude-channel']]);
});

test('an adopted pi session registers parent_report from the extension it already loaded, and its report reaches the adopter', async (t) => {
  const space = await room(t);
  const pi = await handStartedPi(t, space);
  assert.ok(pi.tools.has('agent_spawn') && !pi.tools.has('parent_report'));

  const reply = await space.parent.tool('agent_adopt', { target: PI_PANE });
  assert.match(reply, /now offers it parent_report/, reply);
  const report = await until('pi to register parent_report', () => pi.tools.get('parent_report'));
  const result = await report.execute('call-1', { status: 'progress', text: 'Halfway through the migration.' }, undefined, undefined, pi.ctx);
  assert.match(result.content[0]?.text ?? '', /Reported progress to .*, as hand-pi\./);
  const event = await until('the report event at the adopter', () => space.events.find((entry) => entry.event === 'report'));
  assert.equal(event.paneId, PI_PANE);
});

test('a session in an adopted pane whose harness session differs from the adopted one is offered nothing, because herdr reused the pane', async (t) => {
  const space = await room(t);
  const { client } = await handStartedClaude(t, space, 'some-later-session');
  const reply = await space.parent.tool('agent_adopt', { target: CLAUDE_PANE });
  assert.match(reply, /holds no Bellwether server or extension connected to this machine's daemon/, reply);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(!(await toolNames(client)).includes('parent_report'));
});

test('adopting a session with no Bellwether adapter says what the parent gets, keeps no adapter on the record, and drops it when an adapter appears (issues #149, #168)', async (t) => {
  const space = await room(t);
  const reply = await space.parent.tool('agent_adopt', { target: BARE_PANE });
  assert.match(reply, /Its session holds no Bellwether server or extension connected to this machine's daemon, so it cannot call parent_report while this run of its harness lasts: a harness loads a Bellwether server or extension only at its start\. Its status changes still start your turns, and agent_send types into its pane\./, reply);
  const adopted = readParent(space.parentId)?.children.find((entry) => entry.paneId === BARE_PANE);
  assert.ok(adopted?.noAdapter, 'the record says the child has no adapter');
  assert.match(adopted.noAdapter.reason, /its session holds no Bellwether server or extension connected to this machine's daemon/);
  assert.match(await space.parent.tool('agent_list', {}), /no adapter/);

  // A Bellwether server from a plugin or a user-level entry now says hello from the pane: the record no longer says the child has none.
  const adapter = await DaemonClient.connect({ harness: 'claude-code', session: 'no-adapter-session', cwd: space.root, host: os.hostname(), paneId: BARE_PANE, depth: 1, accepts: ['tools'], herdrSocket: space.fake.socketPath }, { socketPath: space.socketPath, home: space.home, spawn: false });
  t.after(() => adapter.close());
  await until('the record to drop noAdapter', () => (readParent(space.parentId)?.children.find((entry) => entry.paneId === BARE_PANE)?.noAdapter ? undefined : true));
  assert.doesNotMatch(await space.parent.tool('agent_list', {}), /no adapter/);
});

test('adopting a harness whose session can hold no Bellwether adapter is refused before any record (issue #149)', async (t) => {
  const space = await room(t);
  await assert.rejects(space.parent.tool('agent_adopt', { target: CODEX_PANE }), /runs codex, and its session cannot hold a Bellwether adapter unless Bellwether starts it: Codex takes its Bellwether server from the `-c` override a spawn writes on the launch line.*Adopting it would make a child that cannot answer, so this session adopted nothing\./);
  assert.deepEqual(readParent(space.parentId)?.children, []);
  assert.match(await space.parent.tool('agent_list', {}), /No children yet/);
});

test('a Claude Code server that connects after its pane was adopted tells its client the tool list changed', async (t) => {
  const space = await room(t);
  // The adoption lands before the server's hello, so the daemon's reply already carries parent_report
  // and there is nothing to push. The server answered no list yet, and only it can tell the client.
  const reply = await space.parent.tool('agent_adopt', { target: CLAUDE_PANE, name: 'first-mate' });
  assert.match(reply, /holds no Bellwether server or extension connected/, reply);
  const { client, changed } = await handStartedClaude(t, space, CLAUDE_SESSION);
  await until('the server to hear the tool list changed', () => changed.includes('notifications/tools/list_changed'), 20_000);
  assert.ok((await toolNames(client)).includes('parent_report'), 'the list the client asks for has parent_report');
});

test('an adopted session whose adapter predates the tool push is told apart, and gains parent_report at its next hello', async (t) => {
  const space = await room(t);
  // A 0.1.6 adapter: it says hello with its pane and accepts no tool list.
  const hello = { harness: 'claude-code' as const, session: CLAUDE_SESSION, cwd: space.root, host: os.hostname(), paneId: CLAUDE_PANE, depth: 0, herdrSocket: space.fake.socketPath };
  const older = await DaemonClient.connect(hello, { socketPath: space.socketPath, home: space.home, spawn: false });
  const reply = await space.parent.tool('agent_adopt', { target: CLAUDE_PANE });
  assert.match(reply, /from a release before 0\.1\.7, which takes no new tool list while it runs\. It gains parent_report the next time it connects to the daemon/, reply);
  assert.ok(!older.tools().some((tool) => tool.name === 'parent_report'), 'nothing was pushed to an adapter that did not ask');
  await older.close();
  const again = await DaemonClient.connect(hello, { socketPath: space.socketPath, home: space.home, spawn: false });
  t.after(() => again.close());
  assert.ok(again.tools().some((tool) => tool.name === 'parent_report'), 'the hello of its next connection carries parent_report');
});

// Issue #168: the adoption gave a session parent_report and its reports
// arrived, while a message to it was typed into its pane with a reason that
// blamed an extension that was running. The daemon found a session to message
// by the child id in its hello, and a session Bellwether did not start has none.

test('a message to an adopted pi session enters the session through the extension it already loaded, nothing is typed, and message_end marks it read', async (t) => {
  const space = await room(t);
  const pi = await handStartedPi(t, space);
  const adopted = await space.parent.tool('agent_adopt', { target: PI_PANE });
  assert.match(adopted, /now offers it parent_report: a report from it reaches this session, and a message from agent_send enters its session\./, adopted);

  const reply = await space.parent.tool('agent_send', { child: 'hand-pi', text: 'Rebase onto main before you push.' });
  const id = /^Delivered to hand-pi's session as message (m-[0-9a-f]{8}), through its Bellwether pi extension; nothing was typed into its pane\./.exec(reply)?.[1];
  assert.ok(id, reply);
  const message = await until('the steered message', () => pi.sent.find((entry) => (entry.details as { message?: string } | undefined)?.message === id));
  assert.deepEqual(message.options, { triggerTurn: true, deliverAs: 'steer' });
  assert.match(message.content, /Rebase onto main before you push\.$/);
  assert.deepEqual(typed(space.fake, PI_PANE), [], 'nothing typed into the pane of an adopted session whose extension took the message');
  assert.equal(messagesOf(space, 'hand-pi')[0]?.path, 'session');

  await pi.fire('message_end', { message: { role: 'custom', customType: 'bellwether-message', details: { message: id } } });
  await until('the read on the record', () => messagesOf(space, 'hand-pi').find((entry) => entry.id === id && entry.readAt));
});

test('an adopted pi session whose extension predates messages to adopted sessions keeps the keystrokes, and both replies name that case', async (t) => {
  const space = await room(t);
  // A 0.1.7 pi extension: it takes a new tool list, and messages only in a child Bellwether started.
  const older = await DaemonClient.connect({ harness: 'pi', session: PI_SESSION, cwd: space.root, host: os.hostname(), paneId: PI_PANE, depth: 0, herdrSocket: space.fake.socketPath, accepts: ['tools'] }, { socketPath: space.socketPath, home: space.home, spawn: false });
  t.after(() => older.close());
  const adopted = await space.parent.tool('agent_adopt', { target: PI_PANE });
  assert.match(adopted, /now offers it parent_report: a report from it reaches this session\. Its Bellwether extension predates 0\.1\.8 and takes no message in a session Bellwether did not start, so agent_send types into its pane until pi starts again with 0\.1\.8 or later\./, adopted);

  const reply = await space.parent.tool('agent_send', { child: 'hand-pi', text: 'Are you there?' });
  assert.match(reply, /^Prompted hand-pi: herdr typed message m-[0-9a-f]{8} into its pane, because hand-pi is an adopted session whose Bellwether extension predates 0\.1\.8 and takes no message in a session Bellwether did not start\./, reply);
  assert.doesNotMatch(reply, /has not started its Bellwether extension yet/);
  assert.deepEqual(typed(space.fake, PI_PANE), ['Are you there?']);
  assert.equal(messagesOf(space, 'hand-pi')[0]?.path, 'keystrokes');
});

test('an adopted Claude Code session whose Bellwether server is a tool server, not a channel, keeps the keystrokes, and the send names the channel flag its command line did not carry', async (t) => {
  const space = await room(t);
  await handStartedClaude(t, space, CLAUDE_SESSION);
  const adopted = await space.parent.tool('agent_adopt', { target: CLAUDE_PANE, name: 'first-mate' });
  assert.match(adopted, /a report from it reaches this session\. Its Bellwether server takes no message from this daemon, so agent_send types into its pane and the reply names why\./, adopted);

  const reply = await space.parent.tool('agent_send', { child: 'first-mate', text: 'Stop after this commit.' });
  assert.match(reply, /^Prompted first-mate: herdr typed message m-[0-9a-f]{8} into its pane, because first-mate is an adopted session whose Bellwether server takes no messages: its command line named no channel that loads Bellwether, so Claude Code puts no server's message in the session; start it with --dangerously-load-development-channels=plugin:bellwether@elecnix-plugins or =server:bellwether\. The session loaded Bellwether adapter \d+\.\d+\.\d+/, reply);
  assert.doesNotMatch(reply, /or its server predates/, 'a reader is not sent to check two causes at once');
  assert.deepEqual(typed(space.fake, CLAUDE_PANE), ['Stop after this commit.']);
});

// Issue #308: the sentence blamed two causes, and on the machine that reported it
// both were wrong. The session's command line named the plugin, and its server was
// current; its adapter was 0.1.8, and a Claude Code adapter carries channel messages
// only from 0.1.9 on.
test('an adopted Claude Code session whose adapter predates channel messages names that adapter, the flag it cannot report, and the release that carries them', async (t) => {
  const space = await room(t);
  // A 0.1.8 server: it says hello with its pane and its tools, and its hello has no channel field.
  const older = await DaemonClient.connect({ harness: 'claude-code', session: CLAUDE_SESSION, cwd: space.root, host: os.hostname(), paneId: CLAUDE_PANE, depth: 0, herdrSocket: space.fake.socketPath, accepts: ['tools'] }, { socketPath: space.socketPath, home: space.home, spawn: false, identity: { version: '0.1.8', protocol: 4 } });
  t.after(() => older.close());
  await space.parent.tool('agent_adopt', { target: CLAUDE_PANE, name: 'first-mate' });

  const reply = await space.parent.tool('agent_send', { child: 'first-mate', text: 'Stop after this commit.' });
  assert.match(reply, /the session loaded Bellwether adapter 0\.1\.8, and a Claude Code adapter carries channel messages only from 0\.1\.9 on; its adapter does not report the channel flag its command line carried, so restart the session with a resume so it loads \d+\.\d+\.\d+/, reply);
  assert.doesNotMatch(reply, /no channel flag on this session's command line names Bellwether/, 'the command line is not blamed when the adapter is the cause');
  assert.deepEqual(typed(space.fake, CLAUDE_PANE), ['Stop after this commit.']);
});

test('an adopted Claude Code session that reports a current adapter and the channel flag it named is not blamed for a missing flag', async (t) => {
  const space = await room(t);
  // A current adapter whose hello names the plugin channel, and which takes no message from this daemon.
  const current = await DaemonClient.connect({ harness: 'claude-code', session: CLAUDE_SESSION, cwd: space.root, host: os.hostname(), paneId: CLAUDE_PANE, depth: 0, herdrSocket: space.fake.socketPath, accepts: ['tools'], channel: 'plugin:bellwether@elecnix-plugins' }, { socketPath: space.socketPath, home: space.home, spawn: false });
  t.after(() => current.close());
  await space.parent.tool('agent_adopt', { target: CLAUDE_PANE, name: 'first-mate' });

  const reply = await space.parent.tool('agent_send', { child: 'first-mate', text: 'Stop after this commit.' });
  assert.match(reply, /its command line named `?plugin:bellwether@elecnix-plugins`?/, reply);
  assert.match(reply, /(it loaded|the session loaded) Bellwether adapter \d+\.\d+\.\d+( \(build [^)]+\))?, which carries channel messages/, reply);
  assert.doesNotMatch(reply, /names no channel that loads Bellwether|predates/, 'a flag the session reported is never reported missing');
  assert.deepEqual(typed(space.fake, CLAUDE_PANE), ['Stop after this commit.']);
});

test('a message to an adopted session with no Bellwether adapter is typed, and the reason says the session has none', async (t) => {
  const space = await room(t);
  await space.parent.tool('agent_adopt', { target: BARE_PANE });
  const reply = await space.parent.tool('agent_send', { child: 'bare-claude', text: 'Status?' });
  assert.match(reply, /^Prompted bare-claude: herdr typed message m-[0-9a-f]{8} into its pane, because bare-claude is an adopted session with no Bellwether server or extension connected to this machine's daemon, so nothing in it can take a message\./, reply);
  assert.deepEqual(typed(space.fake, BARE_PANE), ['Status?']);
});

// Issue #529: a person quits a session and starts the same one again by hand
// in its own pane, so the adoption still holds. Claude Code's and pi's herdr
// integrations report the session only after herdr reports the agent, and
// comeBack gave up on an agent that named no session yet, leaving the record
// exited and the new adapter's hello tied to nothing.

/** The person quits the harness: herdr releases the agent, and the adopted record waits in its open pane. */
async function quitInPane(space: Room, paneId: string, pi: HandPi): Promise<void> {
  await pi.fire('session_shutdown', {});
  noSessionInPane(space, paneId);
  space.fake.send({ event: 'pane_agent_detected', data: { pane_id: paneId, workspace_id: 'w1', released: true } });
  await until('the adopted record to wait for its session', () => {
    const child = readParent(space.parentId)?.children.find((entry) => entry.paneId === paneId);
    return child?.awaitsResume !== undefined && child?.exitedAt !== undefined;
  });
}

/** The pane's harness is gone from herdr's view, as it is between a quit and a resume. */
function noSessionInPane(space: Room, paneId: string): void {
  const pane = space.world.panes.get(paneId);
  assert.ok(pane, `pane ${paneId}`);
  delete pane.agent;
  delete pane.agent_session;
  pane.agent_status = 'unknown';
}

/** The same session runs in the pane again, and only herdr's detection has arrived: it names no session yet. */
function resumedInPane(space: Room, paneId: string): void {
  const pane = space.world.panes.get(paneId);
  assert.ok(pane, `pane ${paneId}`);
  pane.agent = 'pi';
  pane.agent_status = 'idle';
  delete pane.agent_session;
  space.fake.send({ event: 'pane_agent_detected', data: { pane_id: paneId, workspace_id: 'w1', agent: 'pi', final_status: 'idle' } });
}

/** A room whose adopted pi session quit in its pane, and that record, which waits there for it. */
async function adoptedThenQuit(t: test.TestContext): Promise<{ space: Room; waited: ChildRecord }> {
  const space = await room(t);
  const first = await handStartedPi(t, space);
  await space.parent.tool('agent_adopt', { target: PI_PANE });
  await until('the watcher to subscribe to the pane', () => space.fake.requests.some((request) => request.method === 'events.subscribe' && JSON.stringify(request.params).includes(PI_PANE)));
  await quitInPane(space, PI_PANE, first);
  return { space, waited: adoptedIn(space, PI_PANE) };
}

test('an adopted session a person resumes in its own pane takes a message through its new adapter, with no second adoption (issue #529)', async (t) => {
  const { space, waited } = await adoptedThenQuit(t);
  // The person starts the same session again by hand in the pane. Its extension
  // says hello, and herdr's detection of the new agent names no session yet.
  resumedInPane(space, PI_PANE);
  const resumed = await handStartedPi(t, space);

  const reply = await space.parent.tool('agent_send', { child: waited.name, text: 'Rebase onto main before you push.' });
  const id = /^Delivered to .*'s session as message (m-[0-9a-f]{8}), through its Bellwether pi extension; nothing was typed into its pane\./.exec(reply)?.[1];
  assert.ok(id, reply);
  assert.deepEqual(typed(space.fake, PI_PANE), [], 'nothing is typed into the pane of a session whose new extension took the message');
  assert.ok(await until('the steered message in the resumed session', () => resumed.sent.find((entry) => (entry.details as { message?: string } | undefined)?.message === id)));
  const back = readParent(space.parentId)?.children.filter((entry) => entry.paneId === PI_PANE) ?? [];
  assert.deepEqual(back.map((entry) => entry.id), [waited.id], 'the same child, in the same pane, and no second record');
  assert.equal(back[0]?.exitedAt, undefined, 'the record shows the child runs again');
});

test('a hello from the same pane with another session leaves the exited record as it was (issue #529)', async (t) => {
  const { space, waited } = await adoptedThenQuit(t);
  resumedInPane(space, PI_PANE);
  const other = await handStartedPi(t, space, '01a2b3c4-0000-7000-8000-00000000ffee');
  await new Promise((resolve) => setTimeout(resolve, 200));

  const after = adoptedIn(space, PI_PANE);
  assert.equal(after.id, waited.id, 'the pane still names one child');
  assert.equal(after.exitedAt, waited.exitedAt, 'another session in the pane does not bring the child back');
  assert.equal(after.awaitsResume, waited.awaitsResume, 'it still waits for its own session');
  assert.ok(!other.tools.has('parent_report'), 'the other session is offered nothing of this child');
});

test('an adapter that says hello from the pane before herdr reports its agent brings the adopted child back too (issue #529)', async (t) => {
  const { space, waited } = await adoptedThenQuit(t);
  noSessionInPane(space, PI_PANE);
  await handStartedPi(t, space);

  assert.ok(await until('the child to run again', () => readParent(space.parentId)?.children.find((entry) => entry.id === waited.id && entry.exitedAt === undefined)));
  const reply = await space.parent.tool('agent_send', { child: waited.name, text: 'Status?' });
  assert.match(reply, /^Delivered to .*'s session as message m-[0-9a-f]{8}, through its Bellwether pi extension/, reply);
});

// Issue #149: what the parent can do for a session that holds no adapter. It
// cannot gain one while it runs, so the reply gives the shell report it can
// send now, and the two starts that give it one once its harness quits.

/** The adopted child in a pane, from the parent's registry. */
function adoptedIn(space: Room, paneId: string): ChildRecord {
  const child = readParent(space.parentId)?.children.find((entry) => entry.paneId === paneId);
  assert.ok(child, `a child in pane ${paneId}`);
  return child;
}

test('adopting a Claude Code session with no Bellwether adapter gives the parent its shell report and the starts that load one, and the start line in its pane gains parent_report (issue #149)', async (t) => {
  const space = await room(t);
  const reply = await space.parent.tool('agent_adopt', { target: BARE_PANE, name: 'bare' });
  const child = adoptedIn(space, BARE_PANE);
  const config = path.join(space.home, 'adopted', 'claude-mcp.json');
  const line = `claude --resume no-adapter-session --mcp-config=${config} --dangerously-load-development-channels=server:bellwether`;
  assert.ok(reply.includes(`Until then it can report from its shell, with Bellwether's command on its PATH: \`bellwether report --child ${child.id} --status done --text "<what it did>"\`. Ask it to report through agent_send.`), reply);
  assert.ok(reply.includes(`Its next start gives it an adapter. Once the person quits its harness, agent_spawn with resume: "bare" starts the same session in a tab Bellwether opens, under child id ${child.id}. Or the person starts it again in pane ${BARE_PANE} with \`${line}\`, and it stays there as this child, with parent_report.`), reply);
  assert.equal(child.noAdapter?.nextStart?.line, line, 'the record keeps the line, so agent_list can give it after the reply is gone');

  // The line names a file Bellwether wrote for it: the channel server with no child id, which answers for the pane it runs in.
  assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  const server = (JSON.parse(fs.readFileSync(config, 'utf8')) as { mcpServers: Record<string, { command: string; args: string[] }> }).mcpServers['bellwether'];
  assert.ok(server, 'the server the channel flag names');
  assert.ok(!server.args.includes('--child'), 'a session Bellwether did not start answers for its pane, not for a child id');

  const listed = await space.parent.tool('agent_list', {});
  assert.ok(listed.includes(`Adopted without a Bellwether adapter:\nbare: reports from its shell with \`bellwether report --child ${child.id}\`, and gains an adapter at its next start: agent_spawn with resume once its harness quits, or \`${line}\` in pane ${BARE_PANE}.`), listed);

  // The person quits Claude Code and runs the line in the pane: Claude Code starts that server as a channel, under the adopted session.
  const changed: string[] = [];
  const client = new Client({ name: 'claude-code', version: '0.0.0' }, { capabilities: {} });
  client.fallbackNotificationHandler = async (notification: { method: string }): Promise<void> => {
    changed.push(notification.method);
  };
  const launcher = path.join(space.root, 'claude-from-line.cjs');
  fs.writeFileSync(launcher, "const s=JSON.parse(process.env.BW_SERVER);const c=require('node:child_process').spawn(s.command,s.args,{stdio:'inherit'});c.on('exit',(code)=>process.exit(code??0));process.on('SIGTERM',()=>c.kill('SIGTERM'));");
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    HOME: space.root,
    BELLWETHER_HOME: space.home,
    BELLWETHER_DAEMON_SOCKET: space.socketPath,
    CLAUDE_CONFIG_DIR: process.env['CLAUDE_CONFIG_DIR'] as string,
    CLAUDE_CODE_SESSION_ID: 'no-adapter-session',
    CLAUDE_PROJECT_DIR: space.root,
    HERDR_SOCKET_PATH: space.fake.socketPath,
    HERDR_PANE_ID: BARE_PANE,
    BW_SERVER: JSON.stringify(server),
  };
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [launcher, ...line.split(' ').slice(1)], env, stderr: 'pipe' }));
  t.after(() => client.close());
  await until('parent_report in the tool list', async () => (await toolNames(client)).includes('parent_report'));
  await until('the record to drop noAdapter', () => (adoptedIn(space, BARE_PANE).noAdapter ? undefined : true));
  const result = (await client.callTool({ name: 'parent_report', arguments: { status: 'done', text: 'Back with an adapter.' } })) as { content: { text: string }[]; isError?: boolean };
  assert.ok(!result.isError, JSON.stringify(result));
  const report = await until('the report event at the adopter', () => space.events.find((entry) => entry.event === 'report'));
  assert.equal(report.via, 'tool');
  assert.equal(report.childId, child.id);
});

test('adopting a pi session with no Bellwether adapter gives the start line that loads this install\'s extension for the same session (issue #149)', async (t) => {
  const space = await room(t);
  const reply = await space.parent.tool('agent_adopt', { target: BARE_PI_PANE, name: 'bare-pi' });
  const child = adoptedIn(space, BARE_PI_PANE);
  const extension = path.join(here, '..', '..', 'src', 'integrations', 'pi', 'extension.ts');
  const line = `pi --session ${BARE_PI_SESSION} -e ${extension}`;
  assert.equal(child.noAdapter?.nextStart?.line, line);
  assert.ok(reply.includes(`Or the person starts it again in pane ${BARE_PI_PANE} with \`${line}\``), reply);
  assert.ok(fs.existsSync(extension));
});

test('a session herdr reported without its harness session gets no start line, and the reply and the record say why (issue #149)', async (t) => {
  const space = await room(t);
  const world = fakeWorld('w1');
  world.add({ pane_id: 'w1:pC', agent: 'claude', agent_status: 'idle', name: 'no-session', screen: CLAUDE_EMPTY });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  t.after(() => fake.stop());
  const saved = process.env['HERDR_SOCKET_PATH'];
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  t.after(() => {
    process.env['HERDR_SOCKET_PATH'] = saved;
  });
  const parent = await DaemonClient.connect({ harness: 'claude-code', session: `other-${path.basename(space.root)}`, cwd: space.root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: fake.socketPath }, { socketPath: space.socketPath, home: space.home, spawn: false });
  t.after(() => parent.close());
  const reply = await parent.tool('agent_adopt', { target: 'w1:pC' });
  assert.match(reply, /Its next start gives it an adapter\. Once the person quits its harness, agent_spawn with resume: "no-session" starts the same session in a tab Bellwether opens, under child id \S+\. Bellwether has no line for the person to start it in its pane: herdr reported no harness session in pane w1:pC, so no line can name the session to resume\./, reply);
});

test('an adopted session with no adapter that quits its pane leaves an exit event naming the line that starts it there with parent_report (issue #149)', async (t) => {
  const space = await room(t);
  const reply = await space.parent.tool('agent_adopt', { target: BARE_PANE, name: 'bare' });
  const line = /with `(claude [^`]+)`/.exec(reply)?.[1];
  assert.ok(line, reply);

  // The watcher subscribes to the pane before anything can be heard from it.
  await until('the watcher to subscribe to the pane', () => space.fake.requests.some((request) => request.method === 'events.subscribe' && JSON.stringify(request.params).includes(BARE_PANE)));
  // The person quits Claude Code, and herdr releases the agent: the shell holds the pane.
  const pane = space.world.panes.get(BARE_PANE);
  assert.ok(pane);
  delete pane.agent;
  delete pane.agent_session;
  pane.agent_status = 'unknown';
  space.fake.send({ event: 'pane_agent_detected', data: { pane_id: BARE_PANE, workspace_id: 'w1', agent: 'claude', final_status: 'idle', released: true } });

  const event = await until('the exit event', () => space.events.find((entry) => entry.event === 'exited' && entry.childId === adoptedIn(space, BARE_PANE).id));
  assert.ok(event.text.includes(`Bellwether keeps watching pane ${BARE_PANE}, and a resume of the same session there is the same child again. \`${line}\` starts it there with parent_report.`), event.text);
});
