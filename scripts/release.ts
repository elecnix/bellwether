// Release Bellwether from this machine, from a version number to a release
// npm serves.
//
//   npm run release -- 0.1.5
//
// Each run reads where the release stands and carries it to the end, so a
// second run after an interruption continues from the stage that stopped:
//
//   1. The version is on npm: push the tag if it is missing, bump the Homebrew
//      formula in the tap, install the plugin from its plugin-v<version> tag
//      and move the marketplace pin to that tag, then wait for the
//      documentation site to name the version, and stop.
//   2. origin/main carries the version: build that commit, install its tarball
//      into throwaway global prefixes as a user would, then push the tag
//      v<version> at it. The release workflow (.github/workflows/release.yml)
//      stages the tagged commit through npm's trusted publishing, so this
//      machine needs no npm login, and publishes the plugin's built tree to the
//      plugin branch as plugin-v<version> (scripts/plugin-branch.ts). Wait for that run, then read npm briefly:
//      once it serves the version, go on as in step 1. Until the account
//      owner approves the stage on npmjs.com, return awaiting-approval with
//      the approval page, and the run after the approval starts at step 1.
//   3. An open pull request from release/<version>: merge it once CI is green.
//   4. Nothing yet: read the draft GitHub release as the notes source, refuse
//      a dirty tree or a red main, stop on a pull request merged since the
//      last release that the draft does not link, run the gates in a worktree
//      of origin/main, bump the version fields, push, open the pull request
//      with the draft body and merge it once CI is green. The release workflow
//      publishes that body after it compares it with the draft.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import type { Feature } from '../src/daemon/features.ts';
import { runsAsScript } from './entry.ts';
import { pluginTag } from './plugin-tag.ts';
import { NO_ENTRY_LABEL, releaseTag, requireDraftRelease, RELEASE_FIELDS, unrecorded, type DraftRelease, type MergedPr } from './release-draft.ts';
import { findOnPath, ghRefusal, typescriptRefusal, VERSION } from './release-runtime.js';
import { bylineVersion, SITE_URL } from './site-version.ts';

/**
 * The command that tags a release commit: a lightweight tag, as every release
 * tag has been. `--no-sign` keeps it lightweight on a machine whose git sets
 * tag.gpgSign, where a plain `git tag` makes an annotated tag, asks the
 * editor for its message, and fails under GIT_EDITOR=false.
 */
export function releaseTagArgs(name: string, commit: string): string[] {
  return ['tag', '--no-sign', name, commit];
}

export { NO_ENTRY_LABEL } from './release-draft.ts';
export type { MergedPr } from './release-draft.ts';

export const PACKAGE = '@elecnix/bellwether';
export const REPO = 'elecnix/bellwether';
export const TAP = 'elecnix/homebrew-tap';
export const FORMULA = 'Formula/bellwether.rb';
/** The marketplace that installs the Claude Code plugin, which pins the plugin tag and its sha. */
export const PIN_REPO = 'elecnix/claude-plugins';
export const MARKETPLACE = '.claude-plugin/marketplace.json';
/**
 * The workflow that publishes a pushed tag. npm's trusted publisher for the
 * package names this file, so renaming it stops every publish.
 */
export const RELEASE_WORKFLOW = 'release.yml';

/** The last CI verdict among the JSON events `gh monitor` printed, if any. */
export function verdictOf(out: string): string | undefined {
  const kinds = out.split('\n').flatMap((line) => {
    try { return [(JSON.parse(line) as { type?: string }).type ?? '']; } catch { return []; }
  });
  return kinds.reverse().find((kind) => ['ci-all-green', 'new-failing-checks', 'merged', 'closed'].includes(kind));
}

export interface RunResult { code: number; stdout: string; stderr: string }
export interface RunOptions { cwd?: string; inherit?: boolean }

export interface ReleaseDeps {
  run(cmd: string, args: string[], options?: RunOptions): Promise<RunResult>;
  fetchBytes(url: string): Promise<Uint8Array>;
  /** GET a page as text. A network failure rejects; an HTTP error status resolves. */
  fetchText(url: string): Promise<{ status: number; text: string }>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  cwd: string;
  /** What this Node offers: `process.features.typescript` and its version. */
  runtime: { typescript: string | false | undefined; version: string };
  /** The home the refusal writes its PATH prefix for, as `os.homedir()` gives it. */
  home: string;
  /** Where a command is on this machine's PATH, or nothing when it is not there. */
  onPath(command: string): string | undefined;
}

export interface ReleaseOptions {
  version: string;
  /** How often to read whether the release workflow's run exists, and whether npm serves the version. */
  pollMs?: number;
  /** How long GitHub may take to list the release workflow's run after the tag push. */
  runTimeoutMs?: number;
  /** How long npm may take to serve the version after the release workflow's run passed, before the run reads it as staged. */
  serveTimeoutMs?: number;
  /** Skip the Homebrew tap once the version is on npm. */
  skipTap?: boolean;
  /** Skip the Claude Code marketplace pin once the version is on npm. */
  skipPin?: boolean;
  /** Skip reading the deployed documentation site, as on a machine with no network. */
  skipSite?: boolean;
  /** How often to read the deployed site while it still names another version. */
  sitePollMs?: number;
  /** How long the deployed site may keep naming another version. */
  siteTimeoutMs?: number;
}

/**
 * tagged: this run pushed the tag. A tag already on the release commit pushes nothing.
 * publishRun: the release workflow run this run waited on, absent when npm already served the version.
 * awaiting-approval: the run passed and staged the version, which npm serves once the owner approves it.
 */
export type Outcome =
  | { state: 'published'; formula: 'current' | 'merged' | 'skipped'; tapPr?: string; pin: 'current' | 'merged' | 'skipped'; pinPr?: string; tag: string; tagged: boolean; site: SiteCheck; publishRun?: string }
  | { state: 'awaiting-approval'; tag: string; tagged: boolean; approveUrl: string; publishRun?: string; protocolChange?: ProtocolChange };

/** current: the deployed site names the version. skipped: --skip-site. superseded: npm serves a newer version, which the site names. */
export type SiteCheck = 'current' | 'skipped' | 'superseded';

export interface ProtocolChange { from: number; to: number }

/** One row of `gh run list`: a workflow run, and the conclusion GitHub writes when it finishes. */
interface CiRun { databaseId: number; status: string; conclusion: string; url?: string }
interface PullRequest { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; url: string; body: string }

export class ReleaseError extends Error {}

/**
 * How long the deployed site may keep naming another version. The pages
 * workflow builds and deploys in about two minutes, and GitHub Pages serves
 * each page with `cache-control: max-age=600`, so a reader can get a copy up to
 * ten minutes old after the deploy. Fifteen minutes covers both with margin;
 * a site still stale after that has a deploy that failed or never ran.
 */
export const SITE_TIMEOUT_MS = 15 * 60_000;
const SITE_POLL_MS = 30_000;

/**
 * How long the read of a finished ci run may wait for GitHub to write its
 * conclusion. `gh monitor` exits on the check runs, and those turn green
 * before the workflow run records its own `conclusion`, so the read that
 * follows can hold `status: "completed"` with an empty conclusion (issue #353).
 */
export const CI_CONCLUSION_WAIT_MS = 30_000;
const CI_CONCLUSION_POLL_MS = 2_000;

/**
 * How long GitHub may take to list the release workflow's run after the tag
 * push. A run usually appears within seconds; one still missing after this
 * means the tagged commit has no workflow that takes the tag.
 */
export const RUN_TIMEOUT_MS = 3 * 60_000;
/**
 * How long npm may take to serve the version once the release workflow's run
 * passed. The trust on npmjs.com allows a stage and no direct publish, so a
 * green run leaves the version staged until the owner approves it, which can
 * take hours. A short read covers an approval already given; past it, the
 * release returns `awaiting-approval` and the next run goes on from npm.
 */
export const SERVE_TIMEOUT_MS = 2 * 60_000;

/** Where the account owner approves a staged version, since npm offers a passkey and no code. */
export const STAGED_PACKAGES_URL = 'https://www.npmjs.com/settings/elecnix/staged-packages';

/** The line printed when the release workflow staged the version and npm does not serve it yet. */
export function stagedNotice(version: string, run?: string): string {
  return `the ${RELEASE_WORKFLOW} run${run ? ` ${run}` : ''} passed and staged ${PACKAGE}@${version}, which npm serves once the account owner approves it at ${STAGED_PACKAGES_URL}. `
    + `npm offers this account a passkey rather than an authenticator app, so the approval never reaches a shell. Once npm serves it, run \`npm run release -- ${version}\` again for the tap, the pin and the site.`;
}

