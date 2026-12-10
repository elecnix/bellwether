// Tier 2: the relay records of a machine whose parents live elsewhere, and the
// pass that removes a record for a child its parent dropped (issue #428). Two
// machines are two Bellwether homes in one temporary root, joined by the fake
// ssh. The parent's daemon runs in this process; the child's machine runs its
// own daemon, started through the relay bridge as it is in use.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { relayChildPath, relayParentPath } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, readRelayParentList, readRelayRecord, saveRelayParentList, saveRelayRecord, type RelayRecord } from '../../src/core/relay-records.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { DAEMON_PROTOCOL, formatRequest } from '../../src/daemon/protocol.ts';
import type { Daemon } from '../../src/daemon/server.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { tree } from '../fixtures/tree.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');
const PARENT_ID = 'claude-code-the-parent';
const MACHINE = 'child-box';

interface World {
  root: string;
  parentHome: string;
  childHome: string;
  ssh?: FakeSsh;
  /** The herdr the child's machine runs, which the detached daemon there reads through its environment. */
  herdr?: FakeHerdr;
  logs: string[];
  /** When each stage between a call and a file on the other machine reached its mark (issue #465). */
  timeline: Timeline;
  closers: (() => Promise<void> | void)[];
}

interface Mark {
  at: number;
  what: string;
}

/**
 * When each stage of a wait reached its mark, so a bound that runs out names
 * the stage that spent it rather than the last file the case polled (#465).
 */
class Timeline {
  readonly startedAt = Date.now();
  private readonly marks: Mark[] = [];
  private last?: string;

  mark(what: string, at = Date.now()): void {
    this.marks.push({ at: Math.max(0, at - this.startedAt), what });
  }

  /** Record what a poll saw, once per change, so 800 polls print as the handful of states they found. */
  observed(what: () => string): void {
    const now = what();
    if (now === this.last) return;
    this.last = now;
    this.mark(`saw ${now}`);
  }

  lines(): string[] {
    return this.marks.map(({ at, what }) => `${String(Math.round(at)).padStart(7)} ms  ${what}`);
  }
}

function scratch(t: test.TestContext, here: 'parent' | 'child' = 'parent'): World {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-relay-prune-'));
  // The removal runs after every hook this case registers, so a client it closes last cannot reopen a daemon (issue #468).
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [parentHome, childHome]) fs.mkdirSync(home, { recursive: true });
  const world: World = { root, parentHome, childHome, logs: [], timeline: new Timeline(), closers: [] };
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  const local = here === 'parent' ? parentHome : childHome;
  process.env['BELLWETHER_HOME'] = local;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(local, 'daemon.sock');
  t.after(async () => {
    for (const close of world.closers.reverse()) await close();
    await stopDaemonsUnder(root, childHome);
    await world.ssh?.drop();
    await world.herdr?.stop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  return world;
}

/** Point this process's Bellwether home at one machine. */
function inHome<T>(home: string, fn: () => T): T {
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  try {
    return fn();
  } finally {
    process.env['BELLWETHER_HOME'] = previous;
  }
}

function child(id: string, cwd: string): ChildRecord {
  const at = new Date(Date.now() - 60_000).toISOString();
  return { id, name: `child-${id}`, kind: 'claude', harness: 'claude-code', paneId: 'w1:p5', host: MACHINE, cwd, startedAt: at, lastStatus: 'working', statusChangedAt: at, lastBusyAt: at, depth: 1 };
}

/** What the parent's registry holds for the children that run on the other machine. */
function parentHolds(w: World, children: ChildRecord[]): void {
  inHome(w.parentHome, () => {
    const record = readParent(PARENT_ID) ?? emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' });
    record.children = children;
    saveParent(record);
  });
}

/** What the child's machine keeps for one of those children. */
function childHolds(w: World, record: RelayRecord): void {
  inHome(w.childHome, () => saveRelayRecord(record));
}

function relayRecord(id: string, extra: Partial<RelayRecord> = {}): RelayRecord {
  return { schema: RELAY_SCHEMA, childId: id, name: `child-${id}`, kind: 'claude', parentId: PARENT_ID, cwd: '/work/one', registeredAt: new Date(Date.now() - 60_000).toISOString(), lastForwardedAt: new Date(Date.now() - 60_000).toISOString(), ...extra };
}

const machines = async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true });

