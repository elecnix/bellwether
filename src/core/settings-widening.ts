// What a settings document from a caller's --settings or a route gives a
// child beyond the spawning session's own settings (issue #909). The rule is
// an allow list, so a Claude Code setting added later is refused until someone
// looks at it: a key passes when it is on the harmless list, when it only
// tightens, or when its value stays within the spawner's own. The header of
// src/core/own-settings.ts gives each key on the list and its reason.
import { isDeepStrictEqual } from 'node:util';
import type { SettingsDocument } from './claude-hooks.ts';

/** Sandbox keys that only tighten when they hold this value. */
const TIGHTENS_AT: Readonly<Record<string, boolean>> = {
  'sandbox.enabled': true,
  'sandbox.failIfUnavailable': true,
  'sandbox.network.allowManagedDomainsOnly': true,
  'sandbox.filesystem.allowManagedReadPathsOnly': true,
  'sandbox.autoAllowBashIfSandboxed': false,
  'sandbox.allowUnsandboxedCommands': false,
  'sandbox.network.allowAllUnixSockets': false,
  'sandbox.network.allowLocalBinding': false,
  'sandbox.enableWeakerNestedSandbox': false,
  'sandbox.enableWeakerNetworkIsolation': false,
};

/** Sandbox lists that only tighten: each entry is one more thing denied. */
const DENY_LISTS: readonly string[] = ['sandbox.network.deniedDomains', 'sandbox.filesystem.denyWrite', 'sandbox.filesystem.denyRead'];

function isObject(value: unknown): value is SettingsDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The top-level keys that run nothing and grant nothing, so any session may set them. */
export const HARMLESS_SETTINGS: readonly string[] = ['$schema', 'model', 'effortLevel', 'alwaysThinkingEnabled', 'showThinkingSummaries', 'language', 'theme', 'verbose', 'spinnerTipsEnabled', 'showTurnDuration', 'prefersReducedMotion', 'includeCoAuthoredBy', 'attribution', 'autoCompactEnabled'];

/** Permission keys that only tighten: each rule here denies or asks. */
const TIGHTENING_PERMISSIONS: readonly string[] = ['deny', 'ask'];

/** The value at a dotted key of a settings document. */
export function settingAt(document: unknown, key: string): unknown {
  return at(document, key.split('.'));
}

/** The value at a path, whose parts may hold dots, as a plugin's id can. */
function at(document: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>((value, part) => (isObject(value) ? value[part] : undefined), document);
}

/** Every value under `value` that holds no further object, each with its path. */
function leaves(path: readonly string[], value: unknown): [string[], unknown][] {
  if (value === undefined) return [];
  return isObject(value) ? Object.entries(value).flatMap(([name, held]) => leaves([...path, name], held)) : [[[...path], value]];
}

/**
 * The values of a document that need the spawner's own settings to judge,
 * each with its path: all but the harmless and the tightening ones, and the
 * keys in `handled`, which the flag check judges.
 */
function judged(document: SettingsDocument, handled: ReadonlySet<string>): [string[], unknown][] {
  const found: [string[], unknown][] = [];
  for (const [key, value] of Object.entries(document)) {
    if (HARMLESS_SETTINGS.includes(key) || handled.has(key)) continue;
    if (key === 'hooks') {
      found.push(...(isObject(value) ? Object.entries(value).map(([event, groups]): [string[], unknown] => [[key, event], groups]) : [[[key], value] as [string[], unknown]]));
      continue;
    }
    for (const [path, held] of leaves([key], value)) {
      const name = path.join('.');
      if (handled.has(name)) continue;
      if (key === 'permissions' && TIGHTENING_PERMISSIONS.includes(path[1] ?? '')) continue;
      if (name === 'permissions.disableBypassPermissionsMode' && held === 'disable') continue;
      found.push([path, held]);
    }
  }
  return found;
}

/** The names of the keys `widenedKeys` would read the spawner's settings for. */
export function guardedKeys(document: SettingsDocument, handled: ReadonlySet<string>): string[] {
  return judged(document, handled).map(([path]) => path.join('.'));
}

/** Whether a value adds anything to what `own` holds: a list by its entries, anything else by being equal. */
function beyondOwn(value: unknown, own: unknown): boolean {
  if (Array.isArray(value)) return value.some((entry) => !(Array.isArray(own) && own.some((held) => isDeepStrictEqual(held, entry))));
  return !isDeepStrictEqual(value, own);
}

function sandboxWidens(key: string, value: unknown, own: unknown): boolean {
  const tight = TIGHTENS_AT[key];
  if (tight !== undefined && value === tight) return false;
  if (Array.isArray(value) && DENY_LISTS.includes(key)) return false;
  return beyondOwn(value, own);
}

/** One hook with the matcher it runs on, for each hook of one event, or undefined when the event isn't the shape Claude Code reads. */
function hooksOf(groups: unknown): [string, unknown][] | undefined {
  if (groups === undefined) return [];
  if (!Array.isArray(groups)) return undefined;
  const found: [string, unknown][] = [];
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group['hooks'])) return undefined;
    for (const hook of group['hooks']) found.push([String(group['matcher'] ?? ''), hook]);
  }
  return found;
}

function hooksWiden(groups: unknown, own: unknown): boolean {
  const held = hooksOf(own) ?? [];
  const given = hooksOf(groups);
  return !given || given.some((one) => !held.some((other) => isDeepStrictEqual(one, other)));
}

/** The keys of `document` that give a session more than `own` does. */
export function widenedKeys(own: SettingsDocument, document: SettingsDocument, handled: ReadonlySet<string>): string[] {
  return judged(document, handled)
    .filter(([path, value]) => {
      const name = path.join('.');
      const held = at(own, path);
      if (path[0] === 'sandbox') return sandboxWidens(name, value, held);
      if (path[0] === 'autoMode') return !isDeepStrictEqual(value, held);
      if (path[0] === 'hooks') return path.length === 1 || hooksWiden(value, held);
      // Turning every hook off drops the guards the spawner runs under.
      if (name === 'disableAllHooks') return value !== false && held !== true;
      return beyondOwn(value, held);
    })
    .map(([path]) => path.join('.'));
}
