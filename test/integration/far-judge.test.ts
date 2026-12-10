// Tier 2: the child's machine judges its own child (issue #693, its far half).
// The daemon there reads the child's turn from the harness's own record, runs
// the classifier, and relays each verdict through its relay outbox: a stuck
// event for one call, and the idle event that ends a turn with the turn's
// outcome inside. The parent's daemon takes each by its receipt, so one turn
// end reaches the parent once, from one source.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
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
import { store } from '../../src/core/store/index.ts';
import { ActivityBook } from '../../src/core/turn-clock.ts';
import { RelayJudge } from '../../src/daemon/relay-judge.ts';
import { saveRelayParentList } from '../../src/core/relay-records.ts';
import type { RelayVerdict } from '../../src/core/types.ts';
import { DaemonClient, postReport, startDaemonProcess } from '../../src/daemon/client.ts';
import { isAlive, readLock } from '../../src/daemon/lock.ts';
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
import { CHANNEL_WITHOUT_PROMPT, PERMISSION_QUESTION } from '../fixtures/claude-screens.ts';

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
  // Under the root the preload owns, which keeps a Unix socket path short.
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

const EMPTY_PROMPT = '\u276f \n  \u23f5\u23f5 auto mode on (shift+tab to cycle)\n';

/** A herdr on child-box that holds the child's pane, at rest on an empty prompt. */
async function farHerdr(t: test.TestContext, options: { status?: string; screen?: string } = {}): Promise<{ herdr: Awaited<ReturnType<typeof startFakeHerdr>>; client: HerdrClient }> {
  const agent = (status: string): Record<string, unknown> => ({ pane_id: 'w1:p5', workspace_id: 'w1', tab_id: 'w1:t5', terminal_id: 'term-5', agent: 'claude', agent_status: status, completion_seq: status === 'idle' ? 1 : 0, state_change_seq: 1 });
  let status = options.status ?? 'working';
  const herdr = await startFakeHerdr({
    respond: (request) => {
      if (request.method === 'pane.read') return { result: paneReadAnswer(request.params, options.screen ?? EMPTY_PROMPT) };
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
    herdr.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p5', workspace_id: 'w1', agent_status: 'idle', completion_seq: 1, state_change_seq: 2 } });
  };
  return { herdr, client };
}


function connected(relayLinks: RelayLinks, host = 'child-box'): boolean {
  return relayLinks.state(host)?.status === 'connected';
}

function farTranscript(w: World, cwd: string, session: string, text: string): void {
  const dir = path.join(path.dirname(w.childHome), '.claude', 'projects', claudeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${session}.jsonl`), `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`);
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

test("#693: one turn end of a far child reaches the parent once, from its own machine, with the turn's last message", async (t) => {
  const w = world(t);
  const session = '7f3c2a10-aaaa-bbbb-cccc-000000000693';
  const cwd = '/work/far-judged';
  farTranscript(w, cwd, session, 'the far machine judged this turn');
  parentHolds(w, 'c-one', { cwd, session: { kind: 'id', value: session }, harnessSeenAt: new Date().toISOString() });
  inHome(w.childHome, () => saveRelayRecord({ ...relayRecord('c-one'), cwd }));
  const { herdr, client } = await farHerdr(t);
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => connected(relayLinks), 'the parent to connect to child-box');
  // The watcher hands over every unread entry at each publish, so an entry counts once, by its receipt.
  const offered = new Map<string, string>();
  const events = (): string[] => [...offered.values()];
  const watcher = inHome(w.parentHome, () => new Watcher({ client, clientFor: async () => client, parentId: PARENT_ID, limits: { idleMs: 40, blockedMs: 20, stuckMs: 60_000 }, tickMs: 15, screenPollMs: 0, relayState: (host) => relayLinks.state(host), onEntries: (list) => {
    for (const entry of list) offered.set(entry.receipt, `${entry.event}: ${entry.text}`);
  } }));
  w.closers.push(() => watcher.stop());
  watcher.start();
  // The child's own adapter says hello there, and that machine says it judges the child in its pane.
  const adapter = await DaemonClient.connect(
    { harness: 'claude-code', session, cwd, host: 'child-box', depth: 1, herdrSocket: herdr.socketPath, childId: 'c-one', paneId: 'w1:p5' },
    { home: w.childHome, socketPath: path.join(w.childHome, 'daemon.sock'), spawn: false },
  );
  w.closers.push(() => adapter.close());
  await until(() => inHome(w.parentHome, () => readParent(PARENT_ID)?.children.find((entry) => entry.id === 'c-one')?.judgedFar?.paneId === 'w1:p5'), 'the parent to learn that child-box judges the child');
  (herdr as unknown as { idle: () => void }).idle();
  await until(() => events().some((line) => line.startsWith('idle:')), 'the idle event', 15_000, () => ({ events: events(), verdicts: verdicts(w), relay: inHome(w.childHome, () => readRelayRecord('c-one')), far: fs.readdirSync(w.childHome).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(w.childHome, f), 'utf8').split('\n').filter((l) => /judge|relay/.test(l)).slice(-8)) }));
  await delay(1_000);
  const idles = events().filter((line) => line.startsWith('idle:'));
  assert.equal(idles.length, 1, idles.join('\n---\n'));
  assert.match(idles[0] ?? '', /the far machine judged this turn/);
  assert.equal(verdicts(w).filter((verdict) => verdict.event === 'idle').length, 1, JSON.stringify(verdicts(w)));
  assert.deepEqual(inHome(w.parentHome, () => readParent(PARENT_ID)?.children.find((entry) => entry.id === 'c-one')?.turnNotified), { paneId: 'w1:p5', seq: 1 });
});

test('#693: a far daemon that starts again tells neither the open call nor the pane a second time', async (t) => {
  const w = world(t, 'child');
  saveRelayRecord({ ...relayRecord('c-again'), kind: 'pi', stuckMs: 400 } as RelayRecord);
  saveRelayParentList({ parentId: PARENT_ID, childIds: ['c-again'], at: new Date().toISOString(), verdicts: true });
  const { herdr } = await farHerdr(t);
  const book = new ActivityBook();
  let clock = Date.now();
  const sent: RelayVerdict[] = [];
  const keys: string[] = [];
  const judgeOnce = (): RelayJudge => {
    const judge = new RelayJudge({ activity: book, sink: { verdict: (_record, verdict, key) => void (sent.push(verdict), keys.push(key)) }, herdrFor: (socketPath) => new HerdrClient({ socketPath }), now: () => clock, tickMs: 3_600_000 });
    w.closers.push(() => judge.stop());
    judge.follow({}, 'c-again', 'w1:p5', { session: 'session-c-again', herdr: herdr.socketPath });
    return judge;
  };
  book.note('c-again', 'w1:p5', [{ kind: 'turn-start', at: clock }, { kind: 'tool-start', id: 'call_once', tool: 'bash', detail: 'sleep 999', at: clock }]);
  const first = judgeOnce();
  await herdr.waitFor('agent.list');
  clock += 1_000;
  for (let pass = 0; pass < 50 && !sent.some((verdict) => verdict.event === 'stuck'); pass += 1) {
    await first.pass();
    await delay(20);
  }
  first.stop();
  assert.deepEqual(sent.map((verdict) => verdict.event).filter((event) => event !== 'inactive'), ['judging', 'stuck']);
  assert.equal(readRelayRecord('c-again')?.stuckCall, 'call_once', 'the call went on the record before the verdict');
  assert.equal(readRelayRecord('c-again')?.judging, 'w1:p5');

  const second = judgeOnce();
  await delay(200);
  clock += 1_000;
  for (let pass = 0; pass < 5; pass += 1) await second.pass();
  // The second daemon announces the pane once more, under the receipt of the first, which the parent's spool takes once.
  assert.deepEqual(sent.map((verdict) => verdict.event).filter((event) => event !== 'inactive'), ['judging', 'stuck', 'judging'], JSON.stringify(sent));
  const announced = keys.filter((key) => key.startsWith('judging:'));
  assert.equal(new Set(announced).size, 1, JSON.stringify(announced));
});

test('#693: a far daemon sends no verdict to a parent whose daemon never said it takes them', async (t) => {
  const w = world(t, 'child');
  saveRelayRecord({ ...relayRecord('c-older'), kind: 'pi', stuckMs: 400 } as RelayRecord);
  saveRelayParentList({ parentId: PARENT_ID, childIds: ['c-older'], at: new Date().toISOString() });
  const { herdr } = await farHerdr(t);
  const book = new ActivityBook();
  let clock = Date.now();
  const sent: RelayVerdict[] = [];
  const judge = new RelayJudge({ activity: book, sink: { verdict: (_record, verdict) => void sent.push(verdict) }, herdrFor: (socketPath) => new HerdrClient({ socketPath }), now: () => clock, tickMs: 3_600_000 });
  w.closers.push(() => judge.stop());
  book.note('c-older', 'w1:p5', [{ kind: 'tool-start', id: 'call_old', tool: 'bash', at: clock }]);
  judge.follow({}, 'c-older', 'w1:p5', { session: 'session-c-older', herdr: herdr.socketPath });
  await herdr.waitFor('agent.list');
  await delay(100);
  clock += 5_000;
  for (let pass = 0; pass < 3; pass += 1) await judge.pass();
  assert.deepEqual(sent, []);
  assert.equal(readRelayRecord('c-older')?.stuckCall, undefined);
});

test('#552: a child whose parent runs on another machine and that cannot report is found on its own machine, and its parent hears it once, then hears it can again', async (t) => {
  const w = world(t, 'child');
  saveRelayRecord({ ...relayRecord('c-mute'), kind: 'claude' } as RelayRecord);
  saveRelayParentList({ parentId: PARENT_ID, childIds: ['c-mute'], at: new Date().toISOString(), verdicts: true });
  const outbox = new RelayOutbox({ ackWaitMs: 200, log: (line) => w.logs.push(line) });
  const noLinks = links(w, { resolve: async (label) => { throw new Error(`the child's daemon tried to resolve ${label}`); } });
  const daemon = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), relayOutbox: outbox, links: noLinks, muteGraceMs: 200, log: (line) => w.logs.push(line) });
  w.closers.push(() => daemon.close());
  const told = (): RelayVerdict[] => listForwards().flatMap((entry) => (entry.verdict ? [entry.verdict] : []));
  await until(() => told().some((verdict) => verdict.event === 'mute'), 'the mute verdict', 5_000, () => w.logs.slice(-6));
  const [mute] = told().filter((verdict) => verdict.event === 'mute');
  assert.match(mute?.mute?.why ?? '', /no Bellwether adapter of its session has said hello/);
  assert.ok(mute?.mute?.lost.includes('parent_report'), JSON.stringify(mute));
  assert.ok(readRelayRecord('c-mute')?.mute, 'the relay record marks the run');
  await delay(500);
  assert.equal(told().filter((verdict) => verdict.event === 'mute').length, 1, 'one finding per run');
  await childClient(w, 'c-mute');
  await until(() => told().some((verdict) => verdict.event === 'heard'), 'the heard verdict', 5_000);
  assert.equal(readRelayRecord('c-mute')?.mute, undefined);
});

