// Tier 2: a session that is still starting (issue #1024). A start counts as
// done a few seconds after its harness, even when herdr has named no session
// for the pane yet, as while pi waits on its trust question. Each case starts
// a root session that way, changes what its pane shows, and asks for the
// session again from a card, with `bellwether resume`, as a consultation and with agent_restart.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { cardOfSession, ensureEntry } from '../../src/core/knowledge-lineage.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { newPluginToken, tokenHash } from '../../src/core/plugins.ts';
import { lastPaneRefusal } from '../../src/core/pane-agent.ts';
import { emptyParent, mutateParent, readParent, saveParent } from '../../src/core/registry.ts';
import { restartParent, runAgentRestart } from '../../src/core/restart.ts';
import { resumeSession } from '../../src/core/session-resume.ts';
import { store } from '../../src/core/store/index.ts';
import { daemonConsult, daemonPluginGrant, daemonResume } from '../../src/daemon/client.ts';
import { PluginClient } from '../../src/daemon/plugin-client.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { harnessStarts, startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakePane, type FakeWorld, type FakeWorldOptions } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';
import '../fixtures/quiet-machine.ts';

const SESSION = 'example-root-session';

/** What a start asks herdr about the last pane. */
type Asked = 'pane.get' | 'pane.process_info' | 'agent.list';

interface Place {
  world: FakeWorld;
  pane: FakePane;
  /** Pane ids herdr still answers for though its list has the pane under another. */
  moved: Map<string, string>;
  /** Have herdr fail each question of this kind. */
  mute: (method: Asked, times?: number) => void;
}

/** The wait for herdr to name a session, short because herdr names none in the first start. */
const HOOKS = { sessionReportMs: 200 };

/** A root pi session whose first start ended with its harness on a question, and each way to ask for it again. */
async function starting(t: test.TestContext) {
  const { root, home } = isolate(t, 'bellwether-starting-');
  const naming: FakeWorldOptions = { sessionReportsAfterMs: 'never' };
  const world = fakeWorld('w1', naming);
  world.add({ pane_id: 'w1:p0' });
  const moved = new Map<string, string>();
  const muted = new Map<string, number>();
  const fake = await startFakeHerdr({
    respond: (request) => {
      const named = String(request.params['pane_id']);
      const pane = world.panes.get(moved.get(named) ?? named);
      const silent = muted.get(request.method) ?? 0;
      if (silent > 0) muted.set(request.method, silent - 1);
      if (silent > 0) return { error: { code: 'internal', message: 'herdr is starting' } };
      if (request.method === 'pane.get') return pane ? { result: { type: 'pane_info', pane } } : { error: { code: 'pane_not_found', message: 'no such pane' } };
      if (request.method === 'pane.process_info' && pane) return world.respond({ ...request, params: { ...request.params, pane_id: pane.pane_id } });
      return world.respond(request);
    },
  });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const record = saveParent(emptyParent('pi', SESSION, root, { host: LOCAL_HOST, workspaceId: 'w1', herdrSocket: fake.socketPath }));
  const sessions = path.join(process.env['PI_CODING_AGENT_DIR'] as string, 'sessions', path.basename(root));
  fs.mkdirSync(sessions, { recursive: true });
  const file = path.join(sessions, `2026-12-24T00-00-00-000Z_${SESSION}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: SESSION, cwd: root })}\n`);
  t.after(() => fs.rmSync(sessions, { recursive: true, force: true }));
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  const token = newPluginToken();
  await daemonPluginGrant({ name: 'example-inbox', visibility: 'machine', tokenSha256: tokenHash(token) }, { socketPath, home });
  const { client } = await PluginClient.connect({ name: 'example-inbox', token, socketPath });
  t.after(async () => {
    client.close();
    await daemon.close();
    await fake.stop();
  });
  const inbox = async (key: string): Promise<string> => JSON.stringify(await client.resume({ key, to: `session:${record.id}`, text: 'Go on.', by: 'person' }));
  const command = (): Promise<string> => daemonResume({ target: record.id, herdrSocket: fake.socketPath }, { home, socketPath, spawn: false }).catch((error: Error) => error.message);
  const consult = (): Promise<string> => {
    const entry = ensureEntry(cardOfSession(record));
    store().putKnowledge({ ...entry, transcript: { path: file, checkedAt: new Date().toISOString(), present: true } });
    return daemonConsult({ target: entry.key, herdrSocket: fake.socketPath }, { home, socketPath, spawn: false }).catch((error: Error) => error.message);
  };
  const starts = (): number => harnessStarts(fake).filter((start) => start.args.some((arg) => arg.includes(SESSION))).length;
  const direct = new HerdrClient({ socketPath: fake.socketPath });
  const restart = (): Promise<string> => runAgentRestart(direct, 'pi-example-asker', {}, HOOKS, record.id, undefined, undefined, false, false).catch((error: Error) => error.message);
  const first = await resumeSession(direct, record.id, HOOKS);
  assert.equal(starts(), 1, 'the first start ran its harness');
  // herdr names the session of any later start at once, so no case waits for it.
  delete naming.sessionReportsAfterMs;
  const pane = world.panes.get(readParent(record.id)?.paneId ?? '');
  assert.ok(pane && !pane.agent_session, 'the record names the pane it opened, and herdr named no session there');
  return { place: { world, pane, moved, mute: (method, times = Number.POSITIVE_INFINITY) => void muted.set(method, times) } satisfies Place, record, direct, socketPath, herdr: fake.socketPath, first, inbox, command, consult, restart, starts };
}

