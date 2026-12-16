// `bellwether doctor` against a fleet with a machine switched off (issue #511).
// The release gate stopped on `npm run doctor` exiting 1 because a laptop was
// off, which is not a fault the fleet can find. A machine ssh cannot reach now
// warns, with the last-seen time and the last error from the relay's own
// record, and the run exits 0. A machine that answers and is wrong stays a
// failure, and `--unreachable fail` counts an absent machine too.
//
// ssh comes from the fake-ssh fixture: `child-box` answers, `away-box` is down
// exactly as vandenberg was, and `off-box` is a saved machine no child ran on.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { relayHostsPath } from '../../src/core/paths.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { startDaemon, type Daemon, type ParentService } from '../../src/daemon/server.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { pickMachine } from '../../src/core/machine.ts';
import { RelayOutbox } from '../../src/daemon/relay.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { nameMachineHerdr } from '../fixtures/machine-herdr.ts';
import { isolate } from '../fixtures/isolated.ts';
import { tree } from '../fixtures/tree.ts';

const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');
const PARENT_ID = 'claude-code-the-parent';

/** How `away-box` answers: nothing at all, as a laptop that is off, or a public-key refusal from a machine that is up. */
type Away = 'off' | 'deny';

interface World {
  root: string;
  parentHome: string;
  childHome: string;
  ssh: FakeSsh;
  logs: string[];
  closers: (() => Promise<void> | void)[];
  herdrSocket: string;
  bin: string;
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

/**
 * Two homes and three saved machines. `child-box` answers, `away-box` holds a
 * child and answers as the case says, and `off-box` is a saved machine nobody
 * ever ran a child on, so no relay link names it and only the move check can
 * say ssh cannot reach it.
 */
function world(t: test.TestContext, away: Away): World {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-doctor-reach-'));
  tree(t, root);
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  const awayHome = path.join(root, 'away', '.bellwether');
  const offHome = path.join(root, 'off', '.bellwether');
  for (const home of [parentHome, childHome, awayHome, offHome]) fs.mkdirSync(home, { recursive: true });
  const ssh = installFakeSsh(t, root, {
    'child-box': { home: childHome, userHome: path.dirname(childHome) },
    'away-box': { home: awayHome, userHome: path.dirname(awayHome), ...(away === 'off' ? { down: 'No route to host' } : { denyKey: true }) },
    'off-box': { home: offHome, userHome: path.dirname(offHome), down: 'No route to host' },
  });
  // The saved machines doctor lists, and asks each one for its herdr integrations. HERDR_BIN_PATH names
  // this one in the doctor run, so no case reads the operator's own herdr.
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const profiles = ['child-box', 'away-box', 'off-box'].map((label) => ({ id: label, label, target: label, session: 'default', enabled: true }));
  fs.writeFileSync(path.join(bin, 'herdr'), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(profiles)}'\n`, { mode: 0o755 });
  process.env['PATH'] = `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`;
  process.env['HERDR_BIN_PATH'] = path.join(bin, 'herdr');
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');
  const closers: (() => Promise<void> | void)[] = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await stopDaemonsUnder(root, childHome);
    await ssh.drop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  return { root, parentHome, childHome, ssh, logs: [], closers, herdrSocket: '', bin };
}

function childRecord(id: string, host: string): ChildRecord {
  const at = new Date().toISOString();
  return { id, name: `child-${id}`, kind: 'claude', harness: 'claude-code', paneId: 'w1:p5', host, startedAt: at, lastStatus: 'working', statusChangedAt: at, lastBusyAt: at, depth: 1 };
}

/** The parent's registry holds a child on each box, and the child's machine holds the relay record a spawn writes. */
function parentHolds(w: World, childId: string, host: string): void {
  inHome(w.parentHome, () => {
    if (!readParent(PARENT_ID)) saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
    upsertChild(PARENT_ID, childRecord(childId, host));
  });
}

/** A session service the relay answers before: no case here sends a tool call to it. */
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

/** The parent's relay. `retryMs` spaces its attempts, so a case can hold one attempt's ending through the whole doctor run. */
async function links(w: World, retryMs?: number): Promise<RelayLinks> {
  return new RelayLinks({ resolve: machines, initialDelayMs: retryMs ?? 50, maxDelayMs: retryMs ?? 200, readTimeoutMs: 10_000, log: (line) => w.logs.push(line) });
}

/**
 * The relay of the daemon that plays the child's machine. Both daemons run in
 * this process, and the registry and the relay record follow
 * `BELLWETHER_HOME`, which names the parent's home. A far daemon of its own
 * would read its own registry, which holds no parent, and dial nobody, so this
 * one never syncs: otherwise it dials the parent's machines and writes its
 * failures into the parent's relay record (issues #550, #568).
 */
class FarLinks extends RelayLinks {
  override sync(): void {}
}

/** The parent's daemon, and the child's daemon on the other machine, both in this process. */
async function daemons(w: World, relayLinks: RelayLinks): Promise<void> {
  const daemon: Daemon = await startDaemon({ socketPath: path.join(w.parentHome, 'daemon.sock'), home: w.parentHome, factory: () => stubService(), links: relayLinks, log: (line) => w.logs.push(line) });
  w.closers.push(() => daemon.close());
  const outbox = new RelayOutbox({ ackWaitMs: 200, log: (line) => w.logs.push(line) });
  const noLinks = new FarLinks({ resolve: async (label) => { throw new Error(`the child's daemon tried to resolve ${label}`); }, log: (line) => w.logs.push(line) });
  const child = await startDaemon({ socketPath: path.join(w.childHome, 'daemon.sock'), home: w.childHome, factory: () => stubService(), relayOutbox: outbox, links: noLinks, log: (line) => w.logs.push(line) });
  w.closers.push(() => child.close());
}

/** Wait for `check`. A timeout names what it waited for. */
async function until(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(25);
  }
}