/** A log sink that keeps the line for the case's assertions and marks when it arrived. */
function logTo(w: World): (line: string) => void {
  return (line) => {
    w.timeline.mark(`log: ${line}`);
    w.logs.push(line);
  };
}

function links(w: World): RelayLinks {
  return new RelayLinks({ resolve: machines, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, log: logTo(w) });
}

/** The parent's daemon, which dials the other machine and sends it the children its registry holds there. */
async function parentDaemon(w: World, relayLinks: RelayLinks): Promise<Daemon> {
  const daemon = await startDaemon({ socketPath: path.join(w.parentHome, 'daemon.sock'), home: w.parentHome, factory: () => stubService(), links: relayLinks, log: logTo(w) });
  w.closers.push(() => daemon.close());
  return daemon;
}

function stubService() {
  return {
    tool: async (name: string) => `the session service ran ${name}`,
    markRead: () => {},
    onEvents: () => {},
    pending: () => [],
    watchPane: () => () => {},
    stop: () => {},
  };
}

async function until(check: () => boolean, what: string, timeoutMs = 20_000, where?: World, observe?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let polls = 0;
  while (!check()) {
    polls += 1;
    if (where && observe) where.timeline.observed(observe);
    if (Date.now() > deadline) {
      where?.timeline.mark(`gave up after ${polls} polls`);
      throw new Error(`timed out waiting for ${what}${where ? `\n${relayDetail(where)}` : ''}`);
    }
    await delay(25);
  }
  where?.timeline.mark(`${what}: done after ${polls} polls`);
}

/**
 * What the marks, the fake ssh and the other machine's daemon say about a wait
 * that ran out, so a failure names the stage that spent its bound (issue #465).
 */
function relayDetail(w: World): string {
  const lines = [...w.timeline.lines()];
  const events = w.ssh?.events() ?? [];
  if (events.length) {
    lines.push('  ssh:');
    let lastPid = -1;
    for (const event of events) {
      if (event.pid !== lastPid) {
        lastPid = event.pid;
        lines.push(`    pid ${event.pid} to ${event.target ?? '?'} from ${String(event.at - w.timeline.startedAt).padStart(7)} ms`);
      }
      const types = event.types?.length ? ` ${event.types.join(',')}` : '';
      lines.push(`      ${String(event.at - w.timeline.startedAt).padStart(7)} ms  ${event.event}${types}${event.code !== undefined ? ` code ${event.code}` : ''}`);
    }
  }
  const log = path.join(w.childHome, 'daemon.log');
  if (fs.existsSync(log)) {
    const tail = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).slice(-20);
    lines.push(`  the other machine's daemon log, last ${tail.length} lines:`, ...tail.map((line) => `    ${line}`));
  }
  return lines.join('\n');
}

function doctorOnChild(w: World): Promise<string> {
  const env = { ...process.env, BELLWETHER_HOME: w.childHome, BELLWETHER_DAEMON_SOCKET: path.join(w.childHome, 'daemon.sock'), HERDR_SOCKET_PATH: w.herdr?.socketPath ?? path.join(w.root, 'no-herdr.sock') };
  return new Promise((resolve) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'doctor'], { env, encoding: 'utf8' }, (_error, stdout) => resolve(stdout));
  });
}

