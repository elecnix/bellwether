// Tier 2: a pane herdr moved keeps its old HERDR_PANE_ID in the processes
// inside it (issue #788). A call from such a session names the old id while
// the child's record holds the new one, and the daemon accepts the call when
// herdr resolves both to one terminal. Two terminals still refuse, and the
// refusal names the command that still works from the child's shell.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { readParent, emptyParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { spoolPath } from '../../src/core/paths.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord, SpoolReport } from '../../src/core/types.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';

const OLD = 'w1:pA';
const NEW = 'w2:p2';
const LATER = 'w3:p9';
const OTHER = 'w9:p9';
const SESSION = '3f1c2a9e-0000-4000-8000-00000000c1a0';

/** A pane herdr answers for: one terminal, whatever id the caller names. */
function pane(paneId: string, terminalId: string, session?: string): unknown {
  return {
    pane_id: paneId,
    workspace_id: paneId.split(':')[0],
    tab_id: `${paneId.split(':')[0]}:t1`,
    terminal_id: terminalId,
    agent_status: 'idle',
    ...(session === undefined ? {} : { agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: session } }),
  };
}

/**
 * The herdr after the move: the old id resolves to the pane as herdr names it
 * now, and an id herdr does not know is refused the way herdr refuses it.
 */
function moved(respond: (paneId: string) => unknown) {
  return (request: RecordedRequest) => {
    if (request.method !== 'pane.get') return undefined;
    const answer = respond(request.params['pane_id'] as string);
    if (answer === undefined) return { error: { code: 'pane_not_found', message: `pane ${request.params['pane_id'] as string} not found` } };
    return { result: { type: 'pane_info', pane: answer } };
  };
}

function scratch(t: test.TestContext): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-moved-'));
  const saved = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = root;
  t.after(() => {
    if (saved === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = saved;
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function child(paneId: string, herdr: string): ChildRecord {
  const at = new Date().toISOString();
  return { id: 'c-moved', name: 'moved', kind: 'claude', harness: 'claude-code', paneId, host: LOCAL_HOST, paneHerdr: herdr, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: SESSION } };
}

/** The reporting session's own context, dialing the fake herdr the child's record links. */
function context(herdr: FakeHerdr): ToolContext {
  const parentId = saveParent(emptyParent('claude-code', 'moved-child-session', '/work', { depth: 1 })).id;
  const client = new HerdrClient({ socketPath: herdr.socketPath });
  return { client, clientFor: async () => client, parentId, watcher: new Watcher({ client, parentId, onEntries: () => {} }) };
}

function spool(parentId: string): SpoolReport[] {
  const file = spoolPath(parentId);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as SpoolReport);
}

test('a report from a moved pane reaches its parent, under the pane herdr names now', async (t) => {
  scratch(t);
  const herdr = await startFakeHerdr({ respond: moved((id) => (id === OLD || id === NEW ? pane(NEW, 'term_one') : undefined)) });
  t.after(() => herdr.stop());
  const parent = saveParent(emptyParent('claude-code', 'moved-parent', '/work', { paneId: 'w1:p0' }));
  upsertChild(parent.id, child(NEW, herdr.socketPath));
  const text = await runBellwetherTool(context(herdr), 'parent_report', { status: 'done', text: 'shipped' }, { childId: 'c-moved', paneId: OLD });
  assert.match(text, /Reported done to the parent/);
  assert.equal(spool(parent.id)[0]?.paneId, NEW);
  assert.equal(readParent(parent.id)?.children[0]?.paneId, NEW, 'the record keeps herdr\'s current id');
});

test('a record left on an older id takes the one herdr reports when the call proves the move', async (t) => {
  scratch(t);
  const herdr = await startFakeHerdr({ respond: moved((id) => (id === OLD || id === NEW || id === LATER ? pane(LATER, 'term_one') : undefined)) });
  t.after(() => herdr.stop());
  const parent = saveParent(emptyParent('claude-code', 'stale-record', '/work'));
  upsertChild(parent.id, child(NEW, herdr.socketPath));
  await runBellwetherTool(context(herdr), 'parent_report', { status: 'progress', text: 'halfway' }, { childId: 'c-moved', paneId: OLD });
  assert.equal(readParent(parent.id)?.children[0]?.paneId, LATER);
  assert.equal(spool(parent.id)[0]?.paneId, LATER);
});

test('an id herdr no longer holds is matched by the session it reports in the caller\'s pane', async (t) => {
  scratch(t);
  const herdr = await startFakeHerdr({ respond: moved((id) => (id === OLD ? pane(NEW, 'term_one', SESSION) : undefined)) });
  t.after(() => herdr.stop());
  const parent = saveParent(emptyParent('claude-code', 'session-match', '/work'));
  upsertChild(parent.id, child(LATER, herdr.socketPath));
  await runBellwetherTool(context(herdr), 'parent_report', { status: 'done', text: 'shipped' }, { childId: 'c-moved', paneId: OLD });
  assert.equal(readParent(parent.id)?.children[0]?.paneId, NEW);
});

test('two different terminals still refuse, naming the shell command that works', async (t) => {
  scratch(t);
  const herdr = await startFakeHerdr({ respond: moved((id) => (id === OLD ? pane(NEW, 'term_one') : id === OTHER ? pane(OTHER, 'term_two') : undefined)) });
  t.after(() => herdr.stop());
  const parent = saveParent(emptyParent('claude-code', 'still-a-mismatch', '/work'));
  upsertChild(parent.id, child(NEW, herdr.socketPath));
  await assert.rejects(runBellwetherTool(context(herdr), 'parent_report', { status: 'done', text: 'x' }, { childId: 'c-moved', paneId: OTHER }), (error: Error) => {
    assert.match(error.message, /c-moved.*w2:p2.*w9:p9/s);
    assert.match(error.message, /bellwether report --child c-moved/);
    return true;
  });
  assert.deepEqual(spool(parent.id), []);
  assert.equal(readParent(parent.id)?.children[0]?.paneId, NEW, 'a refused call changes nothing');
});
