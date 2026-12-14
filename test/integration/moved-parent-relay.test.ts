// Tier 2: a parent's far child, after the parent moved to another machine
// (issue #819). Three machines are three Bellwether homes in one temporary
// root: `old`, where the parent ran, `new`, where it runs now, and `child-box`,
// where its child runs. The fake ssh joins them, so each parent daemon dials
// `child-box` and collects its relay outbox for the parent's id.
//
// Only the daemon that serves the parent now may answer the child. The
// daemon the parent left keeps a tombstone under the same id, and a request
// that reaches it, in flight when the release lands, waits for the other
// daemon instead of being taken into the tombstone. A daemon that refuses
// while the serving one is connected does not decide the answer either.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { spoolPath } from '../../src/core/paths.ts';
import { emptyParent, mutateParent, readParent, releaseParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, listForwards, saveRelayRecord } from '../../src/core/relay-records.ts';
import type { ChildRecord, SpoolReport } from '../../src/core/types.ts';
import { DAEMON_PROTOCOL, formatRequest } from '../../src/daemon/protocol.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type Daemon, type ParentService } from '../../src/daemon/server.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');
const PARENT_ID = 'claude-code-the-mover';

interface World {
  root: string;
  /** The machine the parent left. */
  oldHome: string;
  /** The machine the parent runs on now. */
  newHome: string;
  /** The child's machine, reached as `child-box`. */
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

function world(t: test.TestContext): World {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-moved-'));
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const oldHome = path.join(root, 'old', '.bellwether');
  const newHome = path.join(root, 'new', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [oldHome, newHome, childHome]) fs.mkdirSync(home, { recursive: true });
  const ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome: path.dirname(childHome) } });
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  const closers: (() => Promise<void> | void)[] = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await stopDaemonsUnder(root, childHome);
    await ssh.drop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  return { root, oldHome, newHome, childHome, ssh, logs: [], closers };
}

function childRecord(id: string): ChildRecord {
  const at = new Date().toISOString();
  return { id, name: `child-${id}`, kind: 'claude', harness: 'claude-code', paneId: 'w1:p5', host: 'child-box', startedAt: at, lastStatus: 'working', statusChangedAt: at, lastBusyAt: at, depth: 1 };
}

/** A parent machine's registry for the parent, listing these children on `child-box`. */
function holds(home: string, childIds: string[]): void {
  inHome(home, () => {
    if (!readParent(PARENT_ID)) saveParent(emptyParent('claude-code', 'the-mover', '/work', { paneId: 'w1:p1' }));
    for (const id of childIds) upsertChild(PARENT_ID, childRecord(id));
  });
}

/** The relay record a spawn's `relay-register` writes on the child's machine. */
function childHolds(w: World, childId: string): void {
  inHome(w.childHome, () => saveRelayRecord({ schema: RELAY_SCHEMA, childId, name: `child-${childId}`, kind: 'claude', parentId: PARENT_ID, registeredAt: new Date().toISOString() }));
}

function spoolOf(home: string): SpoolReport[] {
  const file = inHome(home, () => spoolPath(PARENT_ID));
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as SpoolReport);
}

function waiting(w: World) {
  return inHome(w.childHome, () => listForwards());
}

function stubService(): ParentService {
  return { tool: async (name) => `the session service ran ${name}`, markRead: () => {}, onEvents: () => {}, pending: () => [], watchPane: () => () => {}, stop: () => {} };
}

const machines = async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true });

/** One parent machine's daemon, in this process, which dials `child-box`. Only one runs at a time, because a daemon reads its home from the environment. */
async function parentDaemon(w: World, home: string): Promise<{ daemon: Daemon; links: RelayLinks }> {
  process.env['BELLWETHER_HOME'] = home;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(home, 'daemon.sock');
  const links = new RelayLinks({ resolve: machines, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, log: (line) => w.logs.push(line) });
  const daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), home, factory: () => stubService(), links, log: (line) => w.logs.push(line) });
  w.closers.push(() => daemon.close());
  return { daemon, links };
}

/** The child reports from its own machine, as `parent_report` does through that machine's daemon. */
function childReports(w: World, childId: string, text: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = { ...process.env, BELLWETHER_HOME: w.childHome, BELLWETHER_DAEMON_SOCKET: path.join(w.childHome, 'daemon.sock') };
  return new Promise((resolve) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'report', '--child', childId, '--status', 'done', '--text', text], { env, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ code: error ? 1 : 0, stdout, stderr });
    });
  });
}

