// Tier 2: a parent's message reaches a child's session, not its keyboard. A
// daemon runs in process against the fake herdr, a parent session is a daemon
// client, and each child is the adapter that would run inside it: the real
// Claude Code channel server as a process of its own, the real pi extension
// against a fake pi, or a bare daemon client where a case needs a session
// that misbehaves. herdr records every agent.prompt, so a case knows whether
// anything was typed into a pane, and the child record says which path the
// message took.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import { messageChild, type Inbox, type InboxAnswer } from '../../src/core/send.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';
import type { ChildMessage, ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { DaemonClient, daemonSessions } from '../../src/daemon/client.ts';
import type { InboxMessage, ParentHello } from '../../src/daemon/protocol.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { startFakeHerdr, type FakeHerdr, typedBody } from '../fixtures/fake-herdr.ts';
import { CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const channelServer = path.join(here, '..', '..', 'bin', 'bellwether-mcp.js');

interface Room {
  root: string;
  home: string;
  socketPath: string;
  world: FakeWorld;
  fake: FakeHerdr;
  parentId: string;
  parent: DaemonClient;
  events: OutboxEntry[];
}

interface Kid {
  id: string;
  name: string;
  kind: string;
  harness: string;
  pane: string;
  status?: 'idle' | 'working' | 'blocked';
}

function record(kid: Kid): ChildRecord {
  const at = new Date().toISOString();
  return { id: kid.id, name: kid.name, kind: kid.kind, harness: kid.harness, paneId: kid.pane, host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: kid.status ?? 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1 };
}

/** A daemon, a fake herdr with each child's pane, and a parent session whose registry lists the children. */
async function room(t: test.TestContext, kids: Kid[], options: { messageAckMs?: number; prompt?: () => { error: { code: string; message: string } } } = {}): Promise<Room> {
  const { messageAckMs, prompt } = options;
  const { root, home } = isolate(t, 'bellwether-message-');
  const world = fakeWorld('w1');
  // A detected harness at rest draws its prompt, so the pane fallback has a box to read (issue #821).
  for (const kid of kids) world.add({ pane_id: kid.pane, agent: kid.kind, agent_status: kid.status ?? 'idle', name: kid.name, screen: CLAUDE_EMPTY });
  // herdr refuses a prompt to an agent on a dialog, as the live server does.
  const fake = await startFakeHerdr({
    respond: (request) => {
      if (request.method !== 'agent.prompt') return world.respond(request);
      if (world.panes.get(String(request.params['target']))?.agent_status === 'blocked') return { error: { code: 'agent_blocked', message: 'the agent is waiting on a dialog' } };
      return prompt ? prompt() : world.respond(request);
    },
  });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false, ...(messageAckMs === undefined ? {} : { messageAckMs }) });
  const session = `parent-${path.basename(root)}`;
  const parentId = saveParent(emptyParent('claude-code', session, root, { paneId: 'w1:p0', workspaceId: 'w1' })).id;
  for (const kid of kids) upsertChild(parentId, record(kid));
  const parent = await DaemonClient.connect({ harness: 'claude-code', session, cwd: root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: fake.socketPath }, { socketPath, home, spawn: false });
  const events: OutboxEntry[] = [];
  parent.onEvents((entries) => events.push(...entries));
  t.after(async () => {
    await parent.close();
    await daemon.close();
    await fake.stop();
  });
  return { root, home, socketPath, world, fake, parentId, parent, events };
}

/** What herdr was asked to type into one pane. */
function typed(fake: FakeHerdr, paneId: string): string[] {
  return fake.requests.filter((request) => request.method === 'agent.prompt' && request.params['target'] === paneId).map((request) => typedBody(request.params['text']));
}