test("#552: the parent's watcher takes a mute verdict from another machine through the mute owner, and offers it once", async (t) => {
  const w = world(t);
  parentHolds(w, 'c-far-mute');
  const mute = { at: new Date().toISOString(), why: 'no Bellwether adapter of its session has said hello', lost: ['parent_report'] };
  const line = (receipt: string, verdict: RelayVerdict) => inHome(w.parentHome, () => store().appendReport({ parentId: PARENT_ID, childId: 'c-far-mute', childName: 'child-c-far-mute', status: 'progress', text: 'from child-box', receipt, verdict }));
  const { client } = await farHerdr(t);
  const offered = new Map<string, string>();
  const watcher = inHome(w.parentHome, () => new Watcher({ client, clientFor: async () => client, parentId: PARENT_ID, tickMs: 15, screenPollMs: 0, onEntries: (list) => {
    for (const entry of list) offered.set(entry.receipt, `${entry.event}: ${entry.text}`);
  } }));
  w.closers.push(() => watcher.stop());
  watcher.start();
  line('rv-0000000000000001', { event: 'mute', mute });
  line('rv-0000000000000001', { event: 'mute', mute });
  const child = () => inHome(w.parentHome, () => readParent(PARENT_ID)?.children.find((entry) => entry.id === 'c-far-mute'));
  await until(() => [...offered.values()].some((text) => text.startsWith('mute:')), 'the mute event', 5_000);
  assert.equal([...offered.values()].filter((text) => text.startsWith('mute:')).length, 1);
  assert.match([...offered.values()].find((text) => text.startsWith('mute:')) ?? '', /cannot report: no Bellwether adapter/);
  assert.deepEqual(child()?.mute, mute);
  line('rv-0000000000000002', { event: 'heard' });
  await until(() => child()?.mute === undefined, 'the mark to go', 5_000);
});

