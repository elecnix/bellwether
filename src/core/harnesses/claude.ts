// Claude Code. herdr reports its session id. A child gets its own Bellwether
// server through --mcp-config, its own settings file through --settings, and
// loads the server as a development channel, whose confirmation the spawn
// answers along with the folder-trust question.
import { stillRuns } from '../process-start.ts';
import fs from 'node:fs';
import path from 'node:path';
import { compareVersions } from '../far-commands.ts';
import { LOCAL_HOST } from '../machine.ts';
import { writeAdoptedMcpConfig, writeChildToolFiles } from '../mcp-config.ts';
import { CLAUDE_STARTUP } from '../startup-dialogs.ts';
import { backgroundWorkIn, lastTranscriptModel, lastTurnError, locateClaudeSession, locateClaudeTranscript, sessionWorkIn, transcriptHandle } from '../transcript.ts';
import { BELLWETHER_VERSION, claudeConfigDir, claudePluginsFile } from '../version.ts';
import { claudeReach } from '../claude-reach.ts';
import { modelFlag } from './shared.ts';
import { policyAllows, readChannelPolicy, type ChannelPolicy } from '../channel-policy.ts';
import { flagClientRefusal } from '../channel-env.ts';
import type { AdapterFacts, ChannelForm, HarnessArguments, HarnessEntry } from './types.ts';
import { CLAUDE } from './kinds.ts';

/** The channel entry that loads the child's own server, so its events reach the session. */
export const CLAUDE_CHANNEL_ENTRY = 'server:bellwether';

/** The flag that loads the child's server as a channel. */
export const CLAUDE_CHANNEL_ARG = `--dangerously-load-development-channels=${CLAUDE_CHANNEL_ENTRY}`;

/** The channel entry that gives a session Bellwether's tools, as the docs start a parent session. */
export const CLAUDE_PLUGIN_CHANNEL = 'plugin:bellwether@elecnix-plugins';

/** The Claude Code plugin whose channel carries the person's inbox into a session (issue #635). */
export const CLAUDE_INBOX_PLUGIN = 'your-attention@elecnix-plugins';

/** The channel entry that loads the inbox plugin. */
export const CLAUDE_INBOX_CHANNEL = `plugin:${CLAUDE_INBOX_PLUGIN}`;

/**
 * Whether this machine's Claude Code has the inbox plugin enabled for a session
 * in `where` (issue #635). Claude Code reads `enabledPlugins` from the user
 * settings, then the project's, then the project's local file, where a later
 * file overrides an earlier one. A machine with no settings file has it off,
 * so a bare machine and a test gain nothing they did not ask for.
 */
export function inboxPluginEnabled(where: { cwd?: string; env: NodeJS.ProcessEnv }): boolean {
  const files = [
    path.join(claudeConfigDir(where.env), 'settings.json'),
    ...(where.cwd ? [path.join(where.cwd, '.claude', 'settings.json'), path.join(where.cwd, '.claude', 'settings.local.json')] : []),
  ];
  let enabled = false;
  for (const file of files) {
    let settings: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      settings = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      continue;
    }
    const plugins = settings['enabledPlugins'];
    if (typeof plugins !== 'object' || plugins === null || Array.isArray(plugins)) continue;
    const value = (plugins as Record<string, unknown>)[CLAUDE_INBOX_PLUGIN];
    if (typeof value === 'boolean') enabled = value;
  }
  return enabled;
}

/**
 * The flags that load each channel entry, in the equals form Claude Code pins
 * to one value: read as a list, the two-argument form swallowed the prompt
 * that followed it.
 */
export function channelArgs(entries: readonly string[], admitted?: readonly string[], policy?: ChannelPolicy): string[] {
  // An entry the policy of the machine that runs the session admits loads on
  // --channels, without a dialog. Everything else loads as a development
  // channel, behind the dialog Bellwether answers for the sessions it starts
  // (issue #561). A far child's machine names what it admits, and this
  // machine's policy never stands in for it (issue #714).
  const admits = admitted ? (entry: string) => admitted.includes(entry) : admittedHere(policy);
  return entries.map((entry) => (admits(entry) ? `--channels=${entry}` : `--dangerously-load-development-channels=${entry}`));
}

/** Whether this machine's Claude Code loads an entry on --channels, read from its managed settings once. */
function admittedHere(policy: ChannelPolicy = readChannelPolicy()): (entry: string) => boolean {
  return (entry) => policyAllows(entry, policy);
}

