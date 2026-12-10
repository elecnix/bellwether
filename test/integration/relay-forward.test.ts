// Tier 2: a report whose parent's daemon never dials in (issue #310). The
// parent's daemon records that the child exited; the session resumes in the
// same pane and keeps reporting, and its reports wait in the outbox of the
// machine that runs it. Nothing collects them, because the parent's daemon has
// no live child there and so never opens a link. That machine's own link to the
// parent's machine, held for a child of its own, now carries the report over.
//
// Two machines are two Bellwether homes in one temporary root, joined by the
// fake ssh. This process is the child's machine; the parent's daemon starts
// from the bridge the link runs there, as it would in use.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { emptyParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { spoolPath } from '../../src/core/paths.ts';
import { RELAY_SCHEMA, listForwards, saveForward, saveRelayRecord } from '../../src/core/relay-records.ts';
import type { ChildRecord, SpoolReport } from '../../src/core/types.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { installFakeSsh } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';
import type { MachineProfile } from '../../src/core/machine.ts';

const PARENT_ID = 'claude-code-the-parent';
const CHILD_ID = 'c-quiet';
const MAC_PARENT = 'pi-on-the-mac';
const RECEIPT = 'rp-0123456789abcdef';

interface World {
  root: string;
  parentHome: string;
  childHome: string;
  logs: string[];
}

/** Run `fn` with this process's Bellwether home pointed at `home`. */
function inHome<T>(home: string, fn: () => T): T {
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  try {
    return fn();
  } finally {
    process.env['BELLWETHER_HOME'] = previous;
  }
}

function world(t: test.TestContext): World {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-forward-'));
  // The removal runs after every hook this case registers, so a client it closes last cannot reopen a daemon (issue #468).
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [parentHome, childHome]) fs.mkdirSync(home, { recursive: true });
  const ssh = installFakeSsh(t, root, {
    'parent-box': { home: parentHome, userHome: path.dirname(parentHome) },
    'child-box': { home: childHome, userHome: path.dirname(childHome) },
  });
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  const logs: string[] = [];
  t.after(async () => {
    await stopDaemonsUnder(root, parentHome);
    await stopDaemonsUnder(root, childHome);
    await ssh.drop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  // The child's machine holds a link of its own to the parent's machine, for a
  // child of its own that runs there (issue #190). That link is what the
  // report can ride.
  inHome(childHome, () => {
    const mac = saveParent(emptyParent('pi', 'the-mac', '/mac'));
    upsertChild(mac.id, { ...childOf('c-on-parent-box'), host: 'parent-box' });
    saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: 'first-mate', kind: 'claude', parentId: PARENT_ID, paneId: 'w1:p5', session: 'sess-far-0001', registeredAt: new Date().toISOString(), adopted: true });
    saveForward({ receipt: RECEIPT, childId: CHILD_ID, parentId: PARENT_ID, status: 'progress', text: 'Three quarters through the migration.', at: '2026-11-28T16:04:54.000Z' });
  });
  // The parent's machine holds the record, and it marks the child exited: that
  // is why its daemon never dials the child's machine again.
  inHome(parentHome, () => {
    const parent = saveParent(emptyParent('claude-code', 'the-parent', '/parent', { paneId: 'w1:p1' }));
    assert.equal(parent.id, PARENT_ID);
    upsertChild(PARENT_ID, { ...childOf(CHILD_ID), host: 'child-box', exitedAt: '2026-11-28T16:04:25.000Z', paneEnd: { pane: 'w1:p5', how: 'exited', at: '2026-11-28T16:04:25.000Z' } });
  });
  process.env['BELLWETHER_HOME'] = childHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(childHome, 'daemon.sock');
  return { root, parentHome, childHome, logs };
}

function childOf(id: string): ChildRecord {
  return { id, name: `child-${id}`, kind: 'claude', harness: 'claude-code', paneId: 'w9:p1', host: 'local', tabId: 'w9:t1', workspaceId: 'w9', origin: 'spawn', cwd: '/far/work', startedAt: new Date().toISOString(), lastStatus: 'idle', statusChangedAt: new Date().toISOString(), lastBusyAt: new Date().toISOString(), session: { kind: 'id', value: 'sess-machine-0001' }, depth: 1 };
}

function spoolOf(home: string, parentId: string): SpoolReport[] {
  const file = inHome(home, () => spoolPath(parentId));
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as SpoolReport);
}

async function until<T>(what: string, check: () => T | undefined, timeoutMs = 20_000, state?: () => unknown): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${state ? `; last seen: ${JSON.stringify(state())}` : ''}`);
    await delay(50);
  }
}

const resolve = async (label: string): Promise<MachineProfile> => ({ id: label, label, target: label, session: 'default', enabled: true });

// Issue #310. Trace: the child exits, its session resumes in the same pane and
// reports, the parent's daemon never dials the child's machine, and the link the
// child's machine holds for a child of its own carries the report.
test('a report waits for a parent whose daemon never dials in, and the link this machine holds carries it once', async (t) => {
  const w = world(t);
  const links = new RelayLinks({ resolve, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, heartbeatMs: 5_000, log: (line) => w.logs.push(line) });
  const daemon = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, links, log: (line) => w.logs.push(line), pruneEveryMs: false });
  t.after(() => daemon.close());

  const spool = await until('the report to reach the parent on the other machine', () => (spoolOf(w.parentHome, PARENT_ID).length ? spoolOf(w.parentHome, PARENT_ID) : undefined), 30_000, () => w.logs.slice(-8));
  assert.deepEqual(spool.map((entry) => [entry.receipt, entry.childId, entry.text]), [[RECEIPT, CHILD_ID, 'Three quarters through the migration.']]);
  // The parent writes its spool entry before it answers, and this machine drops
  // the entry once that answer comes back over the link. A slow runner can read
  // the outbox inside that round trip, so the drain is what to wait for: on
  // 2026-11-29 the ci run for bc170d3 failed here on a runner that did.
  const released = await until('the outbox to release the report the parent took', () => {
    const waiting = inHome(w.childHome, () => listForwards());
    return waiting.length ? undefined : waiting;
  }, 10_000, () => inHome(w.childHome, () => listForwards()));
  assert.deepEqual(released, [], 'the outbox no longer holds the report');
  assert.ok(w.logs.some((line) => line.includes(`machine parent-box took report ${RECEIPT} from child ${CHILD_ID}`)), w.logs.slice(-10).join('\n'));

  // Nothing offers it again: the report has left the outbox, so the next
  // connection finds nothing to hand over.
  await delay(500);
  assert.deepEqual(spoolOf(w.parentHome, PARENT_ID).map((entry) => entry.receipt), [RECEIPT], 'the parent received one copy');
  assert.equal(w.logs.filter((line) => line.includes(`took report ${RECEIPT} from child ${CHILD_ID} for parent`)).length, 1, w.logs.slice(-12).join('\n'));
});
