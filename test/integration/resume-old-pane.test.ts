// Tier 2: agent_spawn with resume, on a child whose own pane still has a
// program in it. herdr names no session for a harness at a startup question,
// and none at all for some harnesses. After a /clear it names a session the
// child's record doesn't have yet. Each case asks for the child by its name
// and counts the harnesses that started. The last cases start a session that
// stops on a question in a pane the undo leaves open, and ask for it again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { localMachineId } from '../../src/core/machine-identity.ts';
import { emptyParent, listParents, mutateParent, readParent, saveParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import { restartFailureLines, restartParent } from '../../src/core/restart.ts';
import { resumeSession } from '../../src/core/session-resume.ts';
import { archiveChild } from '../../src/core/exited.ts';
import { sessionSeen } from '../../src/core/incarnation.ts';
import { hostName } from '../../src/core/spawn.ts';
import { createHerdrService } from '../../src/daemon/service.ts';
import { claudeTranscriptPath } from '../../src/core/transcript.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { harnessStarts, startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakePane } from '../fixtures/fake-world.ts';
import { CLAUDE_EMPTY, PERMISSION_DIMMED } from '../fixtures/ghost-screens.ts';
import { isolate } from '../fixtures/isolated.ts';

async function rig(t: test.TestContext) {
  const { root } = isolate(t, 'bellwether-old-pane-');
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  const client = new HerdrClient({ socketPath: fake.socketPath });
  const parentId = saveParent(emptyParent('claude-code', 'example-lead', root, { workspaceId: 'w1' })).id;
  const context: ToolContext = { client, clientFor: async () => client, parentId, watcher: new Watcher({ client, parentId, onEntries: () => {} }) };
  const spawn = (args: Record<string, unknown>): Promise<string> => runBellwetherTool(context, 'agent_spawn', args).catch((error: Error) => error.message);
  const restart = (target: string): Promise<string> => runBellwetherTool(context, 'agent_restart', { target }).catch((error: Error) => error.message);
  const child = (): ChildRecord | undefined => readParent(parentId)?.children[0];
  return { root, world, fake, client, parentId, spawn, restart, child, starts: () => harnessStarts(fake).length };
}

type Rig = Awaited<ReturnType<typeof rig>>;

/** A root session with a record of its own that names no pane, and its transcript. */
function root(it: Rig): ParentRecord {
  const transcript = claudeTranscriptPath('sess-root', it.root);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '{}\n');
  return saveParent(emptyParent('claude-code', 'sess-root', it.root, { workspaceId: 'w1', host: hostName(), machineId: localMachineId() }));
}

function worker(cwd: string, extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  return { id: 'child-worker', name: 'worker', kind: 'claude', harness: 'claude-code', paneId: 'w1:p3', tabId: 'w1:t3', host: LOCAL_HOST, cwd, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, session: { kind: 'id', value: 'sess-1' }, depth: 1, ...extra };
}

const OTHER = { agent: 'claude', kind: 'id' as const, source: 'herdr:claude', value: 'sess-2' };
const PANE = { pane_id: 'w1:p3', tab_id: 'w1:t3', name: 'worker' };

/** What runs in the pane of a child whose record has it running. */
const RUNS: readonly { name: string; pane: Partial<FakePane>; record?: Partial<ChildRecord>; says?: RegExp }[] = [
  { name: 'the session a /clear started', pane: { agent: 'claude', agent_status: 'idle', agent_session: OTHER }, says: /^worker was not resumed: herdr names session sess-2 in pane w1:p3, and the record of worker has it running there with session sess-1\. .*left the record as it was\.$/ },
  { name: 'its harness at a startup question', pane: { agent: 'claude', agent_status: 'blocked' } },
  { name: 'a program herdr has not recognized', pane: { agent_status: 'unknown', foreground: 'program' } },
  { name: 'codex, for which herdr names no session', pane: { agent: 'codex', agent_status: 'idle' }, record: { kind: 'codex', harness: 'codex' } },
  { name: 'kilo, for which herdr names no session', pane: { agent: 'kilo', agent_status: 'idle' }, record: { kind: 'kilo', harness: 'kilo' } },
];