test("#693: the thresholds agent_patch sets for a far child reach the relay record its machine judges it by", async (t) => {
  const w = world(t);
  parentHolds(w, 'c-watch');
  childHolds(w, 'c-watch');
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => connected(relayLinks), 'the parent to connect to child-box');
  await relayLinks.thresholds('child-box', { parentId: PARENT_ID, childId: 'c-watch', stuckMs: 90_000, inactiveMs: 120_000 });
  const far = inHome(w.childHome, () => readRelayRecord('c-watch'));
  assert.deepEqual([far?.stuckMs, far?.inactiveMs], [90_000, 120_000]);
  await relayLinks.thresholds('child-box', { parentId: PARENT_ID, childId: 'c-watch', stuckMs: 90_000 });
  assert.equal(inHome(w.childHome, () => readRelayRecord('c-watch'))?.inactiveMs, undefined, 'a threshold left out goes back to the default');
  await assert.rejects(relayLinks.thresholds('child-box', { parentId: 'someone-else', childId: 'c-watch', stuckMs: 90_000 }), /holds no running child c-watch for parent someone-else/);
});

/** A far judge in this process, on the child's home, whose verdicts land in `sent`. */
function judgeHere(w: World, book: ActivityBook, sent: RelayVerdict[], clock: () => number): RelayJudge {
  const judge = new RelayJudge({ activity: book, sink: { verdict: (_record, verdict) => void sent.push(verdict) }, herdrFor: (socketPath) => new HerdrClient({ socketPath }), now: clock, tickMs: 3_600_000 });
  w.closers.push(() => judge.stop());
  return judge;
}

async function passUntil(judge: RelayJudge, done: () => boolean, passes = 100): Promise<void> {
  for (let pass = 0; pass < passes && !done(); pass += 1) {
    await judge.pass();
    await delay(20);
  }
}

test("#693: a far child whose adapter's last connection closes is still judged on its own machine, from its transcript", async (t) => {
  const w = world(t, 'child');
  saveRelayRecord({ ...relayRecord('c-left'), kind: 'pi' } as RelayRecord);
  saveRelayParentList({ parentId: PARENT_ID, childIds: ['c-left'], at: new Date().toISOString(), verdicts: true });
  const { herdr } = await farHerdr(t);
  const sent: RelayVerdict[] = [];
  let clock = Date.now();
  const judge = judgeHere(w, new ActivityBook(), sent, () => clock);
  const connection = {};
  judge.follow(connection, 'c-left', 'w1:p5', { session: 'session-c-left', herdr: herdr.socketPath });
  await herdr.waitFor('agent.list');
  await passUntil(judge, () => sent.some((verdict) => verdict.event === 'judging'));
  judge.leave(connection);
  (herdr as unknown as { idle: () => void }).idle();
  await passUntil(judge, () => false, 5);
  clock += 6_000;
  await passUntil(judge, () => sent.some((verdict) => verdict.event === 'idle'));
  assert.deepEqual(sent.map((verdict) => verdict.event).filter((event) => event !== 'inactive'), ['judging', 'idle'], JSON.stringify(sent));
});

test('#693: a far daemon that starts again follows the pane its relay record judges, with no hello, and announces it under the same receipt', async (t) => {
  const w = world(t, 'child');
  const { herdr } = await farHerdr(t);
  saveRelayRecord({ ...relayRecord('c-back'), kind: 'pi', judging: 'w1:p5', judgedIn: { session: 'session-c-back', herdr: herdr.socketPath }, turnTold: { seq: 0, paneId: 'w1:p5' } } as RelayRecord);
  saveRelayParentList({ parentId: PARENT_ID, childIds: ['c-back'], at: new Date().toISOString(), verdicts: true });
  const sent: { verdict: RelayVerdict; key: string }[] = [];
  let clock = Date.now();
  const judge = new RelayJudge({ activity: new ActivityBook(), sink: { verdict: (_record, verdict, key) => void sent.push({ verdict, key }) }, herdrFor: (socketPath) => new HerdrClient({ socketPath }), now: () => clock, tickMs: 3_600_000 });
  w.closers.push(() => judge.stop());
  judge.resume();
  await herdr.waitFor('agent.list');
  (herdr as unknown as { idle: () => void }).idle();
  await passUntil(judge, () => false, 5);
  clock += 6_000;
  await passUntil(judge, () => sent.some(({ verdict }) => verdict.event === 'idle'));
  assert.deepEqual(sent.map(({ verdict }) => verdict.event).filter((event) => event !== 'inactive'), ['judging', 'idle'], JSON.stringify(sent));
  assert.equal(sent[0]?.key, 'judging:w1:p5:1:0', 'the announcement repeats the receipt the first one had');
});

