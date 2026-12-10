// The plugin branch, which a Claude Code marketplace install takes (issue #734).
//
// Main holds sources only. A marketplace install copies a ref of this
// repository into Claude Code's plugin cache and installs nothing beside it,
// so the ref it takes must already hold the plugin's built tree. A release
// builds that tree from its tagged commit and commits the result to the branch
// `plugin`, as a child of the previous plugin commit, and tags it
// `plugin-v<version>`. The marketplace entry pins that tag and its sha.
//
//   node scripts/plugin-branch.ts publish <version> [--remote origin] [--tree <dir>]
//   node scripts/plugin-branch.ts verify <version> [--remote origin]
//
// `publish` runs in a checkout of the release commit. It pushes the branch and
// the tag in one atomic push, and never forces either, so the branch only moves
// forward and a tag never moves. When the tag already exists, a rerun checks
// that it holds the tree for that version and pushes nothing. With `--tree`,
// `publish` takes a tree an earlier step built and builds nothing, so the step
// that holds the push token runs no build tool. `verify` clones
// the tag into a scratch directory, with no node_modules, checks the manifest,
// and runs test/integration/plugin-install.test.ts against that clone. It
// prints the tag's commit on its last line.
//
// With PUSH_TOKEN in its environment, every git command it runs carries that
// token as an http.extraheader set through git's own environment variables
// (GIT_CONFIG_COUNT), so the token is never in a process's arguments or in a
// remote URL, and any message this script prints has it redacted.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPluginTree, PLUGIN_FILES } from './plugin-build.ts';
import { runsAsScript } from './entry.ts';
import { PLUGIN_BRANCH, pluginTag } from './plugin-tag.ts';

export { PLUGIN_BRANCH, pluginTag };


/** The manifest that names the server the plugin starts. */
const MANIFEST = '.claude-plugin/plugin.json';
/** The trailer on a plugin commit that names the release commit it was built from. */
const BUILT_FROM = 'Built-from';

export class PluginBranchError extends Error {}

export interface PublishOptions {
  /** A checkout of the release commit. */
  repo: string;
  version: string;
  /** The remote to push to, by name or URL. */
  remote: string;
  /** Write the tree under `out`; the real build by default. */
  build?: (out: string) => Promise<void>;
  log?: (line: string) => void;
}

export interface Published {
  tag: string;
  commit: string;
  /** false when the tag was already there and this run pushed nothing. */
  created: boolean;
}

/**
 * The environment that gives git a token for github.com without a command-line
 * argument or a URL: an Authorization header in git's environment-borne config,
 * the way actions/checkout passes it. Empty when there is no token.
 */