for (const { name, pane, record, says } of RUNS) {
  test(`a resume by name starts nothing beside ${name} in the child's pane`, async (t) => {
    const it = await rig(t);
    it.world.add({ ...PANE, ...pane });
    upsertChild(it.parentId, worker(it.root, record));
    const answer = await it.spawn({ resume: 'worker' });
    t.diagnostic(answer);
    assert.equal(it.starts(), 0, `the resume started a second copy, and answered: ${answer}`);
    assert.equal(it.child()?.paneId, 'w1:p3', 'the record keeps the pane the child runs in');
    assert.equal(it.child()?.exitedAt, undefined, 'and has it running');
    assert.match(answer, says ?? /^worker was not resumed: .* runs in pane w1:p3, where worker last ran, and herdr names no session there\./);
  });
}

test('a resume by name starts the child again once its pane closed, or is back at its shell', async (t) => {
  for (const pane of [undefined, { agent_status: 'unknown' as const, foreground: 'shell' as const }]) {
    await t.test(pane ? 'at its shell' : 'closed', async (t) => {
      const it = await rig(t);
      if (pane) it.world.add({ ...PANE, ...pane });
      upsertChild(it.parentId, worker(it.root));
      const answer = await it.spawn({ resume: 'worker' });
      assert.equal(it.starts(), 1, answer);
    });
  }
});

test('a resume by name starts an exited child though another session runs in its old pane', async (t) => {
  const it = await rig(t);
  it.world.add({ ...PANE, agent: 'claude', agent_status: 'idle', agent_session: OTHER });
  upsertChild(it.parentId, worker(it.root, { exitedAt: new Date().toISOString() }));
  const answer = await it.spawn({ resume: 'worker' });
  assert.equal(it.starts(), 1, answer);
  assert.equal(it.world.panes.get('w1:p3')?.agent_session?.value, 'sess-2', 'and leaves that pane alone');
});

/** The next harness that starts stops on a question Bellwether has no answer for, in a pane somebody has moved to another tab by then. */
function stopsInMovedPane(it: Awaited<ReturnType<typeof rig>>, meanwhile?: () => void): () => string {
  const before = new Set(it.world.panes.keys());
  const answer = it.world.answer.bind(it.world);
  let opened = '';
  it.world.answer = (request) => {
    const said = answer(request);
    if (!opened) {
      for (const pane of it.world.panes.values()) {
        if (before.has(pane.pane_id) || !pane.agent) continue;
        opened = pane.pane_id;
        meanwhile?.();
        delete pane.agent_session;
        Object.assign(pane, { screen: PERMISSION_DIMMED, agent_status: 'blocked', tab_id: 'w1:t90' });
      }
    }
    return said;
  };
  return () => opened;
}

test('a session agent_spawn could not start is not started again beside the pane that stayed open', async (t) => {
  const it = await rig(t);
  const transcript = claudeTranscriptPath('sess-root', it.root);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '{}\n');
  const own = saveParent(emptyParent('claude-code', 'sess-root', it.root, { workspaceId: 'w1', host: hostName(), machineId: localMachineId() }));
  const opened = stopsInMovedPane(it);
  const failed = await it.spawn({ resume: 'sess-root', kind: 'claude', name: 'back', cwd: it.root });
  t.diagnostic(failed);
  assert.match(failed, /something may still run in it/);
  assert.equal(it.world.panes.get(opened())?.agent, 'claude', 'the harness it started still waits there');
  assert.equal(it.starts(), 1);
  const again = await resumeSession(it.client, own.id, { sessionReportMs: 200 }).catch((error: Error) => error.message);
  assert.equal(it.starts(), 1, `the resume started a second copy, and answered: ${again}`);
  assert.ok(again.includes(opened()), again);
  const line = restartFailureLines(listParents()).join('\n');
  assert.match(line, /^fail  start: session claude-code-sess-root /);
  assert.doesNotMatch(line, /restart/);
  // Once somebody closed that pane, the session starts again and the failure goes.
  it.world.panes.delete(opened());
  const then = await resumeSession(it.client, own.id, { sessionReportMs: 200 }).catch((error: Error) => error.message);
  assert.equal(it.starts(), 2, then);
  assert.equal(readParent(own.id)?.restartFailed, undefined);
});

