// Tier 2: the daemon is the only writer of a relay record (issue #486, decision
// 2 of docs/storage.md). `bellwether relay-register` and `relay-cleanup` run on
// the child's machine as processes of their own, which a parent's daemon starts
// over SSH. Each used to read the record and replace it whole beside the
// daemon, so a write the daemon made between the two was lost.
//
// The child's machine is one Bellwether home with its daemon in this process.
// The verbs run as real processes, with a preload that holds each one at the
// moment it would replace the record itself, so a case opens the window the
// issue walks through and lets the daemon act inside it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { RELAY_SCHEMA, listForwards, readRelayRecord, saveForward, saveRelayRecord, type RelayRecord } from '../../src/core/relay-records.ts';
import { formatRequest } from '../../src/daemon/protocol.ts';
import { RelayOutbox } from '../../src/daemon/relay.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type ParentService } from '../../src/daemon/server.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');
const PAUSE = path.resolve(import.meta.dirname, '../fixtures/pause-relay-write.ts');
const PARENT_ID = 'claude-code-the-parent';

interface Machine {
  root: string;
  home: string;
  socket: string;
  pause: string;
  logs: string[];
}

function stubService(): ParentService {
  return { tool: async (name) => `the session service ran ${name}`, markRead: () => {}, onEvents: () => {}, pending: () => [], watchPane: () => () => {}, stop: () => {} };
}

/** The child's machine: a home, and its daemon in this process. */
async function childMachine(t: test.TestContext): Promise<Machine> {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-relay-writer-'));
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const home = path.join(root, 'child', '.bellwether');
  const pause = path.join(root, 'pause');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(pause);
  const socket = path.join(home, 'daemon.sock');
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = home;
  process.env['BELLWETHER_DAEMON_SOCKET'] = socket;
  const logs: string[] = [];
  const links = new RelayLinks({ resolve: async (label) => { throw new Error(`the child's daemon tried to resolve ${label}`); }, log: (line) => logs.push(line) });
  const daemon = await startDaemon({ socketPath: socket, home, factory: () => stubService(), relayOutbox: new RelayOutbox({ ackWaitMs: 200, log: (line) => logs.push(line) }), links, log: (line) => logs.push(line) });
  t.after(async () => {
    await daemon.close();
    await stopDaemonsUnder(root);
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  return { root, home, socket, pause, logs };
}

/** Run a bellwether verb as the parent's SSH call would, held at any relay record write of its own. */
function runVerb(m: Machine, argv: string[], stdin?: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env = { ...process.env, BELLWETHER_HOME: m.home, BELLWETHER_DAEMON_SOCKET: m.socket, BELLWETHER_PAUSE_DIR: m.pause };
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', PAUSE, CLI, ...argv], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdin.end(stdin ?? '');
  return new Promise((resolve) => child.on('close', (status) => resolve({ status, stdout, stderr })));
}

/** The parent's daemon acknowledges a report, as it does over the relay link. */
async function acknowledge(m: Machine, receipt: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    // The frame stands for the daemon that serves the parent, which says so now that an ownerless answer waits (issue #819).
    const socket = net.createConnection(m.socket, () => socket.end(formatRequest({ type: 'relay-ack', receipt, owner: true }), () => resolve()));
    socket.once('error', reject);
  });
  // The ack has no reply: the daemon has taken it once the report has left its outbox.
  for (let i = 0; i < 200 && listForwards().some((entry) => entry.receipt === receipt); i += 1) await delay(10);
  assert.equal(listForwards().some((entry) => entry.receipt === receipt), false, 'the daemon took the acknowledgement');
}

/** Wait until either the verb holds at its own write or it ends without one. */
async function pausedOrDone<T>(m: Machine, run: Promise<T>): Promise<'paused' | 'done'> {
  let done = false;
  void run.then(() => (done = true));
  for (;;) {
    if (fs.existsSync(path.join(m.pause, 'paused'))) return 'paused';
    if (done) return 'done';
    await delay(5);
  }
}

function relayRecord(childId: string, extra: Partial<RelayRecord> = {}): RelayRecord {
  return { schema: RELAY_SCHEMA, childId, name: `child-${childId}`, kind: 'claude', parentId: PARENT_ID, registeredAt: new Date().toISOString(), ...extra };
}

// The issue's first race: a child sends its final report and exits at once.
// The parent's daemon starts relay-cleanup over SSH, which counts one waiting
// report, and the acknowledgement of that report arrives before cleanup writes.
test('a relay-cleanup that meets the last acknowledgement leaves no record that claims a report still waits', async (t) => {
  const m = await childMachine(t);
  saveRelayRecord(relayRecord('c-last', { unforwarded: 1 }));
  saveForward({ receipt: 'rp-last', childId: 'c-last', parentId: PARENT_ID, status: 'done', text: 'finished', at: new Date().toISOString() });

  const cleanup = runVerb(m, ['relay-cleanup', '--child', 'c-last']);
  const where = await pausedOrDone(m, cleanup);
  // The acknowledgement lands while cleanup holds the record it read, when it writes one of its own.
  await acknowledge(m, 'rp-last');
  fs.writeFileSync(path.join(m.pause, 'go'), '');
  const result = await cleanup;
  assert.equal(result.status, 0, result.stderr);

  const record = readRelayRecord('c-last');
  assert.equal(listForwards().length, 0, 'the report arrived');
  assert.ok(!record?.unforwarded, `no record claims a report still waits: ${JSON.stringify(record)}`);
  assert.equal(fs.existsSync(path.join(m.pause, 'touched')), false, `relay-cleanup wrote the record from its own process (${where}): ${fs.existsSync(path.join(m.pause, 'touched')) ? fs.readFileSync(path.join(m.pause, 'touched'), 'utf8') : ''}`);
});

