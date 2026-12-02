// Tier 2, issue #606: a Claude Code plugin install runs from Claude Code's
// plugin cache, a copy of the repository where nothing installs node_modules.
// The server the manifest declares must start there from that tree alone,
// answer the MCP handshake, and reach a daemon of the same copy. A server that
// needs an install beside it exits before the handshake, and the plugin's
// tools never appear.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { lockPath } from '../../src/daemon/lock.ts';
import { removeTree } from '../fixtures/tree.ts';

const repository = path.resolve(import.meta.dirname, '../..');

/** What a checkout builds or installs, and what Claude Code's copy never holds. */
const NOT_INSTALLED = new Set(['.git', 'node_modules', 'dist', '_site']);

/** Copy the tree the way a marketplace install does: everything tracked, and nothing a checkout made. */
function copyInstall(from: string, to: string): void {
  fs.cpSync(from, to, {
    recursive: true,
    filter: (source) => {
      const top = path.relative(from, source).split(path.sep)[0] ?? '';
      return !NOT_INSTALLED.has(top);
    },
  });
}

/** The command the plugin's own manifest declares, with the plugin root filled in. */
function declaredServer(root: string): { command: string; args: string[] } {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')) as {
    mcpServers: Record<string, { command: string; args?: string[] }>;
  };
  const server = manifest.mcpServers['bellwether'];
  assert.ok(server, 'the manifest declares the bellwether server');
  const expand = (value: string): string => value.split('${CLAUDE_PLUGIN_ROOT}').join(root);
  return { command: expand(server.command), args: (server.args ?? []).map(expand) };
}

/** A path with its symlinks resolved, so a temporary directory Apple reports under /private compares equal. */
function real(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

test('a plugin install with no node_modules starts its server and reaches its own daemon', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-plugin-install-'));
  const install = path.join(root, 'cache', 'elecnix-plugins', 'bellwether', '0.1.27');
  fs.mkdirSync(install, { recursive: true });
  copyInstall(repository, install);
  assert.equal(fs.existsSync(path.join(install, 'node_modules')), false, 'a marketplace install holds no node_modules');

  const server = declaredServer(install);
  const file = server.args[0] ?? '';
  assert.ok(fs.existsSync(file), `the manifest names ${file}, which the install holds`);
  assert.ok(real(file).startsWith(`${real(install)}${path.sep}`), `the manifest names a file of the install: ${file}`);

  const home = path.join(root, 'home');
  const env: Record<string, string> = {
    PATH: `${path.dirname(process.execPath)}:${process.env['PATH'] ?? ''}`,
    HOME: root,
    BELLWETHER_HOME: home,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CLAUDE_CODE_SESSION_ID: '5b0f3c31-6a4e-4a2f-9c2d-1f3b5a7c9e01',
    HERDR_SOCKET_PATH: path.join(root, 'no-such-herdr.sock'),
  };
  const version = (JSON.parse(fs.readFileSync(path.join(repository, 'package.json'), 'utf8')) as { version: string }).version;
  const client = new Client({ name: 'probe', version: '0.0.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({ command: server.command, args: server.args, env, cwd: root, stderr: 'pipe' });
  let complaint = '';
  transport.stderr?.on('data', (chunk: Buffer) => {
    complaint += chunk.toString();
  });
  try {
    try {
      await client.connect(transport);
    } catch (error) {
      throw new Error(`${server.command} ${server.args.join(' ')} never answered the handshake from ${install}: ${(error as Error).message}\n${complaint}`);
    }
    assert.equal(client.getServerVersion()?.version, version, 'the server reads the install manifest above the bundles');

    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of ['agent_spawn', 'agent_list']) {
      assert.ok(names.includes(name), `the server offers ${name}: ${names.join(', ')}`);
    }
    const answer = await client.callTool({ name: 'agent_list', arguments: {} });
    assert.match(JSON.stringify(answer.content), /No children yet/, 'a tool call reaches the daemon');

    const lock = JSON.parse(fs.readFileSync(lockPath(home), 'utf8')) as { entry?: string };
    assert.ok(lock.entry, 'the daemon wrote its lock');
    assert.ok(real(lock.entry).startsWith(`${real(install)}${path.sep}`), `the daemon runs from the install: ${lock.entry}`);
  } finally {
    await client.close().catch(() => undefined);
    await removeTree(root);
  }
});
