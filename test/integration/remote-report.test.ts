// Tier 2: a report from a child on another machine. Two machines are two
// Bellwether homes in one temporary root, joined by a fake ssh on PATH that
// runs each remote command against the home assigned to its target.
//
// The parent dials out. Its daemon runs in this process and holds one SSH
// connection to the child's machine, which runs `bellwether relay-bridge`
// there; the bridge starts that machine's daemon when none runs, as it would
// in use. The child's machine never runs ssh, which the fake ssh proves by
// recording every target it was asked for.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { pickMachine } from '../../src/core/machine.ts';
import { registryPath, relayChildPath, relayHostsPath, relayOutboxDir, spoolPath } from '../../src/core/paths.ts';
import { PI_EXTENSION_ENV, piExtensionEntry } from '../../src/core/pi-extension.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, listForwards, readRelayRecord, saveForward, saveRelayRecord, type RelayRecord } from '../../src/core/relay-records.ts';
import { mcpConfigPath } from '../../src/core/paths.ts';
import { BELLWETHER_BUILD_ID, BELLWETHER_VERSION } from '../../src/core/version.ts';
import { parseRegistration, remoteOps, type RemoteRegistration } from '../../src/core/remote.ts';
import { spawnBrief, spawnChild } from '../../src/core/spawn.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';
import type { ChildRecord, SpoolReport } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient, postReport } from '../../src/daemon/client.ts';
import { DAEMON_PROTOCOL, MAX_DAEMON_FRAME_BYTES, formatReply, formatRequest } from '../../src/daemon/protocol.ts';
import { RelayOutbox } from '../../src/daemon/relay.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type Daemon, type ParentService } from '../../src/daemon/server.ts';
import { runBellwetherTool } from '../../src/integrations/tools.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr, takesTypedLine, type FakeHerdrOptions, harnessStarts, harnessStart } from '../fixtures/fake-herdr.ts';
import { ABSENT_HOME, ENV_HARNESS_FILE, ENV_KIND, KEY_FILE, READY } from '../fixtures/far-env-harness.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { paneReadAnswer } from '../fixtures/ghost-screens.ts';
import { tree } from '../fixtures/tree.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');
const PARENT_ID = 'claude-code-the-parent';

interface World {
  root: string;
  /** The parent's machine: this process. */
  parentHome: string;
  /** The child's machine, reached as `child-box`. */
  childHome: string;
  ssh: FakeSsh;
  logs: string[];
  /** Run at the end of the case, newest first, so a client closes before its daemon. */
  closers: (() => Promise<void> | void)[];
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

function world(t: test.TestContext, here: 'parent' | 'child' = 'parent', childEnv?: Record<string, string>): World {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-relay-'));
  // The removal runs after every hook this case registers, so a client it closes last cannot reopen a daemon (issue #468).
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  // `parent-box` is reachable too, so a hop toward it would succeed and be seen, not fail unseen.
  const ssh = installFakeSsh(t, root, {
    'child-box': { home: childHome, userHome: path.dirname(childHome), ...(childEnv ? { env: childEnv } : {}) },
    'parent-box': { home: parentHome, userHome: path.dirname(parentHome) },
  });
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  const local = here === 'parent' ? parentHome : childHome;
  process.env['BELLWETHER_HOME'] = local;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(local, 'daemon.sock');
  const closers: (() => Promise<void> | void)[] = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await stopDaemonsUnder(root, childHome);
    // Last, so nothing left running can start another helper while the tree is removed.
    await ssh.drop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  return { root, parentHome, childHome, ssh, logs: [], closers };
}

function childRecord(id: string, host: string): ChildRecord {
  const at = new Date().toISOString();
  return { id, name: `child-${id}`, kind: 'claude', harness: 'claude-code', paneId: 'w1:p5', host, startedAt: at, lastStatus: 'working', statusChangedAt: at, lastBusyAt: at, depth: 1 };
}

/** The parent's machine holds the parent and a record of the child on `child-box`. */
function parentHolds(w: World, childId: string, extra: Partial<ChildRecord> = {}): void {
  inHome(w.parentHome, () => {
    if (!readParent(PARENT_ID)) saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
    upsertChild(PARENT_ID, { ...childRecord(childId, 'child-box'), ...extra });
  });
}

function relayRecord(childId: string): RelayRecord {
  return { schema: RELAY_SCHEMA, childId, name: `child-${childId}`, kind: 'claude', parentId: PARENT_ID, registeredAt: new Date().toISOString() };
}

/** The child's machine holds the relay record a spawn's `relay-register` writes there. */
function childHolds(w: World, childId: string): void {
  inHome(w.childHome, () => saveRelayRecord(relayRecord(childId)));
}

function spoolOf(home: string, parentId: string): SpoolReport[] {
  const file = inHome(home, () => spoolPath(parentId));
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as SpoolReport);
}

function waitingOn(home: string) {
  return inHome(home, () => listForwards());
}

/** A session service that must never be reached: the relay answers first, or the test says so. */
function stubService(): ParentService {
  return {
    tool: async (name) => `the session service ran ${name}`,
    markRead: () => {},
    onEvents: () => {},
    pending: () => [],
    watchPane: () => () => {},
    stop: () => {},
  };
}

const machines = async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true });

function links(w: World, options: Partial<ConstructorParameters<typeof RelayLinks>[0]> = {}): RelayLinks {
  return new RelayLinks({ resolve: machines, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, log: (line) => w.logs.push(line), ...options });
}

/** The parent's daemon, in this process, which dials out to every host its children run on. */
async function parentDaemon(w: World, relayLinks = links(w)): Promise<{ daemon: Daemon; links: RelayLinks }> {
  const daemon = await startDaemon({ socketPath: path.join(w.parentHome, 'daemon.sock'), home: w.parentHome, factory: () => stubService(), links: relayLinks, log: (line) => w.logs.push(line) });
  w.closers.push(() => daemon.close());
  return { daemon, links: relayLinks };
}

/** The child's daemon, in this process, for a case that runs on the child's machine. */
async function childDaemon(w: World): Promise<Daemon> {
  const outbox = new RelayOutbox({ ackWaitMs: 200, log: (line) => w.logs.push(line) });
  // No machine resolver at all: this daemon holds no remote child, and must never dial anything.
  const noLinks = links(w, { resolve: async (label) => { throw new Error(`the child's daemon tried to resolve ${label}`); } });
  const daemon = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), relayOutbox: outbox, links: noLinks, log: (line) => w.logs.push(line) });
  w.closers.push(() => daemon.close());
  return daemon;
}

/** The child's own Bellwether server, as the spawn's MCP config starts it. */
async function childClient(w: World, childId: string): Promise<DaemonClient> {
  const client = await DaemonClient.connect(
    { harness: 'claude-code', session: `session-${childId}`, cwd: '/work', host: 'child-box', depth: 1, herdrSocket: path.join(w.root, 'no-herdr.sock'), childId, paneId: 'w1:p5' },
    { home: w.childHome, socketPath: path.join(w.childHome, 'daemon.sock'), spawn: false },
  );
  w.closers.push(() => client.close());
  return client;
}

/** The child reports from its own machine, through that machine's daemon, as `parent_report` does. */
function childReports(w: World, childId: string, status: string, text: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = { ...process.env, BELLWETHER_HOME: w.childHome, BELLWETHER_DAEMON_SOCKET: path.join(w.childHome, 'daemon.sock') };
  return new Promise((resolve) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'report', '--child', childId, '--status', status, '--text', text], { env, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : 1) : 0, stdout, stderr });
    });
  });
}

/** `bellwether doctor` on the parent's machine, with herdr pointed at nothing. */
function doctor(w: World): Promise<string> {
  const env = { ...process.env, BELLWETHER_HOME: w.parentHome, BELLWETHER_DAEMON_SOCKET: path.join(w.parentHome, 'daemon.sock'), HERDR_SOCKET_PATH: path.join(w.root, 'no-herdr.sock') };
  return new Promise((resolve) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'doctor'], { env, encoding: 'utf8' }, (_error, stdout) => resolve(stdout));
  });
}

/** Wait for `check`. A timeout names what it waited for, and `state` says what it saw instead. */
async function until(check: () => boolean, what: string, timeoutMs = 20_000, state?: () => unknown): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${state ? `; last seen: ${JSON.stringify(state())}` : ''}`);
    await delay(25);
  }
}

function connected(relayLinks: RelayLinks, host = 'child-box'): boolean {
  return relayLinks.state(host)?.status === 'connected';
}

test('a report written on the child while the parent is connected is delivered once, and the child never dials out', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-live');
  childHolds(w, 'c-live');
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => connected(relayLinks), 'the parent to connect to child-box');

  const body = `--not-a-flag it's "done"\nsecond line $HOME \`id\``;
  const posted = await childReports(w, 'c-live', 'done', body);
  assert.equal(posted.code, 0, posted.stderr);
  assert.match(posted.stdout, /Reported done to the parent on another machine, as child-c-live/);

  const landed = spoolOf(w.parentHome, PARENT_ID);
  assert.equal(landed.length, 1);
  assert.equal(landed[0]?.text, body);
  assert.equal(landed[0]?.childId, 'c-live');
  assert.equal(landed[0]?.childName, 'child-c-live', "the name comes from the parent machine's record");
  assert.match(landed[0]?.receipt ?? '', /^rp-[0-9a-f]{16}$/);
  assert.deepEqual(waitingOn(w.childHome), [], 'the child acknowledged it and cleared its outbox');

  assert.deepEqual([...new Set(w.ssh.targets())], ['child-box'], 'every ssh call went from the parent to the child');
  assert.deepEqual(w.ssh.remoteCalls().map((call) => [call.target, call.argv[0]]), [['child-box', 'relay-bridge']], 'one bridge, nothing run on the parent');
  assert.equal(w.ssh.calls().length, 1, 'one connection carried it');
  assert.ok(w.logs.some((line) => line.includes('connected to machine child-box')), w.logs.join('\n'));
});

