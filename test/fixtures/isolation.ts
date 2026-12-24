// Loaded with --import before every test file, in every tier. It gives the
// test process a Bellwether home and daemon socket of its own under a
// temporary root, and makes any attempt to reach the live daemon socket or
// the live home throw. A test that forgets its own isolation fails here
// instead of talking to the operator's daemon or writing to the real registry.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import module from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HANDLES_MARKER, HANDLES_SIGNAL, ROOT_RECORD_VARIABLE, RUN_FILE_VARIABLE } from '../../scripts/test-run.ts';

/** A test file that a `node --test` run started with no limit on the files at once. */
export class UnboundedTestRun extends Error {
  constructor() {
    super(
      'this test file runs under node --test without --test-concurrency, so Node starts one file per core but one at once, and every file starts daemons, fake machines and git. ' +
        'Run npm run test:unit or npm run test:integration, which set the limit from BELLWETHER_TEST_CONCURRENCY, or pass --test-concurrency=2 to node --test.',
    );
    this.name = 'UnboundedTestRun';
  }
}

/** The command line of this process's parent, one word per entry, or undefined when it cannot be read. */
function parentArgv(): string[] | undefined {
  try {
    if (process.platform === 'linux') return fs.readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    return execFileSync('ps', ['-o', 'args=', '-p', String(process.ppid)], { encoding: 'utf8' }).trim().split(/\s+/);
  } catch {
    return undefined;
  }
}

/** Whether a node --test command line sets a positive --test-concurrency, in either spelling. */
export function boundsConcurrency(argv: string[]): boolean {
  return argv.some((word, i) => /^--test-concurrency=[1-9]\d*$/.test(word) || (word === '--test-concurrency' && /^[1-9]\d*$/.test(argv[i + 1] ?? '')));
}

// A file's process runs with NODE_TEST_CONTEXT set, and its parent is the
// runner. Node 22 hands that process no --test-concurrency when nobody gave
// one, and Node 24 hands it 0, so the runner's own command line is where the
// two agree. A process that a test starts inherits NODE_TEST_CONTEXT too, but
// its parent is the test file, not a node --test runner, so it passes. A run in
// one process (--test-isolation=none) has no runner above it, so it passes.
if (process.env['NODE_TEST_CONTEXT']?.startsWith('child')) {
  const runner = parentArgv();
  if (runner?.includes('--test') && !boundsConcurrency(runner)) throw new UnboundedTestRun();
}

// Every process a test starts, from a CLI call through the fake ssh to a
// detached daemon, loads the same sources again. Node's compile cache keeps
// each module's compiled code, keyed by its content, so a changed source
// compiles again and an unchanged one loads from the cache. From Node 24 it
// also keeps the result of stripping a TypeScript file's types, which is most
// of a start's CPU time. The processes inherit the directory through the
// environment, and this one turns the cache on for itself.
export const COMPILE_CACHE = process.env['NODE_COMPILE_CACHE'] || path.resolve(import.meta.dirname, '../../node_modules/.cache/bellwether-test-compile');
process.env['NODE_COMPILE_CACHE'] = COMPILE_CACHE;
module.enableCompileCache?.(COMPILE_CACHE);

/** The operator's real Bellwether home, read before any test can move HOME. */
export const LIVE_HOME = path.resolve(path.join(os.userInfo().homedir, '.bellwether'));
export const LIVE_SOCKET = path.join(LIVE_HOME, 'daemon.sock');

/** Whether a path sits in the live home, including the live socket. */
export function isLive(target: string): boolean {
  const resolved = path.resolve(target);
  return resolved === LIVE_HOME || resolved.startsWith(`${LIVE_HOME}${path.sep}`);
}

/** A daemon that would start under the operator's own home, where herdr's saved machines are the operator's (issue #775). */
export class OperatorHomeDaemonError extends Error {
  constructor(target: string) {
    super(`a test started a daemon on ${target} while HOME is the operator's own, ${OPERATOR_HOME_AT_LOAD}, so it could read the operator's herdr state. Leave HOME as the preload sets it, a directory under the test's temporary root.`);
    this.name = 'OperatorHomeDaemonError';
  }
}

