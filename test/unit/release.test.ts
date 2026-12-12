import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FEATURES, type Feature } from '../../src/daemon/features.ts';
import { readNotes, type Behavior } from '../../scripts/release-notes.ts';
import { behaviorLine, bumpFormula, compareVersions, featureLine, installNotice, listedTag, NO_ENTRY_LABEL, prBody, publishNotice, RELEASE_WORKFLOW, STAGED_PACKAGES_URL, unrecorded, type MergedPr, protocolOf, release, ReleaseError, SITE_TIMEOUT_MS, staleSiteMessage, type ReleaseDeps, type RunOptions, type RunResult } from '../../scripts/release.ts';
import { bylineOpening, SITE_URL } from '../../scripts/site-version.ts';

const TARBALL = 'https://registry.npmjs.org/@elecnix/bellwether/-/bellwether-0.1.4.tgz';
/** The release workflow's run for the tag, as `gh run list` names it. */
const RUN_URL = 'https://github.com/elecnix/bellwether/actions/runs/21';
/** The marketplace document, whose bellwether entry pins the tag of the release before. */
const MARKETPLACE = (ref: string, sha?: string): string => `${JSON.stringify({
  name: 'elecnix-plugins',
  plugins: [
    { name: 'gh-monitor', source: { source: 'url', ref: 'v0.1.3' } },
    { name: 'bellwether', source: { source: 'url', url: 'https://github.com/elecnix/bellwether.git', ref, ...(sha ? { sha } : {}) } },
  ],
}, null, 2)}\n`;
/** The commit of plugin-v0.1.4, the plugin tree built from the release (issue #734). */
const PLUGIN_SHA = createHash('sha256').update('plugin 0.1.4').digest('hex').slice(0, 40);
const FORMULA = [
  'class Bellwether < Formula',
  '  url "https://registry.npmjs.org/@elecnix/bellwether/-/bellwether-0.1.3.tgz"',
  `  sha256 "${'a'.repeat(64)}"`,
  'end',
  '',
].join('\n');

/** The commit in the scripted history that set `version`, as a real sha would print. */
const relSha = (version: string): string => createHash('sha256').update(`release ${version}`).digest('hex');
const short = (sha: string): string => sha.slice(0, 7);

interface World {
  published: string[];
  latest: string;
  /**
   * Each read of the release workflow's runs for the release commit, in order;
   * the last one repeats. An empty read is a run GitHub has not listed yet.
   */
  releaseRuns: Array<Array<{ status: string; conclusion: string }>>;
  /** Whether a release run that ends green leaves npm serving the version; true by default. */
  publishOnGreen?: boolean;
  mainVersion: string;
  prs: Array<{ number: number; state: string; url: string }>;
  monitor: string;
  /** What `gh monitor --once` answers, the state read before any watch; the watch's answer by default. */
  once?: string;
  /** How many checks the pull request's head carries; a checked pull request by default. */
  checks?: number;
  /** What GitHub says blocks the merge (mergeStateStatus); CLEAN by default. */
  mergeState?: string;
  dirty: string;
  ciConclusion: string;
  /** Each read of `gh run list`, in order; the last one repeats. */
  ciRuns: Array<{ status: string; conclusion: string }>;
  formulaOnMain: string;
  /** The marketplace document on main, whose bellwether entry pins a tag. */
  marketplaceOnMain: string;
  /** What `npm install --global` of the release tarball answers over the previous version, when it fails. */
  installOver?: RunResult;
  /** What the installed `bellwether --version` prints. */
  installedVersion?: string;
  /** The version each read of the deployed site names, in order; the last one repeats. */
  site: string[];
  /** The feature table in the release tree's `src/daemon/features.ts`. */
  treeFeatures: Feature[];
  /** The release notes in the release tree, each with the pull request whose squash commit added it. */
  treeNotes: Array<{ file: string; text: string; addedBy?: number }>;
  /**
   * The pull requests merged on main since the previous release, oldest first.
   * `subjectNumber` is the number the squash subject ends with when a person
   * wrote the issue's number there instead of the pull request's.
   */
  merged: Array<MergedPr & { subjectNumber?: number }>;
  /** What `vale --version` answers in the release worktree. */
  vale?: RunResult;
  /** What `scripts/check-vale-styles.sh` answers in the release worktree. */
  styleCheck?: RunResult;
  /** What `git ls-remote --tags origin` prints for the release tag: nothing while origin has no such tag. */
  remoteTag: string;
  /** The commit a local tag of the release's name points at, when this clone has one. */
  localTag?: string;
  /** What `git push` of the release tag answers, when it fails. */
  pushTag?: RunResult;
  /** What `scripts/plugin-branch.ts verify` answers: the plugin tag's commit by default. */
  pluginVerify?: RunResult;
}

/** A documentation page as the pages workflow deploys it, with the byline that names `version`. */
const sitePage = (version: string): string => `<main><h1 id="bellwether">Bellwether</h1>${bylineOpening(version)}≈ 3 min read · </p></main>`;

