// Tier 1: the launch a restart or a resume decides. A session that leaves a
// route keeps the model its own file saved unless its launch names another, so
// a harness whose entry gives a bare model gets that model without being asked,
// and a tier of the route it left is refused rather than started bare. The
// cases here are pure: a placement in, a launch out.
import assert from 'node:assert/strict';
import test from 'node:test';
import { requireHarness } from '../../src/core/harnesses/index.ts';
import { requestedLaunch } from '../../src/core/restart.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { launchFor, recordedModelNote, type LaunchSubject } from '../../src/core/spawn.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import type { PlacedRoute } from '../../src/core/routes.ts';

const ROUTER: PlacedRoute = {
  route: { name: 'example-router', tier: 'example-deep' },
  config: { launcher: ['example-router', '--yes'], tiers: ['example-deep', 'example-fast'], defaultTier: 'example-deep' },
  machine: LOCAL_HOST,
  file: '/example/routes.json',
  names: ['example-router'],
};

const BARE: PlacedRoute = { machine: LOCAL_HOST, file: '/example/routes.json', names: ['example-router'] };

/** The model the claude entry gives a bare start, which a fixture never names itself. */
const BARE_MODEL = requireHarness('claude').bareModel as string;

function routed(): LaunchSubject {
  return { name: 'lead', kind: 'claude', route: { name: 'example-router', tier: 'example-deep' }, model: undefined, bareModel: undefined };
}

test('a claude session that leaves its route starts bare on its harness bare model', () => {
  assert.deepEqual(launchFor(routed(), { via: 'none' }, 'restarted', BARE), { harnessModel: BARE_MODEL, from: { machine: LOCAL_HOST, file: '/example/routes.json' } });
});

test('a session that leaves its route never starts on a bare model recorded before the route', () => {
  assert.equal(launchFor({ ...routed(), bareModel: 'example-old' }, { via: 'none' }, 'resumed', BARE).harnessModel, BARE_MODEL);
});

test('a start says when its model came from the record, and never when the call named one or the line has none', () => {
  const said = (subject: Partial<LaunchSubject>, change: Parameters<typeof launchFor>[1], placed: Parameters<typeof launchFor>[3] = BARE): string | undefined => {
    const child: LaunchSubject = { name: 'scout', kind: 'claude', route: undefined, model: undefined, bareModel: undefined, ...subject };
    return recordedModelNote(child.name, child.kind, launchFor(child, change, 'restarted', placed));
  };
  assert.equal(said({ bareModel: 'example-kept' }, {}), 'scout started on model example-kept. That model came from its Bellwether record, so a model switched inside the session since then was not kept. To run it on another model, call agent_restart with model.');
  assert.match(said({ bareModel: BARE_MODEL }, {}) ?? '', new RegExp(`^scout started on model ${BARE_MODEL}, Claude Code's own default\\. That model came from its Bellwether record`));
  assert.match(said({ kind: 'pi', model: { provider: 'example-provider', id: 'example-kept' } }, {}) ?? '', /on model example-kept of provider example-provider\. .* call agent_restart with provider and model\.$/);
  assert.equal(said({ bareModel: 'example-kept' }, { model: 'example-small' }, { ...BARE, harnessModel: 'example-small' }), undefined, 'the call named it');
  assert.match(said({ bareModel: 'example-kept' }, { provider: 'example-provider' }) ?? '', /on model example-kept\./, 'a provider names no model for a harness that takes none, so the record still picks it');
  assert.equal(said({}, {}), undefined, 'no model on the line');
  assert.equal(said({ route: { name: 'example-router' }, bareModel: 'example-old' }, { via: 'none' }), undefined, 'leaving a route takes the default now, not from the record');
});

test('a bare session keeps its recorded model with no change and with via none, and a named model wins', () => {
  const bare: LaunchSubject = { name: 'lead', kind: 'claude', route: undefined, model: undefined, bareModel: 'example-kept' };
  assert.equal(launchFor(bare, {}, 'resumed', BARE).harnessModel, 'example-kept');
  assert.equal(launchFor(bare, { via: 'none' }, 'resumed', BARE).harnessModel, 'example-kept');
  assert.equal(launchFor(bare, { model: 'example-small' }, 'resumed', { ...BARE, harnessModel: 'example-small' }).harnessModel, 'example-small');
});

test('a model the caller names is the one a bare start gets', () => {
  const placed: PlacedRoute = { ...BARE, harnessModel: 'example-small' };
  assert.deepEqual(launchFor(routed(), { via: 'none', model: 'example-small' }, 'restarted', placed), { harnessModel: 'example-small', from: { machine: LOCAL_HOST, file: '/example/routes.json' } });
});

test('a session that keeps its route passes the tier to the launcher and names no model', () => {
  const launch = launchFor(routed(), {}, 'restarted', ROUTER);
  assert.deepEqual(launch.route, { name: 'example-router', tier: 'example-deep' });
  assert.equal(launch.harnessModel, undefined);
});

