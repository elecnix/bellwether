// The lab's pi case loads Bellwether's pi extension into whichever pi comes
// first on PATH. An old pi there, such as 0.61.1 from a stale
// ~/node_modules/.bin, lacks the extension API the case relies on, so the case
// used to run and fail in a way that pointed at the code under test. These
// cases put a fake `pi` on PATH that reports a version and fails anything else,
// so they need no real pi: a pi older than the floor makes the case skip and
// say why, and a pi at or past it is accepted.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { PI_LAB_FLOOR, piAvailability } from '../lab/harness-probe.ts';

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');

/** A directory holding a fake `pi` that prints `version` for --version and fails on anything else. */
function fakePi(t: test.TestContext, version: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-fake-pi-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = `#!/bin/sh\nif [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi\necho 'fake pi: this is not a real pi' >&2\nexit 1\n`;
  fs.writeFileSync(path.join(dir, 'pi'), script, { mode: 0o755 });
  return dir;
}

test('the lab skips its pi case, and says why, when the pi on PATH is older than the floor', { timeout: 90_000 }, async (t) => {
  const dir = fakePi(t, '0.61.1');
  // First on PATH, so the lab finds this pi and not the machine's own, and the
  // rest kept, so node, git and herdr stay reachable to the case.
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: [dir, process.env['PATH']].filter(Boolean).join(path.delimiter) };
  // This file runs as a child of the unit runner, and a runner that inherits
  // the variable would act as a child too.
  delete env['NODE_TEST_CONTEXT'];
  // TAP, so this case reads one shape whether or not the runner has a
  // terminal: the spec reporter's tick and the TAP header line both carry the
  // case's title, and only the TAP result line carries its skip reason.
  const args = ['--test', '--test-reporter=tap', '--test-concurrency=1', '--import', './test/fixtures/isolation.ts', '--disable-warning=ExperimentalWarning', '--test-name-pattern=^pi calls', 'test/lab/plugin-tools-lab.test.ts'];
  let output: string;
  try {
    const { stdout, stderr } = await run(process.execPath, args, { cwd: root, env, timeout: 60_000 });
    output = stdout + stderr;
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    assert.fail(`the lab file failed with ${failed.code} under an old pi, where it should skip:\n${failed.stdout ?? ''}${failed.stderr ?? ''}`);
  }
  const line = output.split('\n').find((text) => /^ok \d+ - pi calls a plugin tool/.test(text));
  assert.ok(line !== undefined, `the pi case skipped, with its reason:\n${output}`);
  assert.match(line, / # SKIP /);
  assert.match(line, new RegExp(`pi 0\\.61\\.1 at ${path.join(dir, 'pi').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is older than ${PI_LAB_FLOOR.replace(/\./g, '\\.')}`));
});

test('a pi at or past the floor is accepted, by its resolved path', async (t) => {
  for (const version of [PI_LAB_FLOOR, '1.7.0', '2.0.0-beta.1']) {
    const dir = fakePi(t, version);
    assert.deepEqual(await piAvailability({ PATH: dir }), { skip: false, binary: path.join(dir, 'pi'), version });
  }
});

test('a pi one patch below the floor is refused with the version, the path and the floor', async (t) => {
  const [major, minor, patch] = PI_LAB_FLOOR.split('.').map(Number) as [number, number, number];
  assert.ok(patch > 0, 'the floor has a patch to step below');
  const below = `${major}.${minor}.${patch - 1}`;
  const dir = fakePi(t, below);
  const answer = await piAvailability({ PATH: dir });
  assert.ok(answer.skip, 'refused');
  assert.match(answer.skip, new RegExp(`^pi ${below.replace(/\./g, '\\.')} at .* is older than ${PI_LAB_FLOOR.replace(/\./g, '\\.')}`));
});

test('a pi whose --version prints no version is refused, quoting what it printed', async (t) => {
  const dir = fakePi(t, 'not a version');
  const answer = await piAvailability({ PATH: dir });
  assert.ok(answer.skip, 'refused');
  assert.match(answer.skip, /printed no version: not a version/);
});

test('no pi on PATH is refused as missing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-no-pi-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(await piAvailability({ PATH: dir }), { skip: 'no pi on PATH' });
});