/**
 * A Claude Code channel entry: an MCP server by name, or a plugin by its
 * marketplace. Claude Code reads both only from `--channels` or
 * `--dangerously-load-development-channels` (docs/install.md).
 */
const CHANNEL_ENTRY = /^(?:server:[A-Za-z0-9._-]+|plugin:[^@:\s]+@[^@\s]+)$/;

/** Whether an entry names Bellwether's own adapter, as its server or as its plugin. */
export function namesBellwetherChannel(entry: string): boolean {
  const value = entry.trim();
  return value === CLAUDE_CHANNEL_ENTRY || value.startsWith('plugin:bellwether@');
}

/**
 * How Claude Code loads a channel beyond Bellwether's own (issue #561). A
 * restart adds or removes entries here, and Bellwether puts the child's own
 * server on every line, so that entry is not a person's to name.
 */
const claudeChannels: ChannelForm = {
  syntax: '`server:<name>` or `plugin:<name>@<marketplace>`',
  accepts: (entry) => CHANNEL_ENTRY.test(entry.trim()),
  canonical(entry) {
    const value = entry.trim();
    if (!CHANNEL_ENTRY.test(value)) throw new Error(`${value} is not a Claude Code channel entry, which reads as server:<name> or plugin:<name>@<marketplace>.`);
    return value;
  },
  own: [CLAUDE_CHANNEL_ENTRY],
  namesOwn: namesBellwetherChannel,
  secondCopy: "a second copy loads the same adapter twice, and Bellwether turns its own plugin off in a child it starts for exactly that reason",
  // What this machine's Claude Code can load for a session in cwd, asked only
  // for a child that runs here for a parent elsewhere (issue #574): a server
  // its own scopes, its project scope or one of its plugins defines, or a
  // plugin its record holds. A machine with no Claude Code state file refuses
  // nothing, because Bellwether cannot judge what it cannot read.
  installed(entry, where) {
    const value = entry.trim();
    const reach = claudeReach(where.cwd, where.env);
    if (!reach.checked) return undefined;
    const server = /^server:(.+)$/.exec(value)?.[1];
    if (server) {
      if (reach.servers.has(server)) return undefined;
      return `${value} names no server Claude Code on machine ${where.machine} knows: no scope there defines ${server}, and no installed plugin does either (${reach.files.join(', ') || 'no state file'}). Add it there with \`claude mcp add ${server} -- …\`, or drop the entry from add_channels.`;
    }
    const plugin = /^plugin:([^@]+)@(.+)$/.exec(value);
    if (!plugin) return undefined;
    if (reach.plugins.has(`${plugin[1]}@${plugin[2]}`)) return undefined;
    return `${value} names a plugin machine ${where.machine} has not installed: ${claudePluginsFile(where.env)} holds no ${plugin[1]}@${plugin[2]}. Run \`/plugin install ${plugin[1]}@${plugin[2]}\` there, or drop the entry from add_channels.`;
  },
  args: (entries, admitted) => channelArgs(entries, admitted),
  admits: (entry) => policyAllows(entry, readChannelPolicy()),
};

