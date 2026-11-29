// Tier 1: a Claude Code child's Notification hook. The parser reads the input
// Claude Code 2.1.332 sends, by the schema in its build, and the watcher's
// rule says when herdr's status ends a dialog the hook named.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promptPath } from '../../src/core/paths.ts';
import { DIALOG_NOTIFICATIONS, claudeChildSettings, dialogFromHook, hookCommand } from '../../src/core/claude-hooks.ts';
import { hookDialogClosed } from '../../src/core/watcher.ts';
import type { ChildPrompt } from '../../src/core/types.ts';

const base = { session_id: 'example-session', transcript_path: '/var/tmp/example/t.jsonl', cwd: '/var/tmp/example', hook_event_name: 'Notification' };

test('each dialog notification type becomes an open dialog named by its message', () => {
  for (const type of DIALOG_NOTIFICATIONS) {
    assert.deepEqual(dialogFromHook(JSON.stringify({ ...base, message: 'Claude needs your permission to use Bash', notification_type: type })), { open: true, title: 'Claude needs your permission to use Bash', kind: type });
  }
});

test('a dialog with no message is named by its title, then by its type', () => {
  assert.equal(dialogFromHook(JSON.stringify({ ...base, message: '', title: 'Example server asks', notification_type: 'elicitation_dialog' }))?.title, 'Example server asks');
  assert.equal(dialogFromHook(JSON.stringify({ ...base, message: ' ', notification_type: 'permission_prompt' }))?.title, 'a Claude Code permission prompt with no message');
});

test('a notification that is not a dialog, another hook event, or text that is not JSON names nothing', () => {
  for (const type of ['idle_prompt', 'auth_success', 'agent_completed']) {
    assert.equal(dialogFromHook(JSON.stringify({ ...base, message: 'x', notification_type: type })), undefined, type);
  }
  assert.equal(dialogFromHook(JSON.stringify({ ...base, hook_event_name: 'PermissionRequest', tool_name: 'Bash', notification_type: 'permission_prompt' })), undefined);
  assert.equal(dialogFromHook('not json'), undefined);
  assert.equal(dialogFromHook('null'), undefined);
});

test('the settings hold one Notification hook, and its command quotes every argument', () => {
  const settings = claudeChildSettings("example-it's");
  assert.deepEqual(Object.keys(settings?.hooks ?? {}), ['Notification']);
  assert.equal(settings?.hooks?.Notification[0]?.matcher, DIALOG_NOTIFICATIONS.join('|'));
  assert.ok(hookCommand("example-it's").endsWith(`'claude-hook' '--child' 'example-it'\\''s'`), hookCommand("example-it's"));
});

test('one settings file holds every part a child needs, and every child gets its read set', () => {
  const reads = ['/example/bellwether-home'];
  const both = claudeChildSettings('example-child', { hook: true, disablePlugins: ['bellwether@example-market'], reads });
  assert.deepEqual(Object.keys(both).sort(), ['enabledPlugins', 'hooks', 'permissions', 'sandbox']);
  assert.deepEqual(both.enabledPlugins, { 'bellwether@example-market': false });
  const readSet = { permissions: { additionalDirectories: reads }, sandbox: { filesystem: { allowRead: reads } } };
  // A child on another machine gets no hook, and only the plugin part beside its read set.
  assert.deepEqual(claudeChildSettings('example-child', { hook: false, disablePlugins: ['bellwether@example-market'], reads }), { ...readSet, enabledPlugins: { 'bellwether@example-market': false } });
  assert.deepEqual(claudeChildSettings('example-child', { hook: false, reads }), readSet);
});

test('the read set is the Bellwether home, which holds the brief, and nothing above it', () => {
  const settings = claudeChildSettings('example-child', { hook: false });
  const home = path.resolve(process.env['BELLWETHER_HOME'] ?? '');
  assert.deepEqual(settings.permissions.additionalDirectories, [home]);
  assert.deepEqual(settings.sandbox.filesystem.allowRead, [home]);
  assert.ok(promptPath('example-child').startsWith(`${home}${path.sep}`), 'the brief is inside the read set');
  assert.ok(!settings.permissions.additionalDirectories.includes(os.homedir()), "the operator's home is not in the read set");
});

