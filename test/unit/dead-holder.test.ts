// Tier 1: a pane whose recorded holder no longer runs. An adoption may take
// such a pane, and takes the child with it under the child's own id, because
// the session in the pane still answers to that id. A holder with any sign of
// life keeps today's refusal. The scratch home comes from the isolation
// preload, as for every test file.
import assert from 'node:assert/strict';
import test from 'node:test';
import { adoptPane } from '../../src/core/adopt.ts';
import { holderLife, releaseToFarAdopter, type HolderCheck } from '../../src/core/dead-holder.ts';
import { archivedRecord } from '../../src/core/exited.ts';
import type { HerdrClient, HerdrPane } from '../../src/core/herdr-client.ts';
import { firstRun } from '../../src/core/incarnation.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { onStoreChanged } from '../../src/core/store/listeners.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';

const PANE = 'w1:p4';
const SESSION = 's-adopted';

function pane(extra: Partial<HerdrPane> = {}): HerdrPane {
  return { paneId: PANE, workspaceId: 'w1', tabId: 'w1:t4', terminalId: 't4', focused: false, revision: 0, agent: 'claude', name: 'orphan', agentStatus: 'idle', agentSessionId: SESSION, ...extra };
}

function clientWith(agents: HerdrPane[]): HerdrClient {
  return { agentList: async () => agents, paneList: async () => agents } as unknown as HerdrClient;
}

/** A parent whose record holds the pane's child, and which no longer runs: no connection, and herdr lists no session of its own. */
function deadHolder(extra: Partial<ParentRecord> = {}): ParentRecord {
  return saveParent({ ...emptyParent('claude-code', 'gone-session', '/work', { host: 'local', paneId: 'w1:p9', herdrSocket: '/run/herdr-test.sock' }), ...extra });
}

function heldChild(): ChildRecord {
  return {
    id: 'kid-orphan',
    name: 'orphan',
    kind: 'claude',
    harness: 'claude-code',
    ...firstRun({ paneId: PANE, tabId: 'w1:t4', host: 'local', cwd: '/work', session: { kind: 'id', value: SESSION }, status: 'idle' }),
    origin: 'spawn',
    startedAt: '2026-12-01T00:00:00.000Z',
    statusChangedAt: '2026-12-01T00:00:00.000Z',
    lastBusyAt: '2026-12-01T00:00:00.000Z',
    depth: 1,
  };
}

/** The daemon's check, as the adopt call will build it: a connection set, plus the agents herdr lists. */
function checkFor(agents: HerdrPane[] | undefined, connected: string[] = []): HolderCheck {
  return {
    connected: (id) => connected.includes(id),
    life: async (parent) => holderLife(parent, { connected: connected.includes(parent.id), agents }),
  };
}

test('a holder is alive with a connection, a pane herdr lists for its session, or an agent there whose session herdr has not named', () => {
  const parent = { id: 'claude-code-gone', harness: 'claude-code' as const, session: 'gone', paneId: 'w1:p9' };
  assert.equal(holderLife(parent, { connected: true, agents: [] }).alive, true);
  assert.equal(holderLife(parent, { connected: false, agents: [pane({ paneId: 'w2:p3', agentSessionId: 'gone' })] }).alive, true);
  assert.equal(holderLife(parent, { connected: false, agents: [pane({ paneId: 'w1:p9', agentSessionId: undefined })] }).alive, true);
  assert.equal(holderLife(parent, { connected: false, agents: undefined }).alive, true, 'a herdr that could not be read proves nothing');
});

