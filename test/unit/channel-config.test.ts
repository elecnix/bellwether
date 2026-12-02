// Tier 1: the machine's channel configuration, a JSON document with one list
// per harness kind (issue #572). These cases read and write the file a person
// edits, decide what one launch loads from it, and move the 0.1.25 text file
// into it. None needs herdr or a daemon: the launch decisions and the
// migration are what a spawn, a resume, a restart and the daemon's start share.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { addChannel, configPath, describeChannelConfig, launchList, legacyChannelsPath, listChannelConfig, migrateLegacyChannels, oneArgumentRefusal, readChannelConfig, removeChannel } from '../../src/core/channel-config.ts';
import { ChannelRefused, launchChannels } from '../../src/core/channels.ts';
import { isolate } from '../fixtures/isolated.ts';

/** Write the config a person would, and return its path. */
function writeConfig(body: unknown): string {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof body === 'string' ? body : `${JSON.stringify(body, null, 2)}\n`);
  return file;
}

/** Write the 0.1.25 list in the home, and return its path. */
function writeLegacy(home: string, text: string): string {
  const file = legacyChannelsPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
}

test('the config sits beside the routes file, and BELLWETHER_CONFIG names another', (t) => {
  const { root } = isolate(t, 'bellwether-config-path-');
  assert.equal(configPath(), path.join(root, '.config', 'bellwether', 'config.json'), 'each case gets the file under its own root');
  assert.equal(configPath({ XDG_CONFIG_HOME: '/example/config' }), '/example/config/bellwether/config.json');
  assert.equal(configPath({ BELLWETHER_CONFIG: '/example/other.json', XDG_CONFIG_HOME: '/example/config' }), '/example/other.json');
});

test('an entry under the wrong harness is skipped and named, not applied', (t) => {
  isolate(t, 'bellwether-config-misfiled-');
  const file = writeConfig({ harnesses: { claude: { channels: ['extension:builtin:mcp', 'server:example-inbox'] } } });

  const claude = launchList('claude');
  assert.deepEqual(claude.list, ['server:example-inbox'], 'the Claude Code launch loads only the entry its form takes');
  assert.equal(claude.config.file, file);
  assert.equal(claude.config.skipped.length, 1, 'the misfiled entry is named once');
  assert.equal(claude.config.skipped[0]?.place, 'harnesses.claude.channels');
  assert.match(claude.config.skipped[0]?.text ?? '', /^extension:builtin:mcp reads as a pi entry, and Claude Code takes `server:<name>` or `plugin:<name>@<marketplace>`\. Run `bellwether channels remove claude extension:builtin:mcp` and `bellwether channels add pi extension:builtin:mcp`\.$/);

  const launched = launchChannels({ kind: 'claude', ...claude });
  assert.deepEqual(launched.channels, ['server:example-inbox', 'server:bellwether'], 'the entry never reaches the launch line, and Bellwether\'s own server stays last');
  assert.match(launched.note ?? '', /The launch skipped one problem in .*config\.json: harnesses\.claude\.channels: extension:builtin:mcp reads as a pi entry/, 'the launch reply names it');
  assert.match(launched.note ?? '', /Run `bellwether doctor`/);

  assert.deepEqual(launchList('pi').list, [], 'and the pi launch does not take it either: an entry belongs to the section it is in');
  assert.deepEqual(launchList('pi').config.skipped, [], 'a pi launch hears nothing about the claude section');

  const lines = describeChannelConfig();
  assert.ok(lines.includes('fail  harnesses.claude.channels: extension:builtin:mcp reads as a pi entry, and Claude Code takes `server:<name>` or `plugin:<name>@<marketplace>`. Run `bellwether channels remove claude extension:builtin:mcp` and `bellwether channels add pi extension:builtin:mcp`.'), lines.join('\n'));
  assert.ok(lines.some((line) => line.startsWith(`ok    channels: ${file} loads server:example-inbox into every Claude Code session`)), lines.join('\n'));
});

