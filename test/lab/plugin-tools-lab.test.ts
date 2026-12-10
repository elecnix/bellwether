// Tier 3: a model calls a plugin tool that appeared after its session started
// (docs/design/watch-plugins.md, "The changing tool list"). Real Claude Code
// and real pi run against the lab's scripted model endpoints, with a
// Bellwether daemon on a home of the case's own. The scripted model first
// calls watch_add for the fake plugin, which registers `example-fake__echo`
// while the session runs. Its next request must offer that tool, and the model
// then calls it. The case reads the requests the harness sent, so it proves
// the harness took the new list, not only that a bundle holds the strings.
//
// A machine without Claude Code or pi skips that harness's case, so CI stays
// green. The harness gets a key the endpoint never checks, so no account is
// spent.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startDaemon } from '../../src/daemon/server.ts';
import { writePlugin } from '../fixtures/fake-plugin.ts';
import { piAvailability } from './harness-probe.ts';
import { startScriptedModels, type RecordedModelRequest, type ScriptedReply } from './scripted-models.ts';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '..', '..');

async function available(binary: string): Promise<boolean> {
  try {
    await run(binary, ['--version'], { timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

/** Run a harness with its standard input closed, so print mode never waits for one, and answer what it printed. */
function harness(binary: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${binary} did not finish within ${RUN_MS / 1000} s:\n${out.slice(-4_000)}`));
    }, RUN_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${binary} exited with ${code}:\n${out.slice(-4_000)}`));
    });
  });
}

/** How long one harness run may take on a loaded machine. */
const RUN_MS = 120_000;
const PLUGIN_TOOL = 'example-fake__echo';

/** The tool names a request offers, in either API's shape. */
function offered(request: RecordedModelRequest): string[] {
  const tools = Array.isArray(request.body?.['tools']) ? (request.body['tools'] as Record<string, unknown>[]) : [];
  return tools.map((tool) => String((tool['function'] as { name?: unknown } | undefined)?.name ?? tool['name'] ?? ''));
}

/** The results the conversation already holds, in either API's shape. */
function results(request: RecordedModelRequest): string[] {
  const messages = Array.isArray(request.body?.['messages']) ? (request.body['messages'] as Record<string, unknown>[]) : [];
  const out: string[] = [];
  for (const message of messages) {
    if (message['role'] === 'tool') out.push(JSON.stringify(message['content']));
    if (Array.isArray(message['content'])) for (const block of message['content'] as Record<string, unknown>[]) if (block['type'] === 'tool_result') out.push(JSON.stringify(block['content']));
  }
  return out;
}

/**
 * The model's script: add the watch, then call its tool once it is offered,
 * then stop. A turn that is offered no plugin tool after the watch answers in
 * text, which the case reads as the failure it is.
 */
function script(prefix: string): (request: RecordedModelRequest) => ScriptedReply {
  return (request) => {
    if (!request.path.includes('/messages') && !request.path.includes('/chat/completions')) return { text: 'ok' };
    const names = offered(request);
    const done = results(request);
    if (!names.length) return { text: 'ok' };
    if (done.length === 0) return { tool: { name: `${prefix}watch_add`, input: { plugin: 'example-fake', params: { items: [] }, name: 'example-lab' } } };
    if (done.length === 1) return names.includes(`${prefix}${PLUGIN_TOOL}`) ? { tool: { name: `${prefix}${PLUGIN_TOOL}`, input: { text: 'from the lab' } } } : { text: 'the plugin tool was not offered' };
    return { text: 'done' };
  };
}

/**
 * The same script for a Claude Code that defers MCP tools behind its tool
 * search, as it does by default: the model searches for each tool by name
 * before it calls it, so the second search finds a tool registered mid-session.
 */
function searchingScript(prefix: string): (request: RecordedModelRequest) => ScriptedReply {
  return (request) => {
    if (!request.path.includes('/messages')) return { text: 'ok' };
    const names = offered(request);
    const done = results(request);
    if (!names.length) return { text: 'ok' };
    if (done.length === 0) return { tool: { name: 'ToolSearch', input: { query: `select:${prefix}watch_add` } } };
    if (done.length === 1) return { tool: { name: `${prefix}watch_add`, input: { plugin: 'example-fake', params: { items: [] }, name: 'example-lab' } } };
    if (done.length === 2) return { tool: { name: 'ToolSearch', input: { query: `select:${prefix}${PLUGIN_TOOL}` } } };
    if (done.length === 3) return names.includes(`${prefix}${PLUGIN_TOOL}`) ? { tool: { name: `${prefix}${PLUGIN_TOOL}`, input: { text: 'from the lab' } } } : { text: 'the plugin tool was not found' };
    return { text: 'done' };
  };
}