test('a report written while the connection is down is delivered once on reconnect, and doctor says so', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-down');
  childHolds(w, 'c-down');
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => connected(relayLinks), 'the first connection');
  const first = await doctor(w);
  assert.match(first, /ok\s+relay child-box: connected/);
  // The child's machine names its build in the relay hello, and doctor prints it, not only the version number.
  assert.equal(relayLinks.state('child-box')?.farBuild, BELLWETHER_BUILD_ID);
  assert.ok(first.includes(`running ${BELLWETHER_VERSION} build ${BELLWETHER_BUILD_ID}`), first);

  w.ssh.plan(Array.from({ length: 10_000 }, () => 'refuse' as const));
  assert.equal(await w.ssh.drop(), 1, 'the one open connection was cut');
  await until(() => relayLinks.state('child-box')?.status === 'reconnecting', 'the link to say reconnecting');
  await until(() => /refused/.test(relayLinks.state('child-box')?.lastError ?? ''), 'a refused reconnect');
  const down = await doctor(w);
  // A machine ssh cannot reach at all warns rather than failing, so a laptop that is off does not stop a release (issue #511).
  assert.match(down, /warn\s+relay child-box: unreachable[^\n]*Connection refused/);
  assert.doesNotMatch(down, /fail\s+relay child-box/);

  const posted = await childReports(w, 'c-down', 'progress', 'written while nobody listened');
  assert.equal(posted.code, 0, posted.stderr);
  assert.match(posted.stdout, /saved as rp-[0-9a-f]{16}/);
  assert.match(posted.stdout, /collects it when it connects/);
  assert.equal(waitingOn(w.childHome).length, 1, 'the report waits on the child machine');
  assert.deepEqual(spoolOf(w.parentHome, PARENT_ID), []);

  w.ssh.plan([]);
  const seen = () => ({ link: relayLinks.state('child-box'), waiting: waitingOn(w.childHome).length });
  await until(() => spoolOf(w.parentHome, PARENT_ID).length === 1, 'the report to arrive after the reconnect', 20_000, seen);
  await until(() => connected(relayLinks), 'the link to say connected');
  await until(() => waitingOn(w.childHome).length === 0, 'the child outbox to empty');
  assert.equal(spoolOf(w.parentHome, PARENT_ID)[0]?.text, 'written while nobody listened');
  const up = await doctor(w);
  assert.match(up, /ok\s+relay child-box: connected/);
  assert.match(up, /last drain/);
  assert.ok(relayLinks.state('child-box')?.lastDrainAt, 'the drain is on the state');
  assert.ok(w.logs.some((line) => /lost machine child-box/.test(line)), w.logs.join('\n'));
  assert.ok(!w.ssh.targets().includes('parent-box'), 'the child never dialled the parent');
  await delay(200);
  assert.equal(spoolOf(w.parentHome, PARENT_ID).length, 1, 'no second copy arrived later');
});

test('a far daemon drained on purpose is a stop, and doctor reads it as one (issue #432)', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-drained');
  childHolds(w, 'c-drained');
  // The retry waits a minute, so the case reads the stop it caused, not the attempt after it.
  const { links: relayLinks } = await parentDaemon(w, links(w, { initialDelayMs: 60_000, maxDelayMs: 60_000 }));
  await until(() => connected(relayLinks), 'the connection to child-box');

  // The far daemon drains for a hand-over and goes; its bridge leaves with it and ssh reports the bridge's own status.
  const drained = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const env = { ...process.env, BELLWETHER_HOME: w.childHome, BELLWETHER_DAEMON_SOCKET: path.join(w.childHome, 'daemon.sock') };
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'drain'], { env, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr }));
  });
  assert.equal(drained.code, 0, drained.stderr);
  assert.match(drained.stdout, /drained the daemon/);
  await until(() => relayLinks.state('child-box')?.lastStoppedAt !== undefined, 'the link to record the stop', 20_000, () => relayLinks.state('child-box'));

  const ended = relayLinks.state('child-box');
  assert.equal(ended?.lastError, undefined, 'a clean close is not an error');
  assert.equal(ended?.status, 'reconnecting', 'the link is still trying');
  assert.match(ended?.lastStopReason ?? '', /^the far daemon closed the connection, and ssh child-box exited with 0$/);

  // What a later daemon reads, and what doctor shows while the link is down.
  const kept = JSON.parse(fs.readFileSync(inHome(w.parentHome, () => relayHostsPath()), 'utf8')) as Record<string, { lastError?: string; lastStoppedAt?: string; lastStopReason?: string }>;
  assert.equal(kept['child-box']?.lastError, undefined, 'the stored record has an empty lastError');
  assert.equal(kept['child-box']?.lastStoppedAt, ended?.lastStoppedAt, 'and keeps the time of the stop');
  assert.match(kept['child-box']?.lastStopReason ?? '', /the far daemon closed the connection/);

  const line = await doctor(w);
  assert.match(line, /info\s+relay child-box: reconnecting[^\n]*stopped at \d{4}-\d\d-\d\dT[^\n]*the far daemon closed the connection/, line);
  assert.doesNotMatch(line, /last error/, 'nothing failed, so doctor names no error');
  assert.doesNotMatch(line, /fail\s+relay child-box/, 'a machine that stopped is not a failure to fix');
});

test('a report the parent accepted but never acknowledged arrives again on reconnect and is accepted once', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-dup');
  childHolds(w, 'c-dup');
  // The parent wrote it, and the connection died before the acknowledgement reached the child.
  const receipt = 'rp-0123456789abcdef';
  const at = new Date().toISOString();
  inHome(w.childHome, () => saveForward({ receipt, childId: 'c-dup', parentId: PARENT_ID, status: 'done', text: 'once only', at }));
  inHome(w.parentHome, () => fs.mkdirSync(path.dirname(spoolPath(PARENT_ID)), { recursive: true }));
  fs.appendFileSync(inHome(w.parentHome, () => spoolPath(PARENT_ID)), `${JSON.stringify({ parentId: PARENT_ID, childId: 'c-dup', childName: 'child-c-dup', paneId: 'w1:p5', status: 'done', text: 'once only', receipt, at, seq: 1 })}\n`);

  const { links: relayLinks } = await parentDaemon(w);
  await until(() => waitingOn(w.childHome).length === 0, 'the child to hear the acknowledgement');
  assert.ok(connected(relayLinks));
  assert.deepEqual(spoolOf(w.parentHome, PARENT_ID).map((entry) => entry.receipt), [receipt], 'one copy');
  assert.ok(w.logs.some((line) => line.includes(`${receipt}`) && line.includes('already accepted')), w.logs.join('\n'));
});

test('the receiving daemon accepts a duplicate receipt once from bellwether report', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-dup2');
  const env = { ...process.env, BELLWETHER_HOME: w.parentHome, BELLWETHER_DAEMON_SOCKET: path.join(w.parentHome, 'daemon.sock') };
  const run = () => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'report', '--parent', PARENT_ID, '--child', 'c-dup2', '--receipt', 'rp-0123456789abcdef', '--status', 'done', '--text', 'once only'], { env, encoding: 'utf8' });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Reported done/);
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already received/);
  assert.deepEqual(spoolOf(w.parentHome, PARENT_ID).map((entry) => [entry.receipt, entry.text]), [['rp-0123456789abcdef', 'once only']]);
  await stopDaemonsUnder(w.root, w.parentHome);
});

