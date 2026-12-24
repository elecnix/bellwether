// Tier 2: agent_spawn's workspace placement against the fake herdr socket.
// A spawn may ask for a new workspace, name an existing one, or name none and
// open in the parent's workspace as before. The child records which
// workspace it is in, and whether Bellwether made it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import { spawnResume } from '../../src/core/spawn-resume.ts';
import { parseWorkspaces } from '../../src/core/workspace.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';
import { startFakeHerdr, type FakeHerdr, type FakeHerdrOptions, type RecordedRequest, harnessStarts, harnessStart, paneWhereOpened } from '../fixtures/fake-herdr.ts';
import { FAKE_KIND } from '../fixtures/fake-harness.ts';

const WORKSPACES = [
  { workspace_id: 'w1', label: 'operator', tab_count: 3 },
  { workspace_id: 'w7', label: 'scratch', tab_count: 1 },
  { workspace_id: 'w8', label: 'twin', tab_count: 1 },
  { workspace_id: 'w9', label: 'twin', tab_count: 1 },
];

/**
 * A fake herdr that keeps its workspaces and tabs, so a test can count what
 * a spawn left behind rather than only the calls it made.
 */
function herdrState(initial = WORKSPACES): { options: FakeHerdrOptions; tabs: Map<string, string[]>; workspaces: Map<string, string> } {
  const workspaces = new Map(initial.map((entry) => [entry.workspace_id, entry.label]));
  const tabs = new Map<string, string[]>(initial.map((entry) => [entry.workspace_id, [`${entry.workspace_id}:t1`]]));
  let next = 20;
  const respond = (request: RecordedRequest): { result: unknown } | { error: { code: string; message: string } } | undefined => {
    if (request.method === 'workspace.list') return { result: { type: 'workspace_list', workspaces: [...workspaces].map(([workspace_id, label]) => ({ workspace_id, label, tab_count: tabs.get(workspace_id)?.length ?? 0 })) } };
    if (request.method === 'workspace.create') {
      const id = `w${next++}`;
      const label = typeof request.params['label'] === 'string' ? request.params['label'] : '1';
      workspaces.set(id, label);
      tabs.set(id, [`${id}:t1`]);
      return { result: { type: 'workspace_created', workspace: { workspace_id: id, label, tab_count: 1 }, tab: { tab_id: `${id}:t1`, workspace_id: id, label: '1' }, root_pane: { pane_id: `${id}:p1`, tab_id: `${id}:t1`, workspace_id: id } } };
    }
    if (request.method === 'tab.create') {
      const id = typeof request.params['workspace_id'] === 'string' ? request.params['workspace_id'] : 'w1';
      if (!workspaces.has(id)) return { error: { code: 'workspace_not_found', message: `workspace ${id} not found` } };
      const list = tabs.get(id) ?? [];
      const tab = `${id}:t${list.length + 1}`;
      list.push(tab);
      tabs.set(id, list);
      return { result: { type: 'tab_created', tab: { tab_id: tab, workspace_id: id }, root_pane: { pane_id: `${tab.replace(':t', ':p')}` } } };
    }
    if (request.method === 'pane.get') {
      // A pane whose tab isn't here has closed, as an ended child's has.
      const tab = String(request.params['pane_id']).replace(':p', ':t');
      return tabs.get(tab.split(':')[0] as string)?.includes(tab) ? paneWhereOpened(request) : { error: { code: 'pane_not_found', message: 'no such pane' } };
    }
    if (request.method === 'pane.close') {
      // Each tab here holds one pane. herdr 0.9.5 drops a tab with its last
      // pane, and a workspace with its last tab.
      const tab = String(request.params['pane_id']).replace(':p', ':t');
      const id = tab.split(':')[0] as string;
      const left = (tabs.get(id) ?? []).filter((entry) => entry !== tab);
      tabs.set(id, left);
      if (!left.length) {
        tabs.delete(id);
        workspaces.delete(id);
      }
      return { result: { type: 'ok' } };
    }
    return undefined;
  };
  return { options: { respond }, tabs, workspaces };
}

interface Room {
  herdr: FakeHerdr;
  client: HerdrClient;
  parent: ParentRecord;
  close: () => Promise<void>;
}

