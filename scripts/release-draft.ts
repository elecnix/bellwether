// The GitHub release draft and the pull requests it links. A release note is
// written in the draft release for its version, and the release pull request
// carries that body unchanged. The release workflow publishes the pull
// request's body after comparing it with the draft, so a later draft edit
// never ships unreviewed.
import type { Feature } from '../src/daemon/features.ts';

/** The label that says a merged pull request changes nothing a release note would mention. */
export const NO_ENTRY_LABEL = 'release-note: none';

export interface ReleaseRecord {
  tagName: string;
  name: string;
  isDraft: boolean;
  body: string;
}

export interface DraftRelease extends ReleaseRecord {
  isDraft: true;
}

/** The fields every `gh release view` read must name. */
export const RELEASE_FIELDS = 'tagName,name,isDraft,body';

export function releaseTag(version: string): string {
  return `v${version}`;
}

/** Read the JSON `gh release view` prints, or refuse an answer that is not a release record. */
export function parseReleaseRecord(text: string): ReleaseRecord {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`gh release view did not answer JSON: ${text.trim() || 'nothing'}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('gh release view answered no release object');
  const record = value as Record<string, unknown>;
  for (const field of ['tagName', 'name', 'body'] as const) {
    if (typeof record[field] !== 'string') throw new Error(`gh release view answered no ${field}`);
  }
  if (typeof record['isDraft'] !== 'boolean') throw new Error('gh release view answered no isDraft');
  return {
    tagName: record['tagName'] as string,
    name: record['name'] as string,
    isDraft: record['isDraft'] as boolean,
    body: record['body'] as string,
  };
}

/**
 * A draft release that is ready to become a release PR: its tag and title are
 * the version's, it is still a draft, and its body is not blank.
 */
export function requireDraftRelease(text: string, version: string): DraftRelease {
  const tag = releaseTag(version);
  const record = parseReleaseRecord(text);
  if (record.tagName !== tag) throw new Error(`the draft release is tagged ${record.tagName || 'nothing'}, not ${tag}`);
  if (record.name !== tag) throw new Error(`the draft release is titled ${record.name || 'nothing'}, not ${tag}`);
  if (!record.isDraft) throw new Error(`the release ${tag} is already published, so it is not the draft this release reads`);
  if (!record.body.trim()) throw new Error(`the draft release ${tag} has no body`);
  return record as DraftRelease;
}

/** The text GitHub compares, with only line endings and trailing blank space made uniform. */
export function releaseBodyText(body: string): string {
  return body.replace(/\r\n/g, '\n').replace(/\s+$/u, '');
}

/** Whether the draft and the release pull request carry the same body. */
export function bodiesMatch(draft: string, pullRequest: string): boolean {
  return releaseBodyText(draft) === releaseBodyText(pullRequest);
}

const PULL_REQUEST_LINK = /https:\/\/github\.com\/elecnix\/bellwether\/pull\/(\d+)(?!\d)/g;

/** Every pull request the body links explicitly. An issue link is not a pull request link. */
export function linkedPullRequests(body: string): Set<number> {
  return new Set([...body.matchAll(PULL_REQUEST_LINK)].map((match) => Number(match[1])));
}

/** A pull request merged on main since the previous release. */
export interface MergedPr { number: number; title: string; labels: readonly string[] }

/**
 * The merged pull requests that neither the release body links, nor a
 * FEATURES entry under `version` names, nor the NO_ENTRY_LABEL marks.
 */
export function unrecorded(version: string, merged: readonly MergedPr[], features: readonly Feature[], body: string): MergedPr[] {
  const linked = linkedPullRequests(body);
  const named = new Set(features.filter((feature) => feature.version === version).flatMap((feature) => feature.prs ?? []));
  return merged.filter((pr) => !linked.has(pr.number) && !named.has(pr.number) && !pr.labels.includes(NO_ENTRY_LABEL));
}
