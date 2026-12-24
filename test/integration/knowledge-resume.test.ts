// Tier 2: `agent_spawn resume=<entry key>` brings a knowledge entry back as a
// consulting child of the session that asks (issue #501). The case runs the
// real tool over a fake herdr, so every assertion is about what the tool did:
// the child it wrote, the pane it opened, the notice it pushed into the
// session, and what the entry kept.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { localMachineId } from '../../src/core/machine-identity.ts';
import { newKnowledgeEntry, type KnowledgeCard, type KnowledgeEntry } from '../../src/core/knowledge.ts';
import { KNOWLEDGE_RESUME_ORDER } from '../../src/core/knowledge-resume.ts';
import { targetSessionLayout } from '../../src/core/move-plan.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import type { Inbox } from '../../src/core/send.ts';
import { harnessDirs } from '../../src/core/session-state.ts';
import { resumeSession } from '../../src/core/session-resume.ts';
import { hostName } from '../../src/core/spawn.ts';
import { store } from '../../src/core/store/index.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool } from '../../src/integrations/tools.ts';
import { harnessStart, harnessStarts, startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const SESSION = '019ac1d2-7c4f-7700-b9d6-5ed4a695d25b';
const TEXT = 'the relay between two machines. why a link waits for a drain. src/daemon/relay-links.ts. for a change to the CLI.';

interface Push {
  id: string;
  paneId: string;
  text: string;
}

interface Room {
  root: string;
  cwd: string;
  file: string;
  fake: FakeHerdr;
  world: FakeWorld;
  client: HerdrClient;
  parentId: string;
  watcher: Watcher;
  inbox: Inbox;
  pushes: Push[];
}

/** A room with a fake herdr, a pi session file, and an inbox that records each push and takes it. */
async function room(t: test.TestContext, options: { take?: boolean } = {}): Promise<Room> {
  const { root } = isolate(t, 'bellwether-knowledge-resume-');
  // A pi that reports a version, so this machine can start the entry's harness.
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'pi'), '#!/bin/sh\necho "0.60.0"\n', { mode: 0o755 });
  const saved = process.env['BELLWETHER_HARNESS_DIRS'];
  process.env['BELLWETHER_HARNESS_DIRS'] = bin;
  t.after(() => {
    if (saved === undefined) delete process.env['BELLWETHER_HARNESS_DIRS'];
    else process.env['BELLWETHER_HARNESS_DIRS'] = saved;
  });

  const cwd = path.join(root, 'work', 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  const dir = path.join(root, '.pi', 'agent', 'sessions', 'repo');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-11-30T10-00-00_${SESSION}.jsonl`);
  // A pi session file: its header names the directory it belongs to, which a
  // copy rewrites for the directory the session starts in.
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id: SESSION, cwd, timestamp: '2026-11-30T10:00:00.000Z' })}\n${JSON.stringify({ type: 'message', text: 'the relay between two machines' })}\n`);

  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  const client = new HerdrClient({ socketPath: fake.socketPath });
  const parentId = saveParent(emptyParent('pi', `parent-${path.basename(root)}`, root)).id;
  const watcher = new Watcher({ client, parentId, onEntries: () => {}, tickMs: 50 });
  watcher.start();
  t.after(() => watcher.stop());
  const pushes: Push[] = [];
  const reads = new Map<string, string>();
  const inbox: Inbox = async (_parent, child, message) => {
    pushes.push({ id: message.id, paneId: child.paneId, text: message.text });
    if (options.take !== false) {
      setTimeout(() => {
        reads.set(message.id, new Date().toISOString());
        const pane = world.panes.get(child.paneId);
        if (pane) pane.agent_status = 'working';
        world.emit({ event: 'pane_agent_status_changed', data: { pane_id: child.paneId, agent_status: 'working' } });
      }, 5).unref();
    }
    return { delivered: true, via: 'pi-extension' };
  };
  inbox.read = (_parent, _child, id, signal) =>
    new Promise<string>((resolve, reject) => {
      const timer = setInterval(() => {
        const at = reads.get(id);
        if (at) {
          clearInterval(timer);
          resolve(at);
        }
      }, 5);
      signal.addEventListener('abort', () => {
        clearInterval(timer);
        reject(new Error('aborted'));
      }, { once: true });
    });
  inbox.turnWaitMs = 300;
  return { root, cwd, file, fake, world, client, parentId, watcher, inbox, pushes };
}