/** The operator's home, read once when the preload loads. */
const OPERATOR_HOME_AT_LOAD = path.resolve(os.userInfo().homedir);

/** Whether this process runs under the operator's own home, as the preload never leaves it. */
export function underOperatorHome(env: NodeJS.ProcessEnv = process.env): boolean {
  return path.resolve(env['HOME'] ?? os.homedir()) === OPERATOR_HOME_AT_LOAD;
}

export class LiveBellwetherError extends Error {
  constructor(what: string, target: string) {
    super(`a test tried to ${what} ${target}, which belongs to the live Bellwether. Give the test its own BELLWETHER_HOME and daemon socket under a temporary root.`);
    this.name = 'LiveBellwetherError';
  }
}

/**
 * The operator's herdr: its default socket and every session's socket sit
 * under this directory. A test that reaches it can open tabs among the agents
 * the operator runs, as a workflow step once did through a client on the
 * default socket.
 */
export const LIVE_HERDR = path.resolve(path.join(os.userInfo().homedir, '.config', 'herdr'));

/** Whether a socket path belongs to the operator's herdr. */
export function isLiveHerdr(target: string): boolean {
  const resolved = path.resolve(target);
  return resolved === LIVE_HERDR || resolved.startsWith(`${LIVE_HERDR}${path.sep}`);
}

export class LiveHerdrError extends Error {
  constructor(what: string, target: string) {
    super(`a test tried to ${what} ${target}, which belongs to the operator's herdr. Give the test a fake herdr, or a lab herdr under a temporary root, and pass its socket.`);
    this.name = 'LiveHerdrError';
  }
}

/** The checkout these tests run from. */
const CHECKOUT = path.resolve(import.meta.dirname, '../..');

