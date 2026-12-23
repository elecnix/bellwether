// Tier 3: a real herdr server, isolated from the operator's. The environment
// is built from scratch under a temp root, so nothing here can reach the live
// socket, and a guard refuses to start if the resolved path ever is the live
// one. The full four-pair matrix with scripted model replies builds on this.
//
// A lab root is in the temporary directory and holds the lab's data. Its
// sockets go in a short directory of their own, `bwl-` and a hash of the root,
// because a socket path has a byte limit (104 on macOS) and the data doesn't,
// and `startLab` refuses a path over the limit. The root holds
// `lab-owner.json`, and every process the lab starts has the root in
// `BELLWETHER_LAB_ROOT`, so `stop()` and a SIGTERM or SIGINT end the harness
// daemons a pane left behind. A run killed outright can't clean up, so the
// next `startLab` reaps each root whose owner no longer runs, by pid and start
// time, and `node scripts/lab-reap.ts <root>` does the same for a person
// (issue #506). `test/lab/lab-teardown.test.ts` covers each case.
import { spawn, type ChildProcess } from 'node:child_process';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { carryingVariable } from '../../scripts/test-run.ts';
import { isCredential, KEEP_VARIABLE } from './credentials.ts';

const run = promisify(execFile);

/** The socket the operator's own herdr server owns. Nothing here may touch it. */
export function liveSocketPath(): string {
  return path.join(os.homedir(), '.config', 'herdr', 'herdr.sock');
}

/** Refuse a socket path that is the live one, before anything binds it. */
export function assertNotLiveSocket(socketPath: string): void {
  if (path.resolve(socketPath) === path.resolve(liveSocketPath())) {
    throw new Error(`refusing to start a lab against the live herdr socket at ${socketPath}`);
  }
}

export function herdrBinary(): string {
  return process.env['HERDR_BIN'] ?? 'herdr';
}

