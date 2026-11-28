// Tier 1: the id a Bellwether home keeps for its machine, and what it decides
// about a record (issue #309). A laptop whose mDNS hostname follows its DHCP
// lease printed MacBookPro-de-Nicolas-1848.local and later
// MacBookPro-de-Nicolas-1656.local, and a restart refused a session that had
// not moved.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { localMachineId, machineIdPath, sameMachine } from '../../src/core/machine-identity.ts';

function home(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-machine-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a home keeps one id for its machine, writes it private, and reads it back', (t) => {
  const dir = home(t);
  const id = localMachineId(dir);
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.equal(fs.readFileSync(machineIdPath(dir), 'utf8').trim(), id);
  assert.equal(fs.statSync(machineIdPath(dir)).mode & 0o777, 0o600);
  assert.equal(localMachineId(dir), id);
});

test('a record whose hostname followed its DHCP lease is this machine, because its machine id matches', (t) => {
  const dir = home(t);
  const id = localMachineId(dir);
  assert.equal(sameMachine({ host: 'MacBookPro-de-Nicolas-1848.local', machineId: id }, 'MacBookPro-de-Nicolas-1656.local', id), true);
});

test('a record from another machine stays another machine, even when its hostname matches this one', (t) => {
  const id = localMachineId(home(t));
  assert.equal(sameMachine({ host: 'MacBookPro-de-Nicolas-1656.local', machineId: 'another-machine-id' }, 'MacBookPro-de-Nicolas-1656.local', id), false);
});

test('a record an older release wrote answers by its hostname, which is all it has', () => {
  assert.equal(sameMachine({ host: 'laptop.local' }, 'laptop.local', 'this-one'), true);
  assert.equal(sameMachine({ host: 'laptop.local' }, 'other.local', 'this-one'), false, 'an older record whose name changed cannot be told apart, and is not claimed');
  assert.equal(sameMachine({ host: 'local' }, 'other.local', 'this-one'), true, "a record that names the machine as 'local' is this machine's");
});