/** A scripted npm, git and gh. Each call is recorded as one line, and the world answers it. */
async function harness(overrides: Partial<World> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'release-test-'));
  const top = path.join(root, 'main');
  await mkdir(top);
  const world: World = {
    published: ['0.1.3'],
    latest: '0.1.3',
    releaseRuns: [[{ status: 'completed', conclusion: 'success' }]],
    mainVersion: '0.1.3',
    prs: [],
    monitor: '{"type":"ci-all-green"}',
    // A freshly opened pull request's CI is still running when the script starts,
    // so the default world reads no verdict until the watch sees one.
    once: '{"type":"first-poll"}',
    dirty: '',
    ciConclusion: 'success',
    ciRuns: [{ status: 'completed', conclusion: overrides.ciConclusion ?? 'success' }],
    formulaOnMain: FORMULA,
    marketplaceOnMain: MARKETPLACE('v0.1.3'),
    site: ['0.1.4'],
    treeFeatures: [],
    treeNotes: [],
    merged: [],
    remoteTag: '',
    ...overrides,
  };
  const calls: string[] = [];
  /** The directory each call ran in, by its line in `calls`. */
  const cwds: Array<string | undefined> = [];
  const logs: string[] = [];
  const bodies: string[] = [];
  let sleeps = 0;
  const siteReads: string[] = [];
  const styleDirs: string[] = [];
  const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
  /** What each scripted release commit sets package.json to, as the `-S` lookup names it. */
  const sets = new Map<string, string>();
  const content = (text: string) => ok(JSON.stringify({ content: Buffer.from(text).toString('base64'), sha: 'blob1' }));

  /** The files the release worktree holds, written afresh by its creation or by a reset. */
  const seed = async (tree: string): Promise<void> => {
    await mkdir(path.join(tree, 'src/daemon'), { recursive: true });
    await writeFile(path.join(tree, 'src/daemon/protocol.ts'), 'export const DAEMON_PROTOCOL = 3;\n');
    await writeFile(path.join(tree, 'src/daemon/features.ts'), `export const FEATURES = ${JSON.stringify(world.treeFeatures)};\n`);
    for (const note of world.treeNotes) {
      await mkdir(path.dirname(path.join(tree, note.file)), { recursive: true });
      await writeFile(path.join(tree, note.file), note.text);
    }
    await writeFile(path.join(tree, 'package.json'), JSON.stringify({ type: 'module', version: world.mainVersion }));
    await mkdir(path.join(tree, '.claude-plugin'), { recursive: true });
    await writeFile(path.join(tree, '.claude-plugin/plugin.json'), `${JSON.stringify({ name: 'bellwether', version: world.mainVersion }, null, 2)}\n`);
  };

  const run = async (cmd: string, args: string[], options: RunOptions = {}): Promise<RunResult> => {
    const line = `${cmd} ${args.join(' ')}`;
    calls.push(line);
    cwds.push(options.cwd);
    if (line.startsWith('npm view @elecnix/bellwether@') && line.endsWith(' version')) {
      const version = args[1]!.split('@').pop()!;
      return world.published.includes(version) ? ok(`${version}\n`) : { code: 1, stdout: '', stderr: 'npm error code E404' };
    }
    if (line === 'npm view @elecnix/bellwether dist-tags.latest') return ok(`${world.latest}\n`);
    if (line.endsWith('dist.tarball')) {
      const version = args[1]!.split('@').pop()!;
      return ok(`https://registry.npmjs.org/@elecnix/bellwether/-/bellwether-${version}.tgz\n`);
    }
    if (line === 'git rev-parse --show-toplevel') return ok(`${top}\n`);
    if (line.includes('scripts/plugin-branch.ts verify')) return world.pluginVerify ?? ok(`${PLUGIN_SHA}\n`);
    if (line === 'git show origin/main:package.json') return ok(JSON.stringify({ type: 'module', version: world.mainVersion }));
    if (line.startsWith('git log -1')) return ok('c0ffee\n');
    // The commits on origin/main that change the count of a version string: the scripted
    // history has one per version, which sets package.json to it.
    const setting = /^git log --format=%H -S"version": "([\d.]+)" origin\/main -- package\.json$/.exec(line);
    if (setting) {
      const sha = relSha(setting[1]!);
      sets.set(sha, setting[1]!);
      return ok(`${sha}\n`);
    }
    const shown = /^git show ([0-9a-f]{64}):package\.json$/.exec(line);
    if (shown) return ok(JSON.stringify({ type: 'module', version: sets.get(shown[1]!) ?? '0.0.0' }));
    if (line === 'git ls-remote --tags origin') return ok(world.remoteTag);
    if (line.startsWith('git rev-parse --verify --quiet refs/tags/v')) return world.localTag ? ok(`${world.localTag}\n`) : { code: 1, stdout: '', stderr: '' };
    if (line.startsWith('git push origin refs/tags/')) return world.pushTag ?? ok();
    if (line.startsWith('git log --format=%H -S')) return ok('b0a5e00\n');
    // The notes added since the previous release commit: the scripted notes sit under that
    // window's versions, and test/unit/release-window.test.ts covers a stale one with real git.
    if (line.startsWith('git log --first-parent --diff-filter=A --format= ')) return ok('');
    if (line.startsWith('git log --first-parent --diff-filter=A')) {
      return ok(world.treeNotes.filter((note) => note.addedBy).reverse().map((note) => `\0Add a note (#${note.addedBy})\n\n${note.file}\n`).join(''));
    }
    if (line.startsWith('git log --first-parent')) return ok(world.merged.map((pr) => `sha-${pr.number}\t${pr.title} (#${pr.subjectNumber ?? pr.number})\n`).reverse().join(''));
    if (line.startsWith('gh pr view') && args.some((arg) => arg.includes('statusCheckRollup'))) return ok(`${JSON.stringify({ count: world.checks ?? 2, state: world.mergeState ?? 'CLEAN' })}\n`);
    if (line.startsWith('gh pr view')) {
      const pr = world.merged.find((each) => String(each.number) === args[2]);
      if (!pr) return { code: 1, stdout: '', stderr: `GraphQL: Could not resolve to a PullRequest with the number of ${args[2]}.` };
      return ok(JSON.stringify({ number: pr.number, title: pr.title, labels: pr.labels.map((name) => ({ name })) }));
    }
    if (line.startsWith('gh api repos/elecnix/bellwether/commits/')) {
      const sha = args.find((arg) => arg.startsWith('repos/elecnix/bellwether/commits/'))!.split('/')[4];
      const pr = world.merged.find((each) => `sha-${each.number}` === sha);
      return ok(JSON.stringify(pr ? [{ number: pr.number, title: pr.title, labels: pr.labels }] : []));
    }
    if (line === 'git rev-parse origin/main') return ok('abc1234def\n');
    if (line.startsWith('git status --porcelain')) return ok(world.dirty);
    if (line.startsWith('git rev-parse --verify')) return { code: 1, stdout: '', stderr: '' };
    if (line.startsWith('git worktree add')) {
      await seed(args.find((arg) => arg.includes('release-'))!);
      return ok();
    }
    // A reused worktree comes up to origin/main, as the real git would rewrite it.
    if (line === 'git reset --quiet --hard origin/main') {
      await seed(options.cwd!);
      return ok();
    }
    if (line === 'vale --version') return world.vale ?? ok('vale version 3.20.0\n');
    if (line === 'bash scripts/check-vale-styles.sh') {
      styleDirs.push(options.cwd ?? '');
      return world.styleCheck ?? ok();
    }
    if (line.startsWith('npm version')) {
      await writeFile(path.join(options.cwd!, 'package.json'), JSON.stringify({ type: 'module', version: args[1] }));
      return ok();
    }
    if (line.startsWith('git checkout')) {
      await writeFile(path.join(options.cwd!, 'package.json'), JSON.stringify({ type: 'module', version: world.mainVersion }));
      return ok();
    }
    // The release workflow publishes the tagged commit: a run that ends green
    // leaves npm serving the version that commit sets.
    if (line.startsWith('gh run list') && args.includes(RELEASE_WORKFLOW)) {
      const rows = world.releaseRuns.length > 1 ? world.releaseRuns.shift()! : world.releaseRuns[0]!;
      const version = sets.get(args[args.indexOf('--commit') + 1]!);
      const green = rows.some((row) => row.status === 'completed' && row.conclusion === 'success');
      if (version && green && world.publishOnGreen !== false && !world.published.includes(version)) world.published.push(version);
      return ok(JSON.stringify(rows.map((row) => ({ databaseId: 21, status: row.status, conclusion: row.conclusion, url: RUN_URL }))));
    }
    if (line.startsWith('gh run list')) {
      const next = world.ciRuns.length > 1 ? world.ciRuns.shift()! : world.ciRuns[0]!;
      return ok(JSON.stringify([{ databaseId: 7, status: next.status, conclusion: next.conclusion }]));
    }
    if (line.startsWith('gh pr list')) {
      const head = args[args.indexOf('--head') + 1]!;
      const repo = args[args.indexOf('-R') + 1]!;
      return ok(JSON.stringify(world.prs.filter((pr) => pr.url.includes(head.startsWith('release/') ? 'bellwether/' : `${repo.split('/')[1]}/`))));
    }
    if (line.startsWith('gh pr create -R elecnix/bellwether')) {
      bodies.push(await readFile(args[args.indexOf('--body-file') + 1]!, 'utf8'));
      world.prs.push({ number: 40, state: 'OPEN', url: 'https://github.com/elecnix/bellwether/pull/40' });
      return ok('https://github.com/elecnix/bellwether/pull/40\n');
    }
    if (line.startsWith('gh pr create -R elecnix/homebrew-tap')) {
      world.prs.push({ number: 7, state: 'OPEN', url: 'https://github.com/elecnix/homebrew-tap/pull/7' });
      return ok();
    }
    if (line.startsWith('gh pr create -R elecnix/claude-plugins')) {
      world.prs.push({ number: 11, state: 'OPEN', url: 'https://github.com/elecnix/claude-plugins/pull/11' });
      return ok();
    }
    if (line.startsWith('gh monitor') && args.includes('--once')) return ok(`{"type":"first-poll"}\n${world.once ?? world.monitor}\n`);
    if (line.startsWith('gh monitor')) return ok(`{"type":"first-poll"}\n${world.monitor}\n`);
    if (line.startsWith('gh pr merge')) {
      for (const pr of world.prs) if (pr.state === 'OPEN') pr.state = 'MERGED';
      world.mainVersion = '0.1.4';
      return ok();
    }
    if (line.includes('contents/.claude-plugin/marketplace.json?ref=main')) return content(world.marketplaceOnMain);
    if (line.includes('contents/.claude-plugin/marketplace.json?ref=')) return content(world.marketplaceOnMain);
    if (line.includes('contents/Formula/bellwether.rb?ref=main')) return content(world.formulaOnMain);
    if (line.includes('contents/Formula/bellwether.rb?ref=')) return content(FORMULA);
    if (line.includes('git/ref/heads/bellwether-')) return { code: 1, stdout: '', stderr: 'Not Found' };
    if (line.includes('repos/elecnix/claude-plugins/git/ref/heads/main')) return ok('base2\n');
    if (line.includes('git/ref/heads/main')) return ok('base1\n');
    if (line.startsWith('tar -xzOf')) {
      return args.at(-1) === 'package/dist/daemon/protocol.js'
        ? ok('export const DAEMON_PROTOCOL = 2;\n')
        : { code: 2, stdout: '', stderr: `tar: ${args.at(-1)}: not found in archive` };
    }
    if (line.startsWith('npm pack')) return ok(JSON.stringify([{ filename: 'elecnix-bellwether-0.1.4.tgz' }]));
    if (line.startsWith('npm install --global')) {
      const prefix = args[args.indexOf('--prefix') + 1]!;
      if (world.installOver && args.at(-1)!.endsWith('.tgz') && path.basename(prefix) === 'over') return world.installOver;
      return ok();
    }
    if (cmd.endsWith(`${path.sep}bin${path.sep}bellwether`)) {
      return args[0] === '--version' ? ok(`${world.installedVersion ?? '0.1.4'}\n`) : ok('  relay-bridge                             join stdin and stdout to this machine\'s daemon\n');
    }
    return ok();
  };

  const deps: ReleaseDeps = {
    run,
    runtime: { typescript: 'strip', version: 'v24.22.3' },
    home: HOME,
    onPath: (command) => `/usr/bin/${command}`,
    fetchBytes: async () => new TextEncoder().encode('tarball'),
    fetchText: async (url) => {
      siteReads.push(url);
      const version = world.site.length > 1 ? world.site.shift()! : world.site[0]!;
      return { status: 200, text: sitePage(version) };
    },
    sleep: async () => { sleeps++; },
    log: (line) => logs.push(line),
    cwd: top,
  };
  return { deps, world, calls, cwds, logs, bodies, root, top, siteReads, styleDirs, sleeps: () => sleeps };
}

test('a version that is not three numbers is refused before any command runs', async () => {
  const h = await harness();
  await assert.rejects(release({ version: 'v0.1.4' }, h.deps), /must look like 1\.2\.3/);
  assert.deepEqual(h.calls, []);
});

// A Node that cannot strip types never loads scripts/release.ts: it refuses the
// import itself (#585). The check therefore runs in scripts/release-check.js
// before the release script is imported, and release() repeats it so a caller
// that imports the module is refused the same way (issue #585).
test('a Node that cannot strip types is refused before any command runs, naming the PATH that works', async () => {
  const h = await harness();
  const modes: Array<string | false | undefined> = [false, undefined];
  for (const typescript of modes) {
    h.deps.runtime = { typescript, version: 'v22.22.1' };
    const error = await release({ version: '0.1.4' }, h.deps).then(() => undefined, (caught: unknown) => caught);
    assert.ok(error instanceof ReleaseError, String(error));
    const message = error.message;
    assert.match(message, /v22\.22\.1\) cannot strip TypeScript types/);
    assert.match(message, /nothing was changed/);
    assert.ok(message.includes(`PATH=${HOME}/.local/bin:${HOME}/.local/node/bin:$PATH`), message);
    assert.match(message, /npm run release -- 0\.1\.4/);
  }
  assert.deepEqual(h.calls, [], 'no npm, git or gh command runs');
});