test('a session that came back while its start failed keeps its own record', async (t) => {
  const it = await rig(t);
  const own = saveParent(emptyParent('claude-code', 'sess-root', it.root, { workspaceId: 'w1', host: hostName(), machineId: localMachineId(), paneId: 'w1:p2', disconnectedAt: new Date(Date.now() - 60_000).toISOString() }));
  // The look finds the pane on the record closed, and the session's hello lands while the start is under way.
  const opened = stopsInMovedPane(it, () => {
    mutateParent(own.id, (record) => {
      record.paneId = 'w1:p44';
      delete record.disconnectedAt;
    });
  });
  const failed = await it.spawn({ resume: 'sess-root', kind: 'claude', name: 'back', cwd: it.root });
  assert.match(failed, /something may still run in it/);
  assert.ok(opened());
  assert.equal(readParent(own.id)?.paneId, 'w1:p44');
  assert.equal(readParent(own.id)?.restartFailed, undefined);
});

test('a child a resume could not start is not started again beside the pane that stayed open', async (t) => {
  const it = await rig(t);
  upsertChild(it.parentId, worker(it.root, { exitedAt: new Date().toISOString() }));
  const opened = stopsInMovedPane(it);
  const failed = await it.spawn({ resume: 'worker' });
  t.diagnostic(failed);
  assert.match(failed, /something may still run in it/);
  assert.equal(it.world.panes.get(opened())?.agent, 'claude', 'the harness it started still waits there');
  assert.equal(it.starts(), 1);
  const again = await it.spawn({ resume: 'worker' });
  assert.equal(it.starts(), 1, `the resume started a second copy, and answered: ${again}`);
  assert.ok(again.includes(opened()), again);
  assert.equal(it.child()?.paneId, 'w1:p3', 'the record of the run before stays');
  assert.equal(it.child()?.restartFailed?.told, true, 'the caller got the error, so no event repeats it');
  assert.match(restartFailureLines(listParents()).join('\n'), /^fail  start: worker \(child child-worker of /);
  it.world.panes.delete(opened());
  const then = await it.spawn({ resume: 'worker' });
  assert.equal(it.starts(), 2, then);
  assert.equal(it.child()?.restartFailed, undefined);
});

test('a resume by name starts nothing while herdr does not say what runs in the pane', async (t) => {
  for (const exited of [false, true]) {
    await t.test(exited ? 'of an ended child' : 'of a running child', async (t) => {
      const it = await rig(t);
      it.world.add({ ...PANE, agent: 'claude', agent_status: 'idle' });
      const answer = it.world.answer.bind(it.world);
      it.world.answer = (request) => {
        if (request.method === 'pane.process_info') return { error: { code: 'internal', message: 'herdr is starting' } };
        return answer(request);
      };
      upsertChild(it.parentId, worker(it.root, exited ? { exitedAt: new Date().toISOString() } : {}));
      const said = await it.spawn({ resume: 'worker' });
      assert.equal(it.starts(), 0, said);
      assert.match(said, /^worker was not resumed: herdr could not say what runs in pane w1:p3/);
      assert.equal(Boolean(it.child()?.exitedAt), exited);
    });
  }
});

test('a session agent_spawn is still starting is not started a second time by bellwether resume', async (t) => {
  const it = await rig(t);
  const own = root(it);
  let answer = '';
  let asked: Promise<void> | undefined;
  it.world.onStart = (pane) => {
    if (asked) return;
    // The harness is up, and herdr names no session for it yet.
    const session = pane.agent_session;
    setImmediate(() => {
      const { screen, agent_status: status } = pane;
      delete pane.agent_session;
      Object.assign(pane, { screen: '', agent_status: 'unknown' });
      asked = resumeSession(it.client, own.id, { sessionReportMs: 200 })
        .catch((error: Error) => error.message)
        .then((said) => {
          answer = said;
          Object.assign(pane, { screen, agent_status: status, ...(session ? { agent_session: session } : {}) });
          it.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: pane.pane_id, agent_status: status, agent: 'claude' } });
        });
    });
    asked = Promise.resolve();
  };
  const spawned = await it.spawn({ resume: 'sess-root', kind: 'claude', name: 'back', cwd: it.root });
  await asked;
  t.diagnostic(spawned);
  assert.ok(answer, 'the resume was asked while the spawn was under way');
  assert.equal(it.starts(), 1, `the resume started a second copy, and answered: ${answer}`);
});

