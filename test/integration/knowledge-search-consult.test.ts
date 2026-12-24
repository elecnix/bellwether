// Tier 2: searching the entries an agent leaves, and consulting a retired one
// (issue #501). An entry outlives the parent record, the archive and the
// worktree, so a search reads the store rather than the registry, and a
// consultation starts the harness from the card alone. A consultation records
// the stage that makes it different from a normal resume, and it leaves the
// description and the last working turn as its author left them.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { newKnowledgeEntry, type KnowledgeCard, type KnowledgeEntry } from '../../src/core/knowledge.ts';
import { localMachineId } from '../../src/core/machine-identity.ts';
import { parentId } from '../../src/core/paths.ts';
import { emptyParent, listParents, readParent, saveParent } from '../../src/core/registry.ts';
import { hostName } from '../../src/core/spawn.ts';
import { store } from '../../src/core/store/index.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { harnessStarts, startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', '..', 'src', 'cli.ts');
const SESSION = '019ac1d2-7c4f-7700-b9d6-5ed4a695d25a';
const TEXT = 'the relay between two machines. why a link waits for a drain. src/daemon/relay-links.ts. for a change to the CLI.';

interface Room {
  root: string;
  home: string;
  cwd: string;
  file: string;
  socketPath: string;
  fake: FakeHerdr;
  world: FakeWorld;
}

/** A home of its own, a pi session file, a folder, and a herdr the daemon dials. */
async function room(t: test.TestContext): Promise<Room> {
  const { root, home } = isolate(t, 'bellwether-consult-');
  const world = fakeWorld('w74');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  const dir = path.join(root, '.pi', 'agent', 'sessions', 'repo');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-11-30T10-00-00_${SESSION}.jsonl`);
  fs.writeFileSync(file, '{}\n');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false, idleMs: 300_000 });
  t.after(async () => {
    await daemon.close();
    await fake.stop();
  });
  return { root, home, cwd, file, socketPath, fake, world };
}

/** One entry, as the daemon writes it when it first learns the session, with a paragraph on it. */
function entry(space: Room, extra: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  const card: KnowledgeCard = { kind: 'pi', session: SESSION, host: hostName(), machineId: localMachineId(), cwd: space.cwd, repo: 'bellwether', branch: 'feat/knowledge-search-consult' };
  return store().putKnowledge({
    ...newKnowledgeEntry(card),
    names: ['writer'],
    description: {
      workedOn: 'the relay between two machines',
      canAnswer: 'why a link waits for a drain',
      wouldReread: 'src/daemon/relay-links.ts',
      doNotResume: 'for a change to the CLI',
      text: TEXT,
      writtenAt: '2026-05-01T00:00:00.000Z',
      writtenBy: 'agent',
    },
    knownAsOf: '2026-05-02T00:00:00.000Z',
    contextTokens: 142_000,
    transcript: { path: space.file, checkedAt: '2026-05-03T00:00:00.000Z', present: true },
    lineage: [{ kind: 'spawned', address: 'parent-old', name: 'lead', host: 'local', at: '2026-05-01T00:00:00.000Z' }],
    ...extra,
  });
}

function cli(home: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', CLI, 'knowledge', ...args],
      { env: { ...process.env, BELLWETHER_HOME: home, BELLWETHER_DAEMON_SOCKET: path.join(home, 'daemon.sock'), ...env } },
      (error, stdout, stderr) => resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });
}

interface SearchAnswer {
  query: string[];
  count: number;
  entries: Array<{ key: string; name: string; resumable: boolean; consult?: string; unresumable?: string; description?: { text: string } }>;
}

test('a search finds a retired agent by its description after the record, the archive and the worktree have gone', async (t) => {
  const space = await room(t);
  const written = entry(space);
  // Nothing about the agent is left but the entry: no record holds it, no
  // archive keeps the child it was, and the folder its worktree sat in is gone.
  fs.rmSync(space.cwd, { recursive: true, force: true });
  assert.equal(listParents().length, 0, 'the case starts with no registry at all');

  const found = await cli(space.home, ['search', 'relay', '--json']);
  assert.equal(found.code, 0, found.stderr);
  const answer = JSON.parse(found.stdout) as SearchAnswer;
  assert.equal(answer.count, 1);
  assert.equal(answer.entries[0]?.key, written.key);
  assert.equal(answer.entries[0]?.name, 'writer', 'the result leads with the name the agent went by');
  assert.equal(answer.entries[0]?.resumable, true);
  assert.equal(answer.entries[0]?.consult, `bellwether knowledge consult ${written.key}`, 'a resumable entry offers the command that consults it');
  assert.equal(answer.entries[0]?.description?.text, TEXT, 'the result quotes the paragraph as its author wrote it');

  const text = await cli(space.home, ['search', 'relay']);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, new RegExp(`^writer  ${written.key}  resumable$`, 'm'));
  assert.match(text.stdout, new RegExp(`^  ${TEXT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  assert.match(text.stdout, /consult: bellwether knowledge consult pi:/);
});