async function room(options: FakeHerdrOptions = {}, depth = 0, parentWorkspace = 'w1'): Promise<Room> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-workspace-'));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  const herdr = await startFakeHerdr(options);
  const parent = saveParent(emptyParent('pi', `workspace-${path.basename(home)}`, home, { workspaceId: parentWorkspace, depth }));
  return {
    herdr,
    client: new HerdrClient({ socketPath: herdr.socketPath }),
    parent,
    close: async () => {
      await herdr.stop();
      if (previous === undefined) delete process.env['BELLWETHER_HOME'];
      else process.env['BELLWETHER_HOME'] = previous;
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

const methods = (herdr: FakeHerdr): string[] => herdr.requests.map((request) => request.method);

test('workspace "new" creates a workspace labelled after the child, starts the child in its first tab, and leaves no empty shell beside it', async () => {
  const state = herdrState();
  const space = await room(state.options);
  try {
    const { child } = await spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'big-job', workspace: 'new' });
    const create = space.herdr.requests.find((request) => request.method === 'workspace.create');
    assert.ok(create, 'herdr was never asked for a workspace');
    assert.equal(create.params['label'], 'big-job');
    assert.equal((create.params['env'] as Record<string, string>)['BELLWETHER_CHILD'], child.id, 'the root pane carries the child environment');
    assert.ok(!methods(space.herdr).includes('tab.create'), 'a second tab was opened beside the root pane');
    const start = harnessStarts(space.herdr)[0];
    assert.equal(start?.paneId, 'w20:p1', 'the child did not start in the root pane');
    // The shape the operator sees: one tab in the new workspace, and it holds the child.
    assert.deepEqual(state.tabs.get('w20'), ['w20:t1']);
    assert.equal(child.tabId, 'w20:t1');
    const rename = space.herdr.requests.find((request) => request.method === 'tab.rename');
    assert.deepEqual(rename?.params, { tab_id: 'w20:t1', label: 'big-job' });
    const saved = readParent(space.parent.id)?.children[0];
    assert.equal(saved?.workspaceId, 'w20');
    assert.equal(saved?.workspaceLabel, 'big-job');
    assert.equal(saved?.ownsWorkspace, true);
  } finally {
    await space.close();
  }
});

test('workspace "new" takes the label it is given', async () => {
  const state = herdrState();
  const space = await room(state.options);
  try {
    const { child } = await spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'big-job', workspace: 'new', workspaceLabel: 'release train' });
    assert.equal(space.herdr.requests.find((request) => request.method === 'workspace.create')?.params['label'], 'release train');
    assert.equal(child.workspaceLabel, 'release train');
  } finally {
    await space.close();
  }
});

test('a workspace named by id or by label takes a tab there, and Bellwether does not own it', async () => {
  for (const [named, id] of [['w7', 'w7'], ['scratch', 'w7']] as const) {
    const state = herdrState();
    const space = await room(state.options);
    try {
      const { child } = await spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'helper', workspace: named });
      const tab = space.herdr.requests.find((request) => request.method === 'tab.create');
      assert.equal(tab?.params['workspace_id'], id, `${named} did not resolve to ${id}`);
      assert.ok(!methods(space.herdr).includes('workspace.create'));
      assert.equal(child.workspaceId, id);
      assert.equal(child.workspaceLabel, 'scratch');
      assert.equal(child.ownsWorkspace, undefined, `a workspace named ${named} was marked as Bellwether's`);
      // The workspace's own tab is the person's, and stays.
      assert.deepEqual(state.tabs.get(id), [`${id}:t1`, `${id}:t2`]);
    } finally {
      await space.close();
    }
  }
});

test('a workspace that matches nothing, or two by label, is refused by name before anything is written', async () => {
  const state = herdrState();
  const space = await room(state.options);
  try {
    await assert.rejects(spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'helper', workspace: 'nowhere' }), /helper was not started: no workspace on this machine answers to nowhere, by id or by label, and its workspaces are operator \(w1\), scratch \(w7\), twin \(w8\), twin \(w9\)\. Pass workspace "new"/);
    await assert.rejects(spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'helper', workspace: 'twin' }), /2 workspaces on this machine are labelled twin \(w8, w9\)\. Name one by its id\./);
    await assert.rejects(spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'helper', workspace: 'w7', workspaceLabel: 'x' }), /workspace_label names a new workspace/);
    assert.deepEqual(readParent(space.parent.id)?.children, []);
    assert.ok(!methods(space.herdr).some((method) => method === 'tab.create' || method === 'workspace.create' || method === 'agent.start' || method === 'pane.send_input'));
  } finally {
    await space.close();
  }
});

