// Tier 2: the session id a Claude Code spawn chooses before the launch, against
// the fake herdr socket. herdr can name no session when the spawn looks, or
// name another agent's, and the record still names the child's own. A claude
// without the option starts as before, and the reply says the id was observed.
// The fake claude is a script that exits on an option it lacks, and the case
// runs it with the arguments the spawn typed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent, updateChild } from '../../src/core/registry.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { fakeClaude, type FakeClaudeKind } from '../fixtures/fake-claude.ts';
import { harnessStart, startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld, type FakeWorldOptions } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

/** Named here rather than imported, so the file also loads against sources from before the choice existed. */
const LAUNCH_ID_BINARY_ENV = 'BELLWETHER_LAUNCH_ID_BINARY';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Room {
  world: FakeWorld;
  parentId: string;
  ctx: ToolContext;
  /** The arguments of each harness start, and the child's record as it stood then. */
  starts: { args: string[]; record: ChildRecord | undefined; exit: number | null }[];
  child(): ChildRecord;
  /** The events the parent's watcher handed over. */
  heard: string[];
  /** The workspaces herdr was asked to close. */
  closedWorkspaces: string[];
  /** herdr refuses the next start, after the line was typed. */
  refuseNext: boolean;
  /** The claude the tab's shell runs, when it is not the one the daemon finds. */
  inShell?: string;
  /** What the harness prints as it exits at once, whatever its arguments. */
  dies?: string;
  /** How long a harness that dies holds the pane first. */
  diesAfterMs?: number;
  /** herdr detects the harness before it exits, then releases it and calls the pane idle, as 0.9.5 does. */
  seenFirst?: boolean;
}

async function room(t: test.TestContext, kind: FakeClaudeKind, options: FakeWorldOptions = {}): Promise<Room> {
  const { root } = isolate(t, 'bellwether-launch-session-');
  const { file } = fakeClaude(path.join(root, 'bin', 'claude'), kind);
  const saved = process.env[LAUNCH_ID_BINARY_ENV];
  process.env[LAUNCH_ID_BINARY_ENV] = file;
  t.after(() => {
    if (saved === undefined) delete process.env[LAUNCH_ID_BINARY_ENV];
    else process.env[LAUNCH_ID_BINARY_ENV] = saved;
  });
  const parentId = saveParent(emptyParent('claude-code', path.basename(root), root, { workspaceId: 'w1' })).id;
  const world = fakeWorld('w1', options);
  const starts: Room['starts'] = [];
  const heard: string[] = [];
  const closedWorkspaces: string[] = [];
  const space: Pick<Room, 'refuseNext' | 'inShell' | 'dies' | 'diesAfterMs' | 'seenFirst'> = { refuseNext: false };
  const fake = await startFakeHerdr({
    respond: (request) => {
      if (request.method === 'workspace.close') closedWorkspaces.push(String(request.params['workspace_id']));
      const start = harnessStart(request);
      if (start !== undefined) {
        const args = start.args as string[];
        starts.push({ args, record: structuredClone(readParent(parentId)?.children[0]), exit: null });
        const ran = spawnSync(space.inShell ?? file, args, { encoding: 'utf8' });
        (starts.at(-1) as Room['starts'][number]).exit = ran.status;
        const printed = space.dies ?? (ran.status ? ran.stderr : undefined);
        const pane = world.panes.get(start.paneId);
        if (printed !== undefined && pane) {
          // The harness is gone at once: the shell has the pane back, below what the harness printed.
          pane.foreground = space.diesAfterMs ? 'program' : 'shell';
          if (space.diesAfterMs) setTimeout(() => (pane.foreground = 'shell'), space.diesAfterMs);
          pane.screen = `$ command claude ${args.join(' ')}\n${printed.trim()}\n$ `;
          if (space.seenFirst) {
            const data = { pane_id: pane.pane_id, workspace_id: 'w1', agent: 'claude' };
            setTimeout(() => world.emit({ event: 'pane_agent_detected', data }), 20);
            setTimeout(() => {
              world.emit({ event: 'pane_agent_detected', data: { ...data, released: true, final_status: 'idle' } });
              world.emit({ event: 'pane.agent_status_changed', data: { ...data, agent_status: 'idle' } });
            }, 60);
          }
          return { result: { type: 'ok' } };
        }
        if (space.refuseNext) {
          space.refuseNext = false;
          return { error: { code: 'example_refusal', message: 'the example start failed' } };
        }
      }
      return world.respond(request);
    },
  });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  const client = new HerdrClient({ socketPath: fake.socketPath });
  const ctx: ToolContext = {
    client,
    clientFor: async (host) => {
      if (host === LOCAL_HOST) return client;
      throw new Error(`herdr has no saved machine ${host}`);
    },
    parentId,
    watcher: new Watcher({ client, parentId, onEntries: (entries) => heard.push(...entries.map((entry) => `${entry.name} ${entry.event}`)), tickMs: 60_000, screenPollMs: 0 }),
  };
  return Object.assign(space, { world, parentId, ctx, starts, heard, closedWorkspaces, child: () => readParent(parentId)?.children[0] as ChildRecord });
}

