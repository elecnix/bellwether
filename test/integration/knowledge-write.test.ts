// Tier 2: an agent writes the knowledge entry a reader finds months later
// (issue #501). A session writes its own paragraph through `agent_patch`,
// a parent writes one for a child it holds, a shell writes one for a session
// that runs no Bellwether adapter, and a freeing records the stage that turned
// a child into a peer. The rules on the paragraph are driven here through the
// daemon, so a refusal reaches the caller as the daemon words it.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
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
import { DAEMON_PROTOCOL } from '../../src/daemon/protocol.ts';
import { store } from '../../src/core/store/index.ts';
import { localMachineId } from '../../src/core/machine-identity.ts';
import { claudeTranscriptPath } from '../../src/core/transcript.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { Watcher } from '../../src/core/watcher.ts';
import fs from 'node:fs';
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

async function until<T>(what: string, check: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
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
  const answer = await space.child.tool('agent_patch', { knowledge: PARTS });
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
  await space.parent.tool('agent_patch', { agent: CHILD_NAME, knowledge: PARTS });
  const entry = entryOf('claude', CHILD_SESSION);
  assert.equal(entry?.description?.writtenBy, 'parent');
  assert.equal(entry?.description?.writtenFor, space.parentId, 'a reader can tell whose claim the paragraph is');
});

test('the rules refuse a status report and a credential, and nothing is written', async (t) => {
  const space = await room(t);
  await assert.rejects(space.child.tool('agent_patch', { knowledge: { ...PARTS, can_answer: '- #501 merged\n- #502 waits on CI' } }), /status report/);
  await assert.rejects(space.child.tool('agent_patch', { knowledge: { ...PARTS, can_answer: `the token ghp_${'A1b2C3d4E5f6G7h8I9j0'}K1l2M3n4O5p6Q7r8` } }), /credential/);
  const refused = await space.child.tool('agent_patch', { knowledge: { ...PARTS, do_not_resume: '' } }).then(
    () => 'written',
    (error: Error) => error.message,
  );
  assert.match(refused, /do_not_resume/);
  assert.equal(entryOf('claude', CHILD_SESSION)?.description, undefined, 'a refused paragraph leaves the entry as it was');
});