test('a release on a machine whose PATH has no gh is refused before any command runs', async () => {
  const h = await harness();
  h.deps.onPath = (command) => (command === 'gh' ? undefined : `/usr/bin/${command}`);
  const error = await release({ version: '0.1.4' }, h.deps).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof ReleaseError, String(error));
  assert.match(error.message, /gh is not on PATH/);
  assert.match(error.message, /nothing was changed/);
  assert.ok(error.message.includes(`PATH=${HOME}/.local/bin:${HOME}/.local/node/bin:$PATH`), error.message);
  assert.match(error.message, /npm run release -- 0\.1\.4/);
  assert.deepEqual(h.calls, [], 'no npm, git or gh command runs');
});

// The two refusals run before the version is read, so a machine that has both
// problems hears about them rather than about a version it meant to type.
test('a runtime that fails both checks is refused on both counts', async () => {
  const h = await harness();
  h.deps.runtime = { typescript: false, version: 'v22.22.1' };
  h.deps.onPath = () => undefined;
  const error = await release({ version: '0.1.4' }, h.deps).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof ReleaseError, String(error));
  assert.match(error.message, /cannot strip TypeScript types/);
  assert.match(error.message, /gh is not on PATH/);
  assert.deepEqual(h.calls, []);
});

test('a version that is not newer than the published latest is refused', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.5'], latest: '0.1.5' });
  await assert.rejects(release({ version: '0.1.4' }, h.deps), /not newer than 0\.1\.5/);
});

/** What a fresh run of 0.1.4 ends with: the workflow published it, and the tap, the pin and the site follow. */
const FRESH = { state: 'published', formula: 'merged', tapPr: 'https://github.com/elecnix/homebrew-tap/pull/7', pin: 'merged', pinPr: 'https://github.com/elecnix/claude-plugins/pull/11', tag: 'v0.1.4', tagged: true, site: 'current', publishRun: RUN_URL } as const;

test('a fresh release runs the gates, merges the pull request, tags the merged commit, and follows the workflow to npm', async () => {
  const h = await harness();
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.deepEqual(outcome, FRESH);
  const order = ['npm run typecheck', 'npm test', 'npm run doctor', 'npm version 0.1.4 --no-git-tag-version', 'git commit', 'git push', 'gh pr create -R elecnix/bellwether', 'gh monitor 40 -R elecnix/bellwether --once', 'gh monitor 40 -R elecnix/bellwether --until', 'gh pr merge 40', 'git checkout --quiet --detach c0ffee', 'npm pack', `git tag v0.1.4 ${relSha('0.1.4')}`, 'git push origin refs/tags/v0.1.4', `gh run list -R elecnix/bellwether --workflow release.yml --commit ${relSha('0.1.4')}`, 'npm view @elecnix/bellwether@0.1.4 version', 'gh pr create -R elecnix/homebrew-tap', 'gh pr create -R elecnix/claude-plugins'];
  let at = -1;
  for (const step of order) {
    const next = h.calls.findIndex((call, index) => index > at && call.startsWith(step));
    assert.ok(next > at, `${step} runs after the step before it:\n${h.calls.join('\n')}`);
    at = next;
  }
  assert.deepEqual(h.siteReads, [SITE_URL], 'one run takes the release as far as the site');

  const tree = path.join(h.root, 'release-0.1.4');
  const plugin = JSON.parse(await readFile(path.join(tree, '.claude-plugin/plugin.json'), 'utf8')) as { version?: string };
  assert.equal(plugin.version, '0.1.4', 'the release bumps the plugin manifest with the package');
  const commit = h.calls.find((call) => call.startsWith('git commit'))!;
  assert.match(commit, /\.claude-plugin\/plugin\.json/, 'the release commit carries the plugin manifest');
});

test('a dirty tree is refused before anything is pushed', async () => {
  const h = await harness({ dirty: ' M src/cli.ts\n' });
  await assert.rejects(release({ version: '0.1.4' }, h.deps), /uncommitted changes/);
  assert.ok(!h.calls.some((call) => call.startsWith('git push') || call.startsWith('npm version')));
});

// The 0.1.6 release stopped after its whole test run: the fresh worktree had
// no style pack, so the prose gate could not run (issue #134). The styles are
// committed now (issue #543), and the release checks the copy before the gates.
test('a fresh release checks the vendored prose styles in its worktree before the gates', async () => {
  const h = await harness();
  await release({ version: '0.1.4' }, h.deps);
  const tree = path.join(h.root, 'release-0.1.4');
  assert.deepEqual(h.styleDirs, [tree], 'the style check runs once, in the release worktree');
  assert.ok(!h.calls.includes('vale sync'), 'nothing downloads a rule');
  const order = ['npm ci', 'bash scripts/check-vale-styles.sh', 'npm run typecheck', 'npm test'];
  let at = -1;
  for (const step of order) {
    const next = h.calls.findIndex((call, index) => index > at && call === step);
    assert.ok(next > at, `${step} runs after the step before it:\n${h.calls.join('\n')}`);
    at = next;
  }
});

test('a vendored style that is missing stops the release before the tests, naming it', async () => {
  const missing = 'prose: the vendored Vale styles are incomplete, so every file would report a missing style:\n  .github/vale/styles/noslop is missing\n';
  const h = await harness({ styleCheck: { code: 1, stdout: '', stderr: missing } });
  const error = await release({ version: '0.1.4' }, h.deps).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof ReleaseError, String(error));
  const tree = path.join(h.root, 'release-0.1.4');
  assert.ok(error.message.includes(`The vendored Vale styles are incomplete in ${tree}`), error.message);
  assert.match(error.message, /noslop is missing/, 'the error keeps what the check said');
  assert.match(error.message, /Restore \.github\/vale\/styles from git/);
  assert.ok(!h.calls.some((call) => call === 'npm test' || call === 'npm run typecheck'), 'no gate runs without the styles');
  assert.ok(!h.calls.some((call) => call.startsWith('git push')), 'nothing is pushed');
});

test('a release on a machine without Vale names the version to install', async () => {
  const h = await harness({ vale: { code: 127, stdout: '', stderr: 'Error: spawn vale ENOENT' } });
  await assert.rejects(release({ version: '0.1.4' }, h.deps), /Install Vale 3\.20\.0/);
  assert.ok(!h.calls.some((call) => call === 'npm test'));
});

test('a red main is refused before the gates run', async () => {
  const h = await harness({ ciConclusion: 'failure' });
  await assert.rejects(release({ version: '0.1.4' }, h.deps), /ended failure/);
  assert.ok(!h.calls.some((call) => call.startsWith('npm test')));
});

test('a main whose ci never started names the dispatch that starts a fresh run', async () => {
  const h = await harness({ ciConclusion: 'startup_failure' });
  const error = await release({ version: '0.1.4' }, h.deps).then(() => assert.fail('the release went on'), (caught: Error) => caught);
  assert.match(error.message, /GitHub never started ci run 7 on origin\/main/, error.message);
  assert.match(error.message, /cannot re-run/, 'it says why gh run rerun is no answer');
  assert.ok(error.message.includes('gh workflow run ci.yml -R elecnix/bellwether --ref main'), error.message);
  assert.ok(!h.calls.some((call) => call.startsWith('npm test')));
});

test('a conclusion GitHub has not written yet is read again, and a green run releases', async () => {
  const h = await harness({
    ciRuns: [
      { status: 'in_progress', conclusion: '' },
      { status: 'completed', conclusion: '' },
      { status: 'completed', conclusion: 'success' },
    ],
  });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.equal(outcome.state, 'published');
  assert.ok(h.calls.some((call) => call === 'gh monitor -R elecnix/bellwether --run-id 7'), 'the run is waited on first');
  assert.equal(h.calls.filter((call) => call.startsWith('gh run list') && call.includes('--workflow ci.yml')).length, 3, 'the empty conclusion is read again');
});

test('a conclusion that never lands stops the release and names the run and its status', async () => {
  const h = await harness({ ciRuns: [{ status: 'completed', conclusion: '' }] });
  await assert.rejects(
    release({ version: '0.1.4' }, h.deps),
    /ci run 7 on origin\/main: the run's conclusion was still empty after 30 s, and GitHub last reported status completed/,
  );
  assert.ok(h.calls.filter((call) => call.startsWith('gh run list') && call.includes('--workflow ci.yml')).length > 1, 'the row is read again inside the bound');
  assert.ok(!h.calls.some((call) => call === 'npm test'), 'no gate runs without a verdict');
});

test('a second run resumes the open release pull request instead of opening another', async () => {
  const h = await harness({ prs: [{ number: 40, state: 'OPEN', url: 'https://github.com/elecnix/bellwether/pull/40' }] });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.equal(outcome.state, 'published');
  assert.ok(!h.calls.some((call) => call.startsWith('gh pr create -R elecnix/bellwether')), 'the open release pull request is the one merged');
  assert.ok(!h.calls.some((call) => call.startsWith('npm test')), 'the gates ran when the pull request was opened');
  assert.ok(h.calls.some((call) => call.startsWith('gh pr merge 40')));
});

test('a pull request that is already green merges without a watch', async () => {
  // The state is read once, because a watch counts only what changes after its
  // first poll: an already-green pull request never fires ci-all-green, and the
  // release sat an hour on #647 that way.
  const h = await harness({ once: '{"type":"ci-all-green"}', monitor: '{"type":"timeout"}' });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.equal(outcome.state, 'published');
  assert.ok(!h.calls.some((call) => call.includes('--until')), 'an already-green pull request is not watched');
  assert.ok(h.calls.some((call) => call.startsWith('gh pr merge 40')));
});

test('a pull request whose repository runs no checks merges without a watch', async () => {
  // gh monitor reports no verdict for a pull request with no checks, so a watch
  // would wait out its hour: the 0.1.28 marketplace pin stalled that way.
  const h = await harness({ once: '{"type":"first-poll"}', monitor: '{"type":"timeout"}', checks: 0 });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.equal(outcome.state, 'published');
  assert.ok(!h.calls.some((call) => call.includes('--until')), 'nothing is watched when there is no check to watch');
  assert.ok(h.calls.some((call) => call.startsWith('gh pr merge 40')));
});

