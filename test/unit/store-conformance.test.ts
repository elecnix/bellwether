// The storage interface's conformance suite, run against backend 1 and against
// backends with one fault each. A case passes on backend 1, and fails on the
// backend that breaks its promise, which is what says the suite means
// something. docs/storage.md declares the promises and the one defect backend 1
// keeps, which the suite names rather than hides.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CONFORMANCE, jobRecord, skipReason, type StoreCase } from '../../src/core/store/conformance.ts';
import { schedulePath } from '../../src/core/paths.ts';
import { FILES_SELECTION, KNOWN_BACKENDS, STORE_INTERFACE, type Store } from '../../src/core/store/interface.ts';
import { openStore, readSelection, StoreRefused } from '../../src/core/store/index.ts';
import { FilesStore } from '../../src/core/store/files/store.ts';
import { FilesHarness, joiningAppend, LooseStore, StaleStore, tornWrite } from '../fixtures/store-harness.ts';

function run(harness: FilesHarness, entry: StoreCase): void {
  try {
    entry.run(harness);
  } finally {
    harness.cleanup();
  }
}

test('every promise in docs/storage.md has a case', () => {
  const promises = new Set(CONFORMANCE.map((entry) => entry.promise));
  for (const promise of ['ordering', 'atomicity', 'visibility', 'crash', 'once', 'no-stale-write']) {
    assert.ok(promises.has(promise as never), `the suite has no case for the ${promise} promise`);
  }
});

test('backend 1 keeps every promise', () => {
  const harness = new FilesHarness();
  const unkept: string[] = [];
  for (const entry of CONFORMANCE) {
    const why = skipReason(entry, FILES_SELECTION.backend);
    if (why) {
      unkept.push(entry.name);
      continue;
    }
    try {
      entry.run(harness);
    } catch (error) {
      assert.fail(`${entry.name} (${entry.promise}): ${(error as Error).message}`);
    } finally {
      harness.cleanup();
    }
  }
  assert.deepEqual(unkept, [], 'backend 1 marks no case unkept, now that an append starts its own line (issue #485)');
});

test('the suite fails a backend that writes a record in place', () => {
  const failures = failingCaseNames(new FilesHarness({ fault: tornWrite }));
  assert.deepEqual(failures, ['a record read during a write is the one before the call, never a half of either'], 'a reader that meets half a record breaks the visibility promise');
});

test('the suite fails a backend that changes a record from an older copy', () => {
  const failures = failingCaseNames(new FilesHarness({ make: (home, selection, io) => new StaleStore({ home, selection, io }) }));
  assert.deepEqual(failures, ['a change function runs against the record as it stands at the call'], 'a write that drops the sibling it never read breaks the no-stale-write promise');
});

test('the suite fails a backend that ignores a report receipt', () => {
  const failures = failingCaseNames(new FilesHarness({ make: (home, selection, io) => new LooseStore({ home, selection, io }) }));
  assert.deepEqual(
    failures,
    ['a report with a receipt applies once, and a retry says it was a duplicate', 'a report whose append stopped partway applies once when it is tried again'],
    'a report applied twice breaks the one-application promise',
  );
});

test('the suite fails a backend whose append joins the half line a crash left', () => {
  const failures = failingCaseNames(new FilesHarness({ fault: joiningAppend }));
  assert.deepEqual(
    failures,
    [
      'a report written after a call that stopped inside an append is readable',
      'a report whose append stopped partway applies once when it is tried again',
      'an event a crash stopped is neither in the inbox nor in the cursor, and the next commit reads whole',
    ],
    'an append that does not start its own line loses the line after a torn one, in the spool and in a watch inbox (issue #485)',
  );
});

function failingCaseNames(harness: FilesHarness): string[] {
  const failures: string[] = [];
  for (const entry of CONFORMANCE) {
    if (skipReason(entry, FILES_SELECTION.backend)) continue;
    try {
      run(harness, entry);
    } catch {
      failures.push(entry.name);
    }
  }
  return failures;
}

test('a job file is 0600 in a directory 0700, whatever the umask (issue #487)', () => {
  const before = process.umask();
  try {
    for (const mask of [0o022, 0o077, 0o777]) {
      // The home is made before the mask changes, because `mkdtemp` would make it with the mask too.
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-modes-'));
      process.umask(mask);
      try {
        const store = openStore(home);
        store.putJob(jobRecord('j1'));
        assert.equal(fs.statSync(path.join(home, 'schedules')).mode & 0o777, 0o700, `the directory keeps 0700 under umask ${mask.toString(8)}`);
        assert.equal(fs.statSync(schedulePath('j1', home)).mode & 0o777, 0o600, `the file keeps 0600 under umask ${mask.toString(8)}`);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
        process.umask(before);
      }
    }
  } finally {
    process.umask(before);
  }
});

test('a home that records no backend runs the files', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-store-selection-'));
  try {
    assert.deepEqual(readSelection(home), FILES_SELECTION);
    process.env['BELLWETHER_HOME'] = home;
    const store: Store = openStore(home);
    assert.equal(store.selection.backend, 'files');
    assert.deepEqual(store.check().selection, FILES_SELECTION);
  } finally {
    delete process.env['BELLWETHER_HOME'];
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('BELLWETHER_STORE overrides the file, and a backend this release lacks is refused', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-store-selection-'));
  try {
    fs.writeFileSync(path.join(home, 'store.json'), `${JSON.stringify({ interface: STORE_INTERFACE, backend: 'files', format: 4 })}\n`);
    assert.deepEqual(readSelection(home), { interface: STORE_INTERFACE, backend: 'files', format: KNOWN_BACKENDS.get('files') ?? 1 }, 'the selection file names the backend, and this release serves its own format');
    process.env['BELLWETHER_STORE'] = 'sqlite';
    assert.throws(() => readSelection(home), (error: Error) => error instanceof StoreRefused && error.message.includes('"sqlite"') && error.message.includes('files'), 'an unknown backend names the selection and the backends this release serves');
  } finally {
    delete process.env['BELLWETHER_STORE'];
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a selection file this release cannot read is refused before anything is written', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-store-selection-'));
  try {
    fs.writeFileSync(path.join(home, 'store.json'), `${JSON.stringify({ interface: 7, backend: 'sqlite', format: 1 })}\n`);
    assert.throws(() => readSelection(home), (error: Error) => error instanceof StoreRefused && error.message.includes('interface 7'));
    fs.writeFileSync(path.join(home, 'store.json'), 'not json');
    assert.throws(() => readSelection(home), (error: Error) => error instanceof StoreRefused && error.message.includes('store.json'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a store opened on a home is the store this process talks to there', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-store-selection-'));
  try {
    process.env['BELLWETHER_HOME'] = home;
    const store: Store = openStore(home);
    store.saveParent({
      schema: 2,
      id: 'p-one',
      harness: 'pi',
      session: 's',
      host: 'local',
      cwd: '/tmp',
      depth: 0,
      children: [],
      updatedAt: new Date(0).toISOString(),
    });
    const second = new FilesStore({ home, selection: FILES_SELECTION });
    assert.equal(second.parent('p-one')?.id, 'p-one', 'the file lands where a second process reads it');
  } finally {
    delete process.env['BELLWETHER_HOME'];
    fs.rmSync(home, { recursive: true, force: true });
  }
});
