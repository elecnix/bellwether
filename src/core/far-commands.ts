// The bellwether commands a parent's daemon runs on another machine over SSH,
// and their arguments, each with the first release that took it. A far end
// that refuses one of these is older than that release, so the error can name
// the release instead of saying "upgrade" to a machine that may already run
// the latest published one.
//
// Each entry was found with `git log -S` on the command's parser in
// src/cli.ts and checked against the release commits with
// `git merge-base --is-ancestor`, as src/daemon/features.ts does for the
// daemon's operations.

export interface FarCommand {
  /** The command word, as `bellwether <command>` takes it. */
  command: string;
  /** An argument of the command, with its dashes, when the entry is for the argument alone. */
  argument?: string;
  /** The first release that took it. */
  version: string;
}

export const FAR_COMMANDS: readonly FarCommand[] = [
  // 0.1.4 carried the relay's first form: the child's machine records the child.
  { command: 'relay-register', version: '0.1.4' },
  // After 0.1.4: the brief travels on standard input, and the parent's daemon dials out.
  { command: 'relay-register', argument: '--brief-stdin', version: '0.1.5' },
  // A spawn or a resume lets the machine that runs the child decide its
  // channels from its own list and its own installs (issue #574).
  { command: 'relay-register', argument: '--channels', version: '0.1.27' },
  { command: 'relay-cleanup', version: '0.1.5' },
  // A parent's daemon asks which herdr session the machine file records, and bridges to it (issue #504).
  { command: 'machine', argument: '--print', version: '0.1.36' },
  { command: 'relay-bridge', version: '0.1.5' },
  // A parent asks the machine that will run a child what its routes file says (issue #344).
  { command: 'relay-route', version: '0.1.13' },
  // A parent that claims a directory for a child asks that machine whether it is a main worktree there (issue #902).
  { command: 'relay-worktree', version: '0.1.48' },
  ...['move-probe', 'move-export', 'move-import', 'move-discard', 'move-commit'].map((command) => ({ command, version: '0.1.5' })),
  // A parent session crosses to another machine: the destination writes and verifies the list, takes the tree, tells each child machine, and undoes a crossing it will not finish (issues #235, #383).
  ...['crossing-copy', 'crossing-take', 'crossing-tell', 'crossing-reach', 'crossing-state', 'crossing-abandon'].map((command) => ({ command, version: '0.1.15' })),
];

/** The entry for a command, or for one of its arguments. */
export function farCommand(command: string, argument?: string): FarCommand | undefined {
  return FAR_COMMANDS.find((entry) => entry.command === command && entry.argument === argument);
}

/** Compare two dotted versions numerically: negative when `a` is older. */
export function compareVersions(a: string, b: string): number {
  const left = a.split(/[.-]/).map((part) => Number.parseInt(part, 10));
  const right = b.split(/[.-]/).map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (Number.isFinite(left[index]) ? left[index]! : 0) - (Number.isFinite(right[index]) ? right[index]! : 0);
    if (difference) return difference;
  }
  return 0;
}
