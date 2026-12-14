// Publishes the GitHub release whose body the release pull request carries.
// The release script copied one draft body into that pull request before its
// gates ran. At publish time both bodies must still agree, so an edit made to
// the draft after review stops the publish by name.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { FEATURES } from '../src/daemon/features.ts';
import { runsAsScript } from './entry.ts';
import { REPO } from './release.ts';
import { bodiesMatch, parseReleaseRecord, releaseBodyText, releaseTag, requireDraftRelease, RELEASE_FIELDS, unrecorded, type MergedPr } from './release-draft.ts';

interface RunResult { code: number; stdout: string; stderr: string }

export interface PublishDeps {
  run(cmd: string, args: string[]): Promise<RunResult>;
  log(line: string): void;
}

export interface PublishOptions {
  version: string;
  commit: string;
}

export interface PublishOutcome {
  tag: string;
  state: 'published' | 'already-published';
}

interface ReleasePullRequest {
  number: number;
  url: string;
  body: string;
  mergeCommit?: { oid?: string } | null;
}

export class ReleasePublishError extends Error {}

function detail(result: RunResult): string {
  return (result.stderr || result.stdout).trim();
}

async function must(deps: PublishDeps, cmd: string, args: string[], what: string): Promise<string> {
  const result = await deps.run(cmd, args);
  if (result.code !== 0) throw new ReleasePublishError(`${what} failed: ${detail(result) || `${cmd} exited ${result.code}`}`);
  return result.stdout;
}

async function releasePullRequest(deps: PublishDeps, version: string, commit: string): Promise<ReleasePullRequest> {
  const tag = releaseTag(version);
  const out = await must(deps, 'gh', ['pr', 'list', '-R', REPO, '--head', `release/${version}`, '--state', 'merged', '--json', 'number,url,body,mergeCommit', '--limit', '5'], `reading the merged release pull request for ${tag}`);
  let candidates: ReleasePullRequest[];
  try {
    candidates = JSON.parse(out) as ReleasePullRequest[];
  } catch {
    throw new ReleasePublishError(`gh pr list for ${tag} did not answer JSON`);
  }
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new ReleasePublishError(`no merged pull request with head release/${version} exists, so ${tag} has no reviewed release body`);
  }
  const matching = candidates.filter((pr) => pr.mergeCommit?.oid === commit);
  if (matching.length !== 1) {
    const found = candidates.map((pr) => `#${pr.number} at ${pr.mergeCommit?.oid ?? 'no merge commit'}`).join(', ');
    throw new ReleasePublishError(`${tag} names commit ${commit}, and the merged release pull request must be exactly that commit. Found ${found || 'none'}.`);
  }
  const pr = matching[0]!;
  if (typeof pr.body !== 'string' || !pr.body.trim()) throw new ReleasePublishError(`the merged release pull request ${pr.url} has no body to publish`);
  return pr;
}

/** The merged pull request a commit's subject names, or the one GitHub records for the commit. */
async function mergedPullRequest(deps: PublishDeps, commit: string, number: number, subject: string): Promise<MergedPr> {
  const view = await deps.run('gh', ['pr', 'view', String(number), '-R', REPO, '--json', 'number,title,labels']);
  if (view.code === 0) {
    const pr = JSON.parse(view.stdout) as { number: number; title: string; labels: Array<{ name: string }> };
    return { number: pr.number, title: pr.title, labels: pr.labels.map((label) => label.name) };
  }
  const found = JSON.parse(await must(deps, 'gh', ['api', `repos/${REPO}/commits/${commit}/pulls`, '--jq', 'map({number: .number, title: .title, labels: [.labels[].name]})'], `finding the pull request for ${commit.slice(0, 7)}`)) as MergedPr[];
  const pr = found.find((entry) => entry.number === number) ?? found[0];
  if (!pr) throw new ReleasePublishError(`commit ${commit.slice(0, 7)} ends with #${number}, which is no pull request here ("${subject}"), and GitHub records none for that commit`);
  return pr;
}

/**
 * Refuse a release body that does not link every pull request merged since the
 * previous tag. The check runs again here because the release pull request's
 * body can be edited after the tag went out, and the published body is final.
 */
