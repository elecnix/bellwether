// Claude Code skips a plugin server for 15 minutes after any process on the
// machine failed to connect it, and a session that skipped it at its start
// never connects it (issue #860). These cases read Claude Code's own logs and
// transcript entries as Claude Code writes them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PLUGIN_FAILURE_WINDOW_MS, mcpLogDir, pluginCacheWindow, pluginChannelServers, recentFailure, skippedServers } from '../../src/core/plugin-cache.ts';

const MINUTE = 60_000;

/** A Claude Code config directory with one installed plugin, and an MCP log root. */
function machine(): { env: NodeJS.ProcessEnv; root: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-plugin-cache-'));
  const config = path.join(base, 'claude');
  const install = path.join(config, 'plugins', 'cache', 'example-market', 'bellwether', '0.1.0');
  fs.mkdirSync(path.join(install, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(install, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'bellwether', mcpServers: { bellwether: { command: 'node', args: ['channel.js'] } } }));
  fs.writeFileSync(path.join(config, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'bellwether@example-market': [{ installPath: install, version: '0.1.0' }] } }));
  const root = path.join(base, 'logs');
  fs.mkdirSync(root, { recursive: true });
  return { env: { CLAUDE_CONFIG_DIR: config }, root };
}

/** The log Claude Code writes for one process's try of a server. */
function logTry(root: string, project: string, server: string, startedAt: number, lines: { at: number; debug: string }[]): void {
  const dir = path.join(root, project, mcpLogDir(server));
  fs.mkdirSync(dir, { recursive: true });
  const name = `${new Date(startedAt).toISOString().replace(/[:.]/g, '-')}.jsonl`;
  fs.writeFileSync(path.join(dir, name), lines.map((line) => JSON.stringify({ debug: line.debug, timestamp: new Date(line.at).toISOString(), sessionId: 'example-session', cwd: '/tmp' })).join('\n') + '\n');
}

test('a launch names the Claude Code servers of each plugin channel it loads', () => {
  const { env } = machine();
  assert.deepEqual(pluginChannelServers(['plugin:bellwether@example-market', 'server:other', 'plugin:missing@example-market'], env), ['plugin:bellwether:bellwether']);
});

test('a failed try in any project keeps the server skipped for 15 minutes after the failure', () => {
  const { env, root } = machine();
  const now = Date.parse('2026-12-17T14:33:56.000Z');
  const failedAt = Date.parse('2026-12-17T14:21:06.672Z');
  logTry(root, '-private-tmp', 'plugin:bellwether:bellwether', failedAt - 9, [
    { at: failedAt, debug: 'Starting connection with timeout of 30000ms' },
    { at: failedAt, debug: 'Connection failed after 9ms, 9ms of it awake (ENOENT): Executable not found in $PATH: "node"' },
  ]);
  const window = pluginCacheWindow(['plugin:bellwether@example-market'], now, { root, env });
  assert.ok(window, 'the failure 12 minutes ago still holds');
  assert.equal(window.server, 'plugin:bellwether:bellwether');
  assert.equal(window.failedAt, new Date(failedAt).toISOString());
  assert.equal(window.clearAt, new Date(failedAt + PLUGIN_FAILURE_WINDOW_MS).toISOString());
  assert.match(window.error, /Executable not found/);
  assert.equal(pluginCacheWindow(['plugin:bellwether@example-market'], failedAt + PLUGIN_FAILURE_WINDOW_MS + 1, { root, env }), undefined, 'the window has passed');
});

test('a try that connected, or a failure older than the window, keeps nothing skipped', () => {
  const { root } = machine();
  const now = Date.parse('2026-12-17T15:00:00.000Z');
  logTry(root, '-Users-someone-work', 'plugin:bellwether:bellwether', now - 2 * MINUTE, [{ at: now - 2 * MINUTE, debug: 'Successfully connected (transport: stdio) in 185ms' }]);
  logTry(root, '-private-tmp', 'plugin:bellwether:bellwether', now - 20 * MINUTE, [{ at: now - 20 * MINUTE, debug: 'Connection failed (ENOENT): Executable not found in $PATH: "node"' }]);
  assert.equal(recentFailure('plugin:bellwether:bellwether', now, root), undefined);
});

test('the transcript tells a cached skip from a failure of its own', () => {
  const at = '2026-12-17T14:34:03.131Z';
  const lines = [
    JSON.stringify({ type: 'user', timestamp: at, message: { content: 'failedMcpServers is only a word here' } }),
    JSON.stringify({
      type: 'attachment',
      timestamp: at,
      attachment: {
        type: 'deferred_tools_delta',
        failedMcpServers: [
          { name: 'plugin:bellwether:bellwether', error: 'Skipping connection (recent failure cached; retries automatically in 15 min, or edit the plugin config to retry now)' },
          { name: 'linear-tickets', error: 'Executable not found in $PATH: "bun"' },
        ],
      },
    }),
  ];
  assert.deepEqual(skippedServers(lines), [
    { name: 'plugin:bellwether:bellwether', error: 'Skipping connection (recent failure cached; retries automatically in 15 min, or edit the plugin config to retry now)', at, cached: true },
    { name: 'linear-tickets', error: 'Executable not found in $PATH: "bun"', at, cached: false },
  ]);
});
