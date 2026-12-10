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
//   2. The PATH this process inherited. A program found there stays a bare
//      name, so the PATH of each run decides, as it did before.
//   3. The PATH of the user's login shell, read once at the daemon's start.
//   4. The usual install directories (`installCandidates` in binaries.ts).
//
// The daemon resolves all three at its start, and pins a program that only
// steps 3 or 4 found. `bellwether doctor` prints what the daemon found, and
// warns by name for each program it found nowhere.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executables, installCandidates, pathCandidates } from './binaries.ts';
import { machineConfigPath, readMachineDocument } from './machine-file.ts';

/** The programs this module finds. */
export const MACHINE_TOOLS = ['gh', 'git', 'ssh'] as const;
export type MachineTool = (typeof MACHINE_TOOLS)[number];

export type ToolSource = 'machine file' | 'PATH' | 'login shell' | 'install directory';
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
export async function locateTool(name: MachineTool, env: NodeJS.ProcessEnv = process.env, login?: Promise<{ path: string } | { error: string }>): Promise<ToolLocation> {
  const chosen = named(name, env);
  if (chosen) return isExecutableFile(chosen.value) ? { path: chosen.value, via: 'machine file' } : { error: `${chosen.file} names ${name} as ${chosen.value}, which is not an executable file` };
  const inherited = executables(pathCandidates(name, env['PATH']))[0];
  if (inherited) return { path: inherited, via: 'PATH' };
  const misses = [`the machine file ${machineConfigPath(env)} names none`, `the PATH this process inherited (${env['PATH'] || 'empty'}) has none`];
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

/** What the daemon's start found, by program: only a file it found off the inherited PATH. */
const pinned = new Map<MachineTool, string>();

/**
 * Find every program once, at the daemon's start, reading the login shell's
 * PATH at most once. Keeps each program found off the inherited PATH, so a
 * later run reaches it. Returns every result, for doctor.
 */
export async function resolveMachineBinaries(env: NodeJS.ProcessEnv = process.env): Promise<Record<MachineTool, ToolLocation>> {
  const shell = env['SHELL'] || os.userInfo().shell || '';
  let login: Promise<{ path: string } | { error: string }> | undefined;
  const once = (): Promise<{ path: string } | { error: string }> => (login ??= shell ? loginShellPath(shell, env) : Promise.resolve({ error: 'SHELL is unset' }));
  const found = {} as Record<MachineTool, ToolLocation>;
  for (const name of MACHINE_TOOLS) {
    const location = await locateTool(name, env, named(name, env) || executables(pathCandidates(name, env['PATH']))[0] ? undefined : once());
    found[name] = location;
    if ('path' in location && (location.via === 'login shell' || location.via === 'install directory')) pinned.set(name, location.path);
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
export function toolPath(name: MachineTool, env: NodeJS.ProcessEnv = process.env): string {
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
