// Tier 2: the machine's channel configuration as a person meets it, in
// processes of their own: `bellwether channels add`, `list` and `remove` read
// and write the JSON file the whole machine's sessions load, one list per
// harness (issue #572). A file that does not parse, a misfiled entry and an
// unattributed line from the 0.1.25 text file never stop a session; `doctor`
// names each one with its place in the file.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { configPath, legacyChannelsPath } from '../../src/core/channel-config.ts';
import { bellwetherHome } from '../../src/core/paths.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { isolate } from '../fixtures/isolated.ts';

const CLI = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

function run(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

/** A PATH with a herdr that lists no saved machine, so doctor asks no machine anything. */
function fakeBin(root: string): string {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'herdr'), '#!/bin/sh\nprintf "%s\\n" "[]"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  return bin;
}

function envFor(root: string, socketPath: string): NodeJS.ProcessEnv {
  return { ...process.env, PATH: `${fakeBin(root)}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HERDR_SOCKET_PATH: socketPath };
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
}

test('channels add files an entry under the harness it names, list prints each section, and remove takes one out', async (t) => {
  const { root } = isolate(t, 'bellwether-channels-cli-');
  const env = envFor(root, path.join(root, 'herdr.sock'));
  const file = configPath();

  const added = await run(['channels', 'add', 'claude', 'server:example-inbox'], env);
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} now lists server:example-inbox under claude`));
  assert.deepEqual(readJson(file), { harnesses: { claude: { channels: ['server:example-inbox'] } } }, 'the entry goes under the harness the command named');

  const second = await run(['channels', 'add', 'pi', 'extension:npm:example-tools'], env);
  assert.equal(second.status, 0, second.stderr);

  const listed = await run(['channels', 'list'], env);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout.split('\n')[0], file, 'list names the file it read');
  assert.match(listed.stdout, /^ {2}claude$/m);
  assert.match(listed.stdout, /^ {4}server:example-inbox$/m);
  assert.match(listed.stdout, /^ {2}pi$/m);
  assert.match(listed.stdout, /^ {4}extension:npm:example-tools$/m);

  const one = await run(['channels', 'list', 'claude'], env);
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, /^ {4}server:example-inbox$/m);
  assert.doesNotMatch(one.stdout, /extension:npm:example-tools/, 'a harness argument prints that section alone');

  const refused = await run(['channels', 'add', 'claude', 'extension:builtin:mcp'], env);
  assert.notEqual(refused.status, 0, 'an entry under the wrong harness is refused');
  assert.match(refused.stderr, /extension:builtin:mcp reads as a pi entry, and Claude Code takes `server:<name>` or `plugin:<name>@<marketplace>`\. Run `bellwether channels add pi extension:builtin:mcp` instead\./);
  assert.deepEqual(readJson(file), { harnesses: { claude: { channels: ['server:example-inbox'] }, pi: { channels: ['extension:npm:example-tools'] } } }, 'a refused add writes nothing');

  const own = await run(['channels', 'add', 'claude', 'server:bellwether'], env);
  assert.notEqual(own.status, 0, 'Bellwether\'s own entry is refused');
  assert.match(own.stderr, /server:bellwether names Bellwether itself, and Bellwether puts `server:bellwether` on every Claude Code child's launch line/);

  const removed = await run(['channels', 'remove', 'claude', 'server:example-inbox'], env);
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(readJson(file), { harnesses: { claude: { channels: [] }, pi: { channels: ['extension:npm:example-tools'] } } });
});

test('the 0.1.25 one-argument form is refused with the command to run', async (t) => {
  const { root } = isolate(t, 'bellwether-channels-one-arg-');
  const env = envFor(root, path.join(root, 'herdr.sock'));
  const file = configPath();

  const added = await run(['channels', 'add', 'plugin:example-inbox@example-marketplace'], env);
  assert.notEqual(added.status, 0);
  assert.match(added.stderr, /bellwether channels add takes the harness before the entry\. plugin:example-inbox@example-marketplace is a Claude Code entry: run `bellwether channels add claude plugin:example-inbox@example-marketplace`\./);
  assert.equal(fs.existsSync(file), false, 'the refusal writes no file');

  const removed = await run(['channels', 'remove', 'extension:npm:example-tools'], env);
  assert.notEqual(removed.status, 0);
  assert.match(removed.stderr, /bellwether channels remove takes the harness before the entry\. extension:npm:example-tools is a pi entry: run `bellwether channels remove pi extension:npm:example-tools`\./);
});

