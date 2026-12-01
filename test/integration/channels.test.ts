// Tier 2: the user-level channel list as a person meets it, in processes of
// their own: `bellwether channels add`, `list` and `remove` write and read one
// file in Bellwether's home, and `bellwether doctor` names that file and every
// entry in it (issue #561). A line no launch could load fails doctor rather
// than stopping every session on the machine.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { channelsPath } from '../../src/core/channels.ts';
import { bellwetherHome } from '../../src/core/paths.ts';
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

test('channels add writes the file every session reads, list prints it, and remove takes an entry out', async (t) => {
  const { root } = isolate(t, 'bellwether-channels-cli-');
  const env = envFor(root, path.join(root, 'herdr.sock'));
  const file = channelsPath(bellwetherHome());

  const added = await run(['channels', 'add', 'server:example-inbox'], env);
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} now lists server:example-inbox`));
  assert.equal(fs.readFileSync(file, 'utf8'), 'server:example-inbox\n', 'one entry per line');

  const second = await run(['channels', 'add', 'plugin:example-inbox@example-owner'], env);
  assert.equal(second.status, 0, second.stderr);
  const listed = await run(['channels', 'list'], env);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout.split('\n')[0], file, 'list names the file it read');
  assert.match(listed.stdout, /^ {2}server:example-inbox$/m);
  assert.match(listed.stdout, /^ {2}plugin:example-inbox@example-owner$/m);

  const refused = await run(['channels', 'add', 'server:bellwether'], env);
  assert.notEqual(refused.status, 0, 'Bellwether\'s own entry is refused');
  assert.match(refused.stderr, /server:bellwether names Bellwether itself, and Bellwether puts `server:bellwether` on every Claude Code child's launch line/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'server:example-inbox\nplugin:example-inbox@example-owner\n', 'a refused add writes nothing');

  const removed = await run(['channels', 'remove', 'server:example-inbox'], env);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), 'plugin:example-inbox@example-owner\n');
});

test('doctor shows the channel list and the file it read, and fails on a line no launch loads', async (t) => {
  const { root } = isolate(t, 'bellwether-channels-doctor-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  const env = envFor(root, herdr.socketPath);
  const file = channelsPath(bellwetherHome());

  const first = await run(['doctor'], env);
  assert.match(first.stdout, new RegExp(`^ {2}info {2}channels: ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} does not exist`, 'm'), first.stdout);

  fs.mkdirSync(bellwetherHome(), { recursive: true });
  fs.writeFileSync(file, 'server:example-inbox\nextension:npm:example-tools\nnot an entry\n');
  const second = await run(['doctor'], env);
  assert.match(second.stdout, new RegExp(`ok {4}channels: ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} loads server:example-inbox, extension:npm:example-tools into every session Bellwether starts or restarts`, 'm'), second.stdout);
  assert.match(second.stdout, /ok {4}channel server:example-inbox in .*channels\.txt: Claude Code loads it/, second.stdout);
  assert.match(second.stdout, /ok {4}channel extension:npm:example-tools in .*channels\.txt: pi loads it/, second.stdout);
  assert.match(second.stdout, /fail {2}channel line 3 in .*channels\.txt \(not an entry\): it names no entry/, second.stdout);
  assert.notEqual(second.status, 0, 'a line no launch could load fails doctor, so the release gate stops on it');

  fs.writeFileSync(file, 'server:bellwether\n');
  const third = await run(['doctor'], env);
  assert.match(third.stdout, /fail {2}channel server:bellwether in .*channels\.txt: server:bellwether names Bellwether itself/, 'an entry that duplicates Bellwether\'s own fails doctor with the sentence');
});
