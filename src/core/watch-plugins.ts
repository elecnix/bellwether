// What may run as a watch, and with what (docs/design/watch-plugins.md,
// "Registration" and "Security"). A plugin is a directory with a
// `plugin.json` manifest and a command, from the package's `plugins/` or the
// local plugin directory, read again at each lookup so a plugin written in the
// same session registers without a daemon restart. A tool call names a plugin
// and parameters, never a command. Parameters are checked against the
// manifest's schema, and a secret comes only from a preset somebody wrote on
// this machine, read when the plugin starts and never stored.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PluginSource } from './watch-types.ts';
import { installDirectory } from './layout.ts';
import { checkNamespace, checkTools, type ToolSpec } from './plugin-tools.ts';

/** A refusal a person or a model reads: what was refused, and why, never a secret value. */
export class WatchRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WatchRefused';
  }
}

export interface PluginManifest {
  name: string;
  description: string;
  /** The program and its arguments, run from the plugin's directory. */
  command: string[];
  /** `plugin/1`, the frames of the design, or `lines`. A manifest that says `watch/1` reads as `plugin/1`. */
  protocol: 'plugin/1' | 'lines';
  /** A shorter name for the namespace its tools go under, when the plugin's own name would make a tool name too long. */
  alias?: string;
  params: JsonSchema;
  /** The secret names the plugin needs, which only a preset supplies. */
  secrets: string[];
  /** The tools the plugin declares, by their part after the namespace. */
  tools: Record<string, ToolSpec>;
  /** Binaries that must be on the daemon's PATH. */
  requires: string[];
  /** `machine` allows one watch of this plugin per machine. */
  exclusive: 'machine' | null;
  heartbeatSeconds: number;
  /** Tell the plugin when an event reaches the session and when the model reads it. */
  feedback: boolean;
  /** Variables of the daemon's environment the plugin may see, beyond PATH, HOME, LANG and TMPDIR. */
  env: string[];
  /** For a `lines` plugin: a clean exit means the source ended. */
  doneOnExit: boolean;
  /** For a `lines` plugin: the kind each line's event takes. */
  linesKind: string;
  /** The resident memory, in MiB, past which the supervisor ends the plugin's process group. None when absent. */
  memoryMb?: number;
  /** The keys the manifest sets that this release does not know, which it ignores and the supervisor warns of. */
  unknownKeys: string[];
}

export interface FoundPlugin {
  manifest: PluginManifest;
  dir: string;
  source: PluginSource;
}

/** Where plugins are looked for. A test names its own directories. */
export interface PluginRoots {
  packaged?: string;
  local?: string;
  /** A lookup that met a local plugin under a packaged name refuses it instead of quietly taking the packaged one. */
  preferLocal?: boolean;
}

const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// A variable that carries a credential, as test/lab/credentials.ts names one: a
// plugin receives its secrets from a preset, never from the daemon's environment.
const CREDENTIAL_NAME = /_(?:KEY|KEY_ID|TOKEN|TOKEN_FILE|SECRET|PASSWORD|CREDENTIALS?)$|^(?:AWS|AZURE|ARM|GOOGLE_CLOUD|GCLOUD|CLOUDSDK)_/i;
/** The longest string a schema without `maxLength` accepts. */
export const DEFAULT_STRING_MAX = 4_096;
/** The longest array a schema without `maxItems` accepts. */
export const DEFAULT_ITEMS_MAX = 256;

/** The plugins this package ships. */
export function packagedPluginsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['BELLWETHER_PACKAGED_PLUGINS'] ?? installDirectory('plugins');
}

/** The plugins an agent or a person added on this machine. */
export function localPluginsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['BELLWETHER_PLUGINS'];
  if (override) return override;
  return path.join(env['XDG_CONFIG_HOME'] || path.join(os.homedir(), '.config'), 'bellwether', 'plugins');
}

/** The presets file on this machine. */
export function presetsPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['BELLWETHER_WATCHES'];
  if (override) return override;
  return path.join(env['XDG_CONFIG_HOME'] || path.join(os.homedir(), '.config'), 'bellwether', 'watches.json');
}

