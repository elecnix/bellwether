// Tier 2: an agent writes the knowledge entry a reader finds months later
// (issue #501). A session writes its own paragraph through `knowledge_write`,
// a parent writes one for a child it holds, a shell writes one for a session
// that runs no Bellwether adapter, and a freeing records the stage that turned
// a child into a peer. The rules on the paragraph are driven here through the
// daemon, so a refusal reaches the caller as the daemon words it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { KNOWLEDGE_BRIEF_LINE, type KnowledgeEntry } from '../../src/core/knowledge.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { emptyParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { postKnowledge } from '../../src/daemon/client.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { store } from '../../src/core/store/index.ts';
import { localMachineId } from '../../src/core/machine-identity.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', '..', 'src', 'cli.ts');

const CHILD_PANE = 'w1:p5';
const CHILD_ID = 'a1b2c3d4e5f60718';
const CHILD_NAME = 'writer';
const CHILD_SESSION = '3f1c2a9e-0000-4000-8000-00000000c1a0';

const PARTS = {
  worked_on: 'the relay between two machines',
  can_answer: 'why a link waits for a drain',
  would_reread: 'src/daemon/relay-links.ts',
  do_not_resume: 'for a change to the CLI',
};

interface Room {
  root: string;
  home: string;
  socketPath: string;
  fake: FakeHerdr;
  world: FakeWorld;
  parentId: string;
  parent: DaemonClient;
  child: DaemonClient;
  events: OutboxEntry[];
}

async function room(t: test.TestContext): Promise<Room> {
  const { root, home } = isolate(t, 'bellwether-knowledge-');
  const world = fakeWorld('w1');
  world.add({ pane_id: CHILD_PANE, agent: 'claude', agent_status: 'idle', name: CHILD_NAME, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: CHILD_SESSION } });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  const session = `parent-${path.basename(root)}`;
  const parentId = saveParent(emptyParent('claude-code', session, root, { paneId: 'w1:p0', workspaceId: 'w1', host: 'local' })).id;
  const at = new Date(Date.now() - 60_000).toISOString();
  const record: ChildRecord = { id: CHILD_ID, name: CHILD_NAME, kind: 'claude', harness: 'claude-code', paneId: CHILD_PANE, host: 'local', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, cwd: root, session: { kind: 'id', value: CHILD_SESSION } };
  upsertChild(parentId, record);
  const parent = await DaemonClient.connect({ harness: 'claude-code', session, cwd: root, host: 'local', paneId: 'w1:p0', depth: 0, herdrSocket: fake.socketPath }, { socketPath, home, spawn: false });
  const events: OutboxEntry[] = [];
  parent.onEvents((entries) => events.push(...entries));
  const child = await DaemonClient.connect({ harness: 'claude-code', session: CHILD_SESSION, cwd: root, host: 'local', paneId: CHILD_PANE, depth: 1, childId: CHILD_ID, reportsTo: parentId, herdrSocket: fake.socketPath, accepts: ['message'] }, { socketPath, home, spawn: false });
  t.after(async () => {
    await child.close();
    await parent.close();
    await daemon.close();
    await fake.stop();
  });
  return { root, home, socketPath, fake, world, parentId, parent, child, events };
}

/** The one entry in this home, by the session it goes by. */
function entryOf(kind: string, session: string): KnowledgeEntry | undefined {
  return store().knowledge(`${kind}:${session}`);
}

function cli(home: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, 'knowledge', ...args], { env: { ...process.env, BELLWETHER_HOME: home, BELLWETHER_DAEMON_SOCKET: path.join(home, 'daemon.sock') } }, (error, stdout, stderr) => {
      resolve({ code: error ? (error as { code?: number }).code ?? 1 : 0, stdout, stderr });
    });
  });
}

test('a child writes its own paragraph, and the entry keeps the card a resume needs', async (t) => {
  const space = await room(t);
  const answer = await space.child.tool('knowledge_write', PARTS);
  assert.match(answer, /Recorded the knowledge entry claude:3f1c2a9e-0000-4000-8000-00000000c1a0/);
  const entry = entryOf('claude', CHILD_SESSION);
  assert.ok(entry, 'the entry is keyed by the harness and its session');
  assert.equal(entry.description?.writtenBy, 'agent');
  assert.equal(entry.description?.workedOn, PARTS.worked_on);
  assert.equal(entry.description?.text, 'the relay between two machines. why a link waits for a drain. src/daemon/relay-links.ts. for a change to the CLI.');
  assert.equal(entry.description?.writtenFor, undefined, 'an agent writes its own paragraph');
  assert.equal(entry.card.machineId, localMachineId(), 'the machine id is beside the host name');
  assert.equal(entry.lineage[0]?.kind, 'spawned');
  assert.deepEqual(entry.childIds, [CHILD_ID]);
});