test('#693: a far judge that herdr refuses hands judging back to the parent, and the relay record starts a new epoch', async (t) => {
  const w = world(t, 'child');
  const herdr = await startFakeHerdr({
    subscribe: (socket, request) => {
      socket.write(`${JSON.stringify({ id: (request as unknown as { id: string }).id, error: { code: 'refused', message: 'no such pane' } })}\n`);
      return true;
    },
  });
  t.after(() => herdr.stop());
  saveRelayRecord({ ...relayRecord('c-refused'), kind: 'pi', judging: 'w1:p5', judgedIn: { session: 'session-c-refused', herdr: herdr.socketPath }, turnTold: { seq: 2, paneId: 'w1:p5' } } as RelayRecord);
  saveRelayParentList({ parentId: PARENT_ID, childIds: ['c-refused'], at: new Date().toISOString(), verdicts: true });
  const sent: { verdict: RelayVerdict; key: string }[] = [];
  const judge = new RelayJudge({ activity: new ActivityBook(), sink: { verdict: (_record, verdict, key) => void sent.push({ verdict, key }) }, herdrFor: (socketPath) => new HerdrClient({ socketPath }), tickMs: 3_600_000 });
  w.closers.push(() => judge.stop());
  judge.resume();
  await until(() => sent.some(({ verdict }) => verdict.event === 'released'), 'the hand-back', 5_000, () => sent);
  const released = sent.find(({ verdict }) => verdict.event === 'released');
  assert.equal(released?.key, 'released:w1:p5:1');
  assert.deepEqual([released?.verdict.paneId, released?.verdict.epoch], ['w1:p5', 1]);
  const record = readRelayRecord('c-refused');
  assert.deepEqual([record?.judging, record?.judgedIn, record?.judgeEpoch], [undefined, undefined, 2]);
});

test("#693: the parent takes a hand-back, ignores the far machine's verdicts from that epoch, and judges the child itself again", async (t) => {
  const w = world(t);
  parentHolds(w, 'c-handed', { completionSeq: 0, turnNotified: { seq: 0, paneId: 'w1:p5' } });
  const line = (receipt: string, verdict: RelayVerdict) => inHome(w.parentHome, () => store().appendReport({ parentId: PARENT_ID, childId: 'c-handed', childName: 'child-c-handed', status: 'progress', text: 'from child-box', receipt, verdict }));
  const { herdr, client } = await farHerdr(t);
  const offered = new Map<string, string>();
  const watcher = inHome(w.parentHome, () => new Watcher({ client, clientFor: async () => client, parentId: PARENT_ID, limits: { idleMs: 40, blockedMs: 20, stuckMs: 60_000 }, tickMs: 15, screenPollMs: 0, onEntries: (list) => {
    for (const entry of list) offered.set(entry.receipt, `${entry.event}: ${entry.text}`);
  } }));
  w.closers.push(() => watcher.stop());
  watcher.start();
  const child = () => inHome(w.parentHome, () => readParent(PARENT_ID)?.children.find((entry) => entry.id === 'c-handed'));
  line('rv-00000000000000a1', { event: 'judging', paneId: 'w1:p5', completionSeq: 0, epoch: 1 });
  await until(() => child()?.judgedFar?.epoch === 1, 'the parent to hold epoch 1');
  line('rv-00000000000000a2', { event: 'released', paneId: 'w1:p5', epoch: 1 });
  await until(() => child()?.judgedFar === undefined && child()?.farReleased === 1, 'the hand-back to clear judgedFar');
  line('rv-00000000000000a3', { event: 'idle', paneId: 'w1:p5', completionSeq: 1, epoch: 1, lastMessage: 'a verdict from a judge that handed back' });
  line('rv-00000000000000a4', { event: 'judging', paneId: 'w1:p5', completionSeq: 0, epoch: 1 });
  (herdr as unknown as { idle: () => void }).idle();
  await until(() => [...offered.values()].some((text) => text.startsWith('idle:')), 'the parent\'s own idle', 5_000, () => [...offered.values()]);
  await delay(300);
  const idles = [...offered.values()].filter((text) => text.startsWith('idle:'));
  assert.equal(idles.length, 1, idles.join('\n---\n'));
  assert.doesNotMatch(idles[0] ?? '', /a judge that handed back/);
  assert.equal(child()?.judgedFar, undefined, 'an announcement from the epoch handed back does not take judging again');
});

test('#693: a far judge whose herdr goes away hands judging back, and nothing it awaited is left to end the daemon', async (t) => {
  const w = world(t, 'child');
  saveRelayRecord({ ...relayRecord('c-gone'), kind: 'pi' } as RelayRecord);
  saveRelayParentList({ parentId: PARENT_ID, childIds: ['c-gone'], at: new Date().toISOString(), verdicts: true });
  const { herdr } = await farHerdr(t);
  const escaped: unknown[] = [];
  const onRejection = (reason: unknown): void => void escaped.push(reason);
  process.on('unhandledRejection', onRejection);
  t.after(() => void process.off('unhandledRejection', onRejection));
  const sent: RelayVerdict[] = [];
  const judge = judgeHere(w, new ActivityBook(), sent, () => Date.now());
  judge.follow({}, 'c-gone', 'w1:p5', { session: 'session-c-gone', herdr: herdr.socketPath });
  await herdr.waitFor('agent.list');
  await passUntil(judge, () => sent.some((verdict) => verdict.event === 'judging'));
  await herdr.stop();
  await until(() => sent.some((verdict) => verdict.event === 'released'), 'the hand-back', 5_000, () => sent);
  await delay(100);
  assert.deepEqual(escaped, [], 'a subscription herdr ended is handled, not left unhandled');
  assert.equal(readRelayRecord('c-gone')?.judging, undefined);
});

