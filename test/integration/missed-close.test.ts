// Tier 2: a pane that herdr closed without the watcher hearing of it. A
// subscription that stays open after its far end stopped sending, as an SSH
// connection that went quiet does, delivers no `pane_closed`, so the record
// kept reading as working and the stuck and inactivity backstops kept raising
// alerts about a pane herdr no longer had. Before such an alert goes out, the
// watcher now asks herdr for the pane once, and a pane herdr no longer lists
// ends the child's record as an exit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { startFakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { paneReadAnswer } from '../fixtures/ghost-screens.ts';

const PANE = 'w2:p56';
const TAB = 'w2:t56';
const FAR = 'far-box';
const MINUTE = 60_000;
const LIMITS = { idleMs: 40, blockedMs: 20, stuckMs: 2 * MINUTE, inactiveMs: 3 * MINUTE };
const START = Date.parse('2026-12-04T15:00:00.000Z');

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** herdr's side: one working pane, which a case removes without sending any event. */
class Far {
  gone = false;
  respond = (request: RecordedRequest): { result: unknown } | { error: { code: string; message: string } } | undefined => {
    const info = { pane_id: PANE, workspace_id: 'w2', tab_id: TAB, agent: 'claude', name: 'kid', agent_status: 'unknown', completion_seq: 1, state_change_seq: 1 };
    if (request.method === 'pane.list') return { result: { type: 'pane_list', panes: this.gone ? [] : [{ pane_id: PANE, tab_id: TAB }] } };
    if (request.method === 'session.snapshot') return { result: { type: 'session_snapshot', snapshot: { panes: [], agents: this.gone ? [] : [info] } } };
    if (request.method === 'agent.list') return { result: { type: 'agent_list', agents: this.gone ? [] : [info] } };
    if (request.method === 'agent.get') return this.gone ? { error: { code: 'pane_not_found', message: `pane ${PANE} not found` } } : { result: { type: 'agent_info', agent: info } };
    if (request.method === 'pane.read') return this.gone ? { error: { code: 'pane_not_found', message: `pane ${PANE} not found` } } : { result: paneReadAnswer(request.params, 'the same screen, always', PANE) };
    return undefined;
  };
}

async function rig(t: test.TestContext, host: string): Promise<{ far: Far; published: OutboxEntry[]; advance: (ms: number) => void; child: () => ChildRecord | undefined }> {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-missed-close-')));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  const far = new Far();
  const fake = await startFakeHerdr({ respond: far.respond });
  const client = new HerdrClient({ socketPath: fake.socketPath });
  let now = START;
  const at = new Date(START - MINUTE).toISOString();
  const record = emptyParent('claude-code', 'missed-close', home, { workspaceId: 'w1' });
  record.children.push({ id: '6a3f07e92fb6c9e2', name: 'bw-inactive-backoff', kind: 'claude', harness: 'claude-code', paneId: PANE, tabId: TAB, host, origin: 'spawn', startedAt: at, lastStatus: 'unknown', statusChangedAt: at, lastBusyAt: at, depth: 1, completionSeq: 1, stateChangeSeq: 1 });
  const parent = saveParent(record);
  const published: OutboxEntry[] = [];
  const watcher = new Watcher({
    client,
    clientFor: async () => client,
    parentId: parent.id,
    limits: LIMITS,
    tickMs: 15,
    screenPollMs: 0,
    now: () => now,
    cleanupRemote: async () => {},
    onEntries: (entries) => {
      for (const entry of entries) if (!published.some((seen) => seen.receipt === entry.receipt)) published.push(entry);
    },
  });
  watcher.start();
  await fake.waitFor('events.subscribe');
  t.after(async () => {
    watcher.stop();
    await fake.stop();
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return {
    far,
    published,
    advance: (ms) => {
      now += ms;
    },
    child: () => readParent(parent.id)?.children.find((entry) => entry.id === '6a3f07e92fb6c9e2'),
  };
}

for (const host of [FAR, 'local']) {
  test(`a pane herdr closed with no event ends the record at the next stuck check, with no stuck or inactivity alert (${host === 'local' ? 'this machine' : 'another machine'})`, async (t) => {
    const r = await rig(t, host);
    // The subscription stays open and says nothing: herdr drops the pane, and no pane_closed arrives.
    r.far.gone = true;
    r.advance(4 * MINUTE);
    await until('the exit', () => Boolean(r.child()?.exitedAt));
    await sleep(100);
    const events = r.published.map((entry) => entry.event);
    assert.ok(events.includes('exited'), `the parent hears the exit: ${events.join(', ')}`);
    assert.ok(!events.includes('stuck'), `no stuck alert for a pane herdr no longer has: ${events.join(', ')}`);
    assert.ok(!events.includes('inactive'), `no inactivity alert for it either: ${events.join(', ')}`);
    assert.equal(r.child()?.paneEnd?.how, 'missing');
  });
}

test('a pane herdr still lists keeps its stuck alert, and the record stays live', async (t) => {
  const r = await rig(t, FAR);
  r.advance(2 * MINUTE + 1_000);
  await until('the stuck alert', () => r.published.some((entry) => entry.event === 'stuck'));
  assert.equal(r.child()?.exitedAt, undefined);
});
