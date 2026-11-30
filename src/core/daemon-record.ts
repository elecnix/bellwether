// The record a daemon keeps for a person (issue #427). A daemon says what it
// did into a log beside its home, and the entry point its lock names has to
// outlive the upgrade that installs the next version.
//
// The log takes the stderr of every daemon a client starts, and the daemon's
// own lines are appended by path rather than through the handle it was started
// with, so a line after a rotation lands in the file a person reads. Its first
// lines name the entry point it runs from and the build it is.
//
// The entry point follows a name that survives `brew upgrade`. Homebrew keeps
// one Cellar directory per version and deletes the one an upgrade replaces, so
// a Cellar path becomes the formula's `opt/` link. Any other install is named
// by the `bin/bellwether` link it wrote, resolved again at each start.
//
// A drain leaves a record here as well, so the next client starts the code the
// machine is expected to run rather than whichever install reconnects first.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions } from '../daemon/handover.ts';
import { bellwetherHome } from './paths.ts';
import { stablePath } from './stable-path.ts';
import { BELLWETHER_BUILD, BELLWETHER_BUILD_ID, BELLWETHER_VERSION, describeBuild, type BuildInfo } from './version.ts';

/** The file a daemon a client starts writes its stderr to. */
export function daemonLogPath(home: string = bellwetherHome()): string {
  return path.join(home, 'daemon.log');
}

/**
 * The daemon log open for appending, mode 0600, which becomes the stderr of a
 * daemon a client starts. The caller closes it once the child holds its own
 * copy.
 */
export function openDaemonLog(home: string = bellwetherHome()): number {
  fs.mkdirSync(home, { recursive: true });
  return fs.openSync(daemonLogPath(home), 'a', 0o600);
}

/**
 * Append one line to the daemon log. The line goes by path, so the log a
 * person reads keeps the daemon's own lines after a rotation moved the file.
 * The handle a client opened for the process's stderr still points at the
 * archive, which only takes output that bypasses this function.
 */
export function writeDaemonLog(message: string, home: string = bellwetherHome()): void {
  fs.mkdirSync(home, { recursive: true });
  fs.appendFileSync(daemonLogPath(home), `[bellwether-daemon] ${message}\n`, { mode: 0o600 });
}

/**
 * The first lines of a daemon's log: the entry point it started from, and the
 * build it runs, with the commit and the time the build was made.
 */
export function daemonStartLines(entry: string, version: string = BELLWETHER_VERSION, build: BuildInfo = BELLWETHER_BUILD): string[] {
  return [`entry ${entry}`, `build ${describeBuild(version, build)}`];
}

export interface StableEntryDeps {
  /** How a path is resolved, so a test can answer for a tree that is not there. Defaults to `fs.realpathSync`. */
  realpath?: (file: string) => string;
  /** Whether a file exists, so a test can answer for a tree that is not there. Defaults to `fs.existsSync`. */
  exists?: (file: string) => boolean;
}

/** This install's daemon entry point, by the path that outlives an upgrade. */
export function daemonEntry(deps: StableEntryDeps = {}): string {
  // From the sources this file is core/daemon-record.ts and the entry is daemon/main.ts; from the build, both end in .js.
  return stableEntry(fileURLToPath(new URL(`../daemon/main${path.extname(import.meta.url)}`, import.meta.url)), deps);
}

/**
 * The same entry point by a path whose name survives an upgrade: Homebrew's
 * `opt/<formula>` link for a Cellar path, and the `bin/bellwether` link an
 * install wrote for any other, resolved again at each start. A path neither
 * link improves stays as it is, and a link that leads into another install is
 * not followed: a daemon runs the code of the client that started it.
 */
export function stableEntry(entry: string, deps: StableEntryDeps = {}): string {
  const realpath = deps.realpath ?? realOrSelf;
  let real: string;
  try {
    real = realpath(entry);
  } catch {
    return entry;
  }
  const opt = stablePath(real);
  if (opt !== real) return opt;
  return linkedEntry(real, realpath, deps.exists ?? fs.existsSync) ?? real;
}

