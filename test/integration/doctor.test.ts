// `bellwether doctor` and `bellwether --version` as a person runs them: the
// command in a process of its own, on a home, herdr and PATH this case owns.
// herdr answers each request after a fixed delay, a saved machine's SSH never
// connects, and a daemon speaks a protocol this install does not.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { MOVE_CHECK_BUDGET_MS } from '../../src/core/move-endpoint.ts';
import { BELLWETHER_BUILD_ID, BELLWETHER_VERSION } from '../../src/core/version.ts';
import { DAEMON_ENTRY, originOf, readLock } from '../../src/daemon/lock.ts';
import { DAEMON_PROTOCOL } from '../../src/daemon/protocol.ts';
import { describeSelf } from '../../src/daemon/starter.ts';
import { drainDaemon, startDaemonProcess } from '../../src/daemon/client.ts';
import { acquired } from '../../src/core/authority.ts';
import { firstRun } from '../../src/core/incarnation.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { emptyParent, saveParent } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, saveRelayRecord } from '../../src/core/relay-records.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { nameMachineHerdr } from '../fixtures/machine-herdr.ts';
import { isolate } from '../fixtures/isolated.ts';

const CLI = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
/** What starting node and loading the sources costs, beyond the move check's bound. */
const STARTUP_ALLOWANCE_MS = 3_000;

function run(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string; elapsedMs: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('close', (status) => resolve({ status, stdout, stderr, elapsedMs: Date.now() - started }));
  });
}

/** A directory of fake commands for PATH: herdr lists one saved machine, or none, ssh never connects unless a case gives its own, and pi when a case gives one. */
function fakeBin(root: string, options: { machines?: object[]; pi?: string; ssh?: string } = {}): string {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const machines = JSON.stringify(options.machines ?? [{ id: 'm1', label: 'far', target: 'far.example', session: 'default', enabled: true }]);
  fs.writeFileSync(path.join(bin, 'herdr'), `#!/bin/sh\nprintf '%s\\n' '${machines}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ssh'), options.ssh ?? '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  if (options.pi) fs.writeFileSync(path.join(bin, 'pi'), options.pi, { mode: 0o755 });
  return bin;
}

/** pi on a machine with no provider: it prints its version, and a sentence where the model table would be, and exits 0. */
const PI_WITHOUT_MODELS = `#!/bin/sh
case "$1" in
  --version) echo 0.99.0 ;;
  --list-models) echo 'No models available. Use /login to log into a provider via OAuth or API key.' ;;
esac
`;

test('doctor says a machine whose pi has no provider offers no pair, rather than counting pi\'s sentence as one', async (t) => {
  const space = isolate(t, 'bellwether-doctor-no-models-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${fakeBin(space.root, { machines: [], pi: PI_WITHOUT_MODELS })}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
  const result = await run(['doctor'], env);
  const line = result.stdout.split('\n').find((entry) => entry.includes('move this machine')) ?? '';
  assert.match(line, /pi 0\.99\.0, pi offers no pair: pi --list-models lists no provider and model,/, result.stdout);
  assert.doesNotMatch(result.stdout, /1 pi models?/);
});

test('doctor on a machine whose machine file names no herdr says so as a finding, and asks herdr for no saved machines (issue #775)', async (t) => {
  const space = isolate(t, 'bellwether-doctor-no-herdr-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  const bin = fakeBin(space.root);
  const calls = path.join(space.root, 'herdr-calls');
  fs.writeFileSync(path.join(bin, 'herdr'), `#!/bin/sh\necho "$*" >> '${calls}'\nprintf '%s\\n' '[{"id":"m1","label":"far","target":"far.example","session":"default","enabled":true}]'\n`, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
  const result = await run(['doctor'], env);
  assert.match(result.stdout, /info {2}move: Bellwether on this machine names no herdr in \S+machine\.json, so it has no saved herdr machines/, result.stdout);
  assert.doesNotMatch(result.stdout, /fail .*names no herdr/);
  assert.doesNotMatch(result.stdout, /move machine far/, 'a machine herdr was never asked about is not checked');
  const asked = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter((line) => line.startsWith('machine')) : [];
  assert.deepEqual(asked, [], 'herdr was never asked for saved machines');
});

