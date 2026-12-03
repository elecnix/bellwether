// Tier 2: what a person reads before a bellwether command refuses (issues #569
// and #570). The help says which verbs answer from the machine alone and which
// act for a parent registry, a verb's own --help answers without a registry or a
// daemon, a shell's own registry carries the host a hello needs, and the help
// for spawn --parent says the id must be one of this machine's parents.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { emptyParent, saveParent } from '../../src/core/registry.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { isolate } from '../fixtures/isolated.ts';

const CLI = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

function run(args: string[], env: NodeJS.ProcessEnv, cwd = process.cwd()): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

/** A shell's environment as a non-interactive ssh gives it: no HOSTNAME, and no parent named by a session. */
function shellEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, BELLWETHER_DEBUG: '', ...extra };
  delete env['HOSTNAME'];
  delete env['BELLWETHER_PARENT'];
  return env;
}

function parentFiles(home: string): string[] {
  const dir = path.join(home, 'parents');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')) : [];
}

test('the help says which verbs answer from the machine and which act for a parent registry', async (t) => {
  isolate(t, 'bellwether-cli-help-');
  const { status, stdout } = await run(['help'], shellEnv());
  assert.equal(status, 0);
  const lines = stdout.split('\n');
  const machine = lines.findIndex((line) => /^Without a parent registry/.test(line));
  const registry = lines.findIndex((line) => /^For a parent registry/.test(line));
  assert.ok(machine > 0, stdout);
  assert.ok(registry > machine, stdout);
  assert.match(lines[registry] ?? '', /--parent ID/);
  assert.match(lines[registry] ?? '', /bellwether parents/);
  assert.match(lines[registry] ?? '', /BELLWETHER_PARENT/);
  const section = (from: number, to: number): string => lines.slice(from, to).join('\n');
  for (const verb of ['channels', 'parents', 'doctor', 'version', 'report', 'adopt']) assert.match(section(machine, registry), new RegExp(`^  ${verb}\\b`, 'm'), `${verb} answers without a registry`);
  for (const verb of ['spawn', 'list', 'read', 'send', 'stop', 'restart', 'move', 'teleport', 'free']) assert.match(section(registry, lines.length), new RegExp(`^  ${verb}\\b`, 'm'), `${verb} acts for a registry`);
});

test('a verb\'s --help prints its own lines and writes no registry', async (t) => {
  const { home } = isolate(t, 'bellwether-cli-help-');
  for (const verb of ['free', 'list', 'teleport', 'spawn']) {
    const { status, stdout, stderr } = await run([verb, '--help'], shellEnv());
    assert.equal(status, 0, stderr);
    assert.match(stdout, new RegExp(`^  ${verb} `, 'm'), stdout);
    assert.doesNotMatch(stdout, /^ {2}channels /m, 'only the verb\'s own lines');
    assert.doesNotMatch(stderr, /invalid_hello/);
  }
  assert.deepEqual(parentFiles(home), [], 'help writes no parent registry');
});

test('spawn --help says --parent must be one of this machine\'s parents', async (t) => {
  isolate(t, 'bellwether-cli-help-');
  const { stdout } = await run(['spawn', '--help'], shellEnv());
  const line = stdout.split('\n').find((entry) => /^ +--parent ID/.test(entry));
  assert.ok(line, stdout);
  assert.match(line, /this machine/);
  assert.match(line, /`bellwether parents`/);
  assert.match(line, /another machine/);
});

test('spawn --help says --args repeats, one harness argument per flag', async (t) => {
  isolate(t, 'bellwether-cli-help-');
  const { stdout } = await run(['spawn', '--help'], shellEnv());
  const line = stdout.split('\n').find((entry) => /^ +--args ARG/.test(entry));
  assert.ok(line, stdout);
  assert.match(line, /repeat/);
  assert.match(line, /--args -e --args PATH/);
  assert.match(stdout, /\[--args ARG\]\.\.\./);
});

test('an id no registry here holds is refused as a parent of this machine it is not', async (t) => {
  isolate(t, 'bellwether-cli-help-');
  const { status, stderr } = await run(['spawn', '--parent', 'pi-from-elsewhere', '--name', 'probe'], shellEnv());
  assert.notEqual(status, 0);
  assert.match(stderr, /^bellwether spawn: no parent pi-from-elsewhere on this machine/m);
  assert.match(stderr, /`bellwether parents`/);
  assert.match(stderr, /another machine/);
});

test('list from a shell with no HOSTNAME acts for the shell\'s own registry, whose record names this host', async (t) => {
  const { root, home } = isolate(t, 'bellwether-cli-help-');
  const herdr = await startFakeHerdr();
  t.after(() => herdr.stop());
  const daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), home, idleMs: 300_000, log: () => {} });
  t.after(async () => {
    await daemon.close();
  });
  const folder = path.join(root, 'work');
  fs.mkdirSync(folder);
  const { status, stdout, stderr } = await run(['list'], shellEnv({ HERDR_SOCKET_PATH: herdr.socketPath }), folder);
  assert.doesNotMatch(stderr, /invalid_hello/);
  assert.equal(status, 0, stderr);
  assert.ok(stdout.length > 0);
  const record = JSON.parse(fs.readFileSync(path.join(home, 'parents', `pi-cli-work.json`), 'utf8')) as { host: string };
  assert.ok(record.host.length > 0, 'the record names the host');
  assert.equal(fs.existsSync(path.join(home, 'parents', 'cli-work.json')), false, 'the record is named as the daemon names a session\'s registry');
  // A record an earlier release wrote holds the empty $HOSTNAME, and the command fills it rather than refusing (issue #569).
  saveParent({ ...emptyParent('pi', 'hand-made', folder), host: '' });
  const older = await run(['list', '--parent', 'pi-hand-made'], shellEnv({ HERDR_SOCKET_PATH: herdr.socketPath }), folder);
  assert.doesNotMatch(older.stderr, /invalid_hello/);
  assert.equal(older.status, 0, older.stderr);
});

test('a registry record with no session is refused by the CLI, which names the field', async (t) => {
  isolate(t, 'bellwether-cli-help-');
  saveParent({ ...emptyParent('pi', 'hand-made', '/work'), session: '' });
  const { status, stderr } = await run(['list', '--parent', 'pi-hand-made'], shellEnv());
  assert.notEqual(status, 0);
  assert.match(stderr, /^bellwether list: /m);
  assert.doesNotMatch(stderr, /invalid_hello/);
  assert.match(stderr, /pi-hand-made/);
  assert.match(stderr, /no session/);
  assert.match(stderr, /`bellwether parents`/);
});