test('a bare session restarted with no change keeps naming no model, as it always has', () => {
  assert.deepEqual(launchFor({ name: 'lead', kind: 'claude', route: undefined, model: undefined, bareModel: undefined }, {}, 'restarted', BARE), { from: { machine: LOCAL_HOST, file: '/example/routes.json' } });
});

test('a harness whose entry names no bare model starts bare with no model at all', () => {
  assert.deepEqual(launchFor({ name: 'scout', kind: 'codex', route: { name: 'example-router' }, model: undefined, bareModel: undefined }, { via: 'none' }, 'restarted', BARE), { from: { machine: LOCAL_HOST, file: '/example/routes.json' } });
});

test('a pi session that leaves a route needs the pair its bare start runs on', () => {
  const pi: LaunchSubject = { name: 'scribe', kind: 'pi', route: { name: 'example-router', tier: 'example-deep' }, model: undefined, bareModel: undefined };
  assert.throws(() => launchFor(pi, { via: 'none' }, 'restarted', BARE), /its pi session names that route's provider, which a bare pi cannot reach/);
  const placed: PlacedRoute = { ...BARE, harnessModel: 'example-model' };
  assert.deepEqual(launchFor(pi, { via: 'none', model: 'example-model', provider: 'example-provider' }, 'restarted', placed), { harnessModel: 'example-model', provider: 'example-provider', from: { machine: LOCAL_HOST, file: '/example/routes.json' } });
});

// The far machine answers from its panes, or predates the route in its answer, so the record takes this reading (issue #954).
for (const [what, record, change, launch] of [
  ['the route it already runs on keeps the tier and the key file', {}, { via: 'example-router' }, { route: { name: 'example-router', tier: 'example-fast', keyFile: '/example/key', launcher: 'example-launcher' } }],
  ['a model is the new tier of that route', {}, { model: 'example-deep' }, { route: { name: 'example-router', tier: 'example-deep', keyFile: '/example/key', launcher: 'example-launcher' } }],
  ['a key file replaces the one on the record', {}, { keyFile: '/example/key-2' }, { route: { name: 'example-router', tier: 'example-fast', keyFile: '/example/key-2', launcher: 'example-launcher' } }],
  ['a provider means nothing to a bare claude child', { route: undefined, bareModel: 'example-kept' }, { provider: 'example-provider' }, { harnessModel: 'example-kept' }],
  ['another route takes nothing from the one it replaces', {}, { via: 'example-other' }, { route: { name: 'example-other' } }],
  ['another route takes the tier and the key file of the call', {}, { via: 'example-other', model: 'example-tier', keyFile: '/example/key-2' }, { route: { name: 'example-other', tier: 'example-tier', keyFile: '/example/key-2' } }],
  ['a pi child keeps the pair on its record', { kind: 'pi', route: undefined, model: { provider: 'example-provider', id: 'example-model', source: 'parent' } }, {}, { provider: 'example-provider', harnessModel: 'example-model' }],
  ['a pi child that leaves its route takes the pair of the call', { kind: 'pi' }, { via: 'none', provider: 'example-provider', model: 'example-model' }, { provider: 'example-provider', harnessModel: 'example-model' }],
  ['a single model on a pi record is no pair', { kind: 'pi', route: undefined, bareModel: 'example-kept' }, {}, {}],
] as [string, Partial<ChildRecord>, Parameters<typeof requestedLaunch>[1], ReturnType<typeof requestedLaunch>][]) {
  test(`a far restart whose answer names no route: ${what}`, () => {
    const child = { name: 'worker', kind: 'claude', route: { name: 'example-router', tier: 'example-fast', keyFile: '/example/key', launcher: 'example-launcher' }, ...record } as ChildRecord;
    assert.deepEqual(requestedLaunch(child, change), launch);
  });
}

test('a far restart whose answer is lost records the model the far machine starts on', () => {
  const child = (extra: Partial<ChildRecord>): ChildRecord => ({ name: 'worker', kind: 'claude', ...extra }) as ChildRecord;
  assert.deepEqual(requestedLaunch(child({ route: { name: 'example-router' }, bareModel: 'example-old' }), { via: 'none' }), { harnessModel: BARE_MODEL }, 'a model from before the route stays behind');
  assert.deepEqual(requestedLaunch(child({}), { via: 'none' }), { harnessModel: BARE_MODEL });
  assert.deepEqual(requestedLaunch(child({ bareModel: 'example-kept' }), { via: 'none' }), { harnessModel: 'example-kept' });
  assert.deepEqual(requestedLaunch(child({ bareModel: 'example-kept' }), { model: 'example-small' }), { harnessModel: 'example-small' });
  assert.deepEqual(requestedLaunch(child({}), {}), {});
});