test("the child's daemon keeps a report for a remote parent on disk and runs no ssh at all", async (t) => {
  const w = world(t, 'child');
  saveRelayRecord(relayRecord('c-quiet'));
  await childDaemon(w);
  const client = await childClient(w, 'c-quiet');
  const text = await client.tool('parent_report', { status: 'done', text: 'kept here' });
  assert.match(text, /saved as rp-[0-9a-f]{16}/);
  assert.match(text, /Do not report it again/);
  await delay(300);
  assert.deepEqual(w.ssh.calls(), [], 'the child machine ran no ssh');
  const [entry, ...more] = listForwards();
  assert.equal(more.length, 0);
  assert.equal(entry?.text, 'kept here');
  assert.equal(entry?.parentId, PARENT_ID);
  assert.equal(readRelayRecord('c-quiet')?.unforwarded, 1, 'the relay record counts it');
  assert.equal(fs.statSync(path.join(relayOutboxDir(), `${entry?.receipt}.json`)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(relayOutboxDir()).mode & 0o777, 0o700);
  assert.equal(fs.statSync(relayChildPath('c-quiet')).mode & 0o777, 0o600);
});

test('a report too long for one relay line is refused on the child machine, and nothing is kept', async (t) => {
  const w = world(t, 'child');
  saveRelayRecord(relayRecord('c-big'));
  await childDaemon(w);
  // Quotes double in JSON, so this text fits the child's own request but not one relay line.
  const text = '"'.repeat(2_500_000);
  const outbox = new RelayOutbox({ ackWaitMs: 50 });
  await assert.rejects(outbox.report(relayRecord('c-big'), 'done', text), (error: Error) => {
    assert.match(error.message, /too long to cross to the parent's machine/);
    assert.match(error.message, /Nothing was saved/);
    return true;
  });
  assert.deepEqual(listForwards(), [], 'nothing waits that would cut every connection it is sent on');
  const fits = await outbox.report(relayRecord('c-big'), 'done', 'x'.repeat(1_000_000));
  assert.match(fits, /saved as/);
});

/** How many times the parent's daemon has dialled the child's machine. */
function dials(w: World): number {
  return w.ssh.targets().filter((target) => target === 'child-box').length;
}

test('a report that fits the child\'s request but escapes past one relay line does not make the parent reconnect in a loop', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-edge');
  childHolds(w, 'c-edge');
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => connected(relayLinks), 'the connection');

  // Quotes double when JSON encodes them. Pick the most that still fit the request the child's
  // daemon reads, so the same text, with the receipt, parent and time added, overflows one relay line.
  const request = (text: string) => formatRequest({ type: 'report', id: 'r1', protocol: DAEMON_PROTOCOL, report: { childId: 'c-edge', status: 'done', text } }).length;
  const overhead = request('');
  const text = '"'.repeat(Math.floor((MAX_DAEMON_FRAME_BYTES - overhead) / 2));
  assert.ok(request(text) <= MAX_DAEMON_FRAME_BYTES, 'the child\'s daemon accepts the request');
  const relayLine = formatReply({ type: 'relay-report', report: { receipt: 'rp-0123456789abcdef', childId: 'c-edge', parentId: PARENT_ID, status: 'done', text, at: new Date().toISOString() } }).length;
  assert.ok(relayLine > MAX_DAEMON_FRAME_BYTES, `the relay line is ${relayLine}, over ${MAX_DAEMON_FRAME_BYTES}`);

  const outcome = postReport({ childId: 'c-edge', status: 'done', text }, { home: w.childHome, socketPath: path.join(w.childHome, 'daemon.sock'), spawn: false }).then(
    (posted): { posted?: string; refused?: string } => ({ posted: posted.text }),
    (error: Error): { posted?: string; refused?: string } => ({ refused: error.message }),
  );
  // Long enough for several reconnects at a 50 to 200 ms backoff.
  await delay(2_000);
  assert.equal(dials(w), 1, `the parent dialled the child's machine ${dials(w)} times: the connection was cut and the same report came back`);
  assert.ok(connected(relayLinks), 'the one connection is still up');
  assert.ok(!w.logs.some((line) => /lost machine child-box/.test(line)), w.logs.filter((line) => /lost/.test(line)).join('\n'));

  const result = await outcome;
  assert.match(result.refused ?? '', /too long to cross to the parent's machine/, JSON.stringify(result).slice(0, 300));
  assert.deepEqual(waitingOn(w.childHome), [], 'nothing was kept to be sent again');
  assert.deepEqual(spoolOf(w.parentHome, PARENT_ID), []);
});

test('an over-long report already waiting on the child machine is set aside as refused, not sent on every reconnect', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-old');
  childHolds(w, 'c-old');
  // As an older Bellwether, or anything that wrote the outbox without the size check, would leave it.
  const receipt = 'rp-00000000000000aa';
  inHome(w.childHome, () => saveForward({ receipt, childId: 'c-old', parentId: PARENT_ID, status: 'done', text: '"'.repeat(2_500_000), at: new Date().toISOString() }));
  inHome(w.childHome, () => saveForward({ receipt: 'rp-00000000000000bb', childId: 'c-old', parentId: PARENT_ID, status: 'progress', text: 'the one after it', at: new Date(Date.now() + 1).toISOString() }));

  const { links: relayLinks } = await parentDaemon(w);
  await delay(2_500);
  // Under load the first connection can still be `connecting`, on attempt 0
  // with one dial, when the delay ends: 3 of 12 runs with every core busy,
  // after the fake ssh plan fix. So the case waits for it. The dial count is
  // checked after the next report arrives, so a redial in that time still
  // fails the case.
  await until(() => connected(relayLinks), 'the connection to the child machine');
  await until(() => spoolOf(w.parentHome, PARENT_ID).length === 1, 'the report after it to arrive');
  assert.equal(dials(w), 1, `the parent dialled the child's machine ${dials(w)} times: the over-long report cut each connection and came back on the next`);
  assert.equal(spoolOf(w.parentHome, PARENT_ID)[0]?.text, 'the one after it', 'the report behind it is not held up');
  const kept = waitingOn(w.childHome).find((entry) => entry.receipt === receipt) ?? inHome(w.childHome, () => listForwards()).find((entry) => entry.receipt === receipt);
  assert.match(kept?.refused ?? '', /too long to cross/, 'it stays on disk, marked refused');
});

test('a far end that answers with something other than the relay protocol says which machine to update', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-stale');
  // What 0.1.4 does with a command it does not know: print its usage and exit 1.
  const stale = path.join(w.root, 'stale-ssh');
  fs.writeFileSync(stale, '#!/bin/sh\necho "Usage: bellwether <daemon|drain|spawn|watch|list|read|send|stop|report|parents|doctor|version>"\nexit 1\n', { mode: 0o755 });
  const { links: relayLinks } = await parentDaemon(w, links(w, { ssh: stale }));
  await until(() => relayLinks.state('child-box')?.status === 'reconnecting', 'the link to fail');
  assert.match(relayLinks.state('child-box')?.lastError ?? '', /does not speak the relay protocol.*Update @elecnix\/bellwether on machine child-box/);
});

/**
 * Whether a process group still has a process that runs. A zombie does not
 * count: the frozen fake ssh cannot reap the shell it started, as sshd would.
 */
function groupAlive(group: number): boolean {
  const listing = execFileSync('ps', ['-eo', 'pgid=,stat='], { encoding: 'utf8' });
  return listing.split('\n').some((line) => {
    const [pgid, stat] = line.trim().split(/\s+/);
    return Number(pgid) === group && !stat?.startsWith('Z');
  });
}

test('a bridge whose parent goes silent without closing the connection exits within three heartbeats, and an idle healthy one stays', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-beat');
  childHolds(w, 'c-beat');
  const heartbeatMs = 200;
  const { links: relayLinks } = await parentDaemon(w, links(w, { heartbeatMs }));
  await until(() => connected(relayLinks), 'the connection');

  // Idle but healthy: no report, no read, only the heartbeat, for well past the silence limit.
  await delay(heartbeatMs * 8);
  assert.ok(connected(relayLinks), 'the idle connection is still up');
  assert.equal(dials(w), 1, 'the heartbeat kept the idle bridge alive, so the parent never had to redial');

  // Now the link dies the way a network does: nothing more arrives, and nothing closes.
  const [group, ...others] = await w.ssh.freeze();
  assert.equal(others.length, 0, 'one connection was open');
  assert.ok(group && groupAlive(group), 'the bridge was running when the link froze');
  const frozeAt = Date.now();
  const bound = heartbeatMs * 3 + 2_000;
  await until(() => !groupAlive(group as number), `the bridge to exit within ${bound} ms of the parent going silent`, bound);
  const took = Date.now() - frozeAt;
  assert.ok(took >= heartbeatMs * 2, `the bridge waited out the silence (${took} ms) rather than exiting at once`);
});