test('a pull request opened seconds ago shows an empty rollup and is watched, not merged', async () => {
  // A repository with no checks shows an empty rollup too, and the first fix
  // merged on it at once: #655 was refused by the base branch policy, because
  // its own workflows had not registered yet. Nothing blocks the merge is what
  // makes an empty rollup settled.
  const h = await harness({ once: '{"type":"first-poll"}', monitor: '{"type":"ci-all-green"}', checks: 0, mergeState: 'BLOCKED' });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.equal(outcome.state, 'published');
  assert.ok(h.calls.some((call) => call.includes('--until')), 'a blocked empty rollup falls through to the watch');
  assert.ok(h.calls.some((call) => call.startsWith('gh pr merge 40')));
});

test('a pull request still waiting on CI is watched from the state it was read in', async () => {
  const h = await harness({ once: '{"type":"first-poll"}', monitor: '{"type":"ci-all-green"}' });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.equal(outcome.state, 'published');
  const once = h.calls.findIndex((call) => call.includes('gh monitor 40') && call.includes('--once'));
  const watch = h.calls.findIndex((call) => call.includes('gh monitor 40') && call.includes('--until'));
  assert.ok(once >= 0 && watch > once, 'the state is read before the watch starts');
});

test('a failing check stops the release without a merge', async () => {
  const h = await harness({ monitor: '{"type":"new-failing-checks"}' });
  await assert.rejects(release({ version: '0.1.4' }, h.deps), /failing checks/);
  assert.ok(!h.calls.some((call) => call.startsWith('gh pr merge')));
});

test('a merged release goes straight to the install check and the tag', async () => {
  const h = await harness({ mainVersion: '0.1.4' });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.deepEqual(outcome, FRESH);
  assert.ok(!h.calls.some((call) => /^gh pr (create|merge) -R elecnix\/bellwether/.test(call)), 'a merged release opens and merges no release pull request');
  assert.ok(h.calls.some((call) => call.startsWith('git worktree add --detach')));
});

// npm trusts the release workflow, so the releasing machine never publishes,
// never stages and needs no npm login: the tag push is what stages the version.
test('a release never publishes from this machine and needs no npm login', async () => {
  const h = await harness();
  await release({ version: '0.1.4' }, h.deps);
  const npmWrites = h.calls.filter((call) => /^(npx|npm (publish|stage|login|whoami|adduser|token))\b/.test(call));
  assert.deepEqual(npmWrites, [], h.calls.join('\n'));
});

test('a protocol change is announced before the tag goes out, because the tag publishes', async () => {
  const h = await harness({ mainVersion: '0.1.4' });
  const events: string[] = [];
  const run = h.deps.run;
  h.deps.run = async (cmd, args, options) => {
    events.push(`${cmd} ${args.join(' ')}`);
    return run(cmd, args, options);
  };
  h.deps.log = (line) => events.push(`log: ${line}`);
  await release({ version: '0.1.4' }, h.deps);
  const notice = events.indexOf(`log: ${publishNotice({ from: 2, to: 3 })}`);
  const push = events.indexOf('git push origin refs/tags/v0.1.4');
  assert.ok(notice >= 0 && push > notice, events.join('\n'));
});

test('a modern published tarball reads the protocol at the commit its build metadata names', async () => {
  const h = await harness({ mainVersion: '0.1.4', publishOnGreen: false });
  const commit = relSha('0.1.3').slice(0, 40);
  const run = h.deps.run;
  h.deps.run = async (cmd, args, options) => {
    if (cmd === 'tar' && args.at(-1) === 'package/dist/build.json') {
      await run(cmd, args, options);
      return { code: 0, stdout: JSON.stringify({ commit }), stderr: '' };
    }
    if (cmd === 'git' && args.join(' ') === `show ${commit}:src/daemon/protocol.ts`) {
      await run(cmd, args, options);
      return { code: 0, stdout: 'export const DAEMON_PROTOCOL = 3;\n', stderr: '' };
    }
    return run(cmd, args, options);
  };
  const outcome = await release({ version: '0.1.4', pollMs: 10, serveTimeoutMs: 30 }, h.deps);
  assert.equal(outcome.state, 'awaiting-approval');
  assert.ok(!('protocolChange' in outcome), 'the protocol read at the published commit is compared, not the current file');
  assert.ok(h.calls.some((call) => call.startsWith('tar -xzOf') && call.endsWith(' package/dist/build.json')), h.calls.join('\n'));
  assert.ok(h.calls.includes(`git fetch --quiet origin ${commit}`), h.calls.join('\n'));
  assert.ok(h.calls.includes(`git show ${commit}:src/daemon/protocol.ts`), h.calls.join('\n'));
  assert.ok(!h.calls.some((call) => call.startsWith('tar -xzOf') && call.endsWith(' package/dist/daemon/protocol.js')), 'the modern path does not read the legacy file');
});

test('an older published tarball falls back to its bundled protocol module', async () => {
  const h = await harness({ mainVersion: '0.1.4', publishOnGreen: false });
  const outcome = await release({ version: '0.1.4', pollMs: 10, serveTimeoutMs: 30 }, h.deps);
  assert.equal(outcome.state, 'awaiting-approval');
  assert.deepEqual(outcome.protocolChange, { from: 2, to: 3 });
  const modern = h.calls.findIndex((call) => call.startsWith('tar -xzOf') && call.endsWith(' package/dist/build.json'));
  const legacy = h.calls.findIndex((call) => call.startsWith('tar -xzOf') && call.endsWith(' package/dist/daemon/protocol.js'));
  assert.ok(modern >= 0 && legacy > modern, 'the modern source is tried before the legacy fallback is read');
  assert.ok(!h.calls.some((call) => call.startsWith('git show ') && call.includes(':src/daemon/protocol.ts')), 'the legacy path needs no git source read');
});

test('a published tarball with neither metadata source stops with the version and both missing paths', async () => {
  const h = await harness({ mainVersion: '0.1.4' });
  const run = h.deps.run;
  h.deps.run = async (cmd, args, options) => {
    if (cmd === 'tar') return { code: 2, stdout: '', stderr: `tar: ${args.at(-1)}: not found in archive` };
    return run(cmd, args, options);
  };
  const error = await release({ version: '0.1.4' }, h.deps).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof ReleaseError, String(error));
  assert.match(error.message, /@elecnix\/bellwether@0\.1\.3/);
  assert.match(error.message, /package\/dist\/build\.json/);
  assert.match(error.message, /package\/dist\/daemon\/protocol\.js/);
  assert.ok(!h.calls.some((call) => call.startsWith('git tag') || call.startsWith('git push origin refs/tags/')), 'no tag went out without the comparison');
});

test('a tag already pushed whose run is still going is watched, and the release goes on once npm serves it', async () => {
  const h = await harness({
    mainVersion: '0.1.4',
    remoteTag: `${relSha('0.1.4')}\trefs/tags/v0.1.4\n`,
    releaseRuns: [[{ status: 'in_progress', conclusion: '' }], [{ status: 'completed', conclusion: 'success' }]],
  });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.deepEqual(outcome, { ...FRESH, tagged: false });
  assert.ok(h.calls.includes('gh monitor -R elecnix/bellwether --run-id 21'), h.calls.join('\n'));
  assert.ok(!h.calls.some((call) => call.startsWith('git push') || call.startsWith('git tag')), 'the tag is not pushed twice');
});

test('a run GitHub has not listed yet is read again until it appears', async () => {
  const h = await harness({ releaseRuns: [[], [], [{ status: 'completed', conclusion: 'success' }]] });
  const outcome = await release({ version: '0.1.4', pollMs: 1 }, h.deps);
  assert.deepEqual(outcome, FRESH);
  assert.equal(h.calls.filter((call) => call.includes(`--workflow ${RELEASE_WORKFLOW}`)).length, 3);
});

test('a run that never appears stops the release and names the workflow file at the release commit', async () => {
  const h = await harness({ releaseRuns: [[]] });
  const error = await release({ version: '0.1.4', pollMs: 10, runTimeoutMs: 30 }, h.deps).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof ReleaseError, String(error));
  assert.match(error.message, /no release\.yml run for v0\.1\.4/);
  assert.match(error.message, /\.github\/workflows\/release\.yml/);
  assert.ok(!h.calls.some((call) => call.includes('contents/Formula/bellwether.rb')), 'the formula waits for npm');
});

test('a red release run stops with its URL and the rerun that repeats the same commit', async () => {
  const h = await harness({ releaseRuns: [[{ status: 'completed', conclusion: 'failure' }]] });
  const error = await release({ version: '0.1.4' }, h.deps).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof ReleaseError, String(error));
  assert.ok(error.message.includes(RUN_URL), error.message);
  assert.match(error.message, /ended failure/);
  assert.ok(error.message.includes('gh run rerun 21 -R elecnix/bellwether --failed'), error.message);
  assert.match(error.message, /starts no run/, 'it says why pushing the tag again is no answer');
  assert.doesNotMatch(error.message, /git push/);
  assert.ok(!h.calls.some((call) => call.includes('contents/Formula/bellwether.rb')), 'the formula waits for npm');
});

test('a release run GitHub never started names the dispatch on the tag', async () => {
  const h = await harness({ releaseRuns: [[{ status: 'completed', conclusion: 'startup_failure' }]] });
  const error = await release({ version: '0.1.4' }, h.deps).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof ReleaseError, String(error));
  assert.ok(error.message.includes('gh workflow run release.yml -R elecnix/bellwether --ref v0.1.4'), error.message);
  assert.doesNotMatch(error.message, /gh run rerun/);
});