/** A far judge in this process that keeps each verdict with its receipt. */
function keptJudge(w: World, clock: () => number): { judge: RelayJudge; sent: { verdict: RelayVerdict; key: string }[] } {
  const sent: { verdict: RelayVerdict; key: string }[] = [];
  const judge = new RelayJudge({ activity: new ActivityBook(), sink: { verdict: (_record, verdict, key) => void sent.push({ verdict, key }) }, herdrFor: (socketPath) => new HerdrClient({ socketPath }), now: clock, tickMs: 3_600_000 });
  w.closers.push(() => judge.stop());
  return { judge, sent };
}

const exitedOf = <T extends { verdict: RelayVerdict }>(sent: T[]): T[] => sent.filter(({ verdict }) => verdict.event === 'exited');

test('#762: a far judge whose parent takes ends says what it covers, and tells a pane that closed as one exited verdict, once across its own restart', async (t) => {
  const w = world(t, 'child');
  saveRelayRecord({ ...relayRecord('c-end'), kind: 'pi' } as RelayRecord);
  saveRelayParentList({ parentId: PARENT_ID, childIds: ['c-end'], at: new Date().toISOString(), verdicts: true, ends: true });
  const { herdr } = await farHerdr(t);
  const { judge, sent } = keptJudge(w, () => Date.now());
  judge.follow({}, 'c-end', 'w1:p5', { session: 'session-c-end', herdr: herdr.socketPath });
  await herdr.waitFor('agent.list');
  await passUntil(judge, () => sent.some(({ verdict }) => verdict.event === 'judging'));
  assert.deepEqual(sent.find(({ verdict }) => verdict.event === 'judging')?.verdict.covers, ['blocked', 'exited']);
  herdr.send({ event: 'pane_closed', data: { pane_id: 'w1:p5', exit_code: 0 } });
  await until(() => exitedOf(sent).length > 0, 'the exited verdict', 5_000, () => sent);
  const [exit] = exitedOf(sent);
  assert.deepEqual([exit?.verdict.paneId, exit?.verdict.epoch, exit?.verdict.end?.how, exit?.verdict.end?.code], ['w1:p5', 1, 'closed', 0]);
  assert.equal(exit?.key, `exited:w1:p5:${readRelayRecord('c-end')?.registeredAt}`);
  assert.equal(readRelayRecord('c-end')?.endTold, 'w1:p5', 'the record notes the exit after the entry');
  // A daemon that starts again follows no pane that ended, and tells nothing.
  const again = keptJudge(w, () => Date.now());
  again.judge.resume();
  await delay(300);
  await again.judge.pass();
  assert.deepEqual(again.sent, []);
  assert.equal(exitedOf(sent).length, 1);
});

test('#762: a far judge whose parent does not take ends covers nothing and tells no exit', async (t) => {
  const w = world(t, 'child');
  saveRelayRecord({ ...relayRecord('c-noends'), kind: 'pi' } as RelayRecord);
  saveRelayParentList({ parentId: PARENT_ID, childIds: ['c-noends'], at: new Date().toISOString(), verdicts: true });
  const { herdr } = await farHerdr(t);
  const { judge, sent } = keptJudge(w, () => Date.now());
  judge.follow({}, 'c-noends', 'w1:p5', { session: 'session-c-noends', herdr: herdr.socketPath });
  await herdr.waitFor('agent.list');
  await passUntil(judge, () => sent.some(({ verdict }) => verdict.event === 'judging'));
  assert.equal(sent.find(({ verdict }) => verdict.event === 'judging')?.verdict.covers, undefined);
  herdr.send({ event: 'pane_closed', data: { pane_id: 'w1:p5' } });
  await delay(300);
  await judge.pass();
  assert.deepEqual(exitedOf(sent), []);
});

test("#762: a far daemon that starts again and finds the pane gone tells the exit it owed, as missing", async (t) => {
  const w = world(t, 'child');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  saveRelayRecord({ ...relayRecord('c-lost'), kind: 'pi', judging: 'w1:p5', judgedIn: { session: 'session-c-lost', herdr: herdr.socketPath }, turnTold: { seq: 0, paneId: 'w1:p5' } } as RelayRecord);
  saveRelayParentList({ parentId: PARENT_ID, childIds: ['c-lost'], at: new Date().toISOString(), verdicts: true, ends: true });
  const { judge, sent } = keptJudge(w, () => Date.now());
  judge.resume();
  await until(() => exitedOf(sent).length > 0, 'the exited verdict', 5_000, () => sent);
  assert.equal(exitedOf(sent)[0]?.verdict.end?.how, 'missing');
  assert.ok(sent.every(({ verdict }) => verdict.event !== 'released'), 'a pane that ended is no hand-back');
  assert.equal(readRelayRecord('c-lost')?.endTold, 'w1:p5');
});

