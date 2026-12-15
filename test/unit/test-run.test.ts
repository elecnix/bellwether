// Tier 1: the test runner bounds each file (issue #583). node --test bounds a
// test and never a file, so a file whose tests pass but which leaves a handle
// open stalls the whole run. These cases run scripts/test-run.ts on fixture
// files and fail when a file can outlive its bound, when the failure leaves
// out the file's name or its handles, or when a process a file started keeps
// running after the file ends.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { carryingVariable, parseArgs } from '../../scripts/test-run.ts';

const root = path.resolve(import.meta.dirname, '../..');
const runner = path.join(root, 'scripts', 'test-run.ts');
const preload = path.join(root, 'test', 'fixtures', 'isolation.ts');

/** A directory of fixture test files, removed when the case ends. */
function fixtures(t: test.TestContext, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-test-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

/** Run the runner on the files under `dir`, with the given bound, and give its exit code, output and time. */
function runOn(dir: string, fileTimeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; output: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', runner, '--concurrency=2', `--file-timeout=${fileTimeoutMs}`, '--test-timeout=20000', '--import', preload, '--disable-warning=ExperimentalWarning', `${dir}/*.test.mjs`],
      { cwd: root, timeout: 60_000, env },
      (error, stdout, stderr) => resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, output: `${stdout}${stderr}`, ms: Date.now() - started }),
    );
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('a file that passes its one test and leaves an interval running fails the run inside its bound, by name, with its handles', async (t) => {
  const dir = fixtures(t, {
    'open-interval.test.mjs': "import test from 'node:test';\ntest('passes, and leaves an interval running', () => { setInterval(() => {}, 1000); });\n",
    'fine.test.mjs': "import test from 'node:test';\ntest('passes and ends', () => {});\n",
  });
  const run = await runOn(dir, 2_000);
  assert.equal(run.code, 1, run.output);
  assert.ok(run.ms < 15_000, `the run took ${run.ms} ms, so the bound did not hold`);
  assert.match(run.output, /✖ \S*open-interval\.test\.mjs did not exit within its bound of 2 s/);
  assert.match(run.output, /\[test-run\] open handles: \[[^\]]*"Timeout"/, 'the handles that keep the file open');
  assert.match(run.output, /2 files, 1 passed, 1 failed\.\n {2}✖ \S*open-interval\.test\.mjs: ended at its bound/);
  assert.match(run.output, /✔ \S*fine\.test\.mjs/);
});