export function tokenEnv(token: string | undefined): NodeJS.ProcessEnv {
  if (!token) return {};
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}` };
}

/** `text` with the token, and the header that carries it, replaced. */
export function redact(text: string, token: string | undefined): string {
  if (!token) return text;
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return text.split(basic).join('***').split(token).join('***');
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  const token = process.env['PUSH_TOKEN'];
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'false', GIT_TERMINAL_PROMPT: '0', ...tokenEnv(token), ...env } });
  if (result.status !== 0) throw new PluginBranchError(redact(`git ${args.join(' ')} exited ${result.status}: ${(result.stderr || result.stdout).trim()}`, token));
  return result.stdout;
}

/** The commit a ref names on the remote, or nothing when the remote has no such ref. */
function remoteRef(repo: string, remote: string, ref: string): string | undefined {
  const lines = git(repo, ['ls-remote', remote, ref, `${ref}^{}`]).split('\n').filter(Boolean);
  const peeled = lines.find((line) => line.endsWith(`${ref}^{}`)) ?? lines.find((line) => line.endsWith(ref));
  return peeled?.split('\t')[0];
}

function versionAt(repo: string, rev: string, file: string): string | undefined {
  try {
    return (JSON.parse(git(repo, ['show', `${rev}:${file}`])) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

/**
 * What is wrong with a plugin commit for `version`, or nothing: its manifest
 * and package declare the version, it carries every file the build writes, and
 * the release commit it names is `from` when one is given.
 */
function pluginCommitProblems(repo: string, commit: string, version: string, from?: string): string[] {
  const problems: string[] = [];
  for (const file of [MANIFEST, 'package.json']) {
    const declared = versionAt(repo, commit, file);
    if (declared !== version) problems.push(`${file} declares ${declared ?? 'no version'}, not ${version}`);
  }
  const files = new Set(git(repo, ['ls-tree', '-r', '--name-only', commit, '--', 'plugin/dist']).split('\n').filter(Boolean));
  for (const file of PLUGIN_FILES) if (!files.has(`plugin/dist/${file}`)) problems.push(`plugin/dist/${file} is missing`);
  if (from) {
    const named = git(repo, ['log', '-1', `--format=%(trailers:key=${BUILT_FROM},valueonly)`, commit]).trim();
    if (named !== from) problems.push(`it was built from ${named || 'an unnamed commit'}, not the release commit ${from}`);
  }
  return problems;
}

/**
 * Build the tree from the release commit and publish it as the next commit of
 * the plugin branch, tagged `plugin-v<version>`. A tag already on the remote is
 * checked and kept: it is never moved, so whatever pinned it keeps its tree.
 */
export async function publishPluginBranch(options: PublishOptions): Promise<Published> {
  const { repo, version, remote } = options;
  const log = options.log ?? ((line: string) => process.stderr.write(`plugin-branch: ${line}\n`));
  const tag = pluginTag(version);
  const release = git(repo, ['rev-parse', 'HEAD']).trim();
  for (const file of ['package.json', MANIFEST]) {
    const declared = versionAt(repo, release, file);
    if (declared !== version) throw new PluginBranchError(`${release} declares ${declared ?? 'no version'} in ${file}, not ${version}. Run this in a checkout of the release commit v${version}. Nothing was pushed.`);
  }

  const tagged = remoteRef(repo, remote, `refs/tags/${tag}`);
  if (tagged) {
    git(repo, ['fetch', '--quiet', '--no-tags', remote, `+refs/tags/${tag}:refs/plugin-branch/${tag}`]);
    const problems = pluginCommitProblems(repo, tagged, version, release);
    if (problems.length > 0) {
      throw new PluginBranchError(`${tag} is already on ${tagged}, and ${problems.join('; ')}. A tag never moves, because a marketplace entry may pin it. Delete it on the remote by hand only if nothing pins it, then run again.`);
    }
    log(`${tag} is already on ${tagged}, built from ${release}; nothing was pushed`);
    return { tag, commit: tagged, created: false };
  }

  const previous = remoteRef(repo, remote, `refs/heads/${PLUGIN_BRANCH}`);
  if (previous) git(repo, ['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${PLUGIN_BRANCH}:refs/plugin-branch/previous`]);

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-plugin-branch-'));
  try {
    const out = path.join(scratch, 'plugin');
    await (options.build ?? buildPluginTree)(out);
    // The release commit's tree, with the built files added, written through an
    // index of its own so the checkout's index and work tree stay as they are.
    const env = { GIT_INDEX_FILE: path.join(scratch, 'index') };
    git(repo, ['read-tree', `${release}^{tree}`], env);
    git(repo, ['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', 'plugin/dist'], env);
    const dist = path.join(out, 'dist');
    for (const file of walk(dist)) {
      const blob = git(repo, ['hash-object', '-w', '--', path.join(dist, file)]).trim();
      git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},plugin/dist/${file.split(path.sep).join('/')}`], env);
    }
    const tree = git(repo, ['write-tree'], env).trim();
    const parents = previous ? ['-p', previous, '-p', release] : ['-p', release];
    const message = `plugin: ${version}\n\nThe plugin tree built from v${version}, which a marketplace install takes.\n\n${BUILT_FROM}: ${release}\n`;
    const identity = {
      GIT_AUTHOR_NAME: 'github-actions[bot]',
      GIT_AUTHOR_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'github-actions[bot]',
      GIT_COMMITTER_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
    };
    const commit = git(repo, ['commit-tree', tree, ...parents, '-m', message], identity).trim();
    const problems = pluginCommitProblems(repo, commit, version, release);
    if (problems.length > 0) throw new PluginBranchError(`the plugin commit built for ${version} is incomplete: ${problems.join('; ')}. Nothing was pushed.`);
    // One atomic push, never forced: the branch only moves forward from the
    // commit read above, and a tag that appeared meanwhile refuses the whole push.
    git(repo, ['push', '--atomic', '--quiet', remote, `${commit}:refs/heads/${PLUGIN_BRANCH}`, `${commit}:refs/tags/${tag}`]);
    log(`pushed ${PLUGIN_BRANCH} and ${tag} at ${commit}, built from ${release}${previous ? `, after ${previous}` : ', the first plugin commit'}`);
    return { tag, commit, created: true };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Every file under `dir`, as paths relative to it, sorted. */
function walk(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(full, base) : [path.relative(base, full)];
    });
}

export interface VerifyOptions {
  version: string;
  /** The remote to clone the tag from, by URL, or by a name `repo` resolves. */
  remote: string;
  /** The checkout whose test runs against the clone. */
  repo: string;
  /** Run the install test against the clone; the real test file by default. */
  installCheck?: (tree: string) => void;
  log?: (line: string) => void;
}

/**
 * Clone `plugin-v<version>` as a marketplace install takes it, check that it
 * declares the version and carries the tree, then start the manifest's server
 * from it. Returns the tag's commit.
 */
export function verifyPluginTag(options: VerifyOptions): string {
  const { version, repo } = options;
  const log = options.log ?? ((line: string) => process.stderr.write(`plugin-branch: ${line}\n`));
  const tag = pluginTag(version);
  const url = /^[\w.-]+$/.test(options.remote) ? git(repo, ['remote', 'get-url', options.remote]).trim() : options.remote;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-plugin-verify-'));
  try {
    const install = path.join(scratch, 'bellwether');
    const token = process.env['PUSH_TOKEN'];
    const cloned = spawnSync('git', ['clone', '--quiet', '--depth', '1', '--branch', tag, url, install], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...tokenEnv(token) } });
    if (cloned.status !== 0) throw new PluginBranchError(redact(`${tag} could not be cloned from ${url}: ${(cloned.stderr || cloned.stdout).trim()}. The release.yml run for v${version} publishes it.`, token));
    const commit = git(install, ['rev-parse', 'HEAD']).trim();
    const problems = pluginCommitProblems(install, commit, version);
    if (fs.existsSync(path.join(install, 'node_modules'))) problems.push('it holds node_modules');
    if (problems.length > 0) throw new PluginBranchError(`${tag} at ${commit}: ${problems.join('; ')}`);
    (options.installCheck ?? runInstallTest(repo))(install);
    log(`${tag} at ${commit} installs with no node_modules and its server starts`);
    return commit;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Run test/integration/plugin-install.test.ts from `repo` against an install tree. */
function runInstallTest(repo: string): (tree: string) => void {
  return (tree) => {
    const result = spawnSync(process.execPath, [
      '--disable-warning=ExperimentalWarning', '--test', '--test-concurrency=1',
      '--import', './test/fixtures/isolation.ts', 'test/integration/plugin-install.test.ts',
    ], { cwd: repo, encoding: 'utf8', env: { ...process.env, BELLWETHER_PLUGIN_TREE: tree }, timeout: 300_000 });
    if (result.status !== 0) throw new PluginBranchError(redact(`the install test failed against ${tree}:\n${result.stdout}\n${result.stderr}`, process.env['PUSH_TOKEN']));
  };
}

async function main(argv: string[]): Promise<number> {
  const [command, version] = argv;
  const flag = (name: string): string | undefined => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] ?? '' : undefined;
  };
  const remote = flag('--remote') ?? 'origin';
  const tree = flag('--tree');
  if (!version || !remote || !['publish', 'verify'].includes(command ?? '') || !/^\d+\.\d+\.\d+$/.test(version)) {
    process.stderr.write('Usage: node scripts/plugin-branch.ts publish|verify <version> [--remote <name or url>] [--tree <built plugin dir>]\n');
    return 2;
  }
  try {
    const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: process.cwd(), encoding: 'utf8' }).trim();
    if (command === 'publish') {
      const built = tree ? path.resolve(tree) : undefined;
      if (built && !fs.existsSync(path.join(built, 'dist'))) throw new PluginBranchError(`--tree ${built} holds no dist/. Build it with node scripts/plugin-build.ts --out ${built}.`);
      const build = built ? async (out: string) => { fs.cpSync(built, out, { recursive: true }); } : undefined;
      const published = await publishPluginBranch({ repo, version, remote, ...(build ? { build } : {}) });
      process.stdout.write(`${published.commit}\n`);
    } else {
      process.stdout.write(`${verifyPluginTag({ repo, version, remote })}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`plugin-branch: ${redact(error instanceof Error ? error.message : String(error), process.env['PUSH_TOKEN'])}\n`);
    return 1;
  }
}

if (runsAsScript(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
