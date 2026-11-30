// A temporary tree that outlives every process a case starts in it (issue #468).
//
// Node runs a case's `t.after` hooks in the order they were registered, and a
// case creates a fixture's tree before it starts the daemons and bridges that
// write inside it, so the hook that removes the tree can run first. A removal
// that trusts the order loses the race: the tree goes while a daemon still
// writes in it, and `rmSync` fails with ENOTEMPTY, or the writer recreates a
// directory behind the walk.
//
// So the removal waits for the writers it knows about instead of trusting the
// order. `tree()` registers the removal hook as soon as the fixture makes the
// root, and that hook stops each writer a fixture registered, stops every
// daemon under the root, removes the tree, and then leaves only once the tree
// has stayed gone for a quiet window with no daemon under it. A writer that
// appears late is caught by the next pass, and a tree that keeps coming back
// fails the case with the process that holds it named, rather than with an
// error from whichever directory the walk happened to be in.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { daemonsUnder, stopDaemonsUnder } from './daemons.ts';

/** How long the tree must stay gone, with no daemon under it, before the removal trusts it. */
export const QUIET_MS = 250;

/** How long a removal keeps trying before it reports what still writes under the tree. */
export const REMOVE_TIMEOUT_MS = 15_000;

/** What a case's context gives a fixture: a place to register a cleanup hook. */
export interface CleanupHooks {
  /** The method syntax keeps this compatible with a narrower `after` a fixture declares. */
  after(fn: () => void | Promise<void>): void;
}

export interface Tree {
  root: string;
  /**
   * A process that can write under the tree, stopped before the tree is
   * removed. Registering a stop the case also registers as its own `t.after`
   * hook is expected: both calls run, and the second is a no-op.
   */
  writer(stop: () => void | Promise<unknown>): void;
  /** Stop the writers, then remove the tree. Idempotent. */
  remove(): Promise<void>;
}

/**
 * Take charge of `root`: register its removal, and collect the stops of the
 * processes that write there. The removal runs after every cleanup hook the
 * case registers, because a stop registered later is what ends the writer: a
 * client that closes after the removal would reopen the daemon it talks to.
 */
export function tree(t: CleanupHooks, root: string): Tree {
  const writers: (() => void | Promise<unknown>)[] = [];
  const remove = async (): Promise<void> => {
    for (const stop of writers) await stop();
    await removeTree(root);
  };
  // Node appends a hook registered while another hook runs, so each
  // registration below is followed by a fresh removal, and only the newest
  // removal does the work. The one appended last has every other hook ahead.
  const register = t.after.bind(t);
  let appended = 0;
  let newest = 0;
  const append = (): void => {
    appended += 1;
    const mine = appended;
    newest = mine;
    register(async () => {
      if (mine !== newest) return;
      await remove();
    });
  };
  t.after = (fn) => {
    register(fn);
    append();
  };
  append();
  return { root, writer: (stop) => writers.push(stop), remove };
}

/**
 * Stop every Bellwether daemon under `root`, remove the tree, and wait until
 * it has stayed gone for `QUIET_MS` with no daemon under it. A writer that
 * creates something after the walk makes the next pass remove it too. When
 * the tree is still there after `timeoutMs`, the error names what remains and
 * the processes whose command line holds the root.
 */
export async function removeTree(root: string, options: { quietMs?: number; timeoutMs?: number } = {}): Promise<void> {
  const quietMs = options.quietMs ?? QUIET_MS;
  const deadline = Date.now() + (options.timeoutMs ?? REMOVE_TIMEOUT_MS);
  let failure: unknown;
  let past = false;
  for (;;) {
    await stopDaemonsUnder(root, root, { force: true });
    try {
      fs.rmSync(root, { recursive: true, force: true });
      failure = undefined;
    } catch (error) {
      failure = error;
    }
    // A daemon killed on this pass may be a moment short of gone, so a tree
    // that has run out of time gets one more quiet window before it is reported.
    if (await quiet(root, past ? Math.max(quietMs, 1_000) : quietMs)) return;
    if (past) {
      throw new Error(`the tree ${root} is still written after its ${String(options.timeoutMs ?? REMOVE_TIMEOUT_MS)}ms bound: ${describe(root, failure)}`);
    }
    if (Date.now() >= deadline) past = true;
    else await delay(20);
  }
}

/** Whether `root` stays gone, with no daemon under it, for `ms`. */
async function quiet(root: string, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fs.existsSync(root)) return false;
    await delay(10);
  }
  return !fs.existsSync(root) && daemonsUnder(root).length === 0;
}

/** What is left of a tree, and which processes hold its path, for a removal that ran out of time. */
function describe(root: string, failure: unknown): string {
  const left = fs.existsSync(root) ? `left behind: ${entries(root).join(', ')}` : 'the tree is gone';
  const holders = processesHolding(root);
  const reason = failure instanceof Error ? ` (${failure.message})` : '';
  return `${left}${reason}; processes that hold it: ${holders.length ? holders.join(' | ') : 'none'}`;
}

/** The entries of `root` two levels down, which is enough to name what a writer keeps recreating. */
function entries(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const full = `${dir}${name}`;
      found.push(full.slice(root.length + 1));
      if (depth > 1) {
        try {
          if (fs.statSync(full).isDirectory()) walk(`${full}/`, depth - 1);
        } catch {
          // A writer removed it between the listing and the stat.
        }
      }
    }
  };
  walk(`${root}/`, 2);
  return found.slice(0, 20);
}

/** The command lines that hold the tree's path, as `ps` shows them. */
function processesHolding(root: string): string[] {
  try {
    return execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' })
      .split('\n')
      .filter((line) => line.includes(root))
      .map((line) => line.trim())
      .slice(0, 10);
  } catch {
    return [];
  }
}
