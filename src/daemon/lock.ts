// The daemon's lock: one file per home, written before a client spawns a
// daemon, so a second client waits for the daemon already starting instead of
// starting another. A lock whose pid is gone is stale and is taken over.
import fs from 'node:fs';
import path from 'node:path';
import { daemonEntry, stableEntry } from '../core/daemon-record.ts';
import { hasAgent } from '../core/has-agent.ts';
import { BELLWETHER_BUILD_ID, BELLWETHER_VERSION } from '../core/version.ts';
import { DAEMON_PROTOCOL } from './protocol.ts';

export interface LockRecord {
  pid: number;
  startedAt: number;
  protocol: number;
  /** The package version of the daemon that holds the lock. A lock from before 0.1.5 has none. */
  version?: string;
  socket: string;
  /**
   * The absolute path of the entry point the daemon runs, by a name that
   * outlives an upgrade: a Homebrew install through its formula's `opt/` link,
   * and any other by the path the install's `bin/bellwether` link names
   * (issue #427). A lock from before 0.1.5 has none, and neither has a daemon a
   * test starts inside its own process.
   */
  entry?: string;
  /** Whether that entry point sits in a git checkout or in an installed package. */
  origin?: DaemonOrigin;
  /** The build id of the daemon's install, as its hello reports it. A lock from before 0.1.5 has none. */
  build?: string;
  /**
   * True for a daemon that `bellwether daemon` runs in the foreground. Its
   * entry is the daemon entry point of the same install, the file a client
   * would have started. A detached daemon leaves the field out.
   */
  foreground?: true;
  /**
   * The process that started this daemon, when a client did: a session's
   * adapter or a Bellwether command. A daemon that predates this field leaves
   * it out, and a foreground daemon has no starter to name.
   */
  starter?: DaemonStarter;
  /**
   * Whether the daemon started with an SSH agent: SSH_AUTH_SOCK set to a path
   * that exists. Its relays' ssh inherits that environment, so a daemon without
   * one reaches a host only through IdentityAgent or IdentityFile in
   * ~/.ssh/config. A lock from before 0.1.10 has none (issue #245).
   */
  sshAgent?: boolean;
  /**
   * The herdr socket the daemon watched when it started, from the machine
   * file, or the empty string for a daemon that started with none. A hand-over
   * seeds the file from it. A lock from before this field has none, and the
   * hand-over then reads the old daemon's environment (issue #504).
   */
  herdr?: string;
  /**
   * Where the daemon found gh, git and ssh at its start, or why it found one
   * nowhere, so doctor reports what the daemon sees rather than what its own
   * shell sees (issue #551). A lock from before 0.1.36 has none.
   */
  binaries?: Record<string, { path: string; via: string } | { error: string }>;
}

/**
 * The process that started the daemon, as it described itself at the start
 * (issue #131). A detached daemon has no parent once that process exits, and
 * the parent of a daemon a session started is that session's own process, so
 * this is what lets doctor name the session that keeps starting an old daemon,
 * and say whether it would do so again after a drain.
 */
export interface DaemonStarter {
  pid: number;
  /** Its own parent, which a session's adapter can name even when the harness is a further step up the tree. */
  ppid?: number;
  /** The working directory it started the daemon from. */
  cwd: string;
  /** The program it runs, or the phase of it, such as `bellwether relay-bridge`. */
  command: string;
  /** The harness of the session, when the starter is one. */
  harness?: string;
  /** The harness session id, which names the session a person would end or restart. */
  session?: string;
}

/** How the daemon that takes a lock was started, for the lock to record. */
export interface LockOrigin {
  /** The daemon entry point of the install the daemon runs from. */
  entry?: string;
  /** Whether `bellwether daemon` runs it in the foreground. */
  foreground?: boolean;
  /** The process that started this daemon, when a client rather than a person started it in the foreground. */
  starter?: DaemonStarter;
  /** Whether the daemon's environment names an SSH agent. Defaults to this process's. */
  sshAgent?: boolean;
  /**
   * The daemon protocol the lock names, instead of this install's own. A mixed-fleet drill runs one
   * daemon a protocol behind another, so its lock says what it actually serves (issue #414).
   */
  protocol?: number;
}

/** Where a daemon's code comes from: a git working tree, or a package a package manager installed. */
export type DaemonOrigin = 'checkout' | 'package';

/**
 * Where an entry point comes from. The package root is the nearest directory
 * above it with a package.json. A checkout has `.git` there, as a directory
 * or, in a worktree, as a file. npm never puts `.git` in a package it installs.
 */
export function originOf(entry: string): DaemonOrigin {
  let dir = path.dirname(entry);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return fs.existsSync(path.join(dir, '.git')) ? 'checkout' : 'package';
    const parent = path.dirname(dir);
    if (parent === dir) return 'package';
    dir = parent;
  }
}

/** An entry point resolved to the file it names, which is where a lock starts its checks. */
export function canonicalEntry(entry: string): string {
  try {
    return fs.realpathSync(entry);
  } catch {
    return path.resolve(entry);
  }
}

