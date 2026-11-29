// Tier 2: a parent teleports a child that is working. The request goes on
// the child's record and the reply goes first; the daemon of the parent's
// machine waits for herdr to report the child's turn over, as an event, then
// runs the whole teleport preflight again and carries the child. The wait has
// the bound a self-teleport has, the parent can cancel it until the crossing
// takes the request, and the parent hears how it ended: the child landed, the
// bound passed, or the preflight refused it when it would run. A second
// request while one waits is refused, so a child has one teleport at a time.
//
// The parent and the child run on this machine, and the destination is `box`,
// through the fake ssh of two-machines.ts. The deferred act is captured, so
// each case awaits it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { mcpConfigPath } from '../../src/core/paths.ts';
import { readParent, saveParent, emptyParent } from '../../src/core/registry.ts';
import { readRelayRecord } from '../../src/core/relay-records.ts';
import { remoteOps } from '../../src/core/remote.ts';
import type { Inbox } from '../../src/core/send.ts';
import { armPendingTeleports, armTeleportFor } from '../../src/core/teleport.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { harnessStarts } from '../fixtures/fake-herdr.ts';
import { claudeHere, dir, harness, inHome, twoMachines, type TwoMachines } from '../fixtures/two-machines.ts';

/** A session that takes each push at once: a read receipt, and a turn herdr reports. `onPush` runs as the push arrives. */
function takingInbox(w: TwoMachines, pushes: string[], onPush?: () => Promise<void>): Inbox {
  const reads = new Map<string, string>();
  const inbox: Inbox = async (_parentId, child, message) => {
    pushes.push(message.text);
    await onPush?.();
    setTimeout(() => {
      reads.set(message.id, new Date().toISOString());
      const m = child.host === 'box' ? w.box : w.here;
      m.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: child.paneId, agent_status: 'working' } });
    }, 10).unref();
    return { delivered: true, via: 'claude-channel' };
  };
  inbox.read = (_parentId, _childId, messageId, signal) =>
    new Promise<string>((resolve, reject) => {
      const timer = setInterval(() => {
        const at = reads.get(messageId);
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
  return inbox;
}

interface Room {
  w: TwoMachines;
  ctx: ToolContext;
  jobs: Promise<void>[];
  pushes: string[];
  boxCwd: string;
}

/** A child working in pane w1:p3 on this machine, and its parent's tool context, whose deferred acts are captured. */
async function room(t: test.TestContext, options: { deferTimeoutMs?: number; onPush?: (ctx: ToolContext) => Promise<void> } = {}): Promise<Room> {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  claudeHere(w, hereCwd, { extra: { lastStatus: 'working' } });
  w.here.world.panes.get('w1:p3')!.agent_status = 'working';
  const resolve = async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true });
  const watcher = new Watcher({ client: w.here.client, clientFor: w.deps.clientFor, parentId: w.parentId, onEntries: () => {} });
  const jobs: Promise<void>[] = [];
  const pushes: string[] = [];
  const ctx: ToolContext = {
    client: w.here.client,
    clientFor: w.deps.clientFor,
    parentId: w.parentId,
    watcher,
    remote: remoteOps(resolve),
    endpointFor: w.deps.endpointFor,
    knownHosts: w.deps.knownHosts,
    restart: { deferTimeoutMs: options.deferTimeoutMs ?? 2_000, startupTimeoutMs: 5_000, redrawMs: 20, defer: (_key, job) => jobs.push(job()) },
  };
  ctx.inbox = takingInbox(w, pushes, options.onPush ? () => (options.onPush as (ctx: ToolContext) => Promise<void>)(ctx) : undefined);
  return { w, ctx, jobs, pushes, boxCwd: dir(w.box.user, 'repo') };
}

function record(w: TwoMachines): ChildRecord | undefined {
  return readParent(w.parentId)?.children.find((entry) => entry.id === 'child-worker');
}

/** herdr reports the child's turn over, after the deferred act has subscribed to its pane. */
async function endTurn(w: TwoMachines): Promise<void> {
  await subscribedTo(w, 'w1:p3');
  w.here.world.panes.get('w1:p3')!.agent_status = 'idle';
  w.here.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p3', agent_status: 'idle' } });
}

/** Wait until a subscription for the pane's status reached herdr, the fact the deferred act's wait rests on. */
async function subscribedTo(w: TwoMachines, paneId: string): Promise<void> {
  const seen = (): boolean => w.here.herdr.requests.some((request) => request.method === 'events.subscribe' && JSON.stringify(request.params).includes(paneId));
  for (let tries = 0; !seen() && tries < 400; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(seen(), `no subscription for pane ${paneId} reached herdr`);
}

/**
 * Which machines hold the child: this one when its pane runs here and the
 * record says it runs here, box when box holds its relay record or a pane
 * that runs it.
 */
function holders(w: TwoMachines): string[] {
  const child = record(w);
  const held: string[] = [];
  if (w.here.world.panes.has('w1:p3') || (child?.host === LOCAL_HOST && !child?.exitedAt) || fs.existsSync(mcpConfigPath('child-worker'))) held.push(LOCAL_HOST);
  const boxPane = [...w.box.world.panes.values()].some((pane) => pane.agent_session?.value === 'sess-1');
  if (boxPane || inHome(w.box.home, () => readRelayRecord('child-worker'))) held.push('box');
  return held;
}

test('a parent that teleports a working child is answered first, and the child crosses once herdr reports its turn over', async (t) => {
  const { w, ctx, jobs, pushes, boxCwd } = await room(t);

  const reply = await runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', machine: 'box', cwd: boxCwd, reason: 'it needs more memory' });

  assert.match(reply, /^worker is working, so Bellwether teleports it to machine box, directory .*\/repo, once its turn ends, within 2\.0 s\./);
  assert.match(reply, /agent_teleport child=worker cancel=true/);
  const pending = record(w);
  assert.equal(pending?.teleportRequest?.by, 'parent');
  assert.equal(pending?.teleportRequest?.machine, 'box');
  assert.equal(pending?.teleportRequest?.wait?.paneId, 'w1:p3');
  assert.ok(w.here.world.panes.has('w1:p3'), 'nothing moved before the turn ended');
  assert.equal(fs.existsSync(path.join(w.box.claude, 'projects')), false, 'no copy before the turn ended');
  assert.equal(jobs.length, 1, 'the act is deferred');

  await endTurn(w);
  await jobs[0];

  const moved = record(w);
  assert.equal(moved?.host, 'box', JSON.stringify({ stalled: moved?.teleportStalled, request: moved?.teleportRequest }));
  assert.equal(moved?.cwd, boxCwd);
  assert.equal(moved?.teleportRequest, undefined);
  assert.equal(moved?.teleportStalled, undefined);
  const entry = moved?.teleports?.at(-1);
  assert.equal(entry?.by, w.parentId, 'the parent asked, and the record keeps its id');
  assert.equal(pushes.length, 1);
  assert.match(pushes[0] ?? '', /at your parent's request, because it needs more memory\./);
  assert.ok(fs.existsSync(path.join(w.box.claude, 'projects', claudeProjectDir(fs.realpathSync(boxCwd)), 'sess-1.jsonl')));
  // The parent hears that the move it asked for landed.
  assert.match(moved?.teleportTell?.text ?? '', /^The teleport of worker you asked for at .* ran once its turn ended: worker teleported from this machine to machine box/);
});

test('a deferred teleport whose child never ends its turn within the bound moves nothing, and the parent hears why', async (t) => {
  const { w, ctx, jobs, boxCwd } = await room(t, { deferTimeoutMs: 300 });

  await runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', machine: 'box', cwd: boxCwd });
  await jobs[0];

  const after = record(w);
  assert.equal(after?.host, LOCAL_HOST);
  assert.equal(after?.teleportRequest, undefined, 'the request ends at its bound');
  assert.match(after?.teleportStalled?.reason ?? '', /worker did not end its turn within 0\.3 s/);
  assert.match(after?.teleportTell?.text ?? '', /^The teleport of worker you asked for at .* did not run: worker did not end its turn within 0\.3 s/);
  assert.ok(w.here.world.panes.has('w1:p3'));
  assert.equal(harnessStarts(w.box.herdr).length, 0);
});

test('the parent can cancel a deferred teleport while it waits, and nothing moves when the turn ends after it', async (t) => {
  const { w, ctx, jobs, boxCwd } = await room(t);

  await runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', machine: 'box', cwd: boxCwd });
  await subscribedTo(w, 'w1:p3');
  const cancelled = await runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', cancel: true });
  await jobs[0];

  assert.match(cancelled, /^Cancelled the teleport of worker to machine box, asked at .*\. worker stays on this machine, and nothing was copied\./);
  assert.equal(record(w)?.teleportRequest, undefined);
  assert.equal(record(w)?.teleportTell, undefined, 'the parent cancelled it, so there is nothing more to tell');
  w.here.world.panes.get('w1:p3')!.agent_status = 'idle';
  w.here.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p3', agent_status: 'idle' } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(record(w)?.host, LOCAL_HOST);
  assert.equal(harnessStarts(w.box.herdr).length, 0);
  await assert.rejects(runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', cancel: true }), /worker has no teleport waiting, so there is nothing to cancel/);
});

test('a second teleport while one waits is refused and names the one that waits, so a child has one teleport at a time', async (t) => {
  const { w, ctx, jobs, boxCwd } = await room(t, { deferTimeoutMs: 300 });

  await runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', machine: 'box', cwd: boxCwd });
  await assert.rejects(runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', machine: 'box', cwd: boxCwd, reason: 'again' }), /a teleport of worker to machine box, asked at .*, already waits until .*\. Cancel it with agent_teleport child=worker cancel=true, then ask again/);
  assert.equal(jobs.length, 1, 'the refused request armed nothing');
  await jobs[0];
});

test('the deferred teleport runs the whole preflight again when it fires, and the parent hears each refusal', async (t) => {
  const { w, ctx, jobs, boxCwd } = await room(t);

  await runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', machine: 'box', cwd: boxCwd });
  // While the child works, its destination folder goes away and box's harness falls behind the session's.
  fs.rmSync(boxCwd, { recursive: true });
  harness(w.box, { claude: '2.1.200' });
  await endTurn(w);
  await jobs[0];

  const after = record(w);
  assert.equal(after?.host, LOCAL_HOST);
  assert.equal(after?.teleportRequest, undefined);
  const reason = after?.teleportStalled?.reason ?? '';
  assert.match(reason, /repo does not exist on machine box, and Bellwether does not create it/);
  assert.match(reason, /2\.1\.200/);
  assert.match(after?.teleportTell?.text ?? '', /did not run: the teleport was refused when it would have run: claude 2\.1\.200 on machine box is older/);
  assert.ok(w.here.world.panes.has('w1:p3'), 'the child still runs here');
  assert.equal(harnessStarts(w.box.herdr).length, 0);
});

test('a refusal the preflight can make while the child works comes back in the reply, and nothing is recorded', async (t) => {
  const { w, ctx, jobs } = await room(t);
  await assert.rejects(runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', machine: 'box', cwd: path.join(w.box.user, 'nowhere') }), /nowhere does not exist on machine box, and Bellwether does not create it/);
  assert.equal(jobs.length, 0);
  assert.equal(record(w)?.teleportRequest, undefined);
});

test('the parent hears how a deferred teleport ended once, as an event in its outbox', async (t) => {
  const { w, ctx, jobs, boxCwd } = await room(t, { deferTimeoutMs: 300 });
  await runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', machine: 'box', cwd: boxCwd });
  await jobs[0];

  // Each callback hands over the entries not yet handed over, so the same report is counted once.
  const seen = new Map<string, OutboxEntry>();
  const watcher = new Watcher({ client: w.here.client, clientFor: w.deps.clientFor, parentId: w.parentId, tickMs: 20, onEntries: (entries) => { for (const entry of entries) seen.set(entry.receipt, entry); } });
  watcher.start();
  t.after(() => watcher.stop());
  for (let tries = 0; ![...seen.values()].some((entry) => /did not run/.test(entry.text)) && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  const told = [...seen.values()].filter((entry) => /The teleport of worker you asked for/.test(entry.text));
  assert.equal(told.length, 1, JSON.stringify([...seen.values()]));
  assert.equal(told[0]?.event, 'report');
  assert.equal(record(w)?.teleportTell, undefined, 'told once');
});

test('a wait a stopped daemon left behind is armed again from the record by the parent service, and then lands', async (t) => {
  const { w, ctx, jobs, pushes, boxCwd } = await room(t);
  const stopped = new AbortController();
  ctx.restart = { ...ctx.restart, signal: stopped.signal };
  const subscribed = (): number => w.here.herdr.requests.filter((request) => request.method === 'events.subscribe').length;
  const before = subscribed();
  await runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', machine: 'box', cwd: boxCwd, reason: 'it needs more memory' });
  // The daemon stops in the middle of the wait: the wait ends, and the request stays on the record.
  for (let tries = 0; subscribed() <= before && tries < 400; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  stopped.abort();
  await jobs[0];
  assert.equal(record(w)?.teleportRequest?.by, 'parent');
  assert.equal(record(w)?.teleportStalled, undefined, 'a daemon that stops mid-wait neither moves the child nor gives it up');

  // The next daemon's service for the parent arms it again.
  const again: Promise<void>[] = [];
  const armed = armTeleportFor(
    { clientFor: w.deps.clientFor, endpointFor: w.deps.endpointFor, knownHosts: w.deps.knownHosts, inbox: ctx.inbox, registerFor: (parentId) => (child, brief) => (remoteOps(async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true }))).register({ id: parentId }, child, brief) },
    w.parentId,
    'child-worker',
    { deferTimeoutMs: 2_000, startupTimeoutMs: 5_000, redrawMs: 20, defer: (_key, job) => again.push(job()) },
  );
  assert.equal(armed, true);
  await endTurn(w);
  await again[0];
  assert.equal(record(w)?.host, 'box', JSON.stringify({ stalled: record(w)?.teleportStalled, request: record(w)?.teleportRequest }));
  assert.match(pushes[0] ?? '', /because it needs more memory/);
});

test('a child its parent teleports is held by one machine at every step: during the wait, during the crossing, and after it lands', async (t) => {
  const during: string[][] = [];
  const cancels: string[] = [];
  const { w, ctx, jobs, boxCwd } = await room(t, {
    // The notice reaches the session only after the crossing took the request,
    // so a cancel then is refused, and the crossing goes on.
    onPush: async (inner) => {
      during.push(holders(w));
      cancels.push(await runBellwetherTool(inner, 'agent_teleport', { child: 'worker', cancel: true }).catch((error: unknown) => (error as Error).message));
    },
  });

  await runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', machine: 'box', cwd: boxCwd });
  assert.deepEqual(holders(w), [LOCAL_HOST], 'while it waits, only this machine holds it');
  // The child's own session reconnecting does not arm a second wait on the parent's request.
  const own = saveParent(emptyParent('claude-code', 'sess-1', boxCwd, { paneId: 'w1:p3', childId: 'child-worker', depth: 1 })).id;
  const extra: Promise<void>[] = [];
  const armed = armPendingTeleports({ clientFor: w.deps.clientFor, endpointFor: w.deps.endpointFor, knownHosts: w.deps.knownHosts }, readParent(own)!, { deferTimeoutMs: 2_000, defer: (_key, job) => extra.push(job()) });
  assert.equal(armed, false, "the parent's service owns the parent's request");
  assert.equal(extra.length, 0);

  await endTurn(w);
  await jobs[0];

  assert.deepEqual(during, [['box']], 'by the time the notice goes out, the source has let the child go');
  assert.match(cancels[0] ?? '', /worker is already crossing to machine box, so the teleport can no longer be cancelled/);
  assert.equal(record(w)?.host, 'box');
  assert.deepEqual(holders(w), ['box'], 'after it lands, only box holds it');
});