test('a search backfills an existing entry from the signing handle in its transcript', async (t) => {
  const space = await room(t);
  const written = entry(space);
  const handle = 'pi-example-newt-21';
  fs.writeFileSync(space.file, `${JSON.stringify({ type: 'message', message: { role: 'system', content: `Your agent name is ${handle}.` } })}\n`);
  assert.equal(written.handle, undefined, 'the entry predates handle capture');

  const found = await cli(space.home, ['search', handle, '--json']);
  assert.equal(found.code, 0, found.stderr);
  const answer = JSON.parse(found.stdout) as SearchAnswer;
  assert.deepEqual(answer.entries.map((each) => each.key), [written.key]);
  assert.equal(store().knowledge(written.key)?.handle, handle, 'the backfill persists on the entry');
});

test('an entry with no description is found by its repository and ranked below one that wrote a paragraph', async (t) => {
  const space = await room(t);
  const described = entry(space);
  const silent = store().putKnowledge({
    ...newKnowledgeEntry({ kind: 'pi', session: 'second-session', host: hostName(), machineId: localMachineId(), cwd: space.cwd, repo: 'bellwether', branch: 'main' }),
    knownAsOf: '2026-11-01T00:00:00.000Z',
  });

  const found = await cli(space.home, ['search', 'bellwether', '--json']);
  assert.equal(found.code, 0, found.stderr);
  assert.deepEqual((JSON.parse(found.stdout) as SearchAnswer).entries.map((each) => each.key), [described.key, silent.key], 'the paragraph outranks the newer session that says nothing, and neither is hidden');

  const text = await cli(space.home, ['search', 'bellwether']);
  assert.match(text.stdout, /\(no description: a search finds it by its name, its repository, its folder, its machine and its lineage\)/);
});

test('an entry whose transcript has gone is marked not resumable, and a consultation refuses to start it', async (t) => {
  const space = await room(t);
  const gone = entry(space, { transcript: { path: space.file, checkedAt: '2026-05-03T00:00:00.000Z', present: false } });
  fs.rmSync(space.file, { force: true });

  const found = await cli(space.home, ['search', 'relay', '--json']);
  const first = (JSON.parse(found.stdout) as SearchAnswer).entries[0];
  assert.equal(first?.resumable, false);
  assert.equal(first?.consult, undefined, 'a search promises no resume it has not verified');
  assert.match(first?.unresumable ?? '', /^the check at .* found no transcript at /);

  const text = await cli(space.home, ['search', 'relay']);
  assert.match(text.stdout, /not resumable: the check at .* found no transcript at .*; its paragraph still says what it knew/);

  const consulted = await cli(space.home, ['consult', gone.key], { HERDR_SOCKET_PATH: space.fake.socketPath });
  assert.equal(consulted.code, 65, `a refused consultation exits 65: ${consulted.stdout}${consulted.stderr}`);
  assert.match(consulted.stderr, /bellwether knowledge consult: writer is not resumable: the check at .* found no transcript at /);
  assert.match(consulted.stderr, /A consultation promises no resume it has not verified, so nothing was started/);
  assert.equal(harnessStarts(space.fake).length, 0, 'nothing started');
});

