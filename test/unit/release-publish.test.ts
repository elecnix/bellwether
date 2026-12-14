import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { publishRelease, ReleasePublishError, type PublishDeps, type PublishOutcome } from '../../scripts/release-publish.ts';

const COMMIT = 'a'.repeat(40);
const PR_URL = 'https://github.com/elecnix/bellwether/pull/80';
const REVIEWED = 'Reviewed release body.\n';

interface World {
  prs?: Array<{ number: number; url: string; body: string; mergeCommit: { oid: string } | null }>;
  release?: { tagName: string; name: string; isDraft: boolean; body: string };
  failReleaseView?: string;
  previousTag?: string;
  merged?: Array<{ sha: string; number: number; title: string; labels?: string[] }>;
}

async function harness(world: World = {}) {
  const calls: string[] = [];
  let release = world.release ?? { tagName: 'v0.1.4', name: 'v0.1.4', isDraft: true, body: REVIEWED };
  let publishedBody: string | undefined;
  const prs = world.prs ?? [{ number: 80, url: PR_URL, body: REVIEWED, mergeCommit: { oid: COMMIT } }];
  const run = async (cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    const line = `${cmd} ${args.join(' ')}`;
    calls.push(line);
    if (cmd === 'git' && args[0] === 'describe') {
      return world.previousTag ? { code: 0, stdout: `${world.previousTag}\n`, stderr: '' } : { code: 1, stdout: '', stderr: 'No names found' };
    }
    if (cmd === 'git' && args[0] === 'log') {
      return { code: 0, stdout: (world.merged ?? []).map((entry) => `${entry.sha}\t${entry.title} (#${entry.number})`).join('\n') + ((world.merged?.length ?? 0) ? '\n' : ''), stderr: '' };
    }
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'view') {
      const entry = world.merged?.find((pr) => pr.number === Number(args[2]));
      if (!entry) return { code: 1, stdout: '', stderr: 'no pull request' };
      return { code: 0, stdout: JSON.stringify({ number: entry.number, title: entry.title, labels: (entry.labels ?? []).map((name) => ({ name })) }), stderr: '' };
    }
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'list') return { code: 0, stdout: JSON.stringify(prs), stderr: '' };
    if (cmd === 'gh' && args[0] === 'release' && args[1] === 'view') {
      if (world.failReleaseView) return { code: 1, stdout: '', stderr: world.failReleaseView };
      return { code: 0, stdout: JSON.stringify(release), stderr: '' };
    }
    if (cmd === 'gh' && args[0] === 'release' && args[1] === 'edit') {
      const file = args[args.indexOf('--notes-file') + 1]!;
      publishedBody = await readFile(file, 'utf8');
      release = { ...release, isDraft: false, body: publishedBody };
      return { code: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected command: ${line}`);
  };
  const deps: PublishDeps = { run, log: () => {} };
  const publish = (): Promise<PublishOutcome> => publishRelease({ version: '0.1.4', commit: COMMIT }, deps);
  return { calls, publish, published: () => publishedBody, world };
}

test('a reviewed draft body publishes, and the release is read back after it', async () => {
  const h = await harness();
  assert.deepEqual(await h.publish(), { tag: 'v0.1.4', state: 'published' });
  assert.equal(h.published(), 'Reviewed release body.');
  assert.equal(h.calls.filter((call) => call.startsWith('gh release edit')).length, 1);
  assert.equal(h.calls.filter((call) => call.startsWith('gh release view')).length, 2, 'the release is read before and after publishing');
});

test('a draft edited after review refuses, and publishes nothing', async () => {
  const h = await harness({ release: { tagName: 'v0.1.4', name: 'v0.1.4', isDraft: true, body: 'A later edit.\n' } });
  await assert.rejects(h.publish(), (error: unknown) => {
    assert.ok(error instanceof ReleasePublishError);
    assert.match(error.message, /draft release v0\.1\.4 and .*pull\/80 differ/);
    return true;
  });
  assert.ok(!h.calls.some((call) => call.startsWith('gh release edit')), 'nothing is published');
});

test('an already-published release with the reviewed body passes a rerun', async () => {
  const h = await harness({ release: { tagName: 'v0.1.4', name: 'v0.1.4', isDraft: false, body: REVIEWED } });
  assert.deepEqual(await h.publish(), { tag: 'v0.1.4', state: 'already-published' });
  assert.ok(!h.calls.some((call) => call.startsWith('gh release edit')));
});

test('a published release whose body differs from the reviewed one refuses', async () => {
  const h = await harness({ release: { tagName: 'v0.1.4', name: 'v0.1.4', isDraft: false, body: 'Other.\n' } });
  await assert.rejects(h.publish(), /published release v0\.1\.4 differs from the body/);
});

test('a release pull request for another commit, or no pull request, refuses by name', async () => {
  const wrong = await harness({ prs: [{ number: 81, url: PR_URL, body: REVIEWED, mergeCommit: { oid: 'b'.repeat(40) } }] });
  await assert.rejects(wrong.publish(), /names commit .*must be exactly that commit/);
  const missing = await harness({ prs: [] });
  await assert.rejects(missing.publish(), /no merged pull request with head release\/0\.1\.4/);
});

test('a release pull request with no body, or a release that cannot be read, refuses by name', async () => {
  const empty = await harness({ prs: [{ number: 80, url: PR_URL, body: '  \n', mergeCommit: { oid: COMMIT } }] });
  await assert.rejects(empty.publish(), /pull\/80 has no body/);
  const missing = await harness({ failReleaseView: 'release not found' });
  await assert.rejects(missing.publish(), /reading the draft release v0\.1\.4 failed: release not found/);
});

test('a body that loses a link after the tag refuses at publish time', async () => {
  const h = await harness({
    previousTag: 'v0.1.3',
    merged: [{ sha: 'c'.repeat(40), number: 90, title: 'A change merged since the last tag' }],
  });
  await assert.rejects(h.publish(), /does not link a pull request merged since v0\.1\.3/);
  assert.ok(!h.calls.some((call) => call.startsWith('gh release edit')), 'nothing is published');
});

test('the label covers a pull request the body does not link, and the release publishes', async () => {
  const h = await harness({
    previousTag: 'v0.1.3',
    merged: [{ sha: 'c'.repeat(40), number: 90, title: 'A dependency bump', labels: ['release-note: none'] }],
  });
  assert.deepEqual(await h.publish(), { tag: 'v0.1.4', state: 'published' });
});

test('a body link covers a merged pull request, and the release publishes', async () => {
  const body = 'A change. ([#90](https://github.com/elecnix/bellwether/pull/90))\n';
  const h = await harness({
    previousTag: 'v0.1.3',
    merged: [{ sha: 'c'.repeat(40), number: 90, title: 'A change' }],
    prs: [{ number: 80, url: PR_URL, body, mergeCommit: { oid: COMMIT } }],
    release: { tagName: 'v0.1.4', name: 'v0.1.4', isDraft: true, body },
  });
  assert.deepEqual(await h.publish(), { tag: 'v0.1.4', state: 'published' });
});
