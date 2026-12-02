// What this machine's Claude Code can load for a session, as a channel name
// resolves there (issue #574). A spawn on another machine asks that machine
// whether each name Bellwether puts on the birth line can load, so a name it
// cannot load stops the spawn before the tab opens, rather than failing in the
// pane after the reply said nothing. This reads Claude Code's own records and
// never writes them, and it answers "cannot judge" rather than a refusal when
// the machine holds no record to read.
import fs from 'node:fs';
import path from 'node:path';
import { claudeStateFile } from './tool-source.ts';
import { claudePluginsFile, readPluginInstalls } from './version.ts';

/** What a machine's Claude Code offers a session started in a directory. */
export interface ClaudeReach {
  /** Whether this machine holds a record to judge by. Without one, nothing is refused. */
  checked: boolean;
  /** Every MCP server name a scope or an installed plugin defines. */
  servers: Set<string>;
  /** Every plugin id Claude Code's record holds, `name@marketplace`. */
  plugins: Set<string>;
  /** The files the server names came from, for a refusal that says where it looked. */
  files: string[];
}

function readObject(file: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Every server name a plugin install declares, from its manifest. */
function pluginServers(installPath: string): string[] {
  const manifest = readObject(path.join(installPath, '.claude-plugin', 'plugin.json'));
  const declared = manifest?.['mcpServers'];
  if (typeof declared === 'string') {
    const file = readObject(path.join(installPath, declared));
    return Object.keys(record(file?.['mcpServers']));
  }
  return Object.keys(record(declared));
}

/**
 * What Claude Code on this machine would offer a session started in `cwd`:
 * the user scope, the local scope for that directory, the project's own
 * `.mcp.json`, and each installed plugin's manifest. A name in any of them is
 * one that machine can load, so Bellwether never refuses it.
 */
export function claudeReach(cwd: string | undefined, env: NodeJS.ProcessEnv = process.env): ClaudeReach {
  const stateFile = claudeStateFile(env);
  const state = readObject(stateFile);
  const projectFile = cwd ? path.join(cwd, '.mcp.json') : undefined;
  const project = projectFile ? readObject(projectFile) : undefined;
  const servers = new Set<string>();
  const files: string[] = [];
  if (state) files.push(stateFile);
  if (project) files.push(projectFile as string);
  const scopes = [state?.['mcpServers'], cwd ? record(record(record(state?.['projects'])[path.resolve(cwd)])['mcpServers']) : undefined, project?.['mcpServers']];
  for (const scope of scopes) {
    for (const name of Object.keys(record(scope))) servers.add(name);
  }
  const plugins = new Set<string>();
  for (const install of readPluginInstalls(claudePluginsFile(env))) {
    plugins.add(install.id);
    for (const name of pluginServers(install.installPath)) servers.add(name);
  }
  return { checked: state !== undefined || project !== undefined || plugins.size > 0, servers, plugins, files };
}