// A resume, or the resume that ends a move or a teleport, runs relay-register
// again for the same child id. The record it meets holds what the daemon kept
// for the earlier run. The registration overwrites only what describes the new
// run, and every field a daemon path owns stays until that path ends it.
test('a resume\'s relay-register keeps the daemon\'s fields, counts the waiting reports and drops the retirement', async (t) => {
  const m = await childMachine(t);
  const grant = { request: 'sr-1', name: 'API_KEY', kid: 'k1', decline: true, reason: 'no' };
  saveRelayRecord(relayRecord('c-back', {
    retiredAt: '2026-12-01T00:00:00.000Z',
    brief: path.join(m.root, 'old', '.bellwether', 'brief-c-back.md'),
    adopted: true,
    paneId: 'w1:p9',
    session: 'old-session',
    lastForwardedAt: '2026-12-01T00:00:00.000Z',
    pushed: [{ id: 'm-1', via: 'claude-code' }],
    messages: [{ id: 'm-1', text: 'hello', from: PARENT_ID, at: '2026-12-01T00:00:00.000Z' }],
    secretGrants: [grant],
    secretInstance: 'adapter-1',
    servedFrom: { host: 'parent-box', at: '2026-12-01T00:00:00.000Z' },
  }));
  saveForward({ receipt: 'rp-earlier', childId: 'c-back', parentId: PARENT_ID, status: 'progress', text: 'halfway', at: new Date().toISOString() });
  saveForward({ receipt: 'rp-read', childId: 'c-back', parentId: PARENT_ID, status: 'progress', text: '', messageRead: 'm-0', at: new Date().toISOString() });

  const register = runVerb(m, ['relay-register', '--child', 'c-back', '--name', 'back', '--kind', 'claude', '--parent', PARENT_ID]);
  const where = await pausedOrDone(m, register);
  fs.writeFileSync(path.join(m.pause, 'go'), '');
  const result = await register;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(where, 'done', `relay-register wrote the record from its own process: ${fs.existsSync(path.join(m.pause, 'touched')) ? fs.readFileSync(path.join(m.pause, 'touched'), 'utf8') : ''}`);

  const record = readRelayRecord('c-back');
  assert.ok(record);
  assert.equal(record.name, 'back', 'the new run names the child');
  assert.equal(record.retiredAt, undefined, 'the child runs again');
  assert.equal(record.brief, undefined, 'the new run brought no brief');
  assert.equal(record.adopted, undefined);
  assert.equal(record.paneId, undefined);
  assert.equal(record.session, undefined);
  assert.equal(record.unforwarded, 1, 'one report of the earlier run still waits; a read is no report');
  assert.deepEqual(record.pushed, [{ id: 'm-1', via: 'claude-code' }], 'a relay-message-again still finds what was pushed');
  assert.deepEqual(record.messages?.map((message) => message.id), ['m-1']);
  assert.deepEqual(record.secretGrants, [grant], "the new adapter's hello ends the earlier grants, so they wait for it");
  assert.equal(record.secretInstance, 'adapter-1');
  assert.equal(record.lastForwardedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(record.servedFrom?.host, 'parent-box');
});

// The verbs need the daemon's request. A daemon that predates it answers
// unknown_type, and the verb refuses by name rather than write the record
// beside it.
test('relay-register and relay-cleanup refuse by name against a daemon that predates them, and write nothing', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-relay-writer-'));
  tree(t, root);
  const home = path.join(root, '.bellwether');
  fs.mkdirSync(home, { recursive: true });
  const socketPath = path.join(home, 'daemon.sock');
  // An older daemon: it answers every request this release added with unknown_type, and keeps no lock this test could hand over.
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line) as { type: string; id?: string };
        socket.write(`${JSON.stringify({ type: 'error', code: 'unknown_type', message: `unknown request type ${JSON.stringify(request.type)}`, ...(request.id ? { id: request.id } : {}) })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const m: Machine = { root, home, socket: socketPath, pause: path.join(root, 'pause'), logs: [] };
  fs.mkdirSync(m.pause);

  const register = await runVerb(m, ['relay-register', '--child', 'c-old', '--name', 'old', '--kind', 'claude', '--parent', PARENT_ID, '--brief-stdin', 'yes'], 'the task');
  assert.equal(register.status, 1);
  assert.match(register.stderr, /^bellwether relay-register: `relay-register` needs protocol \d+ \(Bellwether \d+\.\d+\.\d+\)/m);
  const cleanup = await runVerb(m, ['relay-cleanup', '--child', 'c-old']);
  assert.equal(cleanup.status, 1);
  assert.match(cleanup.stderr, /^bellwether relay-cleanup: `relay-cleanup` needs protocol \d+ \(Bellwether \d+\.\d+\.\d+\)/m);
  assert.equal(fs.existsSync(path.join(home, 'relay', 'children')), false, 'neither verb wrote a relay record beside the daemon');
  assert.equal(fs.existsSync(path.join(m.pause, 'touched')), false);
  // The refusal comes before the files a harness opens, so none is left with no record to remove it by.
  assert.deepEqual(['mcp', 'claude-settings', 'prompts'].filter((dir) => fs.existsSync(path.join(home, dir)) && fs.readdirSync(path.join(home, dir)).length > 0), [], 'a refused register leaves no brief, MCP config or settings');
});