test('a parent that drops a child proves it, one subscribe later, and the other machine removes that record whatever a herdr agent matches', async (t) => {
  const w = scratch(t);
  // Herdr there runs a Claude agent in the same directory, which is the loose match
  // that must not keep a record its parent has spoken about.
  w.herdr = await startFakeHerdr({ respond: (request) => (request.method === 'agent.list' ? { result: { type: 'agent_list', agents: [{ pane_id: 'w1:p5', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term_1', cwd: '/work/one', agent: 'claude', agent_status: 'working' }] } } : undefined) });
  w.ssh = installFakeSsh(t, w.root, { [MACHINE]: { home: w.childHome, userHome: path.dirname(w.childHome), env: { HERDR_SOCKET_PATH: w.herdr.socketPath } } });
  const dropped = child('aaaa1111', '/work/one');
  const kept = child('bbbb2222', '/work/one');
  parentHolds(w, [dropped, kept]);
  const liveRecord = relayRecord('bbbb2222', { messages: [{ id: 'm1', text: 'take this', from: 'Bellwether', at: new Date().toISOString() }] });
  childHolds(w, relayRecord('aaaa1111'));
  childHolds(w, liveRecord);
  const relayLinks = links(w);
  await parentDaemon(w, relayLinks);
  w.timeline.mark('the parent daemon started');
  // What each poll found on the other machine and on the link, so a bound that runs out shows the state it waited in.
  const seen = () => `far list ${JSON.stringify(inHome(w.childHome, () => readRelayParentList(PARENT_ID)?.childIds))}, record aaaa1111 ${inHome(w.childHome, () => readRelayRecord('aaaa1111')) ? 'here' : 'gone'}, link ${relayLinks.state(MACHINE)?.status ?? 'none'}`;
  // The subscribe carries the child ids, which the other machine keeps per parent.
  await until(() => inHome(w.childHome, () => readRelayParentList(PARENT_ID) !== undefined), 'the other machine to keep the list its parent sent', 20_000, w, seen);
  assert.deepEqual(inHome(w.childHome, () => readRelayParentList(PARENT_ID)?.childIds.slice().sort()), ['aaaa1111', 'bbbb2222']);
  // The parent drops one child and keeps the other, which keeps the link open.
  parentHolds(w, [kept]);
  relayLinks.sync();
  w.timeline.mark(`sync() returned with the link ${relayLinks.state(MACHINE)?.status ?? 'none'}`);
  await until(() => inHome(w.childHome, () => readRelayRecord('aaaa1111') === undefined), 'the record of the child its parent dropped to go', 20_000, w, seen);
  await until(() => inHome(w.childHome, () => readRelayParentList(PARENT_ID)?.childIds.length === 1), 'the shorter list to arrive', 20_000, w, seen);
  // The live record comes through whole, with the message it still owes that parent.
  assert.deepEqual(inHome(w.childHome, () => readRelayRecord('bbbb2222')), liveRecord);
  assert.equal(fs.existsSync(relayChildPath('aaaa1111')), false);
});

test('a child list that changes while the link is still connecting reaches the other machine once the link answers (issue #465)', async (t) => {
  const w = scratch(t);
  w.herdr = await startFakeHerdr();
  w.ssh = installFakeSsh(t, w.root, { [MACHINE]: { home: w.childHome, userHome: path.dirname(w.childHome), env: { HERDR_SOCKET_PATH: w.herdr.socketPath } } });
  const dropped = child('cccc1111', '/work/one');
  const kept = child('dddd2222', '/work/one');
  parentHolds(w, [dropped, kept]);
  childHolds(w, relayRecord('cccc1111'));
  childHolds(w, relayRecord('dddd2222'));
  // Hold what the other machine answers, so the parent is still connecting after
  // its subscribe reached the far daemon. A machine under load opens that window
  // on its own, and the case holds it open on purpose so the stage is not a race.
  const release = w.ssh.holdReplies();
  t.after(() => release());
  const relayLinks = links(w);
  await parentDaemon(w, relayLinks);
  const seen = () => `far list ${JSON.stringify(inHome(w.childHome, () => readRelayParentList(PARENT_ID)?.childIds))}, record cccc1111 ${inHome(w.childHome, () => readRelayRecord('cccc1111')) ? 'here' : 'gone'}, link ${relayLinks.state(MACHINE)?.status ?? 'none'}`;
  // The far daemon took the subscribe and saved the list, and the parent has read no answer yet.
  await until(() => inHome(w.childHome, () => readRelayParentList(PARENT_ID) !== undefined), 'the other machine to keep the list its parent sent', 20_000, w, seen);
  assert.equal(relayLinks.state(MACHINE)?.status, 'connecting', 'the parent is still connecting, so its subscribe went out before it could read the hello');
  // The parent drops one child while the answer is still on its way.
  parentHolds(w, [kept]);
  relayLinks.sync();
  w.timeline.mark(`sync() ran with the link still ${relayLinks.state(MACHINE)?.status ?? 'none'}`);
  release();
  w.timeline.mark('the far machine\'s answers were released');
  await until(() => inHome(w.childHome, () => readRelayRecord('cccc1111') === undefined), 'the record of the child its parent dropped to go', 20_000, w, seen);
  assert.deepEqual(inHome(w.childHome, () => readRelayParentList(PARENT_ID)?.childIds), ['dddd2222']);
  assert.ok(inHome(w.childHome, () => readRelayRecord('dddd2222')), 'the child its parent still runs keeps its record');
});

test('a list names only the live children, so the far machine keeps the live record and prunes the exited one', async (t) => {
  const w = scratch(t);
  w.herdr = await startFakeHerdr();
  w.ssh = installFakeSsh(t, w.root, { [MACHINE]: { home: w.childHome, userHome: path.dirname(w.childHome), env: { HERDR_SOCKET_PATH: w.herdr.socketPath } } });
  const live = child('llll1111', '/work/one');
  const exited = { ...child('llll2222', '/work/one'), exitedAt: new Date().toISOString() };
  parentHolds(w, [live, exited]);
  const liveRecord = relayRecord('llll1111');
  childHolds(w, liveRecord);
  childHolds(w, relayRecord('llll2222'));
  await parentDaemon(w, links(w));
  await until(() => inHome(w.childHome, () => readRelayParentList(PARENT_ID) !== undefined), 'the other machine to keep the list its parent sent');
  assert.deepEqual(inHome(w.childHome, () => readRelayParentList(PARENT_ID)?.childIds), ['llll1111'], 'the list names the child its parent still runs, not the one that exited');
  await until(() => inHome(w.childHome, () => readRelayRecord('llll2222') === undefined), 'the record of the exited child to go');
  assert.deepEqual(inHome(w.childHome, () => readRelayRecord('llll1111')), liveRecord);
});

test('a parent with zero live children there sends an empty list, which prunes the records its registry covers while an unforwarded one stays', async (t) => {
  const w = scratch(t);
  w.herdr = await startFakeHerdr();
  w.ssh = installFakeSsh(t, w.root, { [MACHINE]: { home: w.childHome, userHome: path.dirname(w.childHome), env: { HERDR_SOCKET_PATH: w.herdr.socketPath } } });
  // Its only child on this machine has exited, and its registry still holds that record.
  parentHolds(w, [{ ...child('oooo1111', '/work/one'), exitedAt: new Date().toISOString() }]);
  childHolds(w, relayRecord('oooo1111'));
  childHolds(w, relayRecord('pppp2222', { unforwarded: 2 }));
  await parentDaemon(w, links(w));
  await until(() => inHome(w.childHome, () => readRelayParentList(PARENT_ID) !== undefined), 'the empty list to arrive');
  assert.deepEqual(inHome(w.childHome, () => readRelayParentList(PARENT_ID)?.childIds), [], 'a parent with no live child there still speaks for the machine');
  await until(() => inHome(w.childHome, () => readRelayRecord('oooo1111') === undefined), 'the record its parent no longer names to go');
  assert.ok(inHome(w.childHome, () => readRelayRecord('pppp2222')), 'two reports have not reached the parent, so the record stays');
});

test('a parent that never saw the machine sends no list, so its record stays', async (t) => {
  const w = scratch(t, 'child');
  w.herdr = await startFakeHerdr();
  // No list exists for this parent, because its registry holds no record here.
  childHolds(w, relayRecord('qqqq3333', { parentId: 'claude-code-a-stranger', cwd: '/work/one' }));
  const asked = () => w.herdr?.requests.filter((request) => request.method === 'agent.list').length ?? 0;
  const daemon = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), links: links(w), herdr: () => new HerdrClient({ socketPath: w.herdr?.socketPath ?? path.join(w.root, 'no-herdr.sock') }), log: logTo(w) });
  w.closers.push(() => daemon.close());
  await until(() => asked() > 0, 'the pass to read the agents');
  await delay(200);
  assert.equal(inHome(w.childHome, () => readRelayParentList('claude-code-a-stranger')), undefined);
  assert.ok(inHome(w.childHome, () => readRelayRecord('qqqq3333')), 'a parent that knows nothing of this machine proves nothing about it');
});

test('a machine with no link prunes nothing inside the bound, and its records fall to the 30-day bound', async (t) => {
  const w = scratch(t, 'child');
  w.herdr = await startFakeHerdr();
  const long = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
  childHolds(w, relayRecord('rrrr4444', { cwd: '/work/one' }));
  childHolds(w, relayRecord('ssss5555', { cwd: '/work/one', registeredAt: long, lastForwardedAt: long }));
  const asked = () => w.herdr?.requests.filter((request) => request.method === 'agent.list').length ?? 0;
  const daemon = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), links: links(w), herdr: () => new HerdrClient({ socketPath: w.herdr?.socketPath ?? path.join(w.root, 'no-herdr.sock') }), log: logTo(w) });
  w.closers.push(() => daemon.close());
  await until(() => asked() > 0, 'the pass to read the agents');
  await until(() => inHome(w.childHome, () => readRelayRecord('ssss5555') === undefined), 'the record past the bound to go');
  assert.ok(inHome(w.childHome, () => readRelayRecord('rrrr4444')), 'a record inside the bound stays while no list names it');
  assert.ok(w.logs.some((line) => line.includes('relay record ssss5555 of parent') && line.includes('quiet for 40 days')), 'the removal names the age as its proof');
});

test('a subscribe from a daemon that predates the field sends no list, so it proves nothing', async (t) => {
  const w = scratch(t, 'child');
  w.herdr = await startFakeHerdr();
  childHolds(w, relayRecord('tttt6666', { cwd: '/work/one' }));
  const asked = () => w.herdr?.requests.filter((request) => request.method === 'agent.list').length ?? 0;
  const daemon = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), links: links(w), herdr: () => new HerdrClient({ socketPath: w.herdr?.socketPath ?? path.join(w.root, 'no-herdr.sock') }), log: logTo(w) });
  w.closers.push(() => daemon.close());
  await until(() => asked() > 0, 'the first pass to read the agents');
  // An older daemon sends the subscribe without `children`, and the daemon here must not read that as proof.
  const socket = net.createConnection(path.join(w.childHome, 'daemon.sock'));
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  socket.write(formatRequest({ type: 'relay-subscribe', protocol: DAEMON_PROTOCOL, parentIds: [PARENT_ID] }));
  const before = asked();
  await until(() => asked() > before, 'the pass the subscribe runs');
  await delay(200);
  socket.destroy();
  assert.equal(inHome(w.childHome, () => readRelayParentList(PARENT_ID)), undefined, 'no list is written for a subscribe that names none');
  assert.ok(inHome(w.childHome, () => readRelayRecord('tttt6666')), 'a missing field is no proof, so the record stays');
});