/** A path with its links resolved, or as given once it does not exist. */
function real(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** A TMPDIR inside the checkout, where the fake programs a test writes load as ES modules (issue #579). */
export class TmpdirInsideCheckout extends Error {
  constructor(tmpdir: string) {
    super(`TMPDIR is ${tmpdir}, inside the checkout ${CHECKOUT}, where a test's scripts load as ES modules under its package.json. Point TMPDIR outside the checkout, or unset it to use the system default.`);
    this.name = 'TmpdirInsideCheckout';
  }
}

/** A temporary directory that has run out of quota, named as such so no case reads as a defect in the code (issue #579). */
export class TemporaryQuotaExceeded extends Error {
  constructor(base: string, cause: Error) {
    super(`the temporary directory ${base} is out of quota (${cause.message}), so no test file can make its root there. The failure says nothing about the code. Free space there, or point TMPDIR at a file system with room.`);
    this.name = 'TemporaryQuotaExceeded';
  }
}

/**
 * The longest path a case makes under its root that must fit in a Unix socket
 * address, such as `bw-observer-XXXXXX/here/.bellwether/daemon.sock`, with room
 * to spare. macOS caps a socket path at 104 bytes and Linux at 108.
 */
const SOCKET_ROOM = 64;
const SOCKET_CAP = process.platform === 'darwin' ? 104 : 108;

/**
 * Where this process makes its root: the temporary directory it was given,
 * unless that sits inside the checkout, which the preload refuses. On macOS a
 * base too long for the sockets the cases open, as /var/folders is, gives way
 * to /tmp.
 */
export function scratchBase(base = os.tmpdir()): string {
  const resolved = real(base);
  const checkout = real(CHECKOUT);
  if (resolved === checkout || resolved.startsWith(`${checkout}${path.sep}`)) throw new TmpdirInsideCheckout(base);
  // Only macOS: its default sits under /var/folders, and its /tmp has no quota.
  // On Linux /tmp is often a tmpfs with a per-user quota, the one this guard
  // keeps the suite out of, so a long base stays as it is there.
  if (process.platform === 'darwin' && resolved.length + 'bwt-XXXXXX/'.length + SOCKET_ROOM > SOCKET_CAP) return '/tmp';
  return base;
}

function makeRoot(): string {
  const base = scratchBase();
  try {
    return fs.mkdtempSync(path.join(base, 'bwt-'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EDQUOT' || (error as NodeJS.ErrnoException).code === 'ENOSPC') throw new TemporaryQuotaExceeded(base, error as Error);
    throw error;
  }
}

/**
 * The root this process's default home and socket live under. The preload
 * owns it: every root a case makes under os.tmpdir() lands inside it, because
 * TMPDIR names it from here on, and the preload removes it when the process
 * exits, after a failure too (issue #605).
 */
export const ISOLATION_ROOT = makeRoot();
process.env['TMPDIR'] = ISOLATION_ROOT;

// herdr keeps the machines it reaches over SSH in its client state under the
// user's home, and other tools keep theirs there too. A daemon a case starts
// runs under a home of the case's own, so no case reads the operator's herdr
// state, even one that writes a machine file naming a herdr (issue #775).
process.env['HOME'] = path.join(ISOLATION_ROOT, 'user-home');
fs.mkdirSync(process.env['HOME'], { recursive: true });

process.env['BELLWETHER_HOME'] = path.join(ISOLATION_ROOT, 'home');
process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(ISOLATION_ROOT, 'home', 'daemon.sock');
// The suite may run inside a herdr pane, whose environment names the
// operator's herdr. A client built with no socket reads this variable first,
// so it names a socket nothing listens on: a case that forgets to pass its
// fake herdr's socket fails rather than reaching the live server, and so does
// any process a case starts, which inherits it.
process.env['HERDR_SOCKET_PATH'] = path.join(ISOLATION_ROOT, 'no-herdr.sock');

// pi's agent directory holds the operator's pi settings, which a pi spawn reads.
process.env['PI_CODING_AGENT_DIR'] = path.join(ISOLATION_ROOT, 'pi-agent');
// Claude Code's config directory holds the operator's settings and MCP
// servers, which a Claude Code spawn reads to keep a second Bellwether server
// out of the child. A case that needs some writes its own here.
process.env['CLAUDE_CONFIG_DIR'] = path.join(ISOLATION_ROOT, 'claude-config');
// A Claude Code spawn asks the claude it finds whether it takes a session id.
// The machine's own claude stays out of every case, so a spawn observes the
// session unless the case names a fake claude here.
process.env['BELLWETHER_LAUNCH_ID_BINARY'] = '';
// Cline's directory holds the operator's session store, which agent_read and
// the watcher read for an adopted cline child. A case that needs a store
// writes its own here.
process.env['CLINE_DIR'] = path.join(ISOLATION_ROOT, 'cline');
for (const key of ['CLINE_DATA_DIR', 'CLINE_DB_DATA_DIR', 'CLINE_MCP_SETTINGS_PATH']) delete process.env[key];
// The routes file describes the operator's own launchers. A case that needs
// routes writes its own file here, so none reads ~/.config/bellwether.
process.env['BELLWETHER_ROUTES'] = path.join(ISOLATION_ROOT, 'routes.json');
// Claude Code's managed settings decide which channels a launch may load.
// A case that needs a policy writes one here, so none reads the machine's real
// folder (/Library/Application Support/ClaudeCode or /etc/claude-code).
process.env['BELLWETHER_CLAUDE_POLICY_DIR'] = path.join(ISOLATION_ROOT, 'claude-policy');
// The machine's channel config is the operator's too, so no case reads or
// writes ~/.config/bellwether/config.json (issue #572).
process.env['BELLWETHER_CONFIG'] = path.join(ISOLATION_ROOT, 'config.json');
// The watch presets and the local plugins are the operator's too, so a case
// that needs them writes its own (docs/design/watch-plugins.md).
process.env['BELLWETHER_WATCHES'] = path.join(ISOLATION_ROOT, 'watches.json');
process.env['BELLWETHER_PLUGINS'] = path.join(ISOLATION_ROOT, 'plugins');
// The inbox's client and server files name the operator's own inbox, which the
// card gate asks before a retirement. A case that needs an inbox
// writes its own there, and sets YOUR_ATTENTION_URL and YOUR_ATTENTION_TOKEN.
process.env['YOUR_ATTENTION_HOME'] = path.join(ISOLATION_ROOT, 'your-attention');
delete process.env['YOUR_ATTENTION_URL'];
delete process.env['YOUR_ATTENTION_TOKEN'];
// The operator may run the suite from inside a Bellwether child. Its identity
// must not leak into the cases or the processes they start. The route travels
// with that identity, and a case that leaves it in the environment starts its
// children on a launcher the test's own routes file never defined.
for (const key of ['BELLWETHER_PARENT', 'BELLWETHER_CHILD', 'BELLWETHER_CHILD_NAME', 'BELLWETHER_DEPTH', 'BELLWETHER_HARNESS', 'BELLWETHER_PI_EXTENSION', 'BELLWETHER_ROUTE', 'BELLWETHER_ROUTE_TIER', 'BELLWETHER_ROUTE_KEY_FILE']) delete process.env[key];
// A variable that turns off Claude Code's feature-flag client refuses a
// Claude Code launch (src/core/channel-env.ts). A shell or a CI runner that
// exports one would fail every case that starts a Claude Code child, and a
// case that tests it sets its own.
for (const key of ['DISABLE_TELEMETRY', 'DO_NOT_TRACK', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_GROWTHBOOK', 'CLAUDE_CODE_DISABLE_FEATURE_FLAGS']) delete process.env[key];

/** The path a net call names, in any of its argument shapes. */
function socketPath(args: unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === 'string') return first;
  if (typeof first === 'object' && first !== null && typeof (first as { path?: unknown }).path === 'string') return (first as { path: string }).path;
  return undefined;
}

function guardConnect<T extends (...args: any[]) => any>(original: T): T {
  return function (this: unknown, ...args: unknown[]) {
    const target = socketPath(args);
    if (target && isLive(target)) throw new LiveBellwetherError('connect to', target);
    if (target && isLiveHerdr(target)) throw new LiveHerdrError('connect to', target);
    return original.apply(this, args);
  } as T;
}

net.connect = guardConnect(net.connect);
net.createConnection = guardConnect(net.createConnection);
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
  const target = socketPath(args);
  if (target && isLive(target)) throw new LiveBellwetherError('listen on', target);
  // A daemon listens on its socket, and one under the operator's home would read the operator's herdr state (issue #775).
  if (target && path.basename(target) === 'daemon.sock' && underOperatorHome()) throw new OperatorHomeDaemonError(target);
  if (target && isLiveHerdr(target)) throw new LiveHerdrError('listen on', target);
  return (listen as (...rest: unknown[]) => net.Server).apply(this, args);
} as typeof listen;

// The test runner (scripts/test-run.ts) asks a file that outlives its bound
// for the handles that keep it open, and prints them with the file's name
// (issue #583). Only the file's own process answers: a process that a test
// starts with this preload runs another script.
if (process.env[RUN_FILE_VARIABLE] && process.argv[1] && path.resolve(process.argv[1]) === process.env[RUN_FILE_VARIABLE]) {
  // The runner checks this root once the file and everything it started have ended (issue #605).
  const record = process.env[ROOT_RECORD_VARIABLE];
  if (record) fs.writeFileSync(record, ISOLATION_ROOT);
  process.on(HANDLES_SIGNAL, () => {
    fs.writeSync(2, `\n${HANDLES_MARKER} ${JSON.stringify(process.getActiveResourcesInfo())}\n`);
  });
}

/** The guard is in place: the isolation test reads this to prove the preload ran. */
(globalThis as { __bellwetherIsolation?: string }).__bellwetherIsolation = ISOLATION_ROOT;

process.on('exit', () => {
  try {
    fs.rmSync(ISOLATION_ROOT, { recursive: true, force: true });
  } catch {
    // A detached daemon may still be writing; the temporary directory is cleaned later.
  }
});
