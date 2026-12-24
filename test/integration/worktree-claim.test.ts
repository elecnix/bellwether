// Tier 2: a spawn that claims a repository's main worktree for its child is
// refused before anything is written (issue #902). `owns_worktree` says that
// retirement may remove the directory in cwd, and a main worktree is the
// checkout every session in that repository shares. Each case uses a real git
// repository, because the spawn asks git the question retirement asks.
//
// The machine that holds the directory answers. A child on another machine is
// judged there, over the fake ssh, by this checkout's own CLI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { bellwetherHome } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { setMachineBinary } from '../../src/core/machine-config.ts';
import { remoteOps } from '../../src/core/remote.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { FAKE_KIND } from '../fixtures/fake-harness.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const GIT = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

interface Layout {
  /** An ordinary clone, whose own checkout is the main worktree. */
  clone: string;
  /** A linked worktree on a branch of its own, made for a child. */
  feat: string;
  /** In a bare repository's layout, a linked worktree that holds the default branch, under a name that does not say so. */
  shared: string;
}

function repositories(root: string): Layout {
  const base = fs.realpathSync(root);
  const clone = path.join(base, 'clone');
  fs.mkdirSync(clone);
  git(clone, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(clone, 'docs'));
  fs.writeFileSync(path.join(clone, 'docs', 'a.txt'), 'a\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', 'a');
  const feat = path.join(base, 'feat');
  git(clone, 'worktree', 'add', '-q', '-b', 'feat', feat);
  const bare = path.join(base, 'x.git');
  git(base, 'clone', '-q', '--bare', clone, bare);
  const shared = path.join(base, 'x', 'shared');
  git(base, `--git-dir=${bare}`, 'worktree', 'add', '-q', shared, 'main');
  return { clone, feat, shared };
}

interface Bench {
  root: string;
  id: string;
  herdr: FakeHerdr;
  context: ToolContext;
}

async function bench(t: test.TestContext, session: string, root: string, remote?: ToolContext['remote']): Promise<Bench> {
  const world = fakeWorld('w1');
  const herdr = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => herdr.send(frame);
  t.after(() => herdr.stop());
  const client = new HerdrClient({ socketPath: herdr.socketPath });
  const { id } = saveParent(emptyParent('claude-code', session, '/work', { workspaceId: 'w1' }));
  const context: ToolContext = { client, clientFor: async () => client, parentId: id, watcher: new Watcher({ client, parentId: id, onEntries: () => {} }), ...(remote ? { remote } : {}) };
  return { root, id, herdr, context };
}

function children(id: string): ChildRecord[] {
  return readParent(id)?.children ?? [];
}

/** The refusal of a call, which must leave no record, no brief and no tab. */
async function refusal(b: Bench, args: Record<string, unknown>): Promise<string> {
  let message: string | undefined;
  try {
    await runBellwetherTool(b.context, 'agent_spawn', { prompt: 'Work here.', owns_worktree: true, ...args });
  } catch (error) {
    message = (error as Error).message;
  }
  assert.ok(message !== undefined, `the spawn was accepted, and the record claims ${children(b.id)[0]?.cwd} (ownsWorktree ${children(b.id)[0]?.ownsWorktree})`);
  assert.deepEqual(children(b.id), [], 'no record');
  const prompts = path.join(bellwetherHome(), 'prompts');
  assert.deepEqual(fs.existsSync(prompts) ? fs.readdirSync(prompts) : [], [], 'no brief');
  assert.equal(b.herdr.requests.filter((request) => request.method === 'tab.create').length, 0, 'no tab');
  return message;
}

test('owns_worktree on a repository\'s main worktree is refused before the record, the brief and the tab', async (t) => {
  const { root } = isolate(t, 'bw-claim-');
  const { clone } = repositories(root);
  const b = await bench(t, 'claims-main', root);

  const said = await refusal(b, { kind: FAKE_KIND, name: 'builder', cwd: clone });
  assert.match(said, /^builder was not started: /);
  assert.ok(said.includes(`${clone} is the repository's main worktree (its git directory is the repository itself)`), said);
  assert.ok(said.includes(`git -C ${clone} worktree add -b <branch> <dir>`), said);
  assert.match(said, /omit owns_worktree/);

  // A folder inside it is the same checkout.
  const nested = await refusal(b, { kind: FAKE_KIND, name: 'builder', cwd: path.join(clone, 'docs') });
  assert.ok(nested.includes(`${clone} is the repository's main worktree`), nested);
  assert.ok(nested.includes(`to start the child in ${path.join(clone, 'docs')} without the claim`), nested);

  // Without the claim, the child starts there as before.
  await runBellwetherTool(b.context, 'agent_spawn', { kind: FAKE_KIND, name: 'reader', cwd: clone });
  assert.equal(children(b.id)[0]?.ownsWorktree, undefined);
});

