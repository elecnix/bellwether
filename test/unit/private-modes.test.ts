// Parent records, outboxes and spools hold what agents tell each other, so
// each is 0600 in a 0700 directory whatever the umask, and a home a release
// before the fix wrote under a wider mode is tightened (issue #487).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { outboxDir, outboxPath, parentsDir, registryPath, spoolDir, spoolPath } from '../../src/core/paths.ts';
import { tightenHome } from '../../src/core/private-modes.ts';
import { parentRecord } from '../../src/core/store/conformance.ts';
import { openStore } from '../../src/core/store/index.ts';

const mode = (file: string): string => (fs.statSync(file).mode & 0o777).toString(8);

function withUmask<T>(mask: number, run: (home: string) => T): T {
  const before = process.umask();
  // The home is made before the mask changes, because `mkdtemp` would take the mask too.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-private-'));
  process.umask(mask);
  try {
    return run(home);
  } finally {
    process.umask(before);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function writeAll(home: string): void {
  const store = openStore(home);
  store.saveParent(parentRecord('p1'));
  store.offerOutbox('p1', { childId: 'c1', name: 'child-c1', kind: 'pi', paneId: 'w1:p1', event: 'idle', text: 'text', at: '2026-01-01T00:00:00.000Z' });
  store.appendReport({ parentId: 'p1', childId: 'c1', childName: 'child-c1', status: 'progress', text: 'a report', seq: 1 });
}

test('a parent record, an outbox and a spool are 0600 in 0700 directories under umask 022', () => {
  for (const mask of [0o022, 0o002, 0o077]) {
    withUmask(mask, (home) => {
      writeAll(home);
      for (const dir of [parentsDir(home), outboxDir(home), spoolDir(home)]) assert.equal(mode(dir), '700', `${path.basename(dir)}/ under umask ${mask.toString(8)}`);
      for (const file of [registryPath('p1', home), outboxPath('p1', home), spoolPath('p1', home)]) assert.equal(mode(file), '600', `${path.basename(file)} under umask ${mask.toString(8)}`);
    });
  }
});

/** A home as a release before the fix left it under umask 022. */
function wideHome(home: string): void {
  writeAll(home);
  for (const dir of [home, parentsDir(home), outboxDir(home), spoolDir(home)]) fs.chmodSync(dir, 0o755);
  for (const file of [registryPath('p1', home), outboxPath('p1', home), spoolPath('p1', home)]) fs.chmodSync(file, 0o644);
}

test('the next write of a wide record, outbox or spool tightens it and its directory', () => {
  withUmask(0o022, (home) => {
    wideHome(home);
    writeAll(home);
    for (const dir of [parentsDir(home), outboxDir(home), spoolDir(home)]) assert.equal(mode(dir), '700', path.basename(dir));
    for (const file of [registryPath('p1', home), outboxPath('p1', home), spoolPath('p1', home)]) assert.equal(mode(file), '600', path.basename(file));
  });
});

test('tightenHome narrows the home, its three directories and every file in them, and names what it changed', () => {
  withUmask(0o022, (home) => {
    wideHome(home);
    fs.writeFileSync(path.join(spoolDir(home), 'p2.jsonl'), '{}\n', { mode: 0o664 });
    const changed = tightenHome(home);
    assert.equal(mode(home), '700', 'the home');
    for (const dir of [parentsDir(home), outboxDir(home), spoolDir(home)]) assert.equal(mode(dir), '700', path.basename(dir));
    for (const file of [registryPath('p1', home), outboxPath('p1', home), spoolPath('p1', home), path.join(spoolDir(home), 'p2.jsonl')]) assert.equal(mode(file), '600', path.basename(file));
    assert.ok(changed.includes(spoolPath('p1', home)), 'the list names each path it changed');
    assert.deepEqual(tightenHome(home), [], 'a second pass changes nothing');
  });
});

test('tightenHome leaves a narrower mode alone and skips a home it cannot find', () => {
  withUmask(0o022, (home) => {
    writeAll(home);
    fs.chmodSync(registryPath('p1', home), 0o400);
    tightenHome(home);
    assert.equal(mode(registryPath('p1', home)), '400', 'a mode with no group or other bits stays');
    assert.deepEqual(tightenHome(path.join(home, 'missing')), []);
  });
});
