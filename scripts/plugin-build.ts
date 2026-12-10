// The tree a Claude Code plugin install runs (issue #606).
//
// A marketplace install copies the repository into Claude Code's plugin cache
// and installs nothing beside it, so the plugin's server cannot load a package
// from node_modules. This bundles each entry point the plugin starts, with its
// dependencies inlined, under plugin/dist/, and the plugin's manifest names
// one of those files. Main does not track the tree (issue #734): a release
// builds it and publishes it to the plugin branch, through
// scripts/plugin-branch.ts, and `npm run plugin:build` writes it into a
// checkout for anyone who wants to try the plugin from there.
//
// scripts/bundle.ts names the entries, and `npm run build` writes the same
// bundles into the npm package's dist/ (issue #712).
import path from 'node:path';
import { BUNDLED_ENTRIES, bundleEntries } from './bundle.ts';
import { runsAsScript } from './entry.ts';

const root = path.resolve(import.meta.dirname, '..');

/** Every file a build writes under the tree's dist/, as paths relative to it. */
export const PLUGIN_FILES: readonly string[] = BUNDLED_ENTRIES.map(({ out }) => `${out}.js`);

/** The directory the tree is written to: `plugin` beside the sources, unless `--out` names another. */
function outputDirectory(argv: readonly string[]): string {
  const at = argv.indexOf('--out');
  if (at < 0) return path.join(root, 'plugin');
  const value = argv[at + 1];
  if (!value) throw new Error('--out needs a directory');
  return path.resolve(value);
}

/**
 * Write the plugin's tree. Every bundle carries its own dependencies, so the
 * server starts from a copy of the repository with nothing installed in it.
 */
export async function buildPluginTree(out: string): Promise<void> {
  await bundleEntries(path.join(out, 'dist'));
}

if (runsAsScript(import.meta.url)) {
  const out = outputDirectory(process.argv.slice(2));
  await buildPluginTree(out);
  process.stderr.write(`built the plugin tree in ${path.relative(root, out) || out}\n`);
}
