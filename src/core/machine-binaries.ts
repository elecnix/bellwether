// The programs the daemon runs besides herdr: gh for retirement's
// pull-request proof, git for the worktree proofs and ssh for the relay
// (issue #551). A daemon a service unit starts inherits that unit's short
// PATH, so a gh under ~/.local/bin or Homebrew is out of its sight, and
// retirement read the missing program as unmerged work. The lookup tries, in
// order:
//
//   1. The machine file's `binaries` entry, as {"binaries": {"gh": PATH}}.
//      A path that is not an executable file is an error, never a reason to
//      look elsewhere, because a person chose it. It is read at each call.
//   2. The service manager's PATH: the one a foreground `bellwether daemon`,
//      as a unit runs it, inherited. A daemon a client session started
//      detached skips this step, because that PATH is the session's, and two
//      sessions would give two answers.
//   3. The PATH of the user's login shell, read once at the daemon's start.
//   4. The usual install directories (`installCandidates` in binaries.ts).
//
// The daemon resolves all three at its start and keeps the full path of each
// program it found, so no later run depends on its own PATH. `bellwether
// doctor` prints what the daemon found and where, and warns by name for each
// program it found nowhere. `bellwether machine binary` writes step 1 through
// the machine file's one writer.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executables, installCandidates, pathCandidates } from './binaries.ts';
import { MACHINE_TOOLS, machineConfigPath, readMachineDocument, type MachineTool } from './machine-file.ts';

/** The programs this module finds, as the machine file lists them. */
export { MACHINE_TOOLS, type MachineTool } from './machine-file.ts';

export type ToolSource = 'machine file' | 'service PATH' | 'login shell' | 'install directory';

/**
 * Whether the PATH this process inherited is a service manager's. A unit runs
 * `bellwether daemon` in the foreground, and its PATH is the machine's own
 * setting. A client session starts the daemon detached, and its PATH belongs to
 * that session, so the lookup passes over it (issue #551).
 */
export interface LookupOptions {
  servicePath: boolean;
}
export type ToolLocation = { path: string; via: ToolSource } | { error: string };

const LOGIN_SHELL_MS = 5_000;
const MARKER = '__bellwether_path__';

function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The program the machine file names, or undefined when it names none. */
function named(name: MachineTool, env: NodeJS.ProcessEnv): { file: string; value: string } | undefined {
  const file = machineConfigPath(env);
  const binaries = readMachineDocument(file).doc?.['binaries'];
  if (typeof binaries !== 'object' || binaries === null || Array.isArray(binaries)) return undefined;
  const value = (binaries as Record<string, unknown>)[name];
  return typeof value === 'string' && value ? { file, value } : undefined;
}

/** The PATH the login shell sets up, or why there is none. A profile may print text, so the PATH is read from a marked line. */
function loginShellPath(shell: string, env: NodeJS.ProcessEnv): Promise<{ path: string } | { error: string }> {
  return new Promise((resolve) => {
    execFile(shell, ['-l', '-c', `printf '\\n${MARKER}%s\\n' "$PATH"`], { env, timeout: LOGIN_SHELL_MS, encoding: 'utf8' }, (error, stdout) => {
      const line = String(stdout).split('\n').find((entry) => entry.startsWith(MARKER));
      if (line !== undefined) return resolve({ path: line.slice(MARKER.length) });
      resolve({ error: error ? error.message : 'it printed no PATH' });
    });
  });
}