test("agent_spawn with resume starts nothing beside another parent's running child that has the session", async (t) => {
  const it = await rig(t);
  root(it);
  const other = saveParent(emptyParent('claude-code', 'example-other', it.root, { workspaceId: 'w1' }));
  it.world.add({ ...PANE, agent: 'claude', agent_status: 'blocked' });
  upsertChild(other.id, worker(it.root, { session: { kind: 'id', value: 'sess-root' } }));
  const answer = await it.spawn({ resume: 'sess-root', kind: 'claude', name: 'mine', cwd: it.root });
  assert.equal(it.starts(), 0, `it started a second copy, and answered: ${answer}`);
  assert.match(answer, /the record of worker \(child child-worker\) still names session sess-root/);
  assert.equal(it.child(), undefined, 'the refusal leaves no child record');
});

test('a spawn that fails leaves no record with the session it was to start', async (t) => {
  const it = await rig(t);
  const own = root(it);
  it.world.onStart = (pane) => {
    setImmediate(() => {
      delete pane.agent_session;
      Object.assign(pane, { screen: PERMISSION_DIMMED, agent_status: 'blocked' });
    });
  };
  const failed = await it.spawn({ resume: 'sess-root', kind: 'claude', name: 'back', cwd: it.root });
  assert.match(failed, /stopped on a question/);
  assert.equal(it.child(), undefined);
  delete it.world.onStart;
  const then = await resumeSession(it.client, own.id, { sessionReportMs: 200 }).catch((error: Error) => error.message);
  assert.equal(it.starts(), 2, `nothing stops the next start: ${then}`);
});

test("a crossing's undo brings its session back while a running child's record names it", async (t) => {
  const it = await rig(t);
  const own = root(it);
  const other = saveParent(emptyParent('claude-code', 'example-other', it.root, { workspaceId: 'w1' }));
  upsertChild(other.id, worker(it.root, { session: { kind: 'id', value: 'sess-root' } }));
  await restartParent(it.client, own.id, { sessionReportMs: 200 }, { paneGone: true, justClosed: true, tellsSession: true });
  assert.equal(it.starts(), 1, 'the undo closed that session itself, so it has to come back');
});

/** Two starts of a root session that aren't the running child's own. */
const BESIDE_A_CHILD: Readonly<Record<string, (it: Rig, own: string) => Promise<string>>> = {
  'agent_spawn with resume': (it) => it.spawn({ resume: 'sess-root', kind: 'claude', name: 'mine', cwd: it.root }),
  'bellwether resume': (it, own) => resumeSession(it.client, own, { sessionReportMs: 200 }).catch((error: Error) => error.message),
};

/** A running child of another parent, whose record has the root's session. */
function elsewhere(it: Rig, session: string, child: Partial<ChildRecord>): string {
  const parent = saveParent(emptyParent('claude-code', session, it.root, { workspaceId: 'w1' })).id;
  upsertChild(parent, worker(it.root, { session: { kind: 'id', value: 'sess-root' }, ...child }));
  return parent;
}

for (const [how, start] of Object.entries(BESIDE_A_CHILD)) {
  for (const [left, pane] of Object.entries({ 'its pane closed': undefined, 'its pane is back at the shell': { agent_status: 'unknown' as const, foreground: 'shell' as const } })) {
    test(`${how} starts the session of another parent's child whose end nobody recorded, once ${left}`, async (t) => {
      const it = await rig(t);
      const own = root(it);
      elsewhere(it, 'example-other', {});
      if (pane) it.world.add({ ...PANE, ...pane });
      const answer = await start(it, own.id);
      assert.equal(it.starts(), 1, `nothing runs, and it answered: ${answer}`);
    });
  }

  test(`${how} starts nothing beside another parent's child that has its tab and no harness yet`, async (t) => {
    const it = await rig(t);
    const own = root(it);
    elsewhere(it, 'example-other', { startedAt: new Date().toISOString() });
    it.world.add({ ...PANE, agent_status: 'unknown', foreground: 'shell' });
    const answer = await start(it, own.id);
    assert.equal(it.starts(), 0, `it started a second copy, and answered: ${answer}`);
  });

  test(`${how} reads every child that has the session, and the second one runs`, async (t) => {
    const it = await rig(t);
    const own = root(it);
    // The registry lists parents by their file's name.
    const first = elsewhere(it, 'example-a', {});
    const second = elsewhere(it, 'example-b', { id: 'child-second', name: 'second', paneId: 'w1:p4', tabId: 'w1:t4' });
    assert.deepEqual(listParents().map((parent) => parent.id).filter((id) => id === first || id === second), [first, second]);
    it.world.add({ pane_id: 'w1:p4', tab_id: 'w1:t4', agent: 'claude', agent_status: 'blocked' });
    const answer = await start(it, own.id);
    assert.equal(it.starts(), 0, `it started a second copy, and answered: ${answer}`);
    assert.match(answer, /the record of second \(child child-second\) still names session sess-root/);
    assert.match(answer, /w1:p4/);
    assert.ok(answer.includes(second), 'it names the parent');
  });
}

