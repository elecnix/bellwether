// Tier 1: what may run as a watch, and with what (docs/design/watch-plugins.md,
// "Registration" and "Security"). A plugin is a manifest and a command from
// the package or the local plugin directory, its parameters are checked
// against the manifest's schema, and only a preset supplies a secret.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findPlugin, listPlugins, readPresets, redactSecrets, resolveSecret, validateParams, WatchRefused } from '../../src/core/watch-plugins.ts';
import { writePlugin, type PluginOverrides } from '../fixtures/fake-plugin.ts';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';

function roots(): { packaged: string; local: string; presets: string } {
  // Under the preload's root, which goes when the process exits, even after a failure.
  const root = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'plugins-'));
  const packaged = path.join(root, 'packaged');
  const local = path.join(root, 'local');
  fs.mkdirSync(packaged, { mode: 0o700 });
  fs.mkdirSync(local, { mode: 0o700 });
  return { packaged, local, presets: path.join(root, 'watches.json') };
}

const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof WatchRefused, `expected a refusal, got ${(error as Error).message}`);
    return error.message;
  }
  return 'accepted';
};

test('a local plugin written now is found at the next lookup, with its manifest and directory', () => {
  const dirs = roots();
  assert.match(refusal(() => findPlugin('example-local', dirs)), /no plugin named example-local/);
  writePlugin(dirs.local, 'example-local', { params: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] } });
  const plugin = findPlugin('example-local', dirs);
  assert.equal(plugin.source, 'local');
  assert.equal(plugin.dir, path.join(dirs.local, 'example-local'));
  assert.equal(plugin.manifest.protocol, 'plugin/1');
  assert.equal(plugin.manifest.heartbeatSeconds, 300, 'the default heartbeat');
  assert.deepEqual(listPlugins(dirs).map((entry) => `${entry.source}:${entry.manifest.name}`), ['local:example-local']);
});

test('a local plugin cannot take a packaged name, and another user\'s writable plugin is refused', () => {
  const dirs = roots();
  writePlugin(dirs.packaged, 'example-shared');
  writePlugin(dirs.local, 'example-shared');
  assert.equal(findPlugin('example-shared', dirs).source, 'package', 'the packaged plugin wins');
  assert.match(refusal(() => findPlugin('example-shared', { ...dirs, preferLocal: true })), /takes the name of a packaged plugin/);
  writePlugin(dirs.local, 'example-open');
  fs.chmodSync(path.join(dirs.local, 'example-open', 'plugin.json'), 0o666);
  assert.match(refusal(() => findPlugin('example-open', dirs)), /another user can write/);
  writePlugin(dirs.local, 'example-opendir');
  fs.chmodSync(path.join(dirs.local, 'example-opendir'), 0o777);
  assert.match(refusal(() => findPlugin('example-opendir', dirs)), /another user can write/);
});

test('a manifest is checked field by field, and its name matches its directory', () => {
  const dirs = roots();
  writePlugin(dirs.local, 'example-bad', { protocol: 'watch/9' });
  assert.match(refusal(() => findPlugin('example-bad', dirs)), /protocol is plugin\/1 or lines/);
  writePlugin(dirs.local, 'example-old', { protocol: 'watch/1' });
  assert.equal(findPlugin('example-old', dirs).manifest.protocol, 'plugin/1', 'a manifest from before the rename reads as plugin/1');
  writePlugin(dirs.local, 'example-name', { name: 'example-other' });
  assert.match(refusal(() => findPlugin('example-name', dirs)), /names itself example-other/);
  const reply = { description: 'Reply.', schema: { type: 'object', properties: {}, additionalProperties: false } };
  writePlugin(dirs.local, 'example-lines-tool', { protocol: 'lines', tools: { reply } });
  assert.match(refusal(() => findPlugin('example-lines-tool', dirs)), /a lines plugin declares no tools/);
  writePlugin(dirs.local, 'example-long-plugin-name-for-tools', { tools: { ['t'.repeat(48)]: reply } });
  assert.match(refusal(() => findPlugin('example-long-plugin-name-for-tools', dirs)), /over the 64 the harnesses take/);
  writePlugin(dirs.local, 'example-aliased-plugin-name-tools', { alias: 'exa', tools: { ['t'.repeat(48)]: reply } });
  assert.equal(findPlugin('example-aliased-plugin-name-tools', dirs).manifest.alias, 'exa');
  writePlugin(dirs.local, 'watch', { tools: { reply } });
  assert.match(refusal(() => findPlugin('watch', dirs)), /takes the prefix watch_/);
});

test('a manifest may set a memory ceiling in MiB, and a plugin without one has none', () => {
  const dirs = roots();
  writePlugin(dirs.local, 'example-plain');
  assert.equal(findPlugin('example-plain', dirs).manifest.memoryMb, undefined, 'an installed plugin sees no change');
  writePlugin(dirs.local, 'example-capped', { memoryMb: 256 });
  assert.equal(findPlugin('example-capped', dirs).manifest.memoryMb, 256);
  for (const memoryMb of [0, 8, 1.5, 70_000, '256']) {
    writePlugin(dirs.local, 'example-badcap', { memoryMb: memoryMb as number });
    assert.match(refusal(() => findPlugin('example-badcap', dirs)), /memoryMb is a whole number of MiB from 16 to 65536/, `memoryMb ${memoryMb}`);
  }
});

test('a manifest key this release does not know is kept by name, so the supervisor can warn of it', () => {
  const dirs = roots();
  writePlugin(dirs.local, 'example-known');
  assert.deepEqual(findPlugin('example-known', dirs).manifest.unknownKeys, []);
  writePlugin(dirs.local, 'example-newer', { futureKey: 1, laterKey: 'x' } as PluginOverrides);
  assert.deepEqual(findPlugin('example-newer', dirs).manifest.unknownKeys, ['futureKey', 'laterKey']);
});

