// Tier 2: a session's own name reaches its parent record. pi runs the
// extension loaded with `-e` before the extension that mints the session's
// name, so the hello cannot carry it: the extension reports the name when pi
// names the session, and the daemon writes it on the record a viewer reads.
// The pi extension runs for real against a daemon on a socket of its own, with
// a fake pi standing in for the harness and a fake herdr for the panes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readParent } from '../../src/core/registry.ts';
import { registryPath } from '../../src/core/paths.ts';
import type { ParentRecord } from '../../src/core/types.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const PANE = 'w1:p1';
const SESSION = '01a2b3c4-0000-7000-8000-0000000000n1';
const PARENT_ID = `pi-${SESSION}`;

type Handler = (event: unknown, ctx: unknown) => unknown;

interface Sent {
  content: string;
  details: unknown;
  options: unknown;
}

interface FakePi {
  sent: Sent[];
  on: (event: string, handler: Handler) => void;
  registerTool: (tool: unknown) => void;
  sendMessage: (message: { content: string; details?: unknown }, options?: unknown) => void;
  fire: (event: string, payload: unknown, ctx: unknown) => Promise<void>;
}

/** The parts of pi the extension touches, with a way to fire its events. */
function fakePi(): FakePi {
  const handlers = new Map<string, Handler[]>();
  const sent: Sent[] = [];
  return {
    sent,
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: () => {},
    sendMessage: (message: { content: string; details?: unknown }, options?: unknown) => sent.push({ content: message.content, details: message.details, options }),
    fire: async (event, payload, ctx) => {
      for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
    },
  };
}

/** The context of a pi session whose name pi has or has not set yet. */
function context(name: string | undefined): unknown {
  return { isIdle: () => true, sessionManager: { getSessionId: () => SESSION, getCwd: () => '/work', getSessionName: () => name, getEntries: () => [] } };
}

interface Room {
  home: string;
  socketPath: string;
  daemon: Awaited<ReturnType<typeof startDaemon>>;
  fake: FakeHerdr;
  world: FakeWorld;
  pi: FakePi;
}

/** A daemon of the case's own, with the real service, and the real pi extension on it. */
async function room(t: test.TestContext): Promise<Room> {
  const pi = fakePi();
  let daemon: Room['daemon'] | undefined;
  let fake: FakeHerdr | undefined;
  // node runs a case's after hooks in the order they were added, so this one
  // runs before isolate() removes the root. The extension ends before its
  // daemon: an extension still running when the daemon closes reconnects,
  // finds no daemon, starts a detached one on this case's home, and the file
  // then never exits (issue #583). Its last log line goes in before the root
  // goes, so nothing writes the root back.
  t.after(async () => {
    await pi.fire('session_shutdown', {}, context(undefined));
    const open = daemon;
    if (open) await until('the extension to leave its daemon', () => open.connections() === 0);
    await daemon?.close();
    await fake?.stop();
  });
  const { root, home } = isolate(t, 'bellwether-session-name-');
  const world = fakeWorld('w1');
  world.add({ pane_id: PANE, agent: 'pi', agent_status: 'idle', cwd: root, agent_session: { agent: 'pi', kind: 'path', source: 'herdr:pi', value: path.join(root, 'session.jsonl') } });
  fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  const herdr = fake;
  world.emit = (frame) => herdr.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  process.env['HERDR_PANE_ID'] = PANE;
  process.env['HERDR_WORKSPACE_ID'] = 'w1';
  daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), home, pruneEveryMs: false });
  const { default: bellwether } = (await import('../../src/integrations/pi/extension.ts')) as { default: (extension: unknown) => void };
  bellwether(pi);
  return { home, socketPath: daemon.socketPath, daemon, fake, world, pi };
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

/** The record as the daemon wrote it, so the case reads the file and never the memory of a process. */
function onDisk(): ParentRecord | undefined {
  if (!fs.existsSync(registryPath(PARENT_ID))) return undefined;
  return readParent(PARENT_ID);
}

test('a session takes the name its own harness gives it, after its hello', async (t) => {
  const space = await room(t);
  const ctx = context(undefined);
  await space.pi.fire('session_start', {}, ctx);
  const hello = await until('the record of the session', () => onDisk());
  assert.equal('agentName' in hello, false, 'the hello carries no name, because pi has not named the session yet');

  // pi names the session once the extension that mints the name has set it in
  // the environment the session's own commands read.
  process.env['PI_AGENT_NAME'] = 'ember-otter-12';
  await space.pi.fire('session_info_changed', { name: 'ember-otter-12' }, ctx);
  const named = await until('the record to carry the name', () => (onDisk()?.agentName === 'ember-otter-12' ? onDisk() : undefined));
  assert.equal(named.agentName, 'ember-otter-12');

  // A rename carries the name with the task, and the record keeps the name.
  await space.pi.fire('session_info_changed', { name: 'ember-otter-12: fix the spawn' }, ctx);
  assert.equal(onDisk()?.agentName, 'ember-otter-12');

  // A reload says hello again, and the record keeps its name across it.
  await space.pi.fire('session_shutdown', {}, ctx);
  await space.pi.fire('session_start', {}, ctx);
  await until('the session to say hello again', () => space.daemon.connections() === 1 && onDisk() !== undefined);
  assert.equal(onDisk()?.agentName, 'ember-otter-12');
  delete process.env['PI_AGENT_NAME'];
});

test('a session whose harness gives it no name carries none', async (t) => {
  const space = await room(t);
  const ctx = context(undefined);
  await space.pi.fire('session_start', {}, ctx);
  const hello = await until('the record of the session', () => onDisk());
  assert.equal('agentName' in hello, false);

  // pi can hold a display name that names no agent: a person's /name, or an
  // older pi whose session has none. Nothing arrives, and the field stays out.
  await space.pi.fire('session_info_changed', { name: 'a task with no agent name' }, ctx);
  const record = onDisk();
  assert.ok(record);
  assert.equal('agentName' in record, false);
  assert.notEqual((record as { agentName?: string }).agentName, '');
});

test('a session never takes the name of the session that started it', async (t) => {
  const space = await room(t);
  const ctx = context(undefined);
  // A pi started from another session's shell inherits that session's name,
  // and its own harness replaces it only once that harness names this one.
  process.env['PI_AGENT_NAME'] = 'elder-heron-7';
  t.after(() => {
    delete process.env['PI_AGENT_NAME'];
  });
  await space.pi.fire('session_start', {}, ctx);
  await until('the record of the session', () => onDisk());
  await space.pi.fire('session_info_changed', { name: 'a task with no agent name' }, ctx);
  const record = onDisk();
  assert.ok(record);
  assert.equal('agentName' in record, false, 'the name of the session that started this one is not this one');
});
