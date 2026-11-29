// The process that started a daemon, as it describes itself to the daemon
// through the environment: the pid, the working directory and the program, and
// for a session its harness and session id. The daemon's lock keeps it, so
// `bellwether doctor` can name the session that keeps starting an old daemon
// (issue #131). It rides the environment rather than the command line, which
// `ps` shows to every user of the machine, and the daemon reads it once and
// leaves it out of the environment its children inherit.
import path from 'node:path';
import type { DaemonStarter } from './lock.ts';

/** The variable the description rides in. */
export const STARTER_VARIABLE = 'BELLWETHER_DAEMON_STARTER';

/**
 * The process that is about to start a daemon, as the lock records it. A
 * session's adapter gives its harness and session; a Bellwether command gives
 * the phase it runs, such as `bellwether relay-bridge`.
 */
export interface StarterDescription {
  /** The program, or the phase of it. */
  command: string;
  harness?: string;
  session?: string;
}

/**
 * The caller's own description, read from its command line: `bellwether
 * relay-bridge` for the command, and the program's name otherwise. A session
 * passes its harness and session over it.
 */
export function describeSelf(described: StarterDescription = { command: programName(process.argv) }): DaemonStarter {
  const command = described.command;
  return { pid: process.pid, ppid: process.ppid, cwd: process.cwd(), command, ...(described.harness ? { harness: described.harness } : {}), ...(described.session ? { session: described.session } : {}) };
}

/** The program in a command line, with a Bellwether subcommand when it has one. */
function programName(argv: readonly string[]): string {
  const script = argv[1];
  const name = script ? path.basename(script) : 'node';
  const sub = argv[2] && !argv[2].startsWith('-') ? argv[2] : undefined;
  const bellwether = name === 'bellwether' || name === 'bellwether.js' || (script ?? '').endsWith('/bin/bellwether');
  if (bellwether) return sub ? `bellwether ${sub}` : 'bellwether';
  return sub === undefined ? name : `${name} ${sub}`;
}

/** The starter a daemon's environment describes, and the environment without it. */
export function takeStarter(env: NodeJS.ProcessEnv): { starter?: DaemonStarter; env: NodeJS.ProcessEnv } {
  const next: NodeJS.ProcessEnv = { ...env };
  const raw = next[STARTER_VARIABLE];
  delete next[STARTER_VARIABLE];
  if (!raw) return { env: next };
  try {
    const parsed = JSON.parse(raw) as Partial<DaemonStarter>;
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return { env: next };
    if (typeof parsed.cwd !== 'string' || typeof parsed.command !== 'string') return { env: next };
    return {
      env: next,
      starter: {
        pid: parsed.pid,
        cwd: parsed.cwd,
        command: parsed.command,
        ...(typeof parsed.ppid === 'number' && Number.isInteger(parsed.ppid) ? { ppid: parsed.ppid } : {}),
        ...(typeof parsed.harness === 'string' && parsed.harness ? { harness: parsed.harness } : {}),
        ...(typeof parsed.session === 'string' && parsed.session ? { session: parsed.session } : {}),
      },
    };
  } catch {
    return { env: next };
  }
}