test('a child whose restart failed is not started again beside the new pane that stayed open', async (t) => {
  const it = await rig(t);
  // The pane closes with its harness, so the restart opens a new one.
  it.world.add({ ...PANE, agent: 'claude', agent_status: 'idle', agent_session: { ...OTHER, value: 'sess-1' }, screen: CLAUDE_EMPTY, quitLeaves: 'close' });
  upsertChild(it.parentId, worker(it.root));
  const opened = stopsInMovedPane(it);
  const failed = await it.restart('worker');
  t.diagnostic(failed);
  assert.match(failed, /something may still run in it/);
  assert.equal(it.world.panes.get(opened())?.agent, 'claude', 'the harness it started still waits there');
  assert.equal(it.starts(), 1);
  const again = await it.spawn({ resume: 'worker' });
  assert.equal(it.starts(), 1, `the resume started a second copy, and answered: ${again}`);
  assert.ok(again.includes(opened()), again);
  it.world.panes.delete(opened());
  const then = await it.spawn({ resume: 'worker' });
  assert.equal(it.starts(), 2, then);
  assert.equal(it.child()?.restartFailed, undefined);
});

/** A child whose first restart failed at a question and left its new pane open. */
async function failedRestart(it: Awaited<ReturnType<typeof rig>>): Promise<string> {
  it.world.add({ ...PANE, agent: 'claude', agent_status: 'idle', agent_session: { ...OTHER, value: 'sess-1' }, screen: CLAUDE_EMPTY, quitLeaves: 'close' });
  upsertChild(it.parentId, worker(it.root));
  const opened = stopsInMovedPane(it);
  await it.restart('worker');
  assert.equal(it.starts(), 1);
  assert.equal(it.child()?.restartFailed?.mayStillRun, opened());
  return opened();
}

test('agent_restart starts nothing beside the pane the last failed restart left open (issue #1037)', async (t) => {
  const it = await rig(t);
  const opened = await failedRestart(it);
  const again = await it.restart('worker');
  assert.equal(it.starts(), 1, `the restart started a second copy beside ${opened}, and answered: ${again}`);
  assert.ok(again.includes(opened), again);
  assert.equal(it.world.panes.get(opened)?.agent, 'claude', 'the pane stays as it was');
  assert.equal(it.child()?.restartFailed?.mayStillRun, opened, 'the record still names the pane');
});

test("a second restart of a parent session starts nothing beside the pane its failed one left open", async (t) => {
  const it = await rig(t);
  const own = root(it);
  it.world.add({ pane_id: 'w1:p20', tab_id: 'w1:t20', agent: 'claude', agent_status: 'idle', agent_session: { ...OTHER, value: 'sess-root' }, screen: CLAUDE_EMPTY, quitLeaves: 'close' });
  mutateParent(own.id, (record) => void (record.paneId = 'w1:p20'));
  const opened = stopsInMovedPane(it);
  const restart = (): Promise<string> => restartParent(it.client, own.id, { sessionReportMs: 200 }).then(() => 'restarted', (error: Error) => error.message);
  const failed = await restart();
  assert.equal(it.starts(), 1, failed);
  assert.equal(readParent(own.id)?.restartFailed?.mayStillRun, opened(), failed);
  const again = await restart();
  assert.equal(it.starts(), 1, `the restart started a second copy beside ${opened()}, and answered: ${again}`);
  assert.ok(again.includes(opened()), again);
});