/** The error for a release workflow run that ended without publishing. */
export function redRunMessage(version: string, run: { databaseId: number; conclusion: string; url?: string }): string {
  const where = run.url ? ` (${run.url})` : '';
  if (run.conclusion === 'startup_failure') {
    return `GitHub never started the ${RELEASE_WORKFLOW} run ${run.databaseId} for v${version}${where}: it ended startup_failure with no jobs, and GitHub cannot re-run a run it never started. `
      + `Pushing the tag again starts no run either, because the tag is unchanged. Start a fresh run on the tag with \`gh workflow run ${RELEASE_WORKFLOW} -R ${REPO} --ref v${version}\`, then run \`npm run release -- ${version}\` again.`;
  }
  return `the ${RELEASE_WORKFLOW} run ${run.databaseId} for v${version} ended ${run.conclusion}${where}, so npm does not serve ${version}. Read its log. `
    + `A rerun is safe: the workflow passes a version npm already serves, and \`gh run rerun ${run.databaseId} -R ${REPO} --failed\` repeats the same commit. `
    + `Pushing the tag again starts no run, because the tag is unchanged. Once the run passes, run \`npm run release -- ${version}\` again for the tap, the pin and the site.`;
}

/** The error for a deployed site that never named the released version. */
export function staleSiteMessage(version: string, url: string, shown: string, minutes: number): string {
  return `${PACKAGE}@${version} is on npm, but the documentation site at ${url} still shows ${shown} after ${minutes} minutes, not ${version}. `
    + `Re-run the pages workflow with \`gh workflow run pages.yml -R ${REPO} --ref main\` and read its log, or run \`npm run site\` on origin/main and inspect _site/index.html. `
    + `Then run \`npm run release -- ${version}\` again. Pass --skip-site only on a machine that cannot reach the site.`;
}

/**
 * The error for a published version whose release commit sets no commit on
 * origin/main, so there is nothing to tag.
 */
export function untaggableMessage(version: string): string {
  return `no commit on origin/main sets package.json to ${version}, so v${version} has no release commit to point at and no tag was pushed. `
    + 'Check that the release merged, then run the release again.';
}

/** The error for a tag of this release's name that points at another commit. */
export function tagElsewhereMessage(version: string, where: string, found: string, commit: string): string {
  return `${where} already tags ${found.slice(0, 7)} as v${version}, but the release commit is ${commit.slice(0, 7)}. `
    + 'Nothing moved: a tag is never rewritten, because whatever pinned it would keep the old tree. '
    + `Delete it (\`git push origin :refs/tags/v${version}\`, and \`git tag -d v${version}\` here) once you know why it exists, then run the release again. The formula stays where it is until the tag is out.`;
}

/** The error for a tag push that failed, which leaves the formula for the rerun. */
export function tagPushMessage(version: string, detail: string): string {
  return `pushing v${version} failed${detail ? `: ${detail}` : ''}. The formula stays where it is, so a rerun pushes the tag again and then bumps the formula, rather than leaving one of the two undone.`;
}

/**
 * Where a `git ls-remote --tags` listing says `ref` points: the commit an
 * annotated tag peels to, when the listing carries that line, and otherwise
 * the object the tag names. Another tag's lines decide nothing.
 */
export function listedTag(out: string, ref: string): string | undefined {
  let sha: string | undefined;
  for (const line of out.split('\n').filter(Boolean)) {
    const [found, listed] = line.split('\t');
    if (listed === `${ref}^{}`) return found;
    if (listed === ref) sha = found;
  }
  return sha;
}

export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

/** Point the formula at a new tarball. The url and sha256 lines are the only ones a release changes. */
/** The Claude Code plugin manifest, which declares the same version as package.json. */
const PLUGIN_MANIFEST = '.claude-plugin/plugin.json';

/** The plugin manifest with its version set to `version`, and every other field kept. */
export function bumpPluginManifest(text: string, version: string): string {
  const manifest = JSON.parse(text) as Record<string, unknown>;
  if (typeof manifest['version'] !== 'string') throw new ReleaseError(`${PLUGIN_MANIFEST} declares no version`);
  return `${JSON.stringify({ ...manifest, version }, null, 2)}\n`;
}

export function bumpFormula(text: string, url: string, sha256: string): string {
  const urlLine = /^(\s*)url "https:\/\/registry\.npmjs\.org\/[^"]+"$/m;
  const shaLine = /^(\s*)sha256 "[0-9a-f]{64}"$/m;
  if (!urlLine.test(text) || !shaLine.test(text)) {
    throw new ReleaseError(`${FORMULA} has no npm url line or no sha256 line to replace`);
  }
  return text.replace(urlLine, `$1url "${url}"`).replace(shaLine, `$1sha256 "${sha256}"`);
}

export function protocolOf(source: string): number | undefined {
  const match = /DAEMON_PROTOCOL\s*=\s*(\d+)/.exec(source);
  return match?.[1] ? Number(match[1]) : undefined;
}

/** The line printed before the tag push, which publishes, when the daemon protocol moves. */
export function publishNotice(change: ProtocolChange): string {
  return `The daemon protocol moves from ${change.from} to ${change.to}, and the tag this run pushes stages it on npm. Before you approve it, follow the protocol-change steps in docs/releasing.md#a-release-that-changes-the-daemon-protocol.`;
}

/** The line printed once the version is on npm. */
export function installNotice(version: string, formula: string): string {
  return `${PACKAGE}@${version} is on npm, and ${formula}. Install it on each machine with the steps in docs/upgrading.md#what-you-run-on-each-machine.`;
}

/** The error for a release whose draft GitHub release is missing, published, untitled, or empty. */
export function missingDraftMessage(version: string, detail: string): string {
  const tag = releaseTag(version);
  return `the draft GitHub release ${tag} is not ready: ${detail}. `
    + `Write this version's release notes in a draft titled ${tag}, then run \`npm run release -- ${version}\` again. `
    + `For example: \`gh release create ${tag} -R ${REPO} --draft --title ${tag} --notes-file <file>\`. `
    + 'Nothing was pushed or published.';
}

/** The error for a release commit whose reviewed release pull request body cannot be read. */
export function missingReleaseBodyMessage(version: string): string {
  return `no pull request on release/${version} carries the reviewed body for ${releaseTag(version)}, so the release cannot check every change against it. `
    + `A release whose version is already on main still needs its merged release pull request, with the body the draft release held. `
    + 'Nothing was pushed or published.';
}

/** The error for a release with merged pull requests that the draft body does not link. */
export function unrecordedMessage(version: string, previous: string, missing: readonly MergedPr[]): string {
  return [
    `${missing.length === 1 ? 'One pull request' : `${missing.length} pull requests`} merged since ${previous} ${missing.length === 1 ? 'is' : 'are'} not linked in the draft GitHub release ${releaseTag(version)}, and no entry under ${version} in src/daemon/features.ts names ${missing.length === 1 ? 'it' : 'them'}:`,
    '',
    ...missing.flatMap((pr) => [`  #${pr.number} ${pr.title}`, `    https://github.com/${REPO}/pull/${pr.number}`]),
    '',
    `Link each pull request in the draft release body by its full URL, through \`gh release edit ${releaseTag(version)} -R ${REPO} --notes-file <file>\`. `
      + `A wire change can instead name its pull request in the \`prs\` of the tool, request, notice or argument it added. `
      + `A pull request that changes nothing a person would read about, such as a test, a typo or a dependency bump, takes the \`${NO_ENTRY_LABEL}\` label instead (\`gh pr edit <number> -R ${REPO} --add-label '${NO_ENTRY_LABEL}'\`). `
      + `Then run \`npm run release -- ${version}\` again. Nothing was pushed or published.`,
  ].join('\n');
}

/**
 * The error for pull requests the release commit carries beyond what the
 * reviewed release body links, after the gates have run.
 */