/** One entry with a paragraph, as the daemon writes it once it knows the session. */
function entry(space: Room, extra: Partial<KnowledgeEntry> = {}, card: Partial<KnowledgeCard> = {}): KnowledgeEntry {
  return store().putKnowledge({
    ...newKnowledgeEntry({ kind: 'pi', session: SESSION, host: hostName(), machineId: localMachineId(), cwd: space.cwd, repo: 'bellwether', branch: 'main', ...card }),
    names: ['writer'],
    description: { workedOn: 'the relay between two machines', canAnswer: 'why a link waits for a drain', wouldReread: 'src/daemon/relay-links.ts', doNotResume: 'for a change to the CLI', text: TEXT, writtenAt: '2026-05-01T00:00:00.000Z', writtenBy: 'agent' },
    knownAsOf: '2026-05-02T00:00:00.000Z',
    transcript: { path: space.file, checkedAt: '2026-05-03T00:00:00.000Z', present: true },
    lineage: [{ kind: 'spawned', address: 'parent-old', name: 'lead', host: 'local', at: '2026-05-01T00:00:00.000Z' }],
    ...extra,
  });
}

function spawn(space: Room, args: Record<string, unknown>): Promise<string> {
  return runBellwetherTool({ client: space.client, clientFor: async () => space.client, parentId: space.parentId, watcher: space.watcher, inbox: space.inbox }, 'agent_spawn', { prompt: 'Answer what you are asked, then call parent_report.', ...args });
}

function children(space: Room) {
  return readParent(space.parentId)?.children ?? [];
}

/** The panes herdr was asked to type into, which a notice never is. */
function typed(space: Room): string[] {
  return space.fake.requests.filter((request) => request.method === 'agent.prompt').map((request) => String(request.params['prompt'] ?? request.params['text'] ?? ''));
}

async function until<T>(what: string, check: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

/** Drive one finished turn of a child through the fake world, as herdr reports it. */
async function turn(space: Room, paneId: string, seq: number): Promise<void> {
  // The watcher subscribes to a child's pane after the tool returns, and herdr does not replay an event sent before that.
  await new Promise((done) => setTimeout(done, 150));
  const pane = space.world.panes.get(paneId);
  assert.ok(pane, `pane ${paneId} runs the child`);
  pane.agent_status = 'working';
  space.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: paneId, agent_status: 'working' } });
  pane.agent_status = 'idle';
  space.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: paneId, agent_status: 'idle', completion_seq: seq } });
}

test('an entry key resumes on the machine its card names, under a new child id, and keeps the entry', async (t) => {
  const space = await room(t);
  const written = entry(space);
  const reply = await spawn(space, { resume: written.key, name: 'consult-old-writer' });
  assert.match(reply, new RegExp(`Resumed writer \\(${written.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\) as a consultation in pane \\S+, as child (\\S+)`), reply);

  const [child] = children(space);
  assert.ok(child, 'the parent recorded one child');
  assert.equal(children(space).length, 1, 'one child, and not a second record');
  assert.equal(child.name, 'consult-old-writer');
  assert.equal(child.kind, 'pi');
  assert.equal(child.host, 'local');
  assert.equal(child.session?.value, space.file, 'the record names the session file pi reopens');
  assert.notEqual(child.id, written.childIds[0], 'the consultation answers under a new child id');

  const kept = store().knowledge(written.key);
  assert.ok(kept, 'the entry stays');
  assert.equal(kept.description?.text, TEXT, 'the paragraph stays as its author wrote it');
  assert.equal(kept.knownAsOf, '2026-05-02T00:00:00.000Z', 'the last working turn stays where the work ended');
  assert.equal(kept.lineage[0]?.kind, 'consulted', 'the newest stage is the consultation');
  assert.equal(kept.lineage[0]?.address, space.parentId, 'and it names the session that asked');
  assert.equal(kept.consulting?.childId, child.id, 'the entry says a consultation runs under that child');
  assert.match(reply, /records a consulted stage/);
});

