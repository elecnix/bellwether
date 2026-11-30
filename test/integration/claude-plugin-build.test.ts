// Tier 2, issue #449: a Claude Code plugin install has no .git and no
// dist/build.json, so the commit its adapter reports comes from Claude Code's
// own plugin record. This starts the channel server from a copy laid out the
// way Claude Code installs one, then asks the daemon it started what build the
// session runs, and runs doctor to see the warning a person would read.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { daemonSessions } from '../../src/daemon/client.ts';
import { DAEMON_PROTOCOL } from '../../src/daemon/protocol.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { makeInstall } from '../fixtures/installs.ts';
import { removeTree } from '../fixtures/tree.ts';

const COMMIT = '3333333333333333333333333333333333333333';
const CLI = path.resolve(import.meta.dirname, '../../src/cli.ts');

interface Lab {
  root: string;
  home: string;
  config: string;
  env: Record<string, string>;
  server: string;
}

/** A plugin install as Claude Code lays one out, and the record that names its commit. */
function lab(pluginVersion = '0.1.16'): Lab {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-plugin-build-'));
  const install = makeInstall(root, 'plugin', '0.1.16', DAEMON_PROTOCOL);
  fs.cpSync(path.resolve(import.meta.dirname, '../../bin'), path.join(install.root, 'bin'), { recursive: true });
  const config = path.join(root, 'claude');
  const plugins = path.join(config, 'plugins', 'installed_plugins.json');
  fs.mkdirSync(path.dirname(plugins), { recursive: true });
  fs.writeFileSync(plugins, JSON.stringify({ version: 2, plugins: { 'bellwether@elecnix-plugins': [{ scope: 'user', installPath: install.root, version: pluginVersion, gitCommitSha: COMMIT }] } }));
  const home = path.join(root, 'home');
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    HOME: root,
    BELLWETHER_HOME: home,
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_SESSION_ID: '7a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d',
    HERDR_SOCKET_PATH: path.join(root, 'no-such-herdr.sock'),
  };
  return { root, home, config, env, server: path.join(install.root, 'bin', 'bellwether-mcp.js') };
}

async function until<T>(what: string, check: () => T | undefined | Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
}

async function closeLab(room: Lab): Promise<void> {
  await stopDaemonsUnder(room.root, room.home);
  await removeTree(room.root);
}

test("a Claude Code plugin adapter names the commit its plugin record holds, and doctor reads it", async () => {
  const room = lab();
  const child = spawn(process.execPath, [room.server], { env: room.env, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    const reply = await until('the session in the daemon list', async () => {
      if (!fs.existsSync(path.join(room.home, 'daemon.sock'))) return undefined;
      const answer = await daemonSessions(path.join(room.home, 'daemon.sock')).catch(() => undefined);
      return answer?.sessions.length ? answer : undefined;
    });
    assert.ok(reply, 'the daemon answered');
    const [session] = reply.sessions;
    assert.ok(session, 'the channel connected to its daemon');
    assert.equal(session.harness, 'claude-code');
    assert.equal(session.build, COMMIT.slice(0, 12), 'the adapter reports the commit the plugin record names');
    // The daemon ran from the same copy, so both sides of the comparison name it.
    assert.equal(reply.daemon.build, COMMIT.slice(0, 12));

    // Doctor, from this checkout, warns once about the plugin being older than the daemon it is asking.
    const plugins = path.join(room.config, 'plugins', 'installed_plugins.json');
    const record = JSON.parse(fs.readFileSync(plugins, 'utf8')) as { plugins: Record<string, { version: string }[]> };
    for (const entry of record.plugins['bellwether@elecnix-plugins'] ?? []) entry.version = '0.1.8';
    fs.writeFileSync(plugins, JSON.stringify(record));
    const doctor = spawnSync(process.execPath, [CLI, 'doctor'], { env: room.env, encoding: 'utf8', timeout: 60_000 });
    const warning = doctor.stdout.split('\n').filter((line) => line.startsWith('  warn  claude plugin:'));
    assert.equal(warning.length, 1, doctor.stdout);
    assert.match(warning[0] as string, /bellwether@elecnix-plugins 0\.1\.8 \(user scope, commit 333333333333\) is older than the daemon, 0\.1\.16 \(commit 333333333333\)\. Run claude plugin marketplace update elecnix-plugins && claude plugin update bellwether@elecnix-plugins/);
  } finally {
    child.stdin?.end();
    child.kill('SIGKILL');
    await closeLab(room);
  }
});
