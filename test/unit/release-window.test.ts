// The release coverage check and its late window against real git, one case
// per breach that model/Release.tla found (issue #211). Each case replays the
// model's trace with a draft GitHub release body as the notes source.
import assert from 'node:assert/strict';
import test from 'node:test';
import { NO_ENTRY_LABEL } from '../../scripts/release.ts';
import { releaseWorld } from '../fixtures/release-world.ts';

const LINK_10 = '- A change that shipped. ([#10](https://github.com/elecnix/bellwether/pull/10))\n';
const LATE_LINK = '- A change that merged while the gates ran. ([#11](https://github.com/elecnix/bellwether/pull/11))\n';

async function world(t: test.TestContext) {
  const w = await releaseWorld('0.1.0');
  t.after(() => w.cleanup());
  return w;
}

// ShippedHasLink. Trace: Open(#11, no link), StartRelease, Merge(#11), Tag.
test('a pull request that merges while the gates run, with no link in the body, stops the release before its tag', async (t) => {
  const w = await world(t);
  await w.merge('Add A (#10)', { 'a.txt': 'a\n' });
  w.setDraft('0.2.0', LINK_10);
  const run = await w.release('0.2.0', {
    duringGates: () => w.merge('Add B (#11)', { 'b.txt': 'b\n' }),
  });
  assert.equal(run.passed, false, `0.2.0 passed its checks with #11 in its release commit and no link for it. Log:\n${run.logs.join('\n')}`);
  assert.deepEqual(run.missing, [11], run.error);
  assert.match(run.error ?? '', /merged while the release pull request was open/);
  assert.match(run.error ?? '', /draft GitHub release v0\.2\.0 and the release pull request body/);
});

test('the late pull request passes once the draft and the release body both link it', async (t) => {
  const w = await world(t);
  await w.merge('Add A (#10)', { 'a.txt': 'a\n' });
  w.setDraft('0.2.0', LINK_10);
  const first = await w.release('0.2.0', { duringGates: () => w.merge('Add B (#11)', { 'b.txt': 'b\n' }) });
  assert.deepEqual(first.missing, [11], first.error);
  w.setDraft('0.2.0', `${LINK_10}${LATE_LINK}`);
  w.setReleaseBody('0.2.0', `${LINK_10}${LATE_LINK}`);
  const second = await w.release('0.2.0');
  assert.equal(second.passed, true, second.error);
  assert.equal(second.description, `${LINK_10}${LATE_LINK}`);
});

test('the late pull request passes once it carries the label', async (t) => {
  const w = await world(t);
  await w.merge('Add A (#10)', { 'a.txt': 'a\n' });
  w.setDraft('0.2.0', LINK_10);
  const first = await w.release('0.2.0', { duringGates: () => w.merge('Bump a dependency (#11)', { 'b.txt': 'b\n' }) });
  assert.deepEqual(first.missing, [11], first.error);
  w.label(11, NO_ENTRY_LABEL);
  const second = await w.release('0.2.0');
  assert.equal(second.passed, true, second.error);
});

test('a pull request that merges during the gates passes once a FEATURES entry under the version names it', async (t) => {
  const w = await world(t);
  await w.merge('Add A (#10)', { 'a.txt': 'a\n' });
  w.setDraft('0.2.0', LINK_10);
  const run = await w.release('0.2.0', {
    duringGates: () => w.merge('Add an example tool (#11)', {
      'b.txt': 'b\n',
      'src/daemon/features.ts': "export const FEATURES = [{ name: 'example_tool', kind: 'tool', protocol: 3, version: '0.2.0', summary: 'A parent asks for an example.', prs: [11] }];\n",
    }),
  });
  assert.equal(run.passed, true, run.error);
  assert.equal(run.description, LINK_10, 'the reviewed body stays as it was, and FEATURES covers the late pull request');
});

test('a release with nothing merged during its gates passes with the reviewed body', async (t) => {
  const w = await world(t);
  await w.merge('Add A (#10)', { 'a.txt': 'a\n' });
  w.setDraft('0.2.0', LINK_10);
  const run = await w.release('0.2.0');
  assert.equal(run.passed, true, run.error);
  assert.equal(run.description, LINK_10);
});

test('a missing draft stops the release by name before its gates', async (t) => {
  const w = await world(t);
  w.removeDraft('0.2.0');
  const run = await w.release('0.2.0');
  assert.equal(run.passed, false);
  assert.match(run.error ?? '', /draft GitHub release v0\.2\.0 is not ready/);
  assert.doesNotMatch(run.logs.join('\n'), /npm test/);
});

test('a pull request merged after the release commit stays out of the reviewed body', async (t) => {
  const w = await world(t);
  await w.merge('Add A (#10)', { 'a.txt': 'a\n' });
  w.setDraft('0.2.0', LINK_10);
  const run = await w.release('0.2.0', {
    afterRelease: () => w.merge('Add C (#13)', { 'c.txt': 'c\n' }),
  });
  assert.equal(run.passed, true, run.error);
  assert.equal(run.description, LINK_10);
  assert.doesNotMatch(run.description ?? '', /#13/);
});
