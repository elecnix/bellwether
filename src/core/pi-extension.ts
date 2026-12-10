// A pi child's Bellwether tools. Each pi child starts with `-e` naming the pi
// extension inside the package that runs the spawn, the way a Claude Code
// child starts with its own MCP config, so the child has its tools whatever
// the host's global pi settings hold. A child on another machine gets the path
// that machine's package resolves, through `bellwether relay-register`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { entryFile } from './layout.ts';
import { stablePath } from './stable-path.ts';

/**
 * The tab variable that names the extension a pi child was started with. A
 * copy of the extension loaded from anywhere else stands down, so a host that
 * also installed Bellwether as a pi package does not register the tools twice.
 */
export const PI_EXTENSION_ENV = 'BELLWETHER_PI_EXTENSION';

/** The package that holds Bellwether's pi extension. */
export const BELLWETHER_PACKAGE = '@elecnix/bellwether';

/**
 * The packaged pi extension, resolved from the install's layout so a bundled
 * copy starts the file it ships.
 */
export function piExtensionEntry(): string {
  return entryFile('integrations/pi/extension');
}

/**
 * The pi extension of the package that is running, or an error that names the
 * missing file, or the copy in pi's settings that would make the child exit.
 */
export function resolvePiExtension(entry: string = piExtensionEntry()): string {
  assertNoGuardlessPiCopy();
  if (!fs.existsSync(entry)) throw new Error(`Bellwether cannot start a pi child: its pi extension ${entry} does not exist, so the child would have no Bellwether tools. Reinstall @elecnix/bellwether on this machine.`);
  return entry;
}

/**
 * The extension a person's own line names for a session Bellwether did not
 * start (issue #149). Unlike a spawn's `-e`, this one is for a session the
 * person runs by hand: it throws with the reason rather than with a spawn's
 * refusal, and it makes no guard against pi's settings, because the person's
 * line stands beside whatever those settings load.
 */
export function piExtensionForLine(entry: string = piExtensionEntry()): string {
  const file = stablePath(entry);
  if (!fs.existsSync(file)) throw new Error(`its pi extension ${file} does not exist on this machine, so a line cannot name it`);
  return file;
}