test('a parent writes its child\'s paragraph, and the entry says so', async (t) => {
  const space = await room(t);
  await space.parent.tool('knowledge_write', { ...PARTS, child: CHILD_NAME });
  const entry = entryOf('claude', CHILD_SESSION);
  assert.equal(entry?.description?.writtenBy, 'parent');
  assert.equal(entry?.description?.writtenFor, space.parentId, 'a reader can tell whose claim the paragraph is');
});

test('the rules refuse a status report and a credential, and nothing is written', async (t) => {
  const space = await room(t);
  await assert.rejects(space.child.tool('knowledge_write', { ...PARTS, can_answer: '- #501 merged\n- #502 waits on CI' }), /status report/);
  await assert.rejects(space.child.tool('knowledge_write', { ...PARTS, can_answer: `the token ghp_${'A1b2C3d4E5f6G7h8I9j0'}K1l2M3n4O5p6Q7r8` }), /credential/);
  const refused = await space.child.tool('knowledge_write', { ...PARTS, do_not_resume: '' }).then(
    () => 'written',
    (error: Error) => error.message,
  );
  assert.match(refused, /do_not_resume/);
  assert.equal(entryOf('claude', CHILD_SESSION)?.description, undefined, 'a refused paragraph leaves the entry as it was');
});

test('a shell writes the paragraph for a session that runs no adapter', async (t) => {
  const space = await room(t);
  const answer = await postKnowledge({ childId: CHILD_ID, workedOn: PARTS.worked_on, canAnswer: PARTS.can_answer, wouldReread: PARTS.would_reread, doNotResume: PARTS.do_not_resume }, { home: space.home, socketPath: space.socketPath, spawn: false });
  assert.match(answer, /Recorded the knowledge entry claude:3f1c2a9e/);
  assert.equal(entryOf('claude', CHILD_SESSION)?.description?.writtenBy, 'agent');
  await assert.rejects(postKnowledge({ childId: 'no-such-child', workedOn: PARTS.worked_on, canAnswer: PARTS.can_answer, wouldReread: PARTS.would_reread, doNotResume: PARTS.do_not_resume }, { home: space.home, socketPath: space.socketPath, spawn: false }), /No Bellwether record on this machine holds child no-such-child/);
});

test('a freeing records the peer address and who freed the agent', async (t) => {
  const space = await room(t);
  await space.child.tool('knowledge_write', PARTS);
  const answer = await space.parent.tool('agent_free', { child: CHILD_NAME, reason: 'the work is merged' });
  assert.match(answer, /is free/);
  const entry = entryOf('claude', CHILD_SESSION);
  const newest = entry?.lineage[0];
  assert.equal(newest?.kind, 'freed', 'the newest stage is the freeing');
  assert.equal(newest?.address, CHILD_ID, 'the address it answers to afterwards');
  assert.equal(newest?.name, CHILD_NAME);
  assert.equal(newest?.by, space.parentId, 'the entry names the session that freed it');
  assert.ok(newest?.at, 'the entry keeps when it happened');
  assert.equal(entry?.description?.text, 'the relay between two machines. why a link waits for a drain. src/daemon/relay-links.ts. for a change to the CLI.', 'a freeing keeps the paragraph it had');
});

test('bellwether knowledge check reports a paragraph the rules now refuse, and passes a clean one', async (t) => {
  const space = await room(t);
  await space.child.tool('knowledge_write', PARTS);
  const clean = await cli(space.home, ['check']);
  assert.equal(clean.code, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /ok\s+1 of 1 entries carry a description/);

  // A paragraph written before a rule changed, kept as the store holds it: the check reports it to its author.
  store().updateKnowledge(`claude:${CHILD_SESSION}`, (entry) => {
    if (!entry.description) return;
    entry.description = { ...entry.description, canAnswer: '#501 and #502 are merged, #503 waits', text: 'x', rules: 0 };
  });
  const found = await cli(space.home, ['check']);
  assert.equal(found.code, 1, found.stdout);
  assert.match(found.stdout, /find\s+claude:3f1c2a9e-0000-4000-8000-00000000c1a0\s+can_answer reads as a status report/);
  assert.match(found.stdout, /older rule set/);
});

test('every spawn brief asks the child for its entry', () => {
  assert.match(KNOWLEDGE_BRIEF_LINE, /^Before you report done, call knowledge_write/);
  assert.equal(KNOWLEDGE_BRIEF_LINE.includes('\n'), false, 'the line is one line, because a brief is long already');
});
