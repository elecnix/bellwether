// Tier 2: the child's machine judges its own child (issue #693, its far half).
// The daemon there reads the child's turn from the harness's own record, runs
// the classifier, and relays each verdict through its relay outbox: a stuck
// event for one call, and the idle event that ends a turn with the turn's
// outcome inside. The parent's daemon takes each by its receipt, so one turn
// end reaches the parent once, from one source.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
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

import { ACTIVITY_NOTICE } from '../../src/core/tool-names.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');
const PARENT_ID = 'claude-code-the-parent';

interface World {
  root: string;
  parentHome: string;
  childHome: string;
  ssh: FakeSsh;
  logs: string[];
  closers: (() => Promise<void> | void)[];
}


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
  const root = fs.mkdtempSync('/tmp/bw-relay-');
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

const EMPTY_PROMPT = '\u276f \n  \u23f5\u23f5 auto mode on (shift+tab to cycle)\n';

/** A herdr on child-box that holds the child's pane, at rest on an empty prompt. */
async function farHerdr(t: test.TestContext): Promise<{ herdr: Awaited<ReturnType<typeof startFakeHerdr>>; client: HerdrClient }> {
  const agent = (status: string): Record<string, unknown> => ({ pane_id: 'w1:p5', workspace_id: 'w1', tab_id: 'w1:t5', terminal_id: 'term-5', agent: 'claude', agent_status: status, completion_seq: null, state_change_seq: 1 });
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


function connected(relayLinks: RelayLinks, host = 'child-box'): boolean {
  return relayLinks.state(host)?.status === 'connected';
}

/** The verdict lines the parent's spool holds, oldest first. */
function verdicts(w: World): NonNullable<SpoolReport['verdict']>[] {
  return spoolOf(w.parentHome, PARENT_ID).flatMap((line) => (line.verdict ? [line.verdict] : []));
}

/** A pi child's own adapter on child-box, in the pane the far herdr holds. */
async function piAdapter(w: World, childId: string, herdrSocket: string): Promise<DaemonClient> {
  const client = await DaemonClient.connect(
    { harness: 'pi', session: `session-${childId}`, cwd: '/work', host: 'child-box', depth: 1, herdrSocket, childId, paneId: 'w1:p5' },
    { home: w.childHome, socketPath: path.join(w.childHome, 'daemon.sock'), spawn: false },
  );
  w.closers.push(() => client.close());
  return client;
}

test('#693: a far pi child that holds one call open past its stuck threshold draws one stuck verdict from its own machine', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-far', { kind: 'pi', harness: 'pi', stuckMs: 400 });
  inHome(w.childHome, () => saveRelayRecord({ ...relayRecord('c-far'), kind: 'pi', stuckMs: 400 } as RelayRecord));
  const { herdr } = await farHerdr(t);
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => connected(relayLinks), 'the parent to connect to child-box');
  const pi = await piAdapter(w, 'c-far', herdr.socketPath);
  await pi.tool(ACTIVITY_NOTICE, { event: 'turn-start', at: Date.now() });
  await pi.tool(ACTIVITY_NOTICE, { event: 'tool-start', id: 'call_far', tool: 'bash', detail: 'npm test', at: Date.now() });
  const stucks = () => verdicts(w).filter((verdict) => verdict.event === 'stuck');
  await until(() => stucks().length > 0, 'the stuck verdict from child-box');
  const [stuck] = stucks();
  assert.deepEqual([stuck?.call?.id, stuck?.call?.tool, stuck?.call?.detail], ['call_far', 'bash', 'npm test']);
  assert.equal(stuck?.status, 'working', 'the status herdr reports on the child machine');
  // The call stays open, and the far daemon tells it once. Inside a call the
  // inactivity notice comes at the stuck threshold, as it does on the parent's
  // own machine (issue #592), so it may come too.
  await delay(1_500);
  assert.equal(stucks().length, 1, JSON.stringify(verdicts(w)));
  assert.ok(verdicts(w).every((verdict) => verdict.event !== 'idle'), JSON.stringify(verdicts(w)));
});