/** The same file, compared through symbolic links. A path that does not exist matches nothing. */
export function sameFile(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * Whether this copy of the extension should register nothing: the session was
 * started with `-e` naming another copy of it. A stale variable that names a
 * file this process was not started with does not count.
 */
export function standDown(self: string, env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv): boolean {
  const named = env[PI_EXTENSION_ENV];
  if (!named || sameFile(named, self)) return false;
  return argv.some((arg, index) => (arg === '-e' || arg === '--extension') && argv[index + 1] !== undefined && sameFile(argv[index + 1] as string, named));
}

/** pi's agent directory, where its settings and the packages it installed live. */
export function piAgentDir(): string {
  return process.env['PI_CODING_AGENT_DIR'] ?? path.join(os.homedir(), '.pi', 'agent');
}

/** Where pi keeps a package source it installed: npm and git under the agent directory, a local path as written. */
function packageDir(agentDir: string, source: string): string | undefined {
  if (source.startsWith('npm:')) {
    const name = source.slice(4).replace(/(?<=.)@[^/]*$/, '');
    return path.join(agentDir, 'npm', 'node_modules', name);
  }
  if (source.startsWith('git:')) return path.join(agentDir, 'git', source.slice(4).replace(/@[^/]*$/, ''));
  if (/^[a-z]+:/i.test(source)) return undefined;
  return path.resolve(agentDir, source.replace(/^~(?=\/)/, os.homedir()));
}

/** Whether a package directory holds Bellwether: its manifest names it. */
function isBellwether(dir: string): boolean {
  return manifestName(dir) === BELLWETHER_PACKAGE;
}

/** The `name` a package manifest gives, from a directory or a file inside the package, or undefined when none is readable. */
function manifestName(target: string): string | undefined {
  let here = target;
  try {
    if (fs.statSync(here).isFile()) here = path.dirname(here);
  } catch {
    // A package that is not installed keeps its own name in the source alone.
  }
  for (let depth = 0; depth < 5; depth += 1) {
    try {
      const name = (JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')) as { name?: unknown }).name;
      if (typeof name === 'string') return name;
    } catch {
      // No manifest here, so look one directory up.
    }
    const up = path.dirname(here);
    if (up === here) break;
    here = up;
  }
  return undefined;
}

/**
 * Whether a pi extension source names Bellwether itself (issue #561): its
 * package by name, its repository, or a path inside an installed copy. A
 * session that loads a second copy registers the same tools twice, and pi
 * exits when two extensions do, so neither the user's list nor a restart may
 * name one.
 */
export function piSourceIsBellwether(source: string, agentDir: string = piAgentDir()): boolean {
  const trimmed = source.trim();
  if (!trimmed || trimmed.startsWith('builtin:')) return false;
  if (trimmed.startsWith('npm:')) {
    if (trimmed.slice(4).replace(/(?<=.)@[^/]*$/, '') === BELLWETHER_PACKAGE) return true;
  }
  const repo = trimmed.startsWith('git:') ? trimmed.slice(4).replace(/^[a-z]+:\/\//i, '').replace(/@[^/]*$/, '').replace(/\.git$/, '') : undefined;
  if (repo && /(^|\/)elecnix\/bellwether$/.test(repo)) return true;
  const dir = packageDir(agentDir, trimmed.replace(/^~(?=\/)/, os.homedir()));
  return dir ? isBellwether(dir) : false;
}

/**
 * Every extension a pi session's own command line named, as the entries a
 * record keeps (issue #561), less Bellwether's own copy, which every line
 * Bellwether writes names anyway. A relative source becomes absolute against
 * the directory pi runs in, which is the only place it could mean.
 */
export function piExtensionEntries(argv: readonly string[], cwd?: string): string[] {
  const found: string[] = [];
  let inFlag = false;
  for (const arg of argv) {
    if (arg === '--') break;
    if (arg.startsWith('-')) {
      const [flag, value] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
      const names = flag === '-e' || flag === '--extension';
      inFlag = names && value === undefined;
      if (names && value) found.push(value);
      continue;
    }
    if (inFlag) found.push(arg);
    inFlag = false;
  }
  // Bellwether's own copy, by package and by the file the tab named, which is
  // the one this session loaded even when its package is not on this machine.
  const own = [process.env[PI_EXTENSION_ENV], piExtensionEntry()].filter((file): file is string => Boolean(file)).map((file) => path.resolve(file));
  const entries: string[] = [];
  for (const source of found) {
    if (piSourceIsBellwether(source)) continue;
    if (!/^[a-z]+:/i.test(source) && own.includes(path.resolve(source.replace(/^~(?=\/)/, os.homedir())))) continue;
    const absolute = /^[a-z]+:/i.test(source) || source.startsWith('/') ? source : cwd ? path.resolve(cwd, source.replace(/^~(?=\/)/, os.homedir())) : undefined;
    if (!absolute) continue;
    const entry = `extension:${absolute}`;
    if (!entries.includes(entry)) entries.push(entry);
  }
  return entries;
}

/**
 * One pi extension source in the form two spellings of it share: an npm
 * package without its version, a git repository without its scheme, user,
 * `.git` or ref, and a path made absolute against the directory that names it.
 */
function sourceKey(source: string, base: string): string {
  const trimmed = source.trim();
  if (trimmed.startsWith('npm:')) return `npm:${trimmed.slice(4).replace(/(?<=.)@[^/]*$/, '')}`;
  const git = /^(git:|https?:\/\/|ssh:\/\/|git@)/i.test(trimmed);
  if (git) {
    const repo = trimmed
      .replace(/^git:/i, '')
      .replace(/^[a-z]+:\/\//i, '')
      .replace(/^[^@/]+@/, '')
      .replace(/^([^/:]+):(?!\d)/, '$1/')
      .replace(/@[^/]*$/, '')
      .replace(/\.git$/, '')
      .replace(/\/+$/, '');
    return `git:${repo.toLowerCase()}`;
  }
  if (/^[a-z]+:/i.test(trimmed)) return trimmed;
  return path.resolve(base, trimmed.replace(/^~(?=\/)/, os.homedir()));
}

/**
 * The settings file that already has pi load an extension source in every
 * session started in `cwd`, or undefined when none does. pi loads each entry
 * of `packages` and of `extensions`, from the user's settings and from the
 * project's `.pi/settings.json`, whatever a launch line names, and a second
 * copy from `-e` registers the same tools twice, which makes pi exit. A
 * package whose filter lists no extension loads none.
 */
export function piSettingsLoad(source: string, cwd: string | undefined, agentDir: string = piAgentDir()): string | undefined {
  const files = [path.join(agentDir, 'settings.json'), ...(cwd ? [path.join(cwd, '.pi', 'settings.json')] : [])];
  for (const file of files) {
    const settings = readSettings(file);
    if (!settings) continue;
    const base = path.dirname(file);
    const wanted = sourceKey(source, cwd ?? base);
    const named: string[] = [];
    if (Array.isArray(settings['packages'])) {
      for (const entry of settings['packages'] as unknown[]) {
        if (typeof entry === 'string') named.push(entry);
        else if (typeof entry === 'object' && entry !== null) {
          const { source: from, extensions } = entry as { source?: unknown; extensions?: unknown };
          if (typeof from !== 'string') continue;
          if (Array.isArray(extensions) && extensions.length === 0) continue;
          named.push(from);
        }
      }
    }
    if (Array.isArray(settings['extensions'])) named.push(...(settings['extensions'] as unknown[]).filter((entry): entry is string => typeof entry === 'string'));
    if (named.some((one) => sourceKey(one, base) === wanted)) return file;
  }
  return undefined;
}

/**
 * Whether a Bellwether copy carries the stand-down guard: in its sources, in a
 * build of one file per module, or inside a bundled extension, which names the
 * variable the guard reads (issue #712).
 */
function hasGuard(dir: string): boolean {
  if (fs.existsSync(path.join(dir, 'dist', 'core', 'pi-extension.js')) || fs.existsSync(path.join(dir, 'src', 'core', 'pi-extension.ts'))) return true;
  try {
    return fs.readFileSync(path.join(dir, 'dist', 'integrations', 'pi', 'extension.js'), 'utf8').includes(PI_EXTENSION_ENV);
  } catch {
    return false;
  }
}

/** Every Bellwether copy pi's user settings load, and whether it carries the stand-down guard. */
export function piSettingsCopies(agentDir: string = piAgentDir()): { dir: string; guarded: boolean }[] {
  let packages: unknown;
  try {
    packages = (JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8')) as { packages?: unknown }).packages;
  } catch {
    return [];
  }
  if (!Array.isArray(packages)) return [];
  const found: { dir: string; guarded: boolean }[] = [];
  for (const entry of packages) {
    const source = typeof entry === 'string' ? entry : typeof entry === 'object' && entry !== null ? (entry as { source?: unknown }).source : undefined;
    if (typeof source !== 'string') continue;
    const dir = packageDir(agentDir, source);
    if (dir && isBellwether(dir)) found.push({ dir, guarded: hasGuard(dir) });
  }
  return found;
}

/**
 * The Bellwether copies pi's user settings load that predate the stand-down
 * guard. pi exits at startup when two extensions register the same tool, so a
 * child started with -e beside such a copy would die before its first turn.
 */
export function guardlessPiCopies(agentDir: string = piAgentDir()): string[] {
  return piSettingsCopies(agentDir).filter((copy) => !copy.guarded).map((copy) => copy.dir);
}

/**
 * The doctor line for pi: where a session started by hand gets Bellwether's
 * tools, and what a spawned child gets instead. A child loads this package's
 * extension with -e, and a guarded copy from pi's settings stands down, so the
 * child has one set. A guardless copy fails, because pi would exit on it.
 */
export function describePiTools(agentDir: string = piAgentDir(), own: string = piExtensionEntry()): { level: 'ok' | 'fail'; text: string } {
  const copies = piSettingsCopies(agentDir);
  const session = copies.length ? copies.map((copy) => copy.dir).join(' and ') : 'no Bellwether package in pi\'s settings';
  const stale = copies.filter((copy) => !copy.guarded);
  if (stale.length) return { level: 'fail', text: `tools pi: pi's settings load ${stale.map((copy) => copy.dir).join(' and ')} without the stand-down guard, so a spawned child would load two sets and pi would exit. Run pi install npm:@elecnix/bellwether.` };
  if (copies.length > 1) return { level: 'fail', text: `tools pi: pi's settings load Bellwether twice, from ${session}, and a session started by hand exits on the duplicate tools. Remove all but one from ${path.join(agentDir, 'settings.json')}.` };
  return { level: 'ok', text: `tools pi: a session started by hand gets them from ${session}; a spawned child loads ${own} with -e${copies.length ? `, and the copy in pi's settings stands down (${PI_EXTENSION_ENV})` : ', and nothing else in pi\'s settings offers them'}` };
}

/** Throw, with the fix, when pi's settings load a Bellwether copy that would make a pi child exit. */
export function assertNoGuardlessPiCopy(agentDir: string = piAgentDir()): void {
  const stale = guardlessPiCopies(agentDir);
  if (!stale.length) return;
  throw new Error(`Bellwether cannot start a pi child here: pi's settings load Bellwether from ${stale.join(' and ')}, a version without the guard that keeps a second copy from registering its tools, and pi exits when two extensions register the same tool. Run pi install npm:@elecnix/bellwether to update it, or remove it from ${path.join(agentDir, 'settings.json')}.`);
}

/** What pi will most likely start a new session on when no --provider and --model are passed. */
export interface PiFallback {
  provider?: string;
  id?: string;
  /** Why pi lands there, naming the setting and the file that holds it. */
  reason: string;
  /** The saved default, defaultProvider and defaultModel, where the settings set both, and the file or files that set them. */
  saved?: { provider: string; id: string; where: string };
}

const THINKING_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/;

function readSettings(file: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * pi's saved default for a new session in `cwd`, defaultProvider and
 * defaultModel by the same precedence as piFallback, with the file that sets
 * it. `over` describes what pi would take on its own when that is not the
 * saved default: the first entry of an enabledModels list that leaves it out.
 */
export function piSavedDefault(cwd: string | undefined, agentDir: string = piAgentDir()): { provider: string; id: string; setting: string; over?: string } | undefined {
  const fallback = piFallback(cwd, agentDir);
  const saved = fallback.saved;
  if (!saved) return undefined;
  const same = fallback.provider === saved.provider && fallback.id === saved.id;
  return { provider: saved.provider, id: saved.id, setting: saved.where, ...(same ? {} : { over: fallback.provider && fallback.id ? `${fallback.provider} / ${fallback.id}, ${fallback.reason}` : fallback.reason }) };
}

/**
 * The provider and model pi falls back to for a new session started in `cwd`,
 * read from its settings by pi's own order: with `enabledModels` set, the
 * saved default when the list holds it, otherwise the list's first entry;
 * without the list, the saved default; with neither, the first model pi has
 * an API key for. A project's `.pi/settings.json` overrides the user's. This
 * is a reading of the settings, not of what pi chose: a provider without auth
 * or a pattern that matches nothing changes the outcome, so callers mark it
 * unverified until the session file names the pair.
 */
export function piFallback(cwd: string | undefined, agentDir: string = piAgentDir()): PiFallback {
  const userFile = path.join(agentDir, 'settings.json');
  const projectFile = cwd ? path.join(cwd, '.pi', 'settings.json') : undefined;
  const user = readSettings(userFile) ?? {};
  const project = (projectFile && readSettings(projectFile)) || {};
  const pick = (key: string): { value: unknown; file: string } => (key in project ? { value: project[key], file: projectFile as string } : { value: user[key], file: userFile });
  const provider = pick('defaultProvider');
  const model = pick('defaultModel');
  const saved = typeof provider.value === 'string' && typeof model.value === 'string' && provider.value && model.value ? { provider: provider.value, id: model.value } : undefined;
  const savedWhere = provider.file === model.file ? provider.file : `${provider.file} and ${model.file}`;
  const savedField = saved ? { saved: { ...saved, where: savedWhere } } : {};
  const enabled = pick('enabledModels');
  const scope = Array.isArray(enabled.value) ? enabled.value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0).map((entry) => entry.replace(THINKING_SUFFIX, '')) : [];
  if (scope.length) {
    if (saved && scope.includes(`${saved.provider}/${saved.id}`)) return { ...saved, ...savedField, reason: `the saved default, defaultProvider and defaultModel in ${savedWhere}, which enabledModels in ${enabled.file} includes` };
    const first = scope[0] as string;
    const slash = first.indexOf('/');
    const why = saved ? `the first entry of enabledModels in ${enabled.file}, because that list leaves out the saved default ${saved.provider} / ${saved.id}` : `the first entry of enabledModels in ${enabled.file}`;
    if (slash > 0 && !/[*?[]/.test(first)) return { provider: first.slice(0, slash), id: first.slice(slash + 1), ...savedField, reason: why };
    return { ...savedField, reason: `whatever model matches ${first}, ${why}` };
  }
  if (saved) return { ...saved, ...savedField, reason: `the saved default, defaultProvider and defaultModel in ${savedWhere}, provided that provider has auth` };
  return { ...savedField, reason: `the first model it has an API key for, because neither ${userFile}${projectFile ? ` nor ${projectFile}` : ''} sets a default` };
}
