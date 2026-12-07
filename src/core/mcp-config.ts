// A Claude Code child's own Bellwether MCP server. The spawn writes a private
// configuration that names this package's channel entry point and the child
// id, and starts the child with --mcp-config pointing at it. The server is a
// client of the machine's one daemon: it sends the child id and its pane with
// every call, and the daemon resolves them against the child record it holds.
// Nothing about the child's identity rides in the server's environment.
import fs from 'node:fs';
import path from 'node:path';
import { removeBrief, removeBriefAt, workdirBriefPath } from './brief.ts';
import { childReadSet, removeClaudeSettings, writeClaudeSettings } from './claude-hooks.ts';
import { entryFile } from './layout.ts';
import type { RouteSettings } from './harnesses/types.ts';
import { adoptedMcpConfigPath, mcpConfigPath, mcpDir } from './paths.ts';
import { CHILD_SERVER_NAME, findAmbientServers, planToolSource, type ToolSource } from './tool-source.ts';
import { nodeCommand, stablePath } from './stable-path.ts';

/** The name the child's channel flag loads, `server:bellwether`. */
export const MCP_SERVER_NAME = CHILD_SERVER_NAME;

/**
 * The packaged channel entry point, resolved from the install's layout so a
 * bundled copy starts the file it ships.
 */
export function channelEntry(): string {
  return entryFile('integrations/claude/channel');
}

/** The server that takes over a duplicate Bellwether server's name in a child's config, and offers no tools. */
export function standDownEntry(): string {
  return entryFile('integrations/claude/stand-down');
}

/**
 * The configuration that starts one child's server: this Node, the channel
 * entry, the child id. Each name in `standDown` belongs to another Bellwether
 * server the child's environment holds; the config takes that name over with
 * a server that offers no tools, because Claude Code lets --mcp-config win a
 * name, and the child keeps one set of tools.
 */
export function mcpConfig(childId: string, standDown: readonly string[] = []): { mcpServers: Record<string, { type: 'stdio'; command: string; args: string[] }> } {
  const entry = (script: string, args: string[] = []): { type: 'stdio'; command: string; args: string[] } => ({ type: 'stdio', command: nodeCommand(), args: ['--disable-warning=ExperimentalWarning', stablePath(script), ...args] });
  return {
    mcpServers: {
      ...Object.fromEntries(standDown.filter((name) => name !== MCP_SERVER_NAME).map((name) => [name, entry(standDownEntry())])),
      [MCP_SERVER_NAME]: entry(channelEntry(), ['--child', childId]),
    },
  };
}

/** Write the child's configuration with mode 0600 in a 0700 directory, and return its path. */
export function writeMcpConfig(childId: string, standDown: readonly string[] = []): string {
  const dir = mcpDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = mcpConfigPath(childId);
  fs.writeFileSync(file, `${JSON.stringify(mcpConfig(childId, standDown), null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

/**
 * The configuration an adopted session starts with (issue #149). It names the
 * channel entry with no child id, because a session Bellwether did not start
 * answers for the pane it runs in and the harness session it names, and one
 * file serves every adopted session on the machine. Bellwether writes it when
 * a parent adopts a session with no adapter, so the person can start the
 * session again with a line that gives it one.
 */
export function writeAdoptedMcpConfig(): string {
  const file = adoptedMcpConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(file), 0o700);
  const config = { mcpServers: { [MCP_SERVER_NAME]: { type: 'stdio', command: nodeCommand(), args: ['--disable-warning=ExperimentalWarning', stablePath(channelEntry())] } } };
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

/** Remove a child's configuration. One that is already gone is not an error. */
export function removeMcpConfig(childId: string): void {
  fs.rmSync(mcpConfigPath(childId), { force: true });
}

/** The files that give a Claude Code child its Bellwether tools, and which server that is. */
export interface ChildToolFiles {
  mcpConfig: string;
  /** The child's settings file, when it needs one: the dialog hook, and a Bellwether plugin turned off. */
  claudeSettings?: string;
  toolSource: ToolSource;
}

/**
 * Write a Claude Code child's start files on this machine: its own server,
 * and the settings file, which holds the dialog hook for a local child, turns
 * off a Bellwether plugin that would add a second set of tools, and folds in
 * the documents its route hands the harness. `cwd` is where the child runs,
 * whose project settings Claude Code also reads.
 */
export function writeChildToolFiles(childId: string, cwd: string | undefined, options: { hook: boolean; reads?: readonly string[]; settings?: RouteSettings }): ChildToolFiles {
  const plan = planToolSource(findAmbientServers(cwd));
  const mcp = writeMcpConfig(childId, plan.standDown);
  // The launch's read set: the Bellwether home, then any path the parent named for this child.
  const settings = writeClaudeSettings(childId, { hook: options.hook, disablePlugins: plan.disablePlugins, reads: [...childReadSet(), ...(options.reads ?? [])], ...(options.settings ? { settings: options.settings } : {}) });
  return { mcpConfig: mcp, claudeSettings: settings, toolSource: plan.source };
}

/**
 * Remove every file a spawn wrote for a child: its briefs, its MCP
 * configuration and its Claude Code settings, and the brief an OpenCode child
 * reads in its working directory when that directory is given. With `briefs:
 * false` the briefs in the prompts directory stay, for a child that exited
 * before anything showed it read its newest one (`keepsBriefs`).
 */
export function removeChildFiles(childId: string, cwd?: string, options: { briefs?: boolean; keepLaunch?: boolean } = {}): void {
  if (options.briefs ?? true) removeBrief(childId);
  // A child that exits keeps the launch files its resume line names, so the
  // line Bellwether printed still starts the session after the exit. They go
  // when the child is retired, which removes every file it owned.
  if (!options.keepLaunch) {
    removeMcpConfig(childId);
    removeClaudeSettings(childId);
  }
  if (cwd) removeBriefAt(workdirBriefPath(cwd, childId));
}
