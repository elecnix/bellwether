// Tier 2: a parent session crossing to another machine takes its archive with
// it (issue #447). Two fake machines, joined by the fake ssh, run the real
// crossing verbs: the source exports the session, the destination writes the
// list and takes it, and its daemon starts the session in a tab its fake herdr
// made. The archived child then waits under the destination's home, where a
// resume by name finds it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archivedRecord, archiveChild, exitedIndex } from '../../src/core/exited.ts';
import { crossingFar } from '../../src/core/parent-crossing-far.ts';
import { crossParent } from '../../src/core/parent-crossing.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';
import { mutateParent, readParent } from '../../src/core/registry.ts';
import { resumableChild } from '../../src/core/resume.ts';
import { dir, harness, inHome, twoMachines } from '../fixtures/two-machines.ts';

const SESSION = 'mover';

/** The fake machines of this test, by the labels the cases use. */
const resolve = async (label: string) => {
  if (label !== 'box') throw new Error(`herdr has no saved machine ${label}`);
  return { id: label, label, target: label, session: 'default', enabled: true };
};

test('a parent crossing carries the archive, and the destination resumes the archived child by name', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  const cwd = dir(w.root, 'work');
  // The parent runs here, in a pane its herdr shows, with the conversation the crossing exports.
  const project = dir(w.here.claude, 'projects', claudeProjectDir(fs.realpathSync(cwd)));
  fs.writeFileSync(path.join(project, `${SESSION}.jsonl`), `${JSON.stringify({ type: 'user', version: '2.1.300', message: { role: 'user', content: 'start' } })}\n`);
  w.here.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: SESSION, agent_status: 'idle', cwd, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION } });
  mutateParent(w.parentId, (record) => {
    record.cwd = cwd;
    record.paneId = 'w1:p1';
    record.workspaceId = 'w1';
  });
  // A child that exited an hour ago, as the prune archived it.
  const exitedAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
  archiveChild(w.parentId, { id: 'child-gone', name: 'gone', kind: 'claude', harness: 'claude-code', paneId: 'w1:p3', host: 'local', cwd, startedAt: exitedAt, lastStatus: 'done', statusChangedAt: exitedAt, lastBusyAt: exitedAt, depth: 1, exitedAt, session: { kind: 'id', value: 'sess-gone' } }, { unreadBrief: false });

  await crossParent({ clientFor: w.deps.clientFor, endpointFor: w.deps.endpointFor, knownHosts: w.deps.knownHosts, far: crossingFar({ resolve }) }, w.parentId, { machine: 'box', cwd, acceptLoss: true });

  const there = inHome(w.box.home, () => ({ index: exitedIndex(w.parentId), kept: archivedRecord(w.parentId, 'child-gone'), record: readParent(w.parentId) }));
  assert.deepEqual(there.index.map((entry) => entry.id), ['child-gone'], "the archive waits under the destination's home");
  assert.equal(there.kept?.exitedAt, exitedAt, 'with the whole record the source held');
  assert.equal(there.kept?.session?.value, 'sess-gone', 'including the session a resume reopens');
  assert.equal(there.kept?.host, os.hostname(), 'the archived record names the machine it ran on, not the one that now serves the session');
  const found = inHome(w.box.home, () => resumableChild(there.record!, 'gone'));
  assert.equal(found?.id, 'child-gone', 'a resume by name finds it on the destination');
  assert.deepEqual(inHome(w.box.home, () => exitedIndex(w.parentId)), [], 'and the entry goes once the record holds the child again');
});

test('a session that arrives from another machine starts there, whatever runs in a pane that has the id an earlier failed restart left', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  const cwd = dir(w.root, 'work');
  const project = dir(w.here.claude, 'projects', claudeProjectDir(fs.realpathSync(cwd)));
  fs.writeFileSync(path.join(project, `${SESSION}.jsonl`), `${JSON.stringify({ type: 'user', version: '2.1.300', message: { role: 'user', content: 'start' } })}\n`);
  w.here.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: SESSION, agent_status: 'idle', cwd, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION } });
  mutateParent(w.parentId, (record) => {
    record.cwd = cwd;
    record.paneId = 'w1:p1';
    record.workspaceId = 'w1';
    record.restartFailed = { at: new Date().toISOString(), oldPane: 'w1:p7', session: SESSION, error: 'an example failure', reopen: 'by hand' };
  });
  // The destination has a pane of that id too, with a program herdr names no session for.
  w.box.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', agent_status: 'blocked' });
  await crossParent({ clientFor: w.deps.clientFor, endpointFor: w.deps.endpointFor, knownHosts: w.deps.knownHosts, far: crossingFar({ resolve }) }, w.parentId, { machine: 'box', cwd, acceptLoss: true });
  const there = inHome(w.box.home, () => readParent(w.parentId));
  assert.equal(there?.parentCrossingFailed, undefined);
  assert.equal(there?.restartFailed, undefined, 'the failure belongs to the machine the session left');
  assert.ok(w.box.world.panes.get(there?.paneId ?? '')?.agent, 'the session runs in a pane of its own there');
});