test('a file that does not parse leaves every launch working', (t) => {
  isolate(t, 'bellwether-config-broken-');
  const file = writeConfig('{\n  "harnesses": {\n    "claude": {\n      channels: []\n');

  for (const kind of ['claude', 'pi', 'codex']) {
    const list = launchList(kind);
    assert.deepEqual(list.list, [], `a ${kind} launch loads nothing from the file`);
    assert.equal(list.config.skipped.length, 1);
    assert.match(list.config.skipped[0]?.text ?? '', /does not parse \(line 4, column 7\)/);
    const launched = launchChannels({ kind, ...list });
    assert.ok(Array.isArray(launched.channels), `a ${kind} launch still decides its line`);
  }
  assert.deepEqual(launchChannels({ kind: 'claude', ...launchList('claude') }).channels, ['server:bellwether'], 'the session starts as it would with an empty list: Bellwether\'s own server is all');

  const lines = describeChannelConfig();
  assert.ok(lines.includes(`fail  channels: ${file} does not parse (line 4, column 7). Every session loads only the channels its own launch line names until it does.`), lines.join('\n'));
  assert.throws(() => addChannel('claude', 'server:example-inbox'), (error: unknown) => error instanceof ChannelRefused && /does not parse \(line 4, column 7\), so Bellwether does not write over it/.test(error.message), 'a command never writes a fresh document over what a person was typing');
  assert.equal(fs.readFileSync(file, 'utf8'), '{\n  "harnesses": {\n    "claude": {\n      channels: []\n', 'the file stays as the person left it');
});

test('the migration of a text file moves each entry to the harnesses that actually loaded it and puts the rest under unattributed', (t) => {
  const { home } = isolate(t, 'bellwether-config-migrate-');
  const legacy = writeLegacy(home, '# every session loads these\n\nserver:example-inbox\nextension:npm:example-tools\nplugin:example-inbox@example-marketplace\nnot an entry\nserver:bellwether\nextension:./tools.ts\nfake:example\nserver:example-inbox\n');

  const moved = migrateLegacyChannels({ home });
  assert.equal(moved.status, 'moved');
  assert.equal(fs.existsSync(legacy), false, 'the old file is gone once the new one reads back');
  const file = configPath();
  assert.deepEqual(readJson(file), {
    harnesses: {
      claude: { channels: ['server:example-inbox', 'plugin:example-inbox@example-marketplace'] },
      pi: { channels: ['extension:npm:example-tools'] },
    },
    unattributed: ['# every session loads these', 'not an entry', 'server:bellwether', 'extension:./tools.ts', 'fake:example'],
  }, 'each entry under every harness that loaded it in 0.1.25, and every line that loaded nothing as the person wrote it');

  assert.deepEqual(launchList('claude').list, ['server:example-inbox', 'plugin:example-inbox@example-marketplace'], 'the Claude Code launch line is the one 0.1.25 built');
  assert.deepEqual(launchList('pi').list, ['extension:npm:example-tools'], 'and so is the pi one');
  assert.deepEqual(launchList('claude').config.skipped, [], 'a launch skips unattributed without a word, as 0.1.25 skipped those lines');

  const lines = describeChannelConfig();
  const failing = lines.filter((line) => line.startsWith('fail  unattributed'));
  assert.equal(failing.length, 5, `doctor fails on each unattributed line:\n${lines.join('\n')}`);
  assert.ok(lines.some((line) => line.startsWith('fail  unattributed: # every session loads these') && /Delete the line/.test(line)), lines.join('\n'));
  assert.ok(lines.some((line) => line.startsWith('fail  unattributed: server:bellwether names Bellwether itself')), lines.join('\n'));

  // Filing an unattributed entry takes it out of that list.
  addChannel('pi', 'extension:/opt/example/tools.ts');
  removeChannel('pi', 'extension:/opt/example/tools.ts');
  assert.equal((readJson(file)['unattributed'] as string[]).length, 5, 'nothing the person did not name moved');
});

test('a repeat migration adds nothing twice', (t) => {
  const { home } = isolate(t, 'bellwether-config-repeat-');
  const text = '# kept\nserver:example-inbox\nextension:npm:example-tools\n';
  writeLegacy(home, text);
  assert.equal(migrateLegacyChannels({ home }).status, 'moved');
  const once = fs.readFileSync(configPath(), 'utf8');

  // A crash between the write and the delete leaves both files, which is this state again.
  const legacy = writeLegacy(home, text);
  const again = migrateLegacyChannels({ home });
  assert.equal(again.status, 'moved');
  assert.equal(again.added, 0, 'the second pass finds every line already there');
  assert.equal(fs.readFileSync(configPath(), 'utf8'), once, 'the file reads exactly as after the first pass');
  assert.equal(fs.existsSync(legacy), false, 'and the old file goes this time');

  assert.equal(migrateLegacyChannels({ home }).status, 'none', 'with no old file there is nothing to do');
});