/** Whether a real herdr binary is available, so the lab can skip rather than fail. */
export async function hasHerdr(): Promise<boolean> {
  try {
    await run(herdrBinary(), ['--version'], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export interface Lab {
  readonly root: string;
  /** The short directory that holds the lab's sockets, apart from the data under its root. */
  readonly sockets: string;
  readonly session: string;
  readonly socketPath: string;
  readonly pid: number | undefined;
  /** Stop the server, confirm the process is gone, then remove the temp root. */
  stop(): Promise<void>;
}

export interface LabOptions {
  /** Keep the temp root and print the attach command, instead of cleaning up. */
  keep?: boolean;
  /** The directory the lab root goes in. Defaults to the temp directory. */
  base?: string;
  /**
   * Credentials the lab's panes receive, by name. The lab run has already
   * removed every credential the person did not name in BELLWETHER_LAB_KEYS,
   * and the panes get none of the kept ones unless the case lists it here.
   */
  keys?: readonly string[];
}

/**
 * The environment of the lab's herdr server, which every lab pane inherits.
 * It holds no provider key, token or cloud credential apart from those in
 * `keys`, and a key the case asks for that the run did not keep fails here.
 */
export function labEnvironment(root: string, base: NodeJS.ProcessEnv = process.env, keys: readonly string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    // Every process the lab starts carries its root, so a teardown finds the
    // harness daemons a pane left running however they detached (issue #506).
    [LAB_ROOT_VARIABLE]: root,
    HOME: root,
    // herdr puts its sockets under its config directory, so that directory is
    // the short one; its config file stays with the data under the root.
    XDG_CONFIG_HOME: labSockets(root),
    XDG_STATE_HOME: path.join(root, 'state'),
    XDG_RUNTIME_DIR: path.join(root, 'run'),
    HERDR_CONFIG_PATH: path.join(root, 'config', 'herdr', 'config.toml'),
    SHELL: '/bin/sh',
  };
  for (const name of keys) {
    if (!base[name]) throw new Error(`this lab case needs ${name}: export it and run the lab with ${KEEP_VARIABLE}=${name}`);
  }
  // A lab reaches no real provider, and a harness in a pane would spend the
  // account of any key it found.
  for (const name of Object.keys(env)) if (isCredential(name) && !keys.includes(name)) delete env[name];
  // Values inherited from a pane point at the live server.
  delete env['HERDR_ENV'];
  delete env['HERDR_PANE_ID'];
  delete env['HERDR_SOCKET_PATH'];
  delete env['HERDR_SESSION'];
  return env;
}

/** The variable every process of a lab carries: the lab's root. */
export const LAB_ROOT_VARIABLE = 'BELLWETHER_LAB_ROOT';
/** The file in a lab root that names the process that owns the lab. */
export const LAB_OWNER_FILE = 'lab-owner.json';
const LAB_PREFIX = 'bw-lab-';
const SOCKETS_PREFIX = 'bwl-';
/** The longest socket herdr makes in a session directory. */
const LONGEST_SOCKET = 'herdr-client.sock';

interface LabOwner {
  pid: number;
  /** The owner's start time as ps prints it, so a reused pid is not taken for the owner. */
  started: string;
  session: string;
  /** The lab's socket directory, which sits apart from its root. */
  sockets?: string;
}

/**
 * Where a lab's sockets go: $XDG_RUNTIME_DIR when it is set and writable, else
 * the temp directory. A socket path has a byte limit and a lab's data does
 * not, so the sockets get a short directory of their own, named by a hash of
 * the lab root.
 */
function socketsBase(): string {
  const runtime = process.env['XDG_RUNTIME_DIR'];
  if (runtime) {
    try {
      fs.accessSync(runtime, fs.constants.W_OK);
      return runtime;
    } catch {
      // Not writable here, so the temp directory serves.
    }
  }
  return os.tmpdir();
}

/** The socket directory of a lab root: the one its owner file records, else the one this process would make for it. */
export function labSockets(root: string): string {
  return readOwner(root)?.sockets ?? path.join(socketsBase(), `${SOCKETS_PREFIX}${createHash('sha256').update(root).digest('hex').slice(0, 10)}`);
}

/** The most bytes a Unix socket path holds, the terminating byte left out: sun_path is 104 bytes on macOS and 108 on Linux. */
const SOCKET_PATH_MAX = (process.platform === 'darwin' ? 104 : 108) - 1;

/** Refuse a lab whose sockets would pass the platform's limit, before anything starts, so a long TMPDIR fails by name rather than as a herdr connect error. */
function assertSocketFits(session: string): void {
  const longest = path.join(socketsBase(), `${SOCKETS_PREFIX}${'0'.repeat(10)}`, 'herdr', 'sessions', session, LONGEST_SOCKET);
  const bytes = Buffer.byteLength(longest);
  if (bytes > SOCKET_PATH_MAX) {
    throw new Error(`refusing to start a lab: its herdr socket path ${longest} is ${bytes} bytes, and a Unix socket path on ${process.platform} holds at most ${SOCKET_PATH_MAX}. Point XDG_RUNTIME_DIR, or TMPDIR where XDG_RUNTIME_DIR is unset, at a shorter directory.`);
  }
}

/** When a process started, as ps prints it, or undefined when no such process runs. */
function startedAt(pid: number): string | undefined {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function readOwner(root: string): LabOwner | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, LAB_OWNER_FILE), 'utf8')) as LabOwner;
  } catch {
    return undefined;
  }
}

/** Whether a lab root's owner is gone: the root names an owner, and no process with that pid and start time runs. */
export function abandoned(root: string): LabOwner | undefined {
  const owner = readOwner(root);
  if (!owner) return undefined;
  return startedAt(owner.pid) === owner.started ? undefined : owner;
}

/** The lab roots under a base whose owner is gone, each a run that was killed before it could clean up. */
export function abandonedLabs(base: string): { root: string; owner: LabOwner }[] {
  const entries = fs.existsSync(base) ? fs.readdirSync(base).filter((name) => name.startsWith(LAB_PREFIX)) : [];
  return entries.flatMap((name) => {
    const root = path.join(base, name);
    const owner = abandoned(root);
    return owner ? [{ root, owner }] : [];
  });
}

/**
 * Stop every process that carries a lab's root, its herdr server and any
 * harness daemon a pane started, then remove the root. SIGTERM first, and
 * SIGKILL for what is still there after the grace.
 */