/** A path with its symbolic links resolved, or the path itself when it does not exist. */
function realOrSelf(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * The daemon entry of the install whose own `bin/bellwether` link names this
 * one, or undefined. The link gives the install, not a version, and it is
 * resolved at each start so the entry follows the install the command
 * exposes. A link that leads into another install is left alone: a daemon runs
 * the code of the client that started it.
 */
function linkedEntry(real: string, realpath: (file: string) => string, exists: (file: string) => boolean): string | undefined {
  const cli = path.join(path.dirname(path.dirname(real)), `cli${path.extname(real)}`);
  for (const link of binLinks(real, exists)) {
    let target: string;
    try {
      target = realpath(link);
    } catch {
      continue;
    }
    if (target !== cli) continue;
    const entry = path.join(path.dirname(target), 'daemon', path.basename(real));
    return exists(entry) ? entry : undefined;
  }
  return undefined;
}

/** Each `bin/bellwether` above the entry, nearest first, that the install could have written. */
function binLinks(entry: string, exists: (file: string) => boolean): string[] {
  const found: string[] = [];
  let dir = path.dirname(entry);
  // A Homebrew install puts the package under libexec/lib/node_modules, deeper than an npm prefix.
  for (let depth = 0; depth < 12; depth += 1) {
    for (const candidate of [path.join(dir, 'bin', 'bellwether'), path.join(dir, '.bin', 'bellwether')]) {
      if (exists(candidate)) found.push(candidate);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}

/**
 * What `bellwether drain` leaves for the next client: the code this machine is
 * expected to run, by the entry point that outlives an upgrade. A session that
 * reconnects after the drain must start that entry, not the one its own older
 * install would bring back.
 */
export interface DrainRecord {
  /** When the drain ran. */
  at: string;
  /** The version of the install that drained this daemon. */
  version: string;
  /** Its build id, when it has one. */
  build?: string;
  /** The daemon entry point the next client starts. */
  entry: string;
  /** The socket the record is about, so a second socket under one home ignores it. */
  socket: string;
}

/** The file a drain leaves under the home. */
export function drainPath(home: string = bellwetherHome()): string {
  return path.join(home, 'drained.json');
}

export function readDrain(home: string = bellwetherHome()): DrainRecord | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(drainPath(home), 'utf8')) as Partial<DrainRecord>;
    if (typeof parsed.entry !== 'string' || !parsed.entry) return undefined;
    if (typeof parsed.socket !== 'string' || !parsed.socket) return undefined;
    return {
      at: typeof parsed.at === 'string' ? parsed.at : '',
      version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
      ...(typeof parsed.build === 'string' && parsed.build ? { build: parsed.build } : {}),
      entry: parsed.entry,
      socket: parsed.socket,
    };
  } catch {
    return undefined;
  }
}