export function lateMessage(version: string, commit: string, missing: readonly MergedPr[]): string {
  return [
    `${missing.length === 1 ? 'One pull request' : `${missing.length} pull requests`} merged while the release pull request was open, so the release commit ${commit.slice(0, 7)} carries ${missing.length === 1 ? 'it' : 'them'} into ${version}, and the body that release publishes does not link ${missing.length === 1 ? 'it' : 'them'}:`,
    '',
    ...missing.flatMap((pr) => [`  #${pr.number} ${pr.title}`, `    https://github.com/${REPO}/pull/${pr.number}`]),
    '',
    `Link each one in both the draft GitHub release ${releaseTag(version)} and the release pull request body, so the bodies stay equal and the review covers what publishes. `
      + `A wire change can instead name its pull request in the \`prs\` of the tool, request, notice or argument it added. `
      + `A pull request that changes nothing a person would read about takes the \`${NO_ENTRY_LABEL}\` label instead (\`gh pr edit <number> -R ${REPO} --add-label '${NO_ENTRY_LABEL}'\`). `
      + `Then run \`npm run release -- ${version}\` again. Nothing was pushed or published.`,
  ].join('\n');
}

/**
 * The feature table of the tree being released, which can be newer than the
 * checkout running this script.
 */
async function treeFeatures(tree: string, head: string): Promise<readonly Feature[]> {
  const file = path.join(tree, 'src/daemon/features.ts');
  // One worktree holds the release branch, then main: the commit keys the module cache.
  const loaded = (await import(`${pathToFileURL(file).href}?commit=${head}`)) as { FEATURES?: readonly Feature[] };
  if (!Array.isArray(loaded.FEATURES)) throw new ReleaseError(`${file} exports no FEATURES, so the release pull request cannot list what ${tree} adds`);
  return loaded.FEATURES;
}

export async function release(options: ReleaseOptions, deps: ReleaseDeps): Promise<Outcome> {
  refuseRuntime(deps, options.version);
  return new Release(options, deps).run();
}

/**
 * Stop before the version is read when this machine cannot run the release: a
 * Node that cannot strip types, or a PATH with no gh. Both refusals name the
 * command that works and say that nothing was changed. They run before any
 * npm, git or gh call, so a machine with both problems hears about them rather
 * than about a missing pull request or a version npm does not serve (issue
 * #585). `scripts/release-check.js` checks the same two things before it
 * imports this file, because a Node that cannot strip types never gets this far.
 */
function refuseRuntime(deps: ReleaseDeps, version: string): void {
  const target = VERSION.test(version) ? version : '<version>';
  const refusals = [
    typescriptRefusal({ node: deps.runtime.version, typescript: deps.runtime.typescript, home: deps.home, target }),
    ghRefusal({ gh: deps.onPath('gh'), home: deps.home, target }),
  ].filter((refusal): refusal is string => refusal !== undefined);
  if (refusals.length > 0) throw new ReleaseError(refusals.join('\n'));
}

class Release {
  private readonly version: string;
  private readonly branch: string;
  private readonly pollMs: number;
  private readonly runTimeoutMs: number;
  private readonly serveTimeoutMs: number;
  private readonly sitePollMs: number;
  private readonly siteTimeoutMs: number;
  private readonly options: ReleaseOptions;
  private readonly deps: ReleaseDeps;

  constructor(options: ReleaseOptions, deps: ReleaseDeps) {
    this.options = options;
    this.deps = deps;
    if (!VERSION.test(options.version)) throw new ReleaseError(`version must look like 1.2.3, not ${JSON.stringify(options.version)}`);
    this.version = options.version;
    this.branch = `release/${options.version}`;
    this.pollMs = options.pollMs ?? 15_000;
    this.runTimeoutMs = options.runTimeoutMs ?? RUN_TIMEOUT_MS;
    this.serveTimeoutMs = options.serveTimeoutMs ?? SERVE_TIMEOUT_MS;
    this.sitePollMs = options.sitePollMs ?? SITE_POLL_MS;
    this.siteTimeoutMs = options.siteTimeoutMs ?? SITE_TIMEOUT_MS;
  }

  async run(): Promise<Outcome> {
    if (await this.isPublished()) return this.afterPublish();

    const latest = await this.latest();
    if (latest && compareVersions(this.version, latest) <= 0) {
      throw new ReleaseError(`${this.version} is not newer than ${latest}, the version npm serves as latest`);
    }

    const top = (await this.must('git', ['rev-parse', '--show-toplevel'], { cwd: this.deps.cwd })).trim();
    await this.must('git', ['fetch', '--quiet', 'origin'], { cwd: top });

    let commit = await this.releaseCommit(top);
    if (!commit) {
      const pr = await this.findPr(REPO, this.branch);
      if (pr?.state === 'CLOSED') {
        throw new ReleaseError(`${pr.url} was closed without a merge. Reopen it, or delete ${this.branch} on origin, then run again.`);
      }
      if (pr?.state === 'OPEN') {
        this.deps.log(`resuming ${pr.url}`);
        await this.mergeWhenGreen(REPO, pr);
      } else if (!pr) {
        await this.openReleasePr(top, latest);
      }
      await this.must('git', ['fetch', '--quiet', 'origin'], { cwd: top });
      commit = await this.releaseCommit(top);
      if (!commit) throw new ReleaseError(`origin/main has no commit that sets the version to ${this.version}, although the pull request merged`);
    }

    await this.refuseLateUnrecorded(top, commit, latest);
    const tree = await this.worktree(top, commit);
    await this.must('npm', ['ci'], { cwd: tree, inherit: true });
    const manifest = JSON.parse(await readFile(path.join(tree, 'package.json'), 'utf8')) as { version?: string };
    if (manifest.version !== this.version) throw new ReleaseError(`${commit} declares ${manifest.version}, not ${this.version}`);
    const change = await this.protocolChange(tree, latest);
    await this.verifyInstall(tree, latest);
    // The tag is what publishes, so a protocol change is told before it goes out.
    if (change) this.deps.log(publishNotice(change));
    const tag = await this.tagRelease();
    const run = await this.awaitPublishRun(tag.commit);
    const publishRun = run.url ? { publishRun: run.url } : {};
    if (await this.awaitServed()) return { ...(await this.afterPublish(tag)), ...publishRun };
    // The trust allows a stage and no direct publish: the owner approves it, and the next run goes on from npm.
    this.deps.log(stagedNotice(this.version, run.url));
    return { state: 'awaiting-approval', tag: tag.tag, tagged: tag.tagged, approveUrl: STAGED_PACKAGES_URL, ...publishRun, ...(change ? { protocolChange: change } : {}) };
  }

  // --- npm ---------------------------------------------------------------

  private async isPublished(): Promise<boolean> {
    const result = await this.deps.run('npm', ['view', `${PACKAGE}@${this.version}`, 'version']);
    // npm answers a version it has never seen with E404. Anything else is a failure to ask.
    if (result.code !== 0 && !result.stderr.includes('E404')) throw new ReleaseError(`npm view failed:\n${result.stderr.trim()}`);
    return result.code === 0 && result.stdout.trim() === this.version;
  }

  private async latest(): Promise<string | undefined> {
    const result = await this.deps.run('npm', ['view', PACKAGE, 'dist-tags.latest']);
    return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : undefined;
  }

  /**
   * The release workflow's run for the tagged commit, once it ends green. The
   * run can take a few seconds to appear after the push, so the listing is
   * read again within `runTimeoutMs`. A run in progress is watched with
   * `gh monitor --run-id`, never a loop of reads. A run that ends any other
   * way stops the release with its URL and the rerun that repeats it.
   */
  private async awaitPublishRun(commit: string): Promise<CiRun> {
    const read = async () => JSON.parse(await this.must('gh', ['run', 'list', '-R', REPO, '--workflow', RELEASE_WORKFLOW, '--commit', commit, '--json', 'databaseId,status,conclusion,url', '--limit', '1'])) as CiRun[];
    let run = (await read())[0];
    for (let waited = 0; !run; waited += this.pollMs) {
      if (waited >= this.runTimeoutMs) {
        throw new ReleaseError(`v${this.version} is on origin at ${commit.slice(0, 7)}, but GitHub lists no ${RELEASE_WORKFLOW} run for v${this.version} after ${Math.round(waited / 1000)} s. `
          + `Check that .github/workflows/${RELEASE_WORKFLOW} exists at that commit and takes the tag, then start it with \`gh workflow run ${RELEASE_WORKFLOW} -R ${REPO} --ref v${this.version}\` and run the release again.`);
      }
      this.deps.log(`no ${RELEASE_WORKFLOW} run for v${this.version} yet; reading again in ${Math.round(this.pollMs / 1000)} s`);
      await this.deps.sleep(this.pollMs);
      run = (await read())[0];
    }
    if (run.status !== 'completed' || !run.conclusion) {
      if (run.status !== 'completed') {
        this.deps.log(`waiting for the ${RELEASE_WORKFLOW} run ${run.databaseId}${run.url ? ` (${run.url})` : ''}, which publishes v${this.version}`);
        // The run's own row decides, so the watch's exit status only goes to the log.
        const watched = await this.deps.run('gh', ['monitor', '-R', REPO, '--run-id', String(run.databaseId)]);
        if (watched.code !== 0) this.deps.log(`gh monitor --run-id ${run.databaseId} exited ${watched.code}; reading the run's conclusion`);
      }
      run = await this.ciConclusion(read, run, `the ${RELEASE_WORKFLOW} run ${run.databaseId} for v${this.version}`);
    }
    if (run.conclusion !== 'success') throw new ReleaseError(redRunMessage(this.version, run));
    this.deps.log(`the ${RELEASE_WORKFLOW} run ${run.databaseId} for v${this.version} passed`);
    return run;
  }

