// npm trusts .github/workflows/release.yml to publish @elecnix/bellwether
// (trusted publishing, OIDC). These cases hold the workflow to what that trust
// and a safe publish need, because no CI run exercises it before a release.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RELEASE_WORKFLOW } from '../../scripts/release.ts';

const root = path.resolve(import.meta.dirname, '../..');
const read = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');
const workflow = read(`.github/workflows/${RELEASE_WORKFLOW}`);
const ci = read('.github/workflows/ci.yml');

/** The text of a top-level key's block, up to the next top-level key. */
function block(text: string, key: string): string {
  const start = text.indexOf(`\n${key}:`);
  assert.ok(start >= 0, `no top-level ${key}: in the workflow`);
  const rest = text.slice(start + 1);
  const end = rest.slice(1).search(/\n[a-z]/);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

test('the release script waits on the workflow file npm trusts', () => {
  assert.equal(RELEASE_WORKFLOW, 'release.yml', 'npmjs.com names the workflow by its file name');
});

test('a pushed release tag starts the workflow, and a dispatch on the tag starts it again', () => {
  const on = block(workflow, 'on');
  assert.match(on, /^ {2}push:\n {4}tags: \['v\*'\]$/m, on);
  assert.match(on, /^ {2}workflow_dispatch:\s*$/m, 'GitHub cannot re-run a run it never started');
  assert.doesNotMatch(on, /branches:/, 'a branch push never publishes');
});

test('a publish is never cancelled halfway', () => {
  const concurrency = block(workflow, 'concurrency');
  assert.match(concurrency, /group: release-\$\{\{ github\.ref \}\}/);
  assert.match(concurrency, /cancel-in-progress: false/);
});

test('the job runs where npm accepts an OIDC token, in the environment the trust names', () => {
  assert.match(workflow, /^ {4}runs-on: ubuntu-latest$/m, 'npm refuses a self-hosted runner');
  assert.match(workflow, /^ {4}environment: npm$/m);
  assert.match(workflow, /^ {6}id-token: write$/m);
  assert.match(block(workflow, 'permissions'), /contents: read/);
  assert.doesNotMatch(workflow, /contents: write|NPM_TOKEN|NODE_AUTH_TOKEN:/, 'the publish needs no token and no write to the repository');
});

test('the workflow pins the same action commits as ci, keeps no credentials, and caches nothing', () => {
  const uses = [...workflow.matchAll(/uses: (\S+)/g)].map((match) => match[1]!);
  assert.ok(uses.length >= 2, workflow);
  for (const action of uses) {
    assert.match(action, /@[0-9a-f]{40}$/, `${action} is pinned by commit`);
    const name = action.split('@')[0]!;
    if (ci.includes(`${name}@`)) assert.ok(ci.includes(action), `${action} differs from the pin ci.yml uses`);
  }
  assert.match(workflow, /persist-credentials: false/);
  assert.doesNotMatch(workflow, /cache:/, 'npm advises no dependency cache in a release build');
  assert.match(workflow, /registry-url: https:\/\/registry\.npmjs\.org$/m);
});

test('the Node and npm the workflow runs meet trusted publishing and the engines field', () => {
  const node = Number(/node-version: (\d+)/.exec(workflow)?.[1]);
  assert.ok(node >= 24, `node ${node}: trusted publishing needs 22.14 or later, and engines needs 22.18`);
  const engines = (JSON.parse(read('package.json')) as { engines: { node: string } }).engines.node;
  assert.match(engines, /^>=22\./);
  assert.match(workflow, /npx -y npm@12 publish/, 'npm 11.5.1 is the first with trusted publishing');
  assert.doesNotMatch(workflow, /\bstage\b/, 'a stage would still wait for a person to approve it');
});

test('the workflow refuses a tag that disagrees with either version field, or that main does not carry', () => {
  assert.match(workflow, /\.\/package\.json/);
  assert.match(workflow, /\.\/\.claude-plugin\/plugin\.json/);
  assert.match(workflow, /GITHUB_REF_TYPE|github\.ref_type/);
  assert.match(workflow, /merge-base --is-ancestor/);
});

test('a version npm already serves passes, so a rerun is safe, and the run ends only once npm serves it', () => {
  const publish = workflow.indexOf('npx -y npm@12 publish');
  const before = workflow.lastIndexOf('npm view', publish);
  const after = workflow.indexOf('npm view', publish);
  assert.ok(before >= 0, 'the workflow asks npm before it publishes');
  assert.ok(after > publish, 'the workflow reads npm after it publishes');
  assert.match(workflow, /for attempt in \$\(seq 1 \d+\)/, 'the wait for npm is bounded');
});