export async function reapLab(root: string, graceMs = 2_000): Promise<string[]> {
  const sockets = readOwner(root)?.sockets;
  const left = carryingVariable(LAB_ROOT_VARIABLE, root);
  for (const { pid } of left) signal(pid, 'SIGTERM');
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && left.some(({ pid }) => running(pid))) await new Promise((resolve) => setTimeout(resolve, 50));
  for (const { pid } of [...left, ...carryingVariable(LAB_ROOT_VARIABLE, root)]) signal(pid, 'SIGKILL');
  // Only a directory a lab made for its sockets, never whatever path a damaged owner file names.
  if (sockets && path.basename(sockets).startsWith(SOCKETS_PREFIX)) fs.rmSync(sockets, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
  return left.map(({ command }) => command);
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // Gone already.
  }
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The labs this process started and has not stopped, which a signal tears down. */
const live = new Map<string, () => Promise<void>>();

/**
 * A run that receives SIGTERM or SIGINT stops every lab it started, then ends
 * on the same signal, so its parent still reads how it ended (issue #506).
 */
function teardownOnSignal(): void {
  for (const name of ['SIGTERM', 'SIGINT'] as const) {
    if (process.listeners(name).some((listener) => (listener as { labTeardown?: true }).labTeardown)) continue;
    const handler = Object.assign(
      async () => {
        await Promise.allSettled([...live.values()].map((stop) => stop()));
        process.removeListener(name, handler);
        process.kill(process.pid, name);
      },
      { labTeardown: true as const },
    );
    process.on(name, handler);
  }
}

async function waitForSocket(socketPath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(socketPath)) {
    if (Date.now() > deadline) throw new Error(`the lab herdr never created ${socketPath}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const deadline = Date.now() + timeoutMs;
  while (child.exitCode === null && child.signalCode === null) {
    if (Date.now() > deadline) throw new Error('the lab herdr server did not exit');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Start a real herdr server in its own config root and session. */
export async function startLab(options: LabOptions = {}): Promise<Lab> {
  const base = options.base ?? os.tmpdir();
  const session = `bw-${Math.random().toString(36).slice(2, 10)}`;
  assertSocketFits(session);
  // A run killed outright could not clean up, and its herdr and daemons may
  // still run (issue #506). A root whose owner is provably gone is reaped,
  // by the proof scripts/lab-reap.ts uses; any other root stays as it is.
  for (const { root, owner } of abandonedLabs(base)) {
    const ended = await reapLab(root);
    console.log(`lab: reaped ${root}, whose owner pid ${owner.pid} no longer runs, and ended ${ended.length ? ended.join('; ') : 'no process'}`);
  }
  const root = fs.mkdtempSync(path.join(base, LAB_PREFIX));
  const sockets = labSockets(root);
  const owner: LabOwner = { pid: process.pid, started: startedAt(process.pid) ?? '', session, sockets };
  fs.writeFileSync(path.join(root, LAB_OWNER_FILE), `${JSON.stringify(owner)}\n`);
  fs.mkdirSync(sockets, { recursive: true, mode: 0o700 });
  const env = labEnvironment(root, process.env, options.keys);
  const socketPath = path.join(sockets, 'herdr', 'sessions', session, 'herdr.sock');
  assertNotLiveSocket(socketPath);

  teardownOnSignal();
  const child = spawn(herdrBinary(), ['--session', session, 'server'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      live.delete(root);
      await run(herdrBinary(), ['--session', session, 'server', 'stop'], { env, timeout: 15_000 }).catch(() => undefined);
      child.kill('SIGTERM');
      await waitForExit(child, 10_000).catch(() => undefined);
      if (options.keep) return;
      // The harness daemons a pane started outlive the server, so the teardown ends them by the root they carry.
      await reapLab(root);
    })());
  live.set(root, stop);
  await waitForSocket(socketPath, 20_000);
  if (options.keep) console.log(`lab kept: herdr --session ${session} (root ${root})`);

  return {
    root,
    sockets,
    session,
    socketPath,
    pid: child.pid,
    stop,
  };
}