  /**
   * Whether npm serves the version the green run staged, read for
   * `serveTimeoutMs`. It does once the owner approved the stage, and until
   * then the version waits on npmjs.com, which is no failure.
   */
  private async awaitServed(): Promise<boolean> {
    for (let waited = 0; ; waited += this.pollMs) {
      if (await this.isPublished()) return true;
      if (waited >= this.serveTimeoutMs) return false;
      this.deps.log(`npm does not serve ${this.version} yet; reading it again in ${Math.round(this.pollMs / 1000)} s`);
      await this.deps.sleep(this.pollMs);
    }
  }

  private async protocolChange(tree: string, latest: string | undefined): Promise<ProtocolChange | undefined> {
    const to = protocolOf(await readFile(path.join(tree, 'src/daemon/protocol.ts'), 'utf8'));
    if (!latest || to === undefined) return undefined;
    const from = protocolOf(await this.publishedProtocol(tree, latest));
    return from !== undefined && from !== to ? { from, to } : undefined;
  }

  /**
   * The daemon protocol in the published package. A modern tarball records the
   * commit it was built from in `dist/build.json`, and the source at that commit
   * is authoritative. An older tarball carries the bundled protocol module.
   */
  private async publishedProtocol(tree: string, version: string): Promise<string> {
    const build = await this.publishedFile(version, 'package/dist/build.json');
    if (build.code === 0) {
      let commit: string | undefined;
      try {
        const metadata = JSON.parse(build.stdout) as { commit?: unknown };
        if (typeof metadata.commit === 'string' && /^[0-9a-f]{40}$/.test(metadata.commit)) commit = metadata.commit;
      } catch {}
      if (commit) {
        const present = await this.deps.run('git', ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], { cwd: tree });
        if (present.code !== 0) await this.must('git', ['fetch', '--quiet', 'origin', commit], { cwd: tree });
        return await this.must('git', ['show', `${commit}:src/daemon/protocol.ts`], { cwd: tree });
      }
    }
    const legacy = await this.publishedFile(version, 'package/dist/daemon/protocol.js');
    if (legacy.code === 0) return legacy.stdout;
    throw new ReleaseError(`${PACKAGE}@${version} has neither package/dist/build.json with a build commit nor package/dist/daemon/protocol.js, so the release cannot read the published daemon protocol.`);
  }

  private async publishedFile(version: string, member: string): Promise<RunResult> {
    const url = (await this.must('npm', ['view', `${PACKAGE}@${version}`, 'dist.tarball'])).trim();
    const dir = await mkdtemp(path.join(tmpdir(), 'bellwether-release-'));
    try {
      const file = path.join(dir, 'package.tgz');
      await writeFile(file, await this.deps.fetchBytes(url));
      return await this.deps.run('tar', ['-xzOf', file, member]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Install the tarball this release would publish, the way a user installs it,
   * before the tag goes out: into an empty global prefix, and over the version npm
   * serves as latest. Each install goes into a throwaway prefix, never the
   * machine's own global tree. A global install from a git URL fails with npm
   * 9 and 11 (#57); this proves the artifact itself installs both ways, and a
   * second run repeats the check.
   */
  private async verifyInstall(tree: string, latest: string | undefined): Promise<void> {
    const dir = await mkdtemp(path.join(tmpdir(), 'bellwether-install-'));
    try {
      const packed = JSON.parse(await this.must('npm', ['pack', '--json', '--pack-destination', dir], { cwd: tree })) as Array<{ filename?: string }>;
      const filename = packed[0]?.filename;
      if (!filename) throw new ReleaseError('npm pack printed no tarball, so the install could not be checked');
      const tarball = path.join(dir, filename);
      const cases: Array<{ name: string; prefix: string; before?: string }> = [{ name: 'into an empty global prefix', prefix: path.join(dir, 'empty') }];
      if (latest) cases.push({ name: `over ${latest} already installed`, prefix: path.join(dir, 'over'), before: `${PACKAGE}@${latest}` });
      for (const step of cases) {
        if (step.before) await this.install(step.prefix, step.before, `the install of ${step.before} that the check ${step.name} starts from`);
        await this.install(step.prefix, tarball, `the release tarball, installed ${step.name}`);
        const bin = path.join(step.prefix, 'bin', 'bellwether');
        // The version comes first, then the commit the install was built from.
        const printed = (await this.must(bin, ['--version'])).trim().split(/\s+/)[0] ?? '';
        if (printed !== this.version) throw new ReleaseError(`the release tarball, installed ${step.name}, prints ${printed || 'nothing'}, not ${this.version}, for bellwether --version`);
        if (!(await this.must(bin, ['help'])).includes('relay-bridge')) throw new ReleaseError(`the release tarball, installed ${step.name}, has no relay-bridge in bellwether help`);
        this.deps.log(`the release tarball installs ${step.name}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async install(prefix: string, spec: string, what: string): Promise<void> {
    const result = await this.deps.run('npm', ['install', '--global', '--prefix', prefix, '--no-audit', '--no-fund', spec]);
    if (result.code === 0) return;
    const lines = (result.stderr || result.stdout).split('\n').map((line) => line.trim()).filter(Boolean);
    const errors = lines.filter((line) => /^npm (ERR!|error) /.test(line) && !/(A complete log|_logs\/|^npm (ERR!|error) *$)/.test(line));
    const why = (errors.find((line) => /: /.test(line) && !/ (code|syscall|errno|path|dest) /.test(line)) ?? errors[0] ?? lines.at(-1) ?? 'no output').replace(/^npm (ERR!|error) /, '');
    throw new ReleaseError(`${what} failed: npm exited with ${result.code}: ${why}. Nothing was published.`);
  }

  // --- git and the release pull request ----------------------------------

  /** The commit on origin/main that set package.json to this version. */
  private async releaseCommit(top: string): Promise<string | undefined> {
    const current = await this.deps.run('git', ['show', 'origin/main:package.json'], { cwd: top });
    if (current.code !== 0) return undefined;
    const declared = (JSON.parse(current.stdout) as { version?: string }).version;
    if (declared !== this.version) return undefined;
    const sha = await this.must('git', ['log', '-1', '--format=%H', `-S"version": "${this.version}"`, 'origin/main', '--', 'package.json'], { cwd: top });
    return sha.trim() || undefined;
  }

  private worktreePath(top: string): string {
    return path.join(path.dirname(top), `release-${this.version}`);
  }

  /** A clean worktree beside this one, at `commit`, or on the release branch when no commit is given. */
  private async worktree(top: string, commit?: string): Promise<string> {
    const tree = this.worktreePath(top);
    if (existsSync(tree)) {
      await this.refuseDirty(tree);
      if (commit) {
        await this.must('git', ['checkout', '--quiet', '--detach', commit], { cwd: tree });
        return tree;
      }
      // A run that stopped before it pushed left this worktree at the commit it
      // started from, and every later run would gate that older tree while
      // releasing the current main. Nothing of this branch is on origin yet, or
      // the caller would have named a commit, so bringing it up loses nothing.
      await this.must('git', ['fetch', '--quiet', 'origin'], { cwd: tree });
      await this.must('git', ['reset', '--quiet', '--hard', 'origin/main'], { cwd: tree });
      return tree;
    }
    if (commit) {
      await this.must('git', ['worktree', 'add', '--detach', tree, commit], { cwd: top });
    } else {
      const local = await this.deps.run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${this.branch}`], { cwd: top });
      const args = local.code === 0 ? [tree, this.branch] : ['-b', this.branch, tree, 'origin/main'];
      await this.must('git', ['worktree', 'add', ...args], { cwd: top });
    }
    return tree;
  }

  /**
   * Check, before the long gates, that the prose gate in the test tier can
   * run: Vale is installed, and the styles .vale.ini applies are in the
   * vendored copy under .github/vale/styles. The 0.1.6 release found neither
   * out until after its whole test run (issue #134). Nothing is downloaded:
   * the rules are committed, and .vale.ini declares no package (issue #543).
   */
  private async checkStyles(tree: string): Promise<void> {
    const vale = await this.deps.run('vale', ['--version'], { cwd: tree });
    if (vale.code !== 0) throw new ReleaseError(`vale did not run in ${tree} (${(vale.stderr || vale.stdout).trim()}). Install Vale 3.20.0, the version CI pins, then run the release again.`);
    const result = await this.deps.run('bash', ['scripts/check-vale-styles.sh'], { cwd: tree });
    if (result.code === 0) return;
    const detail = (result.stderr || result.stdout).trim();
    throw new ReleaseError(`The vendored Vale styles are incomplete in ${tree}, exit ${result.code}${detail ? `:\n${detail}` : ''}\nThe prose gate needs them. Restore .github/vale/styles from git, then run the release again.`);
  }

  private async refuseDirty(dir: string): Promise<void> {
    const status = await this.must('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: dir });
    if (status.trim()) throw new ReleaseError(`${dir} has uncommitted changes:\n${status.trimEnd()}\nCommit or discard them, then run again.`);
  }

  private async refuseRedMain(top: string): Promise<void> {
    const sha = (await this.must('git', ['rev-parse', 'origin/main'], { cwd: top })).trim();
    const read = async () => JSON.parse(await this.must('gh', ['run', 'list', '-R', REPO, '--workflow', 'ci.yml', '--commit', sha, '--json', 'databaseId,status,conclusion', '--limit', '1'])) as CiRun[];
    let run = (await read())[0];
    if (!run) throw new ReleaseError(`origin/main (${sha.slice(0, 7)}) has no ci run, so its build is unknown`);
    if (run.status !== 'completed' || !run.conclusion) {
      if (run.status !== 'completed') {
        this.deps.log(`waiting for ci run ${run.databaseId} on origin/main`);
        await this.must('gh', ['monitor', '-R', REPO, '--run-id', String(run.databaseId)]);
      }
      run = await this.ciConclusion(read, run, `ci run ${run.databaseId} on origin/main`);
    }
    if (run.conclusion === 'startup_failure') {
      throw new ReleaseError(`GitHub never started ci run ${run.databaseId} on origin/main (${sha.slice(0, 7)}): it ended startup_failure with no jobs, and GitHub cannot re-run a run it never started. Start a fresh run on the same commit with \`gh workflow run ci.yml -R ${REPO} --ref main\`, wait for it to pass, then run the release again.`);
    }
    if (run.conclusion !== 'success') {
      throw new ReleaseError(`ci on origin/main (${sha.slice(0, 7)}) ended ${run.conclusion}. Fix main before a release.`);
    }
  }

  /**
   * The run's own row once GitHub has written its conclusion, read again for
   * up to `CI_CONCLUSION_WAIT_MS`. A concluded run whose conclusion is still an
   * empty string is a verdict GitHub has not written yet, never a red build, so
   * the bounded wait turns a second release run into no run at all.
   */
  private async ciConclusion(read: () => Promise<CiRun[]>, first: CiRun, what: string): Promise<CiRun> {
    for (let waited = 0; ; waited += CI_CONCLUSION_POLL_MS) {
      const run = (await read()).find((each) => each.databaseId === first.databaseId) ?? first;
      if (run.status === 'completed' && run.conclusion) return run;
      if (waited >= CI_CONCLUSION_WAIT_MS) {
        throw new ReleaseError(`${what}: the run's conclusion was still empty after ${Math.round(CI_CONCLUSION_WAIT_MS / 1000)} s, and GitHub last reported status ${run.status || 'nothing'}. Its build is unknown, so run the release again once GitHub has written the conclusion.`);
      }
      await this.deps.sleep(CI_CONCLUSION_POLL_MS);
    }
  }

  /** The draft release that holds this version's notes, read before any record or push. */
  private async releaseDraft(): Promise<DraftRelease> {
    const tag = releaseTag(this.version);
    const result = await this.deps.run('gh', ['release', 'view', tag, '-R', REPO, '--json', RELEASE_FIELDS]);
    if (result.code !== 0) {
      throw new ReleaseError(missingDraftMessage(this.version, (result.stderr || result.stdout).trim() || `gh release view exited ${result.code}`));
    }
    try {
      return requireDraftRelease(result.stdout, this.version);
    } catch (error) {
      throw new ReleaseError(missingDraftMessage(this.version, (error as Error).message));
    }
  }

  /** Refuse a second release pull request, because the reviewed body belongs to one version at a time. */
  private async refuseOpenReleasePr(): Promise<void> {
    const open = JSON.parse(await this.must('gh', ['pr', 'list', '-R', REPO, '--state', 'open', '--json', 'number,url,headRefName', '--limit', '100'])) as Array<{ headRefName?: string; url?: string }>;
    const other = open.find((pr) => (pr.headRefName ?? '').startsWith('release/') && pr.headRefName !== this.branch);
    if (other) throw new ReleaseError(`${other.url} is already an open release pull request. Merge or close it before opening ${this.branch}, so only one reviewed release body waits at a time.`);
  }

  private async openReleasePr(top: string, latest: string | undefined): Promise<void> {
    const draft = await this.releaseDraft();
    await this.refuseOpenReleasePr();
    await this.refuseDirty(this.deps.cwd);
    await this.refuseRedMain(top);
    const tree = await this.worktree(top);
    await this.must('npm', ['ci'], { cwd: tree, inherit: true });
    const features = await this.treeFeatures(tree);
    await this.refuseUnrecorded(tree, latest, features, draft.body);
    await this.checkStyles(tree);
    for (const args of [['run', 'typecheck'], ['test'], ['run', 'doctor']]) {
      await this.must('npm', args, { cwd: tree, inherit: true });
    }
    const manifest = JSON.parse(await readFile(path.join(tree, 'package.json'), 'utf8')) as { version?: string };
    if (manifest.version !== this.version) {
      await this.must('npm', ['version', this.version, '--no-git-tag-version'], { cwd: tree });
      const plugin = path.join(tree, PLUGIN_MANIFEST);
      await writeFile(plugin, bumpPluginManifest(await readFile(plugin, 'utf8'), this.version));
      await this.must('git', ['commit', '--quiet', '-m', `release: ${this.version}`, '--', 'package.json', 'package-lock.json', PLUGIN_MANIFEST], { cwd: tree });
    }
    await this.must('git', ['push', '--quiet', '-u', 'origin', `HEAD:refs/heads/${this.branch}`], { cwd: tree });
    const body = await this.tempFile('pr-body.md', draft.body);
    try {
      const url = (await this.must('gh', ['pr', 'create', '-R', REPO, '--base', 'main', '--head', this.branch, '--title', `release: ${this.version}`, '--body-file', body.file])).trim();
      this.deps.log(`opened ${url}`);
      const pr = await this.findPr(REPO, this.branch);
      if (!pr) throw new ReleaseError(`gh opened ${url}, but no pull request lists ${this.branch} as its head`);
      await this.mergeWhenGreen(REPO, pr);
    } finally {
      await body.remove();
    }
  }

  /** The feature table of the tree being released, which can be newer than the checkout running this script. */
  private async treeFeatures(tree: string): Promise<readonly Feature[]> {
    const head = (await this.must('git', ['rev-parse', 'HEAD'], { cwd: tree })).trim();
    return treeFeatures(tree, head);
  }

  /**
   * Stop before the gates when a pull request merged since `previous` has no
   * link in the draft release body and no FEATURES entry under this version.
   */
  private async refuseUnrecorded(tree: string, previous: string | undefined, features: readonly Feature[], body: string): Promise<void> {
    if (!previous) {
      this.deps.log('npm serves no earlier release, so no merged pull request is checked against the draft release body');
      return;
    }
    const base = await this.releaseBase(tree, previous);
    const merged = await this.mergedBetween(tree, base, 'HEAD');
    const missing = unrecorded(this.version, merged, features, body);
    if (missing.length > 0) throw new ReleaseError(unrecordedMessage(this.version, previous, missing));
    this.deps.log(`each of the ${merged.length} pull requests merged since ${previous} is linked in the draft release body or named by ${this.version} in src/daemon/features.ts, or carries ${NO_ENTRY_LABEL}`);
  }

  /**
   * Stop before the tag when the release commit carries a pull request that
   * the reviewed release body does not link. The check before the gates read
   * main as it stood then. GitHub squash-merges the release pull request onto
   * main as it stands at the merge, so a pull request that merged during the
   * gates ships in this version without that check (issue #211). This reads
   * the body of the release pull request, which is the text the release
   * workflow publishes, and the feature table on origin/main.
   */
  private async refuseLateUnrecorded(top: string, commit: string, previous: string | undefined): Promise<void> {
    if (!previous) return;
    const pr = await this.findPr(REPO, this.branch);
    if (!pr?.body.trim()) throw new ReleaseError(missingReleaseBodyMessage(this.version));
    const main = (await this.must('git', ['rev-parse', 'origin/main'], { cwd: top })).trim();
    const tree = await this.worktree(top, main);
    const features = await this.treeFeatures(tree);
    const base = await this.releaseBase(tree, previous);
    const merged = await this.mergedBetween(tree, base, `${commit}^`);
    const missing = unrecorded(this.version, merged, features, pr.body);
    if (missing.length > 0) throw new ReleaseError(lateMessage(this.version, commit, missing));
    this.deps.log(`each of the ${merged.length} pull requests in the release commit ${commit.slice(0, 7)} is linked in ${pr.url} or named by ${this.version} in src/daemon/features.ts, or carries ${NO_ENTRY_LABEL}`);
  }

  /** The commit in the tree's history that set package.json to `previous`. */
  private async releaseBase(tree: string, previous: string): Promise<string> {
    // The oldest commit whose diff changes the count of the string is the one that set it.
    const shas = (await this.must('git', ['log', '--format=%H', `-S"version": "${previous}"`, 'HEAD', '--', 'package.json'], { cwd: tree })).trim().split('\n').filter(Boolean);
    const base = shas.at(-1);
    if (!base) throw new ReleaseError(`no commit in ${tree} sets package.json to ${previous}, so the pull requests merged since it cannot be listed`);
    return base;
  }

  /**
   * The pull requests merged after `base`, up to `head`. Main takes squash
   * merges, so each first-parent subject ends with its pull request's number;
   * a commit without one is logged and skipped, because no label or entry
   * could name it.
   */
  private async mergedBetween(tree: string, base: string, head: string): Promise<MergedPr[]> {
    // A squash subject ends with the pull request's number, unless the person
    // who wrote it put the issue's number there instead. Commit 0091af5 ends
    // with (#318), the issue it fixed, and its pull request is #364, so the
    // script keeps the commit's own record as the fallback.
    const lines = (await this.must('git', ['log', '--first-parent', '--format=%H%x09%s', `${base}..${head}`], { cwd: tree })).split('\n').filter(Boolean).reverse();
    const merged: MergedPr[] = [];
    for (const line of lines) {
      const split = line.indexOf('\t');
      const commit = line.slice(0, split);
      const subject = line.slice(split + 1);
      const number = /\(#(\d+)\)$/.exec(subject)?.[1];
      if (!number) {
        this.deps.log(`no pull request number ends "${subject}", so the check skips it`);
        continue;
      }
      merged.push(await this.pullRequestOf(commit, Number(number), subject));
    }
    return merged;
  }

  /**
   * The pull request a merged commit came from: the number its subject ends
   * with, or, when that names no pull request here, the one GitHub records for
   * the commit. A subject that ends with an issue's number is a mistake a
   * person made before the merge, and it must not stop a release.
   */
  private async pullRequestOf(commit: string, number: number, subject: string): Promise<MergedPr> {
    const view = await this.deps.run('gh', ['pr', 'view', String(number), '-R', REPO, '--json', 'number,title,labels']);
    if (view.code === 0) {
      const pr = JSON.parse(view.stdout) as { number: number; title: string; labels: Array<{ name: string }> };
      return { number: pr.number, title: pr.title, labels: pr.labels.map((label) => label.name) };
    }
    const found = JSON.parse(await this.must('gh', ['api', `repos/${REPO}/commits/${commit}/pulls`, '--jq', 'map({number: .number, title: .title, labels: [.labels[].name]})'])) as Array<{ number: number; title: string; labels: string[] }>;
    const pr = found.find((entry) => entry.number === number) ?? found[0];
    if (!pr) throw new ReleaseError(`the subject of commit ${commit.slice(0, 7)} ends with #${number}, which is no pull request here ("${subject}"), and GitHub records no pull request for that commit`);
    this.deps.log(`commit ${commit.slice(0, 7)} ends with #${number}, which is no pull request here; the commit's own record names #${pr.number}`);
    return { number: pr.number, title: pr.title, labels: pr.labels };
  }

  private async findPr(repo: string, head: string): Promise<PullRequest | undefined> {
    const out = await this.must('gh', ['pr', 'list', '-R', repo, '--head', head, '--state', 'all', '--json', 'number,state,url,body', '--limit', '5']);
    const prs = JSON.parse(out) as PullRequest[];
    return prs.find((pr) => pr.state === 'OPEN') ?? prs.find((pr) => pr.state === 'MERGED') ?? prs[0];
  }

  /**
   * Squash-merge a pull request once its CI is green. The state it is in now is
   * read first with `gh monitor --once`, because a watch with `--until` counts
   * only what changes after its first poll: a pull request that was already
   * green when the watch began never fires `ci-all-green`, and the release sat
   * an hour on #647 that way before failing. Only a pull request still waiting
   * on CI is watched.
   */
  private async mergeWhenGreen(repo: string, pr: PullRequest): Promise<void> {
    if (pr.state === 'MERGED') return;
    const now = verdictOf(await this.must('gh', ['monitor', String(pr.number), '-R', repo, '--once']));
    // A pull request whose repository runs no checks has no verdict to reach:
    // gh monitor reports none, so a watch would wait out its hour. The pin pull
    // request in elecnix/claude-plugins has no CI, and the 0.1.28 run stalled on
    // it that way. An empty rollup means nothing to wait for only when nothing
    // blocks the merge: a pull request opened seconds ago also shows none, and
    // merging then is refused, as the 0.1.29 run found.
    let settled = now;
    if (!settled) {
      const reading = await this.checks(repo, pr.number);
      if (reading.count === 0 && reading.state === 'CLEAN') settled = 'ci-all-green';
    }
    const verdict = settled ?? verdictOf(await this.must('gh', ['monitor', String(pr.number), '-R', repo, '--until', 'ci-all-green,new-failing-checks,merged,closed', '--interval', '30', '--timeout', '3600']));
    if (verdict === 'merged') return;
    if (verdict === 'ci-all-green') {
      // Run outside any checkout, so --delete-branch removes the remote branch only.
      await this.must('gh', ['pr', 'merge', String(pr.number), '-R', repo, '--squash', '--delete-branch'], { cwd: tmpdir() });
      this.deps.log(`merged ${pr.url}`);
      return;
    }
    if (verdict === 'new-failing-checks') throw new ReleaseError(`${pr.url} has failing checks. Fix them, then run again.`);
    throw new ReleaseError(`${pr.url} ended ${verdict ?? 'without a CI verdict within an hour'}. Run again once it is settled.`);
  }

  /** How many checks the pull request's head carries, and whether anything blocks its merge. */
  private async checks(repo: string, number: number): Promise<{ count: number; state: string }> {
    const out = await this.must('gh', ['pr', 'view', String(number), '-R', repo, '--json', 'statusCheckRollup,mergeStateStatus', '--jq', '{count: ([.statusCheckRollup[]?] | length), state: .mergeStateStatus}']);
    return JSON.parse(out) as { count: number; state: string };
  }

  // --- the Homebrew tap --------------------------------------------------

  /** The steps after npm serves the version, from the tag this run already pushed, when it did. */
  private async afterPublish(pushed?: { tag: string; tagged: boolean }): Promise<Outcome> {
    const latest = await this.latest();
    const { tag: name, tagged } = pushed ?? (await this.tagRelease());
    const tag = { tag: name, tagged };
    if (latest && compareVersions(this.version, latest) < 0) {
      this.deps.log(`${this.version} is older than ${latest}, the version npm serves as latest, so the tap formula stays where it is and the site keeps naming ${latest}`);
      return { state: 'published', formula: 'skipped', pin: 'skipped', ...tag, site: 'superseded' };
    }
    const tap = await this.bumpTap();
    const pin = await this.bumpPin();
    const site = await this.verifySite();
    return { state: 'published', ...tag, ...tap, ...pin, site };
  }

  /**
   * Push `v<version>` on the commit that set the version, so a release leaves
   * a ref its consumers can pin instead of a branch that moves under them.
   * The tag is the only thing this script pushes to refs/tags, and pushing it
   * starts the release workflow, which publishes that commit to npm. A rerun
   * of the same release finds the tag on the same commit and pushes nothing,
   * and a tag on another commit is refused with both shas, never rewritten.
   * The formula bump follows, so a failed push leaves the run to repeat both.
   */
  private async tagRelease(): Promise<{ tag: string; tagged: boolean; commit: string }> {
    const name = `v${this.version}`;
    const ref = `refs/tags/${name}`;
    const top = (await this.must('git', ['rev-parse', '--show-toplevel'], { cwd: this.deps.cwd })).trim();
    await this.must('git', ['fetch', '--quiet', 'origin'], { cwd: top });
    const commit = await this.publishedCommit(top);
    const onOrigin = await this.remoteTag(top, ref);
    if (onOrigin && onOrigin !== commit) throw new ReleaseError(tagElsewhereMessage(this.version, 'origin', onOrigin, commit));
    const here = await this.localTag(top, ref);
    if (here && here !== commit) throw new ReleaseError(tagElsewhereMessage(this.version, 'this clone', here, commit));
    if (onOrigin) {
      this.deps.log(`${name} is already on ${commit}, which is the release commit`);
      return { tag: name, tagged: false, commit };
    }
    // A local tag on the release commit rides the push; otherwise create it here first.
    if (!here) await this.must('git', releaseTagArgs(name, commit), { cwd: top });
    const pushed = await this.deps.run('git', ['push', 'origin', ref], { cwd: top });
    if (pushed.code !== 0) throw new ReleaseError(tagPushMessage(this.version, (pushed.stderr || pushed.stdout).trim()));
    this.deps.log(`tagged ${name} at ${commit}, and pushed it to origin`);
    return { tag: name, tagged: true, commit };
  }

  /**
   * The commit on origin/main that sets package.json to this version: the
   * newest commit whose history at that path holds the version, checked by
   * reading the file there. Main declares it now for the release being
   * published; an older version's release commit is the same lookup.
   */
  private async publishedCommit(top: string): Promise<string> {
    const shas = (await this.must('git', ['log', '--format=%H', `-S"version": "${this.version}"`, 'origin/main', '--', 'package.json'], { cwd: top }))
      .split('\n').map((line) => line.trim()).filter(Boolean);
    for (const sha of shas) {
      const declared = await this.deps.run('git', ['show', `${sha}:package.json`], { cwd: top });
      if (declared.code !== 0) continue;
      if ((JSON.parse(declared.stdout) as { version?: string }).version === this.version) return sha;
    }
    throw new ReleaseError(untaggableMessage(this.version));
  }

  /**
   * Where `ref` points on origin, or undefined when origin has no such tag.
   * The listing takes every tag, with no ref pattern: git writes an annotated
   * tag's peeled `^{}` line only for the full listing, and the commit that
   * line names is what a tag has to match.
   */
  private async remoteTag(top: string, ref: string): Promise<string | undefined> {
    return listedTag(await this.must('git', ['ls-remote', '--tags', 'origin'], { cwd: top }), ref);
  }

  /** Where this clone's tag of that name points, or undefined when it has none. */
  private async localTag(top: string, ref: string): Promise<string | undefined> {
    const out = await this.deps.run('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: top });
    return out.code === 0 ? out.stdout.trim() || undefined : undefined;
  }

  /**
   * Read the deployed documentation site until its byline names this version.
   * The pages workflow deploys it from main, which carries the version since
   * the release pull request merged, so a stale site after the bound means the
   * deploy failed or never ran.
   */
  private async verifySite(): Promise<SiteCheck> {
    if (this.options.skipSite) {
      this.deps.log(`--skip-site: the documentation site at ${SITE_URL} was not read, so nothing checked that it names ${this.version}`);
      return 'skipped';
    }
    let waited = 0;
    for (;;) {
      const shown = await this.readSite();
      if (shown === this.version) {
        this.deps.log(`the documentation site at ${SITE_URL} names ${this.version}`);
        return 'current';
      }
      if (waited >= this.siteTimeoutMs) {
        throw new ReleaseError(staleSiteMessage(this.version, SITE_URL, shown, Math.round(waited / 60_000)));
      }
      this.deps.log(`the documentation site at ${SITE_URL} shows ${shown}; reading it again in ${Math.round(this.sitePollMs / 1000)} s`);
      await this.deps.sleep(this.sitePollMs);
      waited += this.sitePollMs;
    }
  }

  /** What the deployed site's byline names, or why it could not be read. */
  private async readSite(): Promise<string> {
    try {
      const page = await this.deps.fetchText(SITE_URL);
      if (page.status !== 200) return `an HTTP ${page.status} answer`;
      return bylineVersion(page.text) ?? 'a page with no version in its byline';
    } catch (error) {
      return `no page (${error instanceof Error ? error.message : String(error)})`;
    }
  }

  private async bumpTap(): Promise<{ formula: 'current' | 'merged' | 'skipped'; tapPr?: string }> {
    if (this.options.skipTap) return { formula: 'skipped' };
    const formula = await this.readFormula('main');
    const tarball = (await this.must('npm', ['view', `${PACKAGE}@${this.version}`, 'dist.tarball'])).trim();
    if (formula.text.includes(`url "${tarball}"`)) return { formula: 'current' };

    const tapBranch = `bellwether-${this.version}`;
    let pr = await this.findPr(TAP, tapBranch);
    if (pr?.state === 'CLOSED') throw new ReleaseError(`${pr.url} was closed without a merge. Reopen it, or delete ${tapBranch} in ${TAP}, then run again.`);
    if (!pr) {
      const sha256 = createHash('sha256').update(await this.deps.fetchBytes(tarball)).digest('hex');
      const text = bumpFormula(formula.text, tarball, sha256);
      const exists = await this.deps.run('gh', ['api', `repos/${TAP}/git/ref/heads/${tapBranch}`]);
      if (exists.code !== 0) {
        const base = (await this.must('gh', ['api', `repos/${TAP}/git/ref/heads/main`, '--jq', '.object.sha'])).trim();
        await this.must('gh', ['api', '-X', 'POST', `repos/${TAP}/git/refs`, '-f', `ref=refs/heads/${tapBranch}`, '-f', `sha=${base}`]);
      }
      const onBranch = await this.readFormula(tapBranch);
      if (onBranch.text !== text) {
        await this.must('gh', ['api', '-X', 'PUT', `repos/${TAP}/contents/${FORMULA}`,
          '-f', `message=bellwether ${this.version}`, '-f', `branch=${tapBranch}`, '-f', `sha=${onBranch.sha}`,
          '-f', `content=${Buffer.from(text).toString('base64')}`]);
      }
      const body = await this.tempFile('tap-body.md', `The bellwether formula moves to ${this.version}, the tarball npm now serves, with its sha256.\n`);
      try {
        await this.must('gh', ['pr', 'create', '-R', TAP, '--base', 'main', '--head', tapBranch, '--title', `bellwether ${this.version}`, '--body-file', body.file]);
      } finally {
        await body.remove();
      }
      pr = await this.findPr(TAP, tapBranch);
      if (!pr) throw new ReleaseError(`no pull request in ${TAP} lists ${tapBranch} as its head`);
      this.deps.log(`opened ${pr.url}`);
    }
    await this.mergeWhenGreen(TAP, pr);
    return { formula: 'merged', tapPr: pr.url };
  }

  /**
   * Move the marketplace's bellwether entry to this release's plugin tag. Main
   * holds no built tree (issue #734): the release workflow publishes it to the
   * plugin branch as plugin-v<version>, and the entry pins that tag with its
   * sha, so an install takes the released tree and a tag that moved would not
   * be followed. Before the pin moves, the tag is cloned into a scratch
   * directory with no node_modules and the manifest's server is started there,
   * so the pin never names a tree that does not start. A release that leaves
   * the pin behind reaches the Homebrew tap and the daemon but not a session
   * started from the marketplace: that session runs an adapter older than the
   * daemon until a person notices. The marketplace file is small and JSON, so
   * the entry is rewritten in place and the rest of the document is kept.
   */
  private async bumpPin(): Promise<{ pin: 'current' | 'merged' | 'skipped'; pinPr?: string }> {
    if (this.options.skipPin) return { pin: 'skipped' };
    const ref = pluginTag(this.version);
    const sha = await this.verifyPluginTag();
    const file = await this.readMarketplace('main');
    const doc = JSON.parse(file.text) as { plugins?: Array<{ name?: string; source?: { ref?: string; sha?: string } }> };
    const entry = doc.plugins?.find((plugin) => plugin.name === 'bellwether');
    if (!entry || !entry.source) throw new ReleaseError(`${PIN_REPO} has no bellwether plugin entry in ${MARKETPLACE}`);
    if (entry.source.ref === ref && entry.source.sha === sha) return { pin: 'current' };

    const pinBranch = `bellwether-${this.version}`;
    let pr = await this.findPr(PIN_REPO, pinBranch);
    if (pr?.state === 'CLOSED') throw new ReleaseError(`${pr.url} was closed without a merge. Reopen it, or delete ${pinBranch} in ${PIN_REPO}, then run again.`);
    if (!pr) {
      entry.source.ref = ref;
      entry.source.sha = sha;
      const text = `${JSON.stringify(doc, null, 2)}\n`;
      const exists = await this.deps.run('gh', ['api', `repos/${PIN_REPO}/git/ref/heads/${pinBranch}`]);
      if (exists.code !== 0) {
        const base = (await this.must('gh', ['api', `repos/${PIN_REPO}/git/ref/heads/main`, '--jq', '.object.sha'])).trim();
        await this.must('gh', ['api', '-X', 'POST', `repos/${PIN_REPO}/git/refs`, '-f', `ref=refs/heads/${pinBranch}`, '-f', `sha=${base}`]);
      }
      const onBranch = await this.readMarketplace(pinBranch);
      if (onBranch.text !== text) {
        await this.must('gh', ['api', '-X', 'PUT', `repos/${PIN_REPO}/contents/${MARKETPLACE}`,
          '-f', `message=bellwether ${this.version}`, '-f', `branch=${pinBranch}`, '-f', `sha=${onBranch.sha}`,
          '-f', `content=${Buffer.from(text).toString('base64')}`]);
      }
      const body = await this.tempFile('pin-body.md', `The marketplace's bellwether entry moves to the ${ref} tag at ${sha}, the plugin tree built from v${this.version}, the release npm now serves, so a session installed from the marketplace runs the same build as the daemon. The release installed that tag with no node_modules and started its server before it opened this pull request.\n`);
      try {
        await this.must('gh', ['pr', 'create', '-R', PIN_REPO, '--base', 'main', '--head', pinBranch, '--title', `bellwether ${this.version}`, '--body-file', body.file]);
      } finally {
        await body.remove();
      }
      pr = await this.findPr(PIN_REPO, pinBranch);
      if (!pr) throw new ReleaseError(`no pull request in ${PIN_REPO} lists ${pinBranch} as its head`);
      this.deps.log(`opened ${pr.url}`);
    }
    await this.mergeWhenGreen(PIN_REPO, pr);
    return { pin: 'merged', pinPr: pr.url };
  }

  /**
   * Install the plugin from its tag, as a marketplace install takes it, and
   * start the manifest's server there. Returns the tag's commit. A tag that is
   * missing or does not start stops the release before the pin moves.
   */
  private async verifyPluginTag(): Promise<string> {
    const tag = pluginTag(this.version);
    const top = (await this.must('git', ['rev-parse', '--show-toplevel'], { cwd: this.deps.cwd })).trim();
    const result = await this.deps.run(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/plugin-branch.ts', 'verify', this.version], { cwd: top });
    const sha = result.stdout.trim().split('\n').at(-1) ?? '';
    if (result.code !== 0 || !/^[0-9a-f]{40}$/.test(sha)) {
      const detail = (result.stderr || result.stdout).trim();
      throw new ReleaseError(`${tag} did not install and start${detail ? `:\n${detail}` : ''}\nThe marketplace pin stays where it is. The ${RELEASE_WORKFLOW} run for v${this.version} publishes ${tag}; read its plugin job, rerun it with gh run rerun <run id> -R ${REPO} --failed, then run the release again.`);
    }
    this.deps.log(`installed ${tag} at ${sha} with no node_modules, and its server started`);
    return sha;
  }

  private async readMarketplace(ref: string): Promise<{ text: string; sha: string }> {
    const out = await this.must('gh', ['api', `repos/${PIN_REPO}/contents/${MARKETPLACE}?ref=${ref}`]);
    const file = JSON.parse(out) as { content: string; sha: string };
    return { text: Buffer.from(file.content, 'base64').toString('utf8'), sha: file.sha };
  }

  private async readFormula(ref: string): Promise<{ text: string; sha: string }> {
    const out = await this.must('gh', ['api', `repos/${TAP}/contents/${FORMULA}?ref=${ref}`]);
    const file = JSON.parse(out) as { content: string; sha: string };
    return { text: Buffer.from(file.content, 'base64').toString('utf8'), sha: file.sha };
  }

  // --- plumbing ----------------------------------------------------------

  private async must(cmd: string, args: string[], options?: RunOptions): Promise<string> {
    const result = await this.deps.run(cmd, args, options);
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new ReleaseError(`${cmd} ${args.join(' ')} exited ${result.code}${detail ? `:\n${detail}` : ''}`);
    }
    return result.stdout;
  }

  private async tempFile(name: string, text: string): Promise<{ file: string; remove: () => Promise<void> }> {
    const dir = await mkdtemp(path.join(tmpdir(), 'bellwether-release-'));
    const file = path.join(dir, name);
    await writeFile(file, text, { mode: 0o600 });
    return { file, remove: () => rm(dir, { recursive: true, force: true }) };
  }
}

// --- command line --------------------------------------------------------

function runCommand(cmd: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      stdio: options.inherit ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_EDITOR: 'false', HOMEBREW_NO_AUTO_UPDATE: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: String(error) }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export async function main(argv: string[]): Promise<number> {
  const version = argv.find((arg) => !arg.startsWith('-'));
  if (!version || argv.includes('--help')) {
    console.log('Usage: npm run release -- <version> [--skip-tap] [--skip-pin] [--skip-site]');
    return version ? 0 : 2;
  }
  const deps: ReleaseDeps = {
    run: runCommand,
    runtime: { typescript: process.features.typescript, version: process.version },
    home: homedir(),
    onPath: (command) => findOnPath(command),
    fetchBytes: async (url) => {
      const response = await fetch(url);
      if (!response.ok) throw new ReleaseError(`GET ${url} answered ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    },
    fetchText: async (url) => {
      const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(30_000) });
      return { status: response.status, text: await response.text() };
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (line) => console.log(`release: ${line}`),
    cwd: process.cwd(),
  };
  try {
    const outcome = await release({ version, skipTap: argv.includes('--skip-tap'), skipPin: argv.includes('--skip-pin'), skipSite: argv.includes('--skip-site') }, deps);
    if (outcome.state === 'awaiting-approval') {
      console.log(`\n${PACKAGE}@${version} is staged on npm and waits for the account owner's approval at ${outcome.approveUrl}.`);
      console.log(outcome.tagged ? `The tag ${outcome.tag} points at the release commit.` : `The tag ${outcome.tag} was already on the release commit.`);
      if (outcome.protocolChange) console.log(publishNotice(outcome.protocolChange));
      console.log(`Once npm serves it, run \`npm run release -- ${version}\` again for the Homebrew tap, the marketplace pin and the site.`);
      return 0;
    }
    const formula = outcome.formula === 'merged' ? `the tap formula moved to ${version} in ${outcome.tapPr}` : outcome.formula === 'current' ? `the tap formula already points at ${version}` : 'the tap was skipped';
    const tag = outcome.tagged ? `The tag ${outcome.tag} points at the release commit.` : `The tag ${outcome.tag} was already on the release commit.`;
    console.log(`\n${installNotice(version, formula)}`);
    console.log(tag);
    if (outcome.publishRun) console.log(`The ${RELEASE_WORKFLOW} run ${outcome.publishRun} staged it, and the owner's approval published it with provenance.`);
    if (outcome.site === 'skipped') console.log(`The documentation site at ${SITE_URL} was not checked. Open it and confirm its byline names ${version}.`);
    return 0;
  } catch (error) {
    console.error(`release: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (runsAsScript(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