test('a far end that fails before it answers the relay names its error line and the machine to update', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-crash');
  // What 0.1.4 prints for relay-bridge: a Node stack trace on stderr, with the error well above its last lines.
  const crashing = path.join(w.root, 'crashing-ssh');
  fs.writeFileSync(crashing, [
    '#!/bin/sh',
    "echo 'file:///x/dist/daemon/client.js:225' >&2",
    "echo '            throw new Error(`${reply.code}: ${reply.message}`);' >&2",
    "echo 'Error: invalid_hello: the parent needs a session, cwd, host and herdr socket' >&2",
    "echo '    at DaemonClient.handshake (file:///x/dist/daemon/client.js:225:19)' >&2",
    "echo '    at async main (file:///x/dist/cli.js:235:20)' >&2",
    "echo '    at async file:///x/dist/cli.js:381:20' >&2",
    "echo '' >&2",
    "echo 'Node.js v22.22.1' >&2",
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
  const { links: relayLinks } = await parentDaemon(w, links(w, { ssh: crashing }));
  await until(() => relayLinks.state('child-box')?.status === 'reconnecting', 'the link to fail');
  const error = relayLinks.state('child-box')?.lastError ?? '';
  assert.match(error, /Error: invalid_hello: the parent needs a session, cwd, host and herdr socket/);
  assert.match(error, /relay-bridge came with Bellwether 0\.1\.5, and the bellwether that ssh runs on child-box is older/);
  assert.doesNotMatch(error, /at async/, 'stack frames are not the message');
  assert.doesNotMatch(error, /Node\.js v/);
});

test('a link lost with only a Node warning on stderr names the ssh exit as the cause, not the warning', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-warned');
  // What a far Node prints before ssh drops: a warning from a program that would have worked, then exit 255.
  const warned = path.join(w.root, 'warned-ssh');
  fs.writeFileSync(warned, [
    '#!/bin/sh',
    "echo '(node:3263) ExperimentalWarning: SQLite is an experimental feature and might change at any time' >&2",
    "echo '(Use `node --trace-warnings ...` to show where the warning was created)' >&2",
    'exit 255',
    '',
  ].join('\n'), { mode: 0o755 });
  const { links: relayLinks } = await parentDaemon(w, links(w, { ssh: warned }));
  await until(() => relayLinks.state('child-box')?.status === 'reconnecting', 'the link to fail');
  const error = relayLinks.state('child-box')?.lastError ?? '';
  assert.match(error, /^ssh child-box bellwether relay-bridge exited with 255: it printed nothing but a Node warning, and its output ends: \(node:3263\) ExperimentalWarning/);
  assert.doesNotMatch(error, /trace-warnings/);
});

test('a report for a child this machine holds is served here and never spooled for a remote parent', async (t) => {
  const w = world(t, 'child');
  await childDaemon(w);
  // This machine holds the parent, and a stale relay record names the same child.
  saveParent(emptyParent('claude-code', 'the-parent', '/work'));
  upsertChild(PARENT_ID, childRecord('c-local', 'local'));
  saveRelayRecord(relayRecord('c-local'));
  const client = await childClient(w, 'c-local');
  assert.equal(await client.tool('parent_report', { status: 'done', text: 'served here' }), 'the session service ran parent_report');
  assert.deepEqual(w.ssh.calls(), []);
  assert.deepEqual(listForwards(), []);
});

test('a relay child whose pane id matches a local child is still kept for its remote parent, by its child id', async (t) => {
  const w = world(t, 'child');
  saveRelayRecord(relayRecord('c-shared'));
  saveParent(emptyParent('pi', 'local-parent', '/work'));
  upsertChild('pi-local-parent', childRecord('c-other', 'local'));
  await childDaemon(w);
  const client = await childClient(w, 'c-shared');
  assert.match(await client.tool('parent_report', { status: 'done', text: 'mine' }), /saved as/);
  assert.equal(spoolOf(w.childHome, 'pi-local-parent').length, 0, 'the local child got nothing');
  assert.equal(listForwards()[0]?.childId, 'c-shared');
});

test('agent_read for a remote child reads through the open connection, and says plainly when the host is unreachable', async (t) => {
  const w = world(t);
  const session = '7f3c2a10-aaaa-bbbb-cccc-000000000001';
  const cwd = '/work/far';
  const transcriptDir = path.join(path.dirname(w.childHome), '.claude', 'projects', claudeProjectDir(cwd));
  fs.mkdirSync(transcriptDir, { recursive: true });
  fs.writeFileSync(path.join(transcriptDir, `${session}.jsonl`), `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'the remote answer' }] } })}\n`);
  parentHolds(w, 'c-read', { cwd, session: { kind: 'id', value: session }, lastReport: { status: 'done', text: 'the reported answer', at: new Date().toISOString(), seq: 1 } });
  childHolds(w, 'c-read');

  const { links: relayLinks } = await parentDaemon(w);
  await until(() => connected(relayLinks), 'the connection');
  const hops = w.ssh.calls().length;
  const client = new HerdrClient({ socketPath: path.join(w.root, 'no-herdr.sock') });
  const remote = remoteOps(machines, {}, relayLinks);
  const ctx = { client, clientFor: async () => client, parentId: PARENT_ID, watcher: new Watcher({ client, parentId: PARENT_ID, onEntries: () => {} }), remote };

  assert.equal((await runBellwetherTool(ctx, 'agent_read', { child: 'c-read' })).trim(), 'the remote answer');
  assert.equal(w.ssh.calls().length, hops, 'no new ssh hop: the read went over the open connection');
  assert.ok(!w.ssh.remoteCalls().some((call) => call.argv[0] !== 'relay-bridge'), 'nothing but the bridge ran on the child machine');

  w.ssh.plan(Array.from({ length: 10_000 }, () => 'refuse' as const));
  await w.ssh.drop();
  await until(() => relayLinks.state('child-box')?.status === 'reconnecting', 'the link to drop');
  const fallback = await runBellwetherTool(ctx, 'agent_read', { child: 'c-read' });
  assert.match(fallback, /machine child-box is unreachable/);
  assert.match(fallback, /reconnecting/);
  assert.match(fallback, /the reported answer/);
});

test('an unreachable host shows in agent_list, and the inactivity notice says the parent is not hearing from it', async (t) => {
  const w = world(t);
  w.ssh.plan(Array.from({ length: 10_000 }, () => 'refuse' as const));
  const quiet = new Date(Date.now() - 10 * 60_000).toISOString();
  parentHolds(w, 'c-far', { lastStatus: 'idle', statusChangedAt: quiet, lastBusyAt: quiet, lastActivityAt: quiet, inactiveMs: 60_000 } as Partial<ChildRecord>);
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => /refused/.test(relayLinks.state('child-box')?.lastError ?? ''), 'a refused connection');

  const client = new HerdrClient({ socketPath: path.join(w.root, 'no-herdr.sock') });
  const entries: string[] = [];
  const watcher = new Watcher({ client, clientFor: async () => client, parentId: PARENT_ID, onEntries: (list) => entries.push(...list.map((entry) => `${entry.event}: ${entry.text}`)), tickMs: 20, relayState: (host) => relayLinks.state(host) });
  const ctx = { client, clientFor: async () => client, parentId: PARENT_ID, watcher, remote: remoteOps(machines, {}, relayLinks), relayState: (host: string) => relayLinks.state(host) };
  const listing = await runBellwetherTool(ctx, 'agent_list', {});
  assert.match(listing, /child-box \(not heard from: reconnecting/);

  watcher.start();
  t.after(() => watcher.stop());
  await until(() => entries.some((entry) => entry.startsWith('inactive:')), 'the inactivity notice');
  const notice = entries.find((entry) => entry.startsWith('inactive:')) ?? '';
  assert.match(notice, /Bellwether is not hearing from machine child-box/);
  assert.match(notice, /Connection refused/);
});

