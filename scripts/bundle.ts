// The bundled entry points, which both installs run (issues #606 and #712).
//
// Each entry carries its dependencies inside its own file. A Claude Code
// marketplace install copies the repository and installs nothing, so the
// plugin's server cannot load a package from node_modules. An npm install could,
// but a server that loads one file per module pays for each, in every session:
// the channel's start took 630 ms of CPU from the per-module build and 290 ms
// from the bundle. So `npm run build` writes the same bundles into dist/ that
// `npm run plugin:build` writes into plugin/dist/.
//
// The bundles keep the layout that src/core/layout.ts reads: the daemon at
// dist/daemon/main.js, the channel at dist/integrations/claude/channel.js, and
// the command at dist/cli.js.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

/** Each entry point an install starts, and where it sits in the install's layout. */
export const BUNDLED_ENTRIES: readonly { source: string; out: string }[] = [
  { source: 'src/cli.ts', out: 'cli' },
  { source: 'src/daemon/main.ts', out: 'daemon/main' },
  { source: 'src/integrations/claude/channel.ts', out: 'integrations/claude/channel' },
  { source: 'src/integrations/claude/stand-down.ts', out: 'integrations/claude/stand-down' },
  { source: 'src/integrations/pi/extension.ts', out: 'integrations/pi/extension' },
  { source: 'src/workflows/runner.ts', out: 'workflows/runner' },
];

/** Write every entry's bundle under `dist`, after removing what was there. */
export async function bundleEntries(dist: string): Promise<void> {
  fs.rmSync(dist, { recursive: true, force: true });
  await build({
    absWorkingDir: root,
    entryPoints: BUNDLED_ENTRIES.map(({ source, out }) => ({ in: source, out })),
    outdir: dist,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22.18',
    // An installed copy is read by a person diagnosing a session, so identifiers
    // keep their names. `keepNames` would restore mangled ones with one call per
    // function at load, and in the channel server those calls left so little
    // room under its memory budget that a few more functions crossed it.
    minifyWhitespace: true,
    minifySyntax: true,
    legalComments: 'none',
    logLevel: 'warning',
  });
}
