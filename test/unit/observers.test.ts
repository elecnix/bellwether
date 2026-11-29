// Tier 1: an observer's record and its token (issue #332). A token is shown
// once and stored only as a hash, the record is mode 0600, and a name is
// refused rather than escaped into a path.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { addObserver, listObservers, observerDoctorLines, observerPath, observersDir, readObserver, removeObserver, verifyObserver } from '../../src/core/observers.ts';

test('an added observer verifies its token and stores only its hash', () => {
  const { record, token } = addObserver('dash');
  assert.match(token, /^bwo_/);
  assert.equal(record.name, 'dash');
  assert.equal(record.tokenHash.length, 64);
  const file = observerPath('dash');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(token), 'the file holds a hash, never the token');
  assert.equal(verifyObserver('dash', token)?.name, 'dash');
  assert.equal(verifyObserver('dash', `${token}x`), undefined);
  assert.equal(verifyObserver('dash', ''), undefined);
  assert.equal(verifyObserver('nobody', token), undefined);
  assert.deepEqual(listObservers().map((entry) => entry.name), ['dash']);
});

test('an observer name is a name, never a path', () => {
  for (const name of ['../escape', 'a/b', '', '-lead', 'x'.repeat(65)]) assert.throws(() => observerPath(name), /not an observer name/);
  assert.equal(readObserver('../escape'), undefined);
});

test('adding a taken name is refused, so a token is never replaced under someone', () => {
  const first = addObserver('a');
  const second = addObserver('b');
  assert.throws(() => addObserver('a'), /already exists/);
  assert.equal(verifyObserver('a', first.token)?.name, 'a');
  assert.equal(verifyObserver('b', second.token)?.name, 'b');
});

test('a removed observer verifies nothing, and its file is gone', () => {
  const { token } = addObserver('gone');
  assert.equal(removeObserver('gone'), true);
  assert.equal(removeObserver('gone'), false);
  assert.equal(verifyObserver('gone', token), undefined);
  assert.equal(fs.existsSync(path.join(observersDir(), 'gone.json')), false);
});

test('doctor names each observer and whether it watches now', () => {
  addObserver('one');
  addObserver('two');
  const records = listObservers().filter((record) => record.name === 'one' || record.name === 'two');
  const lines = observerDoctorLines(records, [{ name: 'two', connectedAt: '2026-11-29T02:00:00.000Z', machines: ['box'] }]);
  assert.match(lines.find((line) => line.includes('observer one')) ?? '', /not connected/);
  assert.match(lines.find((line) => line.includes('observer two')) ?? '', /watching since 2026-11-29T02:00:00.000Z machines box/);
  assert.match(observerDoctorLines(records, undefined)[0] ?? '', /did not say whether it watches/);
  // A connection whose record was removed is still named until its stream ends.
  assert.match(observerDoctorLines(records.filter((record) => record.name === 'one'), [{ name: 'two', connectedAt: '2026-11-29T02:00:00.000Z' }]).find((line) => line.includes('observer two')) ?? '', /observer two is connected, but its record is gone/);
});