/** A daemon, a plugin directory with the fake plugin, and a scripted endpoint, all under one root. */
async function setup(t: test.TestContext, prefix: string, searching = false): Promise<{ root: string; home: string; socket: string; plugins: string; models: Awaited<ReturnType<typeof startScriptedModels>> }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-lab-tools-'));
  const home = path.join(root, 'home');
  const plugins = path.join(root, 'plugins');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(plugins, { mode: 0o700 });
  writePlugin(plugins, 'example-fake', { runnable: true });
  const socket = path.join(home, 'daemon.sock');
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'], plugins: process.env['BELLWETHER_PLUGINS'] };
  process.env['BELLWETHER_HOME'] = home;
  process.env['BELLWETHER_DAEMON_SOCKET'] = socket;
  process.env['BELLWETHER_PLUGINS'] = plugins;
  const daemon = await startDaemon({ socketPath: socket, home, pruneEveryMs: false });
  const models = await startScriptedModels({ text: 'ok' }, { script: searching ? searchingScript(prefix) : script(prefix) });
  t.after(async () => {
    await models.stop();
    await daemon.close();
    for (const [key, value] of [['BELLWETHER_HOME', saved.home], ['BELLWETHER_DAEMON_SOCKET', saved.socket], ['BELLWETHER_PLUGINS', saved.plugins]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, home, socket, plugins, models };
}

/** What the case proves from the requests: the tool was offered after the watch, then called, then answered. */
function proven(requests: RecordedModelRequest[], prefix: string): void {
  const turns = requests.filter((request) => offered(request).length > 0);
  const first = turns[0];
  assert.ok(first, 'the harness asked the endpoint at least once');
  assert.ok(!offered(first).includes(`${prefix}${PLUGIN_TOOL}`), 'the plugin tool was not there when the session started');
  const after = turns.find((request) => offered(request).includes(`${prefix}${PLUGIN_TOOL}`));
  assert.ok(after, `a request after watch_add offered ${prefix}${PLUGIN_TOOL}; the harness offered ${offered(turns.at(-1) as RecordedModelRequest).join(', ')}`);
  const answered = turns.find((request) => results(request).some((result) => result.includes('echo: from the lab')));
  assert.ok(answered, 'the conversation holds the plugin tool\'s answer');
}

// The pi case loads Bellwether's extension, so the pi it runs must be at or
// past the extension's floor: a stale 0.61.1 earlier on PATH would run the
// case against an API it does not have and fail in the wrong place. The probe
// names the path and the version it found, so a skip says which pi was too old.
const claude = await available('claude');
const pi = await piAvailability();
const piBinary = pi.skip === false ? pi.binary : 'pi';

async function claudeCase(t: test.TestContext, searching: boolean): Promise<void> {
  const { root, home, socket, plugins, models } = await setup(t, 'mcp__bellwether__', searching);
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const config = path.join(root, 'mcp.json');
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { bellwether: { command: process.execPath, args: [path.join(repo, 'bin', 'bellwether-mcp.js')], env: { BELLWETHER_HOME: home, BELLWETHER_DAEMON_SOCKET: socket, BELLWETHER_PLUGINS: plugins } } } }));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    HOME: root,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    ANTHROPIC_BASE_URL: models.url,
    ANTHROPIC_API_KEY: 'test-key-from-the-lab',
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // Off, the request offers every MCP tool outright; on, as by default, the model finds each with ToolSearch.
    ...(searching ? {} : { ENABLE_TOOL_SEARCH: 'false' }),
  };
  await harness('claude', ['-p', '--mcp-config', config, '--strict-mcp-config', '--allowedTools', 'mcp__bellwether', '--', 'example: add the watch, then use its tool'], { env, cwd: work });
  proven(models.requests, 'mcp__bellwether__');
}

test('Claude Code calls a plugin tool that a watch added after its session started', { skip: claude ? false : 'no claude on PATH' }, (t) => claudeCase(t, false));

test('Claude Code with its tool search finds and calls a plugin tool added after its session started', { skip: claude ? false : 'no claude on PATH' }, (t) => claudeCase(t, true));

test('pi calls a plugin tool that a watch added after its session started', { skip: pi.skip }, async (t) => {
  const { root, home, socket, plugins, models } = await setup(t, '');
  const work = path.join(root, 'work');
  const agent = path.join(root, 'pi-agent');
  fs.mkdirSync(work);
  fs.mkdirSync(agent);
  fs.writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'example-lab': { baseUrl: `${models.url}/v1`, api: 'openai-completions', apiKey: 'test-key-from-the-lab', models: [{ id: 'example-model', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
  const extension = path.join(repo, 'src', 'integrations', 'pi', 'extension.ts');
  const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'], HOME: root, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', BELLWETHER_HOME: home, BELLWETHER_DAEMON_SOCKET: socket, BELLWETHER_PLUGINS: plugins };
  await harness(piBinary, ['-p', '--no-session', '--no-skills', '--no-context-files', '--no-builtin-tools', '-ne', '-e', extension, '--provider', 'example-lab', '--model', 'example-model', 'example: add the watch, then use its tool'], { env, cwd: work });
  proven(models.requests, '');
});