test('a hook dialog holds while herdr calls the child idle or blocked, and ends when it works or leaves blocked', () => {
  const prompt: ChildPrompt = { line: 'Claude needs your permission to use Bash', source: 'claude-code', since: '2026-01-01T00:00:00.000Z' };
  assert.equal(hookDialogClosed(prompt, 'working', 'idle'), false, 'herdr missing the dialog is not an answer');
  assert.equal(hookDialogClosed(prompt, 'idle', 'blocked'), false, 'herdr catching up is the same dialog');
  assert.equal(hookDialogClosed(prompt, 'idle', 'idle'), false);
  assert.equal(hookDialogClosed(prompt, 'idle', 'working'), true, 'an approval');
  assert.equal(hookDialogClosed(prompt, 'blocked', 'working'), true, 'an approval');
  assert.equal(hookDialogClosed(prompt, 'blocked', 'idle'), true, 'a refusal');
  assert.equal(hookDialogClosed({ ...prompt, source: 'pi' }, 'idle', 'working'), false, 'a pi prompt ends on pi\'s own notice');
  assert.equal(hookDialogClosed(undefined, 'idle', 'working'), false);
});

test("a route's settings document folds into the child's, so one --settings carries both (issue #330)", () => {
  const reads = ['/example/bellwether-home'];
  const credential = { apiKeyHelper: '/usr/local/bin/example-token', modelOverrides: { 'claude-opus-5': 'example-fast[1m]' } };
  const merged = claudeChildSettings('example-child', { hook: true, reads, settings: { route: 'example-router', values: [JSON.stringify(credential)] } });
  // Both sides are there: the route's credential and model overrides, and the
  // hook and read set Bellwether adds.
  assert.equal(merged['apiKeyHelper'], '/usr/local/bin/example-token');
  assert.deepEqual(merged['modelOverrides'], { 'claude-opus-5': 'example-fast[1m]' });
  assert.equal(merged.hooks?.Notification[0]?.matcher, DIALOG_NOTIFICATIONS.join('|'));
  assert.deepEqual(merged.permissions.additionalDirectories, reads);
  // A list both documents state keeps every entry, and a later document wins a
  // key an earlier one states.
  const both = claudeChildSettings('example-child', {
    hook: false,
    reads,
    settings: {
      route: 'example-router',
      values: [JSON.stringify({ permissions: { additionalDirectories: ['/example/route-dir'] }, apiKeyHelper: '/one' }), JSON.stringify({ apiKeyHelper: '/two', statusLine: { type: 'command', command: 'example-status' } })],
    },
  });
  assert.deepEqual(both.permissions.additionalDirectories, [...reads, '/example/route-dir']);
  assert.equal(both['apiKeyHelper'], '/two', 'the later document wins');
  assert.deepEqual(both['statusLine'], { type: 'command', command: 'example-status' });
  // A value the route states wins over Bellwether's own, and every key
  // Bellwether writes is an object, so none of them can be lost that way.
  assert.equal(claudeChildSettings('example-child', { hook: false, reads, settings: { route: 'example-router', values: [JSON.stringify({ sandbox: { filesystem: { allowRead: ['/example/route-dir'] } } })] } }).sandbox.filesystem.allowRead.length, 2);
});

test("a route's settings file is read on the machine that writes the child's file, and a broken one is refused by the route's name", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-route-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'launcher-settings.json');
  fs.writeFileSync(file, JSON.stringify({ apiKeyHelper: '/usr/local/bin/example-token' }));
  const merged = claudeChildSettings('example-child', { hook: false, settings: { route: 'example-router', values: [file] } });
  assert.equal(merged['apiKeyHelper'], '/usr/local/bin/example-token', 'a path is read as a file, an inline brace as JSON');
  assert.throws(() => claudeChildSettings('example-child', { hook: false, settings: { route: 'example-router', values: [path.join(dir, 'absent.json')] } }), new RegExp(`route example-router's --settings file ${path.join(dir, 'absent.json')} cannot be read`));
  fs.writeFileSync(file, 'not json');
  assert.throws(() => claudeChildSettings('example-child', { hook: false, settings: { route: 'example-router', values: [file] } }), /route example-router's --settings file .* is not JSON/);
  fs.writeFileSync(file, '[1,2]');
  assert.throws(() => claudeChildSettings('example-child', { hook: false, settings: { route: 'example-router', values: [file] } }), /is not a JSON object of settings/);
  // The leading brace decides between JSON and a path, as it does for Claude Code itself.
  assert.throws(() => claudeChildSettings('example-child', { hook: false, settings: { route: 'example-router', values: ['{"apiKeyHelper":'] } }), /route example-router's --settings is inline JSON that is not JSON/);
});
