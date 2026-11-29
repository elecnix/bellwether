// A Claude Code child's own hooks. The spawn writes a private settings file
// for the child, as it writes the child's MCP configuration, and starts the child with --settings
// pointing at it. The file holds one hook: Claude Code's `Notification`, for
// the notification types that mean a dialog waits on the person. The hook runs
// `bellwether claude-hook`, which tells the daemon, as a pi child's extension
// does on pi's ui_prompt_start, so the watcher names the dialog without
// reading the child's screen.
//
// Claude Code's own schema for the hook's input, from its 2.1.332 build:
// `hook_event_name: "Notification"`, `message`, an optional `title`, and
// `notification_type`, beside the common `session_id`, `transcript_path` and
// `cwd`. A permission dialog sends "Claude needs your permission to use
// <tool>" with `notification_type: "permission_prompt"`, about 6 s after the
// dialog opens, and only if nobody answered it first.
//
// The operator's own ~/.claude/settings.json is never touched: Claude Code
// merges the hooks of every settings source, so this file adds one hook to
// the child's session and nothing else.
//
// The file also settles the child's reads outside its working directory at
// launch. The child's brief, MCP configuration and settings sit in the
// Bellwether home, so the home is a working directory of the session
// (`permissions.additionalDirectories`) and a path sandboxed commands may read
// (`sandbox.filesystem.allowRead`). Claude Code then never asks whether the
// child may read its own brief, whatever the operator's own settings say about
// reads outside the working directory or about the sandbox. Claude Code adds
// these lists to the ones in the operator's settings: the launch decides what
// the child can always read, and the operator's settings can only add to it.
//
// The file also holds the settings a route hands the harness. Claude Code
// keeps the last `--settings` on its line and no other, so a route's document
// folds into this one instead of arriving beside it as a second flag: the
// route's credential and this child's hook reach the harness together (issue
// #330). The documents are read here, on the machine whose files they name.
//
// The set is a floor, not a limit. Whether Claude Code asks about a read
// outside it is the machine's decision: in auto mode, Claude Code 2.1.332 asks
// only until `hasSeenAutoModeOutsideReadPrompt` is set in `~/.claude.json`,
// and after that a child reads outside its set without a question. A live
// check on 2026-11-27 saw a child read outside its set with no dialog.
//
// This hook reports a dialog. It never answers one. A Notification hook
// cannot approve anything, and `bellwether claude-hook` writes nothing to
// standard output, where a decision hook would put one. Approving a
// permission question is the operator's decision: do not move this hook to
// PermissionRequest, and do not make it print a decision.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RouteSettings } from './harnesses/types.ts';
import { bellwetherHome, claudeSettingsDir, claudeSettingsPath } from './paths.ts';
import { nodeCommand, stablePath } from './stable-path.ts';

/** The notification types that mean a dialog waits on the person. */
export const DIALOG_NOTIFICATIONS = ['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog'] as const;

/** The command name the hook runs. */
export const HOOK_COMMAND = 'claude-hook';

/** The hook's time limit, in seconds. The hook connects to a local socket and exits. */
const HOOK_TIMEOUT_S = 10;

/**
 * The packaged command entry point. From the sources this file is
 * claude-hooks.ts and the entry is cli.ts; from the build, both end in .js.
 */
export function cliEntry(): string {
  return fileURLToPath(new URL(`../cli${path.extname(import.meta.url)}`, import.meta.url));
}

/** One argument quoted for the POSIX shell that Claude Code runs a hook command in. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The command line the child's hook runs: this Node, the command entry, the child id. */
export function hookCommand(childId: string): string {
  return [nodeCommand(), '--disable-warning=ExperimentalWarning', stablePath(cliEntry()), HOOK_COMMAND, '--child', childId].map(shellQuote).join(' ');
}

/**
 * What one child's settings file holds. This module is the file's one
 * writer: a new part is a field here and a few lines in claudeChildSettings,
 * never a second function that writes the same path.
 */
export interface ClaudeSettingsParts {
  /**
   * The Notification hook that reports the child's dialogs. Only a local
   * child gets it: the hook tells the daemon on the child's own machine, and
   * only a local child's record lives there.
   */
  hook: boolean;
  /** Plugins to turn off for this child, by `name@marketplace`: a Bellwether plugin that would add a second set of tools. */
  disablePlugins?: readonly string[];
  /** The directories the child reads beside its working directory. The Bellwether home by default (`childReadSet`). */
  reads?: readonly string[];
  /**
   * The settings documents the child's route hands its harness. They fold into
   * this file, so the harness reads one document: Claude Code keeps the last
   * `--settings` on its line and no other, so a second flag would drop the
   * route's credential (issue #330).
   */
  settings?: RouteSettings;
}

export type ClaudeChildSettings = {
  hooks?: { Notification: { matcher: string; hooks: { type: 'command'; command: string; timeout: number }[] }[] };
  enabledPlugins?: Record<string, false>;
  permissions: { additionalDirectories: string[] };
  sandbox: { filesystem: { allowRead: string[] } };
};

/** One settings document, as Claude Code reads one: a JSON object with any fields. */
export type SettingsDocument = Record<string, unknown>;

