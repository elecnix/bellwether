// The version of the installed package, read from the package.json above this
// file. From the sources that is ../../package.json of src/core, and from the
// build it is the same path above dist/core, so one lookup serves both.
//
// A version number is not a build: every install of one release reports the
// same number, whichever commit it was made from. So each install also names
// its build. `npm run build` writes dist/build.json with the commit and the
// build time, and a run from the sources of a checkout asks git for the
// commit it stands on.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function readPackage(): { version: string; dir?: string } {
  let dir = import.meta.dirname;
  for (let depth = 0; depth < 4; depth += 1) {
    const file = path.join(dir, 'package.json');
    if (fs.existsSync(file)) {
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as { name?: string; version?: string };
      if (manifest.name === '@elecnix/bellwether' && manifest.version) return { version: manifest.version, dir };
    }
    dir = path.dirname(dir);
  }
  return { version: 'unknown' };
}

const found = readPackage();

export const BELLWETHER_VERSION = found.version;

/** The directory of the install this code runs from, so an error can say which install to update. */
export const BELLWETHER_PACKAGE_DIR = found.dir ?? import.meta.dirname;

/** Which code an install runs, beyond its version number. */
export interface BuildInfo {
  /** The git commit the install was built from, in full. */
  commit?: string;
  /** Whether the tree had changes no commit holds when it was built. */
  dirty?: boolean;
  /** When `npm run build` made it, for a built install. */
  builtAt?: string;
  /** The Claude Code plugin this install was copied from, when one names it. */
  plugin?: string;
  /** A built install carries build.json, a checkout run from its sources asks git, and Claude Code's plugin cache asks the plugin record. */
  source: 'build' | 'checkout' | 'plugin' | 'unknown';
}

/** One installed Claude Code plugin, as Claude Code's record describes it. */
export interface PluginInstall {
  /** The plugin id, such as bellwether@elecnix-plugins. */
  id: string;
  /** Where Claude Code keeps this copy. */
  installPath: string;
  version?: string;
  /** The commit Claude Code recorded when it installed the plugin. */
  commit?: string;
  /** The settings scope the plugin is enabled in, such as user or project. */
  scope?: string;
}

/** Where Claude Code records what it installed: under CLAUDE_CONFIG_DIR, or ~/.claude. */
export function claudePluginsFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env['CLAUDE_CONFIG_DIR'] ?? path.join(os.homedir(), '.claude'), 'plugins', 'installed_plugins.json');
}

/**
 * Every plugin Claude Code's record names, one entry per installed copy. A
 * missing or unreadable file reads as none, because it only adds a way to name
 * a commit to the lookups that already fall back.
 */
export function readPluginInstalls(file: string = claudePluginsFile()): PluginInstall[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  const plugins = record(parsed)?.['plugins'];
  if (typeof plugins !== 'object' || plugins === null || Array.isArray(plugins)) return [];
  const found: PluginInstall[] = [];
  for (const [id, entries] of Object.entries(plugins)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const copy = record(entry);
      const installPath = copy['installPath'];
      if (typeof installPath !== 'string' || !installPath) continue;
      const commit = copy['gitCommitSha'];
      found.push({
        id,
        installPath,
        ...(typeof copy['version'] === 'string' ? { version: copy['version'] } : {}),
        ...(typeof commit === 'string' && /^[0-9a-f]{7,64}$/.test(commit) ? { commit } : {}),
        ...(typeof copy['scope'] === 'string' ? { scope: copy['scope'] } : {}),
      });
    }
  }
  return found;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The install directory above `root`: the nearest ancestor whose package.json names Bellwether. */
function packageDirectoryAbove(root: string): string | undefined {
  let dir = path.resolve(root);
  for (let depth = 0; depth < 4; depth += 1) {
    const manifest = path.join(dir, 'package.json');
    try {
      if ((JSON.parse(fs.readFileSync(manifest, 'utf8')) as { name?: string }).name === '@elecnix/bellwether') return dir;
    } catch {
      // No manifest here: keep walking up.
    }
    const above = path.dirname(dir);
    if (above === dir) return undefined;
    dir = above;
  }
  return undefined;
}

/** Whether two paths name one directory, following symlinks where they exist. */
function sameDirectory(a: string, b: string): boolean {
  const real = (dir: string): string => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return path.resolve(dir);
    }
  };
  return real(a) === real(b);
}

/** The file `npm run build` writes beside the compiled code. */
export const BUILD_FILE = 'build.json';

/**
 * The build of the code in `root`, the directory that holds the core
 * directory: dist/ for a built install, src/ for the sources. A build.json
 * there wins. A Claude Code plugin cache copy has neither that file nor a git
 * checkout, so Claude Code's own plugin record names its commit next. Without
 * either, the git checkout around it names the commit.
 */
export function readBuild(root: string = path.dirname(import.meta.dirname), git: (args: string[], cwd: string) => string = runGit, plugins: () => readonly PluginInstall[] = readPluginInstalls): BuildInfo {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, BUILD_FILE), 'utf8')) as Partial<BuildInfo>;
    return {
      source: 'build',
      ...(typeof parsed.commit === 'string' && parsed.commit ? { commit: parsed.commit } : {}),
      ...(parsed.dirty === true ? { dirty: true } : {}),
      ...(typeof parsed.builtAt === 'string' && parsed.builtAt ? { builtAt: parsed.builtAt } : {}),
    };
  } catch {
    // No build file: the sources of a checkout, or a build from before build files.
  }
  const packageDir = packageDirectoryAbove(root);
  for (const plugin of plugins()) {
    if (plugin.commit && packageDir && sameDirectory(plugin.installPath, packageDir)) return { source: 'plugin', commit: plugin.commit, plugin: plugin.id };
  }
  try {
    const commit = git(['rev-parse', 'HEAD'], root).trim();
    if (!/^[0-9a-f]{7,64}$/.test(commit)) return { source: 'unknown' };
    const dirty = git(['status', '--porcelain', '--untracked-files=no', '--', '.'], root).trim() !== '';
    return { source: 'checkout', commit, ...(dirty ? { dirty: true } : {}) };
  } catch {
    return { source: 'unknown' };
  }
}

function runGit(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
}

/**
 * The build in a dozen characters, for a protocol field and a log line: the
 * short commit, with `+changes` for a tree that differs from it, or `unknown`.
 */
export function buildId(build: Pick<BuildInfo, 'commit' | 'dirty'>): string {
  if (!build.commit) return 'unknown';
  return `${build.commit.slice(0, 12)}${build.dirty ? '+changes' : ''}`;
}

/** One line a person can read: the version, the commit, and how the install came about. */
export function describeBuild(version: string, build: BuildInfo): string {
  if (!build.commit) return `${version} (build unknown: no ${BUILD_FILE} and no git checkout)`;
  const changes = build.dirty ? ', with changes no commit holds' : '';
  if (build.source === 'build') return `${version} (commit ${buildId({ commit: build.commit })}${changes}, built ${build.builtAt ?? 'at an unknown time'})`;
  if (build.source === 'plugin') return `${version} (commit ${buildId({ commit: build.commit })}${changes}, installed as the Claude Code plugin ${build.plugin ?? 'of unknown name'})`;
  return `${version} (commit ${buildId({ commit: build.commit })}${changes}, run from a checkout)`;
}

export const BELLWETHER_BUILD = readBuild();

/** This install's build, for the handshakes. */
export const BELLWETHER_BUILD_ID = buildId(BELLWETHER_BUILD);