test('doctor names a misfiled entry and an unattributed line with its place in the file', async (t) => {
  const { root } = isolate(t, 'bellwether-channels-doctor-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  const env = envFor(root, herdr.socketPath);
  const file = configPath();

  const first = await run(['doctor'], env);
  assert.match(first.stdout, new RegExp(`^ {2}info {2}channels: ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} does not exist`, 'm'), first.stdout);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ harnesses: { claude: { channels: ['server:example-inbox', 'extension:builtin:mcp'] } }, unattributed: ['# a note'] }, null, 2)}\n`);
  const second = await run(['doctor'], env);
  assert.match(second.stdout, new RegExp(`ok {4}channels: ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} loads server:example-inbox into every Claude Code session`), second.stdout);
  assert.match(second.stdout, /fail {2}harnesses\.claude\.channels: extension:builtin:mcp reads as a pi entry, .*Run `bellwether channels remove claude extension:builtin:mcp` and `bellwether channels add pi extension:builtin:mcp`\./, second.stdout);
  assert.match(second.stdout, /fail {2}unattributed: # a note loaded nothing in 0\.1\.25, and no launch loads it now\. Delete the line\./, second.stdout);
  assert.notEqual(second.status, 0, 'a problem fails doctor, so the release gate stops on it');

  fs.writeFileSync(file, '{\n  "harnesses": {\n    "claude": {\n      channels: []\n');
  const third = await run(['doctor'], env);
  assert.match(third.stdout, /fail {2}channels: .*config\.json does not parse \(line 4, column 7\)\. Every session loads only the channels its own launch line names until it does\./, third.stdout);
});

test('the first command after the upgrade moves the 0.1.25 text file, and the old file is gone', async (t) => {
  const { root } = isolate(t, 'bellwether-channels-migrate-');
  const env = envFor(root, path.join(root, 'herdr.sock'));
  const legacy = legacyChannelsPath(bellwetherHome());
  fs.mkdirSync(bellwetherHome(), { recursive: true });
  fs.writeFileSync(legacy, '# every session loads these\nserver:example-inbox\nextension:npm:example-tools\n');

  const moved = await run(['channels', 'add', 'claude', 'server:example-standup'], env);
  assert.equal(moved.status, 0, moved.stderr);
  assert.equal(fs.existsSync(legacy), false, 'the text file is gone once the JSON file has its lines');
  assert.deepEqual(readJson(configPath()), {
    harnesses: {
      claude: { channels: ['server:example-inbox', 'server:example-standup'] },
      pi: { channels: ['extension:npm:example-tools'] },
    },
    unattributed: ['# every session loads these'],
  }, 'each entry filed where 0.1.25 loaded it, and the comment kept for a person to delete');

  // Nothing reads the old file any more, so a second command adds nothing twice.
  const listed = await run(['channels', 'list'], env);
  assert.equal(listed.status, 1, 'the unattributed comment still fails the list');
  assert.match(listed.stdout, /^ {2}unattributed$/m);
  assert.match(listed.stdout, /^ {4}# every session loads these {2}\(.*loaded nothing in 0\.1\.25.*\)$/m);
});

test('a daemon moves the 0.1.25 text file at its first start, before any launch reads it', async (t) => {
  const { home } = isolate(t, 'bellwether-channels-daemon-');
  const legacy = legacyChannelsPath(home);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(legacy, 'server:example-inbox\nextension:npm:example-tools\n');
  const log: string[] = [];
  const daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), home, idleMs: 300_000, log: (line) => log.push(line) });
  t.after(async () => {
    await daemon.close();
  });
  assert.equal(fs.existsSync(legacy), false, 'the daemon deletes the old file once the new one holds its lines');
  assert.deepEqual(readJson(configPath()), { harnesses: { claude: { channels: ['server:example-inbox'] }, pi: { channels: ['extension:npm:example-tools'] } } }, 'each entry filed under the harness that loaded it in 0.1.25');
  assert.ok(log.some((line) => line.startsWith('channels: moved ')), log.join('\n'));
});