test('with no workspace, the child opens in the parent workspace and herdr is asked nothing new', async () => {
  const space = await room();
  try {
    const { child } = await spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'plain' });
    assert.equal(space.herdr.requests.find((request) => request.method === 'tab.create')?.params['workspace_id'], 'w1');
    assert.ok(!methods(space.herdr).some((method) => method.startsWith('workspace.')), 'a spawn with no workspace asked herdr about workspaces');
    assert.equal(child.workspaceId, 'w1');
    assert.equal(child.ownsWorkspace, undefined);
  } finally {
    await space.close();
  }
});

test('a spawn at max_depth is refused in a new workspace as anywhere else, before herdr is asked anything', async () => {
  const state = herdrState();
  const space = await room(state.options, 2);
  try {
    await assert.rejects(spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'too-deep', workspace: 'new', maxDepth: 2 }), /Bellwether is 2 levels deep already, so too-deep would go one level too far/);
    assert.deepEqual(space.herdr.requests, []);
    assert.deepEqual(readParent(space.parent.id)?.children, []);
  } finally {
    await space.close();
  }
});

test('a spawn that fails closes only the pane it opened, in a new workspace and in a named one, and herdr drops what that leaves empty', async () => {
  const refuse = (inner: FakeHerdrOptions): FakeHerdrOptions => ({
    respond: (request) => (harnessStart(request) !== undefined ? { error: { code: 'agent_start_failed', message: 'no such harness' } } : inner.respond?.(request)),
  });
  const state = herdrState();
  const space = await room(refuse(state.options));
  try {
    await assert.rejects(spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'broken', workspace: 'new' }), /no such harness/);
    const closes = (): unknown[] => space.herdr.requests.filter((request) => request.method.endsWith('.close')).map((request) => [request.method, request.params]);
    assert.deepEqual(closes(), [['pane.close', { pane_id: 'w20:p1' }]]);
    assert.deepEqual([...state.workspaces.keys()], ['w1', 'w7', 'w8', 'w9'], 'the workspace made for the child went with its only pane');

    await assert.rejects(spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'broken', workspace: 'scratch' }), /no such harness/);
    assert.deepEqual(closes(), [['pane.close', { pane_id: 'w20:p1' }], ['pane.close', { pane_id: 'w7:p2' }]]);
    assert.deepEqual(state.tabs.get('w7'), ['w7:t1'], 'the person\'s own tab stays, and the child\'s tab is gone');
  } finally {
    await space.close();
  }
});

/** herdr refuses the harness start, and refuses to close the pane too. */
function stuckPane(inner: FakeHerdrOptions): FakeHerdrOptions {
  return {
    respond: (request) => {
      if (harnessStart(request) !== undefined) return { error: { code: 'agent_start_failed', message: 'no such harness' } };
      if (request.method === 'pane.close') return { error: { code: 'busy', message: 'refused the close' } };
      return inner.respond?.(request);
    },
  };
}

test('a spawn whose undo cannot close its pane names the pane, and says that something may still run in it', async () => {
  const space = await room(stuckPane(herdrState().options));
  try {
    await assert.rejects(spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'stuck', workspace: 'new' }), /no such harness\. Closing pane w20:p1 failed, so it may still be open and something may still run in it: .*refused the close/);
    assert.deepEqual(readParent(space.parent.id)?.children, [], 'no record names that pane, so only the error can');
  } finally {
    await space.close();
  }
});

/** herdr opens the tab and names no pane in it. */
function paneless(inner: FakeHerdrOptions): FakeHerdrOptions {
  return {
    respond: (request) => {
      const reply = inner.respond?.(request) as { result: Record<string, unknown> } | undefined;
      if ((request.method === 'workspace.create' || request.method === 'tab.create') && reply) delete reply.result['root_pane'];
      return reply;
    },
  };
}

test('a spawn whose new workspace comes with no pane named closes nothing, and its error names the tab that stays open', async () => {
  const state = herdrState();
  const space = await room(paneless(state.options));
  try {
    await assert.rejects(spawnChild(space.client, space.parent, { kind: FAKE_KIND, name: 'paneless', workspace: 'new' }), /herdr created no pane for the child tab\. Tab w20:t1 stays open/);
    assert.deepEqual(space.herdr.requests.filter((request) => request.method.endsWith('.close')).map((request) => [request.method, request.params]), []);
    assert.deepEqual(readParent(space.parent.id)?.children, [], 'the record is gone');
  } finally {
    await space.close();
  }
});