test('a migration keeps what the config already holds, and a config that does not parse keeps the old file and its launches', (t) => {
  const { home } = isolate(t, 'bellwether-config-merge-');
  writeConfig({ note: 'kept as written', harnesses: { claude: { channels: ['server:example-standup'] } } });
  writeLegacy(home, 'server:example-inbox\nserver:example-standup\n');
  migrateLegacyChannels({ home });
  assert.deepEqual(readJson(configPath()), { note: 'kept as written', harnesses: { claude: { channels: ['server:example-standup', 'server:example-inbox'] } } }, 'the existing key and order stay, and the repeat is not added');

  const legacy = writeLegacy(home, 'server:example-inbox\n');
  writeConfig('{ not json');
  const refused = migrateLegacyChannels({ home });
  assert.equal(refused.status, 'refused');
  assert.match(refused.reason ?? '', /does not parse/);
  assert.ok(fs.existsSync(legacy), 'the old file stays while the new one cannot take its lines');
  assert.deepEqual(launchList('claude').list, ['server:example-inbox'], 'and a launch still loads what 0.1.25 loaded');
});

test('before the move, list and doctor say what the migration will do and name the file it removes', (t) => {
  const { home } = isolate(t, 'bellwether-config-preview-');
  const legacy = writeLegacy(home, 'server:example-inbox\n# a note\n');
  const config = readChannelConfig({ home });
  assert.equal(config.pending?.file, legacy);
  const lines = describeChannelConfig(config);
  assert.ok(lines.some((line) => line.startsWith(`info  channels: ${legacy} is the 0.1.25 list`) && line.includes(configPath()) && /removes it/.test(line)), lines.join('\n'));
  assert.ok(lines.some((line) => line.includes('server:example-inbox moves under harnesses.claude.channels')), lines.join('\n'));
  assert.ok(lines.some((line) => line.startsWith('fail') && line.includes('# a note moves under unattributed')), lines.join('\n'));
  assert.ok(fs.existsSync(legacy), 'reading never moves anything');
  assert.deepEqual(launchList('claude', { home, migrate: false }).list, ['server:example-inbox'], 'a launch that could not move it still loads it');
});

test('add files an entry under the harness the command names, refuses what that harness cannot load, and remove takes it out', (t) => {
  isolate(t, 'bellwether-config-add-');
  const added = addChannel('claude', 'server:example-inbox');
  assert.equal(added.changed, true);
  assert.equal(fs.readFileSync(configPath(), 'utf8'), '{\n  "harnesses": {\n    "claude": {\n      "channels": [\n        "server:example-inbox"\n      ]\n    }\n  }\n}\n', 'two-space indentation and a final newline');
  assert.equal(addChannel('claude', 'server:example-inbox').changed, false, 'a second add changes nothing');
  addChannel('pi', 'extension:builtin:mcp');

  assert.throws(() => addChannel('claude', 'extension:builtin:mcp'), /extension:builtin:mcp reads as a pi entry, and Claude Code takes .*Run `bellwether channels add pi extension:builtin:mcp` instead\./);
  assert.throws(() => addChannel('codex', 'server:example-inbox'), /Codex takes no channel on its launch line/);
  assert.throws(() => addChannel('cluade', 'server:example-inbox'), /Bellwether knows no cluade harness\. The kinds it knows are pi, claude/);
  assert.throws(() => addChannel('claude-code', 'server:example-inbox'), /write claude/);
  assert.throws(() => addChannel('claude', 'server:bellwether'), /names Bellwether itself/);
  assert.throws(() => addChannel('pi', 'extension:./tools.ts'), /is a relative path/);

  // A key the person wrote stays, in its place.
  const doc = readJson(configPath());
  writeConfig({ comment: 'mine', ...doc, later: { kept: true } });
  removeChannel('claude', 'server:example-inbox');
  assert.deepEqual(Object.keys(readJson(configPath())), ['comment', 'harnesses', 'later'], 'every key the command does not read comes back in its order');
  assert.deepEqual(readJson(configPath())['harnesses'], { claude: { channels: [] }, pi: { channels: ['extension:builtin:mcp'] } });
  assert.throws(() => removeChannel('claude', 'server:example-absent'), /harnesses\.claude\.channels in .* lists no server:example-absent/);
});

