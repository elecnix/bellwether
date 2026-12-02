// Tier 1, issue #606: a file this install starts is resolved from the install's
// layout, not from the module that names it. Bundling copies every module into
// its entry's file, so a path relative to a module points beside the bundle
// instead of beside the install. Each case builds a tree shaped like an install
// and asks the layout for the entry a bundle at that depth would resolve.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CODE_DIR, CODE_EXTENSION, PACKAGE_DIR, PACKAGE_NAME, entryFile, installDirectory, packageDirectoryAbove } from '../../src/core/layout.ts';

const repository = path.resolve(import.meta.dirname, '../..');

/** A tree with a package.json, and whatever code directories the case names. */
function install(t: test.TestContext, dirs: readonly string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-layout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({ name: PACKAGE_NAME, version: '0.0.0' })}\n`);
  for (const dir of dirs) fs.mkdirSync(path.join(root, dir), { recursive: true });
  return root;
}

test('a run from the sources names the sources, and the manifest above them', () => {
  assert.equal(CODE_DIR, path.join(repository, 'src'));
  assert.equal(CODE_EXTENSION, '.ts');
  assert.equal(PACKAGE_DIR, repository);
  assert.equal(entryFile('daemon/main'), path.join(repository, 'src', 'daemon', 'main.ts'));
  assert.equal(entryFile('integrations/claude/channel'), path.join(repository, 'src', 'integrations', 'claude', 'channel.ts'));
});

test('the manifest is the nearest one above the code that names Bellwether', (t) => {
  const root = install(t, ['src/core', 'dist']);
  assert.equal(packageDirectoryAbove(path.join(root, 'src', 'core')), root);
  assert.equal(packageDirectoryAbove(path.join(root, 'dist')), root);

  const nested = path.join(root, 'nested');
  fs.mkdirSync(nested);
  assert.equal(packageDirectoryAbove(nested), root, 'a directory with no manifest of its own walks up');

  const other = install(t, ['src']);
  fs.writeFileSync(path.join(other, 'package.json'), JSON.stringify({ name: 'something-else' }));
  assert.equal(packageDirectoryAbove(other), undefined, 'a manifest under another name is not this install');
});

test('a package directory holds the plugins this install keeps beside its code', () => {
  assert.equal(installDirectory('plugins'), path.join(repository, 'plugins'));
});