test('a remote spawn with "new" creates the workspace on the child\'s machine, and a local workspace id is refused by name', async () => {
  const local = herdrState();
  const remote = herdrState([{ workspace_id: 'w3', label: 'far-scratch', tab_count: 1 }]);
  const space = await room(local.options);
  const far = await startFakeHerdr(remote.options);
  const farClient = new HerdrClient({ socketPath: far.socketPath });
  const localWorkspaces = async (): Promise<ReturnType<typeof parseWorkspaces>> => parseWorkspaces(await space.client.workspaceList());
  // The child's machine writes its server's configuration there.
  const registerRemote = async (): Promise<{ mcpConfig: string }> => ({ mcpConfig: '/far/mcp.json' });
  try {
    const { child } = await spawnChild(farClient, space.parent, { kind: FAKE_KIND, name: 'far-job', host: 'example-box', workspace: 'new' }, undefined, { localWorkspaces, registerRemote });
    assert.ok(methods(far).includes('workspace.create'), 'the workspace was not created on the child\'s machine');
    assert.ok(!methods(space.herdr).includes('workspace.create'), 'a workspace was created on the parent\'s machine');
    assert.equal(child.workspaceId, 'w20');
    assert.equal(child.ownsWorkspace, true);

    await assert.rejects(
      spawnChild(farClient, space.parent, { kind: FAKE_KIND, name: 'far-job-2', host: 'example-box', workspace: 'w7' }, undefined, { localWorkspaces, registerRemote }),
      /far-job-2 was not started: w7 is a workspace on this machine \(scratch\), and a workspace id from this machine means nothing to the herdr on machine example-box, where the child runs\. Pass workspace "new" to give the child a workspace of its own on example-box, or name a workspace there: its workspaces are far-scratch \(w3\), far-job \(w20\)\./,
    );
    // A workspace on the child's machine, by label, is fine.
    const named = await spawnChild(farClient, space.parent, { kind: FAKE_KIND, name: 'far-job-3', host: 'example-box', workspace: 'far-scratch' }, undefined, { localWorkspaces, registerRemote });
    assert.equal(named.child.workspaceId, 'w3');
  } finally {
    await far.stop();
    await space.close();
  }
});

/**
 * A child that ran in a workspace a person made, `scratch` (w7), and has
 * exited, so a resume brings it back in a new tab (issue #450).
 */
function exitedIn(space: Room, workspaceId = 'w7', workspaceLabel = 'scratch'): ChildRecord {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const child: ChildRecord = {
    id: 'child-back',
    name: 'back',
    kind: FAKE_KIND,
    harness: 'fake-agent',
    paneId: `${workspaceId}:p9`,
    tabId: `${workspaceId}:t9`,
    host: LOCAL_HOST,
    cwd: space.parent.cwd,
    startedAt: at,
    lastStatus: 'unknown',
    statusChangedAt: at,
    lastBusyAt: at,
    session: { kind: 'path', value: path.join(space.parent.cwd, 'back-session.jsonl') },
    workspaceId,
    workspaceLabel,
    depth: 1,
    exitedAt: at,
  };
  upsertChild(space.parent.id, child);
  return child;
}

const labelled = (state: ReturnType<typeof herdrState>, label: string): string[] => [...state.workspaces].filter(([, name]) => name === label).map(([id]) => id);
const resumeFast = { startupTimeoutMs: 5_000, redrawMs: 20 };

test('a resume that names an existing workspace by id opens its tab there, and creates no workspace', async () => {
  const state = herdrState();
  const space = await room(state.options);
  try {
    exitedIn(space, 'w1', 'operator');
    const result = await spawnResume(async () => space.client, space.parent.id, { target: 'back', workspace: 'w7', ...resumeFast });
    assert.equal(result.action, 'resumed');
    assert.ok(!methods(space.herdr).includes('workspace.create'), `a resume into w7 created a workspace: ${methods(space.herdr).join(', ')}`);
    assert.equal(space.herdr.requests.find((request) => request.method === 'tab.create')?.params['workspace_id'], 'w7');
    assert.deepEqual(labelled(state, 'scratch'), ['w7'], 'a second workspace carries the label scratch');
    const saved = readParent(space.parent.id)?.children[0];
    assert.equal(saved?.workspaceId, 'w7');
    assert.equal(saved?.workspaceLabel, 'scratch');
    assert.equal(saved?.ownsWorkspace, undefined, 'a person\'s workspace was marked as Bellwether\'s');
    assert.equal(saved?.exitedAt, undefined);
  } finally {
    await space.close();
  }
});