test('agent_restart goes on once the pane the last failed restart left open has closed', async (t) => {
  const it = await rig(t);
  it.world.panes.delete(await failedRestart(it));
  const again = await it.restart('worker');
  assert.equal(it.starts(), 2, again);
  assert.equal(it.child()?.restartFailed, undefined);
});

test('agent_restart goes on once the pane the last failed restart left open is at its shell', async (t) => {
  const it = await rig(t);
  const pane = it.world.panes.get(await failedRestart(it));
  assert.ok(pane);
  delete pane.agent;
  Object.assign(pane, { agent_status: 'unknown', screen: '$ ', foreground: 'shell' });
  const again = await it.restart('worker');
  assert.equal(it.starts(), 2, again);
  assert.equal(it.child()?.restartFailed, undefined);
});

/** A child whose restart kept its pane and failed, because herdr never reports an agent there. `foreground` is what has the pane by then. */
async function failedInKeptPane(t: test.TestContext, it: Rig, foreground: 'program' | 'shell' = 'program'): Promise<FakePane> {
  const pane = it.world.add({ ...PANE, agent: 'claude', agent_status: 'idle', agent_session: { ...OTHER, value: 'sess-1' }, screen: CLAUDE_EMPTY });
  upsertChild(it.parentId, worker(it.root));
  const answer = it.world.answer.bind(it.world);
  it.world.answer = (request) => {
    const before = it.starts();
    const said = answer(request);
    if (it.starts() > 0 && before <= 1 && pane.agent && pane.args) {
      delete pane.agent;
      delete pane.agent_session;
      it.world.emit = () => {};
      Object.assign(pane, { agent_status: 'unknown', foreground, screen: foreground === 'shell' ? '$ ' : 'Starting' });
    }
    return said;
  };
  const emit = it.world.emit;
  const failed = await it.restart('worker');
  Object.assign(it.world, { answer, emit });
  t.diagnostic(failed);
  assert.equal(it.starts(), 1, failed);
  assert.ok(it.child()?.restartFailed, failed);
  assert.equal(it.child()?.paneId, 'w1:p3', 'the restart kept the pane');
  assert.equal(it.world.panes.size, 1, 'and opened no other');
  return pane;
}

test('agent_restart starts nothing beside a program in the pane the last failed restart kept', async (t) => {
  const it = await rig(t);
  await failedInKeptPane(t, it);
  const again = await it.restart('worker');
  assert.equal(it.starts(), 1, `the restart started a second copy beside w1:p3, and answered: ${again}`);
  assert.ok(again.includes('w1:p3'), again);
});

test('agent_restart leaves a pane alone that somebody took over after the last failed restart left its shell there', async (t) => {
  const it = await rig(t);
  const pane = await failedInKeptPane(t, it, 'shell');
  Object.assign(pane, { foreground: 'program', screen: 'an example editor' });
  const again = await it.restart('worker');
  assert.equal(it.starts(), 2, again);
  assert.equal(it.world.panes.get('w1:p3')?.screen, 'an example editor');
  assert.notEqual(it.child()?.paneId, 'w1:p3');
});

/** The registry record of a session the child ran, whose pane has closed, and its transcript. */
function ownRecord(it: Rig, session = 'sess-1'): string {
  const transcript = claudeTranscriptPath(session, it.root);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '{}\n');
  return saveParent(emptyParent('claude-code', session, it.root, { childId: 'child-worker', disconnectedAt: new Date().toISOString(), workspaceId: 'w1', host: hostName(), machineId: localMachineId() })).id;
}

/** Run the way back a refusal names, from the refusal's own words. */
function wayBack(it: Rig, refusal: string): Promise<string> {
  const named = /brings it back with agent_spawn and resume (\S+?)[,.;]/.exec(refusal)?.[1];
  assert.ok(named, `the refusal names no way back: ${refusal}`);
  return it.spawn({ resume: named });
}