const session = (start: Room['starts'][number] | undefined): string | undefined => (start?.args.includes('--session-id') ? start.args[start.args.indexOf('--session-id') + 1] : undefined);

const spawnIt = (space: Room, args: string[] = []): Promise<string> => runBellwetherTool(space.ctx, 'agent_spawn', { kind: 'claude', name: 'builder', ...(args.length ? { args } : {}) });

test('a spawn records the session it chose, though herdr names none when the spawn looks', async (t) => {
  const space = await room(t, 'takes', { sessionReportsAfterMs: 'never' });
  const reply = await spawnIt(space);
  const chosen = space.child().session;
  assert.ok(chosen, 'the record has a session');
  assert.equal(chosen.kind, 'id');
  assert.match(chosen.value, UUID);
  const start = space.starts[0];
  assert.deepEqual(start?.record?.session, chosen, 'the record named it before the harness started');
  assert.equal(session(start), chosen.value);
  assert.equal(start?.exit, 0);
  assert.doesNotMatch(reply, /observed/);
});

test('another agent in the pane does not become the child', async (t) => {
  const space = await room(t, 'takes');
  space.world.onStart = (pane) => {
    pane.agent_session = { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'somebody-else' };
  };
  await spawnIt(space);
  assert.match(space.child().session?.value ?? '', UUID);
});

test('two spawns choose two ids, and one that failed leaves its id behind', async (t) => {
  const space = await room(t, 'takes');
  space.refuseNext = true;
  await assert.rejects(spawnIt(space), /the example start failed/);
  assert.equal(readParent(space.parentId)?.children.length, 0, 'the failed spawn left no record');
  await spawnIt(space);
  const ids = space.starts.map(session);
  assert.equal(ids.length, 2, 'each spawn started the harness once');
  assert.notEqual(ids[0], ids[1], 'the second start cannot meet the first one\'s session');
  assert.equal(space.child().session?.value, ids[1]);
});

for (const [kind, why] of [['lacks', /did not list --session-id in its help\./], ['fails', /did not list --session-id in its help\./]] as const) {
  test(`a claude that ${kind === 'lacks' ? 'lacks the option' : 'gives no answer'} starts as before, and the reply says the session was observed`, async (t) => {
    const space = await room(t, kind);
    const reply = await spawnIt(space);
    const start = space.starts[0];
    assert.ok(start && !start.args.includes('--session-id'), `the launch line: ${start?.args.join(' ')}`);
    assert.equal(start.exit, 0, 'that claude runs with the arguments it was given');
    assert.equal(start.record?.session, undefined, 'no id was chosen');
    const seen = space.child().session?.value;
    assert.ok(seen?.startsWith('fresh-'), 'the record has the session herdr named');
    assert.match(reply, new RegExp(`builder's session id was observed after the launch, not chosen before it, and herdr named session ${seen}: `));
    assert.match(reply, why);
  });
}

for (const seenFirst of [false, true]) {
  test(`an older claude that only the tab's shell runs is started once more, observed${seenFirst ? ', when herdr detected it before it exited' : ''}`, async (t) => {
    const space = await room(t, 'takes');
    space.inShell = fakeClaude(path.join(process.env['BELLWETHER_HOME'] as string, 'shell-bin', 'claude'), 'lacks').file;
    space.seenFirst = seenFirst;
    space.ctx.watcher.start();
    t.after(() => space.ctx.watcher.stop());
    const { sessionNote } = await spawnChild(space.ctx.client, readParent(space.parentId) as ParentRecord, { kind: 'claude', name: 'builder', startupTimeoutMs: 2_000, redrawMs: 20 }, undefined, { forget: (id) => space.ctx.watcher.forget(id) });
    assert.equal(space.starts.length, 2);
    const [first, second] = space.starts;
    assert.match(session(first) ?? '', UUID);
    assert.equal(first?.exit, 1, 'the older claude exits on the flag');
    assert.equal(session(second), undefined);
    assert.equal(second?.exit, 0);
    assert.equal(second?.record?.session, undefined, 'the chosen id left the record before the second start');
    const child = space.child();
    assert.equal(readParent(space.parentId)?.children.length, 1, 'nothing is left of the first start');
    assert.notEqual(second?.record?.id, first?.record?.id);
    assert.ok(!space.world.panes.has(first?.record?.paneId ?? ''), 'its tab is closed');
    assert.equal(child.exitedAt, undefined, 'the running child is not recorded as exited');
    assert.deepEqual(space.heard.filter((entry) => entry.endsWith('exited')), [], 'the parent hears of no exit');
    const seen = child.session?.value;
    assert.ok(seen?.startsWith('fresh-'), 'the record has the session herdr named');
    assert.match(sessionNote ?? '', /was observed after the launch, .*: the claude in its tab exited on the flag as an unknown option, so Bellwether started the child once more without it\./);
  });
}

