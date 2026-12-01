// Tier 2: a session whose Bellwether adapter never loaded adopts a pane from
// its own shell (issue #575). A session that began before the operator's
// settings loaded an adapter holds no `agent_adopt`, and nothing Bellwether can
// do while it runs adds one. Its shell runs `bellwether adopt <pane> --child
// <child id>`, and the child id it reports under proves which session is
// asking: the record goes into that session's own registry, so the tree keeps
// the shape it had and its own parent reads the new child beneath it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', '..', 'src', 'cli.ts');

const ORCH_PANE = 'w1:p0';
const SAFETY_PANE = 'w1:pD';
const SAFETY_ID = '5c1d2e3f4a5b60718';
const SAFETY_SESSION = '9a7b6c5d-0000-4000-8000-00000000d1a0';
const TERRA_PANE = 'w1:pE';
const TERRA_ID = 'e7f8a9b0c1d2e3f48';
const TERRA_SESSION = '2b3c4d5e-0000-4000-8000-00000000e1a0';
const WORKER_PANE = 'w1:pT';
const WORKER_NAME = 'worker';
const WORKER_SESSION = '6d5e4f3a-0000-4000-8000-00000000f1a0';

interface Room {
  root: string;
  home: string;
  socketPath: string;
  fake: FakeHerdr;
  world: FakeWorld;
  parentId: string;
  parent: DaemonClient;
  events: OutboxEntry[];
}

/**
 * A daemon on a fake herdr with one orchestrator that holds two sessions of
 * its own, both started before their settings loaded an adapter, and a third
 * hand-started agent that neither of them has adopted.
 */
async function room(t: test.TestContext): Promise<Room> {
  const { root, home } = isolate(t, 'bellwether-adopt-verb-');
  const world = fakeWorld('w1');
  world.add({ pane_id: SAFETY_PANE, agent: 'claude', agent_status: 'idle', name: 'code-safety', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SAFETY_SESSION } });
  world.add({ pane_id: TERRA_PANE, agent: 'claude', agent_status: 'idle', name: 'terraform-permcheck', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: TERRA_SESSION } });
  world.add({ pane_id: WORKER_PANE, agent: 'claude', agent_status: 'idle', name: WORKER_NAME, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: WORKER_SESSION } });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  const session = `parent-${path.basename(root)}`;
  const parentId = saveParent(emptyParent('claude-code', session, root, { paneId: ORCH_PANE, workspaceId: 'w1', host: 'local' })).id;
  const at = new Date(Date.now() - 60_000).toISOString();
  const record = (id: string, name: string, paneId: string, value: string, depth: number): ChildRecord => ({ id, name, kind: 'claude', harness: 'claude-code', paneId, host: 'local', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth, cwd: root, session: { kind: 'id', value }, noAdapter: { at, reason: 'its session holds no Bellwether server or extension connected to this machine\'s daemon' } });
  upsertChild(parentId, record(SAFETY_ID, 'code-safety', SAFETY_PANE, SAFETY_SESSION, 1));
  upsertChild(parentId, record(TERRA_ID, 'terraform-permcheck', TERRA_PANE, TERRA_SESSION, 1));
  const parent = await DaemonClient.connect({ harness: 'claude-code', session, cwd: root, host: 'local', paneId: ORCH_PANE, depth: 0, herdrSocket: fake.socketPath }, { socketPath, home, spawn: false });
  const events: OutboxEntry[] = [];
  parent.onEvents((entries) => events.push(...entries));
  t.after(async () => {
    await parent.close();
    await daemon.close();
    await fake.stop();
  });
  return { root, home, socketPath, fake, world, parentId, parent, events };
}