/** Claude Code's own arguments, for a restart that adds or removes some (issue #884). */
const claudeArguments: HarnessArguments = {
  // Every flag `claude --help` 2.1.357 prints with a required value, and a few
  // it leaves out. A flag with an optional value, such as --debug [filter],
  // stays out, because the word after it may be a prompt instead.
  values: ['--permission-mode', '--model', '--add-dir', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools', '--tools', '--betas', '--file', '--mcp-config', '--settings', '--channels', '--dangerously-load-development-channels', '--resume', '-r', '--session-id', '--agents', '--plugin-dir', '--cwd', '--name', '--append-system-prompt', '--permission-prompt-tool', '--input-format', '--output-format', '--max-turns', '--agent', '--autocompact', '--debug-file', '--effort', '--environment', '--fallback-model', '--json-schema', '--max-budget-usd', '-n', '--permission-prompts', '--plugin-url', '--remote-control-session-name-prefix', '--setting-sources', '--system-prompt', '--system-prompt-snapshot'],
  lists: ['--add-dir', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools', '--tools', '--betas', '--file', '--mcp-config', '--channels', '--dangerously-load-development-channels'],
  readsEquals: true,
  // Bellwether merges every --settings document into the child's own file.
  repeats: ['--plugin-dir', '--plugin-url', '--settings'],
  removalNotes: { '--permission-mode': 'Claude Code can restore accept-edits mode from its own session record, so to set the mode, restart with add_args ["--permission-mode=default"].' },
  resume: { '--mcp-config': 'servers' },
  spawnRefused: {
    '--resume': "to reopen a session, pass its id as agent_spawn's resume parameter",
    '-r': "to reopen a session, pass its id as agent_spawn's resume parameter",
    '--dangerously-load-development-channels': 'a spawn takes no channel parameter, so list the entry with `bellwether channels add claude <entry>`, or call agent_restart with add_channels once the child runs',
  },
  owned: {
    '--resume': 'Bellwether names the session the harness reopens, and to start another session, use agent_spawn with resume',
    '-r': 'Bellwether names the session the harness reopens, and to start another session, use agent_spawn with resume',
    '--continue': 'Bellwether names the session the harness reopens, and to start another session, use agent_spawn with resume',
    '--session-id': 'Bellwether names the session the harness reopens, and to start another session, use agent_spawn with resume',
    '--channels': 'use add_channels and remove_channels',
    '--dangerously-load-development-channels': 'use add_channels and remove_channels',
    '--model': 'use model',
  },
};

/**
 * The first Bellwether adapter whose Claude Code server carries channel
 * messages in a session Bellwether did not start (issue #195, release 0.1.9).
 * An older server says hello without `message` in `accepts`, so the daemon
 * types into its pane, and a reader who is told that should see this number.
 */
export const CLAUDE_CHANNEL_MIN = '0.1.9';

/** The flags that would make a session take channel messages, for the command line that named none. */
const CHANNEL_EXAMPLES = '--dangerously-load-development-channels=plugin:bellwether@elecnix-plugins or =server:bellwether';

/** A fact clause as its own sentence. */
function sentence(clause: string): string {
  return `${clause.charAt(0).toUpperCase()}${clause.slice(1)}.`;
}

/**
 * Why a Claude Code session's Bellwether server takes no message from the
 * daemon, in the words a typed message's reason uses (issue #308). The
 * sentence names the channel entry the session's command line carried, the
 * adapter the session loads, the first adapter that carries channel messages,
 * and then the one of those three that failed. A fact the session never
 * reported is named as unreported, never as absent.
 */
export function channelGap(facts: AdapterFacts, daemonVersion: string = BELLWETHER_VERSION): string {
  const loaded = facts.client === undefined ? 'the session did not say which Bellwether adapter it loaded' : `the session loaded Bellwether adapter ${facts.client}${facts.build ? ` (build ${facts.build})` : ''}`;
  const minimum = `a Claude Code adapter carries channel messages only from ${CLAUDE_CHANNEL_MIN} on`;
  const resume = `restart the session with a resume so it loads ${daemonVersion}`;
  const old = facts.client === undefined || compareVersions(facts.client, CLAUDE_CHANNEL_MIN) < 0;
  if (typeof facts.channel === 'string' && facts.channel) {
    if (old) return `takes no messages: its command line named \`${facts.channel}\`, ${loaded}, and ${minimum}; ${resume}`;
    return `takes no messages: its command line named \`${facts.channel}\`, and ${loaded}, which carries channel messages. Nothing in either explains why its copy took none, and this daemon cannot say what did`;
  }
  if (facts.channel === null) {
    return `takes no messages: its command line named no channel that loads Bellwether, so Claude Code puts no server's message in the session; start it with ${CHANNEL_EXAMPLES}. ${sentence(loaded)}`;
  }
  if (old) return `takes no messages: ${loaded}, and ${minimum}; its adapter does not report the channel flag its command line carried, so ${resume}`;
  return `takes no messages: ${loaded}, whose hello did not report the channel flag on its command line, so this daemon cannot say whether one named Bellwether`;
}

/** The session a Claude Code process runs, from the file Claude Code keeps for it under `sessions/`. */
function claudeProcessSession(pid: number): string | undefined {
  try {
    const value = (JSON.parse(fs.readFileSync(path.join(claudeConfigDir(), 'sessions', `${pid}.json`), 'utf8')) as { sessionId?: unknown }).sessionId;
    return typeof value === 'string' && value ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The live Claude Code process whose file under `sessions/` names a session. */
function claudeSessionProcess(session: string): number | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(claudeConfigDir(), 'sessions'));
  } catch {
    return undefined;
  }
  for (const name of names) {
    const pid = Number(name.replace(/\.json$/, ''));
    if (!Number.isInteger(pid) || pid <= 1 || claudeProcessSession(pid) !== session) continue;
    try {
      process.kill(pid, 0);
      return pid;
    } catch {
      // A file the process left behind when it ended.
    }
  }
  return undefined;
}

/** How often a process file that doesn't parse is read again, and how long after. */
const FILE_READS = 4;
const FILE_AGAIN_MS = 5;

/** A process file's facts. Claude Code writes over the file in place, so a read can find half of it, and reads it again. */
function processFacts(file: string): { sessionId?: unknown; procStart?: unknown; startedAt?: unknown; cwd?: unknown } {
  for (let read = 1; ; read += 1) {
    const text = fs.readFileSync(file, 'utf8');
    try {
      return JSON.parse(text) as ReturnType<typeof processFacts>;
    } catch (error) {
      if (read === FILE_READS) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, FILE_AGAIN_MS);
    }
  }
}

