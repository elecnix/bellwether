// Tier 2: a client that reconnects starts a daemon only while its home
// exists (issue #728). A home is state that only its daemon writes. A session
// whose home a person or a test removed must not make it again by starting a
// daemon there: the daemon it started outlived the test that removed the home
// and held the file open (#726). A first start, with no home yet, still makes
// one. The real pi extension runs against a daemon of the case's own, with a
// fake pi and a fake herdr.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startDaemon } from '../../src/daemon/server.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { daemonsUnder } from '../fixtures/daemons.ts';
import { isolate } from '../fixtures/isolated.ts';

const PANE = 'w1:p1';
const SESSION = '01a2b3c4-0000-7000-8000-0000000000h1';

type Handler = (event: unknown, ctx: unknown) => unknown;
interface Tool {
  name: string;
  execute: (id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown) => Promise<{ content: { text: string }[] }>;
}

/** The parts of pi the extension touches: its events, its tools and its messages. */
function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Tool>();
  return {
    tools,
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    sendMessage: () => {},
    fire: async (event: string, payload: unknown, ctx: unknown) => {
      for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
    },
  };
}

const context = { isIdle: () => true, sessionManager: { getSessionId: () => SESSION, getCwd: () => '/work', getSessionName: () => undefined, getEntries: () => [] } };

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The text of one tool call, as the model would read it. */
async function call(pi: ReturnType<typeof fakePi>, name: string): Promise<string> {
  const tool = pi.tools.get(name);
  assert.ok(tool, `the extension registers ${name}`);
  const answer = await tool.execute('call-1', {}, undefined, undefined, context);
  return answer.content.map((part) => part.text).join('\n');
}

/** A daemon of the case's own, and the real pi extension connected to it. */
async function room(t: test.TestContext) {
  const pi = fakePi();
  let fake: FakeHerdr | undefined;
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  // Added before isolate(), so it runs before the root goes: the extension
  // ends first, as #726 put it in session-name.test.ts.
  t.after(async () => {
    await pi.fire('session_shutdown', {}, context);
    await daemon?.close();
    await fake?.stop();
  });
  const { root, home } = isolate(t, 'bellwether-home-removed-');
  const world = fakeWorld('w1');
  world.add({ pane_id: PANE, agent: 'pi', agent_status: 'idle', cwd: root });
  fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  process.env['HERDR_PANE_ID'] = PANE;
  daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), home, pruneEveryMs: false });
  const { default: bellwether } = (await import('../../src/integrations/pi/extension.ts')) as { default: (extension: unknown) => void };
  bellwether(pi);
  await pi.fire('session_start', {}, context);
  const open = daemon;
  await until('the extension to say hello', () => open.connections() === 1);
  return { root, home, pi, daemon: open };
}

test('a session whose home was removed starts no daemon there, and its next call says so', async (t) => {
  const space = await room(t);
  fs.rmSync(space.home, { recursive: true, force: true });
  await space.daemon.close();
  // The client reconnects once after a short delay. Give it time to have started a daemon, had it done so.
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const answer = await call(space.pi, 'agent_list');
  assert.match(answer, /^Bellwether's home \S+ was removed after this session connected to it, so this session starts no daemon there; restart the session to start Bellwether with a new home\.$/, answer);
  assert.ok(answer.includes(space.home), 'the sentence gives the home');
  assert.equal(fs.existsSync(space.home), false, 'nothing made the home again');
  assert.deepEqual(daemonsUnder(space.root), [], 'no daemon runs on the removed home');
});

test('a session whose daemon closed with its home in place starts a daemon and goes on', async (t) => {
  const space = await room(t);
  await space.daemon.close();
  // A call made as the connection drops can meet the closed socket. The session goes on once its client has started a daemon.
  let listed = '';
  const deadline = Date.now() + 20_000;
  do {
    listed = await call(space.pi, 'agent_list');
    if (!/connection closed|could not reach|has not reached|EPIPE|ECONNRESET/.test(listed)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.doesNotMatch(listed, /was removed|connection closed|could not reach|has not reached/, listed);
  assert.ok(fs.existsSync(path.join(space.home, 'daemon.lock')), 'the daemon the session started holds the lock');
  assert.equal(daemonsUnder(space.root).length, 1, 'one daemon, started by the session');
});
