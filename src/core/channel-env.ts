// The variables that turn off Claude Code's feature-flag client, and the
// refusal a launch that would carry one gets. Claude Code reads its
// `tengu_harbor` flag at session start to decide whether it takes channel
// messages at all. With the flag client off, the flag reads false, the session
// logs `Channel notifications skipped: channels feature is not currently
// available`, and every `notifications/claude/channel` message is dropped for
// the session's life: Bellwether's server still connects, so nothing looks
// wrong until no brief is ever read (2026-12-07).
//
// The variables reach the Claude Code process from five kinds of settings file
// and from the environment the launch starts with. Bellwether reads all of
// them, with no precedence between them, because one definition is enough to
// break the session: the refusal names every hit with the place that sets it,
// and nothing overrides it. A person who wants a session to work removes the
// variable and restarts it.
import fs from 'node:fs';
import path from 'node:path';
import { policyDir, policyFiles } from './channel-policy.ts';
import { claudeConfigDir } from './version.ts';
import type { HarnessEntry, LaunchEnvAsk } from './harnesses/types.ts';

/** Every variable whose non-empty value turns Claude Code's feature-flag client off. */
export const FLAG_CLIENT_VARIABLES: readonly string[] = [
  'DISABLE_TELEMETRY',
  'DO_NOT_TRACK',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'DISABLE_GROWTHBOOK',
  'CLAUDE_CODE_DISABLE_FEATURE_FLAGS',
];

/** The words a hit outside a file uses for its place. */
export const LAUNCH_ENVIRONMENT = 'the launch environment';

/** One variable, and the file or environment that sets it. */
export interface FlagClientHit {
  variable: string;
  /** The absolute path of the settings file, or `the launch environment`. */
  source: string;
}

/** An environment map, as a settings file's `env` object or the launch's environment holds it. */
function valuesOf(env: unknown): Record<string, unknown> {
  return typeof env === 'object' && env !== null && !Array.isArray(env) ? (env as Record<string, unknown>) : {};
}

/** The `env` object of a settings file, or none when the file is missing or unreadable. */
function settingsEnv(file: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? valuesOf((parsed as Record<string, unknown>)['env']) : {};
  } catch {
    return {};
  }
}

/** Whether a value is a definition at all. An empty string is not one; `false` and `0` are. */
function defined(value: unknown): boolean {
  return value !== undefined && value !== null && String(value) !== '';
}

/** Every settings file Claude Code merges for a session in `cwd`, in the order it applies them. */
export function claudeSettingsSources(ask: LaunchEnvAsk): string[] {
  const files = [...policyFiles(policyDir(ask.env)), path.join(claudeConfigDir(ask.env), 'settings.json')];
  if (ask.cwd) files.push(path.join(ask.cwd, '.claude', 'settings.json'), path.join(ask.cwd, '.claude', 'settings.local.json'));
  files.push(...(ask.settingsFiles ?? []));
  return files;
}

/**
 * Every variable of the flag client's set that the planned launch would carry,
 * with the place that sets it: each settings file Claude Code would merge, then
 * Bellwether's own generated file, then the launch environment. A variable set
 * in two places is two hits, because either one alone breaks the session.
 */
export function flagClientHits(ask: LaunchEnvAsk): FlagClientHit[] {
  const hits: FlagClientHit[] = [];
  for (const file of claudeSettingsSources(ask)) {
    const values = settingsEnv(file);
    for (const variable of FLAG_CLIENT_VARIABLES) {
      if (defined(values[variable])) hits.push({ variable, source: file });
    }
  }
  const launch = valuesOf(ask.env);
  for (const variable of FLAG_CLIENT_VARIABLES) {
    if (defined(launch[variable])) hits.push({ variable, source: LAUNCH_ENVIRONMENT });
  }
  return hits;
}

/** How a hit reads inside a sentence: `DISABLE_TELEMETRY is set in /path/to/settings.json`. */
function hitWords(hit: FlagClientHit): string {
  return hit.source === LAUNCH_ENVIRONMENT ? `${hit.variable} is set in the launch environment` : `${hit.variable} is set in ${hit.source}`;
}

