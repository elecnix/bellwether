// Tier 2: the pi extension runs inside pi's own process, where standard error
// is the terminal the session's interface is drawn on, so nothing it reports
// may go there (issue #634). Each case runs the real extension and the real
// daemon client with standard error captured, then reads the line back from
// the home's adapter.log, which is where it went instead.
import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import { adapterLog, adapterLogPath, type AdapterLogLine } from '../../src/integrations/adapter-log.ts';
import { addWatch } from '../../src/core/watches.ts';
import { parentId } from '../../src/core/paths.ts';
import { store } from '../../src/core/store/index.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { isolate } from '../fixtures/isolated.ts';
import { captureStderr } from '../fixtures/stderr.ts';

type Handler = (event: unknown, ctx: unknown) => unknown;

interface Sent {
  content: string;
  display: boolean;
  details: unknown;
}

/** The parts of pi the extension touches. `refuse` makes sendMessage throw for one custom type. */
function fakePi(refuse?: string): { sent: Sent[]; fire: (event: string, payload: unknown, ctx: unknown) => Promise<void> } & Record<string, unknown> {
  const handlers = new Map<string, Handler[]>();
  const sent: Sent[] = [];
  return {
    sent,
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: () => {},
    sendMessage: (message: { customType: string; content: string; display: boolean; details?: unknown }) => {
      if (message.customType === refuse) throw new Error('pi refused the message');
      sent.push({ content: message.content, display: message.display, details: message.details });
    },
    fire: async (event, payload, ctx) => {
      for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
    },
  };
}

function context(session: string): unknown {
  return { isIdle: () => false, sessionManager: { getSessionId: () => session, getCwd: () => os.tmpdir(), getEntries: () => [] } };
}

/** A service that takes the hello and holds nothing else, so no herdr is needed. */
function bareService(): ServiceFactory {
  const service: ParentService = {
    tool: async () => '',
    markRead: () => {},
    onEvents: () => {},
    pending: () => [],
    watchPane: () => () => {},
    stop: () => {},
  };
  return () => service;
}

async function loadExtension(): Promise<(pi: unknown) => void> {
  const { default: bellwether } = (await import('../../src/integrations/pi/extension.ts')) as { default: (pi: unknown) => void };
  return bellwether;
}

function logLines(home: string): AdapterLogLine[] {
  const file = adapterLogPath(home);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AdapterLogLine);
}

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('a start that reaches its daemon at once writes the retry line to the file, not the terminal', async (t) => {
  const { home } = isolate(t, 'bellwether-pi-adapter-log-');
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false, factory: bareService() });
  t.after(() => daemon.close());
  const stderr = captureStderr(t);
  const pi = fakePi();
  const ctx = context('adapter-log-at-once');
  (await loadExtension())(pi);
  await pi.fire('session_start', {}, ctx);
  t.after(() => pi.fire('session_shutdown', {}, ctx));

  // The line the issue quotes: the client says it on every start, and this is
  // the line that used to draw over the session.
  const line = await until('the reached-the-daemon line', () => logLines(home).find((entry) => entry.message.startsWith(`reached the daemon on ${socketPath}`)));
  assert.match(line.message, /after 1 attempt\(s\)$/);
  assert.equal(line.adapter, 'pi');
  assert.equal(line.session, 'adapter-log-at-once');
  assert.equal(stderr.text(), '', 'a session sees nothing on its terminal');
  assert.equal(pi.sent.length, 0, 'and no message either: a start that works needs no notice');
});

test('a start that retries records each successful attempt count in the file, and nothing on the terminal', async (t) => {
  const { home } = isolate(t, 'bellwether-pi-adapter-log-retry-');
  const socketPath = path.join(home, 'daemon.sock');
  const stderr = captureStderr(t);
  // Nothing answers the first attempt. The daemon starts before the second,
  // which is the slow-start case docs/recovery.md promises a diagnosis for.
  const client = await DaemonClient.start(
    { harness: 'pi', session: 'adapter-log-retry', cwd: os.tmpdir(), host: os.hostname(), depth: 0, herdrSocket: path.join(home, 'herdr.sock'), accepts: ['watch'] },
    { socketPath, home, spawn: false, retryBaseMs: 40, retryForMs: 10_000, log: adapterLog({ adapter: 'pi', session: 'adapter-log-retry', home }) },
  );
  t.after(() => client.close());
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false, factory: bareService() });
  t.after(() => daemon.close());

  const line = await until('the reached-the-daemon line after a retry', () => logLines(home).find((entry) => entry.message.startsWith('reached the daemon')));
  assert.match(line.message, /after 2 attempt\(s\)$/);
  assert.equal(stderr.text(), '');
});

test('a watch message pi refuses is a line in the file, where the terminal used to take it', async (t) => {
  const { home } = isolate(t, 'bellwether-pi-adapter-log-watch-');
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false, factory: bareService() });
  t.after(() => daemon.close());
  // A watch of this session's own with one unread event, which the daemon
  // replays at the hello. The extension asks for a steered message, and this
  // fake pi refuses it, so the flush fails the way pi can.
  const session = 'adapter-log-watch';
  const watch = addWatch(store(), { name: 'adapter-log-probe', ownerId: parentId('pi', session), plugin: 'example-fake', source: 'local', params: {}, since: 'now' });
  const text = 'an event for a session whose interface cannot take it';
  store().appendWatchEvent(watch.id, { id: 'e_1', at: new Date().toISOString(), kind: 'health', text, bytes: Buffer.byteLength(text) });

  const stderr = captureStderr(t);
  const pi = fakePi('bellwether-watch');
  const ctx = context(session);
  (await loadExtension())(pi);
  await pi.fire('session_start', {}, ctx);
  t.after(() => pi.fire('session_shutdown', {}, ctx));

  const line = await until('the failed watch message line', () => logLines(home).find((entry) => entry.message.startsWith('a watch message failed:')));
  assert.equal(line.message, 'a watch message failed: pi refused the message');
  assert.equal(line.session, session);
  assert.equal(stderr.text(), '', 'the failure is a file line, never a line on the session');
});