// The trust on npmjs.com allows a stage and no direct publish, so a green run
// leaves the version staged until the owner approves it.
test('a green run whose version npm does not serve yet waits for the approval and returns without an error', async () => {
  const h = await harness({ publishOnGreen: false });
  const outcome = await release({ version: '0.1.4', pollMs: 10, serveTimeoutMs: 30 }, h.deps);
  const logs = h.logs;
  assert.deepEqual(outcome, { state: 'awaiting-approval', tag: 'v0.1.4', tagged: true, approveUrl: STAGED_PACKAGES_URL, publishRun: RUN_URL, protocolChange: { from: 2, to: 3 } }, 'the protocol change reaches the approval');
  assert.ok(h.sleeps() >= 3, 'npm is read again inside the bound');
  assert.ok(logs.some((line) => line.includes(STAGED_PACKAGES_URL) && line.includes('npm run release -- 0.1.4')), logs.join('\n'));
  assert.ok(!h.calls.some((call) => call.includes('contents/Formula/bellwether.rb')), 'the formula waits for npm');
  assert.ok(!h.calls.some((call) => /^npx|^npm (publish|stage)/.test(call)), 'the script never stages or approves');
});

test('the run after the approval finds npm serving the version and goes on with the tap, the pin and the site', async () => {
  const h = await harness({ publishOnGreen: false });
  const first = await release({ version: '0.1.4', pollMs: 10, serveTimeoutMs: 30 }, h.deps);
  assert.equal(first.state, 'awaiting-approval');
  // The owner approves the stage on npmjs.com, and npm serves the version.
  h.world.published.push('0.1.4');
  h.world.remoteTag = `${relSha('0.1.4')}\trefs/tags/v0.1.4\n`;
  const { publishRun: _run, ...served } = FRESH;
  const second = await release({ version: '0.1.4' }, h.deps);
  assert.deepEqual(second, { ...served, tagged: false });
});

test('a published version opens and merges the tap pull request with the new url and sha256', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4' });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.deepEqual(outcome, { state: 'published', formula: 'merged', tapPr: 'https://github.com/elecnix/homebrew-tap/pull/7', pin: 'merged', pinPr: 'https://github.com/elecnix/claude-plugins/pull/11', tag: 'v0.1.4', tagged: true, site: 'current' });
  const put = h.calls.find((call) => call.startsWith('gh api -X PUT'))!;
  const text = Buffer.from(put.split('content=')[1]!, 'base64').toString('utf8');
  assert.match(text, new RegExp(`url "${TARBALL}"`));
  assert.match(text, new RegExp(`sha256 "${createHash('sha256').update('tarball').digest('hex')}"`));
  assert.ok(h.calls.some((call) => call.startsWith('gh pr merge 7 -R elecnix/homebrew-tap')));
});

test('a published version whose formula already points at it changes nothing', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: bumpFormula(FORMULA, TARBALL, 'b'.repeat(64)) });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.deepEqual(outcome, { state: 'published', formula: 'current', pin: 'merged', pinPr: 'https://github.com/elecnix/claude-plugins/pull/11', tag: 'v0.1.4', tagged: true, site: 'current' });
  assert.ok(!h.calls.some((call) => call.startsWith('gh pr') && call.includes('homebrew-tap')));
  assert.ok(!h.calls.some((call) => call.includes('-X') && call.includes('contents/Formula/bellwether.rb')), h.calls.join('\n'));
});

test('a published version whose marketplace pin already points at it changes nothing there', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: CURRENT_FORMULA, marketplaceOnMain: MARKETPLACE('plugin-v0.1.4', PLUGIN_SHA) });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.deepEqual(outcome, { state: 'published', formula: 'current', pin: 'current', tag: 'v0.1.4', tagged: true, site: 'current' });
  assert.ok(!h.calls.some((call) => call.includes('claude-plugins') && (call.startsWith('gh pr') || call.includes('-X'))), h.calls.join('\n'));
});

test('a published version moves the marketplace pin to its tag and merges that pull request', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: CURRENT_FORMULA });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.deepEqual(outcome, { state: 'published', formula: 'current', pin: 'merged', pinPr: 'https://github.com/elecnix/claude-plugins/pull/11', tag: 'v0.1.4', tagged: true, site: 'current' });
  assert.ok(h.calls.some((call) => call.startsWith('gh pr merge 11 -R elecnix/claude-plugins')), h.calls.join('\n'));
  const put = h.calls.find((call) => call.includes('-X PUT') && call.includes('marketplace.json'));
  assert.ok(put, h.calls.join('\n'));
  const written = put.split(' ').find((arg) => arg.startsWith('content='))!.slice('content='.length);
  const entry = (JSON.parse(Buffer.from(written, 'base64').toString('utf8')) as { plugins: Array<{ name: string; source: Record<string, string> }> }).plugins.find((plugin) => plugin.name === 'bellwether');
  assert.deepEqual(entry?.source, { source: 'url', url: 'https://github.com/elecnix/bellwether.git', ref: 'plugin-v0.1.4', sha: PLUGIN_SHA }, 'the pin names the plugin tag and its commit');
  const verify = h.calls.findIndex((call) => call.includes('scripts/plugin-branch.ts verify 0.1.4'));
  assert.ok(verify >= 0 && verify < h.calls.indexOf(put), 'the plugin tag installs and starts before the pin moves');
  assert.equal(h.cwds[verify], h.top);
});

// Issue #734: main holds no built tree, so a pin that named a plugin tag that
// does not start would give every marketplace install nothing to run.
test('a plugin tag that does not install and start stops the release before the pin moves', async () => {
  const h = await harness({
    published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: CURRENT_FORMULA,
    pluginVerify: { code: 1, stdout: '', stderr: 'plugin-branch: plugin-v0.1.4 could not be cloned from https://github.com/elecnix/bellwether.git' },
  });
  const error = await release({ version: '0.1.4' }, h.deps).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof ReleaseError, String(error));
  assert.match(error.message, /plugin-v0\.1\.4 did not install and start/);
  assert.match(error.message, /could not be cloned/);
  assert.match(error.message, /The marketplace pin stays where it is/);
  assert.ok(!h.calls.some((call) => call.includes('claude-plugins')), h.calls.join('\n'));
});

test('an older published version leaves the tap alone, so the formula never moves backwards', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4' });
  const outcome = await release({ version: '0.1.3' }, h.deps);
  assert.deepEqual(outcome, { state: 'published', formula: 'skipped', pin: 'skipped', tag: 'v0.1.3', tagged: true, site: 'superseded' });
  assert.ok(!h.calls.some((call) => call.startsWith('gh')), 'the tap is not touched');
  assert.deepEqual(h.siteReads, [], 'the site names the newer version, so it is not read');
  assert.ok(h.calls.includes('git push origin refs/tags/v0.1.3'), 'a version npm serves still gets its tag');
});

// Every release from 0.1.23 on leaves `v<version>` on the commit that set the
// version, so the plugin marketplace entry, which pins a ref, can pin a tag
// instead of a branch that moves under it.
test('a publish on npm pushes exactly one tag, at the release commit, before the formula moves', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: CURRENT_FORMULA, site: ['0.1.4'] });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.deepEqual(outcome, { state: 'published', formula: 'current', pin: 'merged', pinPr: 'https://github.com/elecnix/claude-plugins/pull/11', tag: 'v0.1.4', tagged: true, site: 'current' });
  const pushes = h.calls.filter((call) => call.startsWith('git push origin'));
  assert.deepEqual(pushes, ['git push origin refs/tags/v0.1.4'], 'one tag, and nothing else is pushed');
  assert.ok(h.calls.includes(`git tag v0.1.4 ${relSha('0.1.4')}`), h.calls.join('\n'));
  const push = h.calls.indexOf('git push origin refs/tags/v0.1.4');
  assert.equal(h.cwds[push], h.top, 'the push runs beside the checkout, so no HEAD or branch rides with it');
  assert.ok(push < h.calls.findIndex((call) => call.includes('contents/Formula/bellwether.rb')), 'the tag goes out before the formula moves');
  assert.ok(h.logs.includes(`tagged v0.1.4 at ${relSha('0.1.4')}, and pushed it to origin`), h.logs.join('\n'));
});

test('a second run finds its own tag on the release commit, pushes nothing, and passes', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: CURRENT_FORMULA, remoteTag: `${relSha('0.1.4')}\trefs/tags/v0.1.4\n` });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.deepEqual(outcome, { state: 'published', formula: 'current', pin: 'merged', pinPr: 'https://github.com/elecnix/claude-plugins/pull/11', tag: 'v0.1.4', tagged: false, site: 'current' });
  assert.ok(!h.calls.some((call) => call.startsWith('git tag') || call.startsWith('git push')), h.calls.join('\n'));
  assert.ok(h.logs.includes(`v0.1.4 is already on ${relSha('0.1.4')}, which is the release commit`), h.logs.join('\n'));
});

test('a tag already on origin and peeled to the release commit passes as the same tag', async () => {
  // An annotated tag's ls-remote line names its tag object; the peeled `^{}` line names the commit.
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: CURRENT_FORMULA, remoteTag: `tagobj\trefs/tags/v0.1.3\n${relSha('0.1.3')}\trefs/tags/v0.1.3^{}\ntagobj\trefs/tags/v0.1.4\n${relSha('0.1.4')}\trefs/tags/v0.1.4^{}\n` });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.equal(outcome.state, 'published');
  assert.equal(outcome.tag, 'v0.1.4');
  assert.ok(!h.calls.some((call) => call.startsWith('git push')), h.calls.join('\n'));
  assert.ok(h.calls.includes('git ls-remote --tags origin'), h.calls.join('\n'));
});