/** What becomes of the pane a failed start left open, before the way back goes through. */
const ENDS: Record<string, (it: Rig, opened: string) => void> = {
  'has closed': (it, opened) => void it.world.panes.delete(opened),
  'is back at its shell': (it, opened) => void Object.assign(it.world.panes.get(opened) as FakePane, { agent: undefined, agent_status: 'unknown', agent_session: undefined, foreground: 'shell', screen: '$ ' }),
};

for (const [end, change] of Object.entries(ENDS)) {
  test(`agent_restart by the child session's own record refuses beside its open pane, and the way back it names works once that pane ${end}`, async (t) => {
    const it = await rig(t);
    const opened = await failedRestart(it);
    const own = ownRecord(it);
    const refusal = await it.restart(own);
    assert.equal(it.starts(), 1, `the restart started a second copy beside ${opened}, and answered: ${refusal}`);
    const beside = await wayBack(it, refusal);
    assert.equal(it.starts(), 1, beside);
    assert.ok(beside.includes(opened), beside);
    change(it, opened);
    const back = await wayBack(it, refusal);
    assert.equal(it.starts(), 2, back);
    assert.equal(it.child()?.id, 'child-worker', 'it came back as the child');
    assert.equal(it.child()?.exitedAt, undefined, back);
    await wayBack(it, refusal);
    assert.equal(it.starts(), 2, 'a second try starts no second copy');
  });
}

/** What the two starts by a session's own registry id answer. */
const BY: Record<string, (it: Rig, own: string) => Promise<string>> = {
  agent_restart: (it, own) => it.restart(own),
  'bellwether resume': (it, own) => resumeSession(it.client, own, { sessionReportMs: 200 }).then((result) => JSON.stringify(result), (error: Error) => error.message),
};

for (const [by, start] of Object.entries(BY)) {
  test(`the way back ${by} names reaches the child itself when its parent has started another one under the same name`, async (t) => {
    const it = await rig(t);
    it.world.panes.delete(await failedRestart(it));
    it.world.add({ pane_id: 'w1:p30', tab_id: 'w1:t30', name: 'worker', agent: 'claude', agent_status: 'idle', agent_session: { ...OTHER, value: 'sess-9' }, screen: CLAUDE_EMPTY });
    upsertChild(it.parentId, { ...worker(it.root), id: 'child-replacement', paneId: 'w1:p30', session: { kind: 'id', value: 'sess-9' } });
    const back = await wayBack(it, await start(it, ownRecord(it)));
    assert.equal(it.starts(), 2, back);
    const children = readParent(it.parentId)?.children ?? [];
    assert.equal(children.find((child) => child.id === 'child-worker')?.exitedAt, undefined, back);
    assert.equal(children.find((child) => child.id === 'child-replacement')?.paneId, 'w1:p30');
  });
}

for (const [by, start] of Object.entries(BY)) test(`${by} brings back the session a child had before a /clear, although the restart of its newer session failed`, async (t) => {
  const it = await rig(t);
  await failedRestart(it);
  const older = ownRecord(it, 'sess-0');
  const answer = await start(it, older);
  assert.equal(it.starts(), 2, answer);
  assert.equal(it.child()?.session?.value, 'sess-1', 'the child keeps its newer session');
});

/** Move the exited child out of its parent's record, as the prune does after an hour. */
function archive(it: Rig): void {
  archiveChild(it.parentId, it.child() as ChildRecord, { unreadBrief: false });
  mutateParent(it.parentId, (record) => void (record.children = []));
}