test('the 0.1.25 one-argument form gets the command to run', () => {
  assert.equal(oneArgumentRefusal('add', 'plugin:example-inbox@example-marketplace'), 'bellwether channels add takes the harness before the entry. plugin:example-inbox@example-marketplace is a Claude Code entry: run `bellwether channels add claude plugin:example-inbox@example-marketplace`.');
  assert.equal(oneArgumentRefusal('remove', 'extension:builtin:mcp'), 'bellwether channels remove takes the harness before the entry. extension:builtin:mcp is a pi entry: run `bellwether channels remove pi extension:builtin:mcp`.');
  assert.match(oneArgumentRefusal('add', 'nonsense'), /^bellwether channels add takes the harness before the entry: run `bellwether channels add <harness> <entry>`, where <harness> is one of pi, claude/);
});

test('doctor names each problem with its place in the file, and list marks what a harness cannot load', (t) => {
  isolate(t, 'bellwether-config-doctor-');
  const file = writeConfig({
    harnesses: {
      claude: { channels: ['server:example-inbox', 'server:bellwether', 7], chanels: [] },
      pi: { channels: ['extension:./tools.ts'] },
      codex: { channels: ['server:example-a', 'server:example-b'] },
      cluade: { channels: [] },
      'claude-code': { channels: [] },
    },
    channels: ['server:example-inbox'],
  });
  const lines = describeChannelConfig();
  const has = (pattern: RegExp): void => assert.ok(lines.some((line) => pattern.test(line)), `${pattern}\n${lines.join('\n')}`);
  has(/^fail {2}harnesses\.claude\.channels: server:bellwether names Bellwether itself, .* Run `bellwether channels remove claude server:bellwether`\.$/);
  has(/^fail {2}harnesses\.claude\.channels\[2\]: holds a number, and each entry is a string such as "server:example-inbox"\.$/);
  has(/^fail {2}harnesses\.claude\.chanels: this release reads no chanels key in a harness section, only channels\.$/);
  has(/^fail {2}harnesses\.pi\.channels: extension:\.\/tools\.ts is a relative path/);
  has(/^fail {2}harnesses\.codex\.channels: Codex takes no channel on its launch line, so no launch loads these 2 entries\. Remove the section\.$/);
  has(/^fail {2}harnesses\.cluade: Bellwether knows no cluade harness\. The kinds it knows are pi, claude, /);
  has(/^fail {2}harnesses\.claude-code: Bellwether keys a harness by its kind, so write claude\.$/);
  has(new RegExp(`^fail {2}channels: this release reads no channels key at the top of ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}; it reads harnesses and unattributed\\.$`));

  const listed = listChannelConfig();
  assert.equal(listed.marked, true, 'list exits 1 when it marked an entry');
  assert.equal(listed.lines[0], file);
  assert.ok(listed.lines.includes('  claude'), listed.lines.join('\n'));
  assert.ok(listed.lines.includes('    server:example-inbox'), listed.lines.join('\n'));
  assert.ok(listed.lines.some((line) => line.startsWith('    server:bellwether  (')), listed.lines.join('\n'));
  const pi = listChannelConfig('pi');
  assert.deepEqual(pi.lines.filter((line) => line.startsWith('  ') && !line.startsWith('    ')), ['  pi'], 'a harness argument prints that section alone');
});

test('a config that does not exist says which file a command would write', (t) => {
  isolate(t, 'bellwether-config-missing-');
  const lines = describeChannelConfig();
  assert.match(lines[0] ?? '', new RegExp(`^info {2}channels: ${configPath().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} does not exist, so every session loads the channels its own launch line names; \`bellwether channels add <harness> <entry>\` writes it`));
  assert.deepEqual(launchList('claude').list, []);
  assert.deepEqual(launchList('claude').config.skipped, []);
});
