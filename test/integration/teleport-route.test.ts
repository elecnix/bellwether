// Tier 2: a routed child keeps its route across a teleport (issue #814). The
// destination's own routes file says which launcher runs there, and a
// destination that does not define the route refuses before anything moves.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { readParent } from '../../src/core/registry.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { TeleportRefusedError, teleportChild, type TeleportDeps } from '../../src/core/teleport.ts';
import type { Inbox } from '../../src/core/send.ts';
import { claudeHere, dir, harness, twoMachines, type TwoMachines } from '../fixtures/two-machines.ts';

const ROUTER = { launcher: ['example-far-router'], harnesses: ['claude'], tiers: ['example-deep', 'example-fast'], defaultTier: 'example-deep', tierArgs: ['--tier', '{tier}'] };

function routes(file: string, defined: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ routes: defined }));
}

/** This machine's file, and the destination's, which its CLI reads from its own HOME. */
function withRoutes(t: test.TestContext, w: TwoMachines, here: Record<string, unknown>, box: Record<string, unknown>): void {
  // Either variable would point this machine at a file other than the one in its HOME, as a CI runner's XDG_CONFIG_HOME does.
  for (const key of ['BELLWETHER_ROUTES', 'XDG_CONFIG_HOME']) {
    const previous = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (previous !== undefined) process.env[key] = previous;
    });
  }
  routes(path.join(w.here.user, '.config', 'bellwether', 'routes.json'), here);
  routes(path.join(w.box.user, '.config', 'bellwether', 'routes.json'), box);
}

function deps(w: TwoMachines): TeleportDeps {
  const resolve = async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true });
  const remote = remoteOps(resolve);
  const inbox: Inbox = async () => ({ delivered: false, reason: 'no session in this case' });
  inbox.turnWaitMs = 100;
  return { ...w.deps, registerRemote: (child, brief, settings, channels) => remote.register({ id: w.parentId }, child, brief, settings, channels), resolveRemoteRoute: (host, request) => remote.route(host, request), inbox, by: w.parentId, from: 'your parent' };
}

const record = (w: TwoMachines) => readParent(w.parentId)?.children.find((entry) => entry.id === 'child-worker');

function typedLines(w: TwoMachines): string[] {
  return w.box.herdr.requests.filter((request) => request.method === 'pane.send_input').map((request) => String(request.params['text'] ?? ''));
}

async function routed(t: test.TestContext, box: Record<string, unknown>) {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  withRoutes(t, w, { 'example-router': ROUTER }, box);
  const hereCwd = dir(w.here.user, 'src', 'repo');
  claudeHere(w, hereCwd, { extra: { route: { name: 'example-router', tier: 'example-fast' } } });
  return { w, boxCwd: dir(w.box.user, 'repo') };
}

test('a routed child relaunches through its route on a destination that defines it, and keeps it', async (t) => {
  const { w, boxCwd } = await routed(t, { 'example-router': ROUTER });

  const result = await teleportChild(deps(w), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd });

  const line = typedLines(w).find((text) => text.includes('example-far-router'));
  assert.match(line ?? '', / env (-u \S+ )*example-far-router --tier example-fast claude /, JSON.stringify(typedLines(w)));
  const moved = record(w);
  assert.equal(moved?.host, 'box');
  assert.deepEqual(moved?.route, { name: 'example-router', tier: 'example-fast' });
  assert.deepEqual(moved?.teleports?.at(-1)?.route, { name: 'example-router', tier: 'example-fast' });
  assert.deepEqual(result.child.route, moved?.route);
});

test('a destination that does not define the route refuses before anything moves, naming it', async (t) => {
  const { w, boxCwd } = await routed(t, {});

  await assert.rejects(teleportChild(deps(w), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd }), (error: Error) => error instanceof TeleportRefusedError && /route example-router is not defined/.test(error.message));

  assert.equal(record(w)?.host, LOCAL_HOST);
  assert.deepEqual(record(w)?.route, { name: 'example-router', tier: 'example-fast' });
  assert.ok(w.here.world.panes.has('w1:p3'), 'the source tab stays');
});

test('a teleport back to this machine refuses a route it does not define before the far tab closes', async (t) => {
  const { w, boxCwd } = await routed(t, { 'example-router': ROUTER });
  await teleportChild(deps(w), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd });
  routes(path.join(w.here.user, '.config', 'bellwether', 'routes.json'), {});
  const pane = record(w)?.paneId ?? '';

  await assert.rejects(teleportChild(deps(w), w.parentId, { child: 'worker', machine: 'local', cwd: dir(w.here.user, 'back') }), (error: Error) => error instanceof TeleportRefusedError && /example-router names a route/.test(error.message));

  assert.equal(record(w)?.host, 'box');
  assert.ok(w.box.world.panes.has(pane), 'the tab it runs in stays');
});

test('a child whose record names no route keeps the one its pane runs under', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  withRoutes(t, w, { 'example-router': ROUTER }, { 'example-router': ROUTER });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  claudeHere(w, hereCwd);
  w.here.world.panes.get('w1:p3')!.launcher = ['example-far-router', '--tier', 'example-fast'];
  w.here.world.panes.get('w1:p3')!.args = ['--resume', 'sess-1'];
  w.here.world.panes.get('w1:p3')!.foreground = 'program';

  await teleportChild(deps(w), w.parentId, { child: 'worker', machine: 'box', cwd: dir(w.box.user, 'repo') });

  assert.ok(typedLines(w).some((text) => text.includes('example-far-router --tier example-fast claude ')), JSON.stringify(typedLines(w)));
  assert.deepEqual(record(w)?.route, { name: 'example-router', tier: 'example-fast' });
  assert.deepEqual(record(w)?.teleports?.at(-1)?.route, { name: 'example-router', tier: 'example-fast' });
});
