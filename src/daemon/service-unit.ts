// The service manager job that runs a daemon, for the daemon a client did not
// start. A lock records the starter a client describes, and a systemd user unit
// or a launchd job runs the daemon entry directly instead, so such a lock names
// no client and `bellwether doctor` had no way to say what starts the daemon
// again (issue #505). Doctor asks the service manager the machine has, matching
// the lock's pid against the job's main process, and so does a daemon that finds
// the home already served, which names the unit that started it (issue #556).
// The check reads only, and neither caller runs it on a daemon's hot path.
import { execFile } from 'node:child_process';

/** The service manager that runs a daemon, and the job it names. */
export interface ServiceJob {
  manager: 'systemd' | 'launchd';
  /**
   * The systemd unit, such as `bellwether-daemon.service`, or the launchd job
   * with its domain, such as `gui/501/com.example.bellwether`.
   */
  name: string;
}

/** Runs a command and resolves its standard output, or undefined when it cannot run. */
export type CommandRunner = (file: string, args: readonly string[]) => Promise<string | undefined>;

/** A runner that gives each command its own deadline, and answers nothing when it cannot run. */
export function commandRunner(timeoutMs = 5_000): CommandRunner {
  return (file, args) =>
    new Promise((resolve) => {
      execFile(file, [...args], { timeout: timeoutMs, encoding: 'utf8' }, (error, stdout) => resolve(error ? undefined : String(stdout)));
    });
}

/**
 * The service manager job whose main process is this pid, if a machine runs one
 * on it. Nothing is asked of a pid the kernel owns or one that cannot be a
 * daemon, and the answer is undefined when the machine has no service manager
 * that names the pid, which leaves doctor's line as it was.
 */
export async function serviceJobOf(pid: number, options: { platform?: NodeJS.Platform; exec?: CommandRunner; uid?: number; timeoutMs?: number } = {}): Promise<ServiceJob | undefined> {
  if (!Number.isInteger(pid) || pid <= 1) return undefined;
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? commandRunner(options.timeoutMs);
  // The machine's own manager is asked first, and the other only when the first
  // doesn't name the pid: a machine can run either, the platform says which one
  // to trust first, and a manager that is absent answers nothing at all.
  const managers = platform === 'darwin' ? ['launchd', 'systemd'] as const : ['systemd', 'launchd'] as const;
  for (const manager of managers) {
    const job = manager === 'systemd' ? await systemdJob(pid, exec) : await launchdJob(pid, options.uid ?? process.getuid?.() ?? 0, exec);
    if (job) return job;
  }
  return undefined;
}

/**
 * The systemd user service whose main process is this pid. The machine's user
 * services are listed first, because `systemctl show` with no unit named prints
 * nothing on some versions, and one `show` over every listed unit then gives
 * each one's main process. The unit's name needs to say nothing about
 * Bellwether: the pid the manager reports is the proof, and a unit an operator
 * named another way runs the daemon just the same.
 */
async function systemdJob(pid: number, exec: CommandRunner): Promise<ServiceJob | undefined> {
  const listed = await exec('systemctl', ['--user', 'list-units', '--type=service', '--all', '--no-legend', '--plain', '--full', '--no-pager']);
  if (!listed) return undefined;
  const units = listed
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0] ?? '')
    .filter((unit) => unit.endsWith('.service'));
  if (!units.length) return undefined;
  const shown = await exec('systemctl', ['--user', 'show', ...units, '-p', 'Id', '-p', 'MainPID']);
  if (!shown) return undefined;
  for (const block of shown.split(/\n[ \t]*\n/)) {
    const unit = /^Id=(.+)$/m.exec(block)?.[1]?.trim();
    const main = Number.parseInt(/^MainPID=(\d+)$/m.exec(block)?.[1] ?? '', 10);
    if (unit && main === pid) return { manager: 'systemd', name: unit };
  }
  return undefined;
}

/**
 * The launchd job whose program is the Bellwether daemon and whose process is
 * this pid. `launchctl list` gives the pid and the label; `launchctl print`
 * gives the program and its arguments, which is where the daemon shows, since
 * an operator names a job's label for themselves.
 */
async function launchdJob(pid: number, uid: number, exec: CommandRunner): Promise<ServiceJob | undefined> {
  const listing = await exec('launchctl', ['list']);
  if (!listing) return undefined;
  for (const line of listing.split('\n')) {
    const [raw, , label] = line.split('\t');
    if (Number.parseInt(raw ?? '', 10) !== pid || !label?.trim()) continue;
    const name = `gui/${uid}/${label.trim()}`;
    const printed = await exec('launchctl', ['print', name]);
    if (printed && namesBellwetherDaemon(printed)) return { manager: 'launchd', name };
  }
  return undefined;
}

/**
 * Whether a `launchctl print` answer runs the Bellwether daemon: its `program`
 * line, or the arguments it starts with, names Bellwether.
 */
function namesBellwetherDaemon(printed: string): boolean {
  const program = /^[ \t]*program = (.*)$/im.exec(printed)?.[1] ?? '';
  const args = /^[ \t]*arguments = \{([^}]*)\}/im.exec(printed)?.[1] ?? '';
  return /bellwether/i.test(program) || /bellwether/i.test(args);
}
