// The tree a case writes in outlives the hook that removes it (issue #468).
// Node runs `t.after` hooks in the order they were registered, and a case
// makes its tree before it starts the processes that write inside it, so a
// removal that trusts that order lands ahead of the stops. These cases hold
// the two orders the fixture meets: hooks and writers the case registers
// after the tree, and a writer that appears after the tree was removed once.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { removeTree, tree } from '../fixtures/tree.ts';

/** A process that writes inside `root` until it is stopped, and leaves a `bye` behind as it goes. */
async function busyWriter(root: string): Promise<ChildProcess> {
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const root = process.argv[1];
    let n = 0;
    const write = () => {
      try {
        fs.mkdirSync(path.join(root, 'w'), { recursive: true });
        fs.writeFileSync(path.join(root, 'w', String(++n)), 'x'.repeat(4096));
      } catch {}
    };
    write();
    setInterval(write, 5);
    process.stdout.write('ready\\n');
    process.on('SIGTERM', () => {
      try { fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(path.join(root, 'bye'), 'bye'); } catch {}
      process.exit(0);
    });
  `;
  const child = spawn(process.execPath, ['-e', script, root], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('ready')) resolve();
    });
    child.once('exit', (code) => reject(new Error(`the writer exited with ${code}`)));
  });
  return child;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  await gone;
}

/** A writer that writes one file `delayMs` after it is asked, then exits. */
async function lateWriter(root: string, delayMs: number): Promise<ChildProcess> {
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const [root, after] = process.argv.slice(1);
    process.stdout.write('ready\\n');
    setTimeout(() => {
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, 'late'), 'late');
      process.exit(0);
    }, Number(after));
  `;
  const child = spawn(process.execPath, ['-e', script, root, String(delayMs)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('ready')) resolve();
    });
    child.once('exit', (code) => reject(new Error(`the writer exited with ${code}`)));
  });
  return child;
}

test('a hook the case registers later runs before the removal, so the tree is still there for it', async (t) => {
  // The order two-machines.ts and its cases meet: the tree first, the stops
  // second. A removal that trusts the registration order runs first and leaves
  // those hooks with a tree that is already gone.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-tree-hooks-'));
  const cleanup = tree(t, root);
  const saw: boolean[] = [];
  t.after(() => {
    saw.push(fs.existsSync(root));
  });
  t.after(async () => {
    saw.push(fs.existsSync(root));
    await cleanup.remove();
    assert.deepEqual(saw, [true, true], 'each hook registered after the tree still saw it');
    assert.equal(fs.existsSync(root), false, 'the removal ran after them');
  });
});

let writerRoot = '';

test('the removal stops a writer the case stops in a later hook, so the tree does not come back', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-tree-writer-'));
  writerRoot = root;
  const cleanup = tree(t, root);
  const writer = await busyWriter(root);
  cleanup.writer(() => stop(writer));
  t.after(() => stop(writer));
  t.after(async () => {
    await cleanup.remove();
    assert.equal(fs.existsSync(root), false, 'the tree is gone while the case still runs its last hook');
  });
  // A moment of writing, so a removal ahead of the stop meets a live writer.
  await delay(50);
});

test('the case before this one left no tree behind, and the writer\'s last write went with it', () => {
  assert.equal(fs.existsSync(writerRoot), false, `the tree ${writerRoot} came back after its removal`);
  assert.equal(fs.existsSync(path.join(writerRoot, 'bye')), false, "the writer's last write did not outlive the removal");
});

test('a writer that lands after the tree was removed makes the removal pass again, and the tree stays gone', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-tree-late-'));
  // Not registered as a writer: the tree's removal cannot know about it, so it
  // must wait out the write it can see rather than trust one successful walk.
  const writer = await lateWriter(root, 20);
  await removeTree(root);
  await stop(writer);
  assert.equal(fs.existsSync(root), false, 'the tree did not come back');
});