test('parameters follow the schema, with no extra field and bounded strings, and never reach the command line', () => {
  const dirs = roots();
  writePlugin(dirs.local, 'example-params', { params: { type: 'object', properties: { target: { type: 'string', maxLength: 40 }, events: { type: 'array', items: { type: 'string', enum: ['comment', 'checks'] } }, quiet: { type: 'boolean' } }, required: ['target'], additionalProperties: true } });
  const plugin = findPlugin('example-params', dirs);
  assert.deepEqual(validateParams(plugin.manifest, { target: '--exec=rm -rf ~', events: ['comment'] }), { target: '--exec=rm -rf ~', events: ['comment'] }, 'a value that reads like a flag is only data');
  assert.deepEqual(plugin.manifest.command, ['node', 'main.ts'], 'the command is the manifest\'s alone');
  assert.match(refusal(() => validateParams(plugin.manifest, { target: 'x', command: 'sh' })), /params\.command is not in the plugin's schema/);
  assert.match(refusal(() => validateParams(plugin.manifest, {})), /params\.target is required/);
  assert.match(refusal(() => validateParams(plugin.manifest, { target: 'x'.repeat(41) })), /params\.target is longer than 40/);
  assert.match(refusal(() => validateParams(plugin.manifest, { target: 'x', events: ['deploy'] })), /params\.events\[0\] is not one of/);
  assert.match(refusal(() => validateParams(plugin.manifest, { target: 'x', quiet: 'yes' })), /params\.quiet is not a boolean/);
  assert.match(refusal(() => validateParams(plugin.manifest, { target: 'y'.repeat(5000).slice(0, 40), events: Array.from({ length: 300 }, () => 'comment') })), /params\.events has more than 256 items/);
});

test('presets come from a file only its owner can write, and give plugin, parameters and secret references', () => {
  const dirs = roots();
  assert.deepEqual(readPresets(dirs.presets), {}, 'no file, no presets');
  fs.writeFileSync(dirs.presets, JSON.stringify({ presets: { 'example-alerts': { plugin: 'example-channel', params: { rules: [] }, secrets: { EXAMPLE_TOKEN: 'file:/tmp/example/tokens.env#EXAMPLE_TOKEN' } } } }), { mode: 0o600 });
  assert.deepEqual(readPresets(dirs.presets)['example-alerts'], { plugin: 'example-channel', params: { rules: [] }, secrets: { EXAMPLE_TOKEN: 'file:/tmp/example/tokens.env#EXAMPLE_TOKEN' } });
  fs.chmodSync(dirs.presets, 0o662);
  assert.match(refusal(() => readPresets(dirs.presets)), /another user can write/);
});

test('a preset the daemon owns says owner daemon, and any other owner reads as none', () => {
  const dirs = roots();
  fs.writeFileSync(dirs.presets, JSON.stringify({ presets: { 'example-spawner': { plugin: 'inbox-spawner', owner: 'daemon', mayResume: true }, 'example-other': { plugin: 'inbox-spawner', owner: 'example-session' } } }), { mode: 0o600 });
  const presets = readPresets(dirs.presets);
  assert.deepEqual(presets['example-spawner'], { plugin: 'inbox-spawner', params: {}, mayResume: true, owner: 'daemon' });
  assert.deepEqual(presets['example-other'], { plugin: 'inbox-spawner', params: {} });
});

test('a secret reference reads a whole file or one line of it, and refuses a file others can read', () => {
  const dirs = roots();
  const whole = path.join(path.dirname(dirs.presets), 'token.txt');
  fs.writeFileSync(whole, 'example-secret-value\n', { mode: 0o600 });
  assert.equal(resolveSecret(`file:${whole}`), 'example-secret-value');
  const env = path.join(path.dirname(dirs.presets), 'tokens.env');
  fs.writeFileSync(env, '# comment\nOTHER=1\nexport EXAMPLE_TOKEN="example-quoted"\nEXAMPLE_PLAIN=example-plain\n', { mode: 0o600 });
  assert.equal(resolveSecret(`file:${env}#EXAMPLE_TOKEN`), 'example-quoted');
  assert.equal(resolveSecret(`file:${env}#EXAMPLE_PLAIN`), 'example-plain');
  const missing = refusal(() => resolveSecret(`file:${env}#EXAMPLE_MISSING`));
  assert.match(missing, /names no EXAMPLE_MISSING/);
  assert.ok(!missing.includes('example-plain'), 'a refusal never quotes a value');
  fs.chmodSync(env, 0o640);
  assert.match(refusal(() => resolveSecret(`file:${env}#EXAMPLE_TOKEN`)), /a group or other users can read/);
  assert.equal(resolveSecret('keychain:example-service/example-account', { keychain: (service, account) => `${service}:${account}:value` }), 'example-service:example-account:value');
  assert.match(refusal(() => resolveSecret('keychain:example-service/example-account', { keychain: () => undefined })), /use a file: reference instead/);
  assert.match(refusal(() => resolveSecret('env:EXAMPLE_TOKEN')), /file: or keychain:/);
});

test('every secret value in a log line becomes its name', () => {
  assert.equal(redactSecrets('token example-secret-value and example-other', { EXAMPLE_TOKEN: 'example-secret-value', EXAMPLE_OTHER: 'example-other', EMPTY: '' }), 'token [EXAMPLE_TOKEN] and [EXAMPLE_OTHER]');
});
