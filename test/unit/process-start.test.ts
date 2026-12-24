// Tier 1: which process a pid is (src/core/process-start.ts, issue #1023). A
// pid somebody wrote down counts only while the same process has it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { processParents, processStartTime, stillRuns } from '../../src/core/process-start.ts';

const own = processStartTime(process.pid) as string;

test('a process counts by its pid and its start time', () => {
  assert.equal(stillRuns(process.pid, { start: own }), true);
  assert.equal(stillRuns(process.pid, { start: '1' }), /^\d+$/.test(own) ? false : stillRuns(process.pid, {}));
});

test('a mark with no start time counts only for a process that already ran when it was made', () => {
  assert.equal(stillRuns(process.pid, { ranAt: Date.now() }), true);
  assert.equal(stillRuns(process.pid, { ranAt: Date.now() - 86_400_000 }), false);
  assert.equal(stillRuns(process.pid, { start: 'Thu Dec 24 12:00:00 2026', ranAt: Date.now() }), true);
  assert.equal(stillRuns(process.pid, {}), false);
});

test('a process that ended does not count, not even while its parent has yet to collect it', async (t) => {
  // The shell starts a process that ends at once, and never waits for it.
  const shell = spawn('/bin/sh', ['-c', 'sleep 0.2 & echo $!; exec sleep 60'], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => shell.kill('SIGKILL'));
  const pid = Number(await new Promise<string>((resolve) => shell.stdout.setEncoding('utf8').once('data', resolve)));
  const start = processStartTime(pid);
  assert.equal(processParents().get(pid), shell.pid);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(stillRuns(pid, { start, ranAt: Date.now() }), false);
});