test(`doctor answers within the move check's bound of ${MOVE_CHECK_BUDGET_MS} ms, against a slow herdr and a machine whose SSH never connects`, async (t) => {
  const space = isolate(t, 'bellwether-doctor-');
  const herdr = await startFakeHerdr({ delayMs: 300 });
  t.after(() => herdr.stop());
  nameMachineHerdr(t, { socket: herdr.socketPath });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${fakeBin(space.root)}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
  const result = await run(['doctor'], env);
  assert.ok(result.elapsedMs < MOVE_CHECK_BUDGET_MS + STARTUP_ALLOWANCE_MS, `doctor took ${result.elapsedMs} ms:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /ok {4}herdr api: 0 panes/);
  // A machine that does not answer in time is unknown, not broken (issue #166).
  assert.match(result.stdout, /move machine far: unknown, because it did not answer within 6 s, the bound doctor sets on each call of the move check \(.*timed out.*\)\. That alone shows no fault there, so doctor cannot tell whether a child can move there or from there\./);
  assert.doesNotMatch(result.stdout, /until this is fixed/);
  assert.match(result.stdout, /versions: this install is /);
  // herdr was asked for the pane list once, not once per session or child.
  assert.equal(herdr.requests.filter((request) => request.method === 'pane.list').length, 1);
});

/** ssh to a machine that answers as the one in issue #166 did by hand: bellwether help in 0.6 s, then move-probe in 3.4 s. */
const SSH_SLOW_BUT_WORKING = `#!/bin/sh
for last; do :; done
case "$last" in
  *move-probe*)
    cat > /dev/null
    sleep 3.4
    printf '%s\\n' '${JSON.stringify({ ok: true, result: { hostname: 'far-host', bellwether: '0.1.8', dirs: {}, harnesses: { 'claude-code': { path: '/opt/claude', version: '2.1.332' }, pi: { path: '/opt/pi', version: '0.99.0' } }, piModels: [{ provider: 'example-hosted', model: 'example-m1' }], piModelsFile: '/opt/models.json' } })}'
    ;;
  *help*)
    sleep 0.6
    echo 'Usage: bellwether <daemon|move|doctor>'
    echo '  move-probe|move-export|move-import|move-discard|move-commit'
    ;;
esac
`;

test('doctor reports a machine that answers its two move calls in 0.6 s and 3.4 s, rather than calling it unable to move children', async (t) => {
  const space = isolate(t, 'bellwether-doctor-slow-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  nameMachineHerdr(t, { socket: herdr.socketPath });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${fakeBin(space.root, { ssh: SSH_SLOW_BUT_WORKING })}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
  const result = await run(['doctor'], env);
  // The fake ssh carries no herdr bridge, so herdr on that machine reads as unknown, never as missing.
  assert.match(result.stdout, /info {2}move machine far \(far-host\): claude 2\.1\.332, pi 0\.99\.0, 1 pi model, herdr integrations unknown \(.+\), bellwether 0\.1\.8/, result.stdout);
  assert.doesNotMatch(result.stdout, /move machine far: /);
});

/** herdr's answer to integration.list, with pi listed in a state or left out, as herdr 0.9.5 lists it. */
function integrations(pi: string | undefined): { result: unknown } {
  const claude = { target: 'claude', label: 'claude', command: 'claude', available: true, state: 'current' };
  return { result: { type: 'integration_list', integrations: pi === undefined ? [claude] : [{ target: 'pi', label: 'pi', command: 'pi', available: true, state: pi }, claude] } };
}

for (const [pi, expected] of [
  [undefined, 'herdr pi integration missing (run `herdr integration install pi` on this machine)'],
  ['current', 'herdr pi integration present'],
] as const) {
  test(`doctor reports this machine's herdr pi integration as ${pi === undefined ? 'missing when herdr does not list it' : 'present when herdr lists it'}`, async (t) => {
    const space = isolate(t, 'bellwether-doctor-integration-');
    const herdr = await startFakeHerdr({ respond: (request) => (request.method === 'integration.list' ? integrations(pi) : undefined) });
    t.after(() => herdr.stop());
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${fakeBin(space.root, { machines: [], pi: PI_WITHOUT_MODELS })}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
    const result = await run(['doctor'], env);
    const line = result.stdout.split('\n').find((entry) => entry.includes('move this machine')) ?? '';
    assert.ok(line.includes('herdr claude integration present'), result.stdout);
    assert.ok(line.includes(expected), result.stdout);
    assert.ok(herdr.requests.some((request) => request.method === 'integration.list'), 'doctor asked herdr');
  });
}