test('the notice goes into the session, and nothing is typed into its pane', async (t) => {
  const space = await room(t);
  const written = entry(space);
  await spawn(space, { resume: written.key, name: 'consult' });
  const child = children(space)[0];
  assert.ok(child);
  assert.equal(typed(space).length, 0, 'the notice is never typed into the pane');
  const [push] = space.pushes;
  assert.ok(push, 'the session was pushed the notice');
  assert.equal(push.paneId, child.paneId, 'into the pane herdr opened for it');
  assert.match(push.text, /resumed as a consultation/);
  assert.match(push.text, /this turn is not work/);
  assert.match(push.text, /Answer what you are asked/, 'the prompt rides behind the notice in one message');
  assert.ok(space.pushes.length === 1, 'one message, so nothing lands between the notice and the task');
});

test('a consultation turn leaves knownAsOf alone, and the next working turn moves it once the consultation ends', async (t) => {
  const space = await room(t);
  const written = entry(space);
  await spawn(space, { resume: written.key, name: 'consult' });
  const child = children(space)[0];
  assert.ok(child);

  // The consultation's own turns are answers about the work, not the work.
  await turn(space, child.paneId, 1);
  await until('the watcher to see the turn', () => readParent(space.parentId)?.children[0]?.completionSeq === 1);
  assert.equal(store().knowledge(written.key)?.knownAsOf, '2026-05-02T00:00:00.000Z', 'a consultation turn leaves the last working turn where it was');

  // Its exit ends the consultation: the marker goes, and the child is a session a later start reopens.
  const pane = space.world.panes.get(child.paneId);
  assert.ok(pane);
  space.world.panes.delete(child.paneId);
  space.world.emit({ event: 'pane_closed', data: { pane_id: child.paneId } });
  await until('the watcher to record the exit', () => readParent(space.parentId)?.children[0]?.exitedAt !== undefined);
  const ended = store().knowledge(written.key);
  assert.equal(ended?.consulting, undefined, 'the exit clears the marker');
  assert.equal(ended?.knownAsOf, '2026-05-02T00:00:00.000Z', 'and the exit moves nothing by itself');

  // The next ordinary start of the same session is work, and its turn moves the entry.
  const resumed = await spawn(space, { resume: SESSION, kind: 'pi' });
  assert.match(resumed, /resumed session/, resumed);
  const again = children(space)[0];
  assert.ok(again);
  assert.equal(again.id, child.id, 'the child keeps its id across the resume');
  await turn(space, again.paneId, 2);
  const moved = await until('the last working turn to move', () => {
    const now = store().knowledge(written.key)?.knownAsOf;
    return now !== '2026-05-02T00:00:00.000Z' ? now : undefined;
  });
  assert.ok(moved && moved > '2026-05-02T00:00:00.000Z', 'the next working turn moves the last working turn');
});

test('every refusal arrives in one reply, in the documented order, and nothing changes', async (t) => {
  const space = await room(t);
  const missing = path.join(space.root, 'work', 'gone');
  const written = entry(
    space,
    {
      description: undefined,
      transcript: { path: path.join(space.root, 'gone.jsonl'), checkedAt: '2026-05-03T00:00:00.000Z', present: false },
      consulting: undefined,
    },
    // A harness with no way to bring its session back, so this check fails wherever the case runs.
    { kind: 'omp', session: '5e4d3c2b-1a09-4f8e-9d7c-6b5a49382716', cwd: missing },
  );
  // A pane already runs the session, so the last check fails too.
  const running = space.world.add({ pane_id: 'w1:p9', agent: 'omp', agent_session: { agent: 'omp', kind: 'id', source: 'herdr:omp', value: written.card.session } });
  assert.ok(running);
  const created = space.fake.requests.filter((request) => request.method === 'tab.create').length;

  const failure = await spawn(space, { resume: written.key, name: 'consult' }).catch((error: unknown) => error as Error | string);
  assert.ok(failure instanceof Error, 'the call refuses');
  const text = failure instanceof Error ? failure.message : failure;
  assert.match(text, /was not resumed, and nothing was started/);
  // Every check that failed is in the reply, in the order a person fixes them.
  const present = KNOWLEDGE_RESUME_ORDER.filter((check) => text.includes(`- ${check}:`));
  assert.deepEqual(present, ['undescribed', 'transcript', 'harness', 'directory', 'session'], 'the reply names each failing check once, in order');
  assert.doesNotMatch(text, /- machine:/, 'this machine is the one the card names, so that check passed');

  assert.equal(children(space).length, 0, 'no child record was written');
  assert.equal(space.fake.requests.filter((request) => request.method === 'tab.create').length, created, 'no tab was opened');
  const after = store().knowledge(written.key);
  assert.equal(after?.consulting, undefined, 'no marker was set');
  assert.equal(after?.lineage.length, written.lineage.length, 'no stage was added');
});

