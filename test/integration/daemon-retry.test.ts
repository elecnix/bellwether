// Tier 2: a client that keeps reaching a daemon that is not up yet. A harness
// starts its Bellwether adapter before the daemon that serves it, so the first
// connection can fail while the machine is still starting one. This client
// retries with backoff for a bounded time, answers a call with the outage
// rather than "connection refused" for the session's whole life, and after the
// bound makes one attempt per call so a daemon that starts later is still
// reached without a restart.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import type { OutboxEntry } from '../../src/core/types.ts';

function service(): ParentService {
  return {
    pending: () => [] as OutboxEntry[],
    async tool() {
      return 'two children';
    },
    markRead() {},
    onEvents() {},
    watchPane() {
      return () => {};
    },
    stop() {},
  };
}

const factory: ServiceFactory = () => service();

function space(): { home: string; socket: string; cleanup: () => void } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-reach-'));
  return { home, socket: path.join(home, 'daemon.sock'), cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

const hello = { harness: 'claude-code' as const, session: 'reach-session', cwd: '/tmp', host: 'machine', depth: 0, herdrSocket: '/tmp/herdr.sock', accepts: ['message', 'tools'] };

async function until<T>(what: string, probe: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('a call waits for a daemon that is starting, and says what the outage is when the wait runs out', async (t) => {
  const room = space();
  t.after(room.cleanup);
  const client = await DaemonClient.start(hello, { home: room.home, socketPath: room.socket, spawn: false, retryBaseMs: 50, retryForMs: 10_000, callWaitMs: 400 });
  assert.equal(client.state().connected, false);
  await assert.rejects(() => client.tool('agent_list', {}), (error: Error) => {
    assert.match(error.message, new RegExp(`Bellwether has not reached its daemon on ${room.socket.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'the refusal names the socket');
    assert.match(error.message, /it keeps trying until/, 'and when the retries stop');
    assert.match(error.message, /bellwether doctor/, 'and what a person can read');
    return true;
  });

  // The daemon comes up while the retries still run, and the client reaches it without a restart.
  const daemon = await startDaemon({ socketPath: room.socket, factory });
  await until('the client to reach the daemon', () => (client.state().connected ? true : undefined));
  assert.equal(await client.tool('agent_list', {}), 'two children');
  await client.close();
  await daemon.close();
});

test('a daemon that starts after the bound is still reached, one attempt per call', async (t) => {
  const room = space();
  t.after(room.cleanup);
  const client = await DaemonClient.start(hello, { home: room.home, socketPath: room.socket, spawn: false, retryBaseMs: 20, retryForMs: 150, callWaitMs: 400 });
  // The bound runs out with no daemon, so the retries stop on their own.
  const state = await until('the retries to give up', () => (client.state().until !== undefined && Date.now() > client.state().until! ? client.state() : undefined));
  assert.equal(state.connected, false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await assert.rejects(() => client.tool('agent_list', {}), /it now tries once per call/);

  // A daemon that starts later is reached by the next call's own attempt.
  const daemon = await startDaemon({ socketPath: room.socket, factory });
  assert.equal(await client.tool('agent_list', {}), 'two children');
  await client.close();
  await daemon.close();
});

test('a client whose daemon never answers stops its timer at the bound and leaves nothing running', async (t) => {
  const room = space();
  t.after(room.cleanup);
  const client = await DaemonClient.start(hello, { home: room.home, socketPath: room.socket, spawn: false, retryBaseMs: 20, retryForMs: 120, callWaitMs: 200 });
  const before = client.state().attempts ?? 0;
  await until('the attempts to stop', () => (Date.now() > (client.state().until ?? 0) + 200 ? true : undefined));
  const stopped = client.state().attempts ?? 0;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(client.state().attempts, stopped, 'no attempt runs past the bound');
  assert.ok(stopped >= before);
  await client.close();
});