test("a spawn on another machine registers the child there and starts it with that machine's MCP config", async (t) => {
  const w = world(t);
  const parent = saveParent(emptyParent('claude-code', 'spawner', '/work', { workspaceId: 'w1' }));
  let herdr: Awaited<ReturnType<typeof startFakeHerdr>> | undefined;
  herdr = await startFakeHerdr({
    respond: (request) => {
      if (harnessStart(request) !== undefined) setTimeout(() => herdr?.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p1', agent_status: 'idle' } }), 20);
      // The harness at its prompt takes the line herdr types (issue #459).
      if (takesTypedLine(request, (pane) => herdr?.send({ event: 'pane_agent_status_changed', data: { pane_id: pane ?? 'w1:p1', agent_status: 'working' } }))) return undefined;
      return undefined;
    },
  });
  t.after(() => herdr?.stop());
  const ops = remoteOps(machines);
  const { child } = await spawnChild(new HerdrClient({ socketPath: herdr.socketPath }), parent, { kind: 'claude', name: 'far-away', host: 'child-box', startupTimeoutMs: 2_000, redrawMs: 10 }, undefined, { registerRemote: (entry) => ops.register(parent, entry) });

  const [remote] = w.ssh.remoteCalls();
  assert.equal(remote?.target, 'child-box');
  assert.deepEqual(remote?.argv, ['relay-register', '--child', child.id, '--name', 'far-away', '--kind', 'claude', '--parent', parent.id], 'no parent address: the child never dials back');
  const record = inHome(w.childHome, () => readRelayRecord(child.id));
  assert.equal(record?.parentId, parent.id);
  assert.equal((record as unknown as Record<string, unknown>)['parentHost'], undefined);
  const start = harnessStarts(herdr)[0];
  const args = (start?.args as string[]) ?? [];
  const mcp = args.find((arg) => arg.startsWith('--mcp-config='))?.slice('--mcp-config='.length) ?? '';
  assert.ok(mcp.startsWith(path.join(w.childHome, 'mcp')), `the config is the remote machine's: ${mcp}`);
  assert.ok(!fs.existsSync(path.join(w.parentHome, 'mcp')), 'none was written on the parent machine');
  assert.equal(readParent(parent.id)?.children[0]?.host, 'child-box');
});

test('a Claude Code spawn on another machine whose registration fails is refused, because no server there would carry its child id', async (t) => {
  const w = world(t);
  w.ssh.plan(['refuse']);
  const parent = saveParent(emptyParent('pi', 'spawner-fail', '/work'));
  const herdr = await idleHerdr(t);
  const ops = remoteOps(machines);
  await assert.rejects(
    spawnChild(new HerdrClient({ socketPath: herdr.socketPath }), parent, { kind: 'claude', name: 'unregistered', host: 'child-box', startupTimeoutMs: 2_000, redrawMs: 10 }, undefined, { registerRemote: (entry) => ops.register(parent, entry) }),
    /unregistered was not started on machine child-box: Bellwether could not register it there: .*255.*no Bellwether server that carries its child id.*parent_report would reach no parent/s,
  );
  assert.equal(readParent(parent.id)?.children.length, 0, 'the record goes with the refusal');
  assert.equal(herdr.requests.some((request) => request.method === 'tab.create'), false, 'no tab opens for a child that could not report');
});

test('a pi spawn on another machine starts with the extension that machine resolves', async (t) => {
  const w = world(t);
  const parent = saveParent(emptyParent('pi', 'pi-spawner', '/work', { workspaceId: 'w1' }));
  const herdr = await idleHerdr(t);
  const ops = remoteOps(machines);
  const { child } = await spawnChild(new HerdrClient({ socketPath: herdr.socketPath }), parent, { kind: 'pi', name: 'far-pi', host: 'child-box', prompt: 'report back' }, undefined, { registerRemote: (entry, text) => ops.register(parent, entry, text) });
  assert.deepEqual(w.ssh.remoteCalls()[0]?.argv.slice(0, 6), ['relay-register', '--child', child.id, '--name', 'far-pi', '--kind']);
  // The fake machine runs this checkout's CLI, so its package resolves the same file.
  assert.deepEqual(startArgs(herdr).slice(0, 2), ['-e', piExtensionEntry()]);
  const create = herdr.requests.find((request) => request.method === 'tab.create');
  assert.equal((create?.params['env'] as Record<string, string>)[PI_EXTENSION_ENV], piExtensionEntry());
});

test('a pi spawn on another machine whose registration fails starts nothing, since no extension path is known', async (t) => {
  const w = world(t);
  w.ssh.plan(['refuse']);
  const parent = saveParent(emptyParent('pi', 'pi-spawner-fail', '/work'));
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  const ops = remoteOps(machines);
  await assert.rejects(
    spawnChild(new HerdrClient({ socketPath: herdr.socketPath }), parent, { kind: 'pi', name: 'unregistered', host: 'child-box' }, undefined, { registerRemote: (entry) => ops.register(parent, entry) }),
    /child-box.*pi extension.*255/s,
  );
  assert.deepEqual(readParent(parent.id)?.children, []);
  assert.equal(herdr.requests.some((request) => request.method === 'tab.create'), false);
});

/** A fake herdr whose new pane goes idle after the start, so a Claude Code spawn gets past its dialog wait. */
async function idleHerdr(t: test.TestContext, respond?: FakeHerdrOptions['respond']): Promise<Awaited<ReturnType<typeof startFakeHerdr>>> {
  let herdr: Awaited<ReturnType<typeof startFakeHerdr>> | undefined;
  herdr = await startFakeHerdr({
    respond: (request) => {
      const answer = respond?.(request);
      if (answer) return answer;
      if (harnessStart(request) !== undefined) setTimeout(() => herdr?.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p1', agent_status: 'idle' } }), 20);
      // The harness at its prompt takes the line herdr types (issue #459).
      if (takesTypedLine(request, (pane) => herdr?.send({ event: 'pane_agent_status_changed', data: { pane_id: pane ?? 'w1:p1', agent_status: 'working' } }))) return undefined;
      return undefined;
    },
  });
  t.after(() => herdr?.stop());
  return herdr;
}

function startArgs(herdr: Awaited<ReturnType<typeof startFakeHerdr>>): string[] {
  return (harnessStarts(herdr)[0]?.args as string[]) ?? [];
}

test('a spawn on another machine copies the brief there over ssh, and starts the child with no brief on its launch line', async (t) => {
  const w = world(t);
  const parent = saveParent(emptyParent('claude-code', 'brief-sender', '/work', { workspaceId: 'w1' }));
  const herdr = await idleHerdr(t);
  const ops = remoteOps(machines);
  const brief = 'Line one of the task.\nLine two, with a \'quote\' and $HOME left alone.\n';
  const { child } = await spawnChild(new HerdrClient({ socketPath: herdr.socketPath }), parent, { kind: 'claude', name: 'briefed', host: 'child-box', prompt: brief, startupTimeoutMs: 2_000, redrawMs: 10 }, undefined, { registerRemote: (entry, text) => ops.register(parent, entry, text) });

  const remoteBrief = path.join(w.childHome, 'prompts', `${child.id}.md`);
  assert.equal(fs.readFileSync(remoteBrief, 'utf8'), spawnBrief(brief), 'the brief arrived whole on the child\'s machine');
  assert.equal(fs.statSync(remoteBrief).mode & 0o777, 0o600);
  // The parent's machine keeps its own numbered copy, the one a later resume repeats when the child never read it (issue #132).
  const kept = path.join(w.parentHome, 'prompts', `${child.id}.md`);
  assert.equal(fs.readFileSync(kept, 'utf8'), spawnBrief(brief), 'the parent\'s machine keeps the brief it sent');
  assert.equal(fs.statSync(kept).mode & 0o777, 0o600);
  // The brief reaches the child as a message once it runs (issue #162), so the launch line points at neither copy.
  assert.ok(!startArgs(herdr).some((arg) => arg.includes(kept) || arg.includes(remoteBrief)), `the launch line points at a brief file: ${startArgs(herdr).join(' ')}`);
  // The brief never rode on a command line, on either machine.
  for (const argv of w.ssh.calls()) assert.ok(!argv.join(' ').includes('Line one of the task'));
  for (const call of w.ssh.remoteCalls()) assert.ok(!call.argv.join(' ').includes('Line one of the task'));
  assert.ok(w.ssh.remoteCalls()[0]?.argv.includes('--brief-stdin'));

  // The child's exit takes the copy with it.
  await ops.cleanup(child);
  assert.ok(!fs.existsSync(remoteBrief));
  assert.ok(!fs.existsSync(path.join(w.childHome, 'mcp', `${child.id}.json`)));
  assert.equal(inHome(w.childHome, () => readRelayRecord(child.id)), undefined, 'no report waited, so the relay record went too');
});

test('a spawn on another machine whose brief cannot be copied fails, with no tab and no record', async (t) => {
  const w = world(t);
  w.ssh.plan(['refuse']);
  const parent = saveParent(emptyParent('claude-code', 'brief-lost', '/work', { workspaceId: 'w1' }));
  const herdr = await idleHerdr(t);
  const ops = remoteOps(machines);
  await assert.rejects(
    spawnChild(new HerdrClient({ socketPath: herdr.socketPath }), parent, { kind: 'claude', name: 'mute', host: 'child-box', prompt: 'do the thing', startupTimeoutMs: 2_000, redrawMs: 10 }, undefined, { registerRemote: (entry, text) => ops.register(parent, entry, text) }),
    /mute was not started on machine child-box, because its brief could not be copied there: ssh child-box bellwether relay-register exited with 255/,
  );
  assert.equal(herdr.requests.filter((request) => request.method === 'tab.create').length, 0, 'no tab was opened');
  assert.equal(harnessStarts(herdr).length, 0);
  assert.deepEqual(readParent(parent.id)?.children, [], 'the record went with the spawn');
  assert.ok(!fs.existsSync(path.join(w.parentHome, 'prompts')) || fs.readdirSync(path.join(w.parentHome, 'prompts')).length === 0);
});

test('a spawn that fails after its brief was copied removes the copy on the child\'s machine', async (t) => {
  const w = world(t);
  const parent = saveParent(emptyParent('pi', 'start-fails', '/work', { workspaceId: 'w1' }));
  const herdr = await idleHerdr(t, (request) => (harnessStart(request) !== undefined ? { error: { code: 'agent_start_failed', message: 'no such agent kind' } } : undefined));
  const ops = remoteOps(machines);
  await assert.rejects(
    spawnChild(new HerdrClient({ socketPath: herdr.socketPath }), parent, { kind: 'pi', name: 'never-ran', host: 'child-box', prompt: 'a task' }, undefined, { registerRemote: (entry, text) => ops.register(parent, entry, text), cleanupRemote: (entry) => ops.cleanup(entry) }),
    /no such agent kind/,
  );
  const [registered] = w.ssh.remoteCalls();
  const childId = registered?.argv[registered.argv.indexOf('--child') + 1] ?? '';
  assert.ok(childId);
  assert.ok(w.ssh.remoteCalls().some((call) => call.argv[0] === 'relay-cleanup' && call.argv.includes(childId)));
  assert.ok(!fs.existsSync(path.join(w.childHome, 'prompts', `${childId}.md`)), 'the copied brief is gone');
});

/** A git repository on the child's machine, where a child would start. */
function childWorktree(w: World): string {
  const cwd = path.join(w.root, 'child', 'work');
  fs.mkdirSync(cwd, { recursive: true });
  execFileSync('git', ['init', '--quiet', cwd]);
  return cwd;
}

test("a spawn on another machine writes the brief inside the child's working directory there, where git ignores it", async (t) => {
  const w = world(t);
  const cwd = childWorktree(w);
  const parent = saveParent(emptyParent('claude-code', 'brief-in-cwd', '/work', { workspaceId: 'w1' }));
  const herdr = await idleHerdr(t);
  const ops = remoteOps(machines);
  const brief = 'Do the task.\nThen call parent_report.\n';
  const { child } = await spawnChild(new HerdrClient({ socketPath: herdr.socketPath }), parent, { kind: 'claude', name: 'in-cwd', host: 'child-box', cwd, prompt: brief, startupTimeoutMs: 2_000, redrawMs: 10 }, undefined, { registerRemote: (entry, text) => ops.register(parent, entry, text) });

  const file = path.join(cwd, '.bellwether', `brief-${child.id}.md`);
  assert.equal(fs.readFileSync(file, 'utf8'), spawnBrief(brief), "the brief is inside the directory the child starts in");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!startArgs(herdr).some((arg) => arg.includes(file)), `the launch line points at the brief file: ${startArgs(herdr).join(' ')}`);
  assert.ok(!fs.existsSync(path.join(w.childHome, 'prompts', `${child.id}.md`)), 'none went to a home-level directory, outside the child\'s working directory');
  assert.equal(fs.readFileSync(path.join(w.parentHome, 'prompts', `${child.id}.md`), 'utf8'), spawnBrief(brief), "the parent's machine keeps the brief it sent, for a resume (issue #132)");
  assert.equal(execFileSync('git', ['-C', cwd, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }), '', 'the worktree stays clean');
  assert.equal(inHome(w.childHome, () => readRelayRecord(child.id))?.brief, file);

  // The child's exit takes the brief and its directory with it.
  await ops.cleanup(child);
  assert.ok(!fs.existsSync(path.join(cwd, '.bellwether')));
});

test("a spawn on another machine whose working directory is missing there fails before a tab opens, and says why", async (t) => {
  const w = world(t);
  const parent = saveParent(emptyParent('claude-code', 'brief-no-cwd', '/work', { workspaceId: 'w1' }));
  const herdr = await idleHerdr(t);
  const ops = remoteOps(machines);
  const missing = path.join(w.root, 'child', 'not-there');
  await assert.rejects(
    spawnChild(new HerdrClient({ socketPath: herdr.socketPath }), parent, { kind: 'claude', name: 'lost', host: 'child-box', cwd: missing, prompt: 'a task', startupTimeoutMs: 2_000, redrawMs: 10 }, undefined, { registerRemote: (entry, text) => ops.register(parent, entry, text) }),
    /its brief could not be copied there: .*the working directory .*not-there does not exist on this machine/s,
  );
  assert.equal(herdr.requests.filter((request) => request.method === 'tab.create').length, 0);
  assert.ok(!fs.existsSync(missing), 'the registration did not create the directory');
});

test("agent_stop of a child on another machine removes its brief, MCP config and relay record there", async (t) => {
  const w = world(t);
  const checkout = childWorktree(w);
  execFileSync('git', ['-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '--allow-empty', '-m', 'first']);
  const cwd = path.join(w.root, 'child', 'feat');
  execFileSync('git', ['-C', checkout, 'worktree', 'add', '--quiet', '-b', 'feat', cwd]);
  const parent = saveParent(emptyParent('claude-code', 'stopper', '/work', { workspaceId: 'w1' }));
  const herdr = await idleHerdr(t);
  const client = new HerdrClient({ socketPath: herdr.socketPath });
  const ops = remoteOps(machines);
  // The parent made this worktree for the child, so retirement takes it (issues #341, #328).
  const { child } = await spawnChild(client, parent, { kind: 'claude', name: 'to-stop', host: 'child-box', cwd, ownsWorktree: true, prompt: 'a task', startupTimeoutMs: 2_000, redrawMs: 10 }, undefined, { registerRemote: (entry, text) => ops.register(parent, entry, text), remoteMainWorktree: ops.mainWorktree });
  const there = {
    brief: path.join(cwd, '.bellwether', `brief-${child.id}.md`),
    mcp: inHome(w.childHome, () => mcpConfigPath(child.id)),
    relay: inHome(w.childHome, () => relayChildPath(child.id)),
  };
  for (const file of Object.values(there)) assert.ok(fs.existsSync(file), `the spawn wrote ${file}`);

  const watcher = new Watcher({ client, parentId: parent.id, onEntries: () => {} });
  const reply = await runBellwetherTool({ client, clientFor: async () => client, parentId: parent.id, watcher, remote: ops }, 'agent_stop', { child: 'to-stop', force: true });
  // The worktree it ran in is retired by the daemon on its machine, once herdr there drops the pane (issue #242).
  assert.equal(reply, `Closed to-stop. Retirement pending: once herdr no longer lists the pane, Bellwether asks the daemon on child-box to retire ${cwd} there, if it can prove the work merged. agent_list and retire.log show the outcome.`);
  for (const [what, file] of Object.entries(there)) assert.ok(!fs.existsSync(file), `the stop removed the ${what} file ${file}`);
});

test('agent_stop says so when it cannot remove the files on the child\'s machine', async (t) => {
  const w = world(t);
  const parent = saveParent(emptyParent('claude-code', 'stopper-cut', '/work', { workspaceId: 'w1' }));
  const herdr = await idleHerdr(t);
  const client = new HerdrClient({ socketPath: herdr.socketPath });
  const ops = remoteOps(machines);
  const { child } = await spawnChild(client, parent, { kind: 'claude', name: 'cut-off', host: 'child-box', startupTimeoutMs: 2_000, redrawMs: 10 }, undefined, { registerRemote: (entry) => ops.register(parent, entry) });
  w.ssh.plan(['refuse']);
  const watcher = new Watcher({ client, parentId: parent.id, onEntries: () => {} });
  const reply = await runBellwetherTool({ client, clientFor: async () => client, parentId: parent.id, watcher, remote: ops }, 'agent_stop', { child: 'cut-off', force: true });
  assert.match(reply, /^Closed cut-off\. Its brief, MCP config and relay record on machine child-box could not be removed: .*255.*\. Bellwether tries again for 5 minutes, and on each relay connection to that machine; `bellwether relay-cleanup --child [^ ]+` on that machine removes them by hand\.$/s);
  assert.ok(reply.includes(child.id));
  // The watcher owns the retry (issue #258).
  const pending = readParent(parent.id)?.children.find((entry) => entry.id === child.id)?.cleanupPending;
  assert.equal(pending?.host, 'child-box');
  assert.match(pending?.reason ?? '', /255/);
});

test('a relay record whose reports still wait outlives relay-cleanup, and goes with the last of them', (t) => {
  const w = world(t, 'child');
  childHolds(w, 'c-gone');
  inHome(w.childHome, () => saveForward({ receipt: 'rp-last', childId: 'c-gone', parentId: PARENT_ID, status: 'done', text: 'finished', at: new Date().toISOString() }));
  const env = { ...process.env, BELLWETHER_HOME: w.childHome, BELLWETHER_DAEMON_SOCKET: path.join(w.childHome, 'daemon.sock') };
  const cleanup = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'relay-cleanup', '--child', 'c-gone'], { env, encoding: 'utf8' });
  assert.equal(cleanup.status, 0, cleanup.stderr);
  assert.match(cleanup.stdout, /recordKept/);
  assert.ok(inHome(w.childHome, () => readRelayRecord('c-gone'))?.retiredAt, 'kept, and marked retired, while its report waits');
  // The daemon serving the parent answers, which the owner flag states (issue #819).
  inHome(w.childHome, () => new RelayOutbox().ack('rp-last', undefined, undefined, true));
  assert.equal(inHome(w.childHome, () => readRelayRecord('c-gone')), undefined, 'gone with its last report');
});

// A harness entry can give its child's tab environment. On another machine the
// entry runs inside relay-register there, and the variables come back in the
// same line as the brief and the MCP config.

/** herdr on the child's machine, with its omp integration installed. */
const ompIntegration: FakeHerdrOptions['respond'] = (request) =>
  request.method === 'integration.list' ? { result: { type: 'integration_list', integrations: [{ target: 'omp', label: 'omp', command: 'omp', available: true, state: 'current' }] } } : undefined;

function tabEnv(herdr: Awaited<ReturnType<typeof startFakeHerdr>>): Record<string, string> {
  return (herdr.requests.find((request) => request.method === 'tab.create')?.params['env'] as Record<string, string>) ?? {};
}

/** A child machine whose bellwether knows the env-agent kind, as the parent here does. */
function envWorld(t: test.TestContext): World {
  return world(t, 'parent', { NODE_OPTIONS: `${process.env['NODE_OPTIONS'] ?? ''} --import ${ENV_HARNESS_FILE}`.trim() });
}

test("an omp spawn on another machine starts with OMP_SKIP_SETUP, as relay-register there printed it", async (t) => {
  const w = world(t);
  const parent = saveParent(emptyParent('pi', 'omp-spawner', '/work', { workspaceId: 'w1' }));
  const herdr = await idleHerdr(t, ompIntegration);
  const ops = remoteOps(machines);
  let printed: RemoteRegistration | undefined;
  const { child, envNote } = await spawnChild(new HerdrClient({ socketPath: herdr.socketPath }), parent, { kind: 'omp', name: 'far-omp', host: 'child-box', prompt: 'report back' }, undefined, {
    registerRemote: async (entry, text) => (printed = await ops.register(parent, entry, text)),
  });
  assert.equal(w.ssh.remoteCalls()[0]?.argv[0], 'relay-register');
  assert.deepEqual(printed?.env, { OMP_SKIP_SETUP: '1' }, 'the omp entry ran on the child machine and its variable came back');
  const env = tabEnv(herdr);
  assert.equal(env['OMP_SKIP_SETUP'], '1', 'the tab skips the setup wizard');
  assert.equal(env[PI_EXTENSION_ENV], piExtensionEntry());
  assert.deepEqual(startArgs(herdr).slice(0, 2), ['-e', piExtensionEntry()]);
  assert.equal(envNote, undefined, 'nothing was left out');
  assert.equal(readParent(parent.id)?.children[0]?.id, child.id);
});

test('a key file named in an entry\'s environment reaches the remote tab as a path, unread, and no record holds it', async (t) => {
  const w = envWorld(t);
  const cwd = path.join(w.root, 'child', 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const key = path.join(cwd, 'example-key');
  fs.writeFileSync(key, 'example-secret-value\n', { mode: 0o600 });
  // Unreadable, so a registration that opened it would fail.
  fs.chmodSync(key, 0o000);
  const parent = saveParent(emptyParent('claude-code', 'key-spawner', '/work', { workspaceId: 'w1' }));
  const herdr = await idleHerdr(t);
  const ops = remoteOps(machines);
  let printed: RemoteRegistration | undefined;
  const { child } = await spawnChild(new HerdrClient({ socketPath: herdr.socketPath }), parent, { kind: ENV_KIND, name: 'keyed', host: 'child-box', cwd, prompt: 'report back' }, undefined, {
    registerRemote: async (entry, text) => (printed = await ops.register(parent, entry, text)),
  });
  assert.equal(printed?.env?.[KEY_FILE], key, 'relay-register printed the path');
  assert.equal(tabEnv(herdr)[KEY_FILE], key, 'the tab gets the path, and the harness reads the file there');
  assert.equal(tabEnv(herdr)[READY], '1');
  const relayText = fs.readFileSync(inHome(w.childHome, () => relayChildPath(child.id)), 'utf8');
  const parentText = fs.readFileSync(registryPath(parent.id), 'utf8');
  for (const [where, text] of [['relay record', relayText], ['parent registry', parentText]] as const) {
    assert.ok(!text.includes('example-secret-value'), `the ${where} holds no key`);
    assert.ok(!text.includes(KEY_FILE) && !text.includes(READY), `the ${where} holds none of the child's environment`);
  }
});

test('a variable that belongs to one machine is left out of the remote tab and named once in the spawn reply', async (t) => {
  const w = envWorld(t);
  const parent = saveParent(emptyParent('claude-code', 'drop-spawner', '/work', { workspaceId: 'w1' }));
  const herdr = await idleHerdr(t);
  const client = new HerdrClient({ socketPath: herdr.socketPath });
  const reply = await runBellwetherTool(
    { client, clientFor: async () => client, parentId: parent.id, watcher: new Watcher({ client, parentId: parent.id, onEntries: () => {} }), remote: remoteOps(machines) },
    'agent_spawn',
    { kind: ENV_KIND, name: 'trimmed', machine: 'child-box', prompt: 'report back' },
    {},
  );
  assert.equal(w.ssh.remoteCalls()[0]?.argv[0], 'relay-register');
  const env = tabEnv(herdr);
  assert.equal(env[READY], '1', 'what the harness needs arrives');
  assert.equal(env['HERDR_SOCKET_PATH'], undefined, "herdr's socket from the entry stays out, so herdr's own applies");
  assert.equal(env['ENV_AGENT_STATE'], undefined, 'a path under a missing home stays out');
  const count = (needle: string): number => reply.split(needle).length - 1;
  assert.equal(count('HERDR_SOCKET_PATH'), 1, reply);
  assert.equal(count('ENV_AGENT_STATE'), 1, reply);
  assert.match(reply, /trimmed's tab on machine child-box starts without 2 variables its harness entry set: HERDR_SOCKET_PATH, because .*; ENV_AGENT_STATE, because it names a path under a home directory this machine does not have\./);
  assert.ok(!reply.includes('/tmp/example-herdr.sock') && !reply.includes(ABSENT_HOME), 'the reply names the variables, never their values');
});

test('a remote spawn of a harness that declares no environment carries only Bellwether\'s own, as before', async (t) => {
  const w = world(t);
  const parent = saveParent(emptyParent('claude-code', 'plain-spawner', '/work', { workspaceId: 'w1' }));
  const herdr = await idleHerdr(t);
  const ops = remoteOps(machines);
  let printed: RemoteRegistration | undefined;
  const { child, envNote } = await spawnChild(new HerdrClient({ socketPath: herdr.socketPath }), parent, { kind: 'claude', name: 'plain', host: 'child-box', startupTimeoutMs: 2_000, redrawMs: 10 }, undefined, {
    registerRemote: async (entry, text) => (printed = await ops.register(parent, entry, text)),
  });
  assert.equal(w.ssh.remoteCalls().length, 1);
  assert.deepEqual(printed?.env, {}, 'relay-register says it has nothing to add');
  assert.deepEqual(Object.keys(tabEnv(herdr)).sort(), ['BELLWETHER_CHILD', 'BELLWETHER_CHILD_NAME', 'BELLWETHER_DEPTH', 'BELLWETHER_HARNESS', 'BELLWETHER_MAX_DEPTH', 'BELLWETHER_PARENT']);
  assert.equal(tabEnv(herdr)['BELLWETHER_CHILD'], child.id);
  assert.equal(envNote, undefined);
});

test('a registration from a release that hands back no environment is refused for a harness that needs some', () => {
  const old = JSON.stringify({ record: '/x', version: '0.1.5', build: 'example-build', mcpConfig: '/x/mcp.json', toolSource: { server: 'per-child', suppressed: [] } });
  assert.throws(() => parseRegistration('child-box', old, ENV_KIND), /bellwether relay-register on child-box, version 0\.1\.5 build example-build, handed back no environment, and an Env Agent child cannot start without ENV_AGENT_READY\. Upgrade @elecnix\/bellwether on child-box\./);
  assert.doesNotThrow(() => parseRegistration('child-box', old, 'claude'), 'a harness that needs none starts as before');
});

test('doctor names a relay whose ssh ran with no agent because the daemon started without SSH_AUTH_SOCK, and says what to add to ~/.ssh/config (issue #245)', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-agentless');
  childHolds(w, 'c-agentless');
  // The daemon's environment is a non-interactive SSH session's: no SSH_AUTH_SOCK.
  const noAgent: NodeJS.ProcessEnv = { ...process.env };
  delete noAgent['SSH_AUTH_SOCK'];
  w.ssh.plan(Array.from({ length: 10_000 }, () => 'deny' as const));
  const { links: relayLinks } = await parentDaemon(w, links(w, { env: noAgent }));
  await until(() => /Permission denied/.test(relayLinks.state('child-box')?.lastError ?? ''), 'a public-key refusal');
  assert.equal(relayLinks.state('child-box')?.sshAgent, false);
  const down = await doctor(w);
  assert.match(down, /fail\s+relay child-box: reconnecting/);
  assert.match(down, /Permission denied \(publickey/);
  assert.match(down, /info\s+relay child-box: the daemon started without SSH_AUTH_SOCK, so its ssh to child-box ran with no agent/);
  assert.match(down, /add an IdentityAgent or IdentityFile line under Host child-box in ~\/\.ssh\/config/);
});

test('doctor says nothing about the agent for a failing relay whose ssh had one', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-agent');
  childHolds(w, 'c-agent');
  const agent = path.join(w.root, 'agent.sock');
  fs.writeFileSync(agent, '');
  w.ssh.plan(Array.from({ length: 10_000 }, () => 'deny' as const));
  const { links: relayLinks } = await parentDaemon(w, links(w, { env: { ...process.env, SSH_AUTH_SOCK: agent } }));
  await until(() => /Permission denied/.test(relayLinks.state('child-box')?.lastError ?? ''), 'a public-key refusal');
  assert.equal(relayLinks.state('child-box')?.sshAgent, true);
  const down = await doctor(w);
  assert.match(down, /fail\s+relay child-box: reconnecting/);
  assert.doesNotMatch(down, /SSH_AUTH_SOCK/);
});

// An idle event from a child on another machine quotes the child's last
// message, read over the relay connection the way agent_read reads it (issue
// #272). The screen of a Claude Code child at rest is an empty prompt, so an
// event that falls back to it quotes nothing, and has to say why instead.

const EMPTY_PROMPT = '\u276f \n  \u23f5\u23f5 auto mode on (shift+tab to cycle)\n';

/** A herdr on child-box that holds the child's pane, at rest on an empty prompt. */
async function farHerdr(t: test.TestContext): Promise<{ herdr: Awaited<ReturnType<typeof startFakeHerdr>>; client: HerdrClient }> {
  const agent = (status: string): Record<string, unknown> => ({ pane_id: 'w1:p5', workspace_id: 'w1', tab_id: 'w1:t5', agent: 'claude', agent_status: status, completion_seq: null, state_change_seq: 1 });
  let status = 'working';
  const herdr = await startFakeHerdr({
    respond: (request) => {
      if (request.method === 'pane.read') return { result: paneReadAnswer(request.params, EMPTY_PROMPT) };
      if (request.method === 'agent.list') return { result: { type: 'agent_list', agents: [agent(status)] } };
      if (request.method === 'agent.get') return { result: { type: 'agent_info', agent: agent(status) } };
      if (request.method === 'session.snapshot') return { result: { type: 'session_snapshot', snapshot: { panes: [], agents: [agent(status)] } } };
      if (request.method === 'pane.list') return { result: { type: 'pane_list', panes: [{ pane_id: 'w1:p5', tab_id: 'w1:t5' }] } };
      return undefined;
    },
  });
  t.after(() => herdr.stop());
  const client = new HerdrClient({ socketPath: herdr.socketPath });
  (herdr as unknown as { idle: () => void }).idle = () => {
    status = 'idle';
    herdr.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p5', workspace_id: 'w1', agent_status: 'idle', completion_seq: null, state_change_seq: 2 } });
  };
  return { herdr, client };
}

function farTranscript(w: World, cwd: string, session: string, text: string): void {
  const dir = path.join(path.dirname(w.childHome), '.claude', 'projects', claudeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${session}.jsonl`), `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`);
}

async function idleText(w: World, t: test.TestContext, relayLinks: RelayLinks): Promise<string> {
  const { herdr, client } = await farHerdr(t);
  const remote = remoteOps(machines, {}, relayLinks);
  const idle: string[] = [];
  const seen: string[] = [];
  const watcher = inHome(w.parentHome, () => new Watcher({ client, clientFor: async () => client, parentId: PARENT_ID, limits: { idleMs: 40, blockedMs: 20, stuckMs: 60_000 }, tickMs: 15, screenPollMs: 0, remoteLastMessage: (child) => remote.lastMessage(child), relayState: (host) => relayLinks.state(host), onEntries: (list) => {
    seen.push(...list.map((entry) => `${entry.event}: ${entry.text.slice(0, 80)}`));
    idle.push(...list.filter((entry) => entry.event === 'idle').map((entry) => entry.text));
  } }));
  w.closers.push(() => watcher.stop());
  watcher.start();
  await herdr.waitFor('events.subscribe');
  // Let the watcher read the child working before the turn ends, as it would in a live run.
  await herdr.waitFor('session.snapshot');
  await delay(200);
  (herdr as unknown as { idle: () => void }).idle();
  await until(() => idle.length > 0, 'the idle event', 15_000, () => ({ seen, record: inHome(w.parentHome, () => readParent(PARENT_ID)?.children.map((entry) => [entry.id, entry.lastStatus, entry.exitedAt, entry.paneEnd])) }));
  return idle[0] as string;
}

test('an idle event from a child on another machine quotes its last message, read over the relay connection, not its empty prompt (issue #272)', async (t) => {
  const w = world(t);
  const session = '7f3c2a10-aaaa-bbbb-cccc-000000000272';
  const cwd = '/work/far-idle';
  farTranscript(w, cwd, session, 'the far turn ended with this answer');
  parentHolds(w, 'c-idle', { cwd, session: { kind: 'id', value: session }, harnessSeenAt: new Date().toISOString() });
  childHolds(w, 'c-idle');
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => connected(relayLinks), 'the connection');

  const text = await idleText(w, t, relayLinks);
  assert.match(text, /the far turn ended with this answer/);
  assert.doesNotMatch(text, /auto mode on/, `the event quoted the empty prompt: ${text}`);
});

test('an idle event from a child on another machine whose message cannot be read says so, and never offers the empty prompt as its message (issue #272)', async (t) => {
  const w = world(t);
  const session = '7f3c2a10-aaaa-bbbb-cccc-000000000273';
  parentHolds(w, 'c-unread', { cwd: '/work/far-unread', session: { kind: 'id', value: session }, harnessSeenAt: new Date().toISOString() });
  childHolds(w, 'c-unread');
  w.ssh.plan(Array.from({ length: 10_000 }, () => 'refuse' as const));
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => /refused/.test(relayLinks.state('child-box')?.lastError ?? ''), 'a refused connection');

  const text = await idleText(w, t, relayLinks);
  assert.match(text, /could not read its last message on machine child-box, because its connection there is not open/, text);
  assert.match(text, /not hearing from machine child-box/, 'the event gives the connection state');
  assert.doesNotMatch(text, /went idle after [^:]*:\n\u276f/, `the event offered the prompt as the message: ${text}`);
});

test('an idle event from a child that moved away never quotes the transcript it left on the parent\'s machine (issue #272)', async (t) => {
  const w = world(t);
  const session = '7f3c2a10-aaaa-bbbb-cccc-000000000274';
  const cwd = '/work/far-moved';
  farTranscript(w, cwd, session, 'the answer from after the move');
  const stale = path.join(w.root, 'stale.jsonl');
  fs.writeFileSync(stale, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'STALE answer from before the move' }] } })}\n`);
  parentHolds(w, 'c-moved-idle', { cwd, session: { kind: 'id', value: session }, transcript: stale, harnessSeenAt: new Date().toISOString() });
  childHolds(w, 'c-moved-idle');
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => connected(relayLinks), 'the connection');

  const text = await idleText(w, t, relayLinks);
  assert.doesNotMatch(text, /STALE/, text);
  assert.match(text, /the answer from after the move/);
});