test('a knowledge entry refuses owns_worktree and says why, before anything is written (issue #940)', async (t) => {
  const space = await room(t);
  const written = entry(space);
  const created = space.fake.requests.filter((request) => request.method === 'tab.create').length;

  for (const owns_worktree of [true, false]) {
    const outcome = await spawn(space, { resume: written.key, name: 'consult', owns_worktree }).catch((error: Error) => error.message);
    assert.equal(
      outcome,
      `owns_worktree applies to a child that starts now in a worktree made for it, and ${written.key} resumes as a consultation, which answers questions in a directory it didn't make, so it takes no claim. Nothing was started: omit owns_worktree.`,
    );
  }
  assert.equal(children(space).length, 0, 'no child record was written');
  assert.equal(space.fake.requests.filter((request) => request.method === 'tab.create').length, created, 'no tab was opened');
  const after = store().knowledge(written.key);
  assert.equal(after?.consulting, undefined, 'no marker was set');
  assert.equal(after?.lineage.length, written.lineage.length, 'no stage was added');
});

test('accept_undescribed resumes an entry with no paragraph, and the reply says so', async (t) => {
  const space = await room(t);
  const written = entry(space, { description: undefined });
  const reply = await spawn(space, { resume: written.key, name: 'consult', accept_undescribed: true });
  assert.match(reply, /holds no paragraph, which accept_undescribed accepted/, reply);
  assert.equal(children(space).length, 1);
  const kept = store().knowledge(written.key);
  assert.equal(kept?.description, undefined, 'nothing wrote a paragraph on its behalf');
  assert.equal(kept?.consulting?.childId, children(space)[0]?.id);

  // Without the flag the same entry is refused, and the refusal names it.
  const other = entry(space, { description: undefined }, { session: 'another-session' });
  const refused = await spawn(space, { resume: other.key, name: 'second' }).catch((error: unknown) => error as Error | string);
  const refusedText = refused instanceof Error ? refused.message : refused;
  assert.match(refusedText, /- undescribed:/);
  assert.match(refusedText, /accept_undescribed/);
});

test('a folder that has gone with cwd copies the session, reads the copy back, and a failed copy changes nothing', async (t) => {
  const space = await room(t);
  const moved = path.join(space.root, 'work', 'elsewhere');
  fs.mkdirSync(moved, { recursive: true });
  const written = entry(space);
  // The folder the entry names has gone, which is what the cwd repairs.
  fs.rmSync(space.cwd, { recursive: true, force: true });

  const reply = await spawn(space, { resume: written.key, name: 'consult', cwd: moved });
  assert.match(reply, /had gone, so Bellwether copied its session to/, reply);
  const child = children(space)[0];
  assert.ok(child);
  assert.equal(child.cwd, moved, 'the child runs in the directory the caller named');
  // The copy is where pi looks for a session from that directory, with the same bytes.
  const layout = targetSessionLayout('pi', path.basename(space.file), moved, harnessDirs());
  assert.equal(child.session?.value, layout.file, 'the record names the copied file');
  assert.ok(fs.existsSync(layout.file), 'the session file is there');
  // A pi session's header is rewritten for the directory it now runs in, as a
  // move does, and every other byte crosses unchanged.
  const crossed = fs.readFileSync(layout.file, 'utf8').split('\n');
  const source = fs.readFileSync(space.file, 'utf8').split('\n');
  assert.equal(JSON.parse(crossed[0] ?? '{}').cwd, moved, 'the header names the directory the session now runs in');
  assert.deepEqual(crossed.slice(1), source.slice(1), 'every other byte of the session crossed');
  assert.equal(store().knowledge(written.key)?.description?.text, TEXT, 'the entry kept its paragraph through the copy');

  // A copy that cannot land changes nothing: a different conversation already sits where it would write.
  const blocked = path.join(space.root, 'work', 'blocked');
  fs.mkdirSync(blocked, { recursive: true });
  const goneAgain = path.join(space.root, 'work', 'gone-again');
  fs.rmSync(goneAgain, { recursive: true, force: true });
  const secondFile = path.join(path.dirname(space.file), `2026-12-01T10-00-00_second-session.jsonl`);
  fs.writeFileSync(secondFile, `${JSON.stringify({ type: 'session', version: 3, id: 'second-session', cwd: goneAgain, timestamp: '2026-12-01T10:00:00.000Z' })}\n`);
  const second = entry(space, { transcript: { path: secondFile, checkedAt: '2026-12-01T11:00:00.000Z', present: true } }, { session: 'second-session', cwd: goneAgain });
  const blockedLayout = targetSessionLayout('pi', path.basename(secondFile), blocked, harnessDirs());
  fs.mkdirSync(path.dirname(blockedLayout.file), { recursive: true });
  fs.writeFileSync(blockedLayout.file, 'another conversation\n');
  const failed = await spawn(space, { resume: second.key, name: 'third', cwd: blocked }).catch((error: unknown) => error as Error | string);
  const failedText = failed instanceof Error ? failed.message : failed;
  assert.match(failedText, /was not resumed, and nothing changed/, failedText);
  assert.equal(fs.readFileSync(blockedLayout.file, 'utf8'), 'another conversation\n', 'the file that was there is untouched');
  assert.equal(children(space).length, 1, 'no second child record');
  assert.equal(store().knowledge(second.key)?.consulting, undefined, 'no marker was set for the failed copy');
  assert.equal(harnessStarts(space.fake).length, 1, 'and no second harness started');
});