test('#762: a far judge reads the dialog a blocked child is on and tells it once, with its text and its screen', async (t) => {
  const w = world(t, 'child');
  saveRelayRecord({ ...relayRecord('c-ask'), kind: 'pi' } as RelayRecord);
  saveRelayParentList({ parentId: PARENT_ID, childIds: ['c-ask'], at: new Date().toISOString(), verdicts: true, ends: true });
  const { herdr } = await farHerdr(t, { status: 'blocked', screen: PERMISSION_QUESTION });
  let clock = Date.now();
  const { judge, sent } = keptJudge(w, () => clock);
  judge.follow({}, 'c-ask', 'w1:p5', { session: 'session-c-ask', herdr: herdr.socketPath });
  await herdr.waitFor('agent.list');
  await passUntil(judge, () => sent.some(({ verdict }) => verdict.event === 'judging'));
  clock += 10_000;
  await passUntil(judge, () => sent.some(({ verdict }) => verdict.event === 'blocked'));
  clock += 10_000;
  await passUntil(judge, () => false, 5);
  const blocked = sent.filter(({ verdict }) => verdict.event === 'blocked');
  assert.equal(blocked.length, 1, JSON.stringify(sent));
  assert.match(blocked[0]?.verdict.line ?? '', /Do you want to proceed/);
  assert.match(blocked[0]?.verdict.screen ?? '', /rm -rf build/);
  assert.deepEqual([blocked[0]?.verdict.paneId, blocked[0]?.verdict.epoch], ['w1:p5', 1]);
  assert.equal(herdr.requests.filter((request) => request.method === 'agent.send_keys').length, 0, 'the judge reports a dialog and never answers it');
});

/** The parent's watcher over a far child that its machine judges and ends for, with the far herdr counted. */
async function endedFarWatcher(t: test.TestContext, w: World, extra: Partial<ChildRecord> = {}, options: Partial<ConstructorParameters<typeof Watcher>[0]> = {}) {
  const at = new Date().toISOString();
  parentHolds(w, 'c-ends', { harnessSeenAt: at, turnNotified: { seq: 0, paneId: 'w1:p5' }, judgedFar: { paneId: 'w1:p5', since: at, after: 0, epoch: 1, covers: ['blocked', 'exited'] }, ...extra } as Partial<ChildRecord>);
  const { herdr, client } = await farHerdr(t);
  const offered = new Map<string, string>();
  const cleanups: string[] = [];
  const watcher = inHome(w.parentHome, () => new Watcher({ client, clientFor: async () => client, parentId: PARENT_ID, limits: { idleMs: 40, blockedMs: 20, stuckMs: 60_000 }, tickMs: 15, screenPollMs: 0, cleanupRemote: async (child) => void cleanups.push(child.id), onEntries: (list) => {
    for (const entry of list) offered.set(entry.receipt, `${entry.event}: ${entry.text}`);
  }, ...options }));
  w.closers.push(() => watcher.stop());
  watcher.start();
  const line = (receipt: string, verdict: RelayVerdict) => inHome(w.parentHome, () => store().appendReport({ parentId: PARENT_ID, childId: 'c-ends', childName: 'child-c-ends', status: 'progress', text: 'from child-box', receipt, verdict }));
  const child = () => inHome(w.parentHome, () => readParent(PARENT_ID)?.children.find((entry) => entry.id === 'c-ends'));
  return { herdr, client, offered, cleanups, watcher, line, child };
}

/** A daemon for the child's machine as a real process, so a case can stop it with its socket open. */
async function farDaemonProcess(w: World): Promise<number> {
  const socket = path.join(w.childHome, 'daemon.sock');
  await startDaemonProcess(w.childHome, socket);
  const pid = readLock(w.childHome)?.pid;
  assert.ok(pid, 'the far daemon records its pid');
  w.closers.push(async () => {
    try {
      process.kill(pid, 'SIGCONT');
    } catch {}
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
    for (let waited = 0; waited < 100 && isAlive(pid); waited += 1) await delay(50);
    try {
      if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    } catch {}
  });
  return pid;
}

