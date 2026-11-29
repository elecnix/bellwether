// Tier 1: the model a teleport runs a pi child on at the destination, and the
// one list of refusals every preflight fact arrives in.
//
// A destination that does not offer the pair a session runs on used to refuse
// with "which this machine does not offer" and nothing else, so the person
// asking knew the nearest equivalent and Bellwether would not take it. The
// requester now names the pair in `model_map`. Nothing is substituted without
// one: a session put on a model nobody chose carries a cost nobody chose.
import assert from 'node:assert/strict';
import test from 'node:test';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { labelOf, modelMapFlag, modelPreflight, parsePair, readModelMap, type ModelPreflightInput } from '../../src/core/model-map.ts';
import { PREFLIGHT_ORDER, movePreflight, moveRefusals, probeFailure, readBrokenProbe, type RefusalInput } from '../../src/core/move-plan.ts';
import { teleportRefusals, type TeleportRefusalInput } from '../../src/core/teleport-plan.ts';

const FRONTIER = { provider: 'example-frontier', model: 'example-frontier-large' };
const FLASH = { provider: 'example-frontier', model: 'example-frontier-small' };
const OTHER = { provider: 'example-other', model: 'example-small' };

function ready(extra: Partial<ModelPreflightInput> = {}): ModelPreflightInput {
  return { childName: 'worker', harness: 'pi', verb: 'teleport', where: 'machine box', pair: FRONTIER, offered: [FLASH, OTHER], file: '/home/op/.pi/agent/models.json', ...extra };
}

test('an exact pair is kept, whatever the destination offers beside it', () => {
  assert.deepEqual(modelPreflight(ready({ offered: [FLASH, FRONTIER] })), { kind: 'keep' });
});

test('a pair the destination offers is kept with no map, and a map that names the same pair changes nothing', () => {
  assert.deepEqual(modelPreflight(ready({ pair: FLASH })), { kind: 'keep' });
  assert.deepEqual(modelPreflight(ready({ pair: FLASH, map: { 'example-frontier/example-frontier-small': 'example-frontier/example-frontier-small' } })), { kind: 'keep' });
});

test('a pair the destination does not offer is refused by name, listing what it does offer, and never replaced', () => {
  const decision = modelPreflight(ready());
  assert.equal(decision.kind, 'refuse');
  const reason = decision.kind === 'refuse' ? decision.reason : '';
  assert.match(reason, /uses the pi provider and model example-frontier\/example-frontier-large, which machine box does not offer/);
  assert.match(reason, /Bellwether does not pick another/, 'a substitute carries a cost nobody chose');
  assert.match(reason, /Machine box offers example-frontier\/example-frontier-small, example-other\/example-small/, 'the requester reads what it can choose from');
  assert.match(reason, /Pass model_map with the pair it runs on there, as in \{"example-frontier\/example-frontier-large": "provider\/model"\}/);
  assert.match(reason, /add provider example-frontier with model example-frontier-large to \/home\/op\/\.pi\/agent\/models\.json on machine box/);
  // A move names the teleport that can map it, since agent_move takes no map of its own.
  const moved = modelPreflight(ready({ verb: 'move' }));
  assert.match(moved.kind === 'refuse' ? moved.reason : '', /Teleport it with agent_teleport and model_map/);
});

test('a map that names the pair the session runs on is the pair it starts on there, and one that names a pair the destination lacks is refused', () => {
  assert.deepEqual(modelPreflight(ready({ map: { 'example-frontier/example-frontier-large': 'example-frontier/example-frontier-small' } })), { kind: 'map', from: FRONTIER, to: FLASH });
  const missing = modelPreflight(ready({ map: { 'example-frontier/example-frontier-large': 'example-elsewhere/example-huge' } }));
  assert.equal(missing.kind, 'refuse');
  assert.match(missing.kind === 'refuse' ? missing.reason : '', /model_map runs worker on example-elsewhere\/example-huge at machine box, in place of example-frontier\/example-frontier-large, and machine box does not offer example-elsewhere\/example-huge either/);
  assert.match(missing.kind === 'refuse' ? missing.reason : '', /Machine box offers example-frontier\/example-frontier-small, example-other\/example-small/);
});