test('a consultation whose start fails and whose pane herdr would not close names the pane, and never says that nothing changed', async (t) => {
  const space = await room(t);
  const answer = space.world.answer.bind(space.world);
  space.world.answer = (request) =>
    harnessStart(request) !== undefined
      ? { error: { code: 'agent_start_failed', message: 'pi would not start' } }
      : request.method === 'pane.close'
        ? { error: { code: 'busy', message: 'refused the close' } }
        : answer(request);
  const written = entry(space);
  const refusal = (args: Record<string, unknown>): Promise<string> => spawn(space, { resume: written.key, name: 'reader', ...args }).then(() => '', (fault: Error) => fault.message);
  const text = await refusal({});
  assert.match(text, /was not resumed: .*pi would not start\. Closing pane \S+ failed, so it may still be open and something may still run in it: /);
  assert.doesNotMatch(text, /nothing changed|removed the copy/);

  // With a folder of its own, the consultation ran on a copy, which goes although the pane may still use it.
  const moved = path.join(space.root, 'work', 'elsewhere');
  fs.mkdirSync(moved, { recursive: true });
  const copied = await refusal({ cwd: moved });
  assert.match(copied, /Closing pane \S+ failed, so it may still be open and something may still run in it: /);
  assert.ok(copied.endsWith(`. Bellwether removed the copy of its session that it had made for ${moved}`), copied);
  assert.equal(fs.existsSync(targetSessionLayout('pi', path.basename(space.file), moved, harnessDirs()).file), false, 'the copy is gone');
});