test('#762: a stopped far daemon leaves its socket open, and the parent says the machine is unobserved once and reachable once', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-ends', { harnessSeenAt: new Date().toISOString(), turnNotified: { seq: 0, paneId: 'w1:p5' }, judgedFar: { paneId: 'w1:p5', since: new Date().toISOString(), after: 0, epoch: 1, covers: ['blocked', 'exited'] } } as Partial<ChildRecord>);
  const pid = await farDaemonProcess(w);
  const { links: relayLinks } = await parentDaemon(w, links(w, { heartbeatMs: 150 }));
  await until(() => connected(relayLinks), 'the parent to connect to child-box', 20_000, () => ({ state: relayLinks.state('child-box'), connected: relayLinks.connectedHosts(), parent: inHome(w.parentHome, () => readParent(PARENT_ID)?.children.map((c) => [c.id, c.host, c.exitedAt, c.judgedFar?.covers])), env: process.env['BELLWETHER_HOME'], logs: w.logs.slice(-10), daemon: fs.existsSync(path.join(w.childHome, 'daemon.log')) ? fs.readFileSync(path.join(w.childHome, 'daemon.log'), 'utf8').split('\n').slice(-10) : 'no daemon.log' }));
  const seen = new Map<string, string>();
  const offered = (): string[] => [...seen.values()];
  const watcher = inHome(w.parentHome, () => new Watcher({ client: new HerdrClient({ socketPath: path.join(w.root, 'no-herdr.sock') }), parentId: PARENT_ID, tickMs: 20, screenPollMs: 0, relayState: (host) => relayLinks.state(host), onEntries: (list) => {
    for (const entry of list) seen.set(entry.receipt, `${entry.event}: ${entry.text}`);
  } }));
  w.closers.push(() => watcher.stop());
  watcher.start();
  process.kill(pid, 'SIGSTOP');
  await until(() => relayLinks.state('child-box')?.status !== 'connected', 'the parent to find the far daemon silent', 10_000, () => relayLinks.state('child-box'));
  await until(() => offered().some((line) => line.startsWith('unreachable:')), 'the unobserved notice', 10_000, () => ({ offered: offered(), state: relayLinks.state('child-box'), logs: w.logs.slice(-8) }));
  await delay(500);
  const unreachable = offered().filter((line) => line.startsWith('unreachable:'));
  assert.equal(unreachable.length, 1, offered().join('\n---\n'));
  assert.match(unreachable[0] ?? '', /machine child-box/);
  assert.match(unreachable[0] ?? '', /child-c-ends/);
  assert.match(unreachable[0] ?? '', /relay-ping/);
  // A verdict written while the daemon is stopped waits on its disk, and the link hands it over after the notice.
  inHome(w.childHome, () => saveForward({ receipt: 'rv-0000000000000770', childId: 'c-ends', parentId: PARENT_ID, status: 'progress', text: 'queued while stopped', at: new Date().toISOString(), verdict: { event: 'idle', epoch: 1, paneId: 'w1:p5', completionSeq: 1, lastMessage: 'from the queued verdict' } }));
  process.kill(pid, 'SIGCONT');
  await until(() => connected(relayLinks), 'the parent to hear the far daemon again', 15_000, () => ({ state: relayLinks.state('child-box'), logs: w.logs.slice(-8) }));
  await until(() => offered().some((line) => line.startsWith('reachable:')), 'the answers-again notice', 10_000, () => offered());
  await until(() => offered().some((line) => line.startsWith('idle:')), 'the queued verdict', 10_000, () => offered());
  await delay(500);
  assert.equal(offered().filter((line) => line.startsWith('reachable:')).length, 1, offered().join('\n---\n'));
  assert.equal(offered().filter((line) => line.startsWith('idle:')).length, 1, offered().join('\n---\n'));
  assert.match(offered().find((line) => line.startsWith('idle:')) ?? '', /from the queued verdict/);
});

test('#762: a parent holds no connection to a far herdr while its machine judges and ends for every child there, and takes the far exit once', async (t) => {
  const w = world(t);
  const { herdr, offered, cleanups, line, child } = await endedFarWatcher(t, w);
  await delay(600);
  assert.equal(herdr.connectionCount, 0, `the watcher dialled the far herdr: ${JSON.stringify(herdr.requests.map((request) => request.method))}`);
  line('rv-00000000000000e1', { event: 'exited', epoch: 1, paneId: 'w1:p5', end: { how: 'closed', at: new Date().toISOString(), code: 3 } });
  line('rv-00000000000000e1', { event: 'exited', epoch: 1, paneId: 'w1:p5', end: { how: 'closed', at: new Date().toISOString(), code: 3 } });
  await until(() => child()?.exitedAt !== undefined, 'the exit to reach the record', 5_000, () => [...offered.values()]);
  await delay(300);
  assert.deepEqual([child()?.paneEnd?.how, child()?.paneEnd?.code], ['closed', 3]);
  assert.equal([...offered.values()].filter((text) => text.startsWith('exited:')).length, 1, [...offered.values()].join('\n---\n'));
  assert.deepEqual(cleanups, ['c-ends'], 'the relay cleanup starts once, from the verdict');
});

test('#762: a far exit verdict from an epoch that machine handed back is not heard', async (t) => {
  const w = world(t);
  const { line, child, offered } = await endedFarWatcher(t, w, { judgedFar: { paneId: 'w1:p5', since: new Date().toISOString(), after: 0, epoch: 2, covers: ['blocked', 'exited'] }, farReleased: 1 } as Partial<ChildRecord>);
  line('rv-00000000000000e2', { event: 'exited', epoch: 1, paneId: 'w1:p5', end: { how: 'closed', at: new Date().toISOString() } });
  await delay(500);
  assert.equal(child()?.exitedAt, undefined);
  assert.deepEqual([...offered.values()].filter((text) => text.startsWith('exited:')), []);
});

test("#762: a far daemon that never said it covers ends keeps the parent's own subscription", async (t) => {
  const w = world(t);
  const { herdr, watcher } = await endedFarWatcher(t, w, { judgedFar: { paneId: 'w1:p5', since: new Date().toISOString(), after: 0, epoch: 1 } } as Partial<ChildRecord>);
  await until(() => watcher.subscribedPanes('child-box') !== undefined, 'the subscription of a far daemon that predates ends', 5_000);
  assert.ok(herdr.connectionCount > 0);
});

test("#762: a parent keeps its subscription until it has told the turns up to the one the far machine counts after", async (t) => {
  const w = world(t);
  const { watcher } = await endedFarWatcher(t, w, { judgedFar: { paneId: 'w1:p5', since: new Date().toISOString(), after: 2, epoch: 1, covers: ['blocked', 'exited'] }, turnNotified: { seq: 1, paneId: 'w1:p5' } } as Partial<ChildRecord>);
  await until(() => watcher.subscribedPanes('child-box') !== undefined, 'the subscription while a turn is untold', 5_000);
});

test('#762: a far dialog the parent answers goes as a relay request, and the parent types nothing into the far pane', async (t) => {
  const w = world(t);
  const asked: string[] = [];
  const { herdr, line, offered } = await endedFarWatcher(t, w, {}, { answerFar: async (child: ChildRecord) => (asked.push(child.id), []) });
  line('rv-00000000000000b1', { event: 'blocked', epoch: 1, paneId: 'w1:p5', status: 'blocked', line: 'WARNING: Loading development channels', screen: CHANNEL_WITHOUT_PROMPT });
  await until(() => asked.length > 0, 'the answer to go to the far machine', 5_000, () => [...offered.values()]);
  await delay(300);
  assert.deepEqual(asked, ['c-ends']);
  assert.deepEqual([...offered.values()].filter((text) => text.startsWith('blocked:')), [], 'a startup question the parent answers is no event');
  assert.equal(herdr.connectionCount, 0);
});