test('a parent that never spoke keeps a record an agent there matches, and loses one that nothing matches past the bound', async (t) => {
  const w = scratch(t, 'child');
  w.herdr = await startFakeHerdr({ respond: (request) => (request.method === 'agent.list' ? { result: { type: 'agent_list', agents: [{ pane_id: 'w2:p1', workspace_id: 'w2', tab_id: 'w2:t1', terminal_id: 'term_2', cwd: '/work/one', agent: 'claude', agent_status: 'idle' }] } } : undefined) });
  const long = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
  // A stray record nothing runs, and one an agent there still matches.
  childHolds(w, relayRecord('cccc3333', { cwd: '/work/gone', registeredAt: long, lastForwardedAt: long }));
  childHolds(w, relayRecord('dddd4444', { cwd: '/work/one', registeredAt: long, lastForwardedAt: long }));
  // The child's machine's own daemon, which runs the pass at its start.
  const daemon = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), links: links(w), herdr: () => new HerdrClient({ socketPath: w.herdr?.socketPath ?? path.join(w.root, 'no-herdr.sock') }), log: logTo(w) });
  w.closers.push(() => daemon.close());
  await until(() => inHome(w.childHome, () => readRelayRecord('cccc3333') === undefined), 'the stale record to go');
  assert.ok(inHome(w.childHome, () => readRelayRecord('dddd4444')), 'an agent there matches this record, so it stays');
});