/** Refuse a path that another user can write, or that another user owns. */
function ownedAlone(file: string, what: string): void {
  const stat = fs.statSync(file);
  const uid = process.getuid?.();
  if ((stat.mode & 0o022) !== 0 || (uid !== undefined && stat.uid !== uid)) throw new WatchRefused(`${what} ${file} is one another user can write, so Bellwether does not run it. Make it yours with mode 0700 for a directory or 0600 for a file.`);
}

/** Every plugin the package and the local directory offer, packaged first. */
export function listPlugins(roots: PluginRoots = {}): FoundPlugin[] {
  const found: FoundPlugin[] = [];
  for (const [source, root] of [['package', roots.packaged ?? packagedPluginsDir()], ['local', roots.local ?? localPluginsDir()]] as const) {
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!PLUGIN_NAME.test(name)) continue;
      try {
        found.push(loadPlugin(path.join(root, name), source));
      } catch {
        // A broken plugin is refused by name when someone asks for it.
      }
    }
  }
  return found;
}

/**
 * The plugin a watch names, read now from disk. The packaged one wins a name
 * both define. A local plugin directory or manifest another user can write is
 * refused, because its command would run as this user.
 */
export function findPlugin(name: string, roots: PluginRoots = {}): FoundPlugin {
  if (!PLUGIN_NAME.test(name)) throw new WatchRefused(`${JSON.stringify(name)} is not a plugin name: lower case letters, digits and dashes, up to 64 characters.`);
  const packagedDir = path.join(roots.packaged ?? packagedPluginsDir(), name);
  const localDir = path.join(roots.local ?? localPluginsDir(), name);
  const packaged = fs.existsSync(path.join(packagedDir, 'plugin.json'));
  const local = fs.existsSync(path.join(localDir, 'plugin.json'));
  if (packaged && local && roots.preferLocal) throw new WatchRefused(`The local plugin ${localDir} takes the name of a packaged plugin, which keeps the name. Rename the local one.`);
  if (packaged) return loadPlugin(packagedDir, 'package');
  if (local) {
    const root = roots.local ?? localPluginsDir();
    ownedAlone(root, 'The local plugin directory');
    return loadPlugin(localDir, 'local');
  }
  throw new WatchRefused(`There is no plugin named ${name} in ${roots.packaged ?? packagedPluginsDir()} or ${roots.local ?? localPluginsDir()}. watch_list names the plugins this machine offers.`);
}

function loadPlugin(dir: string, source: PluginSource): FoundPlugin {
  const file = path.join(dir, 'plugin.json');
  if (source === 'local') {
    ownedAlone(dir, 'The plugin directory');
    ownedAlone(file, 'The plugin manifest');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new WatchRefused(`The manifest ${file} does not read as JSON: ${(error as Error).message}`);
  }
  return { manifest: checkManifest(raw, path.basename(dir), file), dir, source };
}

/** Every key a manifest may set in this release. A key outside it is ignored, and named in a warning. */
const MANIFEST_KEYS = new Set(['name', 'description', 'command', 'protocol', 'alias', 'params', 'secrets', 'tools', 'requires', 'exclusive', 'heartbeatSeconds', 'feedback', 'env', 'doneOnExit', 'linesKind', 'memoryMb']);