async function doctor(w: World, args: string[] = []): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BELLWETHER_HOME: w.parentHome,
    BELLWETHER_DAEMON_SOCKET: path.join(w.parentHome, 'daemon.sock'),
    HERDR_SOCKET_PATH: w.herdrSocket,
    HERDR_BIN_PATH: path.join(w.bin, 'herdr'),
    PATH: `${w.bin}${path.delimiter}${process.env['PATH'] ?? ''}`,
  };
  return new Promise((resolve) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'doctor', ...args], { env, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : 1) : 0, stdout, stderr });
    });
  });
}

interface Fleet {
  args?: string[];
  /** How far apart the parent's relay tries again. */
  retryMs?: number;
  /** What happens once the relay has recorded its ending for away-box, before doctor runs. */
  beforeDoctor?: (w: World) => void;
}

/** A fleet in place, its relay links settled, and the doctor run the case is about. */
async function fleetAndDoctor(t: test.TestContext, away: Away, args: string[] | Fleet = []): Promise<{ result: { status: number | null; stdout: string; stderr: string }; w: World; relayLinks: RelayLinks }> {
  const fleet: Fleet = Array.isArray(args) ? { args } : args;
  const w = world(t, away);
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  w.herdrSocket = herdr.socketPath;
  // A machine with saved machines names its herdr in its machine file (issue #775).
  nameMachineHerdr(t, { socket: herdr.socketPath });
  // The daemon the relay starts on child-box dials this case's fake herdr, never the operator's.
  const machinesFile = path.join(w.ssh.dir, 'machines.json');
  const machinesOnDisk = JSON.parse(fs.readFileSync(machinesFile, 'utf8')) as Record<string, { env?: Record<string, string> }>;
  machinesOnDisk['child-box'] = { ...machinesOnDisk['child-box'], env: { HERDR_SOCKET_PATH: herdr.socketPath } };
  fs.writeFileSync(machinesFile, JSON.stringify(machinesOnDisk));
  parentHolds(w, 'c-away', 'away-box');
  parentHolds(w, 'c-live', 'child-box');
  // What the relay already recorded about a machine it reached before it went away.
  inHome(w.parentHome, () => {
    fs.mkdirSync(path.dirname(relayHostsPath()), { recursive: true });
    fs.writeFileSync(relayHostsPath(), `${JSON.stringify({ 'away-box': { lastConnectedAt: '2026-11-30T21:11:51.000Z', lastError: 'ssh away-box bellwether relay-bridge exited with 255: ssh: connect to host away-box port 22: No route to host' } })}\n`);
  });
  const relayLinks = await links(w, fleet.retryMs);
  await daemons(w, relayLinks);
  await until(() => relayLinks.state('child-box')?.status === 'connected', 'the relay to child-box');
  if (away === 'off') await until(() => /No route to host/.test(relayLinks.state('away-box')?.lastError ?? ''), 'the relay to away-box to record the route error');
  else await until(() => /Permission denied/.test(relayLinks.state('away-box')?.lastError ?? ''), 'the relay to away-box to record the refusal');
  fleet.beforeDoctor?.(w);
  return { result: await doctor(w, fleet.args ?? []), w, relayLinks };
}