/** Find one program as the file header describes, reading the login shell's PATH when the first two steps miss. */
export async function locateTool(name: MachineTool, env: NodeJS.ProcessEnv = process.env, login?: Promise<{ path: string } | { error: string }>, options: LookupOptions = { servicePath: true }): Promise<ToolLocation> {
  const chosen = named(name, env);
  if (chosen) return isExecutableFile(chosen.value) ? { path: chosen.value, via: 'machine file' } : { error: `${chosen.file} names ${name} as ${chosen.value}, which is not an executable file` };
  const misses = [`the machine file ${machineConfigPath(env)} names none`];
  if (options.servicePath) {
    const inherited = executables(pathCandidates(name, env['PATH']))[0];
    if (inherited) return { path: inherited, via: 'service PATH' };
    misses.push(`the service manager's PATH (${env['PATH'] || 'empty'}) has none`);
  }
  const shell = env['SHELL'] || os.userInfo().shell || '';
  if (shell) {
    const read = await (login ?? loginShellPath(shell, env));
    if ('path' in read) {
      const fromLogin = executables(pathCandidates(name, read.path))[0];
      if (fromLogin) return { path: fromLogin, via: 'login shell' };
      misses.push(`the login shell ${shell} has none on its PATH (${read.path || 'empty'})`);
    } else {
      misses.push(`the login shell ${shell} did not print its PATH (${read.error})`);
    }
  } else {
    misses.push('no login shell is known, because SHELL is unset');
  }
  const installs = installCandidates(name, env);
  const installed = executables(installs)[0];
  if (installed) return { path: installed, via: 'install directory' };
  misses.push(installs.length ? `none of ${installs.map((file) => path.dirname(file)).join(', ')} holds it` : 'no install directory is searched, because BELLWETHER_HARNESS_DIRS is empty');
  return { error: `no ${name} found: ${misses.join('; ')}. Name it in the machine file as "binaries": {"${name}": "/path/to/${name}"}` };
}

/** What the daemon's start found, by program, as a full path. */
const pinned = new Map<MachineTool, string>();

/**
 * Find every program once, at the daemon's start, reading the login shell's
 * PATH at most once. Keeps the full path of each program it found, so a later
 * run reaches that file whatever PATH the run has. Returns every result, for
 * doctor.
 */
export async function resolveMachineBinaries(env: NodeJS.ProcessEnv = process.env, options: LookupOptions = { servicePath: true }): Promise<Record<MachineTool, ToolLocation>> {
  const shell = env['SHELL'] || os.userInfo().shell || '';
  let login: Promise<{ path: string } | { error: string }> | undefined;
  const once = (): Promise<{ path: string } | { error: string }> => (login ??= shell ? loginShellPath(shell, env) : Promise.resolve({ error: 'SHELL is unset' }));
  const found = {} as Record<MachineTool, ToolLocation>;
  for (const name of MACHINE_TOOLS) {
    const settled = named(name, env) || (options.servicePath && executables(pathCandidates(name, env['PATH']))[0]);
    const location = await locateTool(name, env, settled ? undefined : once(), options);
    found[name] = location;
    if ('path' in location && location.via !== 'machine file') pinned.set(name, location.path);
    else pinned.delete(name);
  }
  return found;
}

/** Forget what a start found, as a test between two daemons in one process needs. */
export function forgetMachineBinaries(): void {
  pinned.clear();
}

/**
 * The program to run: the machine file's path, read at each call, then what
 * the daemon's start pinned while it stays executable, else the bare name,
 * which the PATH of the run resolves.
 */
export function machineToolPath(name: MachineTool, env: NodeJS.ProcessEnv = process.env): string {
  const chosen = named(name, env);
  if (chosen) return chosen.value;
  const kept = pinned.get(name);
  return kept && isExecutableFile(kept) ? kept : name;
}

/** What each program does for the daemon, for a warning that says what a missing one costs. */
const PURPOSE: Record<MachineTool, string> = {
  gh: 'retirement cannot find a merged pull request, so it keeps each squash-merged worktree',
  git: 'retirement cannot prove any worktree safe, so it removes none',
  ssh: 'the daemon cannot reach another machine',
};

/**
 * Doctor's lines for the programs the running daemon found at its start, from
 * its lock: one ok line per program, and a warning with the cost and the fix
 * for each it found nowhere. A daemon from before 0.1.36 records none.
 */
export function binariesLines(found: Record<string, { path: string; via: string } | { error: string }> | undefined, daemonLive: boolean): string[] {
  if (!daemonLive) return [];
  if (!found) return ['info  binaries: the running daemon predates 0.1.36 and recorded no gh, git or ssh it found; the next daemon records them'];
  return MACHINE_TOOLS.map((name) => {
    const entry = found[name];
    if (!entry) return `info  binaries: the daemon recorded nothing for ${name}`;
    if ('path' in entry) return `ok    binaries: the daemon runs ${name} from ${entry.path}, found through its ${entry.via}`;
    return `warn  binaries: the daemon cannot run ${name}, so ${PURPOSE[name]}. ${entry.error}`;
  });
}
