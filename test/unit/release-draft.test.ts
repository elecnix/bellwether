import assert from 'node:assert/strict';
import test from 'node:test';
import { bodiesMatch, linkedPullRequests, parseReleaseRecord, releaseBodyText, requireDraftRelease, unrecorded } from '../../scripts/release-draft.ts';

const DRAFT = { tagName: 'v0.1.4', name: 'v0.1.4', isDraft: true, body: 'A change.\n' };

test('a draft release must be tagged and titled for the version, still a draft, and hold a body', () => {
  assert.deepEqual(requireDraftRelease(JSON.stringify(DRAFT), '0.1.4'), DRAFT);
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ ...DRAFT, tagName: 'v0.1.3' }, /tagged v0\.1\.3, not v0\.1\.4/],
    [{ ...DRAFT, name: 'Release 0.1.4' }, /titled Release 0\.1\.4, not v0\.1\.4/],
    [{ ...DRAFT, isDraft: false }, /already published/],
    [{ ...DRAFT, body: '\n' }, /has no body/],
  ];
  for (const [value, expected] of cases) assert.throws(() => requireDraftRelease(JSON.stringify(value), '0.1.4'), expected);
  assert.throws(() => requireDraftRelease('not json', '0.1.4'), /did not answer JSON/);
});

test('the release record reads only objects with the four fields gh answers', () => {
  assert.deepEqual(parseReleaseRecord(JSON.stringify(DRAFT)), DRAFT);
  assert.throws(() => parseReleaseRecord(JSON.stringify({ ...DRAFT, body: null })), /no body/);
  assert.throws(() => parseReleaseRecord(JSON.stringify({ ...DRAFT, isDraft: 'yes' })), /no isDraft/);
});

test('bodies match through line endings and trailing blank space, never through words', () => {
  assert.ok(bodiesMatch('One.\r\nTwo.\n\n', 'One.\nTwo.\n'));
  assert.ok(!bodiesMatch('One.\nTwo.\n', 'One.\nThree.\n'));
  assert.equal(releaseBodyText('One.\r\n'), 'One.');
});

test('a link counts only when it is the pull request URL, not an issue or another repository', () => {
  const body = [
    'https://github.com/elecnix/bellwether/pull/10',
    'https://github.com/elecnix/bellwether/issues/11',
    'https://github.com/other/bellwether/pull/12',
    'https://github.com/elecnix/bellwether/pull/13/files',
  ].join('\n');
  assert.deepEqual([...linkedPullRequests(body)], [10, 13]);
});

test('coverage takes a body link, the label, or a FEATURES entry under the same version', () => {
  const pr = { number: 20, title: 'A change', labels: [] };
  const other = { number: 21, title: 'A labelled change', labels: ['release-note: none'] };
  const old = { number: 22, title: 'An old change', labels: [] };
  const feature = { name: 'example_tool', kind: 'tool' as const, protocol: 4, version: '0.1.4', summary: 'Example.', prs: [22] };
  const body = 'https://github.com/elecnix/bellwether/pull/20\n';
  assert.deepEqual(unrecorded('0.1.4', [pr, other, old], [feature], body), []);
  assert.deepEqual(unrecorded('0.1.5', [old], [feature], ''), [old], 'a feature from another version does not cover it');
});