/** Write the record, replacing any earlier one in a single step. */
export function writeDrain(record: DrainRecord, home: string = bellwetherHome()): void {
  fs.mkdirSync(home, { recursive: true });
  const file = drainPath(home);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

/**
 * Record the code this machine should run, as `bellwether drain` leaves it.
 * The entry is this install's, by the path that outlives an upgrade.
 */
export function recordDrain(home: string, socketPath: string, now: number = Date.now(), deps: StableEntryDeps = {}): DrainRecord {
  const record: DrainRecord = { at: new Date(now).toISOString(), version: BELLWETHER_VERSION, build: BELLWETHER_BUILD_ID, entry: daemonEntry(deps), socket: path.resolve(socketPath) };
  writeDrain(record, home);
  return record;
}

/** Remove the record once a daemon started from it, or when it names another socket. */
export function clearDrain(home: string, socketPath?: string): void {
  if (socketPath !== undefined) {
    const record = readDrain(home);
    if (record && path.resolve(record.socket) !== path.resolve(socketPath)) return;
  }
  fs.rmSync(drainPath(home), { force: true });
}

/** What a daemon start learned from the record a drain left. */
export type StartEntry = { kind: 'own' } | { kind: 'recorded'; entry: string } | { kind: 'missing'; entry: string };

/** The install a client is, for judging a record a drain left. */
export interface OwnInstall {
  /** This client's version, which decides whether the record still speaks for the machine. */
  version?: string;
  /** This client's daemon entry point, by the path that outlives an upgrade. */
  entry: string;
}

/**
 * The entry the next client starts, from the record a drain left. A client from
 * a newer install writes its own entry and starts that one, which is the rule a
 * hand-over follows. Any other client starts the recorded entry, because the
 * install that reconnects first must not decide what the machine runs. A record
 * whose entry is gone starts nothing, and the caller reports the path.
 */
export function startEntry(home: string, socketPath: string, own: OwnInstall, now: number = Date.now(), deps: { exists?: (file: string) => boolean } = {}): StartEntry {
  const record = readDrain(home);
  if (!record || path.resolve(record.socket) !== path.resolve(socketPath)) return { kind: 'own' };
  if (own.version && compareVersions(own.version, record.version) === 1) {
    writeDrain({ at: new Date(now).toISOString(), version: own.version, ...(BELLWETHER_BUILD_ID ? { build: BELLWETHER_BUILD_ID } : {}), entry: own.entry, socket: record.socket }, home);
    return { kind: 'own' };
  }
  if (!(deps.exists ?? fs.existsSync)(record.entry)) return { kind: 'missing', entry: record.entry };
  return { kind: 'recorded', entry: record.entry };
}

/**
 * Why no daemon started when the entry a drain recorded is gone, with the
 * command that starts the install that should run.
 */
export function missingDrainEntry(entry: string): string {
  return `no daemon was started: the drain recorded ${entry} as the entry this machine should run, and that file no longer exists. Run bellwether drain from the install that should run, then bellwether relay-bridge < /dev/null from it, and the next daemon comes from that install.`;
}

/** What doctor says about the record a drain left, and whether the entry it names is gone. */
export interface DrainNotice {
  missing: boolean;
  text: string;
}

export function drainNotice(record: DrainRecord, deps: { exists?: (file: string) => boolean } = {}): DrainNotice {
  const build = record.build ? `, build ${record.build}` : '';
  if (!(deps.exists ?? fs.existsSync)(record.entry)) {
    return {
      missing: true,
      text: `The entry a drain recorded on ${record.at}, ${record.entry}, no longer exists, so no client can start a daemon. Run bellwether drain from the install that should run, then bellwether relay-bridge < /dev/null from it`,
    };
  }
  return { missing: false, text: `The next start runs ${record.entry}, Bellwether ${record.version}${build}, as a drain recorded on ${record.at}` };
}

/**
 * What doctor says while a daemon answers about a record a drain left for its
 * socket whose entry is not the one that daemon started from (issue #431).
 * Either a start left the record behind, or a drain wrote it after a daemon it
 * could not stop, so the record decides a start nobody asked for. A record the
 * daemon does run, and a daemon whose lock names no entry, say nothing.
 */
export function drainLeftover(record: DrainRecord, runningEntry: string | undefined, deps: { exists?: (file: string) => boolean } = {}): string | undefined {
  if (!runningEntry || path.resolve(runningEntry) === path.resolve(record.entry)) return undefined;
  const build = record.build ? `, build ${record.build}` : '';
  const then = (deps.exists ?? fs.existsSync)(record.entry)
    ? 'the next start after this daemon stops runs the code the record names'
    : 'that file no longer exists, so the next start after this daemon stops starts nothing';
  return `a drain record from ${record.at} names ${record.entry}, Bellwether ${record.version}${build}, and the running daemon started from ${runningEntry}, so the record does not speak for it; ${then}. Run bellwether drain to record this install's entry, and the daemon that starts next removes the record`;
}
