// Tier 1: the programs the daemon runs, gh, git and ssh, found the way a
// daemon a service unit started can find them (issue #551). A unit's PATH is
// short, so the daemon also reads the login shell's PATH once at its start,
// and the machine file can name each program outright.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { binariesLines, forgetMachineBinaries, locateTool, resolveMachineBinaries, toolPath } from '../../src/core/machine-binaries.ts';
import { machineConfigPath } from '../../src/core/machine-file.ts';
import { isolate } from '../fixtures/isolated.ts';

interface Room {
  root: string;
  env: NodeJS.ProcessEnv;
  /** A directory only the login shell's PATH holds. */
  loginBin: string;
}

function room(t: test.TestContext): Room {
  const { root } = isolate(t, 'bellwether-binaries-');
  const loginBin = path.join(root, 'login-bin');
  const unitBin = path.join(root, 'unit-bin');
  fs.mkdirSync(loginBin, { recursive: true });
  fs.mkdirSync(unitBin, { recursive: true });
  // A login shell whose profile adds loginBin, as a shell profile adds ~/.local/bin or Homebrew.
  const shell = path.join(root, 'login-shell');
  fs.writeFileSync(shell, `#!/bin/sh\nPATH="${loginBin}:$PATH"\nexport PATH\nshift 2\nexec /bin/sh -c "$1"\n`, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: unitBin, SHELL: shell, BELLWETHER_HARNESS_DIRS: '' };
  t.after(() => forgetMachineBinaries());
  return { root, env, loginBin };
}

function program(dir: string, name: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return file;
}

test('a gh only the login shell can see is found at the start, and every later run uses that file', async (t) => {
  const space = room(t);
  const gh = program(space.loginBin, 'gh');
  assert.equal(toolPath('gh', space.env), 'gh', 'before the start, the bare name');
  const found = await resolveMachineBinaries(space.env);
  assert.deepEqual(found.gh, { path: gh, via: 'login shell' });
  assert.equal(toolPath('gh', space.env), gh);
});

test('a program on the inherited PATH stays a bare name, so the PATH of each run decides', async (t) => {
  const space = room(t);
  const unitGit = program(path.join(space.root, 'unit-bin'), 'git');
  const found = await resolveMachineBinaries(space.env);
  assert.deepEqual(found.git, { path: unitGit, via: 'PATH' });
  assert.equal(toolPath('git', space.env), 'git');
});

test('the machine file names a program outright, and a name that is not an executable is an error, never a search', async (t) => {
  const space = room(t);
  program(space.loginBin, 'gh');
  const chosen = program(path.join(space.root), 'my-gh');
  const file = machineConfigPath(space.env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ binaries: { gh: chosen, ssh: path.join(space.root, 'missing-ssh') } }));
  assert.deepEqual(await locateTool('gh', space.env), { path: chosen, via: 'machine file' });
  assert.equal(toolPath('gh', space.env), chosen, 'read at each call, with no start needed');
  const ssh = await locateTool('ssh', space.env);
  assert.ok('error' in ssh && ssh.error.includes(`${file} names ssh as ${path.join(space.root, 'missing-ssh')}, which is not an executable file`), JSON.stringify(ssh));
});

test('a program found nowhere names each place the lookup tried', async (t) => {
  const space = room(t);
  const env = { ...space.env, PATH: path.join(space.root, 'unit-bin') };
  const found = await locateTool('gh', env);
  assert.ok('error' in found);
  assert.match(found.error, /no gh found: .*machine file .* names none; the PATH this process inherited .* has none; the login shell .* has none on its PATH/);
  assert.match(found.error, /"binaries": \{"gh": "\/path\/to\/gh"\}/);
});

test('doctor gives one line per program the daemon recorded, a warning that names the cost for one it found nowhere, and nothing without a daemon', () => {
  const lines = binariesLines({ gh: { error: 'no gh found: the PATH this process inherited (/usr/bin) has none' }, git: { path: '/usr/bin/git', via: 'PATH' }, ssh: { path: '/usr/bin/ssh', via: 'PATH' } }, true);
  assert.equal(lines.length, 3);
  assert.match(lines[0] ?? '', /^warn  binaries: the daemon cannot run gh, so retirement cannot find a merged pull request.*no gh found/);
  assert.match(lines[1] ?? '', /^ok    binaries: the daemon runs git from \/usr\/bin\/git, found through its PATH/);
  assert.match(binariesLines(undefined, true)[0] ?? '', /predates 0\.1\.36/);
  assert.deepEqual(binariesLines(undefined, false), []);
});
