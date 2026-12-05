// Tier 1, issue #606: the plugin's compiled tree is committed, because a
// marketplace install copies the repository and builds nothing. The unit tier
// fails when that tree falls behind the sources it is built from, so a change
// to src cannot merge while the plugin still runs the code from before it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const repository = path.resolve(import.meta.dirname, '../..');
const shipped = path.join(repository, 'plugin');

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

test('the committed plugin tree lists exactly what a build of these sources writes, and matches it', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-plugin-tree-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const built = path.join(out, 'plugin');
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(repository, 'scripts', 'plugin-build.ts'), '--out', built], {
    cwd: repository,
    stdio: 'pipe',
    timeout: 120_000,
  });

  const fresh = filesUnder(built);
  assert.deepEqual(filesUnder(shipped), fresh, 'the plugin tree lists the files a build writes. Run npm run plugin:build');
  for (const file of fresh) {
    // Compared byte for byte with a message that names the file, never through
    // deepEqual: its failure prints both bundles' contents, and two differ
    // megabytes made an assertion whose error ran to gigabytes, which the OOM
    // killer ended on CI with a SIGKILL that named no test at all.
    const want = fs.readFileSync(path.join(built, file));
    const have = fs.readFileSync(path.join(shipped, file));
    assert.ok(have.length === want.length && have.equals(want), `${file} is stale. Run npm run plugin:build`);
  }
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