async function until(check: () => boolean, what: string, timeoutMs = 20_000, state?: () => unknown): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${state ? `; last seen: ${JSON.stringify(state())}` : ''}`);
    await delay(25);
  }
}

const connected = (links: RelayLinks): boolean => links.state('child-box')?.status === 'connected';

test('a report that reaches the daemon a parent left waits for the daemon that serves the parent now', async (t) => {
  const w = world(t);
  holds(w.oldHome, ['c-old']);
  childHolds(w, 'c-old');
  const old = await parentDaemon(w, w.oldHome);
  await until(() => connected(old.links), 'the old machine to connect to child-box');

  // The crossing released the record while the old daemon still collected for it: a report in flight lands in that window.
  inHome(w.oldHome, () =>
    mutateParent(PARENT_ID, (record) => {
      record.releasedAt = new Date().toISOString();
      record.releasedTo = 'new-box';
    }),
  );
  const posted = await childReports(w, 'c-old', 'sent while the parent moved');
  assert.equal(posted.code, 0, posted.stderr);
  assert.doesNotMatch(posted.stdout, /refused/, posted.stdout);
  assert.match(posted.stdout, /has not acknowledged it yet|saved as rp-/, 'the child hears that the report waits for the parent, not that it was refused');
  // A daemon that took it into the tombstone writes within the call, so give it one turn more than the call took.
  await delay(200);
  assert.deepEqual(spoolOf(w.oldHome), [], 'the tombstone took nothing');
  assert.equal(waiting(w).length, 1, 'the report waits on the child machine');

  // The machine the parent moved to holds its list now, and collects what waits.
  await old.daemon.close();
  holds(w.newHome, ['c-old']);
  const now = await parentDaemon(w, w.newHome);
  await until(() => spoolOf(w.newHome).length === 1, 'the report to reach the daemon that serves the parent', 20_000, () => ({ link: now.links.state('child-box'), waiting: waiting(w).length }));
  assert.equal(spoolOf(w.newHome)[0]?.text, 'sent while the parent moved');
  await until(() => waiting(w).length === 0, 'the child outbox to empty');
});

test('a released record stops the old machine collecting for it', async (t) => {
  const w = world(t);
  holds(w.oldHome, ['c-old']);
  childHolds(w, 'c-old');
  const old = await parentDaemon(w, w.oldHome);
  await until(() => connected(old.links), 'the old machine to connect to child-box');

  inHome(w.oldHome, () => releaseParent(PARENT_ID, { to: 'new-box' }));
  await until(() => old.links.state('child-box') === undefined, 'the old machine to close its link to child-box', 10_000, () => old.links.state('child-box'));
  assert.ok(w.logs.some((line) => /closed the connection to machine child-box/.test(line)), w.logs.join('\n'));
});

/**
 * A daemon collecting for the parent from the machine it left. It answers
 * every entry, with a refusal unless `accept` is set. `owner: { list: [],
 * ack: false }` is one from this build that says it serves no parent; no
 * options at all is one from before the owner field, which says nothing in
 * either frame.
 */
function staleDaemon(w: World, t: test.TestContext, options: { list?: string[]; ack?: boolean; accept?: boolean } = {}): { answered: string[]; drained: () => boolean } {
  const stale = net.connect(path.join(w.childHome, 'daemon.sock'));
  t.after(() => stale.destroy());
  stale.setEncoding('utf8');
  const answered: string[] = [];
  let drained = false;
  let buffer = '';
  stale.on('data', (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const frame = JSON.parse(buffer.slice(0, index)) as { type: string; report?: { receipt: string; childId: string } };
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (frame.type === 'relay-drained') drained = true;
      if (frame.type !== 'relay-report' || !frame.report) continue;
      answered.push(frame.report.receipt);
      const refused = options.accept ? {} : { refused: `The parent registry ${PARENT_ID}.json holds no child ${frame.report.childId} and no record of giving one away, so the report was refused.` };
      stale.write(formatRequest({ type: 'relay-ack', receipt: frame.report.receipt, ...refused, ...(options.ack !== undefined ? { owner: options.ack } : {}) }));
    }
  });
  stale.write(formatRequest({ type: 'relay-subscribe', protocol: DAEMON_PROTOCOL, parentIds: [PARENT_ID], ...(options.list ? { owner: options.list } : {}) }));
  return { answered, drained: () => drained };
}

test('a refusal from a daemon that no longer serves the parent does not answer the child while the serving daemon accepts', async (t) => {
  const w = world(t);
  holds(w.newHome, ['c-new']);
  childHolds(w, 'c-new');
  const now = await parentDaemon(w, w.newHome);
  await until(() => connected(now.links), 'the new machine to connect to child-box');

  // The machine the parent left, from a release that kept its registry live: it still collects for the parent, serves none of it, and refuses a child it never held.
  const stale = staleDaemon(w, t, { list: [], ack: false });
  await until(stale.drained, 'the stale subscription to settle');

  // The serving daemon answers after the stale one, as it did in the run behind issue #819.
  const release = w.ssh.holdReplies();
  t.after(() => release());
  const report = childReports(w, 'c-new', 'the survey is done');
  await until(() => stale.answered.length === 1, 'the stale daemon to refuse the report');
  await delay(300);
  release();
  const posted = await report;
  assert.equal(posted.code, 0, posted.stderr);
  assert.match(posted.stdout, /Reported done to the parent on another machine, as child-c-new/, posted.stdout);
  await until(() => spoolOf(w.newHome).length === 1, 'the report in the serving daemon\'s spool');
  await until(() => waiting(w).length === 0, 'the child outbox to empty', 10_000, () => waiting(w));
});

test('a refusal from a daemon that serves no parent leaves the child waiting for the one that does', async (t) => {
  const w = world(t);
  childHolds(w, 'c-new');
  // The child's own daemon, started the way its first client starts it.
  const starter = await DaemonClient.connect({ harness: 'claude-code', session: 'child-starter', cwd: '/work', host: 'child-box', depth: 1, herdrSocket: path.join(w.root, 'no-herdr.sock') }, { home: w.childHome, socketPath: path.join(w.childHome, 'daemon.sock'), spawn: true });
  t.after(() => starter.close());

  // The only daemon collecting for the parent is the machine it left, and it serves none of it.
  const stale = staleDaemon(w, t, { list: [], ack: false });
  await until(stale.drained, 'the stale subscription to settle');

  // The child hears that its report waits, never that it was refused.
  const posted = await childReports(w, 'c-new', 'the survey is done');
  assert.equal(posted.code, 0, posted.stderr);
  assert.doesNotMatch(posted.stdout, /refused/, posted.stdout);
  assert.match(posted.stdout, /has not acknowledged it yet|saved as rp-/, posted.stdout);
  assert.equal(stale.answered.length, 1, 'the stale daemon did refuse it');
  assert.equal(waiting(w).length, 1, 'the entry waits on the child machine');

  // The daemon that serves the parent connects, takes the entry, and the child's call has its answer.
  holds(w.newHome, ['c-new']);
  const now = await parentDaemon(w, w.newHome);
  await until(() => spoolOf(w.newHome).length === 1, 'the report in the serving daemon\'s spool', 20_000, () => ({ link: now.links.state('child-box'), waiting: waiting(w).length }));
  assert.equal(spoolOf(w.newHome)[0]?.text, 'the survey is done');
  await until(() => waiting(w).length === 0, 'the child outbox to empty');
});

test('a refusal from a daemon that predates the owner field leaves the child waiting too', async (t) => {
  const w = world(t);
  childHolds(w, 'c-new');
  const starter = await DaemonClient.connect({ harness: 'claude-code', session: 'child-starter', cwd: '/work', host: 'child-box', depth: 1, herdrSocket: path.join(w.root, 'no-herdr.sock') }, { home: w.childHome, socketPath: path.join(w.childHome, 'daemon.sock'), spawn: true });
  t.after(() => starter.close());

  // A daemon from before the owner field: neither its subscribe nor its refusal says which parents it serves.
  const stale = staleDaemon(w, t);
  await until(stale.drained, 'the stale subscription to settle');

  const posted = await childReports(w, 'c-new', 'the survey is done');
  assert.equal(posted.code, 0, posted.stderr);
  assert.doesNotMatch(posted.stdout, /refused/, posted.stdout);
  assert.match(posted.stdout, /has not acknowledged it yet|saved as rp-/, posted.stdout);
  assert.equal(stale.answered.length, 1, 'the old daemon did refuse it');
  assert.equal(waiting(w).length, 1, 'its refusal leaves the entry waiting for the daemon that serves the parent');
});

test('a stale acceptance does not settle the child\'s call while the serving daemon takes the report', async (t) => {
  const w = world(t);
  holds(w.newHome, ['c-new']);
  childHolds(w, 'c-new');
  const now = await parentDaemon(w, w.newHome);
  await until(() => connected(now.links), 'the new machine to connect to child-box');

  // The machine the parent left takes the report into a registry that no longer serves the parent.
  const stale = staleDaemon(w, t, { list: [], ack: false, accept: true });
  await until(stale.drained, 'the stale subscription to settle');

  // The serving daemon answers after the stale one, as both did in the run behind issue #819.
  const release = w.ssh.holdReplies();
  t.after(() => release());
  const report = childReports(w, 'c-new', 'the survey is done');
  let settled = false;
  void report.then(() => {
    settled = true;
  });
  await until(() => stale.answered.length === 1, 'the stale daemon to take the report');
  await delay(300);
  assert.equal(settled, false, 'the stale acceptance did not settle the child\'s call');
  release();
  const posted = await report;
  assert.equal(posted.code, 0, posted.stderr);
  assert.match(posted.stdout, /Reported done to the parent on another machine, as child-c-new/, posted.stdout);
  await until(() => spoolOf(w.newHome).length === 1, 'the report in the serving daemon\'s spool', 10_000, () => ({ spool: spoolOf(w.newHome).length, waiting: waiting(w).length }));
  assert.equal(spoolOf(w.newHome)[0]?.text, 'the survey is done');
  await until(() => waiting(w).length === 0, 'the child outbox to empty', 10_000, () => waiting(w));
});