async function refuseUncovered(deps: PublishDeps, options: PublishOptions, body: string): Promise<void> {
  const described = await deps.run('git', ['describe', '--tags', '--abbrev=0', `${options.commit}^`]);
  if (described.code !== 0) {
    deps.log(`no tag precedes ${options.commit.slice(0, 7)}, so this first release has no earlier pull requests to check`);
    return;
  }
  const previous = described.stdout.trim();
  const lines = (await must(deps, 'git', ['log', '--first-parent', '--format=%H%x09%s', `${previous}..${options.commit}^`], `listing the pull requests merged since ${previous}`))
    .split('\n').filter(Boolean).reverse();
  const merged: MergedPr[] = [];
  for (const line of lines) {
    const split = line.indexOf('\t');
    const commit = line.slice(0, split);
    const subject = line.slice(split + 1);
    const number = /\(#(\d+)\)$/.exec(subject)?.[1];
    if (!number) continue;
    merged.push(await mergedPullRequest(deps, commit, Number(number), subject));
  }
  const missing = unrecorded(options.version, merged, FEATURES, body);
  if (missing.length === 0) {
    deps.log(`the release body links each of the ${merged.length} pull requests merged since ${previous}`);
    return;
  }
  throw new ReleasePublishError([
    `the release body does not link ${missing.length === 1 ? 'a pull request' : `${missing.length} pull requests`} merged since ${previous}, so ${releaseTag(options.version)} was not published:`,
    '',
    ...missing.map((pr) => `  #${pr.number} ${pr.title}`),
    '',
    'Restore their links in both the draft release and the release pull request body, or label a change nobody would read about with release-note: none, then rerun the release workflow.',
  ].join('\n'));
}

async function readRelease(deps: PublishDeps, tag: string): Promise<string> {
  return must(deps, 'gh', ['release', 'view', tag, '-R', REPO, '--json', RELEASE_FIELDS], `reading the draft release ${tag}`);
}

/** Publish the draft from the release pull request's body, or accept an already-published matching release. */
export async function publishRelease(options: PublishOptions, deps: PublishDeps): Promise<PublishOutcome> {
  const tag = releaseTag(options.version);
  const pr = await releasePullRequest(deps, options.version, options.commit);
  await refuseUncovered(deps, options, pr.body);
  const record = parseReleaseRecord(await readRelease(deps, tag));
  if (record.tagName !== tag) throw new ReleasePublishError(`the release is tagged ${record.tagName || 'nothing'}, not ${tag}`);
  if (record.name !== tag) throw new ReleasePublishError(`the release is titled ${record.name || 'nothing'}, not ${tag}`);
  if (!record.isDraft) {
    if (!record.body.trim()) throw new ReleasePublishError(`the published release ${tag} has no body`);
    if (!bodiesMatch(record.body, pr.body)) throw new ReleasePublishError(`the published release ${tag} differs from the body of ${pr.url}, so nothing can repair it`);
    deps.log(`${tag} is already published from the body of ${pr.url}`);
    return { tag, state: 'already-published' };
  }
  const draft = requireDraftRelease(JSON.stringify(record), options.version);
  if (!bodiesMatch(draft.body, pr.body)) {
    throw new ReleasePublishError(`the draft release ${tag} and ${pr.url} differ, so ${tag} was not published. Restore one body from the other, then rerun the release workflow.`);
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'bellwether-release-publish-'));
  const file = path.join(dir, 'body.md');
  try {
    await writeFile(file, releaseBodyText(pr.body), { mode: 0o600 });
    await must(deps, 'gh', ['release', 'edit', tag, '-R', REPO, '--draft=false', '--notes-file', file], `publishing ${tag} from ${pr.url}`);
    const again = parseReleaseRecord(await readRelease(deps, tag));
    if (again.isDraft) throw new ReleasePublishError(`${tag} is still a draft after the publish command`);
    if (!bodiesMatch(again.body, pr.body)) throw new ReleasePublishError(`${tag} was published with a body that differs from ${pr.url}`);
    deps.log(`published ${tag} from the body of ${pr.url}`);
    return { tag, state: 'published' };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runCommand(cmd: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_EDITOR: 'false' } });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: String(error) }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export async function main(argv: string[]): Promise<number> {
  const value = (flag: string): string | undefined => {
    const at = argv.indexOf(flag);
    return at < 0 ? undefined : argv[at + 1];
  };
  const version = value('--version');
  const commit = value('--commit');
  if (!version || !commit || argv.includes('--help')) {
    console.log('Usage: node scripts/release-publish.ts --version <version> --commit <release commit>');
    return version && commit ? 0 : 2;
  }
  try {
    await publishRelease({ version, commit }, { run: runCommand, log: (line) => console.log(`release: ${line}`) });
    return 0;
  } catch (error) {
    console.error(`release: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (runsAsScript(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