test('a record with a report it never handed over keeps its place, and doctor names it with its age', async (t) => {
  const w = scratch(t, 'child');
  w.herdr = await startFakeHerdr();
  const long = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
  childHolds(w, relayRecord('eeee5555', { cwd: '/work/gone', registeredAt: long, lastForwardedAt: long, unforwarded: 2 }));
  const daemon = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), links: links(w), herdr: () => new HerdrClient({ socketPath: w.herdr?.socketPath ?? path.join(w.root, 'no-herdr.sock') }), log: logTo(w) });
  w.closers.push(() => daemon.close());
  await until(() => inHome(w.childHome, () => readRelayParentList(PARENT_ID) === undefined && fs.existsSync(path.join(w.childHome, 'relay', 'children'))), 'the pass to run');
  await delay(200);
  assert.ok(inHome(w.childHome, () => readRelayRecord('eeee5555')), 'two reports have not reached its parent, so the record stays');
  const out = await doctorOnChild(w);
  const line = out.split('\n').find((entry) => entry.includes('relay: child-eeee5555')) ?? '';
  assert.match(line, /^ {2}warn {2}/, out);
  assert.match(line, /child eeee5555/, out);
  assert.match(line, /parent claude-code-the-parent/, out);
  assert.match(line, /holds 2 reports/, out);
  assert.match(line, /registered 40 days ago/, out);
});

