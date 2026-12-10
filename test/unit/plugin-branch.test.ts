// Tier 1, issue #734: a release publishes the plugin's built tree to the
// `plugin` branch and tags it plugin-v<version>, which the marketplace entry
// pins. These cases run the publish and the verification against a scratch
// bare remote, with a stand-in build that writes each bundle as one line, so
// the git side is real and nothing reaches the repository's own remote.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PLUGIN_FILES } from '../../scripts/plugin-build.ts';
import { PluginBranchError, pluginTag, publishPluginBranch, redact, tokenEnv, verifyPluginTag } from '../../scripts/plugin-branch.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=example', '-c', 'user.email=example@example.com', '-c', 'init.defaultBranch=main', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

interface Scratch {
  remote: string;
  repo: string;
  logs: string[];
  /** Commit a release of `version` on main and return its sha. */
  release(version: string): string;
  /** What the remote's ref names, or nothing. */
  ref(name: string): string | undefined;
}

function scratch(t: test.TestContext): Scratch {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-plugin-branch-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'checkout');
  git(root, 'init', '--quiet', '--bare', remote);
  git(root, 'init', '--quiet', repo);
  git(repo, 'remote', 'add', 'origin', remote);
  fs.mkdirSync(path.join(repo, '.claude-plugin'));
  fs.mkdirSync(path.join(repo, 'src'));
  const logs: string[] = [];
  return {
    remote,
    repo,
    logs,
    release(version) {
      fs.writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify({ name: '@elecnix/bellwether', version })}\n`);
      fs.writeFileSync(path.join(repo, '.claude-plugin', 'plugin.json'), `${JSON.stringify({ name: 'bellwether', version })}\n`);
      fs.writeFileSync(path.join(repo, 'src', 'cli.ts'), `export const at = '${version}';\n`);
      git(repo, 'add', '-A');
      git(repo, 'commit', '--quiet', '-m', `release ${version}`);
      git(repo, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main');
      return git(repo, 'rev-parse', 'HEAD').trim();
    },
    ref(name) {
      const line = git(root, 'ls-remote', remote, name).trim();
      return line ? line.split('\t')[0] : undefined;
    },
  };
}

/** A build that writes each bundle the plugin starts as one line naming `label`. */
const fakeBuild = (label: string) => async (out: string): Promise<void> => {
  for (const file of PLUGIN_FILES) {
    fs.mkdirSync(path.dirname(path.join(out, 'dist', file)), { recursive: true });
    fs.writeFileSync(path.join(out, 'dist', file), `// ${label} ${file}\n`);
  }
};

test('the first release creates the plugin branch: one commit on the release commit, with the tree and the sources', async (t) => {
  const s = scratch(t);
  const release = s.release('0.1.36');
  assert.equal(s.ref('refs/heads/plugin'), undefined, 'no plugin branch exists yet');

  const published = await publishPluginBranch({ repo: s.repo, version: '0.1.36', remote: 'origin', build: fakeBuild('0.1.36'), log: (line) => s.logs.push(line) });
  assert.deepEqual({ tag: published.tag, created: published.created }, { tag: 'plugin-v0.1.36', created: true });
  assert.equal(s.ref('refs/heads/plugin'), published.commit);
  assert.equal(s.ref('refs/tags/plugin-v0.1.36'), published.commit);

  git(s.repo, 'fetch', '--quiet', 'origin', 'plugin');
  assert.equal(git(s.repo, 'log', '-1', '--format=%P', published.commit).trim(), release, 'the first plugin commit has the release commit as its one parent');
  const files = git(s.repo, 'ls-tree', '-r', '--name-only', published.commit).split('\n').filter(Boolean);
  for (const file of PLUGIN_FILES) assert.ok(files.includes(`plugin/dist/${file}`), `plugin/dist/${file} is on the branch`);
  for (const file of ['package.json', '.claude-plugin/plugin.json', 'src/cli.ts']) assert.ok(files.includes(file), `${file} is on the branch`);
  assert.match(git(s.repo, 'log', '-1', '--format=%B', published.commit), new RegExp(`Built-from: ${release}`));
  assert.equal(git(s.repo, 'status', '--porcelain').trim(), '', 'the checkout is left as it was');
  assert.ok(s.logs.some((line) => line.includes('the first plugin commit')), s.logs.join('\n'));
});

test('the next release commits on top of the previous plugin commit, so the branch only moves forward', async (t) => {
  const s = scratch(t);
  s.release('0.1.36');
  const first = await publishPluginBranch({ repo: s.repo, version: '0.1.36', remote: 'origin', build: fakeBuild('0.1.36'), log: () => undefined });
  const release = s.release('0.1.37');
  const second = await publishPluginBranch({ repo: s.repo, version: '0.1.37', remote: 'origin', build: fakeBuild('0.1.37'), log: () => undefined });

  assert.equal(s.ref('refs/heads/plugin'), second.commit);
  assert.equal(s.ref('refs/tags/plugin-v0.1.36'), first.commit, 'the earlier tag stays where it was');
  git(s.repo, 'fetch', '--quiet', 'origin', 'plugin');
  assert.deepEqual(git(s.repo, 'log', '-1', '--format=%P', second.commit).trim().split(' '), [first.commit, release]);
  assert.equal(git(s.repo, 'show', `${second.commit}:plugin/dist/cli.js`), '// 0.1.37 cli.js\n');
});