test('#762: a far dialog a person owns reaches the parent as one blocked event with its text, and nothing is typed', async (t) => {
  const w = world(t);
  const asked: string[] = [];
  const { herdr, line, offered } = await endedFarWatcher(t, w, {}, { answerFar: async (child: ChildRecord) => (asked.push(child.id), []) });
  line('rv-00000000000000b2', { event: 'blocked', epoch: 1, paneId: 'w1:p5', status: 'blocked', line: 'Bash command: Do you want to proceed?', screen: PERMISSION_QUESTION });
  await until(() => [...offered.values()].some((text) => text.startsWith('blocked:')), 'the blocked event', 5_000);
  const blocked = [...offered.values()].filter((text) => text.startsWith('blocked:'));
  assert.equal(blocked.length, 1);
  assert.match(blocked[0] ?? '', /Do you want to proceed/);
  assert.deepEqual(asked, []);
  assert.equal(herdr.connectionCount, 0);
});

test('#762: a startup answer travels as a relay request that the far daemon types into its own pane', async (t) => {
  const w = world(t);
  parentHolds(w, 'c-ans');
  let answered = false;
  const herdr = await startFakeHerdr({
    respond: (request) => {
      if (request.method === 'pane.read') return { result: paneReadAnswer(request.params, answered ? EMPTY_PROMPT : CHANNEL_WITHOUT_PROMPT) };
      if (request.method === 'agent.send_keys') {
        answered = true;
        return { result: { type: 'ok' } };
      }
      if (request.method === 'agent.list') return { result: { type: 'agent_list', agents: [{ pane_id: 'w1:p5', agent: 'claude', agent_status: answered ? 'idle' : 'blocked', completion_seq: 0, state_change_seq: 1 }] } };
      return undefined;
    },
  });
  t.after(() => herdr.stop());
  inHome(w.childHome, () => saveRelayRecord({ ...relayRecord('c-ans'), judging: 'w1:p5', judgedIn: { session: 'session-c-ans', herdr: herdr.socketPath } } as RelayRecord));
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => connected(relayLinks), 'the parent to connect to child-box');
  const decisions = await relayLinks.answer('child-box', { parentId: PARENT_ID, childId: 'c-ans' });
  assert.ok(herdr.requests.some((request) => request.method === 'agent.send_keys'), 'the far daemon typed the answer');
  assert.ok(Array.isArray(decisions));
  await assert.rejects(relayLinks.answer('child-box', { parentId: 'someone-else', childId: 'c-ans' }), /holds no running child c-ans for parent someone-else/);
});

test("#762: across two daemons, a far child's machine takes over its dialogs and its end, the parent drops its subscription there, and the far exit reaches the parent once", async (t) => {
  const w = world(t);
  const session = '7f3c2a10-aaaa-bbbb-cccc-000000000762';
  const cwd = '/work/far-ended';
  farTranscript(w, cwd, session, 'the far machine judged this turn');
  parentHolds(w, 'c-e2e', { cwd, session: { kind: 'id', value: session }, harnessSeenAt: new Date().toISOString() });
  inHome(w.childHome, () => saveRelayRecord({ ...relayRecord('c-e2e'), cwd }));
  const { herdr, client } = await farHerdr(t);
  const { links: relayLinks } = await parentDaemon(w);
  await until(() => connected(relayLinks), 'the parent to connect to child-box');
  const offered = new Map<string, string>();
  const cleanups: string[] = [];
  const watcher = inHome(w.parentHome, () => new Watcher({ client, clientFor: async () => client, parentId: PARENT_ID, limits: { idleMs: 40, blockedMs: 20, stuckMs: 60_000 }, tickMs: 15, screenPollMs: 0, relayState: (host) => relayLinks.state(host), cleanupRemote: async (child) => void cleanups.push(child.id), onEntries: (list) => {
    for (const entry of list) offered.set(entry.receipt, `${entry.event}: ${entry.text}`);
  } }));
  w.closers.push(() => watcher.stop());
  watcher.start();
  const adapter = await DaemonClient.connect(
    { harness: 'claude-code', session, cwd, host: 'child-box', depth: 1, herdrSocket: herdr.socketPath, childId: 'c-e2e', paneId: 'w1:p5' },
    { home: w.childHome, socketPath: path.join(w.childHome, 'daemon.sock'), spawn: false },
  );
  w.closers.push(() => adapter.close());
  const child = () => inHome(w.parentHome, () => readParent(PARENT_ID)?.children.find((entry) => entry.id === 'c-e2e'));
  await until(() => child()?.judgedFar?.covers?.join() === 'blocked,exited', 'the parent to learn that child-box covers dialogs and the end', 20_000, () => ({ judged: child()?.judgedFar, verdicts: verdicts(w) }));
  await until(() => watcher.subscribedPanes('child-box') === undefined, 'the parent to drop its subscription on the far herdr', 10_000);
  herdr.send({ event: 'pane_closed', data: { pane_id: 'w1:p5', exit_code: 0 } });
  await until(() => child()?.exitedAt !== undefined, 'the far exit to reach the parent', 15_000, () => ({ verdicts: verdicts(w), logs: w.logs.slice(-6) }));
  await delay(500);
  assert.equal([...offered.values()].filter((text) => text.startsWith('exited:')).length, 1, [...offered.values()].join('\n---\n'));
  assert.equal(verdicts(w).filter((verdict) => verdict.event === 'exited').length, 1);
  assert.deepEqual(cleanups, ['c-e2e']);
});