/**
 * This install's daemon entry point, by the path that survives an upgrade:
 * main.ts from the sources, main.js from the build, through Homebrew's `opt/`
 * link or the install's own `bin/bellwether` link (issue #427).
 */
export const DAEMON_ENTRY = daemonEntry();

export function lockPath(home: string): string {
  return path.join(home, 'daemon.lock');
}

export function readLock(home: string): LockRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(lockPath(home), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const record = parsed as Partial<LockRecord>;
    if (typeof record.pid !== 'number' || !Number.isInteger(record.pid)) return undefined;
    const read: LockRecord = { pid: record.pid, startedAt: record.startedAt ?? 0, protocol: record.protocol ?? 0, socket: record.socket ?? '' };
    if (typeof record.version === 'string') read.version = record.version;
    if (typeof record.entry === 'string' && record.entry) read.entry = record.entry;
    if (record.origin === 'checkout' || record.origin === 'package') read.origin = record.origin;
    if (typeof record.build === 'string' && record.build) read.build = record.build;
    if (record.foreground === true) read.foreground = true;
    if (typeof record.sshAgent === 'boolean') read.sshAgent = record.sshAgent;
    if (typeof record.herdr === 'string') read.herdr = record.herdr;
    if (record.binaries && typeof record.binaries === 'object' && !Array.isArray(record.binaries)) read.binaries = record.binaries as NonNullable<LockRecord['binaries']>;
    const starter = record.starter as Partial<DaemonStarter> | undefined;
    if (starter && typeof starter.pid === 'number' && Number.isInteger(starter.pid) && starter.pid > 0 && typeof starter.cwd === 'string' && typeof starter.command === 'string') {
      read.starter = { pid: starter.pid, cwd: starter.cwd, command: starter.command, ...(typeof starter.ppid === 'number' && Number.isInteger(starter.ppid) ? { ppid: starter.ppid } : {}), ...(typeof starter.harness === 'string' && starter.harness ? { harness: starter.harness } : {}), ...(typeof starter.session === 'string' && starter.session ? { session: starter.session } : {}) };
    }
    return read;
  } catch {
    return undefined;
  }
}

/** Whether a process with that pid still runs. EPERM counts as alive. */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export type AcquireResult = { kind: 'acquired' } | { kind: 'held'; record: LockRecord };

/**
 * Take the lock, or report the live daemon that holds it. The lock records
 * the version and build of this install, and the entry point the daemon
 * runs from with where it comes from, so a person can tell an installed
 * daemon from one a checkout started without asking the daemon.
 */
export function acquire(home: string, socketPath: string, pid = process.pid, alive = isAlive, started: LockOrigin = {}): AcquireResult {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const target = lockPath(home);
  const record: LockRecord = { pid, startedAt: Date.now(), protocol: started.protocol ?? DAEMON_PROTOCOL, version: BELLWETHER_VERSION, socket: socketPath, build: BELLWETHER_BUILD_ID };
  if (started.entry) {
    record.entry = stableEntry(canonicalEntry(started.entry));
    record.origin = originOf(record.entry);
  }
  if (started.foreground) record.foreground = true;
  if (started.starter) record.starter = started.starter;
  record.sshAgent = started.sshAgent ?? hasAgent(process.env);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(target, 'wx', 0o600);
      fs.writeSync(fd, `${JSON.stringify(record)}\n`);
      fs.closeSync(fd);
      return { kind: 'acquired' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const held = readLock(home);
      if (held && alive(held.pid)) return { kind: 'held', record: held };
      fs.rmSync(target, { force: true });
    }
  }
  const held = readLock(home);
  if (held && alive(held.pid)) return { kind: 'held', record: held };
  throw new Error('the daemon lock could not be taken');
}

/** Record the herdr socket a daemon watches in the lock it holds, through a rename, so a reader sees the old record or the new one (issue #504). */
export function recordLockHerdr(home: string, herdr: string, pid = process.pid): void {
  recordLockFields(home, { herdr }, pid);
}

/** Record where the daemon found gh, git and ssh, the same way (issue #551). */
export function recordLockBinaries(home: string, binaries: NonNullable<LockRecord['binaries']>, pid = process.pid): void {
  recordLockFields(home, { binaries }, pid);
}

function recordLockFields(home: string, fields: Partial<LockRecord>, pid: number): void {
  const held = readLock(home);
  if (!held || held.pid !== pid) return;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(lockPath(home), 'utf8')) as Record<string, unknown>;
  } catch {
    return;
  }
  const temp = `${lockPath(home)}.${pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ ...raw, ...fields })}\n`, { mode: 0o600 });
  fs.renameSync(temp, lockPath(home));
}

/** Remove the lock when this process owns it. */
export function release(home: string, pid = process.pid): void {
  const held = readLock(home);
  if (held && held.pid !== pid) return;
  fs.rmSync(lockPath(home), { force: true });
}