test('a rerun whose plugin tag is already there checks it and pushes nothing', async (t) => {
  const s = scratch(t);
  s.release('0.1.36');
  const first = await publishPluginBranch({ repo: s.repo, version: '0.1.36', remote: 'origin', build: fakeBuild('0.1.36'), log: () => undefined });
  let built = false;
  const again = await publishPluginBranch({
    repo: s.repo, version: '0.1.36', remote: 'origin', log: (line) => s.logs.push(line),
    build: async () => { built = true; },
  });
  assert.deepEqual(again, { tag: 'plugin-v0.1.36', commit: first.commit, created: false });
  assert.equal(built, false, 'nothing is built');
  assert.equal(s.ref('refs/heads/plugin'), first.commit);
  assert.equal(s.ref('refs/tags/plugin-v0.1.36'), first.commit);
  assert.ok(s.logs.some((line) => line.includes('nothing was pushed')), s.logs.join('\n'));
});

test('a plugin tag built from another commit is refused, and never moved', async (t) => {
  const s = scratch(t);
  s.release('0.1.36');
  const first = await publishPluginBranch({ repo: s.repo, version: '0.1.36', remote: 'origin', build: fakeBuild('0.1.36'), log: () => undefined });
  // Main gains a commit that still declares 0.1.36, and a release is run from it.
  fs.writeFileSync(path.join(s.repo, 'src', 'cli.ts'), "export const at = 'later';\n");
  git(s.repo, 'commit', '--quiet', '-am', 'a later change');
  await assert.rejects(
    publishPluginBranch({ repo: s.repo, version: '0.1.36', remote: 'origin', build: fakeBuild('later'), log: () => undefined }),
    (error: unknown) => error instanceof PluginBranchError && /plugin-v0\.1\.36 is already on .* built from .*not the release commit.*A tag never moves/s.test(error.message),
  );
  assert.equal(s.ref('refs/tags/plugin-v0.1.36'), first.commit);
  assert.equal(s.ref('refs/heads/plugin'), first.commit);
});

test('a checkout that declares another version is refused before anything is built or pushed', async (t) => {
  const s = scratch(t);
  s.release('0.1.36');
  await assert.rejects(
    publishPluginBranch({ repo: s.repo, version: '0.1.37', remote: 'origin', build: fakeBuild('x'), log: () => undefined }),
    /declares 0\.1\.36 in package\.json, not 0\.1\.37.*Nothing was pushed/,
  );
  assert.equal(s.ref('refs/heads/plugin'), undefined);
  assert.equal(s.ref(`refs/tags/${pluginTag('0.1.37')}`), undefined);
});

test('verify clones the plugin tag with no node_modules and runs the install check against that clone', async (t) => {
  const s = scratch(t);
  s.release('0.1.36');
  const published = await publishPluginBranch({ repo: s.repo, version: '0.1.36', remote: 'origin', build: fakeBuild('0.1.36'), log: () => undefined });
  let checked = '';
  const commit = verifyPluginTag({
    repo: s.repo, version: '0.1.36', remote: 'origin', log: () => undefined,
    installCheck: (tree) => {
      checked = tree;
      assert.ok(fs.existsSync(path.join(tree, 'plugin', 'dist', 'integrations', 'claude', 'channel.js')));
      assert.equal(fs.existsSync(path.join(tree, 'node_modules')), false);
    },
  });
  assert.equal(commit, published.commit);
  assert.ok(checked, 'the install check ran');
  assert.equal(fs.existsSync(checked), false, 'the clone is removed afterwards');
});

test('verify fails loudly when the plugin tag is missing, or when the install check fails', async (t) => {
  const s = scratch(t);
  s.release('0.1.36');
  assert.throws(
    () => verifyPluginTag({ repo: s.repo, version: '0.1.36', remote: 'origin', log: () => undefined, installCheck: () => undefined }),
    /plugin-v0\.1\.36 could not be cloned.*release\.yml run for v0\.1\.36 publishes it/s,
  );
  await publishPluginBranch({ repo: s.repo, version: '0.1.36', remote: 'origin', build: fakeBuild('0.1.36'), log: () => undefined });
  assert.throws(
    () => verifyPluginTag({ repo: s.repo, version: '0.1.36', remote: 'origin', log: () => undefined, installCheck: () => { throw new PluginBranchError('the server never answered'); } }),
    /the server never answered/,
  );
});

// The push token reaches git through its environment alone (issue #734).
test('the token reaches git as an extraheader in its environment, and every message redacts it', async (t) => {
  const token = 'example-token-0123456789';
  const env = tokenEnv(token);
  assert.equal(env['GIT_CONFIG_KEY_0'], 'http.https://github.com/.extraheader');
  assert.equal(env['GIT_CONFIG_VALUE_0'], `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`);
  assert.deepEqual(tokenEnv(undefined), {});
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  assert.equal(redact(`header ${basic} and ${token}`, token), 'header *** and ***');

  // A git command that fails with the token set names neither form of it.
  const s = scratch(t);
  s.release('0.1.36');
  const before = process.env['PUSH_TOKEN'];
  process.env['PUSH_TOKEN'] = token;
  t.after(() => { if (before === undefined) delete process.env['PUSH_TOKEN']; else process.env['PUSH_TOKEN'] = before; });
  const error = await publishPluginBranch({ repo: s.repo, version: '0.1.36', remote: path.join(s.remote, 'missing.git'), build: fakeBuild('x'), log: () => undefined })
    .then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof PluginBranchError, String(error));
  assert.ok(!error.message.includes(token) && !error.message.includes(basic), error.message);
});
