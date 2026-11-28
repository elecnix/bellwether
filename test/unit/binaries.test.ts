// Tier 1: where a harness Bellwether runs may sit, beyond PATH (issue #309).
// pi's installer keeps each Node build under ~/.local/share/pi-node on macOS,
// and a move that looked only on PATH reported a pi that runs eleven sessions
// as missing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executables, installCandidates } from '../../src/core/binaries.ts';

/** A scratch home holding an executable at `file`, and nothing else. */
function executable(t: test.TestContext, file: string): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-binaries-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const target = path.join(home, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return home;
}

test('pi is found in the Node build its installer keeps under the pi-node directory', (t) => {
  const home = executable(t, '.local/share/pi-node/node-22.20.0-darwin-arm64/bin/pi');
  const candidates = installCandidates('pi', { HOME: home });
  const found = path.join(home, '.local/share/pi-node/node-22.20.0-darwin-arm64/bin/pi');
  assert.ok(candidates.includes(found), `the candidates do not name ${found}:\n${candidates.join('\n')}`);
  assert.ok(executables(candidates).includes(found), 'the file exists and is executable, so its candidates must find it');
});

test('the newest pi-node build is tried first, as nvm is', (t) => {
  const home = executable(t, '.local/share/pi-node/node-20.0.0-darwin-arm64/bin/pi');
  fs.mkdirSync(path.join(home, '.local/share/pi-node/node-24.0.0-darwin-arm64/bin'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local/share/pi-node/node-24.0.0-darwin-arm64/bin/pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const names = installCandidates('pi', { HOME: home }).filter((candidate) => candidate.includes('pi-node'));
  assert.deepEqual(names.map((name) => name.replace(home, '')), [
    '/.local/share/pi-node/node-24.0.0-darwin-arm64/bin/pi',
    '/.local/share/pi-node/node-20.0.0-darwin-arm64/bin/pi',
  ]);
});

test('a pi-node directory that holds no pi is not reported as one', (t) => {
  const home = executable(t, '.local/share/pi-node/node-22.20.0-darwin-arm64/bin/node');
  const piNode = installCandidates('pi', { HOME: home }).filter((candidate) => candidate.includes('pi-node'));
  assert.deepEqual(executables(piNode), [], 'a directory that holds node and no pi yields no pi');
});

test('BELLWETHER_HARNESS_DIRS still replaces the install directories', () => {
  assert.deepEqual(installCandidates('pi', { HOME: '/home/someone', BELLWETHER_HARNESS_DIRS: '/only/here' }), ['/only/here/pi']);
});