test('an adapter older than agent_patch still writes with knowledge_write, through the daemon', async (t) => {
  const space = await room(t);
  // A session whose adapter predates 0.1.36 has knowledge_write in its list, and the daemon translates the call at its boundary.
  const older = await DaemonClient.connect({ harness: 'claude-code', session: CHILD_SESSION, cwd: space.root, host: 'local', paneId: CHILD_PANE, depth: 1, childId: CHILD_ID, reportsTo: space.parentId, herdrSocket: space.fake.socketPath }, { socketPath: space.socketPath, home: space.home, spawn: false, identity: { version: '0.1.24', protocol: DAEMON_PROTOCOL } });
  t.after(() => older.close());
  assert.match(await older.tool('knowledge_write', PARTS), /Recorded the knowledge entry claude:3f1c2a9e/);
  assert.equal(entryOf('claude', CHILD_SESSION)?.description?.writtenBy, 'agent');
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
  await space.child.tool('agent_patch', { knowledge: PARTS });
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
  await space.child.tool('agent_patch', { knowledge: PARTS });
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

test('the watcher writes the transcript and the end of a working turn the entry needs', async (t) => {
  const { root } = isolate(t, 'bellwether-knowledge-watch-');
  // The transcript is on this machine before the watcher looks, and a turn ends after it.
  const file = claudeTranscriptPath(CHILD_SESSION, root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: 'summary' })}\n`);
  const world = fakeWorld('w1');
  world.add({ pane_id: CHILD_PANE, agent: 'claude', agent_status: 'idle', name: CHILD_NAME, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: CHILD_SESSION } });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const client = new HerdrClient({ socketPath: fake.socketPath });
  const parent = saveParent(emptyParent('claude-code', 'watch-parent', root, { paneId: 'w1:p0', workspaceId: 'w1', host: 'local' }));
  const at = new Date(Date.now() - 60_000).toISOString();
  upsertChild(parent.id, { id: CHILD_ID, name: CHILD_NAME, kind: 'claude', harness: 'claude-code', paneId: CHILD_PANE, host: 'local', cwd: root, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: CHILD_SESSION } });
  const watcher = new Watcher({ client, parentId: parent.id, onEntries: () => {}, tickMs: 50 });
  watcher.start();
  t.after(async () => {
    watcher.stop();
    await fake.stop();
  });
  await until('the watcher subscription for the child pane', () => (fake.requests.some((request) => request.method === 'events.subscribe' && JSON.stringify(request.params).includes(CHILD_PANE)) ? true : undefined));

  const written = await until('the entry to learn the transcript', () => {
    const found = store().knowledge(`claude:${CHILD_SESSION}`);
    return found?.transcript ? found : undefined;
  });
  assert.equal(written.transcript?.path, file);
  assert.equal(written.transcript?.present, true, 'the check found the file, so a search promises the resume');
  assert.ok(written.transcript?.checkedAt);

  // A turn ends, which is the recency a search sorts by.
  world.emit({ event: 'pane_agent_status_changed', data: { pane_id: CHILD_PANE, workspace_id: 'w1', agent_status: 'idle', completion_seq: 3, state_change_seq: 1 } });
  const worked = await until('the entry to learn the end of the turn', () => {
    const found = store().knowledge(`claude:${CHILD_SESSION}`);
    return found?.knownAsOf ? found : undefined;
  });
  assert.ok(worked.knownAsOf, 'a finished turn is the end of the work a search sorts by');
});

/** Run the CLI with lines on standard input, the way `bellwether knowledge put` is piped to. */
function cliInput(home: string, args: string[], input: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'knowledge', ...args], { env: { ...process.env, BELLWETHER_HOME: home, BELLWETHER_DAEMON_SOCKET: path.join(home, 'daemon.sock') } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input);
  });
}

const PUSHED_SESSION = '0190a3f2-0e63-7c40-bd3e-000000000000';
const PUSHED_LINE = {
  pushedBy: 'example-index',
  kind: 'pi',
  session: PUSHED_SESSION,
  cwd: '/work/repo',
  repo: 'example/repo',
  branch: 'main',
  handle: 'cc-example-heron-09',
  knownAsOf: '2026-12-01T12:00:00.000Z',
  workedOn: 'the relay between two machines',
  canAnswer: 'why a link waits for a drain',
  wouldReread: 'the transcript',
  doNotResume: 'for a change to the CLI',
};

function outcomes(stdout: string): { result: string; key?: string; by?: string; findings?: string[] }[] {
  return stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { result: string; key?: string; by?: string; findings?: string[] });
}

test('a push through the pipe writes an entry, never over an agent\'s paragraph, and keeps what --if-absent finds', async (t) => {
  const space = await room(t);
  const line = JSON.stringify(PUSHED_LINE);
  const first = await cliInput(space.home, ['put'], `${line}\nnot json\n`);
  assert.equal(first.code, 1, 'a refused line sets the exit code');
  assert.deepEqual(outcomes(first.stdout).map((outcome) => outcome.result), ['written', 'refused']);
  assert.equal(outcomes(first.stdout)[0]?.key, `pi:${PUSHED_SESSION}`);
  const pushed = entryOf('pi', PUSHED_SESSION);
  assert.equal(pushed?.description?.writtenBy, 'pushed');
  assert.equal(pushed?.description?.pushedBy, 'example-index');
  assert.equal(pushed?.handle, 'cc-example-heron-09');
  assert.equal(pushed?.card.host, os.hostname());

  // The session's own agent later writes a paragraph: the next push keeps it.
  store().updateKnowledge(`pi:${PUSHED_SESSION}`, (entry) => {
    entry.description = { workedOn: 'its own words', canAnswer: 'its own memory', wouldReread: 'its own files', doNotResume: 'for its own reason', text: 'its own words. its own memory. its own files. for its own reason.', writtenAt: new Date().toISOString(), writtenBy: 'agent' };
  });
  const second = await cliInput(space.home, ['put'], `${JSON.stringify({ ...PUSHED_LINE, workedOn: 'newer words' })}\n`);
  assert.equal(second.code, 0, second.stdout + second.stderr);
  assert.deepEqual(outcomes(second.stdout), [{ result: 'kept', key: `pi:${PUSHED_SESSION}`, by: 'agent' }]);
  assert.equal(entryOf('pi', PUSHED_SESSION)?.description?.workedOn, 'its own words', 'the agent\'s paragraph stands');

  // A session with no paragraph takes one, and --if-absent keeps the one it has.
  const other = { ...PUSHED_LINE, session: '0190a3f2-0e63-7c40-bd3e-000000000001' };
  const third = await cliInput(space.home, ['put', '--if-absent', 'yes'], `${JSON.stringify(other)}\n`);
  assert.equal(third.code, 0, third.stdout + third.stderr);
  const again = await cliInput(space.home, ['put', '--if-absent', 'yes'], `${JSON.stringify({ ...other, workedOn: 'later words' })}\n`);
  assert.deepEqual(outcomes(again.stdout), [{ result: 'kept', key: `pi:${other.session}`, by: 'pushed' }]);
  assert.equal(entryOf('pi', other.session)?.description?.workedOn, 'the relay between two machines');
  const replaced = await cliInput(space.home, ['put', '--if-absent', 'no'], `${JSON.stringify({ ...other, workedOn: 'later words' })}\n`);
  assert.deepEqual(outcomes(replaced.stdout), [{ result: 'written', key: `pi:${other.session}` }]);
  assert.equal(entryOf('pi', other.session)?.description?.workedOn, 'later words');
});

test('a search result names a pushed paragraph\'s source', async (t) => {
  const space = await room(t);
  await cliInput(space.home, ['put'], `${JSON.stringify(PUSHED_LINE)}\n`);
  const found = await cli(space.home, ['search', 'relay']);
  assert.equal(found.code, 0, found.stdout + found.stderr);
  assert.match(found.stdout, /description written \S+ by a push from example-index/);
});

test('every spawn brief asks the child for its entry', () => {
  assert.match(KNOWLEDGE_BRIEF_LINE, /^Before you report done, call agent_patch with a knowledge field/);
  assert.equal(KNOWLEDGE_BRIEF_LINE.includes('\n'), false, 'the line is one line, because a brief is long already');
});