for (const [by, start] of Object.entries(BY)) {
  test(`${by} by the child session's own record opens nothing beside the open pane once the prune has archived the child`, async (t) => {
    const it = await rig(t);
    const opened = await failedRestart(it);
    const own = ownRecord(it);
    archive(it);
    const refusal = await start(it, own);
    assert.equal(it.starts(), 1, `${by} started a second copy beside ${opened}, and answered: ${refusal}`);
    const beside = await wayBack(it, refusal);
    assert.equal(it.starts(), 1, beside);
    assert.ok(beside.includes(opened), beside);
    it.world.panes.delete(opened);
    const back = await wayBack(it, refusal);
    assert.equal(it.starts(), 2, back);
    assert.equal(it.child()?.id, 'child-worker', 'it came back as the child');
  });

  for (const archived of [false, true]) {
    test(`${by} by the child session's own record compares the session the failure names, ${archived ? 'once the prune has archived the child' : "while the child is on its parent's record"}`, async (t) => {
      const it = await rig(t);
      const opened = await failedRestart(it);
      const own = ownRecord(it);
      updateChild(it.parentId, 'child-worker', (entry) => sessionSeen(entry, { kind: 'id', value: 'sess-9' }));
      if (archived) archive(it);
      const refusal = await start(it, own);
      assert.equal(it.starts(), 1, `${by} started a second copy beside ${opened}, and answered: ${refusal}`);
      assert.match(refusal, /child-worker/);
      assert.match(refusal, /names session sess-9 now/);
      assert.doesNotMatch(refusal, /Resume session/, 'the parent brings back the other session');
    });
  }

  test(`${by} brings back the session an archived child had before a /clear`, async (t) => {
    const it = await rig(t);
    await failedRestart(it);
    const older = ownRecord(it, 'sess-0');
    archive(it);
    const answer = await start(it, older);
    assert.equal(it.starts(), 2, answer);
  });
}

test("the refusal of agent_restart by the child session's own record says what to do when the parent has gone too", async (t) => {
  const it = await rig(t);
  await failedRestart(it);
  const refusal = await it.restart(ownRecord(it));
  assert.ok(refusal.includes(`Resume session ${it.parentId} first if its pane is gone too.`), refusal);
});

for (const status of ['idle', 'working']) {
  test(`agent_restart by the child session's own record leaves another session alone, ${status} in the pane the failed restart kept`, async (t) => {
    const it = await rig(t);
    const pane = await failedInKeptPane(t, it, 'shell');
    Object.assign(pane, { agent: 'claude', agent_status: status, agent_session: OTHER, foreground: 'program', screen: CLAUDE_EMPTY });
    const sent = (): number => it.fake.requests.filter((request) => ['pane.send_input', 'pane.close', 'tab.close'].includes(request.method)).length;
    const before = sent();
    const answer = await it.restart(ownRecord(it));
    assert.equal(sent(), before, `the restart sent keys or closed a pane: ${answer}`);
    assert.equal(it.world.panes.get('w1:p3')?.agent_session?.value, 'sess-2');
    assert.match(answer, /agent_spawn and resume child-worker/);
  });
}

test('agent_restart goes on in the pane the last failed restart kept once its harness runs there, or its shell is back', async (t) => {
  const now: Record<string, { pane: Partial<FakePane> }> = {
    'claude, with its session': { pane: { agent: 'claude', agent_status: 'idle', agent_session: { ...OTHER, value: 'sess-1' }, screen: CLAUDE_EMPTY } },
    'claude, before herdr names its session': { pane: { agent: 'claude', agent_status: 'idle', screen: CLAUDE_EMPTY } },
    'the shell': { pane: { agent_status: 'unknown', foreground: 'shell', screen: '$ ' } },
  };
  for (const [name, { pane }] of Object.entries(now)) {
    await t.test(name, async (t) => {
      const it = await rig(t);
      Object.assign(await failedInKeptPane(t, it), pane);
      const again = await it.restart('worker');
      assert.equal(it.starts(), 2, again);
      assert.match(again, /kept pane w1:p3/);
      assert.equal(it.child()?.restartFailed, undefined);
    });
  }
});

test('a service that starts for a session without its hello keeps the open pane its failed start left', async (t) => {
  const it = await rig(t);
  const own = root(it);
  it.world.add({ pane_id: 'w1:p20', tab_id: 'w1:t20', agent: 'claude', agent_status: 'blocked' });
  mutateParent(own.id, (record) => void (record.restartFailed = { at: new Date().toISOString(), oldPane: '', session: 'sess-root', error: 'an example failure', reopen: 'an example command', mayStillRun: 'w1:p20', start: true }));
  createHerdrService({ harness: 'claude-code', session: 'sess-root', cwd: it.root, host: 'local', depth: 0, herdrSocket: it.fake.socketPath }, own.id).stop();
  const answer = await resumeSession(it.client, own.id, { sessionReportMs: 200 }).catch((error: Error) => error.message);
  assert.equal(it.starts(), 0, `the resume started a second copy, and answered: ${answer}`);
  assert.match(answer, /w1:p20/);
});
