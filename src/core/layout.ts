// The install's layout: where running code finds the files it starts (issue
// #606).
//
// A module's own directory says where it sits, under src/ from a checkout or
// under dist/ from a build, so a path relative to the module names the right
// file from either. A bundled entry breaks that rule: the bundler copies every
// module into the entry's own file, so a module's directory becomes the
// entry's, and a path relative to it names the wrong place. The install's
// layout does not move, so every entry point is resolved from here instead.
//
// The first ancestor directory named src or dist is this install's code
// directory, and the extension it carries follows from that name. The package
// directory is the nearest directory above the code whose package.json names
// Bellwether.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The name the package's manifest carries, which is how the install finds its own root. */
export const PACKAGE_NAME = '@elecnix/bellwether';

const CODE_DIRECTORIES = new Set(['src', 'dist']);

/** The nearest ancestor of `file`, itself included, named src or dist. */
function codeDirectoryOf(file: string): string | undefined {
  let dir = path.dirname(file);
  for (;;) {
    if (CODE_DIRECTORIES.has(path.basename(dir))) return dir;
    const above = path.dirname(dir);
    if (above === dir) return undefined;
    dir = above;
  }
}

const here = fileURLToPath(import.meta.url);
const code = codeDirectoryOf(here) ?? path.dirname(here);

/** The directory this install's code sits in: src/ from a checkout, dist/ from a build. */
export const CODE_DIR = code;

/** The extension this install's entry points carry: .ts from the sources, .js from a build. */
export const CODE_EXTENSION = path.basename(code) === 'src' ? '.ts' : '.js';

/** The nearest ancestor of `root`, itself included, whose package.json names Bellwether. */
export function packageDirectoryAbove(root: string): string | undefined {
  let dir = path.resolve(root);
  for (;;) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: string };
      if (manifest.name === PACKAGE_NAME) return dir;
    } catch {
      // No manifest here, or one that will not parse: keep walking up.
    }
    const above = path.dirname(dir);
    if (above === dir) return undefined;
    dir = above;
  }
}

/** The install directory that holds the code: the package root, or the directory above the code. */
export const PACKAGE_DIR = packageDirectoryAbove(code) ?? path.dirname(code);

/**
 * An entry point of this install, named without its extension as `core/layout`
 * names it, such as `daemon/main` or `integrations/claude/channel`.
 */
export function entryFile(name: string): string {
  return path.join(code, ...name.split('/')) + CODE_EXTENSION;
}

/** A directory the package holds beside its code, such as its `plugins/`. */
export function installDirectory(name: string): string {
  return path.join(PACKAGE_DIR, name);
}