for (const [name, printed, seenFirst] of [
  ['an unrelated error', 'Error: the example settings file is broken', false],
  ['an unrelated error after herdr detected it', 'Error: the example settings file is broken', true],
  ['another unknown option', "error: unknown option '--example'", false],
] as const) {
  test(`an exit on ${name} is not tried again`, async (t) => {
    const space = await room(t, 'takes');
    space.dies = printed;
    space.seenFirst = seenFirst;
    space.diesAfterMs = 700;
    const spawned = spawnChild(space.ctx.client, readParent(space.parentId) as ParentRecord, { kind: 'claude', name: 'builder', startupTimeoutMs: 3_000 });
    // Once herdr detected it, the release ends the dialog wait, as it did before the flag.
    if (seenFirst) await spawned;
    else await assert.rejects(spawned, new RegExp(printed.replaceAll(/[.*]/g, '\\$&')));
    assert.equal(space.starts.length, 1);
  });
}

test('the reply names the second start, and a workspace made for the child is made again', async (t) => {
  const space = await room(t, 'takes');
  space.inShell = fakeClaude(path.join(process.env['BELLWETHER_HOME'] as string, 'shell-bin', 'claude'), 'lacks').file;
  const reply = await runBellwetherTool(space.ctx, 'agent_spawn', { kind: 'claude', name: 'builder', workspace: 'new' });
  const [first, second] = space.starts.map(({ record }) => record);
  const child = space.child();
  assert.equal(space.starts.length, 2);
  assert.equal(child.id, second?.id);
  assert.ok(reply.includes(`builder started as a claude agent in pane ${child.paneId}, tab ${child.tabId}`), reply);
  assert.ok(first && !reply.includes(first.paneId) && !reply.includes(first.id), reply);
  assert.equal(child.ownsWorkspace, true);
  assert.notEqual(child.workspaceId, first?.workspaceId);
  assert.deepEqual(space.closedWorkspaces, [first?.workspaceId], "the first start's workspace closed, and the child's own did not");
});

test('an older claude that exits the same way twice fails, and is not tried a third time', async (t) => {
  const space = await room(t, 'takes');
  space.dies = "error: unknown option '--session-id'";
  space.diesAfterMs = 700;
  await assert.rejects(spawnChild(space.ctx.client, readParent(space.parentId) as ParentRecord, { kind: 'claude', name: 'builder', startupTimeoutMs: 3_000 }), /exited at startup/);
  assert.equal(space.starts.length, 2);
  assert.equal(readParent(space.parentId)?.children.length, 0);
});

test("the caller's own session flag wins, and the spawn chooses none", async (t) => {
  const space = await room(t, 'takes');
  const reply = await spawnIt(space, ['--continue']);
  assert.ok(!space.starts[0]?.args.includes('--session-id'));
  assert.equal(space.starts[0]?.record?.session, undefined);
  assert.match(reply, /observed after the launch, .*: its args carry --continue, which can choose the session\./);
});

test('a resume reopens the chosen session and never passes the flag again', async (t) => {
  const space = await room(t, 'takes');
  await spawnIt(space);
  const { id, session: chosen, paneId } = space.child();
  space.world.panes.delete(paneId);
  updateChild(space.parentId, id, (entry) => {
    (entry as { exitedAt?: string }).exitedAt = new Date().toISOString();
  });
  await runBellwetherTool(space.ctx, 'agent_spawn', { resume: 'builder' });
  const again = space.starts[1]?.args ?? [];
  assert.equal(again[again.indexOf('--resume') + 1], chosen?.value);
  assert.ok(!again.includes('--session-id'), `the launch line: ${again.join(' ')}`);
  assert.deepEqual(space.child().session, chosen);
});

test('a resume of a child that never had a turn fails with the line Claude Code prints, once, and keeps the record', async (t) => {
  const space = await room(t, 'takes');
  await spawnIt(space);
  const { id, session: chosen, paneId } = space.child();
  space.world.panes.delete(paneId);
  updateChild(space.parentId, id, (entry) => {
    (entry as { exitedAt?: string }).exitedAt = new Date().toISOString();
  });
  space.dies = `No conversation found with session ID: ${chosen?.value}`;
  space.diesAfterMs = 700;
  await assert.rejects(runBellwetherTool(space.ctx, 'agent_spawn', { resume: 'builder' }), new RegExp(`exited at startup, .* and printed: .*No conversation found with session ID: ${chosen?.value}`));
  assert.equal(space.starts.length, 2, 'one spawn and one resume');
  assert.deepEqual(space.child().session, chosen);
  assert.ok(space.child().exitedAt, 'the child is still recorded as exited');
});
