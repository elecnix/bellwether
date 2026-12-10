// Where an adapter says what it did. An adapter runs inside its session's own
// process, so standard error there is not a log stream: in a pi session it is
// the terminal the interface draws on, and a line printed to it lands over the
// screen (issue #634). Each adapter appends its lines to the home's
// adapter.log instead, which `bellwether doctor` reports beside the daemon's
// own logs and the prune rotates at 1 MiB.
//
// A message a person has to read does not come here. The extension delivers
// that one through the session, the path that never touches the terminal. This
// file takes what a person reads only to diagnose a session afterwards.
import fs from 'node:fs';
import path from 'node:path';
import { bellwetherHome } from '../core/paths.ts';

/** The file an adapter's lines go to, beside the daemon's own logs. */
export function adapterLogPath(home = bellwetherHome()): string {
  return path.join(home, 'adapter.log');
}

/**
 * The variable that also sends each line to standard error, which is what a
 * person wants when debugging an adapter at a terminal of its own. A session
 * never sets it, because there standard error is the interface.
 */
export const ADAPTER_DEBUG_VARIABLE = 'BELLWETHER_ADAPTER_DEBUG';

export interface AdapterLogOptions {
  /** The adapter that writes the lines, such as the harness it serves. */
  adapter: string;
  /** The session the adapter serves, once its harness has named one. */
  session?: string;
  /** The home whose adapter.log takes the lines. Defaults to the environment's. */
  home?: string;
  /** Mirror each line to standard error. Defaults to the debug variable. */
  mirror?: boolean;
}

/** One line as adapter.log keeps it, so a line can be read back as a record. */
export interface AdapterLogLine {
  at: string;
  adapter: string;
  pid: number;
  session?: string;
  message: string;
}

/**
 * A line per message, appended to the home's adapter.log with mode 0600. A
 * write that fails is dropped: an adapter's diagnosis never outranks the
 * session it serves, so nothing here throws into it.
 */
export function adapterLog(options: AdapterLogOptions): (message: string) => void {
  const file = adapterLogPath(options.home);
  const mirror = options.mirror ?? process.env[ADAPTER_DEBUG_VARIABLE] === '1';
  // The first line may come before any daemon made the home, so it makes the
  // directory. After a line landed, a home that is gone stays gone: a person
  // or a test removed it, and only a daemon makes one (issue #728).
  let wrote = false;
  return (message: string): void => {
    const line: AdapterLogLine = {
      at: new Date().toISOString(),
      adapter: options.adapter,
      pid: process.pid,
      ...(options.session ? { session: options.session } : {}),
      message,
    };
    try {
      if (!wrote) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
      wrote = true;
    } catch {
      // The home may be gone, read-only or full. An adapter that cannot write
      // its diagnosis still serves its session, which is the whole point.
    }
    if (mirror) console.error('[bellwether]', message);
  };
}