test('a map keyed on another pair does not apply to the session, which is refused rather than mapped', () => {
  // A deferred teleport runs the preflight again when it fires. A session that
  // changed model since the request must not pick up an entry nobody wrote for it.
  const decision = modelPreflight(ready({ map: { 'example-frontier/example-older': 'example-frontier/example-frontier-small' } }));
  assert.equal(decision.kind, 'refuse');
  const reason = decision.kind === 'refuse' ? decision.reason : '';
  assert.match(reason, /model_map names example-frontier\/example-older, and none of them is example-frontier\/example-frontier-large, the pair worker's session runs on now/);
});

test('a map on a child of another harness, or on a routed child whose launcher picks the model, is refused as a misuse', () => {
  const claude = modelPreflight(ready({ harness: 'claude-code', pair: undefined, map: { 'example-a/example-b': 'example-c/example-d' } }));
  assert.equal(claude.kind, 'refuse');
  assert.match(claude.kind === 'refuse' ? claude.reason : '', /model_map applies to a harness that runs on a provider and model pair, and worker runs the claude-code harness/);
  const routed = modelPreflight(ready({ route: 'example-router', map: { 'example-frontier/example-frontier-large': 'example-frontier/example-frontier-small' } }));
  assert.equal(routed.kind, 'refuse');
  assert.match(routed.kind === 'refuse' ? routed.reason : '', /runs on route example-router, whose launcher picks the model at the destination, so model_map has nothing to map/);
});

test('a destination with no pi pair at all, or one whose models could not be listed, is refused with the pair named', () => {
  const none = modelPreflight(ready({ offered: [] }));
  assert.equal(none.kind, 'refuse');
  assert.match(none.kind === 'refuse' ? none.reason : '', /machine box offers no pi pair at all/);
  const unknown = modelPreflight(ready({ offered: undefined, offeredError: 'pi --list-models exited with 1' }));
  assert.equal(unknown.kind, 'refuse');
  assert.match(unknown.kind === 'refuse' ? unknown.reason : '', /could not list pi's models on machine box/);
});

test('model_map is read as a table of provider/model pairs, and anything else is refused before anything moves', () => {
  assert.deepEqual(readModelMap(undefined), undefined);
  assert.deepEqual(readModelMap({}), undefined);
  assert.deepEqual(readModelMap({ 'example-frontier/example-frontier-large': 'example-frontier/example-frontier-small' }), { 'example-frontier/example-frontier-large': 'example-frontier/example-frontier-small' });
  assert.throws(() => readModelMap(['example-frontier/example-frontier-large']), /model_map is a table from the pair a pi session runs on/);
  assert.throws(() => readModelMap({ frontier: 'example-frontier/example-frontier-small' }), /model_map has the key "frontier", which is not a provider and a model/);
  assert.throws(() => readModelMap({ 'example-frontier/example-frontier-large': 7 }), /model_map sends example-frontier\/example-frontier-large to 7/);
  // A model id may hold slashes; the pair splits at the first one.
  assert.deepEqual(parsePair('example-a/example-vendor/model-1'), { provider: 'example-a', model: 'example-vendor/model-1' });
  assert.deepEqual(parsePair('nope'), undefined);
  assert.equal(labelOf({ provider: 'example-a', model: 'example-vendor/model-1' }), 'example-a/example-vendor/model-1');
  assert.deepEqual(modelMapFlag('example-frontier/example-frontier-large=example-frontier/example-frontier-small, example-a/example-x=example-b/example-y'), { 'example-frontier/example-frontier-large': 'example-frontier/example-frontier-small', 'example-a/example-x': 'example-b/example-y' });
  assert.throws(() => modelMapFlag('example-frontier/example-frontier-large'), /--model-map takes provider\/model=provider\/model entries/);
});

test('a harness probe that could not run its own program reads as a probe failure, never as an incompatible session', () => {
  const broken = probeFailure('pi', 'box', { path: '/usr/local/bin/pi', error: '/usr/local/bin/pi --version exited with 127: env: node: No such file or directory', broken: { binary: '/usr/local/bin/pi', detail: 'env: node: No such file or directory', interpreter: 'node' } });
  assert.match(broken ?? '', /^The probe of pi on machine box failed:/);
  assert.match(broken ?? '', /\/usr\/local\/bin\/pi is there, but the program it starts, node, did not run \(env: node: No such file or directory\)/);
  assert.match(broken ?? '', /This says nothing about the session/, 'the session may well be readable');
  assert.match(broken ?? '', /Put node on PATH in the environment that runs Bellwether on machine box/);
  assert.doesNotMatch(broken ?? '', /older than|incompatible session: Bellwether could not tell whether/, 'no claim of incompatibility');
  // A machine that reports only the text names the same failure, so a Bellwether from before the field still reads as a probe failure.
  assert.match(probeFailure('pi', 'box', { path: '/usr/local/bin/pi', error: "env: 'node': No such file or directory" }) ?? '', /program it starts, node, did not run/);
  // A harness that is not installed at all is not a probe failure.
  assert.equal(probeFailure('pi', 'box', { error: 'no pi on PATH or in the usual install directories' }), undefined);
  assert.equal(probeFailure('pi', 'box', { path: '/bin/pi', version: '1.6.1' }), undefined);
  assert.deepEqual(readBrokenProbe('/opt/pi', "env: 'node': No such file or directory"), { binary: '/opt/pi', detail: "env: 'node': No such file or directory", interpreter: 'node' });
});

function refusalOrder(extra: Partial<RefusalInput> = {}): RefusalInput {
  return {
    childName: 'worker',
    harness: 'pi',
    status: 'idle',
    exited: false,
    source: LOCAL_HOST,
    target: 'box',
    hasSession: true,
    sourceHarness: { path: '/bin/pi', version: '1.6.1' },
    targetHarness: { path: '/bin/pi', version: '1.6.1' },
    recordedVersions: [],
    ...extra,
  };
}

test('every preflight refusal arrives in one list, in a fixed order, so a person fixes the list once', () => {
  const facts: TeleportRefusalInput = {
    ...refusalOrder({
      harness: 'pi',
      authority: 'worker is an adopted child, and Bellwether does not teleport one.',
      targetCwd: '/home/op/src/repo',
      targetCwdExists: false,
      piModel: FRONTIER,
      targetModels: [FLASH],
      targetModelsFile: '/home/op/.pi/agent/models.json',
    }),
    state: 'live',
  };
  const reasons = teleportRefusals(facts);
  assert.equal(reasons.length, 3, reasons.join('\n---\n'));
  // authority, then cwd, then model: the order the PREFLIGHT_ORDER list fixes.
  assert.match(reasons[0] ?? '', /adopted child/);
  assert.match(reasons[1] ?? '', /does not exist on machine box/);
  assert.match(reasons[2] ?? '', /does not offer/);
  // The inbound path is judged after the model, since a child that cannot run
  // there is not helped by a way to tell it.
  const withInbound = teleportRefusals({ ...facts, targetModels: [FRONTIER], inbound: 'the Bellwether on machine box runs 0.1.7, which predates relay-message' });
  assert.deepEqual(withInbound.map((reason) => (/adopted/.test(reason) ? 'authority' : /inbound/.test(reason) ? 'inbound' : 'other')), ['authority', 'other', 'inbound']);
  // Every list is in PREFLIGHT_ORDER, whichever order the facts were gathered in.
  const checks = movePreflight(refusalOrder({ status: 'working', source: 'box', targetCwd: '/home/op/src/repo', targetCwdExists: false, piModel: FRONTIER, targetModels: [] })).map((refusal) => refusal.check);
  assert.deepEqual(checks, [...checks].sort((a, b) => PREFLIGHT_ORDER.indexOf(a) - PREFLIGHT_ORDER.indexOf(b)));
  assert.ok(checks.includes('cwd') && checks.includes('model'), checks.join(','));
});

test('a destination harness older than the one that wrote the session keeps its own place after the state checks', () => {
  const reasons = moveRefusals(refusalOrder({ status: 'blocked', targetHarness: { path: '/bin/pi', version: '1.5.0' } }));
  assert.equal(reasons.length, 2, reasons.join('\n'));
  assert.match(reasons[0] ?? '', /is blocked/);
  assert.match(reasons[1] ?? '', /older than/);
});

test('the moving child that would be refused anyway still reports the harness first, and nothing else', () => {
  // Nothing can be judged about a harness Bellwether cannot carry: no session
  // path, no version comparison, no model.
  const reasons = moveRefusals(refusalOrder({ harness: 'codex', status: 'working', targetCwdExists: false }));
  assert.equal(reasons.length, 1, reasons.join('\n'));
  assert.match(reasons[0] ?? '', /Bellwether moves only/);
});