/** A manifest with every field checked and every default filled. */
export function checkManifest(raw: unknown, dirName: string, file: string): PluginManifest {
  const fail = (why: string): never => {
    throw new WatchRefused(`The manifest ${file} is refused: ${why}.`);
  };
  if (!isRecord(raw)) return fail('it is not a JSON object');
  const name = raw['name'];
  if (typeof name !== 'string' || !PLUGIN_NAME.test(name)) return fail('name is lower case letters, digits and dashes');
  if (name !== dirName) return fail(`it names itself ${name}, and its directory is ${dirName}`);
  const command = raw['command'];
  if (!Array.isArray(command) || !command.length || !command.every((part) => typeof part === 'string' && part.length > 0)) return fail('command is a list of strings, the program first');
  const declared = raw['protocol'];
  if (declared !== 'plugin/1' && declared !== 'watch/1' && declared !== 'lines') return fail('protocol is plugin/1 or lines');
  const protocol = declared === 'lines' ? 'lines' : 'plugin/1';
  const params = raw['params'] ?? { type: 'object', properties: {} };
  if (!isRecord(params) || params['type'] !== 'object') return fail('params is a JSON Schema of type object');
  const secrets = raw['secrets'] ?? [];
  if (!Array.isArray(secrets) || !secrets.every((entry) => typeof entry === 'string' && SECRET_NAME.test(entry))) return fail('secrets is a list of variable names');
  const alias = raw['alias'];
  if (alias !== undefined && typeof alias !== 'string') return fail('alias is a string');
  if ('actions' in raw) return fail('actions became tools: declare each as a tool with a description and a schema');
  let tools: { tool: string; spec: ToolSpec }[];
  try {
    checkNamespace({ name, ...(alias ? { alias } : {}) });
    tools = checkTools({ name, ...(alias ? { alias } : {}) }, raw['tools'] ?? {});
  } catch (error) {
    return fail((error as Error).message.replace(/\.$/, ''));
  }
  if (protocol === 'lines' && tools.length) return fail('a lines plugin declares no tools, because it reads no frames');
  const requires = raw['requires'] ?? [];
  if (!Array.isArray(requires) || !requires.every((entry) => typeof entry === 'string' && /^[A-Za-z0-9._+-]{1,64}$/.test(entry))) return fail('requires is a list of binary names');
  const exclusive = raw['exclusive'] ?? null;
  if (exclusive !== null && exclusive !== 'machine') return fail('exclusive is null or "machine"');
  const heartbeat = raw['heartbeatSeconds'] ?? 300;
  if (typeof heartbeat !== 'number' || !Number.isFinite(heartbeat) || heartbeat < 1 || heartbeat > 86_400) return fail('heartbeatSeconds is a number of seconds from 1 to 86400');
  const feedback = raw['feedback'] ?? false;
  if (typeof feedback !== 'boolean') return fail('feedback is true or false');
  const env = raw['env'] ?? [];
  if (!Array.isArray(env) || !env.every((entry) => typeof entry === 'string' && ENV_NAME.test(entry))) return fail('env is a list of variable names');
  const credential = (env as string[]).find((entry) => CREDENTIAL_NAME.test(entry));
  if (credential) return fail(`env names ${credential}, which carries a credential: a plugin takes its secrets from a preset, never from the daemon's environment`);
  const doneOnExit = raw['doneOnExit'] ?? false;
  if (typeof doneOnExit !== 'boolean') return fail('doneOnExit is true or false');
  const linesKind = raw['linesKind'] ?? 'line';
  if (typeof linesKind !== 'string' || !/^[a-z0-9_.-]{1,32}$/.test(linesKind)) return fail('linesKind is a short lower case name');
  const memoryMb = raw['memoryMb'];
  if (memoryMb !== undefined && (typeof memoryMb !== 'number' || !Number.isInteger(memoryMb) || memoryMb < 16 || memoryMb > 65_536)) return fail('memoryMb is a whole number of MiB from 16 to 65536');
  return {
    name,
    description: typeof raw['description'] === 'string' ? raw['description'] : '',
    command: command as string[],
    protocol,
    params: params as JsonSchema,
    secrets: secrets as string[],
    ...(alias ? { alias } : {}),
    tools: Object.fromEntries(tools.map((entry) => [entry.tool, entry.spec])),
    requires: requires as string[],
    exclusive,
    heartbeatSeconds: heartbeat,
    feedback,
    env: env as string[],
    doneOnExit,
    linesKind,
    ...(memoryMb !== undefined ? { memoryMb: memoryMb as number } : {}),
    unknownKeys: Object.keys(raw).filter((key) => !MANIFEST_KEYS.has(key)).sort(),
  };
}

/** The part of JSON Schema a manifest may use. */
export interface JsonSchema {
  type?: 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array';
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  maxItems?: number;
  description?: string;
}