test('a holder is dead when no connection is open, herdr lists no pane for its session, and its own pane runs another session', () => {
  const parent = { id: 'claude-code-gone', harness: 'claude-code' as const, session: 'gone', paneId: 'w1:p9' };
  const life = holderLife(parent, { connected: false, agents: [pane({ paneId: 'w1:p9', agentSessionId: 'someone-else' })] });
  assert.equal(life.alive, false);
  assert.match(life.why, /herdr lists no pane that runs session claude-code-gone/);
  assert.match(life.why, /its pane w1:p9 runs another session/);
  assert.match(life.why, /no connection to this machine's daemon/);
});

test('an adoption takes a pane from a dead holder, moves its child to the adopter under the same id, and names the old parent', async () => {
  const dead = deadHolder();
  const child = heldChild();
  upsertChild(dead.id, child);
  const adopter = saveParent(emptyParent('pi', 'adopter', '/work', { host: 'local' }));
  const lines: string[] = [];
  const result = await adoptPane(clientWith([pane(), pane({ paneId: 'w1:p9', tabId: 'w1:t9', terminalId: 't9', agentSessionId: 'other' })]), adopter, { target: PANE, holderCheck: checkFor([pane(), pane({ paneId: 'w1:p9', tabId: 'w1:t9', terminalId: 't9', agentSessionId: 'other' })]), log: (line) => lines.push(line) });
  assert.equal(result.child.id, child.id, 'the child keeps the id its adapter already sends');
  assert.equal(result.child.paneId, PANE);
  assert.equal(result.child.origin, 'adopt');
  assert.equal(result.child.depth, adopter.depth + 1);
  assert.equal(result.already, false);
  assert.equal(result.takenFrom?.parentId, dead.id);
  assert.equal(readParent(dead.id)?.children.some((entry) => entry.id === child.id), false, 'the dead registry no longer holds the child');
  assert.equal(readParent(adopter.id)?.children.find((entry) => entry.id === child.id)?.paneId, PANE);
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? '', new RegExp(`adopt: pane ${PANE}: session ${adopter.id} takes orphan \\(child ${child.id}\\) from session ${dead.id}, which no longer runs: herdr lists no pane that runs session`));
});

test('the adopter holds the child from the moment the dead registry would drop it, so a crash between the writes never leaves it unheld', async () => {
  const dead = deadHolder({ cwd: '/elsewhere' });
  const child = heldChild();
  upsertChild(dead.id, child);
  const adopter = saveParent(emptyParent('pi', 'adopter', '/work', { host: 'local' }));
  const held: boolean[] = [];
  const off = onStoreChanged(() => {
    held.push(Boolean(readParent(adopter.id)?.children.some((entry) => entry.id === child.id)) || Boolean(readParent(dead.id)?.children.some((entry) => entry.id === child.id)));
  });
  try {
    await adoptPane(clientWith([pane()]), adopter, { target: PANE, holderCheck: checkFor([pane()]), log: () => {} });
  } finally {
    off();
  }
  assert.ok(held.length >= 2, 'the move wrote both registries');
  assert.ok(held.every(Boolean), 'every commit left the child held by one of the two');
});

test('a live holder keeps today\'s refusal, word for word, when herdr lists its session', async () => {
  const holder = deadHolder({ paneId: 'w1:p9', session: 'holding' });
  upsertChild(holder.id, heldChild());
  const adopter = saveParent(emptyParent('pi', 'adopter', '/work', { host: 'local' }));
  const agents = [pane(), pane({ paneId: 'w1:p9', tabId: 'w1:t9', terminalId: 't9', agentSessionId: 'holding' })];
  await assert.rejects(adoptPane(clientWith(agents), adopter, { target: PANE, holderCheck: checkFor(agents), log: () => {} }), new RegExp(`^Error: Pane ${PANE} on local is already a child of ${holder.id} as orphan, so this session cannot adopt it\\.$`));
  assert.equal(readParent(adopter.id)?.children.length, 0, 'nothing was written to the adopter');
  assert.equal(readParent(holder.id)?.children[0]?.exitedAt, undefined, 'the holder keeps its child');
});

test('a live holder whose harness cannot hold an adapter still gets the already-a-child refusal, word for word, before the harness is judged', async () => {
  const holder = deadHolder({ paneId: 'w1:p9', session: 'holding' });
  const held = { ...heldChild(), kind: 'codex', harness: 'codex' };
  upsertChild(holder.id, held);
  const adopter = saveParent(emptyParent('pi', 'adopter', '/work', { host: 'local' }));
  const agents = [pane({ agent: 'codex' }), pane({ paneId: 'w1:p9', tabId: 'w1:t9', terminalId: 't9', agentSessionId: 'holding' })];
  await assert.rejects(adoptPane(clientWith(agents), adopter, { target: PANE, holderCheck: checkFor(agents), log: () => {} }), new RegExp(`^Error: Pane ${PANE} on local is already a child of ${holder.id} as orphan, so this session cannot adopt it\\.$`));
});