test('a linked worktree that holds the default branch is refused by that reason, and one on its own branch keeps the claim', async (t) => {
  const { root } = isolate(t, 'bw-claim-');
  const { shared, feat } = repositories(root);
  const b = await bench(t, 'claims-shared', root);

  const said = await refusal(b, { kind: FAKE_KIND, name: 'builder', cwd: shared });
  assert.ok(said.includes(`${shared} is the repository's main worktree (it has the default branch main checked out)`), said);

  const reply = await runBellwetherTool(b.context, 'agent_spawn', { kind: FAKE_KIND, name: 'builder', cwd: feat, owns_worktree: true });
  assert.equal(children(b.id)[0]?.ownsWorktree, true);
  assert.ok(reply.includes(`Retirement will remove its worktree ${feat}`), reply);
});

test('a resume that starts a new child is refused the same claim', async (t) => {
  const { root } = isolate(t, 'bw-claim-');
  const { clone } = repositories(root);
  const b = await bench(t, 'claims-on-resume', root);
  const said = await refusal(b, { resume: 'brand-new-session', kind: 'claude', name: 'fresh', cwd: clone });
  assert.match(said, /^fresh was not resumed: /);
  assert.ok(said.includes(`${clone} is the repository's main worktree`), said);
});

/** This machine and child-box, each with a home of its own, and the repositories on child-box. */
async function twoMachines(t: test.TestContext, session: string): Promise<Bench & Layout & { ssh: FakeSsh }> {
  const { root } = isolate(t, 'bw-claim-');
  const userHome = path.join(root, 'far');
  const home = path.join(userHome, '.bellwether');
  fs.mkdirSync(home, { recursive: true });
  const ssh = installFakeSsh(t, root, { 'child-box': { home, userHome } });
  t.after(async () => {
    await ssh.drop();
    await stopDaemonsUnder(root);
  });
  const remote = remoteOps(async (label) => ({ id: label, label, target: label, session: 'default', enabled: true }));
  return { ...(await bench(t, session, root, remote)), ...repositories(root), ssh };
}

const FAR_PI = { kind: 'pi', provider: 'example-provider', model: 'example-model', machine: 'child-box' };

test('the machine that runs the child judges its own directory, before anything is written on either machine', async (t) => {
  const b = await twoMachines(t, 'claims-far');
  const said = await refusal(b, { ...FAR_PI, name: 'far-builder', cwd: b.shared });
  assert.match(said, /^far-builder was not started: /);
  assert.ok(said.includes(`${b.shared} on machine child-box is the repository's main worktree (it has the default branch main checked out)`), said);
  assert.equal(b.ssh.remoteCalls().some((call) => call.argv[0] === 'relay-register'), false, 'nothing was registered there');

  const resumed = await refusal(b, { ...FAR_PI, resume: 'brand-new-session', name: 'far-fresh', cwd: b.clone });
  assert.ok(resumed.includes(`${b.clone} on machine child-box is the repository's main worktree`), resumed);
});

test('a linked worktree on another machine keeps the claim, and a spawn with no claim asks nothing there', async (t) => {
  const b = await twoMachines(t, 'claims-far-linked');
  await runBellwetherTool(b.context, 'agent_spawn', { ...FAR_PI, name: 'far-builder', cwd: b.feat, owns_worktree: true });
  assert.equal(children(b.id)[0]?.ownsWorktree, true);
  assert.deepEqual(b.ssh.remoteCalls().map((call) => call.argv[0]).slice(0, 2), ['relay-worktree', 'relay-register'], 'the question comes before the registration');

  const before = b.ssh.remoteCalls().length;
  await runBellwetherTool(b.context, 'agent_spawn', { ...FAR_PI, name: 'far-reader', cwd: b.clone });
  assert.equal(b.ssh.remoteCalls().slice(before).some((call) => call.argv[0] === 'relay-worktree'), false);
});