test('a parent that reconnects after a prune keeps the live child its registry names, and the next pass removes nothing', async (t) => {
  const w = scratch(t, 'child');
  const live = [{ pane_id: 'w3:p1', workspace_id: 'w3', tab_id: 'w3:t1', terminal_id: 'term_3', cwd: '/work/one', agent: 'claude', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', value: 'sess-live' } }];
  w.herdr = await startFakeHerdr({
    respond: (request) => {
      if (request.method === 'agent.list') return { result: { type: 'agent_list', agents: live } };
      if (request.method === 'pane.list') return { result: { type: 'pane_list', panes: live } };
      return undefined;
    },
  });
  const long = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
  childHolds(w, relayRecord('gggg7777', { cwd: '/work/gone', registeredAt: long, lastForwardedAt: long }));
  const first = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), links: links(w), herdr: () => new HerdrClient({ socketPath: w.herdr?.socketPath ?? path.join(w.root, 'no-herdr.sock') }), log: logTo(w) });
  await until(() => inHome(w.childHome, () => readRelayRecord('gggg7777') === undefined), 'the stale record to go');
  await first.close();

  // The parent comes back: it registers its live child again, and its hello names that child.
  const spawned = relayRecord('hhhh8888', { cwd: '/work/one', registeredAt: new Date().toISOString() });
  const adopted = relayRecord('iiii9999', { cwd: undefined, adopted: true, paneId: 'w3:p1', session: 'sess-live', registeredAt: new Date().toISOString() });
  childHolds(w, spawned);
  childHolds(w, adopted);
  inHome(w.childHome, () => saveRelayParentList({ parentId: PARENT_ID, childIds: ['hhhh8888'], at: new Date().toISOString() }));

  const asked = () => w.herdr?.requests.filter((request) => request.method === 'agent.list').length ?? 0;
  const before = asked();
  const again = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), links: links(w), herdr: () => new HerdrClient({ socketPath: w.herdr?.socketPath ?? path.join(w.root, 'no-herdr.sock') }), log: logTo(w) });
  w.closers.push(() => again.close());
  await until(() => asked() > before, 'the next pass to read the agents');
  await delay(200);
  // The registry comparison keeps the child the parent names, and the pane keeps the adopted one.
  assert.deepEqual(inHome(w.childHome, () => readRelayRecord('hhhh8888')), spawned);
  // Through JSON, so a key the record leaves out compares as left out.
  assert.deepEqual(inHome(w.childHome, () => readRelayRecord('iiii9999')), JSON.parse(JSON.stringify(adopted)));
});