test('a consultation starts the harness on the session, records the consulted stage, and leaves the description alone', async (t) => {
  const space = await room(t);
  const plain = entry(space);
  const before = entry(space, { card: { ...plain.card, model: { provider: 'example-provider', model: 'example-model-a' } } });
  const lead = saveParent(emptyParent('claude-code', 'lead-session', space.root, { host: hostName(), machineId: localMachineId(), paneId: 'w74:p9' })).id;

  const consulted = await cli(space.home, ['consult', before.key, '--from', lead], { HERDR_SOCKET_PATH: space.fake.socketPath });
  assert.equal(consulted.code, 0, consulted.stderr);

  const id = parentId('pi', SESSION);
  const record = readParent(id);
  assert.ok(record, 'the session comes back under its own registry');
  const pane = space.world.panes.get(record.paneId ?? '');
  assert.ok(pane, `the record names a new pane: ${record.paneId}`);
  assert.equal(pane.cwd, space.cwd, 'the harness starts in the folder the card names');
  const started = harnessStarts(space.fake).at(-1);
  assert.equal(started?.kind, 'pi');
  const args = started?.args ?? [];
  assert.deepEqual(args.slice(args.indexOf('--session'), args.indexOf('--session') + 2), ['--session', space.file], 'pi reopens the session the card names');
  assert.equal(record.restartNotice, undefined, 'a consultation reads no notice about a launch nobody changed');
  const opened = space.fake.requests.filter((request) => request.method === 'tab.create' || request.method === 'workspace.create').at(-1);
  assert.equal((opened?.params['env'] as Record<string, string> | undefined)?.['YOUR_ATTENTION_DELIVER'], 'off', 'a consultation never takes a card\'s answer (issue #596)');

  assert.match(consulted.stdout, new RegExp(`^Consulted writer \\(${before.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\): started pi on session ${SESSION} in pane ${record.paneId}, tab [^ ]+(, workspace [^,]+)?, with --session `));
  assert.match(consulted.stdout, /The entry records a consulted stage for claude-code session lead-session \(claude-code-lead-session\) on /);
  assert.match(consulted.stdout, /^.* started on model example-model-a of provider example-provider\. That model came from its Bellwether record/m, 'the reply says which model the consultation runs on');
  assert.match(consulted.stdout, /It is a consultation, not work: its turns leave the last working turn alone, and its report goes to nobody\./);

  const after = store().knowledge(before.key);
  assert.deepEqual(after?.description, before.description, 'the description is as its author wrote it');
  assert.equal(after?.knownAsOf, before.knownAsOf, 'a consultation adds no working turn');
  assert.deepEqual(after?.lineage.map((relation) => relation.kind), ['consulted', 'spawned'], 'the stage a reader tells a consultation by comes first, and no resumed stage is added');
  assert.equal(after?.lineage[0]?.address, lead, "the stage names the session that asked by its address");
  assert.equal(after?.lineage[0]?.name, 'claude-code session lead-session');
  assert.equal(after?.lineage[0]?.host, hostName(), 'and the machine it asked from');
});

test('a consultation refuses a session that already runs, and starts nothing', async (t) => {
  const space = await room(t);
  const written = entry(space);
  space.world.add({ pane_id: 'w74:p2', tab_id: 'w74:t2', workspace_id: 'w74', agent: 'pi', agent_status: 'idle', agent_session: { agent: 'pi', kind: 'path', source: 'herdr:pi', value: space.file } });

  const consulted = await cli(space.home, ['consult', written.key], { HERDR_SOCKET_PATH: space.fake.socketPath });
  assert.equal(consulted.code, 65, `a refused consultation exits 65: ${consulted.stdout}${consulted.stderr}`);
  assert.match(consulted.stderr, new RegExp(`session ${SESSION} already runs in pane w74:p2 \\(workspace w74\\), so Bellwether started nothing`));
  assert.equal(harnessStarts(space.fake).length, 0);
  assert.equal(readParent(parentId('pi', SESSION)), undefined, 'a refusal writes no record');
});

test('an entry whose machine is another one is refused by name, and starts nothing', async (t) => {
  const space = await room(t);
  const written = entry(space, { card: { kind: 'pi', session: SESSION, host: 'example-other-host', machineId: 'example-other-machine', cwd: space.cwd } });

  const consulted = await cli(space.home, ['consult', written.key], { HERDR_SOCKET_PATH: space.fake.socketPath });
  assert.equal(consulted.code, 65, `a refused consultation exits 65: ${consulted.stdout}${consulted.stderr}`);
  assert.match(consulted.stderr, /ran on machine example-other-host, and this machine is /);
  assert.match(consulted.stderr, /run `bellwether knowledge consult pi:.*` there/);
  assert.equal(harnessStarts(space.fake).length, 0);
});