/** The hits as one clause, joined so a list of two or more reads as a list. */
function hitsClause(hits: readonly FlagClientHit[]): string {
  const words = hits.map(hitWords);
  return words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/**
 * The step that fixes the hits: the file or files to edit, or, when the
 * environment itself sets one, the shell or service that starts the session.
 * An environment hit is never sent after a settings file, because no file holds
 * it.
 */
function fixWords(hits: readonly FlagClientHit[]): string {
  const inEnvironment = hits.some((hit) => hit.source === LAUNCH_ENVIRONMENT);
  const inFiles = hits.some((hit) => hit.source !== LAUNCH_ENVIRONMENT);
  if (inEnvironment && inFiles) return 'Remove it from each file above, unset it in the environment that starts the session, then start the session again.';
  if (inEnvironment) return 'Unset it in the environment that starts the session, such as the shell or the service that starts the daemon, then start the session again.';
  return `Remove it from ${hits.length > 1 ? 'those files' : 'that file'} and start the session again.`;
}

/**
 * The one sentence that says why a launch that carries a flag-client variable
 * cannot work, or undefined when it carries none. It names the variable and the
 * place that sets it, the mechanism, and the step that fixes it, so a reader
 * knows what fixing it buys: the channel messages the session would otherwise
 * drop without a word.
 */
export function flagClientReason(hits: readonly FlagClientHit[]): string | undefined {
  if (!hits.length) return undefined;
  return `${hitsClause(hits)}, which turns off Claude Code's feature-flag client, so its tengu_harbor flag reads false and it drops every channel notification Bellwether's server sends. ${fixWords(hits)}`;
}

/** The refusal for a planned launch, or undefined when the launch is clean. */
export function flagClientRefusal(ask: LaunchEnvAsk): string | undefined {
  return flagClientReason(flagClientHits(ask));
}

/** The words a launch Bellwether refuses begins with, on this machine and in a machine's relayed answer. */
export const LAUNCH_ENV_REFUSAL_LEAD = 'Bellwether will not start ';

/** A launch Bellwether refuses because its environment would silence the session's channels. */
export class LaunchEnvRefused extends Error {
  override readonly name = 'LaunchEnvRefused';
  /** The one sentence about the variable and its source, without the name of the session refused. */
  readonly reason: string;

  constructor(reason: string, entry?: Pick<HarnessEntry, 'label'>, name?: string) {
    super(entry && name ? `${LAUNCH_ENV_REFUSAL_LEAD}${entry.label} for ${name}: ${reason}` : reason);
    this.reason = reason;
  }
}

/**
 * Throw when a launch of `entry` would read a flag-client variable, so a
 * harness whose channels it would silence never starts. A harness whose entry
 * names no refusal is never refused.
 */
export function refuseLaunchEnv(entry: HarnessEntry, name: string, ask: LaunchEnvAsk): void {
  const reason = entry.envRefusal?.(ask);
  if (reason) throw new LaunchEnvRefused(reason, entry, name);
}

/**
 * The refusal a machine worded inside `message`, from its first word, or
 * undefined when it carries none. A spawn on another machine gets that
 * machine's answer as one line of text, and the refusal in it leads.
 */
export function launchEnvRefusalIn(message: string): string | undefined {
  const at = message.indexOf(LAUNCH_ENV_REFUSAL_LEAD);
  return at === -1 ? undefined : message.slice(at).trim();
}

/**
 * One live session the doctor judges: how it names the session, and what a
 * launch of it would read on the machine that runs it.
 */
export interface LiveSessionEnv {
  /** The words that name the session in the line: the child's name and kind, or the session's id. */
  label: string;
  entry?: HarnessEntry;
  cwd?: string;
  settingsFiles?: readonly string[];
}

/**
 * `fail` lines for the live sessions whose next launch would be refused, one
 * per session, naming the session, the variable and the file that sets it. A
 * session already running with one of them is deaf to its channels now, and a
 * restart of it would be refused, so the doctor counts it as a failure.
 */
export function channelEnvLines(sessions: readonly LiveSessionEnv[], env: NodeJS.ProcessEnv): string[] {
  const lines: string[] = [];
  for (const session of sessions) {
    const reason = session.entry?.envRefusal?.({ ...(session.cwd ? { cwd: session.cwd } : {}), env, ...(session.settingsFiles?.length ? { settingsFiles: session.settingsFiles } : {}) });
    if (reason) lines.push(`fail  ${session.label}: ${reason}`);
  }
  return lines;
}