/** The relay record as a second writer leaves it: each machine's last error is one the relay writes when herdr cannot name the machine. */
function recordResolveErrors(w: World): void {
  inHome(w.parentHome, () => {
    fs.writeFileSync(
      relayHostsPath(),
      `${JSON.stringify({
        'away-box': { lastConnectedAt: '2026-11-30T21:11:51.000Z', lastError: 'machine away-box could not be resolved: herdr did not answer' },
        'off-box': { lastError: 'machine off-box could not be resolved: herdr did not answer' },
      })}\n`,
    );
  });
}

/** The error a doctor line printed after `last error` or `error`, up to the end of that clause. */
function printedError(stdout: string, label: string): string | undefined {
  const line = stdout.split('\n').find((text) => text.startsWith(`  warn  ${label}: `));
  return line?.match(/, (?:last error|error) (.*?)(?:; (?:reconnecting|still connecting) since .*)?$/)?.[1];
}

const WARN_AWAY = /^ {2}warn {2}relay away-box: unreachable, last seen 2026-11-30T21:11:51\.000Z, last tried \d{4}-\d\d-\d\dT[\d:.]+Z, last error .+; (?:reconnecting|still connecting) since .*, [0-9]+ attempt\(s\), 1 child\(ren\) there$/m;
const FAIL_AWAY = /^ {2}fail {2}relay away-box: /m;
/** What the relay writes for a machine ssh never reached: the route error, and the name herdr could not resolve. */
const OFF_MACHINE_ERROR = /No route to host|Could not resolve hostname|could not be resolved|could not be named/i;

test('a machine that is off warns with its last-seen time and last error, and the run exits zero (issue #511)', async (t) => {
  const { result } = await fleetAndDoctor(t, 'off');
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, WARN_AWAY, result.stdout);
  assert.doesNotMatch(result.stdout, FAIL_AWAY, 'an absent machine is not a failure');
  // Which error the relay wrote last depends on the attempt that ended last, so the line is held to a text an off machine gives (issues #550, #568).
  const relayError = printedError(result.stdout, 'relay away-box');
  assert.ok(relayError, result.stdout);
  assert.match(relayError, OFF_MACHINE_ERROR, result.stdout);
  // The machine that answers keeps its line, so the warning did not cost the fleet's own reading.
  assert.match(result.stdout, /^ {2}ok {4}relay child-box: connected/m, result.stdout);
  // The move check names the warning instead of telling a reader to fix a machine that is off.
  assert.match(result.stdout, /^ {2}info {2}move machine away-box: not checked, because it is unreachable, and the relay line above says when it was last seen and the last error$/m, result.stdout);
  assert.doesNotMatch(result.stdout, /until this is fixed/, 'a machine that is off is not a fault to fix');
  // One saved machine no relay reached: the move check is the only check that meets it, and it warns too, with the error it met itself.
  assert.match(result.stdout, /^ {2}warn {2}move machine off-box: unreachable, never seen by the relay, error /m, result.stdout);
  const moveError = printedError(result.stdout, 'move machine off-box');
  assert.ok(moveError, result.stdout);
  assert.match(moveError, OFF_MACHINE_ERROR, result.stdout);
  // And one line says what a caller can do about the level.
  assert.match(result.stdout, /^ {2}info {2}unreachable: .*--unreachable fail/m, result.stdout);
});

