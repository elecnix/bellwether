// Tier 1: the name a session goes by. A parent record keeps the name its own
// harness gives the agent behind it, so a viewer of the fleet names a session
// rather than reading a session id prefix. A child record keeps its own name
// under placement's rule, from the name herdr reports in its pane.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parentNamed } from '../../src/core/placement.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { ownAgentName } from '../../src/integrations/pi/extension.ts';

function scratch(t: test.TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-name-'));
  const saved = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = root;
  t.after(() => {
    process.env['BELLWETHER_HOME'] = saved;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('a session whose harness gives it a name carries that name on its record', () => {
  const record = emptyParent('pi', 'session-1', '/work');
  parentNamed(record, 'ember-otter-12');
  assert.equal(record.agentName, 'ember-otter-12');
});

test('a session with no name carries none, and never an empty string', () => {
  const record = emptyParent('pi', 'session-1', '/work');
  parentNamed(record, undefined);
  assert.equal('agentName' in record, false, 'a name that was never given leaves no field');
  parentNamed(record, '   ');
  assert.equal('agentName' in record, false, 'a blank name leaves no field');
  parentNamed(record, '');
  assert.equal('agentName' in record, false);
  parentNamed(record, '  ember-otter-12  ');
  assert.equal(record.agentName, 'ember-otter-12', 'a name arrives without the space around it');
  parentNamed(record, '');
  assert.equal(record.agentName, 'ember-otter-12', 'a blank name is no information, so it keeps the one it has');
});

test('a name survives the registry file, and a record written before the field reads back without it', (t) => {
  scratch(t);
  const named = emptyParent('pi', 'session-1', '/work');
  parentNamed(named, 'ember-otter-12');
  saveParent(named);
  assert.equal(readParent(named.id)?.agentName, 'ember-otter-12');

  const older = emptyParent('pi', 'session-2', '/work');
  saveParent(older);
  const read = readParent(older.id);
  assert.ok(read);
  assert.equal('agentName' in read, false);
});

test('the name a session reports is the one its own harness gave it, never an inherited one', () => {
  // pi runs the extension loaded with -e before the extension that mints the
  // session's name, so the value in the environment at that moment can be the
  // name of the session that started this one. Only a session name that
  // carries the value makes it this session's own.
  assert.equal(ownAgentName('ember-otter-12', 'ember-otter-12'), 'ember-otter-12');
  assert.equal(ownAgentName('ember-otter-12: fix the spawn', 'ember-otter-12'), 'ember-otter-12');
  assert.equal(ownAgentName('  ember-otter-12  ', 'ember-otter-12'), 'ember-otter-12');
  assert.equal(ownAgentName('some-task', 'elder-heron-7'), undefined, 'a session name that carries another name');
  assert.equal(ownAgentName(undefined, 'elder-heron-7'), undefined, 'a session with no name yet');
  assert.equal(ownAgentName('ember-otter-12', undefined), undefined, 'a session whose harness told it nothing');
  assert.equal(ownAgentName('ember-otter-12', '   '), undefined);
  assert.equal(ownAgentName('ember-otter-12', 'ember-otter-120'), undefined, 'a longer name is another name');
});
