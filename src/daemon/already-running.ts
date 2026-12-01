// A daemon that finds its home already served (issue #556). A session's adapter
// starts the daemon on every machine here, so a systemd user unit or a launchd
// job that runs the daemon entry finds the lock held as the normal case, not as
// an error. It used to exit with status 1 and write its reason only to
// daemon.log, so a unit with `Restart=on-failure` started it again every two
// seconds and the journal never named the process that already served the
// machine. The line below is the one a person reads instead: it names the
// holder by pid, version and entry, says which unit started this process, and
// says that this process leaves the holder running.
import fs from 'node:fs';
import { daemonLogPath, writeDaemonLog } from '../core/daemon-record.ts';
import { lockPath, type LockRecord } from './lock.ts';
import { serviceJobOf, type ServiceJob } from './service-unit.ts';

/** The version lock records began naming, so a lock without one is older than it. */
const FIRST_VERSIONED_LOCK = '0.1.5';

/**
 * The refusal a daemon makes when another one already serves its home. It is
 * not an error a caller repairs: the holder serves every session, so the
 * process that found it exits with status 0 and says so.
 */
export class DaemonRunning extends Error {
  /** The socket the daemon would have listened on. */
  readonly socketPath: string;
  /** The home whose lock was held, where the log keeps the line. */
  readonly home: string;
  /** The holder the lock names, or undefined when a daemon answers and no lock names it. */
  readonly holder: LockRecord | undefined;

  constructor(socketPath: string, home: string, holder: LockRecord | undefined) {
    super(holder ? `a daemon with pid ${holder.pid} holds this home` : `a daemon already listens on ${socketPath}`);
    this.name = 'DaemonRunning';
    this.socketPath = socketPath;
    this.home = home;
    this.holder = holder;
  }
}

/** The holder as a person names it: its version, its pid and the entry point it runs. */
function describeHolder(holder: LockRecord, socketPath: string, home: string): string {
  const version = holder.version ? `Bellwether ${holder.version}` : `Bellwether from a release before ${FIRST_VERSIONED_LOCK}`;
  const entry = holder.entry ? ` from ${holder.entry}` : '';
  return `${version} (pid ${holder.pid})${entry} holding this home at ${lockPath(home)}`;
}

/**
 * The one line a daemon that found its home served writes. Its reader is a
 * person in front of a journal or a log: it names the holder, the unit that
 * started this process where one did, and the fact that this process leaves the
 * holder running, so the exit is success rather than a start that failed.
 */
export function alreadyRunningLine(error: DaemonRunning, job?: ServiceJob): string {
  const subject = job ? `${job.name} started this daemon, which` : 'this daemon';
  const found = error.holder ? `found ${describeHolder(error.holder, error.socketPath, error.home)}` : `found a daemon answering on ${error.socketPath}, which no lock names at ${lockPath(error.home)}`;
  return `${subject} ${found} and exits with status 0, leaving the holder running`;
}

/**
 * Write that line where its reader is. A daemon a service manager started has
 * the journal as its stderr, so the line goes there. Every daemon also keeps it
 * in daemon.log, because a person debugging a start reads that file. A daemon a
 * client started has that same file as its stderr, so the line is written once
 * and never twice.
 */
export async function reportAlreadyRunning(error: DaemonRunning, options: { timeoutMs?: number } = {}): Promise<string> {
  const job = await serviceJobOf(process.pid, { ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
  const line = alreadyRunningLine(error, job);
  writeDaemonLog(line, error.home);
  if (!stderrIs(error.home)) process.stderr.write(`[bellwether-daemon] ${line}\n`);
  return line;
}

/**
 * Whether this process's standard error is the home's daemon.log, which a
 * client's spawn makes it. A daemon a service manager starts has a pipe there,
 * and the journal reads it.
 */
function stderrIs(home: string): boolean {
  try {
    const out = fs.fstatSync(2);
    const log = fs.statSync(daemonLogPath(home));
    return out.dev === log.dev && out.ino === log.ino;
  } catch {
    return false;
  }
}
