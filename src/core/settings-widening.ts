// The keys of a caller's --settings document that no flag stands for: the
// sandbox, autoMode and hooks (issue #909). Each is compared with what the
// spawning session's own settings say (src/core/own-settings.ts). The rule
// fails closed: a sandbox key passes only when it tightens whatever the
// spawner has, or adds nothing to it.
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

/** The value at a dotted key of a settings document. */
export function settingAt(document: unknown, key: string): unknown {
  return key.split('.').reduce<unknown>((value, part) => (isObject(value) ? value[part] : undefined), document);
}

/** Every key under `value` that holds no further object, as a dotted path from `key`. */
function leaves(key: string, value: unknown): [string, unknown][] {
  if (value === undefined) return [];
  return isObject(value) ? Object.entries(value).flatMap(([name, held]) => leaves(`${key}.${name}`, held)) : [[key, value]];
}

/** The keys of a document this module judges, whatever they hold. */
export function guardedKeys(document: SettingsDocument): string[] {
  const hooks = isObject(document['hooks']) ? Object.keys(document['hooks']).map((event) => `hooks.${event}`) : document['hooks'] === undefined ? [] : ['hooks'];
  return [...leaves('sandbox', document['sandbox']).map(([key]) => key), ...leaves('autoMode', document['autoMode']).map(([key]) => key), ...hooks, ...(document['disableAllHooks'] === undefined ? [] : ['disableAllHooks'])];
}

function sandboxWidens(key: string, value: unknown, own: unknown): boolean {
  const tight = TIGHTENS_AT[key];
  if (tight !== undefined && value === tight) return false;
  if (Array.isArray(value)) {
    if (DENY_LISTS.includes(key)) return false;
    return value.some((entry) => !(Array.isArray(own) && own.some((held) => isDeepStrictEqual(held, entry))));
  }
  return !isDeepStrictEqual(value, own);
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

/** The guarded keys of `document` that give a session more than `own` does. */
export function widenedKeys(own: SettingsDocument, document: SettingsDocument): string[] {
  const found = leaves('sandbox', document['sandbox'])
    .filter(([key, value]) => sandboxWidens(key, value, settingAt(own, key)))
    .map(([key]) => key);
  for (const [key, value] of leaves('autoMode', document['autoMode'])) {
    if (!isDeepStrictEqual(value, settingAt(own, key))) found.push(key);
  }
  const hooks = document['hooks'];
  if (hooks !== undefined && !isObject(hooks)) found.push('hooks');
  for (const [event, groups] of Object.entries(isObject(hooks) ? hooks : {})) {
    const held = hooksOf(settingAt(own, `hooks.${event}`)) ?? [];
    const given = hooksOf(groups);
    if (!given || given.some((one) => !held.some((other) => isDeepStrictEqual(one, other)))) found.push(`hooks.${event}`);
  }
  // Turning every hook off drops the guards the spawner runs under.
  const off = document['disableAllHooks'];
  if (off !== undefined && off !== false && own['disableAllHooks'] !== true) found.push('disableAllHooks');
  return found;
}