test('a resume whose new tab comes with no pane named closes nothing, and its error names the tab that stays open', async () => {
  const state = herdrState();
  const space = await room(paneless(state.options));
  try {
    const before = exitedIn(space);
    await assert.rejects(spawnResume(async () => space.client, space.parent.id, { target: 'back', workspace: 'w7', ...resumeFast }), /herdr created no pane for the resumed tab\. Tab w7:t2 stays open/);
    assert.deepEqual(space.herdr.requests.filter((request) => request.method.endsWith('.close')).map((request) => [request.method, request.params]), []);
    assert.equal(readParent(space.parent.id)?.children[0]?.paneId, before.paneId, 'the record names its last pane again');
  } finally {
    await space.close();
  }
});

test('a resume whose undo cannot close its pane names the pane, and says that something may still run in it', async () => {
  const space = await room(stuckPane(herdrState().options));
  try {
    exitedIn(space);
    await assert.rejects(spawnResume(async () => space.client, space.parent.id, { target: 'back', workspace: 'w7', ...resumeFast }), /no such harness\. Closing pane w7:p2 failed, so it may still be open and something may still run in it: .*refused the close/);
  } finally {
    await space.close();
  }
});

test('a resume with no workspace, whose parent\'s workspace herdr has closed, never makes a workspace under the label of another that still exists', async () => {
  // The parent's record names w5, which herdr no longer lists. The child last
  // ran in scratch (w7), which is still there and is a person's.
  const state = herdrState();
  const space = await room(state.options, 0, 'w5');
  try {
    exitedIn(space);
    await spawnResume(async () => space.client, space.parent.id, { target: 'back', ...resumeFast });
    assert.deepEqual(labelled(state, 'scratch'), ['w7'], `two workspaces are labelled scratch: ${[...state.workspaces].map(([id, label]) => `${id}=${label}`).join(', ')}`);
    const saved = readParent(space.parent.id)?.children[0];
    assert.notEqual(saved?.workspaceLabel, 'scratch');
  } finally {
    await space.close();
  }
});

test('a resume that names a workspace that matches nothing is refused by name, and the record and herdr stay as they were', async () => {
  const state = herdrState();
  const space = await room(state.options);
  try {
    const before = exitedIn(space);
    await assert.rejects(
      spawnResume(async () => space.client, space.parent.id, { target: 'back', workspace: 'w99', ...resumeFast }),
      /back was not resumed: no workspace on this machine answers to w99, by id or by label, and its workspaces are operator \(w1\), scratch \(w7\), twin \(w8\), twin \(w9\)\./,
    );
    await assert.rejects(spawnResume(async () => space.client, space.parent.id, { target: 'back', workspace: 'twin', ...resumeFast }), /back was not resumed: 2 workspaces on this machine are labelled twin \(w8, w9\)\. Name one by its id\./);
    const saved = readParent(space.parent.id)?.children[0];
    assert.equal(saved?.paneId, before.paneId);
    assert.equal(saved?.exitedAt, before.exitedAt);
    assert.ok(!methods(space.herdr).some((method) => method === 'tab.create' || method === 'workspace.create' || method === 'agent.start' || method === 'pane.send_input'), methods(space.herdr).join(', '));
  } finally {
    await space.close();
  }
});