test('another retry landing inside the doctor run leaves both warning lines quoting the error doctor judged (issues #550, #568)', async (t) => {
  // The relay's first attempt fails within a second or two, then it waits half an hour, so the ending doctor reads is the one this case injected.
  const { result } = await fleetAndDoctor(t, 'off', { retryMs: 30 * 60_000, beforeDoctor: recordResolveErrors });
  assert.equal(result.status, 0, result.stdout);
  const relayError = printedError(result.stdout, 'relay away-box');
  assert.ok(relayError, result.stdout);
  assert.match(relayError, /No route to host/, `the relay line quotes the ending doctor judged, not another writer's: ${result.stdout}`);
  const moveError = printedError(result.stdout, 'move machine off-box');
  assert.ok(moveError, result.stdout);
  assert.match(moveError, /No route to host/, `the move line quotes the error that made it warn: ${result.stdout}`);
});

test('a machine that answers with a wrong answer stays a failure, and the run exits non-zero (issue #511)', async (t) => {
  const { result } = await fleetAndDoctor(t, 'deny');
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stdout, /^ {2}fail {2}relay away-box: reconnecting[^\n]*Permission denied \(publickey/m, result.stdout);
  assert.doesNotMatch(result.stdout, /^ {2}warn {2}relay away-box:/m, 'a machine that refuses a key is one the fleet can read, and it is wrong');
});

test('--unreachable fail counts an absent machine, so a caller can keep the strict answer (issue #511)', async (t) => {
  const { result } = await fleetAndDoctor(t, 'off', ['--unreachable', 'fail']);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stdout, /^ {2}fail {2}relay away-box: unreachable, last seen 2026-11-30T21:11:51\.000Z, last tried \d{4}-\d\d-\d\dT[\d:.]+Z, last error /m, result.stdout);
  assert.match(result.stdout, /^ {2}fail {2}move machine off-box: unreachable, never seen by the relay, error /m, result.stdout);
  assert.doesNotMatch(result.stdout, /^ {2}warn {2}relay away-box:/m, 'the strict answer has no warning to read');
});

test('an unknown --unreachable level is refused by name, before any check runs', async (t) => {
  const w = world(t, 'off');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  w.herdrSocket = herdr.socketPath;
  // A machine with saved machines names its herdr in its machine file (issue #775).
  nameMachineHerdr(t, { socket: herdr.socketPath });
  const result = await doctor(w, ['--unreachable', 'sometimes']);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /--unreachable/);
});

test('a relay to a machine herdr has no saved profile for warns, and names the record that keeps it and its file (issue #850)', async (t) => {
  const w = world(t, 'off');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  w.herdrSocket = herdr.socketPath;
  nameMachineHerdr(t, { socket: herdr.socketPath });
  // A record for a machine nobody saved, as a test run without its preload leaves in a real home.
  parentHolds(w, 'c-ghost', 'ghost-box');
  const saved = ['child-box', 'away-box', 'off-box'].map((label) => ({ id: label, label, target: label, session: 'default', enabled: true }));
  const relayLinks = new RelayLinks({ resolve: async (label) => pickMachine(saved, label), initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, log: (line) => w.logs.push(line) });
  await daemons(w, relayLinks);
  await until(() => /has no saved machine ghost-box/.test(relayLinks.state('ghost-box')?.lastError ?? ''), 'the relay to ghost-box to record that herdr has no such machine');
  const result = await doctor(w);
  assert.match(result.stdout, /^ {2}warn {2}relay ghost-box: herdr on this machine has no saved machine ghost-box, so the relay cannot reach it/m, result.stdout);
  assert.ok(result.stdout.includes(`child child-c-ghost (c-ghost) of ${PARENT_ID} (${path.join(w.parentHome, 'parents', `${PARENT_ID}.json`)})`), result.stdout);
  assert.doesNotMatch(result.stdout, /^ {2}fail {2}relay ghost-box/m, 'a retry cannot fix it, so it is no failure line');
});