/** This case's routes file: one launcher for pi, whose tier its line carries. */
function writePiRoutes(root: string): () => void {
  const before = process.env['BELLWETHER_ROUTES'];
  const file = path.join(root, 'routes.json');
  process.env['BELLWETHER_ROUTES'] = file;
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      routes: {
        'example-router': {
          launcher: ['example-router', '--yes'],
          tierArgs: ['--model', '{tier}'],
          tiers: ['example-front', 'example-fast'],
          defaultTier: 'example-front',
          harnesses: ['pi'],
        },
      },
    }, null, 2)}\n`,
  );
  return () => {
    if (before === undefined) delete process.env['BELLWETHER_ROUTES'];
    else process.env['BELLWETHER_ROUTES'] = before;
  };
}

test('a consultation resumed with via none leaves the route its card names, and the card follows (issue #799)', async (t) => {
  const space = await room(t);
  t.after(writePiRoutes(space.root));
  const written = entry(space, {}, { route: 'example-router' });
  await spawn(space, { resume: written.key, name: 'consult-bare', via: 'none' });

  const child = children(space)[0];
  assert.ok(child);
  assert.equal(child.route, undefined, 'the switch took the consultation off its route, so it runs on the account its session started with');
  assert.doesNotMatch(String(space.world.panes.get(child.paneId)?.typed), /example-router/, 'no launcher went on the launch line');
  assert.equal(store().knowledge(written.key)?.card.route, undefined, 'the card follows, so a resume after a daemon restart does not replay the route');
});

test('a consultation resumes on the tier its card records, not the route\'s default (issue #802)', async (t) => {
  const space = await room(t);
  t.after(writePiRoutes(space.root));
  const written = entry(space, {}, { route: 'example-router', routeTier: 'example-fast' });
  await spawn(space, { resume: written.key, name: 'consult-tier' });

  const child = children(space)[0];
  assert.ok(child);
  assert.deepEqual(child.route, { name: 'example-router', tier: 'example-fast' }, 'the consultation keeps the tier the session last ran on');
  assert.match(String(space.world.panes.get(child.paneId)?.typed), /--model example-fast/);
});

test('a consultation resumed with a route takes it, even when its card names none (issue #799)', async (t) => {
  const space = await room(t);
  t.after(writePiRoutes(space.root));
  const written = entry(space);
  await spawn(space, { resume: written.key, name: 'consult-routed', via: 'example-router' });

  const child = children(space)[0];
  assert.ok(child);
  assert.deepEqual(child.route, { name: 'example-router', tier: 'example-front' }, 'the switch put the consultation on the route the caller named');
  assert.match(String(space.world.panes.get(child.paneId)?.typed), /example-router/, 'the launcher went on the launch line');
  assert.equal(store().knowledge(written.key)?.card.route, 'example-router', 'the card follows, so the next resume replays the route the caller chose');
});

// A root session whose own start herdr has not confirmed, asked for by `agent_spawn` (issue #1024).
// Each call starts the session as a new child, so it finds no child record that names the pane.
const AS_A_CHILD: readonly { name: string; args: (key: string) => Record<string, unknown> }[] = [
  { name: 'a knowledge entry', args: (key) => ({ resume: key, name: 'consult-old-writer' }) },
  { name: 'a session id with its kind', args: () => ({ resume: SESSION, kind: 'pi', name: 'reopened' }) },
];

for (const { name, args } of AS_A_CHILD) {
  test(`agent_spawn with resume on ${name} refuses while an unnamed program runs in the pane of the session's own record`, async (t) => {
    const space = await room(t);
    const written = entry(space);
    const root = saveParent(emptyParent('pi', SESSION, space.cwd, { host: hostName(), machineId: localMachineId(), paneId: 'w1:p7' }));
    space.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'pi', agent_status: 'blocked' });
    const answer = await spawn(space, args(written.key)).catch((error: Error) => error.message);
    assert.equal(harnessStarts(space.fake).length, 0, `it started a second copy, and answered: ${answer}`);
    assert.match(answer, /w1:p7.*named no session/s);
    assert.equal(children(space).length, 0, 'the refusal leaves no child record');
    assert.equal(store().knowledge(written.key)?.consulting, undefined, 'and no consulting marker');
    assert.equal(readParent(root.id)?.paneId, 'w1:p7', 'the session keeps its own record');

    space.world.panes.delete('w1:p7');
    await spawn(space, args(written.key));
    assert.equal(harnessStarts(space.fake).length, 1, 'it starts once that pane closed');
  });

  test(`agent_spawn with resume on ${name} starts a session that has no record of its own`, async (t) => {
    const space = await room(t);
    const written = entry(space);
    await spawn(space, args(written.key));
    assert.equal(harnessStarts(space.fake).length, 1);
    assert.equal(children(space).length, 1);
  });
}

// The consultation's own start has finished here, and the question comes up afterwards.
test('bellwether resume of a root session refuses once the spawn of a consultation has returned and its harness waits at a question', async (t) => {
  const space = await room(t);
  const written = entry(space);
  const root = saveParent(emptyParent('pi', SESSION, space.cwd, { host: hostName(), machineId: localMachineId() }));
  await spawn(space, { resume: written.key, name: 'consult-old-writer' });
  const pane = space.world.panes.get(children(space)[0]?.paneId ?? '');
  assert.ok(pane, 'the consultation has a pane');
  // herdr has named no session for it, as while its harness waits at a question.
  delete pane.agent_session;
  pane.agent_status = 'blocked';
  assert.equal(harnessStarts(space.fake).length, 1);
  const answer = await resumeSession(space.client, root.id, { sessionReportMs: 200 }).catch((error: Error) => error.message);
  assert.equal(harnessStarts(space.fake).length, 1, `the resume started a second copy, and answered: ${answer}`);
});
