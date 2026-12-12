// npm trusts .github/workflows/release.yml to stage @elecnix/bellwether
// (trusted publishing, OIDC), and the owner approves each staged version. These cases hold the workflow to what that trust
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

/** The text of one job under `jobs:`, up to the next job. */
function job(text: string, name: string): string {
  const start = text.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `no job ${name} in the workflow`);
  const rest = text.slice(start + 1);
  const end = rest.slice(1).search(/\n {2}(?:# |[a-z])/);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

test('the job runs where npm accepts an OIDC token, in the environment the trust names', () => {
  const publish = job(workflow, 'publish');
  assert.match(publish, /^ {4}runs-on: ubuntu-latest$/m, 'npm refuses a self-hosted runner');
  assert.match(publish, /^ {4}environment: npm$/m);
  assert.match(publish, /^ {6}id-token: write$/m);
  assert.match(block(workflow, 'permissions'), /contents: read/);
  assert.doesNotMatch(publish, /contents: write/, 'the publish needs no write to the repository');
  assert.doesNotMatch(workflow, /NPM_TOKEN|NODE_AUTH_TOKEN:/, 'the publish needs no token');
});

// Issue #734: the plugin job writes to the plugin branch and its tag. The
// GitHub release job writes the reviewed release body. Each runs after work it
// depends on, and each token reaches only its one step.
test('the plugin and GitHub release jobs write, and each token reaches only its step', () => {
  const plugin = job(workflow, 'plugin');
  assert.match(plugin, /^ {4}needs: publish$/m);
  assert.match(plugin, /^ {6}contents: write$/m);
  assert.doesNotMatch(plugin, /id-token|environment:/, 'the plugin job holds no npm trust');
  assert.match(plugin, /npm ci --ignore-scripts/, 'no package script runs in the plugin job');
  assert.equal([...plugin.matchAll(/github\.token|secrets\./g)].length, 1, 'the plugin token appears once');
  const steps = plugin.split(/\n {6}- /);
  const holder = steps.filter((step) => step.includes('github.token'));
  assert.equal(holder.length, 1);
  assert.match(holder[0]!, /plugin-branch\.ts publish "\$version" \\\n\s+--tree /, 'the push step builds nothing');
  assert.match(plugin, /scripts\/plugin-build\.ts --out/, 'an earlier step builds the tree');
  assert.match(plugin, /plugin-branch\.ts verify "\$version"/, 'the job installs from the tag it pushed');

  const release = job(workflow, 'github-release');
  assert.match(release, /^ {4}needs: \[publish, plugin\]$/m, 'the release publishes only after npm and the plugin');
  assert.match(release, /^ {6}contents: write$/m);
  assert.doesNotMatch(release, /id-token|environment:/, 'the release job holds no npm trust');
  assert.match(release, /scripts\/release-publish\.ts/);
  assert.match(release, /--commit "\$GITHUB_SHA"/);
  assert.equal([...workflow.matchAll(/contents: write/g)].length, 2, 'two jobs write');
  assert.equal([...release.matchAll(/github\.token|secrets\./g)].length, 1, 'the release token appears once');
  assert.match(release, /^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/m);
});

// A token on a command line sits in the process arguments, and git echoes a
// remote URL that holds one in its errors. The push token reaches the push step
// through its environment alone, and scripts/plugin-branch.ts hands it to git
// as an http.extraheader set in git's environment (issue #734).
test('no run line interpolates a token: the push step takes it from its environment, against the plain https remote', () => {
  const runs = workflow.split(/\n {8}run: /).slice(1).map((step) => step.split(/\n {6}- /)[0]!);
  assert.ok(runs.length > 0, workflow);
  for (const run of runs) {
    assert.doesNotMatch(run, /github\.token|secrets\.|PUSH_TOKEN|x-access-token/, `a run line names the token:\n${run}`);
  }
  const plugin = job(workflow, 'plugin');
  assert.match(plugin, /^ {10}PUSH_TOKEN: \$\{\{ github\.token \}\}$/m, 'the push step holds the token in its env');
  assert.match(plugin, /--remote "https:\/\/github\.com\/\$\{GITHUB_REPOSITORY\}\.git"/, 'the remote is the plain https URL');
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
  assert.match(workflow, /npx -y npm@12 stage publish/, 'npm 11.5.1 is the first with trusted publishing');
});

test('the workflow stages the version, because the trust allows no direct publish', () => {
  assert.doesNotMatch(workflow, /npm@12 publish/, 'a direct publish fails under a trust whose publish permission is off');
});

test('the workflow refuses a tag that disagrees with either version field, or that main does not carry', () => {
  assert.match(workflow, /\.\/package\.json/);
  assert.match(workflow, /\.\/\.claude-plugin\/plugin\.json/);
  assert.match(workflow, /GITHUB_REF_TYPE|github\.ref_type/);
  assert.match(workflow, /merge-base --is-ancestor/);
});

test('a version npm already serves passes, so a rerun after the approval stages nothing', () => {
  const stage = workflow.indexOf('npx -y npm@12 stage publish');
  const before = workflow.lastIndexOf('npm view', stage);
  assert.ok(stage >= 0 && before >= 0, 'the workflow asks npm before it stages');
  assert.match(workflow.slice(before, stage), /exit 0/, 'a served version ends the step green');
});

test('a staged version that npm does not serve yet ends the run green, with the approval page and the rerun', () => {
  const stage = workflow.indexOf('npx -y npm@12 stage publish');
  const wait = workflow.slice(workflow.indexOf('for attempt', stage));
  assert.match(wait, /^for attempt in \$\(seq 1 \d+\)/, 'the read of npm is bounded');
  const after = wait.slice(wait.indexOf('done'));
  assert.doesNotMatch(after, /exit 1|::error::/, 'a staged version is a success');
  assert.match(after, /::notice/);
  assert.ok(after.includes('https://www.npmjs.com/settings/elecnix/staged-packages'), after);
  assert.match(after, /gh run rerun \$GITHUB_RUN_ID/);
  assert.match(after, /stage\.log/, 'the notice quotes the stage the publish output named');
  const bound = Number(/seq 1 (\d+)/.exec(wait)?.[1]) * Number(/sleep (\d+)/.exec(wait)?.[1]);
  assert.ok(bound <= 120, `a staged run waits ${bound} s, and the approval may take hours`);
});