/** What the pane of the first start shows by the time somebody asks again. */
const STAYS: readonly { name: string; then: (place: Place) => void; says: RegExp }[] = [
  { name: 'its harness still waits on its question', then: () => {}, says: /named no session/ },
  {
    name: 'a person moved its pane to another workspace, where it has another id',
    then: ({ world, pane, moved }) => {
      world.panes.delete(pane.pane_id);
      world.panes.set('w2:p1', { ...pane, pane_id: 'w2:p1', workspace_id: 'w2' });
      moved.set(pane.pane_id, 'w2:p1');
    },
    says: /named no session/,
  },
  { name: 'its harness quit, and another agent runs in the pane that herdr has not named yet', then: ({ pane }) => Object.assign(pane, { agent: 'codex', args: [] }), says: /named no session/ },
  { name: 'herdr has not recognized the program in it', then: ({ pane }) => { delete pane.agent; pane.agent_status = 'unknown'; pane.foreground = 'program'; }, says: /a program herdr didn't name \(process 900001\) runs in pane .*named no session/ },
  { name: 'herdr does not say what runs in its pane', then: ({ mute }) => mute('pane.process_info'), says: /herdr/ },
  { name: 'herdr does not say whether its pane is there', then: ({ mute }) => mute('pane.get'), says: /herdr/ },
];

const ENDS: readonly { name: string; then: (place: Place) => void }[] = [
  { name: 'its pane closed', then: ({ world, pane }) => void world.panes.delete(pane.pane_id) },
  { name: 'its harness quit, and its pane is back at the shell', then: ({ pane }) => { delete pane.agent; pane.agent_status = 'unknown'; pane.foreground = 'shell'; } },
  { name: 'its harness quit, and herdr names another session in its pane', then: ({ pane }) => { pane.agent_session = { agent: 'pi', kind: 'id', source: 'herdr:pi', value: 'example-other-session' }; } },
];

const WAYS = ['another card', 'bellwether resume', 'a consultation'] as const;
type Started = Awaited<ReturnType<typeof starting>>;
const ask = (how: (typeof WAYS)[number], { inbox, command, consult }: Started, card: string): Promise<string> => (how === 'another card' ? inbox(card) : how === 'bellwether resume' ? command() : consult());
/** What each way answers when it starts the session. */
const STARTED = /"outcome":"resumed"|^Resumed session|^Consulted/;

test('a session whose start herdr has not confirmed is not started again while something runs in its pane', { timeout: 300_000 }, async (t) => {
  for (const { name, then, says } of STAYS) {
    for (const how of WAYS) {
      await t.test(`${name}: ${how}`, async (t) => {
        const it = await starting(t);
        then(it.place);
        const answer = await ask(how, it, 'card-2/answer-1');
        t.diagnostic(`${how}: ${answer}`);
        assert.equal(it.starts(), 1, `${how} started a second copy, and answered: ${answer}`);
        assert.match(answer, says, how);
        assert.doesNotMatch(answer, /already runs|still runs/, `${how} cannot know that the agent there is this session`);
      });
    }
  }
});

test('nothing in the pane of an unconfirmed start keeps its session from starting again', { timeout: 300_000 }, async (t) => {
  for (const { name, then } of ENDS) {
    for (const how of WAYS) {
      await t.test(`${name}: ${how}`, async (t) => {
        const it = await starting(t);
        then(it.place);
        const answer = await ask(how, it, 'card-2/answer-1');
        t.diagnostic(`${how}: ${answer}`);
        assert.equal(it.starts(), 2, answer);
        assert.match(answer, STARTED);
      });
    }
  }
});

test('a refused start goes through once the pane of the unconfirmed start is free', { timeout: 300_000 }, async (t) => {
  for (const { name, then } of ENDS) {
    for (const how of WAYS) {
      await t.test(`${name}: ${how}`, async (t) => {
        const it = await starting(t);
        const refused = await ask(how, it, 'card-2/answer-1');
        assert.equal(it.starts(), 1, `${how} started a second copy, and answered: ${refused}`);
        then(it.place);
        const answer = await ask(how, it, 'card-3/answer-1');
        assert.equal(it.starts(), 2, `${how} still refused, and answered: ${answer}`);
        assert.match(answer, STARTED);
      });
    }
  }
});

test('agent_restart asks about the recorded pane that herdr no longer lists', { timeout: 60_000 }, async (t) => {
  // The session's connection closed, which is when a restart no longer refuses over a pane it cannot see.
  const left = (id: string): unknown => mutateParent(id, (parentRecord) => { parentRecord.disconnectedAt = new Date().toISOString(); });
  await t.test('it refuses while something runs there under another id', async (t) => {
    const it = await starting(t);
    STAYS[1]?.then(it.place);
    left(it.record.id);
    const answer = await it.restart();
    assert.equal(it.starts(), 1, `agent_restart started a second copy, and answered: ${answer}`);
    assert.match(answer, /named no session/);
  });
  await t.test('it starts the session once that pane closed', async (t) => {
    const it = await starting(t);
    ENDS[0]?.then(it.place);
    left(it.record.id);
    const answer = await it.restart();
    assert.equal(it.starts(), 2, answer);
  });
});

test('a resume does not report another session in the new pane when herdr named none', { timeout: 30_000 }, async (t) => {
  const { first } = await starting(t);
  assert.doesNotMatch(first, /another session/, first);
  assert.match(first, /herdr has named no session/, first);
});

test('the look asks herdr once more when a question fails, and refuses when both fail', { timeout: 60_000 }, async (t) => {
  for (const method of ['pane.get', 'pane.process_info', 'agent.list'] as const) {
    for (const times of [1, 2]) {
      await t.test(`${method} fails ${times === 1 ? 'once' : 'twice'}`, async (t) => {
        const { place, record, direct } = await starting(t);
        // The pane holds another session, so every question gets asked and the start is free to go.
        Object.assign(place.pane, { agent_session: { agent: 'pi', kind: 'id', source: 'herdr:pi', value: 'example-other-session' } });
        place.mute(method, times);
        const refused = await lastPaneRefusal(direct, readParent(record.id)?.paneId, SESSION);
        if (times === 1) assert.equal(refused, undefined);
        else assert.match(refused ?? '', /herdr could not say what runs in pane/);
      });
    }
  }
});

test('a resume starts the session after one failed answer about its last pane', { timeout: 30_000 }, async (t) => {
  const it = await starting(t);
  ENDS[1]?.then(it.place);
  it.place.mute('pane.process_info', 1);
  const answer = await it.command();
  assert.equal(it.starts(), 2, answer);
});

/** The session's harness has quit, and somebody typed a command at the shell of its pane, which has the foreground while it waits. */
function typedThere(pane: FakePane, group: number): void {
  delete pane.agent;
  Object.assign(pane, { agent_status: 'unknown', foreground: 'program', foregroundGroup: group, processes: [{ pid: group, name: 'node' }] });
}

for (const how of ['bellwether resume', 'a consultation'] as const) {
  test(`${how} typed in the session's own old pane starts the session`, { timeout: 30_000 }, async (t) => {
    const it = await starting(t);
    typedThere(it.place.pane, process.pid);
    const answer = await ask(how, it, '');
    assert.equal(it.starts(), 2, answer);
    assert.match(answer, STARTED);
  });

  test(`${how} run by a harness from its shell tool in that pane is refused`, { timeout: 30_000 }, async (t) => {
    const it = await starting(t);
    // The harness leads the group, and the command is one of the processes in it.
    Object.assign(it.place.pane, { processes: [{ pid: 900_001, name: 'pi' }, { pid: process.pid, name: 'node' }] });
    const answer = await ask(how, it, '');
    assert.equal(it.starts(), 1, answer);
    assert.match(answer, /pi \(process 900001\) runs in pane/);
  });
}

test('a command that does not name its process is refused in that pane, as an older one is', { timeout: 30_000 }, async (t) => {
  const it = await starting(t);
  typedThere(it.place.pane, process.pid);
  const answer = await new Promise<string>((resolve, reject) => {
    const socket = net.connect(it.socketPath, () => socket.write(`${JSON.stringify({ type: 'resume', id: 'r1', target: it.record.id, herdrSocket: it.herdr })}\n`));
    let heard = '';
    socket.on('data', (data) => {
      heard += String(data);
      if (heard.includes('\n')) { socket.end(); resolve(heard); }
    });
    socket.on('error', reject);
  });
  assert.equal(it.starts(), 1, answer);
  assert.match(answer, /named no session/);
});

test('the refusal names an editor in the pane without its arguments, and the start goes through once the editor quit', { timeout: 60_000 }, async (t) => {
  const it = await starting(t);
  const { pane } = it.place;
  delete pane.agent;
  Object.assign(pane, { agent_status: 'unknown', foreground: 'program', processes: [{ pid: 900_001, name: 'vim', argv: ['vim', '-c', 'set backup', '/example/private-notes.txt', '--example-token=example-value'] }] });
  const refused = await it.command();
  assert.equal(it.starts(), 1, refused);
  assert.match(refused, new RegExp(`vim \\(process 900001\\) runs in pane ${pane.pane_id}, where session \\S+ last ran`));
  assert.doesNotMatch(refused, /private-notes|example-token|example-value|set backup/);
  assert.match(refused, /goes through once that program has quit, the pane has closed or herdr names another session there/);
  delete pane.processes;
  pane.foreground = 'shell';
  const answer = await it.command();
  assert.equal(it.starts(), 2, answer);
});

test('a start skips the pane its caller closed, and no other', { timeout: 60_000 }, async (t) => {
  for (const closed of ['its own', 'another']) {
    await t.test(closed, async (t) => {
      const it = await starting(t);
      const paneId = it.place.pane.pane_id;
      it.place.mute('pane.get');
      const outcome = await restartParent(it.direct, it.record.id, HOOKS, { paneGone: true, closedPane: closed === 'its own' ? paneId : 'w9:p9' }).then(() => '', (error: Error) => error.message);
      assert.equal(it.starts(), closed === 'its own' ? 2 : 1, outcome);
      if (closed === 'another') assert.match(outcome, /herdr could not say what runs in pane/);
    });
  }
});
