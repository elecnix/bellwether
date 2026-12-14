// Tier 2: a daemon runs a workflow (docs/design/workflows.md). The real runner
// runs a real script; a step starts through the spawn path in a fake herdr as a
// child of the workflow's own record; its report reaches the engine through the
// service the daemon keeps for that record; and the owner's spool gets one
// notice under a receipt named for the workflow. A second daemon on the same
// home replays the script from the journal and starts no step again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { bellwetherHome } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { openStore } from '../../src/core/store/index.ts';
import { replayOf, startWorkflow } from '../../src/core/workflows.ts';
import type { OutboxEntry } from '../../src/core/types.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { startFakeHerdr, takesTypedLine, harnessStarts, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { FAKE_KIND } from '../fixtures/fake-harness.ts';
import { childRecord } from '../fixtures/two-machines.ts';

async function until(predicate: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`${what} never happened`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The services the daemon asks for, each of which a case drives by hand: the events it gives and the tools it runs. */
function services(): { factory: ServiceFactory; handlers: Map<string, (entries: OutboxEntry[]) => void>; tools: { id: string; name: string; args: Record<string, unknown> }[] } {
  const handlers = new Map<string, (entries: OutboxEntry[]) => void>();
  const tools: { id: string; name: string; args: Record<string, unknown> }[] = [];
  const factory: ServiceFactory = (_parent, id): ParentService => ({
    pending: () => [],
    async tool(name, args) {
      tools.push({ id, name, args });
      return 'done';
    },
    markRead() {},
    onEvents(handler) {
      handlers.set(id, handler);
    },
    watchPane() {
      return () => {};
    },
    stop() {
      handlers.delete(id);
    },
  });
  return { factory, handlers, tools };
}

const SCRIPT = `
phase('one step');
const found = await agent('Find the answer.', { harness: '${FAKE_KIND}' });
return { found };
`;

test('a daemon runs a script whose step reports, ends the workflow with its result and tells the owner once; the next daemon starts nothing again', async () => {
  const home = bellwetherHome();
  fs.mkdirSync(home, { recursive: true });
  const store = openStore(home);
  let herdr: FakeHerdr | undefined;
  herdr = await startFakeHerdr({
    respond: (request) => {
      if (takesTypedLine(request, (pane) => herdr?.send({ event: 'pane_agent_status_changed', data: { pane_id: pane ?? 'w1:p1', agent_status: 'working' } }))) return undefined;
      return undefined;
    },
  });
  const owner = saveParent(emptyParent('pi', `workflow-owner-${process.pid}`, home, { workspaceId: 'w1', herdrSocket: herdr.socketPath }));
  const record = startWorkflow(store, { ownerId: owner.id, script: SCRIPT, cwd: home, budget: { maxSteps: 3, maxConcurrent: 2 }, host: 'local', ownerDepth: 0, herdr: herdr.socketPath, name: 'answer' });
  const first = services();
  const daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), factory: first.factory, home, idleMs: 60_000, herdr: () => new HerdrClient({ socketPath: (herdr as FakeHerdr).socketPath }) });
  let second: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    await until(() => harnessStarts(herdr as FakeHerdr).length === 1, 'the step start');
    await until(() => (readParent(record.holderId)?.children.length ?? 0) === 1 && [...replayOf(store.journal(record.id)).values()].some((state) => state.childId), 'the step record and its spawned entry');
    const step = readParent(record.holderId)?.children[0];
    assert.ok(step);
    assert.equal(readParent(owner.id)?.children.length, 0, "the step is the workflow's child, not the owner's");
    await until(() => first.handlers.has(record.holderId), "the service for the workflow's record");
    first.handlers.get(record.holderId)?.([{ receipt: 'r-step', childId: step.id, name: step.name, kind: FAKE_KIND, paneId: step.paneId, event: 'report', status: undefined, text: `${step.name} reported done:\n42`, at: new Date().toISOString(), read: false }]);
    await until(() => store.workflow(record.id)?.workflowState === 'ended', 'the end');
    const ended = store.workflow(record.id);
    assert.deepEqual(ended?.end?.result, { found: '42' });
    assert.ok(first.tools.some((tool) => tool.id === record.holderId && tool.name === 'agent_stop' && tool.args['child'] === step.id), 'the settled step retires through agent_stop');
    assert.equal(store.hasReport(owner.id, `workflow-end-${record.id}`), true, "the owner's spool has the notice");
    assert.ok(ended?.noticeAt);
    await daemon.close();

    // The next daemon finds the workflow ended with its notice, and starts nothing.
    const later = services();
    second = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), factory: later.factory, home, idleMs: 60_000, herdr: () => new HerdrClient({ socketPath: (herdr as FakeHerdr).socketPath }) });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(harnessStarts(herdr).length, 1, 'one step start across both daemons');
  } finally {
    await daemon.close().catch(() => undefined);
    await second?.close().catch(() => undefined);
    await herdr.stop();
  }
});