function messagesOf(space: Room, childId: string): ChildMessage[] {
  return readParent(space.parentId)?.children.find((child) => child.id === childId)?.messages ?? [];
}

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Wait until the daemon lists a session for this child id. */
async function connected(space: Room, childId: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const sessions = await daemonSessions(space.socketPath);
    if (sessions.sessions.some((entry) => entry.childId === childId)) return;
    if (Date.now() > deadline) throw new Error(`no session for ${childId} connected`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A child session as a bare daemon client, for a case whose adapter must misbehave. */
async function bareChild(t: test.TestContext, space: Room, kid: Kid, take: (message: InboxMessage, replay: boolean, client: DaemonClient) => void): Promise<DaemonClient> {
  const hello: ParentHello = { harness: 'claude-code', session: `session-${kid.id}`, cwd: space.root, host: os.hostname(), paneId: kid.pane, depth: 1, herdrSocket: space.fake.socketPath, childId: kid.id, reportsTo: space.parentId, accepts: ['message'] };
  const client = await DaemonClient.connect(hello, { socketPath: space.socketPath, home: space.home, spawn: false });
  client.onMessage((message, replay) => take(message, replay, client));
  t.after(() => client.close());
  return client;
}

const WRITER: Kid = { id: 'child-writer', name: 'writer', kind: 'claude', harness: 'claude-code', pane: 'w1:p1' };
const CODER: Kid = { id: 'child-coder', name: 'coder', kind: 'codex', harness: 'codex', pane: 'w1:p2' };
const PIKID: Kid = { id: 'child-pi', name: 'planner', kind: 'pi', harness: 'pi', pane: 'w1:p3' };

test('a Claude Code child gets the message through its channel, nothing is typed, and the record says so until its model reads it', async (t) => {
  const space = await room(t, [WRITER]);
  const session = '0c1d2e3f-4a5b-4c6d-8e7f-8091a2b3c4d5';
  const cwd = path.join(space.root, 'worktree');
  const config = path.join(space.root, '.claude');
  const transcript = path.join(config, 'projects', claudeProjectDir(cwd), `${session}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '');
  const notifications: { method: string; params: { content: string; meta?: Record<string, string> } }[] = [];
  const client = new Client({ name: 'claude-code', version: '0.0.0' }, { capabilities: {} });
  client.fallbackNotificationHandler = async (notification: { method: string }): Promise<void> => {
    notifications.push(notification as (typeof notifications)[number]);
  };
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    HOME: space.root,
    BELLWETHER_HOME: space.home,
    BELLWETHER_DAEMON_SOCKET: space.socketPath,
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_SESSION_ID: session,
    CLAUDE_PROJECT_DIR: cwd,
    HERDR_SOCKET_PATH: space.fake.socketPath,
    HERDR_PANE_ID: WRITER.pane,
    BELLWETHER_PARENT: space.parentId,
    BELLWETHER_DEPTH: '1',
  };
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [channelServer, '--child', WRITER.id], env, stderr: 'pipe' }));
  t.after(() => client.close());
  await connected(space, WRITER.id);

  const reply = await space.parent.tool('agent_send', { child: 'writer', text: 'Rebase on main before you push.' });
  const id = /Delivered to writer's session as message (m-[0-9a-f]{8}), through its Bellwether channel; nothing was typed into its pane\./.exec(reply)?.[1];
  assert.ok(id, reply);
  const note = await until('the channel notification', () => notifications.find((entry) => entry.method === 'notifications/claude/channel'));
  assert.match(note.params.content, new RegExp(`^\\[bellwether\\] Message ${id} from your parent, claude-code session parent-.*:\\nRebase on main before you push\\.$`, 's'));
  assert.equal(note.params.meta?.['message_id'], id);
  // The test that fails if the session path silently turned back into typing.
  assert.deepEqual(typed(space.fake, WRITER.pane), [], 'nothing typed into the pane of a child whose channel took the message');
  const [sent] = messagesOf(space, WRITER.id);
  assert.equal(sent?.path, 'session');
  assert.equal(sent?.via, 'claude-channel');
  assert.equal(sent?.readAt, undefined, 'queued in Claude Code is not read by the model');
  assert.match(await space.parent.tool('agent_list', {}), new RegExp(`writer: message ${id} at .*, into its session through Bellwether channel; pushed; not read yet\\.`));

  // Claude Code records the channel message reaching the model as an attachment line.
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt: note.params.content, commandMode: 'prompt', origin: { kind: 'channel', server: 'bellwether' } } })}\n`);
  const read = await until('the read on the record', () => messagesOf(space, WRITER.id).find((message) => message.id === id && message.readAt));
  assert.equal(read.text, undefined, 'the text leaves the record once it is read');
  assert.match(await space.parent.tool('agent_list', {}), new RegExp(`writer: message ${id} at .*, into its session through Bellwether channel; read at `));
});

test('a message pushed before Claude Code finishes the MCP handshake waits for it, so the channel never writes a notification Claude Code would drop (issue #274)', async (t) => {
  // Claude Code 2.1.332 drops a channel notification that reaches it before
  // its notifications/initialized, and the write to stdout still succeeds.
  // The server says hello to the daemon at once, so a start's first push can
  // come in that window. This case plays Claude Code by hand and holds the
  // handshake back until the push has reached the server.
  const space = await room(t, [WRITER]);
  const session = '1d2e3f4a-5b6c-4d7e-8f90-a1b2c3d4e5f6';
  const cwd = path.join(space.root, 'worktree');
  const config = path.join(space.root, '.claude');
  const transcript = path.join(config, 'projects', claudeProjectDir(cwd), `${session}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '');
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    HOME: space.root,
    BELLWETHER_HOME: space.home,
    BELLWETHER_DAEMON_SOCKET: space.socketPath,
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_SESSION_ID: session,
    CLAUDE_PROJECT_DIR: cwd,
    HERDR_SOCKET_PATH: space.fake.socketPath,
    HERDR_PANE_ID: WRITER.pane,
    BELLWETHER_PARENT: space.parentId,
    BELLWETHER_DEPTH: '1',
  };
  const server = spawn(process.execPath, [channelServer, '--child', WRITER.id], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    server.stdin.end();
    server.kill();
  });
  // Every line the server writes, with whether Claude Code had finished its handshake when it came.
  const lines: { message: { id?: number; method?: string; params?: { meta?: Record<string, string> } }; initialized: boolean }[] = [];
  let initialized = false;
  let buffer = '';
  server.stdout.setEncoding('utf8');
  server.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line) lines.push({ message: JSON.parse(line) as (typeof lines)[number]['message'], initialized });
    }
  });
  server.stderr.resume();
  const write = (message: Record<string, unknown>): void => {
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const channelNotes = (): (typeof lines)[number][] => lines.filter((entry) => entry.message.method === 'notifications/claude/channel');
  await connected(space, WRITER.id);

  // The push goes out while Claude Code has not even sent initialize.
  const sending = space.parent.tool('agent_send', { child: 'writer', text: 'Rebase on main before you push.' });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(channelNotes(), [], 'no channel notification before Claude Code has finished the MCP handshake, because Claude Code drops it');

  write({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '0.0.0' } } });
  await until('the initialize answer', () => lines.some((entry) => entry.message.id === 1));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(channelNotes(), [], 'none between initialize and notifications/initialized either');
  initialized = true;
  write({ method: 'notifications/initialized' });

  const reply = await sending;
  const id = /Delivered to writer's session as message (m-[0-9a-f]{8}), through its Bellwether channel; nothing was typed into its pane\./.exec(reply)?.[1];
  assert.ok(id, reply);
  const notes = await until('the channel notification', () => (channelNotes().length ? channelNotes() : undefined));
  assert.equal(notes.length, 1, 'the message enters the session once');
  assert.equal(notes[0]?.initialized, true);
  assert.equal(notes[0]?.message.params?.meta?.['message_id'], id);
  assert.deepEqual(typed(space.fake, WRITER.pane), [], 'nothing typed into the pane');
});

test('a pi child gets the message as a steered pi message, and message_end marks it read', async (t) => {
  const space = await room(t, [PIKID]);
  const sent: { content: string; details: unknown; options: unknown }[] = [];
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: () => {},
    sendMessage: (message: { content: string; details?: unknown }, options?: unknown) => sent.push({ content: message.content, details: message.details, options }),
  };
  const fire = async (event: string, payload: unknown, ctx: unknown): Promise<void> => {
    for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
  };
  const saved = { child: process.env['BELLWETHER_CHILD'], pane: process.env['HERDR_PANE_ID'], parent: process.env['BELLWETHER_PARENT'] };
  process.env['BELLWETHER_CHILD'] = PIKID.id;
  process.env['HERDR_PANE_ID'] = PIKID.pane;
  process.env['BELLWETHER_PARENT'] = space.parentId;
  const { default: bellwether } = (await import('../../src/integrations/pi/extension.ts')) as { default: (pi: unknown) => void };
  bellwether(pi);
  const ctx = { isIdle: () => false, sessionManager: { getSessionId: () => `pi-${path.basename(space.root)}`, getCwd: () => space.root, getEntries: () => [] } };
  await fire('session_start', {}, ctx);
  for (const [name, value] of Object.entries(saved)) {
    const key = { child: 'BELLWETHER_CHILD', pane: 'HERDR_PANE_ID', parent: 'BELLWETHER_PARENT' }[name] as string;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => fire('session_shutdown', {}, ctx));
  await connected(space, PIKID.id);

  const reply = await space.parent.tool('agent_send', { child: 'planner', text: 'Stop: the plan changed.' });
  const id = /Delivered to planner's session as message (m-[0-9a-f]{8}), through its Bellwether pi extension/.exec(reply)?.[1];
  assert.ok(id, reply);
  const message = await until('the steered message', () => sent.find((entry) => (entry.details as { message?: string } | undefined)?.message === id));
  assert.deepEqual(message.options, { triggerTurn: true, deliverAs: 'steer' }, 'a busy pi takes it after the tool calls in flight, as typing would');
  assert.match(message.content, /Stop: the plan changed\.$/);
  assert.deepEqual(typed(space.fake, PIKID.pane), []);
  assert.equal(messagesOf(space, PIKID.id)[0]?.via, 'pi-message');

  await fire('message_end', { message: { role: 'custom', customType: 'bellwether-message', details: { message: id } } }, ctx);
  await until('the read on the record', () => messagesOf(space, PIKID.id).find((entry) => entry.id === id && entry.readAt));
});

test('a codex child, with no channel, still gets the message typed into its pane, and the record names the path and why', async (t) => {
  const space = await room(t, [CODER]);
  const reply = await space.parent.tool('agent_send', { child: 'coder', text: 'Run the tests again.' });
  const id = /^Prompted coder: herdr typed message (m-[0-9a-f]{8}) into its pane, because Codex loads Bellwether as an ordinary MCP server, and its MCP client takes no message from a server into the session\.$/.exec(reply)?.[1];
  assert.ok(id, reply);
  assert.deepEqual(typed(space.fake, CODER.pane), ['Run the tests again.'], 'the old path carried it, with the text unchanged');
  const [message] = messagesOf(space, CODER.id);
  assert.equal(message?.path, 'keystrokes');
  assert.match(message?.reason ?? '', /Codex loads Bellwether as an ordinary MCP server/);
  assert.match(await space.parent.tool('agent_list', {}), new RegExp(`coder: message ${id} at .*, typed into its pane, because Codex .*; typed; Bellwether cannot tell when the model read it\\.`));
});

// Issue #234: herdr can type the text and then fail the request, as a
// prompt that outlives its wait does. The fake records the request, which is
// the typing, and answers with an error. The error must not leave the record
// silent, or a parent that trusts it sends the message a second time.
test('a typed message whose agent.prompt fails after the request left stays on the record, and the error says it may have arrived (issue #234)', async (t) => {
  const space = await room(t, [CODER], { prompt: () => ({ error: { code: 'prompt_timeout', message: 'the agent did not take the prompt in time' } }) });
  let id = '';
  await assert.rejects(space.parent.tool('agent_send', { child: 'coder', text: 'Run the tests again.' }), (error: Error) => {
    id = /herdr may have typed message (m-[0-9a-f]{8}) into coder's pane: its agent\.prompt failed after the request left, with herdr the agent did not take the prompt in time\. The record keeps the message as in doubt, and agent_list shows it\. Read the pane with agent_read before you send it again/.exec(error.message)?.[1] ?? '';
    return Boolean(id) || assert.fail(error.message);
  });
  assert.deepEqual(typed(space.fake, CODER.pane), ['Run the tests again.'], 'herdr took the request, so the text may be in the pane');
  const [message] = messagesOf(space, CODER.id);
  assert.equal(message?.id, id, 'the record holds the message the error names');
  assert.equal(message?.path, 'keystrokes');
  assert.equal(message?.typedInDoubt, 'herdr the agent did not take the prompt in time');
  assert.equal(message?.undelivered, undefined, 'nothing says it never arrived');
  assert.match(await space.parent.tool('agent_list', {}), new RegExp(`coder: message ${id} at .*, typed into its pane, because Codex .*; in doubt: not known whether herdr typed it, because its agent\\.prompt failed with herdr the agent did not take the prompt in time; read its pane with agent_read before you send it again\\.`));
});

test('a Claude Code child whose session is not connected gets the message typed, and the reply says why', async (t) => {
  const space = await room(t, [WRITER]);
  const reply = await space.parent.tool('agent_send', { child: 'writer', text: 'Are you there?' });
  assert.match(reply, /^Prompted writer: herdr typed message m-[0-9a-f]{8} into its pane, because no session of writer that takes messages is connected to this machine's Bellwether daemon/);
  assert.deepEqual(typed(space.fake, WRITER.pane), ['Are you there?']);
  assert.equal(messagesOf(space, WRITER.id)[0]?.path, 'keystrokes');
});

test('a session that does not answer within the bound is not waited on forever, and nothing is typed, because it may still take the message', async (t) => {
  const space = await room(t, [WRITER], { messageAckMs: 300 });
  const pushed: string[] = [];
  await bareChild(t, space, WRITER, (message) => pushed.push(message.id));
  const began = Date.now();
  const reply = await space.parent.tool('agent_send', { child: 'writer', text: 'Hello?' });
  assert.ok(Date.now() - began < 3_000, 'the reply comes at the bound, not later');
  assert.match(reply, /^Pushed to writer's session as message m-[0-9a-f]{8}, but its session had not answered within 0\.3 s, so nothing was typed into its pane/);
  assert.equal(pushed.length, 1, 'the session was offered the message');
  assert.deepEqual(typed(space.fake, WRITER.pane), [], 'no typed copy beside the one the session holds');
  const [message] = messagesOf(space, WRITER.id);
  assert.equal(message?.id, pushed[0], 'one record per message');
  assert.equal(message?.path, 'session');
});

// Issue #211, item 2 (Delivery.tla EntersOnce): a message enters exactly one
// session, once (inSession + typed <= 1).
test('EntersOnce: an adapter that queues the message after the ack bound must not leave the child with a session copy and a typed copy', async (t) => {
  const ACK_MS = 300;
  const LATE_MS = 600;
  const space = await room(t, [WRITER], { messageAckMs: ACK_MS });
  const inSession: string[] = [];
  const timers: NodeJS.Timeout[] = [];
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
  });
  await bareChild(t, space, WRITER, (message, _replay, client) => {
    // The adapter puts the message in the session and acknowledges, but only
    // after the daemon's bound has run out.
    timers.push(
      setTimeout(() => {
        inSession.push(message.text);
        client.messageAck(message.id, 'queued', { via: 'claude-channel' });
      }, LATE_MS),
    );
  });

  const reply = await space.parent.tool('agent_send', { child: 'writer', text: 'Run the tests again.' });
  await new Promise((resolve) => setTimeout(resolve, LATE_MS + 300));
  const copies = typed(space.fake, WRITER.pane);
  const record = messagesOf(space, WRITER.id);
  // Invariant: inSession + typed <= 1.
  assert.ok(inSession.length + copies.length <= 1, `the message entered the child ${inSession.length + copies.length} times: session copies ${JSON.stringify(inSession)}, typed copies ${JSON.stringify(copies)}; reply: ${reply}; record: ${JSON.stringify(record.map((m) => ({ id: m.id, path: m.path })))}`);
  assert.equal(inSession.length, 1, 'the session took its copy');
  assert.deepEqual(record.map((m) => ({ path: m.path, via: m.via })), [{ path: 'session', via: 'claude-channel' }], 'the late answer names the adapter on the record');
});

// Issue #218: the same invariant when the session's connection closes after
// its adapter put the message in the session, before its answer went out.
test('EntersOnce: a session whose connection closes after its adapter took the message is offered it again, and nothing is typed', async (t) => {
  const space = await room(t, [WRITER]);
  const inSession: string[] = [];
  await bareChild(t, space, WRITER, (message, _replay, client) => {
    // The adapter takes the message, and its connection closes before the answer.
    inSession.push(message.id);
    void client.close();
  });

  const reply = await space.parent.tool('agent_send', { child: 'writer', text: 'Run the tests again.' });
  assert.deepEqual(typed(space.fake, WRITER.pane), [], `nothing may be typed for a push that left on the connection; reply: ${reply}`);
  assert.match(reply, /^Pushed to writer's session as message m-[0-9a-f]+, but its session's connection to the daemon closed before it answered, so nothing was typed/);
  const [message] = messagesOf(space, WRITER.id);
  assert.equal(message?.path, 'session');
  assert.equal(message?.undelivered, undefined);

  // The adapter that reconnects is offered it again, and keeps one copy, as the real ones do by id.
  const offered: { id: string; replay: boolean }[] = [];
  await bareChild(t, space, WRITER, (replayed, replay, client) => {
    offered.push({ id: replayed.id, replay });
    if (!inSession.includes(replayed.id)) inSession.push(replayed.id);
    client.messageAck(replayed.id, 'read', { via: 'claude-channel' });
  });
  await until('the replay', () => offered[0]);
  assert.deepEqual(offered, [{ id: message?.id, replay: true }]);
  await until('the read on the record', () => messagesOf(space, WRITER.id)[0]?.readAt);
  assert.equal(inSession.length + typed(space.fake, WRITER.pane).length, 1, 'the message entered the child once');
});

test('a blocked child gets its dialog back: nothing is pushed to its session, herdr is never asked to type, and the parent gets the dialog', async (t) => {
  const stuck: Kid = { ...WRITER, status: 'blocked' };
  const space = await room(t, [stuck]);
  space.world.panes.get(stuck.pane)!.screen = 'Allow this command?\n ❯ 1. Yes\n   2. No';
  const pushed: string[] = [];
  await bareChild(t, space, stuck, (message, _replay, client) => {
    pushed.push(message.id);
    client.messageAck(message.id, 'queued', { via: 'claude-channel' });
  });
  await until('the watcher to read the child blocked', () => readParent(space.parentId)?.children[0]?.lastStatus === 'blocked');
  const reply = await space.parent.tool('agent_send', { child: 'writer', text: 'Carry on.' });
  assert.match(reply, /^writer is on a dialog in pane w1:p1, so nothing was typed\. The dialog:\nAllow this command\?/);
  assert.match(reply, /agent_send keys/);
  assert.deepEqual(pushed, [], 'a message must not wait unseen behind a dialog');
  assert.deepEqual(typed(space.fake, stuck.pane), [], 'the dialog comes first, so herdr never receives the prompt (issue #821)');
  const [message] = messagesOf(space, stuck.id);
  assert.equal(message?.path, 'keystrokes');
  assert.match(message?.undelivered ?? '', /dialog/);
  assert.equal(message?.typedInDoubt, undefined, 'nothing reached herdr, so nothing is in doubt');
});

test('a session that reconnects before reading takes the message again, marked as a replay', async (t) => {
  const space = await room(t, [WRITER]);
  const first: string[] = [];
  const before = await bareChild(t, space, WRITER, (message, _replay, client) => {
    first.push(message.id);
    client.messageAck(message.id, 'queued', { via: 'claude-channel' });
  });
  const reply = await space.parent.tool('agent_send', { child: 'writer', text: 'Keep this one.' });
  assert.match(reply, /Delivered to writer's session/);
  await before.close();
  const again: { id: string; replay: boolean; text: string }[] = [];
  await bareChild(t, space, WRITER, (message, replay, client) => {
    again.push({ id: message.id, replay, text: message.text });
    client.messageAck(message.id, 'read', { via: 'claude-channel' });
  });
  const replayed = await until('the replay', () => again[0]);
  assert.deepEqual(replayed, { id: first[0], replay: true, text: 'Keep this one.' });
  await until('the read on the record', () => messagesOf(space, WRITER.id)[0]?.readAt);
});

test('a child that exits before reading a session message is reported: the exit event names the message, and the record marks it undelivered', async (t) => {
  const space = await room(t, [WRITER]);
  await bareChild(t, space, WRITER, (message, _replay, client) => client.messageAck(message.id, 'queued', { via: 'claude-channel' }));
  const reply = await space.parent.tool('agent_send', { child: 'writer', text: 'Please also update the changelog.' });
  const id = /message (m-[0-9a-f]{8})/.exec(reply)?.[1];
  assert.ok(id, reply);
  space.world.panes.delete(WRITER.pane);
  space.fake.send({ event: 'pane_exited', data: { pane_id: WRITER.pane } });
  const exit = await until('the exit event', () => space.events.find((entry) => entry.event === 'exited'));
  assert.match(exit.text, new RegExp(`It never read message ${id} \\(sent at .*: "Please also update the changelog\\."\\), which is undelivered`));
  const [message] = messagesOf(space, WRITER.id);
  assert.equal(message?.undelivered, 'the child exited before its model received it');
  assert.equal(message?.text, undefined);
});

// Issue #278: one test per delivery transition that the record got wrong
// before src/core/delivery.ts owned it. Each case fails on a daemon whose
// modules wrote the fields themselves.

/** A daemon's door into the child's session, scripted, for a case that needs an answer the real one gives only by a race. */
function scriptedInbox(answer: (message: InboxMessage) => Promise<InboxAnswer> | InboxAnswer): Inbox {
  return async (_parentId, _child, message) => answer(message);
}

test('Delivery: a read that crosses back before the relay loses its answer leaves the message read, not in doubt', async (t) => {
  const space = await room(t, [WRITER]);
  const herdr = new HerdrClient({ socketPath: space.fake.socketPath });
  const child = readParent(space.parentId)!.children[0]!;
  const outcome = await messageChild({
    herdr,
    parentId: space.parentId,
    from: 'your parent',
    child,
    text: 'Pull before you rebase.',
    inbox: scriptedInbox((message) => {
      // The far session read it, and the read arrived in the relay outbox
      // before the connection carrying the answer to relay-message dropped.
      updateChild(space.parentId, child.id, (entry) => {
        const found = entry.messages?.find((each) => each.id === message.id) as { readAt?: string; text?: string; from?: string } | undefined;
        if (found) {
          found.readAt = new Date().toISOString();
          delete found.text;
          delete found.from;
        }
      });
      return { delivered: true, via: '', inDoubt: true, unanswered: 'the relay to machine child-box lost its answer: the connection ended' };
    }),
  });
  const [message] = messagesOf(space, WRITER.id);
  assert.ok(message?.readAt, 'the read stays on the record');
  assert.equal(message?.relayInDoubt, undefined, `a message its model read is not in doubt; reply: ${outcome.text}`);
  assert.match(outcome.text, /^Delivered to writer's session as message m-[0-9a-f]{8}/);
  assert.match(await space.parent.tool('agent_list', {}), new RegExp(`writer: message ${message?.id} at .*; read at `));
});

test('Delivery: a push the session did not answer in time is in doubt on the record, and the ack that comes after the timeout makes it pushed', async (t) => {
  const space = await room(t, [WRITER], { messageAckMs: 300 });
  let ack: () => void = () => {};
  const acked = new Promise<void>((resolve) => {
    ack = resolve;
  });
  await bareChild(t, space, WRITER, (message, _replay, client) => {
    void acked.then(() => client.messageAck(message.id, 'queued', { via: 'claude-channel' }));
  });
  const reply = await space.parent.tool('agent_send', { child: 'writer', text: 'Hello?' });
  assert.match(reply, /^Pushed to writer's session as message m-[0-9a-f]{8}, but its session had not answered within 0\.3 s/);
  const [doubt] = messagesOf(space, WRITER.id);
  assert.match(doubt?.unanswered ?? '', /its session had not answered within 0\.3 s/, 'the record says the push may or may not be in the session');
  assert.match(await space.parent.tool('agent_list', {}), new RegExp(`writer: message ${doubt?.id} at .*; in doubt: its session had not answered within 0\\.3 s, so its session may hold it`));

  ack();
  const settled = await until('the late ack on the record', () => messagesOf(space, WRITER.id).find((entry) => entry.via === 'claude-channel'));
  assert.equal(settled.unanswered, undefined, 'the ack settles the doubt');
  assert.match(await space.parent.tool('agent_list', {}), new RegExp(`writer: message ${settled.id} at .*, into its session through Bellwether channel; pushed; not read yet\\.`));
  assert.deepEqual(typed(space.fake, WRITER.pane), []);
});

test('Delivery: a message that is never typed, whose session was not ready, is offered to that session when it connects', async (t) => {
  const space = await room(t, [WRITER]);
  const herdr = new HerdrClient({ socketPath: space.fake.socketPath });
  const child = readParent(space.parentId)!.children[0]!;
  // A teleport's notice takes this path: the session's channel is not ready yet, and the notice is never typed.
  const outcome = await messageChild({ herdr, parentId: space.parentId, from: 'your parent', child, text: 'You were teleported to child-box.', typing: false, inbox: scriptedInbox(() => ({ delivered: false, reason: "no session of writer that takes messages is connected to this machine's Bellwether daemon" })) });
  assert.match(outcome.text, /It is never typed, and its session is offered it when it next connects\.$/);
  assert.match(await space.parent.tool('agent_list', {}), new RegExp(`writer: message ${outcome.message.id} at .*; held: its session did not take it`));

  const offered: { id: string; replay: boolean }[] = [];
  await bareChild(t, space, WRITER, (message, replay, client) => {
    offered.push({ id: message.id, replay });
    client.messageAck(message.id, 'read', { via: 'claude-channel' });
  });
  await until('the replay of the held message', () => offered[0], 3_000);
  assert.deepEqual(offered, [{ id: outcome.message.id, replay: true }]);
  const read = await until('the read on the record', () => messagesOf(space, WRITER.id).find((entry) => entry.readAt));
  assert.equal(read.held, undefined);
  assert.deepEqual(typed(space.fake, WRITER.pane), [], 'nothing was typed');
});