test('--version prints the version and the commit, without asking a daemon that speaks another protocol', async (t) => {
  const space = isolate(t, 'bellwether-version-');
  fs.mkdirSync(space.home, { recursive: true });
  // A daemon from a later protocol: its lock says so, and it refuses whatever a client says.
  let connections = 0;
  const socket = path.join(space.home, 'daemon.sock');
  const server = net.createServer((client) => {
    connections += 1;
    client.end(`${JSON.stringify({ type: 'error', id: '', code: 'protocol', message: 'this daemon speaks protocol 99 only' })}\n`);
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  fs.writeFileSync(path.join(space.home, 'daemon.lock'), `${JSON.stringify({ pid: process.pid, startedAt: Date.now(), protocol: 99, version: '9.0.0', socket })}\n`);
  for (const flag of ['--version', 'version']) {
    const result = await run([flag], { ...process.env });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+\S* \((commit [0-9a-f]{12}|build unknown)/);
    assert.equal(result.stderr, '');
  }
  assert.equal(connections, 0, 'the version came from the build, not from the daemon');
});

test('drain --socket describes the lock beside that socket, not the one in BELLWETHER_HOME, and names the lock it read', async (t) => {
  const space = isolate(t, 'bellwether-drain-');
  fs.mkdirSync(space.home, { recursive: true });
  // The home holds the lock of an older daemon, which is not the one being drained.
  fs.writeFileSync(path.join(space.home, 'daemon.lock'), `${JSON.stringify({ pid: 1, startedAt: 1, protocol: 3, socket: path.join(space.home, 'daemon.sock') })}\n`);
  const other = path.join(space.root, 'x');
  fs.mkdirSync(other);
  const socket = path.join(other, 'daemon.sock');
  const lock = path.join(other, 'daemon.lock');
  fs.writeFileSync(lock, `${JSON.stringify({ pid: process.pid, startedAt: Date.now(), protocol: 4, version: '0.1.5', socket })}\n`);
  // A daemon on that socket: it answers the drain, lets go of its lock and stops listening.
  const server = net.createServer((client) => {
    client.on('data', () => {
      client.end(`${JSON.stringify({ type: 'drained', id: '' })}\n`);
      fs.rmSync(lock, { force: true });
      server.close();
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve) => (server.listening ? server.close(() => resolve()) : resolve())));
  const result = await run(['drain', '--socket', socket], { ...process.env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`drained the daemon 0\\.1\\.5 on protocol 4 \\(pid ${process.pid}\\), as its lock ${lock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} records`));
  // The two phrases drain prints for a version it cannot name. The output also prints paths, which may hold either word alone.
  assert.doesNotMatch(result.stdout, /from a release before 0\.1\.5|whose version is unknown/);
});

test('bellwether daemon in the foreground writes its entry point, version and build into its lock, and doctor names that install', async (t) => {
  const space = isolate(t, 'bellwether-foreground-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${fakeBin(space.root)}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
  const socket = path.join(space.home, 'daemon.sock');
  const daemon = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'daemon'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  daemon.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const exited = new Promise<void>((resolve) => daemon.on('close', () => resolve()));
  t.after(async () => {
    daemon.kill('SIGTERM');
    await exited;
  });
  const deadline = Date.now() + 10_000;
  while (!stderr.includes('listening on') && Date.now() < deadline) await delay(20);
  assert.match(stderr, /listening on/, stderr);
  const lock = readLock(space.home);
  assert.ok(lock, 'the daemon wrote its lock');
  assert.equal(lock.pid, daemon.pid);
  assert.equal(lock.socket, socket);
  assert.equal(lock.version, BELLWETHER_VERSION);
  assert.equal(lock.build, BELLWETHER_BUILD_ID);
  assert.equal(lock.entry, DAEMON_ENTRY);
  assert.equal(lock.origin, originOf(DAEMON_ENTRY));
  assert.equal(lock.foreground, true);
  // A child whose parent session is not connected: nothing watches it, so this daemon records its exit only in a quiet pass (issue #428).
  const away = emptyParent('pi', 'S-away', '/work');
  away.children.push({
    id: 'c-away',
    name: 'left-running',
    kind: 'claude',
    harness: 'claude-code',
    ...firstRun({ paneId: 'w1:p40', host: LOCAL_HOST, cwd: '/work', status: 'idle' }),
    startedAt: '2026-11-08T00:00:00.000Z',
    statusChangedAt: '2026-11-08T00:00:00.000Z',
    lastBusyAt: '2026-11-08T00:00:00.000Z',
    depth: 1,
  });
  saveParent(away);
  const result = await run(['doctor'], env);
  const versions = result.stdout.split('\n').find((line) => line.includes('versions:')) ?? '';
  assert.match(result.stdout, new RegExp(`^ {2}${escape(away.id)}: 1 live of 1 children, updated \\S+, and its session is not connected, so a child that exits is recorded only when the daemon starts or a session leaves$`, 'm'), result.stdout);
  assert.match(versions, new RegExp(`started by hand with bellwether daemon on ${escape(socket)}, from this install's entry point, ${escape(DAEMON_ENTRY)}`), result.stdout);
  assert.doesNotMatch(versions, /names no entry point|predates/);
});

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test('doctor prints the authority it uses for each live child, and fails on a pane whose two sources disagree, naming both (issue #279)', async (t) => {
  const space = isolate(t, 'bellwether-doctor-authority-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  const at = '2026-11-28T08:00:00.000Z';
  const child = (id: string, name: string, extra: Partial<ChildRecord>): ChildRecord => ({
    id,
    name,
    kind: 'claude',
    harness: 'claude-code',
    ...firstRun({ paneId: 'w1:p2', host: LOCAL_HOST, cwd: '/work', status: 'idle' }),
    startedAt: at,
    statusChangedAt: at,
    lastBusyAt: at,
    depth: 1,
    ...extra,
  });
  const parent = emptyParent('claude-code', 'S-doctor', '/work');
  parent.children.push(
    child('c-built', 'builder', { ...acquired('spawn'), ...firstRun({ paneId: 'w1:p3', host: LOCAL_HOST, cwd: '/work', status: 'idle' }) }),
    child('c-hand', 'hand-started', { ...acquired('adopt'), ...firstRun({ paneId: 'w1:p2', host: LOCAL_HOST, cwd: '/work', session: { kind: 'id', value: 'S-pane' }, status: 'idle' }) }),
  );
  saveParent(parent);
  // A parent on another machine claims the same pane on the same session: two sources, one pane.
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: 'c-far', name: 'far-held', kind: 'claude', parentId: 'pi-far-parent', registeredAt: at, paneId: 'w1:p2', adopted: true, session: 'S-pane' });

  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${fakeBin(space.root, { machines: [] })}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
  const result = await run(['doctor'], env);
  assert.match(result.stdout, new RegExp(`ok {4}authority: builder \\(child c-built\\) on this machine is started, held by parent ${parent.id}; evidence: the registry of parent ${parent.id} on this machine, which started it in pane w1:p3\\.`), result.stdout);
  assert.match(result.stdout, new RegExp(`ok {4}authority: hand-started \\(child c-hand\\) on this machine is adopted, held by parent ${parent.id}; evidence: the registry of parent ${parent.id} on this machine, which adopted pane w1:p2\\.`), result.stdout);
  assert.match(result.stdout, new RegExp(`fail  authority: Pane w1:p2 on this machine is held by two sources of authority that disagree: the registry of parent ${parent.id} on this machine, as child c-hand \\(hand-started\\) on session S-pane, and the adoption claim of parent pi-far-parent on another machine, as child c-far \\(far-held\\) on session S-pane\\. Bellwether does not pick one\\.`), result.stdout);
  assert.notEqual(result.status, 0, 'a conflict between two sources of authority fails doctor');
});

test('doctor reports a retirement no session can run as information, so the release gate does not stop on it (issue #338)', async (t) => {
  const space = isolate(t, 'bellwether-doctor-orphan-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  // A child whose pane herdr reported gone three hours ago, and a retirement its session never ran: that session ended yesterday.
  const exitedAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const parent = emptyParent('claude-code', 'S-gone', '/work');
  parent.children.push({
    id: 'c-orphan',
    name: 'reassign-probe',
    kind: 'claude',
    harness: 'claude-code',
    ...firstRun({ paneId: 'w1:p30', host: LOCAL_HOST, cwd: '/work', status: 'idle' }),
    startedAt: exitedAt,
    statusChangedAt: exitedAt,
    lastBusyAt: exitedAt,
    depth: 1,
    exitedAt,
    retireRequestedAt: exitedAt,
    retireIntent: { worktree: '/work', repo: '/work/.git', branch: 'fake-branch', head: 'f'.repeat(40) },
  });
  saveParent(parent);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${fakeBin(space.root, { machines: [] })}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
  const ORPHAN_LINE = /^ {2}info {2}request: retire of reassign-probe \(child c-orphan of claude-code-S-gone\), acted since \S+, outlived its bound \S+\. No session of that parent is connected, so nothing will ever end it: its owner was the watcher's retirement, which runs once herdr no longer lists pane w1:p30\. The next prune gives it up\.$/m;

  // With no daemon at all no session is connected either, and the line is information rather than a failure a gate can never pass.
  const withoutDaemon = await run(['doctor'], env);
  assert.match(withoutDaemon.stdout, ORPHAN_LINE, withoutDaemon.stdout);
  assert.doesNotMatch(withoutDaemon.stdout, /^ {2}fail {2}request:/m, 'and no request line fails the gate');
  assert.equal(withoutDaemon.status, 0, withoutDaemon.stdout);

  // A daemon from this install, with no session of that parent connected: doctor can say the owner is gone.
  const daemon = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'daemon'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  daemon.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const exited = new Promise<void>((resolve) => daemon.on('close', () => resolve()));
  t.after(async () => {
    daemon.kill('SIGTERM');
    await exited;
  });
  const deadline = Date.now() + 10_000;
  while (!stderr.includes('listening on') && Date.now() < deadline) await delay(20);

  const result = await run(['doctor'], env);

  const requests = result.stdout.split('\n').filter((line) => line.includes('request:'));
  assert.equal(requests.length, 1, result.stdout);
  assert.match(requests[0] ?? '', ORPHAN_LINE);
  assert.doesNotMatch(result.stdout, /^ {2}fail {2}request:/m, 'and no request line fails the gate');
  assert.equal(result.status, 0, result.stdout);
});

// Issue #131: doctor called a daemon that refuses this install information and
// exited 0, so an install nothing could reach read as a healthy one.
test('doctor fails on a daemon that refuses this install, and says what changes that', async (t) => {
  const space = isolate(t, 'bw-refused-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  fs.mkdirSync(space.home, { recursive: true });
  // A daemon from before 0.1.5: its lock names protocol 1, and it knows no sessions request.
  const socket = path.join(space.home, 'daemon.sock');
  const server = net.createServer((client) => {
    client.on('data', () => client.end(`${JSON.stringify({ type: 'error', id: '', code: 'unknown_type', message: 'unknown request type "sessions"' })}\n`));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve) => (server.listening ? server.close(() => resolve()) : resolve())));
  fs.writeFileSync(path.join(space.home, 'daemon.lock'), `${JSON.stringify({ pid: process.pid, startedAt: Date.now(), protocol: 1, socket })}\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${fakeBin(space.root, { machines: [] })}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
  const result = await run(['doctor'], env);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /^ {2}fail {2}pairing on this machine: this install speaks protocol \d+, the daemon 1; they speak no common protocol, so the daemon refuses this install\. The daemon predates the drain request a hand-over sends, so end or restart the session named on the starter line, or stop that daemon, and the next Bellwether command from this install starts its own\.$/m, result.stdout);
  assert.match(result.stdout, /^ {2}info {2}upgrade: in progress, because the daemon refuses this install/m, result.stdout);
  // The daemon's parent is this test process, which the lock does not name as a starter.
  assert.match(result.stdout, /^ {2}info {2}starter: the daemon that wrote this lock came before that field; its parent process, pid \d+, started it and still runs/m, result.stdout);
});

test("doctor names the session a daemon's lock records as its starter, and says it still runs", async (t) => {
  const space = isolate(t, 'bw-starter-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  await startDaemonProcess(space.home, path.join(space.home, 'daemon.sock'), undefined, describeSelf({ command: 'pi', harness: 'pi', session: 'sess-from-a-checkout' }));
  t.after(async () => {
    await drainDaemon(path.join(space.home, 'daemon.sock'));
    await stopDaemonsUnder(space.home);
  });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${fakeBin(space.root, { machines: [] })}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
  const result = await run(['doctor'], env);
  const starter = `  info  starter: pid ${process.pid}, the pi session sess-from-a-checkout, in ${process.cwd()}, started the daemon, and it still runs`;
  assert.ok(result.stdout.split('\n').includes(starter), result.stdout);
});

/**
 * A home whose lock names this test process, with a socket that answers the way
 * a daemon older than the sessions request does, so doctor reads a running
 * daemon and prints the starter line a case is about (issue #505).
 */
async function lockOnThisProcess(t: TestContext, home: string, extra: Record<string, unknown> = {}): Promise<void> {
  fs.mkdirSync(home, { recursive: true });
  const socket = path.join(home, 'daemon.sock');
  const server = net.createServer((client) => {
    client.on('data', () => client.end(`${JSON.stringify({ type: 'error', id: '', code: 'unknown_type', message: 'unknown request type "sessions"' })}\n`));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve) => (server.listening ? server.close(() => resolve()) : resolve())));
  fs.writeFileSync(path.join(home, 'daemon.lock'), `${JSON.stringify({ pid: process.pid, startedAt: Date.now(), protocol: DAEMON_PROTOCOL, version: BELLWETHER_VERSION, socket, ...extra })}\n`);
}

/**
 * A fake systemctl on PATH that lists the user services a case names, and gives
 * each one the main process the case gives it, the way `list-units` prints the
 * units and `show` prints each one's `Id` and `MainPID`.
 */
function systemctlListing(bin: string, units: { id: string; mainPid: number }[]): void {
  const named = units.map((unit) => `${unit.id} loaded active running a user service`).join('\n');
  const shown = units.map((unit) => `Id=${unit.id}\nMainPID=${unit.mainPid}\n`).join('\n');
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh\ncase "$*" in\n  *list-units*) printf '%s\\n' '${named}' ;;\n  *) printf '%s' '${shown}' ;;\nesac\n`, { mode: 0o755 });
}

/** Today's line for a lock from 0.1.15 or later that records no starter, which a pid no unit runs must keep (issue #505). */
const NO_STARTER_TODAY = /^ {2}info {2}starter: this lock records none, though Bellwether 0\.1\.15 and later write one, so the command that started the daemon on pid \d+ left it out\. Nothing here can name that process$/m;

// Issue #505: a systemd unit runs the daemon entry directly, so the lock
// records no starter and doctor could not tell a machine a unit starts from one
// whose start path dropped the field.
test('doctor names the systemd user unit whose main process is the daemon, when the lock records no starter (issue #505)', async (t) => {
  const space = isolate(t, 'bw-doctor-unit-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  await lockOnThisProcess(t, space.home);
  const bin = fakeBin(space.root, { machines: [] });
  systemctlListing(bin, [{ id: 'bellwether-daemon.service', mainPid: process.pid }, { id: 'ssh-agent.service', mainPid: 1 }]);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
  const result = await run(['doctor'], env);
  const starter = `  info  starter: the systemd user unit bellwether-daemon.service runs the daemon on pid ${process.pid} as its main process, so a unit, and not a client, started it`;
  assert.ok(result.stdout.split('\n').includes(starter), result.stdout);
  assert.doesNotMatch(result.stdout, /this lock records none/, result.stdout);
});

test('a unit the machine has cannot replace the starter the lock records (issue #505)', async (t) => {
  const space = isolate(t, 'bw-doctor-unit-recorded-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  await lockOnThisProcess(t, space.home, { starter: { pid: 777, cwd: '/work/old', command: 'pi' } });
  const bin = fakeBin(space.root, { machines: [] });
  systemctlListing(bin, [{ id: 'bellwether-daemon.service', mainPid: process.pid }]);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
  const result = await run(['doctor'], env);
  const starter = result.stdout.split('\n').find((line) => line.includes('starter:')) ?? '';
  assert.match(starter, /^ {2}info {2}starter: pid 777, pi, in \/work\/old, started the daemon, and no longer runs/, result.stdout);
  assert.doesNotMatch(result.stdout, /systemd user unit|launchd job/, result.stdout);
});

test('a lock whose pid no unit runs keeps the line doctor prints today (issue #505)', async (t) => {
  const space = isolate(t, 'bw-doctor-unit-none-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  await lockOnThisProcess(t, space.home);
  const bin = fakeBin(space.root, { machines: [] });
  // A unit the machine runs, on a pid that is not the lock's: the unit is in the listing, and it is not the daemon's.
  systemctlListing(bin, [{ id: 'bellwether-daemon.service', mainPid: process.ppid }]);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: herdr.socketPath };
  const result = await run(['doctor'], env);
  assert.match(result.stdout, NO_STARTER_TODAY, result.stdout);
  assert.doesNotMatch(result.stdout, /systemd user unit|launchd job/, result.stdout);
});
