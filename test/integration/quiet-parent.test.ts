// Tier 2: the quiet pass, which records the exits of the children of a parent
// no session is connected for, against the fake herdr (issue #428). A service
// and its watcher live only while the parent holds a connection, so without
// this pass nothing would ever learn that a pane went away.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { Outbox } from '../../src/core/outbox.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';

interface Scratch {
  home: string;
  socket: string;
  cleanup: () => void;
}

function scratch(): Scratch {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-quiet-'));
  return { home, socket: path.join(home, 'daemon.sock'), cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

/** Run `body` in a Bellwether home of its own, as every case here needs. */
async function inHome(body: (space: Scratch) => Promise<void>): Promise<void> {
  const space = scratch();
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = space.home;
  try {
    await body(space);
  } finally {
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
    space.cleanup();
  }
}

function child(id: string, name: string, paneId: string, extra: Partial<ChildRecord> = {}): ChildRecord {
  const long = new Date(Date.now() - 60_000).toISOString();
  return { id, name, kind: 'claude', harness: 'claude-code', paneId, host: 'local', cwd: '/tmp', startedAt: long, lastStatus: 'working', statusChangedAt: long, lastBusyAt: long, depth: 1, ...extra };
}

/** The hello a session that was away sends when it comes back. */
function hello(session: string, home: string, herdrSocket: string): { harness: 'pi'; session: string; cwd: string; host: string; depth: number; herdrSocket: string } {
  return { harness: 'pi', session, cwd: home, host: 'machine', depth: 0, herdrSocket };
}

async function until<T>(what: string, check: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A service that holds nothing, so a case about a closed session needs no herdr while it is open. */
const fakeFactory: ServiceFactory = (_parent, _id): ParentService => ({
  tool: async () => '',
  markRead: () => {},
  onEvents: () => {},
  pending: () => [],
  watchPane: () => () => {},
  stop: () => {},
});

/** Whether a pane list the daemon asks for comes from `panes`, which a case changes after the start. */
function panesFrom(panes: string[]): (request: { method: string }) => { result: unknown } | undefined {
  return (request) => (request.method === 'pane.list' ? { result: { type: 'pane_list', panes: panes.map((pane_id) => ({ pane_id })) } } : undefined);
}

test('a daemon start records the exit of a child whose session is not connected, and the session reads it once on its next hello', async () => {
  await inHome(async (space) => {
    const herdr = await startFakeHerdr();
    try {
      const parent = emptyParent('pi', 'quiet-start', space.home, { herdrSocket: herdr.socketPath });
      parent.children.push(child('6f3c94c336057eea', 'expert-tahr-20', 'w4V:p1'));
      saveParent(parent);
      const daemon = await startDaemon({ socketPath: space.socket, home: space.home, herdr: () => new HerdrClient({ socketPath: herdr.socketPath }) });
      try {
        const exited = await until('the record to show the exit', () => (readParent(parent.id)?.children[0]?.exitedAt ? readParent(parent.id)?.children[0] : undefined));
        assert.equal(exited.paneEnd?.how, 'missing');
        assert.equal(exited.harnessEnded, undefined, 'the pane closed with no event saying how');
        assert.equal(exited.awaitsResume, undefined, 'a missing pane holds no agent that could come back');
        const pending = Outbox.load(parent.id).pending();
        assert.equal(pending.length, 1, 'one event, not one per pass');
        const [event] = pending;
        assert.equal(event?.event, 'exited');
        assert.equal(event?.childId, '6f3c94c336057eea');
        assert.equal(event?.read, false);
        assert.equal(event?.text, 'expert-tahr-20 (w4V:p1) exited.');
        // The session reads it with the hello of its next connection, once.
        const client = await DaemonClient.connect(hello('quiet-start', space.home, herdr.socketPath), { home: space.home, spawn: false });
        try {
          const told = await client.pending();
          assert.deepEqual(
            told.map((entry: OutboxEntry) => entry.receipt),
            [event?.receipt],
          );
        } finally {
          await client.close();
        }
      } finally {
        await daemon.close();
      }
    } finally {
      await herdr.stop();
    }
  });
});

test('a child whose pane herdr still lists stays live', async () => {
  await inHome(async (space) => {
    const herdr = await startFakeHerdr({ respond: panesFrom(['w74:p36']) });
    try {
      const parent = emptyParent('pi', 'quiet-present', space.home, { herdrSocket: herdr.socketPath });
      parent.children.push(child('b1f0e094964a4063', 'pr-179', 'w74:p36'));
      saveParent(parent);
      const daemon = await startDaemon({ socketPath: space.socket, home: space.home, herdr: () => new HerdrClient({ socketPath: herdr.socketPath }) });
      try {
        // The pass asks once per machine, so its answer is the proof that it ran.
        await herdr.waitFor('pane.list');
        assert.equal(readParent(parent.id)?.children[0]?.exitedAt, undefined);
        assert.deepEqual(Outbox.load(parent.id).pending(), []);
      } finally {
        await daemon.close();
      }
    } finally {
      await herdr.stop();
    }
  });
});

test('a record younger than the pane it names is left alone', async () => {
  await inHome(async (space) => {
    const herdr = await startFakeHerdr();
    try {
      const parent = emptyParent('pi', 'quiet-young', space.home, { herdrSocket: herdr.socketPath });
      parent.children.push(child('aaaa1111', 'just-started', 'w5:p1', { startedAt: new Date().toISOString() }));
      saveParent(parent);
      const daemon = await startDaemon({ socketPath: space.socket, home: space.home, herdr: () => new HerdrClient({ socketPath: herdr.socketPath }) });
      try {
        await herdr.waitFor('pane.list');
        assert.equal(readParent(parent.id)?.children[0]?.exitedAt, undefined, 'a child written a moment ago may predate its pane');
        assert.deepEqual(Outbox.load(parent.id).pending(), []);
      } finally {
        await daemon.close();
      }
    } finally {
      await herdr.stop();
    }
  });
});

test('a child changing machines, a restart in doubt and a child on another machine are left alone', async () => {
  await inHome(async (space) => {
    const herdr = await startFakeHerdr();
    try {
      const parent = emptyParent('pi', 'quiet-in-doubt', space.home, { herdrSocket: herdr.socketPath });
      parent.children.push(
        child('bbbb2222', 'moving', 'w6:p1', { moving: { from: 'local', to: 'child-box', since: new Date(Date.now() - 1_000).toISOString(), until: new Date(Date.now() + 60_000).toISOString(), verb: 'move', state: 'live' } }),
        child('cccc3333', 'restarting', 'w6:p2', { restartInDoubt: { host: 'child-box', requestId: 'r1', at: new Date(Date.now() - 1_000).toISOString(), oldPane: 'w6:p2', error: 'the relay dropped', launch: {} } }),
        child('dddd4444', 'far-child', 'w2:p3', { host: 'child-box' }),
      );
      saveParent(parent);
      const daemon = await startDaemon({ socketPath: space.socket, home: space.home, herdr: () => new HerdrClient({ socketPath: herdr.socketPath }) });
      try {
        await herdr.waitFor('pane.list');
        // A second pass is asked for once this one ends, so read the record after it settled.
        await new Promise((resolve) => setTimeout(resolve, 50));
        for (const live of readParent(parent.id)?.children ?? []) assert.equal(live.exitedAt, undefined, `${live.name} must stay live`);
        assert.deepEqual(Outbox.load(parent.id).pending(), []);
      } finally {
        await daemon.close();
      }
    } finally {
      await herdr.stop();
    }
  });
});

test('a record a resume rewrote while the pass asked herdr is left to that resume', async () => {
  await inHome(async (space) => {
    const parent = emptyParent('pi', 'quiet-resumed', space.home, { herdrSocket: path.join(space.home, 'herdr-of-its-hello.sock') });
    parent.children.push(child('eeee5555', 'resumed', 'w4V:p1'));
    saveParent(parent);
    let rewrote = false;
    const herdr = await startFakeHerdr({
      respond: (request) => {
        if (request.method !== 'pane.list') return undefined;
        // A resume writes the record while the pass holds the list it asked for,
        // so the pane the record names now is younger than that answer.
        if (!rewrote) {
          rewrote = true;
          const current = readParent(parent.id);
          const before = current?.children[0];
          if (current && before) {
            current.children[0] = { ...before, paneId: 'w9:p1', resumedAt: new Date().toISOString() };
            saveParent(current);
          }
        }
        return { result: { type: 'pane_list', panes: [] } };
      },
    });
    let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    try {
      daemon = await startDaemon({ socketPath: space.socket, home: space.home, herdr: () => new HerdrClient({ socketPath: herdr.socketPath }) });
      await until('the pass to ask herdr', () => (rewrote ? true : undefined));
      await new Promise((resolve) => setTimeout(resolve, 50));
      const held = readParent(parent.id)?.children[0];
      assert.equal(held?.paneId, 'w9:p1');
      assert.equal(held?.exitedAt, undefined, 'a resume named a pane younger than the list this pass read');
      assert.deepEqual(Outbox.load(parent.id).pending(), []);
    } finally {
      await daemon?.close();
      await herdr.stop();
    }
  });
});

test('a service closes, its pane then goes away, and the quiet pass records the exit', async () => {
  await inHome(async (space) => {
    const panes = ['w74:p36'];
    const herdr = await startFakeHerdr({ respond: panesFrom(panes) });
    let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    let client: DaemonClient | undefined;
    try {
      const parent = emptyParent('pi', 'quiet-close', space.home);
      parent.children.push(child('b1f0e094964a4063', 'pr-179', 'w74:p36'));
      saveParent(parent);
      daemon = await startDaemon({ socketPath: space.socket, home: space.home, factory: fakeFactory, herdr: () => new HerdrClient({ socketPath: herdr.socketPath }) });
      client = await DaemonClient.connect(hello('quiet-close', space.home, herdr.socketPath), { home: space.home, spawn: false });
      assert.deepEqual(daemon.parents(), [parent.id], 'the session has a service while it is connected');
      assert.equal(readParent(parent.id)?.children[0]?.exitedAt, undefined);
      panes.length = 0;
      await client.close();
      const exited = await until('the exit after the session closed', () => (readParent(parent.id)?.children[0]?.exitedAt ? readParent(parent.id)?.children[0] : undefined));
      assert.equal(exited.paneEnd?.how, 'missing');
      const pending = Outbox.load(parent.id).pending();
      assert.equal(pending.length, 1);
      assert.equal(pending[0]?.text, 'pr-179 (w74:p36) exited.');
    } finally {
      await client?.close().catch(() => {});
      await daemon?.close();
      await herdr.stop();
    }
  });
});

test('a daemon that closes stops its quiet pass, so a session it never served keeps its pane', async () => {
  await inHome(async (space) => {
    const herdr = await startFakeHerdr({ respond: panesFrom([]) });
    // The start's pass reads herdr's agents; holding that read keeps the pass in flight across the close.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    class Held extends HerdrClient {
      override async agentList(): ReturnType<HerdrClient['agentList']> {
        await held;
        return super.agentList();
      }
    }
    try {
      const daemon = await startDaemon({ socketPath: space.socket, home: space.home, factory: fakeFactory, herdr: () => new Held({ socketPath: herdr.socketPath }) });
      await daemon.close();
      // A session the next daemon on this home serves: its pane is that daemon's to judge, never this closed one's.
      const later = emptyParent('pi', 'served-next', space.home, { paneId: 'w1:p9', herdrSocket: herdr.socketPath });
      saveParent(later);
      release();
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(readParent(later.id)?.paneEnd, undefined, 'the closed daemon wrote a pane end');
    } finally {
      release();
      await herdr.stop();
    }
  });
});