/** `bellwether adopt` in a session's own shell, which carries the pane the session runs in. */
function adopt(space: Room, pane: string | undefined, args: string[], childId?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), BELLWETHER_HOME: space.home, BELLWETHER_DAEMON_SOCKET: space.socketPath, HERDR_SOCKET_PATH: space.fake.socketPath };
  delete env['BELLWETHER_CHILD'];
  delete env['BELLWETHER_PARENT'];
  if (pane) env['HERDR_PANE_ID'] = pane;
  else delete env['HERDR_PANE_ID'];
  if (childId) env['BELLWETHER_CHILD'] = childId;
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, 'adopt', ...args], { env }, (error, stdout, stderr) => {
      resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

test('a session whose adapter never loaded adopts a pane from its own shell, and its parent lists the child beneath it', async (t) => {
  const space = await room(t);
  const adopted = await adopt(space, SAFETY_PANE, [WORKER_PANE, '--child', SAFETY_ID]);
  assert.equal(adopted.code, 0, `${adopted.stdout}${adopted.stderr}`);
  assert.match(adopted.stdout, new RegExp(`${WORKER_NAME}, a claude agent in pane ${WORKER_PANE}`));
  // The record went into the adopting session's own registry, keyed by its harness and session.
  const own = readParent(`claude-code-${SAFETY_SESSION}`);
  assert.ok(own, 'the adopting session has a registry of its own');
  const child = own.children.find((entry) => entry.paneId === WORKER_PANE);
  assert.ok(child, 'the adopted pane is a child of the adopting session');
  assert.equal(child.depth, 2, 'the child sits one generation below the session that adopted it');
  assert.equal(readParent(space.parentId)?.children.some((entry) => entry.paneId === WORKER_PANE), false, 'the orchestrator holds no record of the pane itself');
  // The orchestrator reads the tree: the adopted child appears beneath the session that adopted it.
  const listed = await space.parent.tool('agent_list', {});
  assert.match(listed, /Children of your children/, `${listed}`);
  assert.match(listed, /\ncode-safety\tworker\t/, `${listed}`);
});

test('a pane that already has a parent is refused, and nothing is written', async (t) => {
  const space = await room(t);
  const first = await adopt(space, SAFETY_PANE, [WORKER_PANE, '--child', SAFETY_ID]);
  assert.equal(first.code, 0, `${first.stdout}${first.stderr}`);
  const second = await adopt(space, TERRA_PANE, [WORKER_PANE, '--child', TERRA_ID]);
  assert.equal(second.code, 65, `a refusal exits 65: ${second.stdout}${second.stderr}`);
  assert.match(second.stderr, /already a child of/);
  assert.equal(readParent(`claude-code-${TERRA_SESSION}`)?.children.some((entry) => entry.paneId === WORKER_PANE), false, 'the refused session holds nothing');
});

test('an unknown child id is refused by name', async (t) => {
  const space = await room(t);
  const refused = await adopt(space, SAFETY_PANE, [WORKER_PANE, '--child', 'not-a-child']);
  assert.equal(refused.code, 65, `${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /not-a-child/);
  assert.match(refused.stderr, /no Bellwether record on this machine holds/);
  assert.equal(readParent(`claude-code-${SAFETY_SESSION}`), undefined, 'nothing was written for a refused call');
});

test('a call carrying another session\'s child id is refused, because that id is the proof', async (t) => {
  const space = await room(t);
  // code-safety's child id, run from terraform-permcheck's shell.
  const refused = await adopt(space, TERRA_PANE, [WORKER_PANE, '--child', SAFETY_ID]);
  assert.equal(refused.code, 65, `${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, new RegExp(`runs in pane ${SAFETY_PANE}`));
  assert.match(refused.stderr, new RegExp(`pane ${TERRA_PANE}`));
  assert.equal(readParent(`claude-code-${SAFETY_SESSION}`), undefined, 'the named session adopted nothing');
});

test('a session cannot adopt the pane it runs in', async (t) => {
  const space = await room(t);
  const refused = await adopt(space, SAFETY_PANE, [SAFETY_PANE, '--child', SAFETY_ID]);
  assert.equal(refused.code, 65, `${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /cannot adopt its own pane/);
});

test('adopt needs a child id, from the flag or the environment', async (t) => {
  const space = await room(t);
  const refused = await adopt(space, SAFETY_PANE, [WORKER_PANE]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /adopt needs --child, or a BELLWETHER_CHILD in the environment/);
  const fromEnv = await adopt(space, SAFETY_PANE, [WORKER_PANE], SAFETY_ID);
  assert.equal(fromEnv.code, 0, `${fromEnv.stdout}${fromEnv.stderr}`);
  assert.ok(readParent(`claude-code-${SAFETY_SESSION}`)?.children.some((entry) => entry.paneId === WORKER_PANE));
});