/**
 * Parameters checked against a schema. Every object takes only the
 * properties its schema names, whatever `additionalProperties` says, and
 * every string and list has a bound, so a value cannot carry more than the
 * manifest meant it to.
 */
export function validateParams(manifest: Pick<PluginManifest, 'params'>, params: unknown, label = 'params'): Record<string, unknown> {
  if (!isRecord(params)) throw new WatchRefused(`${label} is an object.`);
  checkValue(manifest.params, params, label);
  return params;
}

function checkValue(schema: JsonSchema, value: unknown, at: string): void {
  if (schema.enum && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) throw new WatchRefused(`${at} is not one of ${schema.enum.map((option) => JSON.stringify(option)).join(', ')}.`);
  switch (schema.type) {
    case 'object': {
      if (!isRecord(value)) throw new WatchRefused(`${at} is not an object.`);
      const properties = schema.properties ?? {};
      for (const key of Object.keys(value)) if (!(key in properties)) throw new WatchRefused(`${at}.${key} is not in the plugin's schema, which takes ${Object.keys(properties).join(', ') || 'no field'}.`);
      for (const key of schema.required ?? []) if (value[key] === undefined) throw new WatchRefused(`${at}.${key} is required.`);
      for (const [key, inner] of Object.entries(properties)) if (value[key] !== undefined) checkValue(inner, value[key], `${at}.${key}`);
      return;
    }
    case 'string': {
      if (typeof value !== 'string') throw new WatchRefused(`${at} is not a string.`);
      const max = Math.min(schema.maxLength ?? DEFAULT_STRING_MAX, DEFAULT_STRING_MAX * 16);
      if (value.length > max) throw new WatchRefused(`${at} is longer than ${max} characters.`);
      if (schema.minLength !== undefined && value.length < schema.minLength) throw new WatchRefused(`${at} is shorter than ${schema.minLength} characters.`);
      if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) throw new WatchRefused(`${at} does not match ${schema.pattern}.`);
      return;
    }
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) throw new WatchRefused(`${at} is not ${schema.type === 'integer' ? 'an integer' : 'a number'}.`);
      if (schema.minimum !== undefined && value < schema.minimum) throw new WatchRefused(`${at} is below ${schema.minimum}.`);
      if (schema.maximum !== undefined && value > schema.maximum) throw new WatchRefused(`${at} is above ${schema.maximum}.`);
      return;
    }
    case 'boolean':
      if (typeof value !== 'boolean') throw new WatchRefused(`${at} is not a boolean.`);
      return;
    case 'array': {
      if (!Array.isArray(value)) throw new WatchRefused(`${at} is not a list.`);
      const max = Math.min(schema.maxItems ?? DEFAULT_ITEMS_MAX, DEFAULT_ITEMS_MAX * 16);
      if (value.length > max) throw new WatchRefused(`${at} has more than ${max} items.`);
      value.forEach((item, index) => {
        if (schema.items) checkValue(schema.items, item, `${at}[${index}]`);
        else if (typeof item === 'string' && item.length > DEFAULT_STRING_MAX) throw new WatchRefused(`${at}[${index}] is longer than ${DEFAULT_STRING_MAX} characters.`);
      });
      return;
    }
    default:
      // A schema with no type takes JSON of any shape, still bounded in size.
      if (JSON.stringify(value ?? null).length > DEFAULT_STRING_MAX * 16) throw new WatchRefused(`${at} is larger than ${DEFAULT_STRING_MAX * 16} characters of JSON.`);
  }
}

/** One preset: a plugin, its parameters, and where each secret it needs is kept. */
export interface Preset {
  plugin: string;
  params: Record<string, unknown>;
  secrets?: Record<string, string>;
  /** `machine` shows the watch's tools to every session here. Only a preset, which a person writes, widens it. */
  visibility?: 'owner' | 'machine';
  /** Whether the watch's plugin may ask the daemon to resume a retired agent. Only a preset, which a person writes, grants it. */
  mayResume?: boolean;
  /** `daemon`: the daemon starts the watch at its own start and owns it, because it serves the machine rather than one session. Only a preset, which a person writes, says so. */
  owner?: 'daemon';
}

