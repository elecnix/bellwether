// Tier 1: the teardown that `isolate` installs. A case can leave a process
// behind that keeps writing under its root, as a client-started daemon does,
// and the removal must still take the whole root away. This case failed on a
// release run with ENOTEMPTY, because the removal ran while that process was
// still creating files (issue #648).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isAlive } from '../../src/daemon/lock.ts';
import { isolate } from '../fixtures/isolated.ts';

test('a case whose process keeps writing under its root still has that root removed', async (t) => {
  const hooks: (() => unknown)[] = [];
  const { root, home } = isolate({ after: (fn: () => void) => { hooks.push(fn); } }, 'bellwether-teardown-');
  // A process that looks like the daemons `stopDaemonsUnder` finds, and writes
  // a file under the home until something stops it, the way a daemon writes
  // its lock and its log while a case ends.
  const scriptDir = path.join(root, 'daemon');
  fs.mkdirSync(scriptDir, { recursive: true });
  const script = path.join(scriptDir, 'main.js');
  fs.writeFileSync(script, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const home = path.dirname(process.argv[process.argv.indexOf("--socket") + 1]);',
    'for (;;) { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(path.join(home, "registry.json"), "{}"); }',
  ].join('\n'));
  const socket = path.join(home, 'daemon.sock');
  const writer = spawn(process.execPath, [script, '--socket', socket], { stdio: 'ignore' });
  t.after(() => {
    try {
      process.kill(writer.pid as number, 'SIGKILL');
    } catch {
      // The teardown stopped it already.
    }
  });

  const started = Date.now() + 5_000;
  while (!fs.existsSync(path.join(home, 'registry.json')) && Date.now() < started) await delay(10);
  assert.ok(fs.existsSync(path.join(home, 'registry.json')), 'the writer started');

  for (const hook of hooks) await hook();
  assert.equal(isAlive(writer.pid as number), false, 'the teardown stopped the process that writes under the root');
  assert.equal(fs.existsSync(root), false, 'the teardown removed the root');
});