test('a daemon that stops while a step runs leaves the workflow running, and the next daemon reattaches the step rather than starting it again', async () => {
  const home = bellwetherHome();
  fs.mkdirSync(home, { recursive: true });
  const store = openStore(home);
  let herdr: FakeHerdr | undefined;
  herdr = await startFakeHerdr({
    respond: (request) => {
      if (takesTypedLine(request, (pane) => herdr?.send({ event: 'pane_agent_status_changed', data: { pane_id: pane ?? 'w1:p1', agent_status: 'working' } }))) return undefined;
      return undefined;
    },
  });
  const owner = saveParent(emptyParent('pi', `workflow-owner-b-${process.pid}`, home, { workspaceId: 'w1', herdrSocket: herdr.socketPath }));
  const record = startWorkflow(store, { ownerId: owner.id, script: SCRIPT, cwd: home, budget: { maxSteps: 3, maxConcurrent: 2 }, host: 'local', ownerDepth: 0, herdr: herdr.socketPath, name: 'restart' });
  const first = services();
  const daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), factory: first.factory, home, idleMs: 60_000, herdr: () => new HerdrClient({ socketPath: (herdr as FakeHerdr).socketPath }) });
  let second: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    await until(() => [...replayOf(store.journal(record.id)).values()].some((state) => state.childId), 'the spawned entry');
    await daemon.close();
    assert.equal(store.workflow(record.id)?.workflowState, 'running', 'a daemon that stops leaves its workflow running');

    const later = services();
    second = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), factory: later.factory, home, idleMs: 60_000, herdr: () => new HerdrClient({ socketPath: (herdr as FakeHerdr).socketPath }) });
    await until(() => later.handlers.has(record.holderId), "the new daemon's service for the workflow's record");
    const step = readParent(record.holderId)?.children.find((child) => !child.exitedAt);
    assert.ok(step);
    // Give the new runner time to replay its call; a second start would show here.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(harnessStarts(herdr).length, 1, 'the step is reattached, not started again');
    later.handlers.get(record.holderId)?.([{ receipt: 'r-step-b', childId: step.id, name: step.name, kind: FAKE_KIND, paneId: step.paneId, event: 'report', text: `${step.name} reported done:\nlater`, at: new Date().toISOString(), read: false }]);
    await until(() => store.workflow(record.id)?.workflowState === 'ended', 'the end');
    assert.deepEqual(store.workflow(record.id)?.end?.result, { found: 'later' });
  } finally {
    await daemon.close().catch(() => undefined);
    await second?.close().catch(() => undefined);
    await herdr.stop();
  }
});