test('a tag on another commit refuses, naming both shas and moving neither', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: CURRENT_FORMULA, remoteTag: `deadbee0${'0'.repeat(32)}\trefs/tags/v0.1.4\n` });
  const error = await release({ version: '0.1.4' }, h.deps).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof ReleaseError, String(error));
  assert.ok(error.message.includes(`origin already tags ${short(`deadbee0${'0'.repeat(32)}`)} as v0.1.4, but the release commit is ${short(relSha('0.1.4'))}`), error.message);
  assert.match(error.message, /Nothing moved/);
  assert.ok(!h.calls.some((call) => call.startsWith('git push') || call.startsWith('git tag -f')), h.calls.join('\n'));
  assert.ok(!h.calls.some((call) => call.includes('contents/Formula/bellwether.rb')), 'the formula is left for the rerun');
});

test('a local tag on another commit refuses before anything is created', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: CURRENT_FORMULA, localTag: `deadbee0${'0'.repeat(32)}` });
  await assert.rejects(release({ version: '0.1.4' }, h.deps), /this clone already tags deadbee as v0\.1\.4/);
  assert.ok(!h.calls.some((call) => call.startsWith('git tag ') || call.startsWith('git push')), h.calls.join('\n'));
});

test('a push that fails reports it and leaves the formula alone, so a rerun repeats both', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', pushTag: { code: 1, stdout: '', stderr: '! [rejected] v0.1.4 -> v0.1.4 (fetch first)' } });
  const error = await release({ version: '0.1.4' }, h.deps).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof ReleaseError, String(error));
  assert.match(error.message, /v0\.1\.4 -> v0\.1\.4 \(fetch first\)/, 'the error keeps what git said');
  assert.match(error.message, /formula stays where it is/);
  assert.ok(!h.calls.some((call) => call.includes('contents/Formula/bellwether.rb') || call.startsWith('gh pr create -R elecnix/homebrew-tap')), h.calls.join('\n'));
});

test('a tag listing reads the commit an annotated tag peels to, and another tag decides nothing', () => {
  const commit = 'a'.repeat(40);
  const object = 'b'.repeat(40);
  assert.equal(listedTag(`tagobj\trefs/tags/v0.1.3\n${commit}\trefs/tags/v0.1.3^{}\n`, 'refs/tags/v0.1.3'), commit);
  assert.equal(listedTag(`${object}\trefs/tags/v0.1.3\n${commit}\trefs/tags/v0.1.3^{}\n`, 'refs/tags/v0.1.3'), commit);
  assert.equal(listedTag(`${commit}\trefs/tags/v0.1.3\n`, 'refs/tags/v0.1.3'), commit, 'a lightweight tag names its commit directly');
  assert.equal(listedTag(`${object}\trefs/tags/v0.1.3\n`, 'refs/tags/v0.1.3'), object, 'an unpeeled annotated tag is its tag object');
  assert.equal(listedTag(`other\trefs/tags/v0.1.4\n`, 'refs/tags/v0.1.3'), undefined);
});

// Git writes an annotated tag's peeled `^{}` line only into the full tag
// listing, never into one filtered by a ref pattern. A pattern would hand the
// tag object to the release, which would then read as a tag on another commit.
test('the real ls-remote peels an annotated tag only when it lists every tag', async (t) => {
  const root = path.join(await mkdtemp(path.join(tmpdir(), 'release-tags-')), 'root');
  await mkdir(root);
  const gitIn = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgSign=false', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  gitIn(root, 'init', '-q', '--bare', 'origin.git');
  await mkdir(path.join(root, 'work'));
  const work = path.join(root, 'work');
  gitIn(work, 'init', '-q', '-b', 'main');
  await writeFile(path.join(work, 'a.txt'), 'a\n');
  gitIn(work, 'add', 'a.txt');
  gitIn(work, 'commit', '-q', '-m', 'a');
  const first = gitIn(work, 'rev-parse', 'HEAD');
  await writeFile(path.join(work, 'a.txt'), 'b\n');
  gitIn(work, 'commit', '-q', '-am', 'b');
  const second = gitIn(work, 'rev-parse', 'HEAD');
  gitIn(work, 'remote', 'add', 'origin', path.join(root, 'origin.git'));
  gitIn(work, 'push', '-q', 'origin', 'main');
  gitIn(work, 'tag', 'v0.1.3', first);
  gitIn(work, 'tag', '-a', 'v0.1.4', '-m', 'release 0.1.4', second);
  gitIn(work, 'push', '-q', 'origin', 'refs/tags/v0.1.3', 'refs/tags/v0.1.4');
  const all = execFileSync('git', ['ls-remote', '--tags', 'origin'], { cwd: work, encoding: 'utf8' });
  assert.equal(listedTag(all, 'refs/tags/v0.1.4'), second, 'the full listing peels the annotated tag to its commit');
  assert.equal(listedTag(all, 'refs/tags/v0.1.3'), first, 'a lightweight tag reads as its commit');
  const one = execFileSync('git', ['ls-remote', '--tags', 'origin', 'refs/tags/v0.1.4'], { cwd: work, encoding: 'utf8' });
  assert.equal(listedTag(one, 'refs/tags/v0.1.4'), one.split('\t')[0], 'a pattern lists the tag object alone, which is why the script lists every tag');
  assert.notEqual(listedTag(one, 'refs/tags/v0.1.4'), second);
});

test('a run that stops on a check pushes no tag', async () => {
  const h = await harness({ merged: [MERGED] });
  await assert.rejects(release({ version: '0.1.4' }, h.deps), /no note/);
  assert.ok(!h.calls.some((call) => call.startsWith('git tag') || call.startsWith('git push origin refs/tags/')), h.calls.join('\n'));
});

test('a version nobody on origin/main set is refused before any tag', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.5'], latest: '0.1.5', formulaOnMain: CURRENT_FORMULA, site: ['0.1.5'] });
  const run = h.deps.run;
  h.deps.run = async (cmd, args, options) => (cmd === 'git' && args.some((arg) => arg.startsWith('-S"version": "0.1.5"')) ? { code: 0, stdout: '', stderr: '' } : run(cmd, args, options));
  await assert.rejects(release({ version: '0.1.5' }, h.deps), /no commit on origin\/main sets package\.json to 0\.1\.5/);
  assert.ok(!h.calls.some((call) => call.startsWith('git tag')), h.calls.join('\n'));
});

test('a registry that cannot be reached stops the release instead of reading as unpublished', async () => {
  const h = await harness();
  const run = h.deps.run;
  h.deps.run = async (cmd, args, options) => (cmd === 'npm' && args[0] === 'view' ? { code: 1, stdout: '', stderr: 'npm error code ENOTFOUND' } : run(cmd, args, options));
  await assert.rejects(release({ version: '0.1.4' }, h.deps), /npm view failed/);
});

test('bumpFormula replaces only the url and the sha256', () => {
  const next = bumpFormula(FORMULA, TARBALL, 'b'.repeat(64));
  assert.equal(next, FORMULA.replace('0.1.3', '0.1.4').replace('a'.repeat(64), 'b'.repeat(64)));
  assert.throws(() => bumpFormula('class X < Formula\nend\n', TARBALL, 'b'.repeat(64)), ReleaseError);
});

test('versions compare by number, and the protocol is read from either source form', () => {
  assert.equal(compareVersions('0.1.10', '0.1.9'), 1);
  assert.equal(compareVersions('0.1.4', '0.1.4'), 0);
  assert.equal(protocolOf('export const DAEMON_PROTOCOL = 3;'), 3);
  assert.equal(protocolOf('nothing here'), undefined);
});

test('the pull request body says whether the protocol moves', () => {
  assert.match(prBody('0.1.4', '0.1.3', { from: 2, to: 3 }, FEATURES), /moves from 2 to 3/);
  assert.match(prBody('0.1.4', '0.1.3', undefined, FEATURES), /stays the same/);
});

test('the pull request body lists every feature that features.ts records under the released version', () => {
  const versions = [...new Set(FEATURES.map((feature) => feature.version))];
  assert.ok(versions.includes('0.1.6'), 'features.ts records the ancestry request under 0.1.6');
  for (const version of versions) {
    const body = prBody(version, undefined, undefined, FEATURES);
    for (const feature of FEATURES) {
      const line = featureLine(feature);
      assert.match(line, new RegExp(`\`${feature.name.split(/[.=]/).pop()!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\``), `the line for ${feature.name} names it`);
      assert.ok(line.includes(feature.summary), `the line for ${feature.name} carries its summary`);
      if (feature.version === version) assert.ok(body.includes(line), `the ${version} body omits ${feature.name}:\n${body}`);
      else assert.ok(!body.includes(line), `the ${version} body lists ${feature.name}, which ${feature.version} brought:\n${body}`);
    }
  }
  assert.match(prBody('0.1.6', '0.1.5', undefined, FEATURES), /^- The `ancestry` request\. /m);
});