test('a machine whose Bellwether cannot judge the directory refuses the claim, and the refusal gives the release that can', async (t) => {
  const b = await twoMachines(t, 'claims-far-old');
  process.env['FAKE_BELLWETHER_LACKS'] = 'relay-worktree';
  t.after(() => {
    delete process.env['FAKE_BELLWETHER_LACKS'];
  });
  const said = await refusal(b, { ...FAR_PI, name: 'far-builder', cwd: b.feat });
  assert.match(said, /^far-builder was not started: /);
  assert.match(said, /relay-worktree came with Bellwether 0\.1\.48/);
  assert.match(said, /omit owns_worktree/);
});

/** A git that fails the way it does on a checkout another user owns. */
function failingGit(root: string): string {
  const dir = path.join(root, 'failing');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\necho "fatal: detected dubious ownership in repository" >&2\nexit 128\n', { mode: 0o755 });
  return dir;
}

test('a git that gives no answer refuses the claim as unchecked, and a directory in no repository keeps it', async (t) => {
  const { root } = isolate(t, 'bw-claim-');
  const { clone } = repositories(root);
  const b = await bench(t, 'claims-no-answer', root);
  const saved = process.env['PATH'];
  t.after(() => {
    process.env['PATH'] = saved;
  });
  process.env['PATH'] = `${failingGit(root)}${path.delimiter}${saved}`;
  const said = await refusal(b, { kind: FAKE_KIND, name: 'builder', cwd: clone });
  assert.match(said, /could not check that it is not a repository's main worktree: .*detected dubious ownership/);
  process.env['PATH'] = saved;

  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain);
  await runBellwetherTool(b.context, 'agent_spawn', { kind: FAKE_KIND, name: 'builder', cwd: plain, owns_worktree: true });
  assert.equal(children(b.id)[0]?.ownsWorktree, true);
});

test('a claim with no directory is refused, because a later one would go unchecked', async (t) => {
  const { root } = isolate(t, 'bw-claim-');
  const b = await bench(t, 'claims-nothing', root);
  assert.match(await refusal(b, { kind: FAKE_KIND, name: 'builder' }), /^builder was not started: owns_worktree claims the directory in cwd, and this call names none/);
});

test('a claim on a path that is not absolute is refused, because herdr would resolve it somewhere else', async (t) => {
  const b = await twoMachines(t, 'claims-relative');
  for (const cwd of ['main', '~/Source/x/main']) {
    assert.ok((await refusal(b, { kind: FAKE_KIND, name: 'builder', cwd })).includes(`owns_worktree claims ${cwd}, which is not an absolute path`));
    assert.ok((await refusal(b, { ...FAR_PI, name: 'far-builder', cwd })).includes(`owns_worktree claims ${cwd}, which is not an absolute path`));
  }
});

test('a directory this user cannot reach is refused as unchecked, not read as missing', { skip: process.getuid?.() === 0 }, async (t) => {
  const { root } = isolate(t, 'bw-claim-');
  const locked = path.join(root, 'locked');
  fs.mkdirSync(path.join(locked, 'main'), { recursive: true });
  const b = await bench(t, 'claims-locked', root);
  fs.chmodSync(locked, 0o000);
  try {
    assert.match(await refusal(b, { kind: FAKE_KIND, name: 'builder', cwd: path.join(locked, 'main') }), /could not check that it is not .*EACCES/);
  } finally {
    fs.chmodSync(locked, 0o755);
  }
});

test("the far machine asks the git its own machine file names, and that git's failure refuses the claim", async (t) => {
  const b = await twoMachines(t, 'claims-far-no-answer');
  const far = path.join(b.root, 'far');
  setMachineBinary('git', path.join(failingGit(b.root), 'git'), { home: path.join(far, '.bellwether'), env: { BELLWETHER_CONFIG: path.join(far, '.config', 'bellwether', 'config.json') } });
  const said = await refusal(b, { ...FAR_PI, name: 'far-builder', cwd: b.clone });
  assert.match(said, /on machine child-box, and Bellwether could not check that it is not .*detected dubious ownership/);
});
