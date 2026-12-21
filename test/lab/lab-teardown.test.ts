// Tier 3: a lab run that someone kills (issue #506). A run that receives
// SIGTERM or SIGINT stops its herdr server and every process under its root,
// and removes the root. A run that cannot, because it was killed outright,
// leaves a root the next startLab refuses to start beside, naming the command
// that removes it.
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { carryingVariable } from '../../scripts/test-run.ts';
import { hasHerdr, LAB_OWNER_FILE, startLab } from './herdr-lab.ts';

const run = promisify(execFile);
const skip = (await hasHerdr()) ? false : 'herdr is not on PATH';
const RUNNER = path.join(import.meta.dirname, 'lab-runner.ts');
const REAP = path.join(import.meta.dirname, '..', '..', 'scripts', 'lab-reap.ts');

/** Wait for a check to hold, within the lab's own bound for a start. */
async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

interface Started {
  runner: ChildProcess;
  root: string;
  /** The short directory that holds the lab's sockets, apart from its data. */
  sockets: string;
  herdr: number;
  daemon: number;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Every process on the machine whose environment has its home in the lab root: the lab's herdr, its panes and their daemons. */
function under(root: string): { pid: number; command: string }[] {
  return carryingVariable('HOME', root);
}

/** A base of the case's own under the test's temporary root, so the lab roots it leaves never sit beside another run's. */
function base(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-'));
  t.after(() => {
    for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir) : []) sweep(path.join(dir, entry));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** End every process under a root and remove it and its socket directory, whatever the case left. */
function sweep(root: string): void {
  for (const { pid } of under(root)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
  const sockets = socketsOf(root);
  if (sockets) fs.rmSync(sockets, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
}

/** The socket directory a lab root's owner file records. */
function socketsOf(root: string): string | undefined {
  try {
    return (JSON.parse(fs.readFileSync(path.join(root, LAB_OWNER_FILE), 'utf8')) as { sockets?: string }).sockets;
  } catch {
    return undefined;
  }
}

async function startRunner(t: test.TestContext, dir: string): Promise<Started> {
  const runner = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', RUNNER, dir], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  runner.stdout?.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
  const line = await until('the lab runner to start its lab', () => (out.includes('\n') ? out.split('\n')[0] : undefined));
  const started = JSON.parse(line) as Omit<Started, 'runner'>;
  t.after(() => {
    runner.kill('SIGKILL');
    sweep(started.root);
  });
  return { runner, ...started };
}

function exited(child: ChildProcess): Promise<NodeJS.Signals | number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.signalCode ?? child.exitCode);
  return new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal ?? code)));
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  test(`a lab run that receives ${signal} stops its herdr and the daemons under its root, and removes the root`, { skip }, async (t) => {
    const started = await startRunner(t, base(t));
    assert.ok(alive(started.herdr) && alive(started.daemon), 'the lab and its daemon run');
    started.runner.kill(signal);
    assert.equal(await exited(started.runner), signal, 'the run still ends on the signal it got');
    await until('the lab herdr and the daemon to end', () => !alive(started.herdr) && !alive(started.daemon));
    assert.deepEqual(under(started.root), [], 'no process in the table has its home in the lab root');
    assert.equal(fs.existsSync(started.root), false, 'the lab root is gone');
    assert.ok(started.sockets, 'the lab names its socket directory');
    assert.equal(fs.existsSync(started.sockets), false, 'and its socket directory is gone');
  });
}

test('a lab run killed outright leaves a root the next startLab reaps, naming it and what it ended, before it starts', { skip }, async (t) => {
  const dir = base(t);
  const started = await startRunner(t, dir);
  started.runner.kill('SIGKILL');
  await exited(started.runner);
  assert.equal(fs.existsSync(started.root), true, 'nothing ran to remove the root');
  const said = t.mock.method(console, 'log', () => undefined);
  const lab = await startLab({ base: dir });
  t.after(() => lab.stop());
  const line = said.mock.calls.map((call) => String(call.arguments[0])).find((text) => text.includes(started.root));
  assert.ok(line, 'startLab says which root it reaped');
  assert.match(line, /lab-stand-in-daemon/, 'and names the processes it ended');
  assert.deepEqual(under(started.root), [], 'it ended every process under the root');
  assert.equal(fs.existsSync(started.root), false, 'and removed the root');
  assert.ok(started.sockets && !fs.existsSync(started.sockets), 'and its socket directory');
  assert.ok(fs.existsSync(lab.socketPath), 'then started its own lab');
});

test('startLab leaves alone a root whose owner still runs and a root with no owner file, and starts beside them', { skip }, async (t) => {
  const dir = base(t);
  const started = await startRunner(t, dir);
  const unowned = fs.mkdtempSync(path.join(dir, 'bw-lab-'));
  const lab = await startLab({ base: dir });
  t.after(() => lab.stop());
  assert.ok(alive(started.herdr) && alive(started.daemon), 'the live run keeps its herdr and its daemon');
  assert.equal(fs.existsSync(started.root), true, 'and its root');
  assert.equal(fs.existsSync(unowned), true, 'a root with no owner file is not provably abandoned');
  // The command a person runs refuses the live root too.
  await assert.rejects(run(process.execPath, ['--disable-warning=ExperimentalWarning', REAP, started.root]), /still runs/);
  assert.equal(fs.existsSync(started.root), true);
});

test('startLab refuses a socket path over the platform limit before it starts anything, naming the path and its length', { skip }, async (t) => {
  const dir = base(t);
  const long = path.join(os.tmpdir(), 'x'.repeat(60), 'y'.repeat(60));
  fs.mkdirSync(long, { recursive: true });
  const saved = process.env['XDG_RUNTIME_DIR'];
  process.env['XDG_RUNTIME_DIR'] = long;
  t.after(() => {
    if (saved === undefined) delete process.env['XDG_RUNTIME_DIR'];
    else process.env['XDG_RUNTIME_DIR'] = saved;
  });
  await assert.rejects(
    (async () => {
      const lab = await startLab({ base: dir });
      await lab.stop();
    })(),
    (error: Error) => {
      assert.ok(error.message.includes(long), error.message);
      assert.match(error.message, /is \d+ bytes/, error.message);
      return true;
    },
  );
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing was left in the base');
  assert.deepEqual(fs.readdirSync(long), [], 'nor in the runtime directory');
});
