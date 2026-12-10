// Tier 1, issues #606 and #734: a marketplace install copies a ref of the
// repository and builds nothing, so a release publishes the built tree to the
// plugin branch. Main does not track that tree. This builds it from these
// sources into a scratch directory and checks that the build is complete: it
// writes exactly the files the plugin starts, each bundle carries its
// dependencies, and the command runs from the tree.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PLUGIN_FILES } from '../../scripts/plugin-build.ts';

const repository = path.resolve(import.meta.dirname, '../..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-plugin-tree-'));
const shipped = path.join(scratch, 'plugin');
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** Every file under `root`, sorted, as paths relative to it. */
function filesUnder(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(path.relative(root, full));
    }
  };
  walk(root);
  return found;
}

test('a build writes exactly the files the plugin starts', () => {
  // The command reads its version from the package manifest above the tree, as in an install.
  fs.copyFileSync(path.join(repository, 'package.json'), path.join(scratch, 'package.json'));
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(repository, 'scripts', 'plugin-build.ts'), '--out', shipped], {
    cwd: repository,
    stdio: 'pipe',
    timeout: 120_000,
  });
  assert.deepEqual(filesUnder(path.join(shipped, 'dist')).sort((a, b) => a.localeCompare(b)), [...PLUGIN_FILES].sort((a, b) => a.localeCompare(b)), 'the build writes one bundle for each entry point');
});

test('the shipped bundles carry their dependencies, so no import goes missing at load time', () => {
  for (const file of ['integrations/claude/channel.js', 'integrations/claude/stand-down.js']) {
    const code = fs.readFileSync(path.join(shipped, 'dist', file), 'utf8');
    assert.doesNotMatch(code, /from\s*['"]@modelcontextprotocol\/sdk/, `${file} imports the SDK by name`);
    assert.ok(code.length > 1_000, `${file} holds the SDK's code`);
  }
});

test('the bundled command runs from the tree, and names the version of the manifest above it', () => {
  const version = (JSON.parse(fs.readFileSync(path.join(repository, 'package.json'), 'utf8')) as { version: string }).version;
  const out = execFileSync(process.execPath, [path.join(shipped, 'dist', 'cli.js'), '--version'], { encoding: 'utf8' });
  assert.ok(out.startsWith(`${version} (`), `the command prints the install's version: ${out.trim()}`);
});
