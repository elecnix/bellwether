// Claude Code's cache of a plugin server that failed to connect (issue #860).
// When a plugin MCP server fails to connect, Claude Code remembers the failure
// for the whole machine, and for 15 minutes every Claude Code process that
// starts skips that server. Its transcript lists the server as failed with
// "Skipping connection (recent failure cached ...)", and a running process
// never connects it later. A plugin channel skipped that way leaves the
// session without the channel until its harness starts again: a Bellwether
// restart that lands in the window brings the session back without its
// Bellwether channel, and nothing it holds reaches the session.
//
// Claude Code writes one log per server for each process that tries it, under
// its cache directory, as `<project>/mcp-logs-<server>/<start>.jsonl`, and the
// log of a failed try records `Connection failed`. This module reads those
// logs for the newest failure of each plugin server a launch loads, and the
// transcript entries in which Claude Code lists the servers it failed. It
// reads Claude Code's own records and never writes them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudePluginsFile, readPluginInstalls } from './version.ts';

/** How long Claude Code skips a plugin server after the server failed to connect. */
export const PLUGIN_FAILURE_WINDOW_MS = 15 * 60_000;

/** How long Claude Code may spend on one try before it records the failure: its connection timeout. */
const CONNECT_TIMEOUT_MS = 30_000;

/** The words Claude Code puts on a server it skipped for a cached failure. */
const CACHED_SKIP = /recent failure cached/i;

/** A plugin server that failed to connect recently enough for Claude Code to skip it at a start now. */
export interface PluginFailure {
  /** The server's name in Claude Code, `plugin:<plugin>:<server>`. */
  server: string;
  /** When the try failed, from the log line. */
  failedAt: string;
  /** When Claude Code tries the server again at a start, 15 minutes after the failure. */
  clearAt: string;
  /** What the log says of the failure. */
  error: string;
  /** The log the failure came from. */
  file: string;
}

/** A server Claude Code lists as failed in a session's transcript. */
export interface SkippedServer {
  name: string;
  error: string;
  /** When the transcript entry was written. */
  at?: string;
  /** Whether Claude Code skipped it for a failure some process cached, rather than failing it in this one. */
  cached: boolean;
}

/** Where Claude Code keeps its per-server MCP logs on this machine. */
export function claudeMcpLogRoot(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const home = env['HOME'] || os.homedir();
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'claude-cli-nodejs');
  if (platform === 'win32') return path.join(env['LOCALAPPDATA'] || path.join(home, 'AppData', 'Local'), 'claude-cli-nodejs', 'Cache');
  return path.join(env['XDG_CACHE_HOME'] || path.join(home, '.cache'), 'claude-cli-nodejs');
}