// A step opens in the herdr the workflow's record names, the owner's, never in
// whichever herdr this machine's default socket reaches: in a test process,
// and on a machine whose daemon a session from another herdr started, that
// default is someone else's server.
test("a step opens in the herdr the workflow's record names, never this machine's default", async () => {
  const home = bellwetherHome();
  fs.mkdirSync(home, { recursive: true });
  const store = openStore(home);
  let herdr: FakeHerdr | undefined;
  herdr = await startFakeHerdr({
    respond: (request) => {
      if (takesTypedLine(request, (pane) => herdr?.send({ event: 'pane_agent_status_changed', data: { pane_id: pane ?? 'w1:p1', agent_status: 'working' } }))) return undefined;
      return undefined;
    },
  });
  // The default socket reaches another herdr, which must hear nothing about the step.
  const decoy = await startFakeHerdr();
  const previous = process.env['HERDR_SOCKET_PATH'];
  process.env['HERDR_SOCKET_PATH'] = decoy.socketPath;
  const owner = saveParent(emptyParent('pi', `workflow-owner-c-${process.pid}`, home, { workspaceId: 'w1', herdrSocket: herdr.socketPath }));
  const record = startWorkflow(store, { ownerId: owner.id, script: SCRIPT, cwd: home, budget: { maxSteps: 3, maxConcurrent: 2 }, host: 'local', ownerDepth: 0, herdr: herdr.socketPath, name: 'socket' });
  const daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), factory: services().factory, home, idleMs: 60_000 });
  try {
    await until(() => harnessStarts(herdr as FakeHerdr).length === 1 || decoy.requests.some((request) => request.method === 'tab.create'), 'a step start in either herdr');
    assert.deepEqual(decoy.requests.filter((request) => request.method === 'tab.create'), [], "the default socket's herdr opened no tab");
    assert.equal(harnessStarts(herdr).length, 1, "the step started in the herdr the record names");
    assert.ok(readParent(record.holderId)?.children.length, 'the step is on the workflow record');
  } finally {
    await daemon.close().catch(() => undefined);
    if (previous === undefined) delete process.env['HERDR_SOCKET_PATH'];
    else process.env['HERDR_SOCKET_PATH'] = previous;
    await herdr.stop();
    await decoy.stop();
  }
});

// A workflow's record is a holder like a session's (src/core/herdr-link.ts):
// its live steps on this machine name the herdr its next step joins, whatever
// socket the record kept from its owner.
test("a workflow's next step joins the herdr its live steps run in, as herdr-link.ts decides for any holder", async () => {
  const home = bellwetherHome();
  fs.mkdirSync(home, { recursive: true });
  const store = openStore(home);
  let herdr: FakeHerdr | undefined;
  herdr = await startFakeHerdr({
    respond: (request) => {
      if (takesTypedLine(request, (pane) => herdr?.send({ event: 'pane_agent_status_changed', data: { pane_id: pane ?? 'w1:p1', agent_status: 'working' } }))) return undefined;
      return undefined;
    },
  });
  const recorded = await startFakeHerdr();
  const owner = saveParent(emptyParent('pi', `workflow-owner-d-${process.pid}`, home, { workspaceId: 'w1', herdrSocket: recorded.socketPath }));
  const record = startWorkflow(store, { ownerId: owner.id, script: SCRIPT, cwd: home, budget: { maxSteps: 3, maxConcurrent: 2 }, host: 'local', ownerDepth: 0, herdr: recorded.socketPath, name: 'link' });
  upsertChild(record.holderId, childRecord({ id: `step-earlier-${process.pid}`, name: 'earlier', paneId: 'w1:p9', paneHerdr: herdr.socketPath }));
  const daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), factory: services().factory, home, idleMs: 60_000 });
  try {
    await until(() => harnessStarts(herdr as FakeHerdr).length === 1 || recorded.requests.some((request) => request.method === 'tab.create'), 'a step start in either herdr');
    assert.deepEqual(recorded.requests.filter((request) => request.method === 'tab.create'), [], "the record's own socket opened no tab while a live step runs elsewhere");
    assert.equal(harnessStarts(herdr).length, 1, 'the step joined the herdr of the live step');
    const started = readParent(record.holderId)?.children.find((child) => child.name !== 'earlier');
    assert.equal(started?.paneHerdr, herdr.socketPath, 'the new step keeps that herdr as its link');
  } finally {
    await daemon.close().catch(() => undefined);
    await herdr.stop();
    await recorded.stop();
  }
});
