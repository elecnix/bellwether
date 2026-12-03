// A watch the daemon owns (issue #595): a preset that says `owner: "daemon"`
// makes the daemon start the watch at its own start, keep it across a
// restart, refuse it to a session, and drop it once the preset goes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emptyParent, saveParent } from '../../src/core/registry.ts';
import { store } from '../../src/core/store/index.ts';
import { DAEMON_OWNER } from '../../src/core/watches.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon, type Daemon } from '../../src/daemon/server.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';
import { writePlugin } from '../fixtures/fake-plugin.ts';

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(store().watches().map((record) => [record.ownerId, record.watchState, record.watchStateReason]))}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function setEnv(t: test.TestContext, name: string, value: string): void {
  const saved = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  });
}

function writePresets(file: string, presets: Record<string, unknown>): void {
  fs.writeFileSync(file, JSON.stringify({ presets }), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

const daemonWatches = () => store().watches().filter((record) => record.ownerId === DAEMON_OWNER);

test('a preset the daemon owns starts at the daemon start, survives a restart once, is refused to a session, and goes with its preset', async (t) => {
  const { root, home } = isolate(t, 'bellwether-daemon-watch-');
  const plugins = path.join(root, 'plugins');
  fs.mkdirSync(plugins, { mode: 0o700 });
  setEnv(t, 'BELLWETHER_PLUGINS', plugins);
  const presets = path.join(root, 'watches.json');
  setEnv(t, 'BELLWETHER_WATCHES', presets);
  writePlugin(plugins, 'example-machine', { runnable: true, exclusive: 'machine', tools: {} });
  writePresets(presets, { 'example-spawner': { plugin: 'example-machine', params: {}, owner: 'daemon', mayResume: true } });
  const fake = await startFakeHerdr({ respond: (request) => fakeWorld('w1').respond(request) });
  setEnv(t, 'HERDR_SOCKET_PATH', fake.socketPath);
  t.after(() => fake.stop());
  const socketPath = path.join(home, 'daemon.sock');
  let daemon: Daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  t.after(() => daemon.close());

  const [first] = await until('the daemon-owned watch', () => (daemonWatches()[0]?.watchState === 'running' ? daemonWatches() : undefined));
  assert.equal(first?.preset, 'example-spawner');
  assert.equal(first?.name, 'example-spawner');
  assert.equal(first?.visibility, 'machine', 'a watch the daemon owns serves the machine');
  const trace = path.join(home, 'watches', String(first?.id), 'state', 'trace.log');
  await until('the first init', () => /init run=1 .*owner=daemon machines= secrets=/.test(fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : ''));

  const session = `parent-${path.basename(root)}`;
  saveParent(emptyParent('claude-code', session, root, { paneId: 'w1:p0', workspaceId: 'w1' }));
  const parent = await DaemonClient.connect({ harness: 'claude-code', session, cwd: root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: fake.socketPath }, { socketPath, home, spawn: false });
  await assert.rejects(parent.tool('watch_add', { preset: 'example-spawner' }), /belongs to the daemon/);
  await parent.close();

  await daemon.close();
  daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  await until('the second run', () => /init run=2 /.test(fs.readFileSync(trace, 'utf8')));
  assert.deepEqual(daemonWatches().map((record) => record.id), [first?.id], 'a restart keeps the one watch and adds no second');

  await daemon.close();
  writePresets(presets, {});
  daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  await until('the watch to go with its preset', () => daemonWatches().length === 0);
});
