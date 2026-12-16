// Tier 1: a process a test runner started never resolves its Bellwether home
// to the operator's own, with or without the isolation preload (issue #850).
// The preload guards sockets, not files, and a test file that runs without it
// never loads it at all: test/integration/workflow-far-step.test.ts, run as a
// bare `node --test`, wrote a workflow's holder record for its fake machine
// child-box into the operator's registry, and the operator's daemon dialled
// that machine for days. The refusal sits in bellwetherHome(), which every
// test loads through the sources it imports.
//
// Each probe only resolves the home and prints it. None writes, so a run on
// code without the guard prints the operator's path and fails the case,
// without touching that home.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { OperatorHomeInTest, bellwetherHome, startedByTestRunner } from '../../src/core/paths.ts';

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');
const paths = pathToFileURL(path.join(root, 'src/core/paths.ts')).href;
const operatorHome = path.resolve(os.userInfo().homedir, '.bellwether');

/** A probe that prints the home it resolves, or the name of the error it gets. */
function probe(dir: string, name: string): string {
  const file = path.join(dir, name);
  const resolve = "let out;\ntry { out = 'home ' + bellwetherHome(); } catch (error) { out = 'refused ' + error.name; }\nprocess.stdout.write(out + '\\n');\n";
  const head = `import { bellwetherHome } from ${JSON.stringify(paths)};\n`;
  fs.writeFileSync(file, name.endsWith('.test.mjs') ? `${head}import test from 'node:test';\ntest('probe', () => {\n${resolve}});\n` : head + resolve);
  return file;
}

/** The environment of a process that lost the home its test gave it: no BELLWETHER_HOME, and HOME back to the operator's. */
function lostEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: os.userInfo().homedir };
  delete env['BELLWETHER_HOME'];
  delete env['BELLWETHER_DAEMON_SOCKET'];
  // This file runs as a child of the unit runner; a nested runner that inherits it reports to that runner instead of running its file.
  delete env['NODE_TEST_CONTEXT'];
  return env;
}

async function output(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout, stderr } = await run(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { cwd: root, env });
    return stdout + stderr;
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string };
    return `${failed.stdout ?? ''}${failed.stderr ?? ''}`;
  }
}

test('a test file run with node --test and no preload cannot resolve the operator home', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-operator-home-'));
  const out = await output(['--test', '--test-concurrency=1', '--test-reporter=tap', probe(dir, 'far-step.test.mjs')], lostEnvironment());
  assert.match(out, /refused OperatorHomeInTest/, out);
  assert.doesNotMatch(out, new RegExp(`home ${operatorHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), out);
});

test('a test file run with plain node cannot resolve the operator home', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-operator-home-'));
  const out = await output([probe(dir, 'far-step.test.mjs')], lostEnvironment());
  assert.match(out, /refused OperatorHomeInTest/, out);
});

test('a process a test starts, a far daemon or a login shell, cannot resolve the operator home once it loses its own', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-operator-home-'));
  // A process a test starts inherits NODE_TEST_CONTEXT from the file's process.
  const lost = { ...lostEnvironment(), NODE_TEST_CONTEXT: 'child-v8' };
  assert.match(await output([probe(dir, 'daemon.mjs')], lost), /refused OperatorHomeInTest/);
  // One that rebuilt BELLWETHER_HOME from the operator's HOME is refused the same way.
  assert.match(await output([probe(dir, 'daemon.mjs')], { ...lost, BELLWETHER_HOME: path.join(os.userInfo().homedir, '.bellwether') }), /refused OperatorHomeInTest/);
  // A home the test gave it still resolves.
  const own = path.join(dir, 'own-home');
  assert.equal((await output([probe(dir, 'daemon.mjs')], { ...lost, BELLWETHER_HOME: own })).trim(), `home ${own}`);
});

test('a process no test runner started still resolves the operator home', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-operator-home-'));
  assert.equal((await output([probe(dir, 'daemon.mjs')], lostEnvironment())).trim(), `home ${operatorHome}`);
});

test('the runner markers, and this file keeps the home the preload gave it', () => {
  assert.equal(startedByTestRunner({ NODE_TEST_CONTEXT: 'child-v8' }, [], '/x/daemon.ts'), true);
  assert.equal(startedByTestRunner({}, ['--test'], '/x/a.ts'), true);
  assert.equal(startedByTestRunner({}, [], '/x/workflow-far-step.test.ts'), true);
  assert.equal(startedByTestRunner({}, [], '/x/bellwether'), false);
  assert.equal(startedByTestRunner({}, ['--import', 'x'], '/x/main.ts'), false);
  assert.notEqual(path.resolve(bellwetherHome()), operatorHome);
  assert.equal(new OperatorHomeInTest(operatorHome).name, 'OperatorHomeInTest');
});