test('a list written before the record keeps it, a list that names it keeps it, and a later list that omits it prunes it', async (t) => {
  const w = scratch(t, 'child');
  w.herdr = await startFakeHerdr();
  const started = new Date();
  inHome(w.childHome, () => saveRelayParentList({ parentId: PARENT_ID, childIds: [], at: new Date(started.getTime() - 60_000).toISOString() }));
  // The parent writes its record and registers the child here, and its next list
  // that names the child has not arrived yet.
  childHolds(w, relayRecord('jjjj0000', { cwd: '/work/one', registeredAt: started.toISOString() }));
  const asked = () => w.herdr?.requests.filter((request) => request.method === 'agent.list').length ?? 0;
  const pass = async () => {
    const before = asked();
    const daemon = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), links: links(w), herdr: () => new HerdrClient({ socketPath: w.herdr?.socketPath ?? path.join(w.root, 'no-herdr.sock') }), log: logTo(w) });
    await until(() => asked() > before, 'the pass to read the agents');
    await delay(150);
    await daemon.close();
  };
  await pass();
  assert.ok(inHome(w.childHome, () => readRelayRecord('jjjj0000')), 'a list older than the record says nothing about it');
  inHome(w.childHome, () => saveRelayParentList({ parentId: PARENT_ID, childIds: ['jjjj0000'], at: new Date().toISOString() }));
  await pass();
  assert.ok(inHome(w.childHome, () => readRelayRecord('jjjj0000')), 'a list that names the child keeps its record');
  inHome(w.childHome, () => saveRelayParentList({ parentId: PARENT_ID, childIds: [], at: new Date(Date.now() + 1_000).toISOString() }));
  await pass();
  assert.equal(inHome(w.childHome, () => readRelayRecord('jjjj0000')), undefined, 'a later list that omits the child prunes its record');
});

test('a freed record stays while its pair still holds the link, and goes past the bound once the link is gone', async (t) => {
  const w = scratch(t, 'child');
  w.herdr = await startFakeHerdr();
  const long = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
  const freed = relayRecord('ffff6666', { cwd: '/work/gone', registeredAt: long, lastForwardedAt: long, freed: { at: long, by: PARENT_ID } });
  childHolds(w, freed);
  const daemon = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), links: links(w), herdr: () => new HerdrClient({ socketPath: w.herdr?.socketPath ?? path.join(w.root, 'no-herdr.sock') }), log: logTo(w) });
  w.closers.push(() => daemon.close());
  // No parent's daemon has subscribed here, so the pair holds no link: the age removes it.
  await until(() => inHome(w.childHome, () => readRelayRecord('ffff6666') === undefined), 'the freed record with no link to go');
  const recent = relayRecord('99998888', { cwd: '/work/gone', freed: { at: new Date().toISOString(), by: PARENT_ID } });
  childHolds(w, recent);
  // A second pass runs at the start of a second daemon, and the record stays inside the bound.
  await daemon.close();
  const again = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), links: links(w), herdr: () => new HerdrClient({ socketPath: w.herdr?.socketPath ?? path.join(w.root, 'no-herdr.sock') }), log: logTo(w) });
  w.closers.push(() => again.close());
  await delay(300);
  assert.ok(inHome(w.childHome, () => readRelayRecord('99998888')), 'a freed record inside the bound stays');
  assert.equal(fs.existsSync(relayParentPath(PARENT_ID)), false);
});

test('a child that left this machine is off its parent\'s list for it, so the record it left goes (issue #445)', async (t) => {
  const w = scratch(t);
  w.herdr = await startFakeHerdr();
  w.ssh = installFakeSsh(t, w.root, { [MACHINE]: { home: w.childHome, userHome: path.dirname(w.childHome), env: { HERDR_SOCKET_PATH: w.herdr.socketPath } } });
  // The child ran here, and a move took it to the parent's own machine. Its record names
  // the place it left, and its parent's registry no longer runs it here.
  const earlier = new Date(Date.now() - 60_000).toISOString();
  const moved: ChildRecord = { ...child('mmmm1111', '/work/one'), host: 'local', movedFrom: { host: MACHINE, at: earlier, verb: 'move' } };
  parentHolds(w, [moved]);
  childHolds(w, relayRecord('mmmm1111'));
  await parentDaemon(w, links(w));
  await until(() => inHome(w.childHome, () => readRelayRecord('mmmm1111') === undefined), 'the record of the child that left to go');
  assert.deepEqual(inHome(w.childHome, () => readRelayParentList(PARENT_ID)?.childIds), [], 'the parent speaks for this machine with the child gone from it');
});
