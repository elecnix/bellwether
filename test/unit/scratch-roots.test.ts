// Tier 1: the watch and plugin tests leave nothing in the temporary directory.
// Each made a root with mkdtemp under /tmp and never removed it, and 2,679 of
// them filled a per-user quota on the tmpfs, which stopped every shell the
// agent ran. Their roots now sit under the preload's ISOLATION_ROOT, which the
// preload removes when the process exits, even after a failure. This case runs
// those files with a temporary directory of its own and fails on anything
// left in it afterwards.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** The files whose roots once outlived their run. */
const FILES = ['test/unit/watch-plugins.test.ts', 'test/unit/watch-host.test.ts', 'test/unit/worktree-recover.test.ts', 'test/unit/resume-service.test.ts'];

test('the watch and plugin tests leave no root in the temporary directory, passing or failing', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-roots-'));
  try {
    const run = spawnSync(process.execPath, ['--test', '--test-concurrency=2', '--import', './test/fixtures/isolation.ts', '--disable-warning=ExperimentalWarning', ...FILES], { cwd: ROOT, env: { ...process.env, TMPDIR: scratch }, encoding: 'utf8', timeout: 120_000 });
    assert.equal(run.status, 0, `the files under test failed:\n${run.stdout.slice(-2_000)}`);
    assert.deepEqual(fs.readdirSync(scratch), [], 'each root these files made is gone once they exit');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('a TMPDIR inside the checkout is refused with a sentence, before any case runs (issue #579)', (t) => {
  const inside = fs.mkdtempSync(path.join(ROOT, '.tmpdir-'));
  t.after(() => fs.rmSync(inside, { recursive: true, force: true }));
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bw-inside-')), 'one.test.mjs');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  fs.writeFileSync(file, "import test from 'node:test';\ntest('passes', () => {});\n");
  const run = spawnSync(process.execPath, ['--test', '--test-concurrency=1', '--import', './test/fixtures/isolation.ts', '--disable-warning=ExperimentalWarning', file], { cwd: ROOT, env: { ...process.env, TMPDIR: inside }, encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(run.status, 0);
  assert.match(`${run.stdout}${run.stderr}`, /TMPDIR is .*\.tmpdir-\S*, inside the checkout .*, where a test's scripts load as ES modules under its package\.json\. Point TMPDIR outside the checkout/);
});

test('no test file makes a root under a literal /tmp, which the preload does not own (issue #605)', () => {
  // The literal may be the first argument itself, or the first argument of a path.join or path.resolve inside it.
  const literal = /\b(?:mkdtempSync|mkdtemp|mkdirSync)\(\s*(?:path\.(?:join|resolve)\(\s*)?[\x27"`]\/tmp\b/;
  const found: string[] = [];
  for (const file of fs.globSync('test/**/*.ts', { cwd: ROOT })) {
    fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').forEach((line, i) => {
      if (literal.test(line)) found.push(`${file}:${i + 1}`);
    });
  }
  assert.deepEqual(found, [], 'make the root under os.tmpdir(), which the preload points inside its own root');
});