/**
 * The document a route's `--settings` value names: inline JSON when it starts
 * with a brace, and otherwise a file the launcher keeps. Both are spellings
 * Claude Code takes, so the leading brace decides between them.
 */
export function readSettingsDocument(value: string, route: string): SettingsDocument {
  const text = value.trim();
  if (text.startsWith('{')) return settingsObject(text, `route ${route}'s --settings is inline JSON that `);
  let body: string;
  try {
    body = fs.readFileSync(value, 'utf8');
  } catch (error) {
    throw new Error(`route ${route}'s --settings file ${value} cannot be read: ${(error as Error).message}`);
  }
  return settingsObject(body, `route ${route}'s --settings file ${value} `);
}

/** One document, parsed, refusing anything that is not an object of settings. */
function settingsObject(text: string, lead: string): SettingsDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${lead}is not JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${lead}is not a JSON object of settings.`);
  return parsed as SettingsDocument;
}

/**
 * Two values under one key: objects merge recursively, lists keep every entry
 * of both, and anything else the route states wins. Bellwether writes only
 * objects, so every key it states survives whatever the route says.
 */
function overlayValue(own: unknown, over: unknown): unknown {
  if (isSettingsObject(own) && isSettingsObject(over)) return overlaySettings(own, over);
  if (Array.isArray(own) && Array.isArray(over)) {
    const merged = [...own];
    for (const entry of over) if (!merged.some((held) => JSON.stringify(held) === JSON.stringify(entry))) merged.push(entry);
    return merged;
  }
  return over;
}

function isSettingsObject(value: unknown): value is SettingsDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * One settings object from the child's own keys and the route's documents,
 * folded left to right: a later document wins a key an earlier one states.
 */
export function foldSettings<T extends object>(own: T, documents: readonly SettingsDocument[]): T & SettingsDocument {
  return documents.reduce<T & SettingsDocument>((held, document) => overlaySettings(held, document) as T & SettingsDocument, own as T & SettingsDocument);
}

/** `over` folded onto `base`, keeping base's key order. */
function overlaySettings(base: SettingsDocument, over: SettingsDocument): SettingsDocument {
  const merged: SettingsDocument = { ...base };
  for (const [key, value] of Object.entries(over)) merged[key] = key in merged ? overlayValue(merged[key], value) : value;
  return merged;
}

/**
 * The directories a child reads beside its working directory, on the machine
 * that runs it: the Bellwether home, which holds its brief, its MCP
 * configuration, its settings and the registry. Not the operator's home and
 * not another checkout: a read beyond these is the brief's to justify, and
 * Claude Code asks about it.
 */
export function childReadSet(): string[] {
  return [path.resolve(bellwetherHome())];
}

/** The settings one Claude Code child starts with. */
export function claudeChildSettings(childId: string, parts: ClaudeSettingsParts = { hook: true }): ClaudeChildSettings & SettingsDocument {
  const reads = [...(parts.reads ?? childReadSet())];
  const settings: ClaudeChildSettings = { permissions: { additionalDirectories: reads }, sandbox: { filesystem: { allowRead: reads } } };
  if (parts.hook) settings.hooks = { Notification: [{ matcher: DIALOG_NOTIFICATIONS.join('|'), hooks: [{ type: 'command', command: hookCommand(childId), timeout: HOOK_TIMEOUT_S }] }] };
  if (parts.disablePlugins?.length) settings.enabledPlugins = Object.fromEntries(parts.disablePlugins.map((id) => [id, false] as const));
  // The route's documents are read here, on the machine whose files they name, so a child on another machine merges its own.
  const documents = (parts.settings?.values ?? []).map((value) => readSettingsDocument(value, parts.settings?.route ?? 'the route'));
  return documents.length ? foldSettings(settings, documents) : settings;
}

/**
 * Write the child's settings with mode 0600 in a 0700 directory, and return
 * the path. Every child gets the file, because its read set lives there.
 */
export function writeClaudeSettings(childId: string, parts: ClaudeSettingsParts = { hook: true }): string {
  const settings = claudeChildSettings(childId, parts);
  const dir = claudeSettingsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = claudeSettingsPath(childId);
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

/** Remove a child's settings. A file that is already gone is not an error. */
export function removeClaudeSettings(childId: string): void {
  fs.rmSync(claudeSettingsPath(childId), { force: true });
}

/** What the daemon records for one hook input. */
export interface HookDialog {
  open: true;
  title: string;
  kind: string;
}

/**
 * The dialog a Notification hook's input names, or undefined for any other
 * input: another hook event, a notification that is not a dialog, such as
 * `idle_prompt`, or text that is not the JSON Claude Code sends.
 */
export function dialogFromHook(input: string): HookDialog | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(input);
  } catch {
    return undefined;
  }
  if (!payload || typeof payload !== 'object') return undefined;
  const { hook_event_name: event, notification_type: kind, message, title } = payload as Record<string, unknown>;
  if (event !== 'Notification' || typeof kind !== 'string' || !(DIALOG_NOTIFICATIONS as readonly string[]).includes(kind)) return undefined;
  const text = typeof message === 'string' && message.trim() ? message.trim() : typeof title === 'string' && title.trim() ? title.trim() : `a Claude Code ${kind.replace(/_/g, ' ')} with no message`;
  return { open: true, title: text, kind };
}