test('a feature added for a release appears in its body, and a release without one says so', () => {
  const base: Feature[] = [{ name: 'hello', kind: 'request', protocol: 2, version: '0.1.3', summary: 'A session opens its connection.' }];
  const added: Feature = { name: 'example_tool', kind: 'tool', protocol: 4, version: '0.1.4', summary: 'A parent asks for an example.' };
  const kind: Feature = { name: 'agent_spawn.kind=example', kind: 'argument', protocol: 4, version: '0.1.4', summary: 'Starts an Example child.' };
  const without = prBody('0.1.4', '0.1.3', undefined, base);
  assert.doesNotMatch(without, /example/);
  assert.match(without, /doesn't record a new tool, request, notice or argument under 0\.1\.4/);
  const body = prBody('0.1.4', '0.1.3', undefined, [...base, added, kind]);
  assert.match(body, /^- The `example_tool` tool\. A parent asks for an example\.$/m);
  assert.match(body, /^- The `example` kind of `agent_spawn`\. Starts an Example child\.$/m);
  assert.doesNotMatch(body, /`hello`/, 'a feature from an earlier release stays out');
  assert.doesNotMatch(body, /doesn't record a new tool/);
});

test('the release pull request lists the features recorded in the tree it releases', async () => {
  const h = await harness({ treeFeatures: [{ name: 'example_tool', kind: 'tool', protocol: 3, version: '0.1.4', summary: 'A parent asks for an example.' }] });
  await release({ version: '0.1.4' }, h.deps);
  assert.match(h.bodies[0]!, /^- The `example_tool` tool\. A parent asks for an example\.$/m, h.bodies[0]);
});

test('each release message points at a docs file that exists, never at the README', async () => {
  const { readFile } = await import('node:fs/promises');
  const messages = [
    prBody('0.1.4', '0.1.3', { from: 2, to: 3 }, FEATURES),
    publishNotice({ from: 2, to: 3 }),
    installNotice('0.1.4', 'the tap formula already points at 0.1.4'),
  ];
  for (const message of messages) {
    assert.doesNotMatch(message, /README/);
    const docs = [...message.matchAll(/docs\/[a-z-]+\.md(?:#([a-z0-9-]+))?/g)];
    assert.ok(docs.length > 0, `no docs pointer in: ${message}`);
    for (const match of docs) {
      const [pathPart, anchor] = match[0].split('#');
      const text = await readFile(path.join(import.meta.dirname, '../..', pathPart!), 'utf8');
      if (anchor) {
        const slugs = [...text.matchAll(/^#+ (.+)$/gm)].map((h) => h[1]!.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-'));
        assert.ok(slugs.includes(anchor), `${pathPart} has no heading for #${anchor}`);
      }
    }
  }
});

test('the release tarball installs into an empty global prefix and over the published latest before the tag', async () => {
  const h = await harness({ mainVersion: '0.1.4' });
  await release({ version: '0.1.4' }, h.deps);
  const pack = h.calls.findIndex((call) => call.startsWith('npm pack'));
  const installs = h.calls.filter((call) => call.startsWith('npm install'));
  const tag = h.calls.findIndex((call) => call.startsWith('git push origin refs/tags/'));
  assert.ok(pack >= 0 && pack < tag, h.calls.join('\n'));
  assert.equal(installs.length, 3, installs.join('\n'));
  for (const call of installs) assert.match(call, /^npm install --global --prefix \S+bellwether-install-\S+ /, 'every install names a throwaway prefix, never the real global one');
  assert.match(installs[0]!, /\/empty .*\.tgz$/);
  assert.match(installs[1]!, /\/over .*@elecnix\/bellwether@0\.1\.3$/, 'the previous version goes in first');
  assert.match(installs[2]!, /\/over .*\.tgz$/, 'then the release tarball goes over it');
  const checks = h.calls.filter((call) => call.includes(`${path.sep}bin${path.sep}bellwether `));
  assert.deepEqual(checks.map((call) => call.split(' ').slice(1).join(' ')), ['--version', 'help', '--version', 'help']);
  assert.ok(h.calls.findLastIndex((call) => call.includes(`${path.sep}bin${path.sep}bellwether `)) < tag, 'every check runs before the tag');
});

test('a release tarball that fails to install over the published latest stops the release before the tag', async () => {
  const installOver = { code: 217, stdout: '', stderr: "npm ERR! code ENOTEMPTY\nnpm ERR! syscall rename\nnpm ERR! ENOTEMPTY: directory not empty, rename '/p/lib/node_modules/@elecnix/bellwether' -> '/p/lib/node_modules/@elecnix/.bellwether-Ab12'\n" };
  const h = await harness({ mainVersion: '0.1.4', installOver });
  await assert.rejects(release({ version: '0.1.4' }, h.deps), (error: Error) => {
    assert.match(error.message, /over 0\.1\.3/);
    assert.match(error.message, /npm exited with 217/);
    assert.match(error.message, /ENOTEMPTY: directory not empty/);
    return true;
  });
  assert.ok(!h.calls.some((call) => call.startsWith('git tag') || call.startsWith('git push origin refs/tags/')), 'no tag went out');
});

test('an installed release that reports another version or lacks relay-bridge stops before the tag', async () => {
  const h = await harness({ mainVersion: '0.1.4', installedVersion: '0.1.3' });
  await assert.rejects(release({ version: '0.1.4' }, h.deps), /into an empty global prefix.*prints 0\.1\.3, not 0\.1\.4/s);
  assert.ok(!h.calls.some((call) => call.startsWith('git push origin refs/tags/')));
});

const CURRENT_FORMULA = bumpFormula(FORMULA, TARBALL, 'b'.repeat(64));

test('a published release ends once the deployed site names the new version', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: CURRENT_FORMULA, site: ['0.1.3', '0.1.3', '0.1.4'] });
  const outcome = await release({ version: '0.1.4', sitePollMs: 30_000 }, h.deps);
  assert.deepEqual(outcome, { state: 'published', formula: 'current', pin: 'merged', pinPr: 'https://github.com/elecnix/claude-plugins/pull/11', tag: 'v0.1.4', tagged: true, site: 'current' });
  assert.deepEqual(h.siteReads, [SITE_URL, SITE_URL, SITE_URL]);
  assert.equal(h.sleeps(), 2, 'one wait between each pair of reads');
  assert.ok(h.logs.includes(`the documentation site at ${SITE_URL} names 0.1.4`), h.logs.join('\n'));
});

test('a deployed site that keeps the old version past the bound fails the release, naming the url and both versions', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: CURRENT_FORMULA, site: ['0.1.3'] });
  await assert.rejects(release({ version: '0.1.4' }, h.deps), (error: Error) => {
    assert.ok(error instanceof ReleaseError);
    assert.equal(error.message, staleSiteMessage('0.1.4', SITE_URL, '0.1.3', 15));
    assert.match(error.message, /https:\/\/elecnix\.github\.io\/bellwether\/ still shows 0\.1\.3 after 15 minutes, not 0\.1\.4/);
    assert.match(error.message, /gh workflow run pages\.yml/);
    assert.match(error.message, /npm run site/);
    return true;
  });
  assert.equal(h.sleeps(), SITE_TIMEOUT_MS / 30_000, 'the default bound is fifteen minutes of thirty-second waits');
  assert.equal(h.siteReads.length, h.sleeps() + 1);
});

test('--skip-site ends the release without reading the site, and says so', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: CURRENT_FORMULA, site: ['0.1.3'] });
  const outcome = await release({ version: '0.1.4', skipSite: true }, h.deps);
  assert.deepEqual(outcome, { state: 'published', formula: 'current', pin: 'merged', pinPr: 'https://github.com/elecnix/claude-plugins/pull/11', tag: 'v0.1.4', tagged: true, site: 'skipped' });
  assert.deepEqual(h.siteReads, []);
  assert.ok(h.logs.some((line) => line.startsWith('--skip-site:') && line.includes(SITE_URL)), h.logs.join('\n'));
});

test('a site that cannot be read counts as stale, and the error says what the read found', async () => {
  const h = await harness({ published: ['0.1.3', '0.1.4'], latest: '0.1.4', formulaOnMain: CURRENT_FORMULA });
  h.deps.fetchText = async () => { throw new Error('getaddrinfo ENOTFOUND elecnix.github.io'); };
  await assert.rejects(release({ version: '0.1.4', sitePollMs: 1, siteTimeoutMs: 2 }, h.deps), /still shows no page \(getaddrinfo ENOTFOUND elecnix\.github\.io\)/);
});

// 0.1.7 shipped three behaviour changes its body never mentioned, because
// features.ts recorded only wire changes and nothing noticed the gap (#157).
const MERGED: MergedPr = { number: 170, title: 'retire: the daemon removes a worktree', labels: [] };

test('a release whose merged pull request added a note under its version opens the pull request with that line', async () => {
  const h = await harness({ merged: [MERGED], treeNotes: [{ file: 'release-notes/0.1.4/retire-worktree.md', text: 'Retirement removes a child worktree.\n', addedBy: 170 }] });
  await release({ version: '0.1.4' }, h.deps);
  assert.ok(h.calls.some((call) => call === 'gh pr view 170 -R elecnix/bellwether --json number,title,labels'), h.calls.join('\n'));
  assert.ok(h.bodies[0]!.includes('- Retirement removes a child worktree. (#170)'), h.bodies[0]);
});

test('a run that stopped before pushing brings its leftover worktree up to origin/main', async () => {
  // The first attempt stopped on the note it was missing, and left the worktree
  // at the commit it started from. The second attempt must gate the current
  // main, not that older tree (the 0.1.15 release met this on 2026-11-29).
  const h = await harness({ merged: [MERGED] });
  await release({ version: '0.1.4' }, h.deps).then(() => undefined, () => undefined);
  h.world.treeNotes = [{ file: 'release-notes/0.1.4/retire-worktree.md', text: 'Retirement removes a child worktree.\n', addedBy: 170 }];
  h.calls.length = 0;
  await release({ version: '0.1.4' }, h.deps);
  assert.ok(h.calls.includes('git reset --quiet --hard origin/main'), h.calls.join('\n'));
  const reset = h.calls.indexOf('git reset --quiet --hard origin/main');
  const gate = h.calls.findIndex((call) => call === 'npm run typecheck');
  assert.ok(reset > -1 && reset < gate, 'the tree is brought up before its gates run');
  assert.ok(h.bodies[0]!.includes('- Retirement removes a child worktree. (#170)'), h.bodies[0]);
});

test('a note added later by another pull request covers the one its front matter names', async () => {
  const h = await harness({ merged: [MERGED, { number: 171, title: 'notes: the line #170 forgot', labels: [NO_ENTRY_LABEL] }], treeNotes: [{ file: 'release-notes/0.1.4/retire-worktree.md', text: '---\nprs: [170]\n---\nRetirement removes a child worktree.\n', addedBy: 171 }] });
  await release({ version: '0.1.4' }, h.deps);
  assert.ok(h.bodies[0]!.includes('- Retirement removes a child worktree. (#170)'), h.bodies[0]);
});