test('a resume into a named workspace that herdr closes before the tab opens is refused, and no workspace takes its label', async () => {
  const state = herdrState();
  // herdr lists scratch, then has closed it by the time the tab is asked for.
  const closing: FakeHerdrOptions = {
    respond: (request) => {
      if (request.method === 'tab.create' && request.params['workspace_id'] === 'w7') {
        state.workspaces.delete('w7');
        return { error: { code: 'workspace_not_found', message: 'workspace w7 not found' } };
      }
      return state.options.respond?.(request);
    },
  };
  const space = await room(closing);
  try {
    const before = exitedIn(space, 'w1', 'operator');
    await assert.rejects(spawnResume(async () => space.client, space.parent.id, { target: 'back', workspace: 'w7', ...resumeFast }), /back was not resumed: herdr closed workspace w7 \(scratch\) before the tab opened there/);
    assert.ok(!methods(space.herdr).includes('workspace.create'), 'the resume made a workspace in place of the one the caller named');
    assert.deepEqual(labelled(state, 'scratch'), []);
    const saved = readParent(space.parent.id)?.children[0];
    assert.equal(saved?.exitedAt, before.exitedAt);
  } finally {
    await space.close();
  }
});

test('a resume that names a workspace for a child still alive elsewhere is refused, since a message cannot move it', async () => {
  const state = herdrState();
  const live: FakeHerdrOptions = {
    respond: (request) => {
      if (request.method === 'agent.list') return { result: { type: 'agent_list', agents: [{ pane_id: 'w1:p9', workspace_id: 'w1', tab_id: 'w1:t9', terminal_id: 'w1:term9', agent: FAKE_KIND, agent_status: 'idle', agent_session: { value: 'back-session.jsonl' } }] } };
      return state.options.respond?.(request);
    },
  };
  const space: Room = await room(live);
  try {
    const child = exitedIn(space, 'w1', 'operator');
    upsertChild(space.parent.id, { ...child, exitedAt: undefined } as ChildRecord);
    await assert.rejects(spawnResume(async () => space.client, space.parent.id, { target: 'back', workspace: 'w7', prompt: 'hello', ...resumeFast }), /back is alive in pane w1:p9, in workspace w1 \(operator\), so a resume would only message it and could not move it to workspace w7 \(scratch\)/);
    // The same workspace it runs in is no move, so the prompt goes as a message.
    const same = await spawnResume(async () => space.client, space.parent.id, { target: 'back', workspace: 'operator', prompt: 'hello', ...resumeFast });
    assert.equal(same.action, 'messaged');
    assert.ok(!methods(space.herdr).some((method) => method === 'tab.create' || method === 'workspace.create'));
  } finally {
    await space.close();
  }
});

test('a resume of a session no child ran opens its tab in the workspace the caller names, under a new child id', async () => {
  const state = herdrState();
  const space = await room(state.options);
  try {
    const result = await spawnResume(async () => space.client, space.parent.id, { target: 'sess-new', kind: FAKE_KIND, name: 'newcomer', cwd: space.parent.cwd, workspace: 'w7', ...resumeFast });
    assert.equal(result.action, 'resumed');
    assert.ok(!methods(space.herdr).includes('workspace.create'), methods(space.herdr).join(', '));
    assert.equal(space.herdr.requests.find((request) => request.method === 'tab.create')?.params['workspace_id'], 'w7');
    assert.deepEqual(labelled(state, 'scratch'), ['w7']);
    const saved = readParent(space.parent.id)?.children[0];
    assert.equal(saved?.workspaceId, 'w7');
    assert.equal(saved?.workspaceLabel, 'scratch');
    assert.equal(saved?.ownsWorkspace, undefined);
  } finally {
    await space.close();
  }
});

test('a resume of a far session refuses a workspace id from this machine, naming the workspaces that machine has', async () => {
  const local = herdrState();
  const remote = herdrState([{ workspace_id: 'w3', label: 'far-scratch', tab_count: 1 }]);
  const space = await room(local.options);
  const far = await startFakeHerdr(remote.options);
  const farClient = new HerdrClient({ socketPath: far.socketPath });
  const localWorkspaces = async (): Promise<ReturnType<typeof parseWorkspaces>> => parseWorkspaces(await space.client.workspaceList());
  try {
    await assert.rejects(
      spawnResume(async () => farClient, space.parent.id, { target: 'sess-far', kind: FAKE_KIND, name: 'far-newcomer', cwd: space.parent.cwd, host: 'example-box', workspace: 'w7', localWorkspaces, ...resumeFast }),
      /far-newcomer was not resumed: w7 is a workspace on this machine \(scratch\), and a workspace id from this machine means nothing to the herdr on machine example-box/,
    );
    assert.deepEqual(readParent(space.parent.id)?.children, []);
    assert.deepEqual(methods(far).filter((method) => method === 'tab.create' || method === 'workspace.create'), []);
  } finally {
    await far.stop();
    await space.close();
  }
});