test('a process a file started, detached from it, ends with the file', async (t) => {
  const dir = fixtures(t, {});
  const pidFile = path.join(dir, 'daemon.pid');
  fs.writeFileSync(
    path.join(dir, 'leaves-daemon.test.mjs'),
    [
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      "import test from 'node:test';",
      "test('starts a detached process, as a client starts a daemon', () => {",
      `  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });`,
      '  child.unref();',
      `  fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      '});',
      '',
    ].join('\n'),
  );
  const run = await runOn(dir, 20_000);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => {
    if (alive(pid)) process.kill(pid, 'SIGKILL');
  });
  assert.equal(run.code, 0, run.output);
  assert.equal(alive(pid), false, `process ${pid} outlived the file that started it`);
  assert.match(run.output, /leaves-daemon\.test\.mjs left 1 process running, which the runner ended:\n {2}\S*node -e setInterval/);
});

test('a failing test fails the run and names its file', async (t) => {
  const dir = fixtures(t, { 'red.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert';\ntest('fails', () => assert.equal(1, 2));\n" });
  const run = await runOn(dir, 20_000);
  assert.equal(run.code, 1, run.output);
  assert.match(run.output, /1 file, 0 passed, 1 failed\.\n {2}✖ \S*red\.test\.mjs\n/);
});

test('each file learns the per-test timeout it runs under, so a wait can take its deadline from the suite (issue #481)', async (t) => {
  const dir = fixtures(t, { 'deadline.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert';\ntest('sees it', () => assert.equal(process.env.BELLWETHER_TEST_TIMEOUT_MS, '20000'));\n" });
  const run = await runOn(dir, 20_000);
  assert.equal(run.code, 0, run.output);
});

test('the runner passes test flags to each file and refuses a flag it does not know', () => {
  const parsed = parseArgs(['--concurrency=3', '--file-timeout', '5000', '--test-timeout=100', '--import', './a.ts', '--test-name-pattern=x', 'test/**/*.test.ts']);
  assert.deepEqual(parsed, { concurrency: 3, fileTimeoutMs: 5000, nodeFlags: ['--test-timeout=100', '--import', './a.ts', '--test-name-pattern=x'], patterns: ['test/**/*.test.ts'] });
  assert.throws(() => parseArgs(['--concurrency=0', 'a.test.ts']), /positive whole number/);
  assert.throws(() => parseArgs(['--fast', 'a.test.ts']), /does not know --fast/);
  assert.throws(() => parseArgs(['--concurrency=2']), /at least one file/);
});

/** An empty temporary directory for one run, removed when the case ends. */
function scratch(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-scratch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a root a file makes under the temporary directory and never removes is gone once the file ends (issue #605)', async (t) => {
  const dir = fixtures(t, {
    'keeps-root.test.mjs': "import test from 'node:test';\nimport fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\ntest('makes a root and forgets it', () => { fs.writeFileSync(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kept-')), 'f'), 'x'); });\n",
  });
  const tmp = scratch(t);
  const run = await runOn(dir, 20_000, { ...process.env, TMPDIR: tmp });
  assert.equal(run.code, 0, run.output);
  assert.deepEqual(fs.readdirSync(tmp), [], 'the preload owns every root a file makes, and removes it with its own');
});

test('a file whose exit leaves its temporary root behind fails by name, with what it left (issue #605)', async (t) => {
  const dir = fixtures(t, {
    'late-write.test.mjs': "import test from 'node:test';\nimport fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nconst at = os.tmpdir();\nprocess.on('exit', () => { fs.mkdirSync(at, { recursive: true }); fs.writeFileSync(path.join(at, 'written-late'), 'x'); });\ntest('passes', () => {});\n",
  });
  const tmp = scratch(t);
  const run = await runOn(dir, 20_000, { ...process.env, TMPDIR: tmp });
  assert.equal(run.code, 1, run.output);
  assert.match(run.output, /✖ \S*late-write\.test\.mjs left its temporary root \S+ behind, holding written-late/);
  assert.deepEqual(fs.readdirSync(tmp), [], 'the runner removes what the file left');
});

test('a file that fails on a full temporary directory says the quota, not the code, is at fault (issue #605)', async (t) => {
  const dir = fixtures(t, {
    'quota.test.mjs': "import test from 'node:test';\ntest('writes a stub', () => { const error = new Error('EDQUOT: disk quota exceeded, write'); error.code = 'EDQUOT'; throw error; });\n",
  });
  const run = await runOn(dir, 20_000);
  assert.equal(run.code, 1, run.output);
  assert.match(run.output, /✖ \S*quota\.test\.mjs failed on a full disk: a write returned EDQUOT, so the quota on \S+ ran out\. The failure says nothing about the code/);
});

test("macOS reads the process table from ps -E, whose listing of every environment outgrows a 1 MiB buffer on a busy machine", (t) => {
  // A process table with no environ file sends the lookup to ps, as on macOS.
  const bin = scratch(t);
  const marker = 'BELLWETHER_TEST_RUN_TOKEN=token-1';
  // 600 processes with 4 kB of environment each list 2.4 MB, which a machine that runs agents passes.
  const filler = 'X'.repeat(4_000);
  fs.writeFileSync(
    path.join(bin, 'ps'),
    `#!/bin/sh\ni=0\nwhile [ $i -lt 600 ]; do printf '%s /bin/zsh BIG=%s\\n' "$((i + 100))" '${filler}'; i=$((i + 1)); done\nprintf '99999 /usr/local/bin/node -e setInterval HOME=/x ${marker} TERM=y\\n'\n`,
    { mode: 0o755 },
  );
  const before = process.env['PATH'];
  process.env['PATH'] = `${bin}${path.delimiter}${before ?? ''}`;
  t.after(() => {
    process.env['PATH'] = before;
  });
  assert.deepEqual(carryingVariable('BELLWETHER_TEST_RUN_TOKEN', 'token-1', path.join(bin, 'no-proc')), [{ pid: 99999, command: '/usr/local/bin/node -e setInterval HOME=/x' }]);
});