test('a release whose merged pull request added no note stops before the gates, naming the pull request', async () => {
  const h = await harness({ merged: [MERGED], treeNotes: [
    { file: 'release-notes/0.1.3/retire-worktree.md', text: 'A note under the release before.\n', addedBy: 170 },
    { file: 'release-notes/0.1.4/other.md', text: 'A note another pull request added.\n', addedBy: 171 },
  ] });
  const error = await release({ version: '0.1.4' }, h.deps).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof ReleaseError, String(error));
  assert.match(error.message, /#170 retire: the daemon removes a worktree/);
  assert.ok(error.message.includes('release-notes/0.1.4/<name>.md'), 'the error says where the note goes');
  assert.ok(error.message.includes(NO_ENTRY_LABEL), 'the error says how to mark a pull request that needs no entry');
  for (const step of ['npm test', 'npm run typecheck', 'npm version', 'git push', 'gh pr create', 'git tag']) {
    assert.ok(!h.calls.some((call) => call.startsWith(step)), `${step} ran before the check stopped the release:\n${h.calls.join('\n')}`);
  }
  const range = h.calls.find((call) => call.startsWith('git log --first-parent --format=%H%x09%s'))!;
  assert.match(range, /b0a5e00\.\.HEAD$/, 'the range starts at the commit that set the previous version');
});

test('a merged subject that ends with the issue number still finds the pull request the commit came from', async () => {
  // Commit 0091af5 ends with "(#318)", the issue it fixed, and GitHub records
  // pull request #364 for it. The check must not stop on a number that is no
  // pull request when the commit itself names the right one.
  const h = await harness({
    merged: [{ number: 364, title: 'A request type a far daemon does not serve is refused, named, and survivable', labels: [], subjectNumber: 318 }],
    treeNotes: [{ file: 'release-notes/0.1.4/unknown-request-type.md', text: 'A refusal no longer ends the link between two machines.\n', addedBy: 364 }],
  });
  await release({ version: '0.1.4' }, h.deps);
  assert.ok(h.calls.includes('gh pr view 318 -R elecnix/bellwether --json number,title,labels'), h.calls.join('\n'));
  assert.ok(h.calls.some((call) => call === 'gh api repos/elecnix/bellwether/commits/sha-364/pulls --jq map({number: .number, title: .title, labels: [.labels[].name]})'), h.calls.join('\n'));
  assert.ok(h.logs.some((line) => line.includes('the commit\'s own record names #364')), h.logs.join('\n'));
  assert.ok(h.bodies[0]!.includes('A refusal no longer ends the link between two machines. (#364)'), h.bodies[0]);
});

test('a merged pull request labelled as needing no entry passes the check', async () => {
  const h = await harness({ merged: [{ ...MERGED, labels: [NO_ENTRY_LABEL] }] });
  const outcome = await release({ version: '0.1.4' }, h.deps);
  assert.equal(outcome.state, 'published');
});

test('a wire feature that names its pull request covers it', () => {
  const feature: Feature = { name: 'example_tool', kind: 'tool', protocol: 4, version: '0.1.4', summary: 'A parent asks for an example.', prs: [170] };
  assert.deepEqual(unrecorded('0.1.4', [MERGED], [feature], []), []);
  assert.deepEqual(unrecorded('0.1.5', [MERGED], [{ ...feature, version: '0.1.5' }], []), []);
  assert.deepEqual(unrecorded('0.1.4', [MERGED], [{ ...feature, prs: undefined }], []), [MERGED]);
});

test('the body for a mixed version lists what it does before what it adds to the protocol', () => {
  const feature: Feature = { name: 'example_tool', kind: 'tool', protocol: 4, version: '0.1.4', summary: 'A parent asks for an example.' };
  const behavior: Behavior = { version: '0.1.4', prs: [170, 171], summary: 'Retirement removes a child worktree.' };
  const body = prBody('0.1.4', '0.1.3', undefined, [feature], [behavior]);
  const does = body.indexOf('## What 0.1.4 changes');
  const speaks = body.indexOf('## What 0.1.4 adds to the protocol');
  assert.ok(does >= 0 && speaks > does, body);
  assert.match(body, /^- Retirement removes a child worktree\. \(#170, #171\)$/m);
  assert.ok(body.indexOf(featureLine(feature)) > speaks, body);
  const wireOnly = prBody('0.1.4', '0.1.3', undefined, [feature], []);
  assert.match(wireOnly, /`release-notes\/0\.1\.4\/` is empty/);
});

/** The pull requests merged between the 0.1.6 and 0.1.7 release commits, with the label each would carry. */
const MERGED_0_1_7: MergedPr[] = [
  [136, 'send: a parent\'s message enters the child\'s session, and typing stays the fallback'],
  [137, 'fix: a resume keeps a brief the child never read'],
  [141, 'vale: ignore the signature line, not every line with a signature link', NO_ENTRY_LABEL],
  [144, 'send: a message to a child on another machine enters its session through that machine\'s daemon'],
  [145, 'release: sync the Vale style packs in the release worktree', NO_ENTRY_LABEL],
  [147, 'spawn: start a bare child behind `command`, and answer the channel question by its digit'],
  [148, 'spawn: a pi child that exits or stops on a fatal error at startup fails its spawn'],
  [152, 'An adopted session that runs a Bellwether adapter gains parent_report over its open daemon connection'],
  [153, 'Each alert ends with one line about the parent\'s other children'],
  [151, 'retire: the daemon removes a child\'s worktree after its tab closes, and agent_stop retires the child'],
  [154, 'The roster line counts states, and rides an alert only when it changed, at most once in 10 minutes'],
  [155, 'upgrading: a daemon\'s own children never hand it over; say so, and say what to run', NO_ENTRY_LABEL],
  [150, 'dialogs: settle a child\'s reads at launch, and decline the questions it still asks'],
].map(([number, title, label]) => ({ number: number as number, title: title as string, labels: label ? [label as string] : [] }));

test('the 0.1.7 table as it shipped would have stopped the release on its three unrecorded behaviors', () => {
  const asShipped = FEATURES.map(({ prs: _prs, ...feature }) => feature as Feature);
  const missing = unrecorded('0.1.7', MERGED_0_1_7, asShipped, []).map((pr) => pr.number);
  for (const number of [151, 152, 154]) assert.ok(missing.includes(number), `#${number} passes without an entry: ${missing.join(', ')}`);
  assert.deepEqual(unrecorded('0.1.7', MERGED_0_1_7, FEATURES, readNotes(path.resolve(import.meta.dirname, '../..'))), [], 'the notes now record every 0.1.7 change');
});

// --- the release entry ---------------------------------------------------

const ROOT = path.resolve(import.meta.dirname, '../..');

/** The home the refusal is written for, so the prefix it prints is checked exactly. */
const HOME = path.join(tmpdir(), 'release-machine');

/**
 * A directory of stand-in commands that each append their line to a log, so a
 * case proves the check refused before anything ran.
 */
async function stubCommands(root: string, commands: readonly string[]): Promise<{ dir: string; log: string }> {
  const dir = path.join(root, 'bin');
  const log = path.join(root, 'calls.log');
  await mkdir(dir, { recursive: true });
  for (const command of commands) {
    await writeFile(path.join(dir, command), `#!/bin/sh\necho "${command} $@" >> "${log}"\nexit 0\n`, { mode: 0o755 });
  }
  return { dir, log };
}

test('scripts/release-check.js refuses a Node that cannot strip types, before any command runs', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'release-check-'));
  const { dir, log } = await stubCommands(root, ['git', 'gh', 'npm', 'npx']);
  const run = spawnSync(process.execPath, ['--no-experimental-strip-types', path.join(ROOT, 'scripts/release-check.js'), '0.1.4'], {
    env: { ...process.env, PATH: dir },
    encoding: 'utf8',
  });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /cannot strip TypeScript types/);
  assert.match(run.stderr, /nothing was changed/);
  assert.match(run.stderr, /PATH=.*\.local\/bin:.*\.local\/node\/bin:\$PATH/);
  assert.equal(existsSync(log), false, 'no command ran');
});

test('scripts/release-check.js refuses a PATH with no gh, before any command runs', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'release-check-'));
  const { dir, log } = await stubCommands(root, ['git', 'npm', 'npx']);
  const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts/release-check.js'), '0.1.4'], {
    env: { ...process.env, PATH: dir },
    encoding: 'utf8',
  });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /gh is not on PATH/);
  assert.match(run.stderr, /nothing was changed/);
  assert.equal(existsSync(log), false, 'no command ran');
});

test('scripts/release-check.js hands a machine that passes both checks to the release script', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'release-check-'));
  const { dir, log } = await stubCommands(root, ['git', 'gh', 'npm', 'npx']);
  const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts/release-check.js'), '0.1.4'], {
    env: { ...process.env, PATH: dir },
    encoding: 'utf8',
  });
  assert.doesNotMatch(run.stderr, /cannot strip TypeScript types|gh is not on PATH/, 'the check refused a machine that passes it');
  assert.match(await readFile(log, 'utf8'), /^npm view @elecnix\/bellwether@0\.1\.4 version$/m, 'the release script starts on npm');
});

test('scripts/release-check.js prints the usage line on a machine that would refuse a release', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'release-check-'));
  const { dir, log } = await stubCommands(root, ['git', 'npm', 'npx']);
  const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts/release-check.js'), '--help'], {
    env: { ...process.env, PATH: dir },
    encoding: 'utf8',
  });
  assert.match(run.stdout, /Usage: npm run release -- <version>/, 'the usage line is what a person asked for');
  assert.doesNotMatch(run.stderr, /gh is not on PATH/);
  assert.equal(existsSync(log), false, 'no command ran');
});
