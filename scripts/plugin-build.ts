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
// The bundle keeps the layout that src/core/layout.ts reads: the daemon at
// dist/daemon/main.js, the channel at dist/integrations/claude/channel.js, and
// the command at dist/cli.js.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { runsAsScript } from './entry.ts';

const root = path.resolve(import.meta.dirname, '..');

/** Each entry point the plugin starts, and where it sits in the install's layout. */
const ENTRIES: readonly { source: string; out: string }[] = [
  { source: 'src/cli.ts', out: 'cli' },
  { source: 'src/daemon/main.ts', out: 'daemon/main' },
  { source: 'src/integrations/claude/channel.ts', out: 'integrations/claude/channel' },
  { source: 'src/integrations/claude/stand-down.ts', out: 'integrations/claude/stand-down' },
  { source: 'src/integrations/pi/extension.ts', out: 'integrations/pi/extension' },
  { source: 'src/workflows/runner.ts', out: 'workflows/runner' },
];

/** Every file a build writes under the tree's dist/, as paths relative to it. */
export const PLUGIN_FILES: readonly string[] = ENTRIES.map(({ out }) => `${out}.js`);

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
  const dist = path.join(out, 'dist');
  fs.rmSync(dist, { recursive: true, force: true });
  await build({
    absWorkingDir: root,
    entryPoints: ENTRIES.map(({ source, out: role }) => ({ in: source, out: role })),
    outdir: dist,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22.18',
    // A plugin copy is read by a person diagnosing a session, so the names survive the minifier.
    minify: true,
    keepNames: true,
    legalComments: 'none',
    logLevel: 'warning',
  });
}

if (runsAsScript(import.meta.url)) {
  const out = outputDirectory(process.argv.slice(2));
  await buildPluginTree(out);
  process.stderr.write(`built the plugin tree in ${path.relative(root, out) || out}\n`);
}