/** Each Claude Code process that runs a session now, by the pid and the start time its file under `sessions/` gives. */
function claudeProcessesOf(session: string): { pid: number; file: string; cwd?: string }[] {
  const dir = path.join(claudeConfigDir(), 'sessions');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const pid = Number(name.replace(/\.json$/, ''));
    if (!Number.isInteger(pid) || pid <= 1) return [];
    const file = path.join(dir, name);
    try {
      const facts = processFacts(file);
      if (facts.sessionId !== path.basename(session, '.jsonl')) return [];
      const mark = { ...(typeof facts.procStart === 'string' ? { start: facts.procStart } : {}), ...(typeof facts.startedAt === 'number' ? { ranAt: facts.startedAt } : {}) };
      return stillRuns(pid, mark) ? [{ pid, file, ...(typeof facts.cwd === 'string' ? { cwd: facts.cwd } : {}) }] : [];
    } catch {
      return [];
    }
  });
}

export const claude: HarnessEntry = {
  ...CLAUDE,
  processes: { sessionOf: claudeProcessSession, pidOf: claudeSessionProcess, running: claudeProcessesOf },
  // The brief arrives through the child's own channel as a message, after the
  // startup dialogs, so the pane shows the task rather than a path to it.
  brief: { where: 'prompts' },
  chosenBy: 'flag',
  // A session whose settings or launch environment turn off Claude Code's
  // feature-flag client reads its channel flag false and drops every message
  // Bellwether sends, so no start or restart may run one (2026-12-07).
  envRefusal: (ask) => flagClientRefusal(ask),
  // Claude Code resumes a session on the model its file saved, and `default`
  // is the alias it resolves to the account's own recommendation, so a bare
  // start that left a route cannot land on a model only that route served.
  bareModel: 'default',
  // A child's restart adds this when the session reported no channel, and
  // keeps it beside the channels the session did report (issue #517).
  ownChannel: CLAUDE_CHANNEL_ENTRY,
  // Server and plugin entries, which a restart adds or removes for one child
  // and the user's list brings to every session (issue #561).
  channels: claudeChannels,
  // Arguments a restart adds or removes for one session (issue #884).
  arguments: claudeArguments,
  // A session Bellwether starts or restarts loads the person's inbox channel
  // beside Bellwether's own whenever this machine has the plugin on, so no
  // caller has to remember the flag and no launch comes back online and mute
  // (issue #635).
  inboxChannel: CLAUDE_INBOX_CHANNEL,
  inboxEnabled: inboxPluginEnabled,
  // A parent session Bellwether restarts is not a child, so it has no server
  // of its own; the plugin is what gives it its tools.
  parentChannels: [CLAUDE_PLUGIN_CHANNEL],
  resumesOwnSession: true,
  launchArgs({ model, extra = [], resume = [], files, channels, admitted }) {
    // A child loads its own server, which the spawn wrote. A session the
    // caller names channels for loads those instead, and a session with no
    // Bellwether server of its own loads none.
    const loading = channels ?? (files.mcpConfigFile ? [CLAUDE_CHANNEL_ENTRY] : []);
    return [
      ...modelFlag(model, extra),
      // --mcp-config is a list flag, so it takes the equals form.
      ...(files.mcpConfigFile ? [`--mcp-config=${files.mcpConfigFile}`] : []),
      // Claude Code merges these settings with every other source, so the child
      // gains its Notification hook, loses a duplicate Bellwether plugin, and
      // keeps the rest of the operator's own settings.
      ...(files.claudeSettingsFile ? [`--settings=${files.claudeSettingsFile}`] : []),
      ...channelArgs(loading, admitted),
      ...resume,
      ...extra,
    ];
  },
  // herdr learns the session id from its Claude Code hook, which `herdr integration install claude` writes.
  session: { from: 'herdr', kind: 'id', integration: 'claude' },
  adoption: {
    can: true,
    // A session Bellwether did not start answers for its pane and its harness
    // session, so the shared configuration names no child id (issue #149).
    adapterArgs: () => [`--mcp-config=${writeAdoptedMcpConfig()}`, CLAUDE_CHANNEL_ARG],
  },
  reports: {
    via: 'mcp-config',
    // A server and the hook talk to the daemon on their own machine, so a
    // child on another machine gets the files its own machine writes when the
    // spawn registers it there, without the hook.
    local(child, { farEnd, settings }) {
      const tools = writeChildToolFiles(child.id, child.cwd, { hook: !farEnd && (child.host ?? LOCAL_HOST) === LOCAL_HOST, reads: child.reads, ...(settings ? { settings } : {}) });
      return { mcpConfigFile: tools.mcpConfig, ...(tools.claudeSettings ? { claudeSettingsFile: tools.claudeSettings } : {}), toolSource: tools.toolSource };
    },
    remote: 'mcpConfig',
  },
  // The child's own server is a channel, so a parent's message arrives as a
  // channel notification. Claude Code makes a server a channel only at its
  // launch, so a session Bellwether did not start takes no message from it.
  inbox: {
    via: 'claude-channel',
    adopted: {
      adapter: 'server',
      why: (facts) => channelGap(facts),
      reply: 'Its Bellwether server takes no message from this daemon, so agent_send types into its pane and the reply names why.',
    },
  },
  // Claude Code writes a turn its provider could not take as a synthetic
  // assistant message flagged `isApiErrorMessage`, which is where a refused
  // credential shows up (#471).
  conversation: { locate: locateClaudeTranscript, foundTranscript: locateClaudeSession, turnError: lastTurnError, lastModel: lastTranscriptModel, backgroundWork: backgroundWorkIn, sessionWork: sessionWorkIn, signingHandle: transcriptHandle },
  resume: {
    args: (session) => ['--resume', session.kind === 'path' ? path.basename(session.value, '.jsonl') : session.value],
    // Claude Code names the file after the session id.
    fromTranscript: (file) => ({ value: path.basename(file, '.jsonl'), kind: 'id' }),
  },
  startup: CLAUDE_STARTUP,
  // Claude Code asks for two ctrl+d presses, and herdr sends them in one call
  // so they arrive together. A session that still has work running in the
  // background answers them with a question instead of leaving, and the
  // option that keeps that work is the last one it offers (issue #573).
  quit: { keys: ['ctrl+d', 'ctrl+d'], background: { asks: /Background work is running/u, keep: 'Stay' } },
  // Claude Code has no compaction API, so Bellwether asks it with the slash
  // command in the session's pane, and proves it by the boundary it writes to
  // the transcript.
  //
  // `typedMax` was measured with Claude Code 2.1.352 to 2.1.357 in herdr
  // 0.9.5 panes on Linux (issue #926). A line of 800 UTF-16 units compacted
  // and one of 801 reached the model as a message, on every one of those
  // versions. On 2.1.357 it was the same through agent.prompt and
  // pane.send_input, in panes 30 to 120 columns wide and 10 to 40 rows high,
  // and for text of one, two or four bytes a character.
  // test/lab/claude-typed-lab.test.ts measures it again on the installed version.
  compact: {
    via: 'typed',
    boundary: /"subtype"\s*:\s*"compact_boundary"/,
    command: (instructions) => (instructions ? `/compact ${instructions}` : '/compact'),
    typedMax: 800,
  },
  launchReads: true,
  // The child's settings file carries the hook, the read set and whatever a
  // route hands the harness, so a route's --settings folds into it rather than
  // arriving as a second flag Claude Code would drop.
  launchSettings: true,
  classify: { status: 'herdr', dialogs: { from: 'hook' }, activity: 'transcript' },
  // Read from the processes of Claude Code 2.1.354. Its Bash and Monitor tools
  // run each command in a shell that first sources the session's shell
  // snapshot, and Bash sends the output to the task's own file. A status line,
  // a hook and an MCP server get neither, and Claude Code gives each of them
  // CLAUDE_PROJECT_DIR, which no command of the model's has.
  tasks: {
    shell: /\/shell-snapshots\/snapshot-/,
    output: /\/tasks\/[A-Za-z0-9_-]+\.output$/,
    taskVariable: 'CLAUDE_CODE_EXECPATH',
    ownVariable: 'CLAUDE_PROJECT_DIR',
  },
  movable: true,
};
