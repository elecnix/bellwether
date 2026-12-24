// Tier 1: whether the harness a bare start runs takes a session id
// (src/core/launch-session.ts). An unclear answer is never a yes, and a yes is
// kept only while the file stays the same. The harnesses are scripts in a
// directory of the case's own.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { requireHarness, type HarnessEntry } from '../../src/core/harnesses/index.ts';
import type { LaunchId } from '../../src/core/harnesses/types.ts';
import { flagGap, LAUNCH_ID_BINARY_ENV, sessionFlagIn } from '../../src/core/launch-session.ts';
import { fakeClaude } from '../fixtures/fake-claude.ts';

const entry: HarnessEntry = requireHarness('claude');
const spec = (entry.session as { launchId: LaunchId }).launchId;

function room(t: test.TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-session-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const only = (file: string): NodeJS.ProcessEnv => ({ PATH: process.env['PATH'], [LAUNCH_ID_BINARY_ENV]: file });

test('a claude that lists the flag takes an id, and no other answer is a yes', async (t) => {
  const root = room(t);
  assert.equal(await flagGap(entry, spec, only(fakeClaude(path.join(root, 'takes', 'claude'), 'takes').file)), undefined);
  for (const kind of ['lacks', 'fails', 'babbles', 'hangs'] as const) {
    const { file } = fakeClaude(path.join(root, kind, 'claude'), kind);
    assert.equal(await flagGap(entry, spec, only(file), kind === 'hangs' ? 200 : undefined), `${file} did not list --session-id in its help`, kind);
  }
  assert.equal(await flagGap(entry, spec, only('')), 'Bellwether found no claude to ask whether it takes --session-id');
});

test('it asks the first claude on the PATH, then the install directories', async (t) => {
  const root = room(t);
  const env = { PATH: `${path.join(root, 'here')}:/usr/bin:/bin`, HOME: root, BELLWETHER_HARNESS_DIRS: path.join(root, 'install') };
  const install = fakeClaude(path.join(root, 'install', 'claude'), 'takes');
  assert.equal(await flagGap(entry, spec, env), undefined, 'a service unit has a short PATH');
  assert.equal(install.asked(), 1);
  const here = fakeClaude(path.join(root, 'here', 'claude'), 'lacks');
  assert.equal(await flagGap(entry, spec, env), `${here.file} did not list --session-id in its help`);
});

test('a yes is kept for the same file only, and a no is asked again', async (t) => {
  const file = path.join(room(t), 'claude');
  const first = fakeClaude(file, 'takes');
  await flagGap(entry, spec, only(file));
  await flagGap(entry, spec, only(file));
  assert.equal(first.asked(), 1);
  // An update writes the same path again.
  const second = fakeClaude(file, 'lacks');
  assert.match((await flagGap(entry, spec, only(file))) ?? '', /did not list/);
  await flagGap(entry, spec, only(file));
  assert.equal(second.asked(), 3);
});

test("the caller's own session flags are found in every form, and a prompt's words are not", () => {
  for (const args of [['--session-id', 'x'], ['--session-id=x'], ['--resume'], ['-r', 'x'], ['--continue'], ['-c'], ['--fork-session'], ['--from-pr', '12'], ['--from-pr=12'], ['--teleport'], ['-pc']]) {
    assert.ok(sessionFlagIn(spec, args), args.join(' '));
  }
  for (const args of [undefined, [], ['--permission-mode', 'auto'], ['--', '--resume'], ['-p'], ['continue']]) assert.equal(sessionFlagIn(spec, args), undefined, String(args));
});