test('a dead holder whose record names another session than the pane runs keeps its stale child, and the adoption is refused as today', async () => {
  const holder = deadHolder({ paneId: 'w1:p9' });
  upsertChild(holder.id, { ...heldChild(), session: { kind: 'id', value: 'an-older-session' } });
  const adopter = saveParent(emptyParent('pi', 'adopter', '/work', { host: 'local' }));
  const agents = [pane()];
  await assert.rejects(adoptPane(clientWith(agents), adopter, { target: PANE, holderCheck: checkFor(agents), log: () => {} }), /is already a child of/);
  assert.equal(readParent(holder.id)?.children[0]?.session?.value, 'an-older-session', 'the stale record stays with its holder');
  assert.equal(readParent(adopter.id)?.children.length, 0);
});

test('a holder whose pane herdr no longer lists still counts as live while its daemon session is connected, so the adoption is refused', async () => {
  const holder = deadHolder({ paneId: 'w1:p9', session: 'sleeping' });
  upsertChild(holder.id, heldChild());
  const adopter = saveParent(emptyParent('pi', 'adopter', '/work', { host: 'local' }));
  const agents = [pane()];
  await assert.rejects(adoptPane(clientWith(agents), adopter, { target: PANE, holderCheck: checkFor(agents, [holder.id]), log: () => {} }), /is already a child of/);
  assert.equal(readParent(adopter.id)?.children.length, 0);
});

test('without a holder check the adoption is refused as before, because nothing that would take a child is assumed', async () => {
  const holder = deadHolder({ paneId: 'w1:p9' });
  upsertChild(holder.id, heldChild());
  const adopter = saveParent(emptyParent('pi', 'adopter', '/work', { host: 'local' }));
  await assert.rejects(adoptPane(clientWith([pane()]), adopter, { target: PANE }), /is already a child of/);
});

test('a holder that comes back between the check and the write keeps its child, and the adoption is refused', async () => {
  const holder = deadHolder({ paneId: 'w1:p9' });
  upsertChild(holder.id, heldChild());
  const adopter = saveParent(emptyParent('pi', 'adopter', '/work', { host: 'local' }));
  const agents = [pane()];
  const check: HolderCheck = { connected: (id) => id === holder.id, life: async (parent) => holderLife(parent, { connected: false, agents }) };
  await assert.rejects(adoptPane(clientWith(agents), adopter, { target: PANE, holderCheck: check, log: () => {} }), /is already a child of/);
  assert.equal(readParent(holder.id)?.children[0]?.exitedAt, undefined);
});

test('the archived record of a far adoption names the adoption and the proof that the holder no longer runs', async () => {
  const dead = deadHolder({ paneId: 'w1:p9' });
  const child = heldChild();
  upsertChild(dead.id, child);
  const lines: string[] = [];
  const life = holderLife(readParent(dead.id)!, { connected: false, agents: [pane()] });
  const released = await releaseToFarAdopter({ parent: readParent(dead.id)!, child }, 'pi-far', SESSION, life, () => false, (id) => ({ childId: id, held: false }), (line) => lines.push(line));
  assert.equal(released?.answer.childId, child.id, 'the far claim goes under the child id its adapter already sends');
  assert.equal(readParent(dead.id)?.children.some((entry) => entry.id === child.id), false);
  const archived = archivedRecord(dead.id, child.id);
  assert.equal(archived?.exitedAt !== undefined, true);
  assert.equal(archived?.paneEnd?.how, 'taken-over');
  assert.match(archived?.paneEnd?.reason ?? '', /session pi-far on another machine adopted the pane/);
  assert.match(lines[0] ?? '', new RegExp(`relay-adopt: pane ${PANE}: session pi-far on another machine takes orphan \\(child ${child.id}\\) from session ${dead.id}, which no longer runs`));
});
