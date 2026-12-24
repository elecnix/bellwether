// The session id a spawn chooses before the launch. Without one, the record
// learns the session from a look at the pane after the start, and that look can
// come before herdr names a session, or find another agent that a person
// started in the same shell. A harness entry with `session.launchId` takes an
// id on its launch line, so the spawn writes the id on the record first.
//
// A harness from before the flag exits on it, so a spawn passes the flag only
// after the copy this process finds listed it in `--help`, which starts no
// session and asks no model. No clear answer is not a yes, and the spawn then
// observes the session, as it does when:
//
//   - the caller's own arguments may choose a session;
//   - a route's launcher picks the copy of the harness that runs;
//   - the child runs on another machine, whose harness this one cannot ask.
//
// The tab's shell can still run another copy than the one that answered. That
// copy exits on the unknown option, and the spawn starts it once more without
// the flag (`exitedOnFlag`). So the check needs to be right most of the time,
// not every time, and only a yes is kept, under the file's identity on disk.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { flagName } from './args.ts';
import { executables, installCandidates, pathCandidates } from './binaries.ts';
import type { HarnessEntry, LaunchId } from './harnesses/types.ts';
import type { HerdrClient } from './herdr-client.ts';
import { LOCAL_HOST } from './machine.ts';
import { processInfoOf } from './start-check.ts';

/** The harness to ask in place of the one found, as a path. An empty value names none, which is how a test keeps the machine's own harness out. */
export const LAUNCH_ID_BINARY_ENV = 'BELLWETHER_LAUNCH_ID_BINARY';

/** How long the harness may take to print its help. */
const HELP_MS = 5_000;

/** The id a spawn chose, or why it chose none. */
export type LaunchSession = { id: string } | { observed: string };

/** The flag among the caller's arguments that names or chooses a session, or undefined. */
export function sessionFlagIn(spec: Pick<LaunchId, 'flag' | 'rivals'>, args: readonly string[] | undefined): string | undefined {
  const flags = [spec.flag, ...spec.rivals];
  const short = flags.filter((flag) => /^-[A-Za-z]$/.test(flag)).map((flag) => flag[1] as string);
  for (const token of args ?? []) {
    if (token === '--') return undefined;
    const name = flagName(token);
    if (name === undefined) continue;
    if (flags.includes(name)) return name;
    // Short flags can share one word, as in -pc. A value joined to its flag can
    // look the same, and then the child is only observed.
    if (/^-[A-Za-z]{2,}/.test(token) && short.some((letter) => token.includes(letter))) return token;
  }
  return undefined;
}

/** What `--help` printed, or undefined when it failed or ran out of time. A process that keeps the output open does not extend the wait. */
function helpOf(file: string, timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = execFile(file, ['--help'], { encoding: 'utf8' }, (error, stdout) => {
      clearTimeout(timer);
      resolve(error ? undefined : stdout);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(undefined);
    }, timeoutMs);
    child.stdin?.end();
  });
}

/** The files that said yes, by path and identity on disk, so an updated file is asked again. */
const yes = new Set<string>();

/** Why a start here cannot be given an id, or undefined when the harness this process finds lists the flag. */
export async function flagGap(entry: Pick<HarnessEntry, 'kind' | 'label'>, spec: LaunchId, env: NodeJS.ProcessEnv = process.env, timeoutMs = HELP_MS): Promise<string | undefined> {
  const named = env[LAUNCH_ID_BINARY_ENV];
  const file = executables(named === undefined ? [...pathCandidates(entry.kind, env['PATH']), ...installCandidates(entry.kind, env)] : [named])[0];
  if (!file) return `Bellwether found no ${entry.kind} to ask whether it takes ${spec.flag}`;
  const real = fs.realpathSync(file);
  const { dev, ino, size, mtimeMs, ctimeMs } = fs.statSync(real);
  const key = [real, dev, ino, size, mtimeMs, ctimeMs].join('\n');
  if (yes.has(key)) return undefined;
  const help = await helpOf(file, timeoutMs);
  if (help === undefined || !new RegExp(`^\\s+${spec.flag} `, 'm').test(help)) return `${file} did not list ${spec.flag} in its help`;
  yes.add(key);
  return undefined;
}

/** Choose the session id of a new child, or say why the spawn observes it. Undefined for a harness whose entry takes no id this way. */
export async function chooseLaunchSession(entry: HarnessEntry, start: { host: string; routed: boolean; args?: readonly string[] }): Promise<LaunchSession | undefined> {
  const spec = launchIdOf(entry);
  if (!spec) return undefined;
  const given = sessionFlagIn(spec, start.args);
  if (given) return { observed: `its args carry ${given}, which can choose the session` };
  if (start.host !== LOCAL_HOST) return { observed: `it runs the ${entry.label} on machine ${start.host}, which this machine cannot ask whether it takes ${spec.flag}` };
  if (start.routed) return { observed: `its route's launcher picks the ${entry.label} it starts, so Bellwether cannot tell whether that one takes ${spec.flag}` };
  const gap = await flagGap(entry, spec);
  return gap ? { observed: gap } : { id: spec.mint() };
}

export function launchIdOf(entry: Pick<HarnessEntry, 'session'>): LaunchId | undefined {
  return entry.session.from === 'herdr' ? entry.session.launchId : undefined;
}

/**
 * Whether the harness in a pane exited because it does not know the flag: the
 * shell has the foreground back, so nothing runs there, and the screen shows
 * the harness's own line about that option. Any other exit, and any answer
 * herdr does not give, is a no.
 */
export async function exitedOnFlag(client: HerdrClient, paneId: string, unknown: RegExp, signal?: AbortSignal): Promise<boolean> {
  const info = processInfoOf(await client.request('pane.process_info', { pane_id: paneId }, { signal }).catch(() => undefined));
  if (!info || info.foregroundGroup !== info.shellPid) return false;
  // TODO(api): herdr reports no exit status or output for a program that ends
  // in a pane whose shell stays, so the line comes off the screen. An exit
  // event with the program's last output would retire this read.
  const screen = await client.paneRead({ paneId, source: 'visible', lines: 40 }, signal).catch(() => undefined);
  return screen !== undefined && unknown.test(screen.plain);
}

/** What the spawn's reply says of a session the spawn did not choose. */
export function observedNote(name: string, why: string, session: string | undefined): string {
  const seen = session === undefined ? 'and herdr had named none when the spawn returned' : `and herdr named session ${session}`;
  return `${name}'s session id was observed after the launch, not chosen before it, ${seen}: ${why}.`;
}
