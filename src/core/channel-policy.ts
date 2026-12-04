// What this machine's Claude Code lets a launch load with --channels (issue
// #561). Claude Code reads two keys from its managed settings only: the
// channel feature is on unless channelsEnabled is false, and a plugin entry
// loads on --channels only when allowedChannelPlugins names it, because the
// built-in Anthropic list holds none of this fleet's plugins. Every other
// entry loads as a development channel, behind the dialog Claude Code shows
// for one, which Bellwether answers for the children it starts.
//
// A machine with no managed settings allows the built-in list and nothing of
// ours, which is why a session started by a launcher that passes
// --channels=plugin:... comes online mute there: Claude Code drops the entry.
import fs from 'node:fs';
import path from 'node:path';

/** Where this platform's Claude Code reads managed settings, or the case's own folder. */
export function policyDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['BELLWETHER_CLAUDE_POLICY_DIR'];
  if (override) return override;
  switch (process.platform) {
    case 'darwin':
      return '/Library/Application Support/ClaudeCode';
    case 'win32':
      return 'C:\\Program Files\\ClaudeCode';
    default:
      return '/etc/claude-code';
  }
}

export interface ChannelPolicy {
  /** The folder the settings were read from. */
  dir: string;
  /** True when a managed settings file exists there at all. */
  present: boolean;
  /** Whether Claude Code's channel feature is on for a launch here. */
  channelsEnabled: boolean;
  /** The plugin entries the policy admits on --channels, if it names any. */
  plugins: { plugin: string; marketplace: string }[];
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The managed settings files of a folder, its drop-ins after its main file, in the order Claude Code applies them. */
export function policyFiles(dir: string): string[] {
  const files: string[] = [];
  if (fs.existsSync(path.join(dir, 'managed-settings.json'))) files.push(path.join(dir, 'managed-settings.json'));
  const dropins = path.join(dir, 'managed-settings.d');
  try {
    for (const name of fs.readdirSync(dropins).filter((entry) => entry.endsWith('.json')).sort()) files.push(path.join(dropins, name));
  } catch {
    // No drop-in folder.
  }
  return files;
}

/**
 * The policy this machine's Claude Code applies. A key a later file sets
 * replaces the one before it whole, as the settings merge does, so a drop-in
 * that names its own allowlist replaces the main file's rather than adding to
 * it.
 */
export function readChannelPolicy(env: NodeJS.ProcessEnv = process.env, dir: string = policyDir(env)): ChannelPolicy {
  const policy: ChannelPolicy = { dir, present: false, channelsEnabled: false, plugins: [] };
  for (const file of policyFiles(dir)) {
    const settings = readJson(file);
    if (!settings) continue;
    policy.present = true;
    // The feature is on unless a file turns it off.
    if (typeof settings['channelsEnabled'] === 'boolean') policy.channelsEnabled = settings['channelsEnabled'];
    const allow = settings['allowedChannelPlugins'];
    if (Array.isArray(allow)) {
      policy.plugins = allow.flatMap((entry) => {
        const one = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : undefined;
        const plugin = typeof one?.['plugin'] === 'string' ? one['plugin'] : undefined;
        const marketplace = typeof one?.['marketplace'] === 'string' ? one['marketplace'] : undefined;
        return plugin && marketplace ? [{ plugin, marketplace }] : [];
      });
    }
  }
  return policy;
}

/** Whether Claude Code here loads an entry on --channels. A server entry is never on the built-in list, so it needs the development flag. */
export function policyAllows(entry: string, policy: ChannelPolicy): boolean {
  if (!policy.channelsEnabled) return false;
  const match = /^plugin:([^@]+)@(.+)$/.exec(entry.trim());
  if (!match) return false;
  const [, name, marketplace] = match;
  return policy.plugins.some((one) => one.plugin === name && one.marketplace === marketplace);
}

/** The `--channels` entries a command line names that this machine's policy refuses. */
export function refusedOnCommandLine(args: string, policy: ChannelPolicy): string[] {
  return args
    .split(' ')
    .filter((word) => word.startsWith('--channels='))
    .map((word) => word.slice('--channels='.length))
    .filter((entry) => entry.length > 0 && !policyAllows(entry, policy));
}

/** The words a doctor line uses about a plugin entry the policy refuses. */
export function policyRefusal(entry: string, policy: ChannelPolicy): string {
  if (!policy.present) return `this machine has no managed settings file in ${policy.dir}, so Claude Code refuses every --channels=plugin: entry outside Anthropic's built-in list`;
  if (!policy.channelsEnabled) return `managed settings in ${policy.dir} set channelsEnabled false, so Claude Code loads no channel a launch asks for`;
  return `allowedChannelPlugins in ${policy.dir} does not name ${entry}, so Claude Code refuses it on --channels`;
}

/** A one-line summary of the machine's policy for the doctor. */
export function describeChannelPolicy(policy: ChannelPolicy): string {
  if (!policy.present) return `no managed settings in ${policy.dir}: Claude Code lets a launch load no plugin channel on --channels, because its built-in list holds only Anthropic's own plugins. Bellwether passes its channels as development flags, which load after the dialog it answers.`;
  if (!policy.channelsEnabled) return `managed settings in ${policy.dir} turn channels off (channelsEnabled false), so no launch loads one.`;
  const named = policy.plugins.map((one) => `${one.plugin}@${one.marketplace}`).join(', ');
  return `managed settings in ${policy.dir} allow ${named || 'no plugin'} on --channels, and everything else loads only as a development flag.`;
}