/** The directory name Claude Code logs a server under. */
export function mcpLogDir(server: string): string {
  return `mcp-logs-${server.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
}

function readObject(file: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Every server a plugin install declares, from its manifest or the file the manifest names. */
export function pluginServerNames(installPath: string): string[] {
  const manifest = readObject(path.join(installPath, '.claude-plugin', 'plugin.json'));
  const declared = manifest?.['mcpServers'];
  if (typeof declared === 'string') return Object.keys(objectOf(readObject(path.join(installPath, declared))?.['mcpServers']));
  if (declared !== undefined) return Object.keys(objectOf(declared));
  return Object.keys(objectOf(readObject(path.join(installPath, '.mcp.json'))?.['mcpServers']));
}

/**
 * The Claude Code server names of each `plugin:<name>@<marketplace>` entry on
 * a launch line, from the installs Claude Code records. An entry whose plugin
 * this machine does not record names no server.
 */
export function pluginChannelServers(channels: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const wanted = channels.filter((entry) => entry.startsWith('plugin:')).map((entry) => entry.slice('plugin:'.length));
  if (!wanted.length) return [];
  const installs = readPluginInstalls(claudePluginsFile(env));
  const servers: string[] = [];
  for (const id of wanted) {
    const plugin = id.split('@')[0] as string;
    for (const install of installs.filter((entry) => entry.id === id)) {
      for (const server of pluginServerNames(install.installPath)) servers.push(`plugin:${plugin}:${server}`);
    }
  }
  return [...new Set(servers)];
}

/** The start time a log's name gives, as Claude Code writes it: an ISO time with dashes for its colons and dot. */
function logStart(name: string): number | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.jsonl$/.exec(name);
  if (!match) return undefined;
  const at = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isNaN(at) ? undefined : at;
}

/** The newest failed try one log records, with its time and text. */
function failureIn(file: string): { at: number; error: string } | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  let found: { at: number; error: string } | undefined;
  for (const line of text.split('\n')) {
    if (!line.includes('Connection failed')) continue;
    let entry: Record<string, unknown>;
    try {
      entry = objectOf(JSON.parse(line));
    } catch {
      continue;
    }
    const said = [entry['debug'], entry['error'], entry['message']].find((value): value is string => typeof value === 'string' && value.startsWith('Connection failed'));
    const at = typeof entry['timestamp'] === 'string' ? Date.parse(entry['timestamp']) : Number.NaN;
    if (!said || Number.isNaN(at)) continue;
    if (!found || at >= found.at) found = { at, error: said };
  }
  return found;
}

/**
 * The newest failed connection of `server` in any project's log that is
 * recent enough for Claude Code to skip the server at a start at `now`.
 * Only logs of processes that started within the window are read.
 */
export function recentFailure(server: string, now: number, root: string = claudeMcpLogRoot()): PluginFailure | undefined {
  let projects: string[];
  try {
    projects = fs.readdirSync(root);
  } catch {
    return undefined;
  }
  const dirName = mcpLogDir(server);
  const since = now - PLUGIN_FAILURE_WINDOW_MS - CONNECT_TIMEOUT_MS;
  let newest: { at: number; error: string; file: string } | undefined;
  for (const project of projects) {
    const dir = path.join(root, project, dirName);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const start = logStart(name);
      if (start === undefined || start < since) continue;
      const failure = failureIn(path.join(dir, name));
      if (failure && (!newest || failure.at > newest.at)) newest = { ...failure, file: path.join(dir, name) };
    }
  }
  if (!newest || newest.at + PLUGIN_FAILURE_WINDOW_MS <= now) return undefined;
  return { server, failedAt: new Date(newest.at).toISOString(), clearAt: new Date(newest.at + PLUGIN_FAILURE_WINDOW_MS).toISOString(), error: newest.error, file: newest.file };
}

/**
 * The failure that keeps a launch's plugin channels skipped the longest: the
 * one whose window ends last, among the plugin servers the launch loads.
 * Undefined when Claude Code would try every one of them at a start now.
 */
export function pluginCacheWindow(channels: readonly string[], now: number, options: { root?: string; env?: NodeJS.ProcessEnv } = {}): PluginFailure | undefined {
  let latest: PluginFailure | undefined;
  for (const server of pluginChannelServers(channels, options.env)) {
    const failure = recentFailure(server, now, options.root);
    if (failure && (!latest || Date.parse(failure.clearAt) > Date.parse(latest.clearAt))) latest = failure;
  }
  return latest;
}

/**
 * Every server Claude Code lists as failed in these transcript lines, newest
 * entry last. Claude Code writes the list on the entry that tells the model
 * which deferred tools it has, so a session that lost a server at its start
 * has one within its first seconds.
 */
export function skippedServers(lines: readonly string[]): SkippedServer[] {
  const found = new Map<string, SkippedServer>();
  for (const line of lines) {
    if (!line.includes('failedMcpServers')) continue;
    let entry: Record<string, unknown>;
    try {
      entry = objectOf(JSON.parse(line));
    } catch {
      continue;
    }
    const failed = objectOf(entry['attachment'])['failedMcpServers'];
    if (!Array.isArray(failed)) continue;
    const at = typeof entry['timestamp'] === 'string' ? entry['timestamp'] : undefined;
    for (const item of failed) {
      const server = objectOf(item);
      const name = server['name'];
      if (typeof name !== 'string') continue;
      const error = typeof server['error'] === 'string' ? server['error'] : typeof server['errorCode'] === 'string' ? server['errorCode'] : 'failed to connect';
      found.delete(name);
      found.set(name, { name, error, ...(at ? { at } : {}), cached: CACHED_SKIP.test(error) });
    }
  }
  return [...found.values()];
}