test('a child whose record names its machine by label, beside one that names it by id, shares one connection and both report (issue #396)', async (t) => {
  const w = world(t);
  const box = { id: '2061967c7752928d6701aebeaa537eb3', label: 'Macbook Pro', target: 'child-box', session: 'default', enabled: true };
  const named = async (selector: string) => pickMachine([box], selector);
  // Two spellings of one machine, as the records of a live run carried them: a spawn with machine="Macbook Pro" and another record with the id herdr gave it.
  parentHolds(w, 'c-label', { host: box.label });
  parentHolds(w, 'c-id', { host: box.id });
  childHolds(w, 'c-label');
  childHolds(w, 'c-id');
  const { links: relayLinks } = await parentDaemon(w, links(w, { resolve: named }));
  await until(() => connected(relayLinks, box.label), 'the link to the machine');
  assert.equal(relayLinks.states().length, 1, 'one machine, one connection, however its records spell it');
  assert.equal(relayLinks.state(box.id)?.status, 'connected', 'the link answers for the id too');
  assert.equal(relayLinks.state(box.label)?.status, 'connected');

  const fromLabel = await childReports(w, 'c-label', 'done', 'from the label');
  assert.equal(fromLabel.code, 0, fromLabel.stderr);
  assert.match(fromLabel.stdout, /Reported done/);
  const fromId = await childReports(w, 'c-id', 'done', 'from the id');
  assert.equal(fromId.code, 0, fromId.stderr);
  assert.match(fromId.stdout, /Reported done/);
  await until(() => spoolOf(w.parentHome, PARENT_ID).length === 2, 'both reports to land', 20_000, () => spoolOf(w.parentHome, PARENT_ID));
  assert.deepEqual(spoolOf(w.parentHome, PARENT_ID).map((entry) => entry.text).sort(), ['from the id', 'from the label']);
  assert.equal(w.ssh.calls().length, 1, 'both children reached the parent over the one connection');
  assert.ok(!w.logs.some((line) => /runs on machine .*, not /.test(line)), w.logs.join('\n'));
  assert.deepEqual(waitingOn(w.childHome), [], 'each report was acknowledged, so none was refused there');
});

test('the link to a machine closes once its last child there exits and the machine is drained after the exit (issue #447)', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-last');
  childHolds(w, 'c-last');
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => connected(relayLinks), 'the connection to child-box');

  inHome(w.parentHome, () => upsertChild(PARENT_ID, { ...childRecord('c-last', 'child-box'), exitedAt: new Date().toISOString(), lastStatus: 'exited' as ChildRecord['lastStatus'] }));
  relayLinks.sync();
  await until(() => relayLinks.state('child-box') === undefined, 'the link to close after the drain that follows the exit', 20_000, () => relayLinks.state('child-box'));
  assert.ok(w.logs.some((line) => /closed the connection to machine child-box, which runs no child/.test(line)), w.logs.join('\n'));
});
