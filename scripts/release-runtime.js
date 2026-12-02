// What the release script needs from the machine it starts on, and how it says
// so when one of the two is missing.
//
// This file is plain JavaScript, and it holds no TypeScript syntax, because the
// Node that fails the first check cannot load a `.ts` file at all: it refuses
// the import before any line of the release script runs (issue #585). The check
// therefore lives in `scripts/release-check.js`, which imports this module and
// only then imports `scripts/release.ts`. `release.ts` imports the same two
// refusals, so a caller that imports it is refused the same way.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

/** A release version, as `npm run release -- 0.1.26` names one. */
export const VERSION = /^\d+\.\d+\.\d+$/;

/**
 * The version the refusal prints in the command it suggests, or a placeholder
 * when the caller named none: the refusal runs before the version is read.
 */
export function targetIn(argv) {
  const version = argv.find((arg) => !arg.startsWith('-'));
  return version && VERSION.test(version) ? version : '<version>';
}

/**
 * The directories this machine keeps a Node that strips TypeScript types and
 * its `gh` in, ahead of the rest of PATH. The home comes from the caller, so a
 * reader on another machine sees that machine's own path and adapts it.
 */
export function prefixOn(home) {
  return `${path.join(home, '.local', 'bin')}:${path.join(home, '.local', 'node', 'bin')}:$PATH`;
}

/**
 * The refusal for a Node that cannot strip TypeScript types, or nothing when
 * it can. `typescript` is `process.features.typescript`: Node reports the
 * mode it strips in, and an older Node reports nothing at all. A version floor
 * would pass the build that failed the 0.1.26 release, which declared a
 * supported Node and still could not run this script (issue #585).
 */
export function typescriptRefusal({ node, typescript, home, target }) {
  if (typescript) return undefined;
  return `this Node (${node}) cannot strip TypeScript types, so the release script cannot load here, and nothing was changed. `
    + `Run \`PATH=${prefixOn(home)} npm run release -- ${target}\` instead, where Node 24 strips TypeScript types and gh is installed.`;
}

/**
 * The refusal for a PATH with no `gh` on it, or nothing when one is there. A
 * login shell has the directory; an ssh command that runs the release does
 * not, so the run stopped at its first `gh` call with `spawn gh ENOENT`
 * (issue #585).
 */
export function ghRefusal({ gh, home, target }) {
  if (gh) return undefined;
  return 'gh is not on PATH, so the release cannot open its pull request or read its checks, and nothing was changed. '
    + `Run \`PATH=${prefixOn(home)} npm run release -- ${target}\` instead, where gh is installed.`;
}

/** Where `command` is on `search`, or nothing when no directory there holds it. */
export function findOnPath(command, search = process.env.PATH ?? '') {
  for (const dir of search.split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, command);
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {
      // Not in this directory: either it is absent or it is not executable.
    }
  }
  return undefined;
}
