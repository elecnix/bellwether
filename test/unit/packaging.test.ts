// The two harnesses load these files by name, so a rename that misses one of
// them fails at session start rather than here. These tests name the contract.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BUNDLED_ENTRIES } from '../../scripts/bundle.ts';
import { PLUGIN_FILES } from '../../scripts/plugin-build.ts';

const root = path.resolve(import.meta.dirname, '../..');

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')) as T;
}

type PluginManifest = {
  name?: string;
  version?: string;
  mcpServers?: Record<string, { command?: string; args?: string[] }>;
  channels?: { server?: string }[];
};
type PackageManifest = { pi?: { extensions?: string[] } };

test('the plugin names its MCP server bellwether and starts the channel its tree carries', () => {
  const plugin = readJson<PluginManifest>('.claude-plugin/plugin.json');
  assert.equal(plugin.name, 'bellwether');

  const server = plugin.mcpServers?.['bellwether'];
  assert.ok(server, 'mcpServers.bellwether is missing');
  const [entry = ''] = server.args ?? [];
  assert.match(
    entry,
    /^\$\{CLAUDE_PLUGIN_ROOT\}\/plugin\/dist\/integrations\/claude\/channel\.js$/,
    'the bellwether server must start the compiled channel from the plugin root, because a marketplace install has no node_modules',
  );
  // Main does not track plugin/dist (issue #734). The build writes this file,
  // and test/integration/plugin-install.test.ts starts it from a fresh build.
  assert.ok(PLUGIN_FILES.includes(entry.replace('${CLAUDE_PLUGIN_ROOT}/plugin/dist/', '')), `${entry} is a file the plugin build writes`);

  const channels = plugin.channels ?? [];
  assert.ok(
    channels.some((channel) => channel.server === 'bellwether'),
    'channels must enable the bellwether server, or Claude Code gets tools without channel delivery',
  );
});

test('the plugin declares the version of the package it runs', () => {
  const plugin = readJson<PluginManifest>('.claude-plugin/plugin.json');
  const manifest = readJson<{ version?: string }>('package.json');
  assert.equal(plugin.version, manifest.version, 'plugin.json and package.json must name the same version');
});

test('the repository is a plugin, not a marketplace', () => {
  // The elecnix/claude-plugins marketplace lists the plugin. A second
  // marketplace here would give the same plugin two install ids.
  assert.ok(
    !fs.existsSync(path.join(root, '.claude-plugin', 'marketplace.json')),
    '.claude-plugin/marketplace.json is back; list the plugin in elecnix/claude-plugins instead',
  );
});

test('the MCP entry point exists and carries its executable bit', () => {
  const entry = path.join(root, 'bin', 'bellwether-mcp.js');
  assert.ok(fs.existsSync(entry), 'bin/bellwether-mcp.js is missing');
  assert.ok(
    fs.statSync(entry).mode & 0o111,
    'bin/bellwether-mcp.js is not executable, and a checkout runs it as a command',
  );
});

/** The source under src/ that the build compiles to a dist/ path. */
function sourceOf(entry: string): string {
  const relative = path.posix.normalize(entry);
  assert.match(relative, /^dist\/.+\.js$/, `${entry} is not a build output under dist/`);
  return relative.replace(/^dist\//, 'src/').replace(/\.js$/, '.ts');
}

test('every bin and pi extension in package.json is the build output of a source in src/', () => {
  const manifest = readJson<{ bin?: Record<string, string>; pi?: { extensions?: string[] } }>('package.json');
  const extensions = manifest.pi?.extensions ?? [];
  assert.ok(extensions.length > 0, 'package.json declares no pi extensions');
  for (const entry of [...Object.values(manifest.bin ?? {}), ...extensions]) {
    const source = sourceOf(entry);
    assert.ok(fs.existsSync(path.join(root, source)), `${entry} has no source at ${source}`);
  }
});

test('the packed tarball carries the compiled entry points and no TypeScript', () => {
  // Packing runs the prepare script, which builds dist/ first.
  const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [pack] = JSON.parse(output) as { files: { path: string }[] }[];
  assert.ok(pack, 'npm pack printed no tarball');
  const packed = new Set(pack.files.map((file) => file.path));

  const manifest = readJson<{ bin?: Record<string, string>; pi?: { extensions?: string[] } }>('package.json');
  const entries = [
    'package.json',
    'README.md',
    'LICENSE',
    ...Object.values(manifest.bin ?? {}),
    ...(manifest.pi?.extensions ?? []),
  ].map((entry) => path.posix.normalize(entry));
  for (const entry of entries) {
    assert.ok(packed.has(entry), `the tarball is missing ${entry}, so the package cannot start`);
  }

  // The build file names the commit the package was built from, so two builds of one version differ.
  assert.ok(packed.has('dist/build.json'), 'the tarball is missing dist/build.json, so the install cannot name its build');
  // Each packaged plugin ships its manifest and the file its command runs, from the package's plugins/.
  for (const name of fs.readdirSync(path.join(root, 'plugins')).filter((entry) => /^[a-z0-9]/.test(entry))) {
    // A gateway plugin is data alone, a gateway.json with no command (issue #813).
    if (fs.existsSync(path.join(root, 'plugins', name, 'gateway.json'))) assert.ok(packed.has(`plugins/${name}/gateway.json`), `the tarball is missing plugins/${name}/gateway.json`);
    if (!fs.existsSync(path.join(root, 'plugins', name, 'plugin.json'))) continue;
    const manifest = readJson<{ command: string[] }>(`plugins/${name}/plugin.json`);
    assert.ok(packed.has(`plugins/${name}/plugin.json`), `the tarball is missing plugins/${name}/plugin.json, so watch_add cannot find the plugin`);
    for (const part of manifest.command.filter((arg) => arg.endsWith('.js'))) assert.ok(packed.has(`plugins/${name}/${part}`), `the tarball is missing plugins/${name}/${part}, which the plugin's command runs`);
  }
  // Node will not strip types under node_modules, so a .ts file in the tarball cannot run: a packaged plugin is JavaScript.
  const allowed = /^(package\.json|README\.md|LICENSE|dist\/.+\.js|dist\/build\.json|plugins\/[a-z0-9_-]+\/(plugin\.json|gateway\.json|[a-z0-9_-]+\.js))$/;
  const stray = [...packed].filter((file) => !allowed.test(file));
  assert.deepEqual(stray, [], 'the tarball carries files other than the compiled code and build file in dist/, the packaged plugins, and the three top-level files');
});

test('the npm install runs the same bundled entries as the plugin: one file per entry point, with nothing to import beside it (issue #712)', () => {
  // Packing runs the prepare script, which builds dist/ first.
  const output = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const [pack] = JSON.parse(output) as { files: { path: string }[] }[];
  assert.ok(pack, 'npm pack printed no tarball');
  const shipped = pack.files.map((file) => file.path).filter((file) => file.startsWith('dist/')).sort();
  const expected = [...BUNDLED_ENTRIES.map((entry) => `dist/${entry.out}.js`), 'dist/build.json'].sort();
  assert.deepEqual(shipped, expected, 'dist/ carries files beside the bundled entry points, so an install loads one module at a time');
  for (const entry of BUNDLED_ENTRIES) {
    const text = fs.readFileSync(path.join(root, 'dist', `${entry.out}.js`), 'utf8');
    assert.doesNotMatch(text, /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']\.\.?\//, `dist/${entry.out}.js imports a module beside it rather than carrying it`);
  }
});