/** The presets on this machine, from a file only its owner can write. No file is no presets. */
export function readPresets(file = presetsPath()): Record<string, Preset> {
  if (!fs.existsSync(file)) return {};
  ownedAlone(file, 'The presets file');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new WatchRefused(`The presets file ${file} does not read as JSON: ${(error as Error).message}`);
  }
  const presets = isRecord(raw) && isRecord(raw['presets']) ? raw['presets'] : {};
  const out: Record<string, Preset> = {};
  for (const [name, preset] of Object.entries(presets)) {
    if (!isRecord(preset) || typeof preset['plugin'] !== 'string') continue;
    const secrets = isRecord(preset['secrets']) ? Object.fromEntries(Object.entries(preset['secrets']).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && SECRET_NAME.test(entry[0]))) : undefined;
    const visibility = preset['visibility'] === 'machine' ? 'machine' : undefined;
    out[name] = { plugin: preset['plugin'], params: isRecord(preset['params']) ? preset['params'] : {}, ...(secrets ? { secrets } : {}), ...(visibility ? { visibility } : {}), ...(preset['mayResume'] === true ? { mayResume: true } : {}), ...(preset['owner'] === 'daemon' ? { owner: 'daemon' as const } : {}) };
  }
  return out;
}

/** How a secret reference reads the macOS login keychain. A test passes its own. */
export interface SecretReaders {
  keychain?: (service: string, account: string) => string | undefined;
}

function systemKeychain(service: string, account: string): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  try {
    return execFileSync('security', ['find-generic-password', '-s', service, '-a', account, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\n$/, '');
  } catch {
    return undefined;
  }
}

/**
 * The value a reference names: `file:<path>` for a whole file, `file:<path>#NAME`
 * for one `NAME=value` or `export NAME=value` line, `keychain:<service>/<account>`
 * for the macOS login keychain. A refusal names the reference and never a value.
 */
export function resolveSecret(reference: string, readers: SecretReaders = {}): string {
  if (reference.startsWith('file:')) {
    const [rawPath, name] = reference.slice('file:'.length).split('#', 2) as [string, string | undefined];
    const file = rawPath.startsWith('~/') ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      throw new WatchRefused(`The secret reference file:${rawPath} names a file that is not there.`);
    }
    if ((stat.mode & 0o077) !== 0) throw new WatchRefused(`The secret file ${file} is one a group or other users can read, so Bellwether does not read it. Give it mode 0600.`);
    const text = fs.readFileSync(file, 'utf8');
    if (!name) return text.replace(/\r?\n$/, '');
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!match || match[1] !== name) continue;
      const value = (match[2] ?? '').trim();
      return /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
    }
    throw new WatchRefused(`The secret file ${file} names no ${name}.`);
  }
  if (reference.startsWith('keychain:')) {
    const [service, account] = reference.slice('keychain:'.length).split('/', 2);
    if (!service || !account) throw new WatchRefused(`The secret reference ${reference} is keychain:<service>/<account>.`);
    const value = (readers.keychain ?? systemKeychain)(service, account);
    if (value === undefined) throw new WatchRefused(`The login keychain has no ${service}/${account} this daemon can read. A daemon started outside the login session cannot read the keychain, so use a file: reference instead.`);
    return value;
  }
  throw new WatchRefused(`A secret reference is file: or keychain:, and ${JSON.stringify(reference.split(':')[0])} is neither.`);
}

/** The text with each secret value replaced by its name, for the plugin's log. */
export function redactSecrets(text: string, secrets: Readonly<Record<string, string>>): string {
  let out = text;
  for (const [name, value] of Object.entries(secrets).sort((a, b) => b[1].length - a[1].length)) {
    if (value.length < 4) continue;
    out = out.split(value).join(`[${name}]`);
  }
  return out;
}

/** Which of the binaries a manifest requires are missing from a PATH. */
export function missingBinaries(requires: readonly string[], pathValue = process.env['PATH'] ?? ''): string[] {
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  return requires.filter((binary) => !dirs.some((dir) => {
    try {
      fs.accessSync(path.join(dir, binary), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
