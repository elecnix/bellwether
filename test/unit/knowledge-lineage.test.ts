// The stages of an agent's life an entry keeps (issue #501): who spawned it,
// who adopted it, who freed it, and the machine it ran on, which a host name
// alone cannot name once a DHCP lease moves it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { KNOWLEDGE_LINEAGE_MAX, knowledgeKey } from '../../src/core/knowledge.ts';
import { addRelation } from '../../src/core/knowledge.ts';
import { cardOfChild, gitPlace, learnCard, learnChild, learnFreed, learnLaunch, learnOwn, learnTranscript, learnWorkedTurn, parentRelater, type Relater } from '../../src/core/knowledge-lineage.ts';
import { localMachineId } from '../../src/core/machine-identity.ts';
import { emptyParent, saveParent } from '../../src/core/registry.ts';
import { store } from '../../src/core/store/index.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { isolate } from '../fixtures/isolated.ts';

const AT = '2026-11-30T12:00:00.000Z';

function child(over: Partial<ChildRecord> = {}): ChildRecord {
  return {
    id: 'c-1',
    name: 'writer',
    kind: 'pi',
    harness: 'pi',
    host: 'local',
    cwd: '/work/repo',
    startedAt: AT,
    depth: 1,
    session: { kind: 'id', value: 'ses-1' },
    ...over,
  } as ChildRecord;
}

const PARENT: Relater = { address: 'p-1', name: 'orchestrator', host: 'local' };

test('a spawn writes the entry its child\'s first session makes, with the machine id beside the host name', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('pi', 'parent-session', '/work', { host: 'local' }));
  const written = learnChild(parent, child());
  assert.equal(written?.key, knowledgeKey('pi', 'ses-1'));
  const entry = store().knowledge('pi:ses-1');
  assert.equal(entry?.card.host, os.hostname(), 'the host name herdr would report is the machine\'s own name here');
  assert.equal(entry?.card.machineId, localMachineId(), 'the id survives the lease the host name follows');
  assert.equal(entry?.card.cwd, '/work/repo');
  assert.deepEqual(entry?.names, ['writer']);
  assert.deepEqual(entry?.childIds, ['c-1']);
  assert.equal(entry?.lineage[0]?.kind, 'spawned');
  assert.equal(entry?.lineage[0]?.address, parentRelater(parent).address);
  assert.equal(entry?.lineage[0]?.name, parentRelater(parent).name);
  assert.equal(entry?.lineage[0]?.at, AT);
});

test('a stage written twice keeps one slot, and the ten newest stay', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('pi', 'parent-session', '/work', { host: 'local' }));
  learnChild(parent, child());
  learnChild(parent, child());
  assert.equal(store().knowledge('pi:ses-1')?.lineage.length, 1, 'a watcher that sees the same session again adds nothing');
  // A second stage, then ten more, leaves the ten newest.
  learnChild(parent, child({ startedAt: '2026-11-30T13:00:00.000Z', origin: 'resume' }));
  const entry = store().knowledge('pi:ses-1');
  assert.ok(entry);
  for (let n = 0; n < 12; n += 1) addRelation(entry, { kind: 'resumed', address: 'p-1', name: 'orchestrator', host: 'local', at: `2026-12-01T00:00:${String(n).padStart(2, '0')}.000Z` });
  store().putKnowledge(entry);
  assert.equal(store().knowledge('pi:ses-1')?.lineage.length, KNOWLEDGE_LINEAGE_MAX);
  assert.equal(store().knowledge('pi:ses-1')?.lineage[0]?.at, '2026-12-01T00:00:11.000Z', 'the newest is first');
});

test('an adoption is its own stage, and a far child gets no entry on this machine', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('claude-code', 'parent-session', '/work', { host: 'local' }));
  const adopted = child({ id: 'c-2', name: 'by-hand', kind: 'claude', harness: 'claude-code', origin: 'adopt', session: { kind: 'id', value: 'ses-2' } });
  learnChild(parent, adopted);
  assert.equal(store().knowledge('claude:ses-2')?.lineage[0]?.kind, 'adopted');
  assert.equal(learnChild(parent, child({ id: 'c-3', host: 'tower', session: { kind: 'id', value: 'ses-3' } })), undefined);
  assert.equal(store().knowledge('pi:ses-3'), undefined, 'only the machine that ran the session knows its id, so only it writes the entry');
});

test('a freeing records the peer address, and who freed it', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('pi', 'parent-session', '/work', { host: 'local' }));
  learnChild(parent, child());
  const written = learnFreed(cardOfChild(child()), { peer: { address: 'c-1', name: 'writer' }, by: PARENT, at: '2026-11-30T14:00:00.000Z' });
  const newest = written?.lineage[0];
  assert.equal(newest?.kind, 'freed');
  assert.equal(newest?.address, 'c-1', 'the address it answers to afterwards is its own child id');
  assert.equal(newest?.by, 'p-1', 'the entry names the session that freed it');
  assert.equal(newest?.at, '2026-11-30T14:00:00.000Z');
  assert.deepEqual(written?.childIds, ['c-1']);
});

test('a freeing of a session this machine never recorded writes no entry, because it has no card to write', (t) => {
  isolate(t);
  assert.equal(learnFreed({ kind: 'pi', session: 'never-seen', host: 'local', cwd: '/work' }, { peer: { address: 'c-9' }, by: PARENT, at: AT }), undefined);
});

test('a session that writes before any record exists makes its own card, with the machine id', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('claude-code', 'top-session', '/work', { host: 'local', machineId: 'machine-1' }));
  const entry = learnOwn(parent);
  assert.equal(entry.key, knowledgeKey('claude', 'top-session'));
  assert.equal(entry.card.machineId, 'machine-1');
  assert.equal(entry.card.kind, 'claude', 'the registry names claude-code, and the entry names the harness kind');
});

test('the card names the repository and the branch, read from the folder', (t) => {
  isolate(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-repo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, 'checkout');
  execFileSync('git', ['init', '-q', '-b', 'feature/knowledge', work]);
  execFileSync('git', ['-C', work, 'remote', 'add', 'origin', 'https://example.invalid/elecnix/bellwether.git']);
  const place = gitPlace(work);
  assert.equal(place.branch, 'feature/knowledge');
  assert.equal(place.repo, 'elecnix/bellwether');
});

test('a transcript found for the session is written with whether the file was there at the check', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('pi', 'parent-session', '/work', { host: 'local' }));
  learnChild(parent, child());
  const file = path.join(path.dirname(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-tr-'))), 'session.jsonl');
  fs.writeFileSync(file, '{}\n');
  t.after(() => fs.rmSync(file, { force: true }));
  const found = learnTranscript(child(), { path: file }, '2026-11-30T15:00:00.000Z');
  assert.deepEqual(found?.transcript, { path: file, checkedAt: '2026-11-30T15:00:00.000Z', present: true });
  const gone = learnTranscript(child(), { path: `${file}.gone` }, '2026-11-30T16:00:00.000Z');
  assert.equal(gone?.transcript?.present, false, 'a check that found nothing promises no resume');
  assert.equal(gone?.transcript?.checkedAt, '2026-11-30T16:00:00.000Z');
  assert.equal(gone?.transcript?.path, `${file}.gone`, 'the path the session names is kept even when the file is gone');
  assert.equal(learnTranscript(child({ host: 'tower' }), { path: file }), undefined, "a far child's entry belongs to its own machine");
});

test('a working turn ends, and the entry keeps when, which the search sorts by', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('pi', 'parent-session', '/work', { host: 'local' }));
  learnChild(parent, child());
  assert.equal(store().knowledge('pi:ses-1')?.knownAsOf, undefined);
  learnWorkedTurn(child(), '2026-11-30T17:00:00.000Z');
  assert.equal(store().knowledge('pi:ses-1')?.knownAsOf, '2026-11-30T17:00:00.000Z');
  learnWorkedTurn(child(), '2026-11-30T18:00:00.000Z');
  assert.equal(store().knowledge('pi:ses-1')?.knownAsOf, '2026-11-30T18:00:00.000Z', 'the newest working turn wins');
  assert.equal(learnWorkedTurn(child({ host: 'tower' })), undefined, "a far child's entry belongs to its own machine");
});

test('the child that runs a consultation starts with YOUR_ATTENTION_DELIVER=off, and no other child does (issue #596)', async () => {
  const { childEnv } = await import('../../src/core/spawn.ts');
  const { beginConsultation, cardOfChild, ensureEntry } = await import('../../src/core/knowledge-lineage.ts');
  const { emptyParent } = await import('../../src/core/registry.ts');
  const session = `sess-consult-env-${Math.random().toString(36).slice(2, 8)}`;
  const base = { name: 'asked', kind: 'pi', harness: 'pi', host: 'local', depth: 1, startedAt: '2026-12-01T00:00:00.000Z', session: { kind: 'id', value: session } };
  const consulting = { ...base, id: 'c-consulting' } as never;
  const working = { ...base, id: 'c-working' } as never;
  ensureEntry(cardOfChild(consulting));
  beginConsultation(cardOfChild(consulting), { childId: 'c-consulting', by: 'pi-asker', at: '2026-12-01T00:00:00.000Z' });
  const parent = emptyParent('pi', 'asker', '/tmp');
  assert.equal(childEnv(parent, consulting)['YOUR_ATTENTION_DELIVER'], 'off');
  assert.equal(childEnv(parent, working)['YOUR_ATTENTION_DELIVER'], undefined);
});

test('a resume on request and the watcher write one resumed stage between them, which names the inbox and the card (issue #596)', async () => {
  const { learnResumed } = await import('../../src/core/knowledge-lineage.ts');
  const holder = saveParent(emptyParent('pi', `holder-${Math.random().toString(36).slice(2, 8)}`, os.tmpdir()));
  const at = '2026-12-02T10:00:00.000Z';
  for (const order of ['request first', 'watcher first']) {
    const session = `sess-merge-${order.replace(' ', '-')}-${Math.random().toString(36).slice(2, 8)}`;
    const child = { id: `c-${session}`, name: 'back', kind: 'pi', harness: 'pi', host: 'local', depth: 1, startedAt: at, origin: 'resume', cwd: os.tmpdir(), session: { kind: 'id', value: session } } as unknown as ChildRecord;
    const viaRequest = (): unknown => learnResumed(cardOfChild(child), parentRelater(holder), at, { by: 'inbox', card: 'card-1' });
    const viaWatcher = (): unknown => learnChild(holder, child);
    if (order === 'request first') {
      viaRequest();
      viaWatcher();
    } else {
      viaWatcher();
      viaRequest();
    }
    const lineage = store().knowledge(knowledgeKey('pi', session))?.lineage ?? [];
    assert.equal(lineage.length, 1, order);
    assert.deepEqual({ kind: lineage[0]?.kind, address: lineage[0]?.address, by: lineage[0]?.by, card: lineage[0]?.card }, { kind: 'resumed', address: holder.id, by: 'inbox', card: 'card-1' }, order);
  }
});

test('a card follows its child off a route, so a later resume never replays the route it left (issue #799)', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('claude-code', 'parent-session', '/work', { host: 'local' }));
  const onRoute = child({ kind: 'claude', harness: 'claude-code', route: { name: 'example-router', tier: 'example-front' } });
  learnChild(parent, onRoute);
  assert.equal(store().knowledge('claude:ses-1')?.card.route, 'example-router', 'the card names the route the child runs on');

  const { route: _left, ...bare } = onRoute;
  learnChild(parent, bare as ChildRecord);
  assert.equal(store().knowledge('claude:ses-1')?.card.route, undefined, 'a child that started bare leaves no route on its card, so a resume starts it on the account it has');
});

test('a card follows its child off a model pair the same way', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('pi', 'parent-session', '/work', { host: 'local' }));
  learnChild(parent, child({ model: { provider: 'example-provider', id: 'example-model', source: 'caller' } }));
  assert.deepEqual(store().knowledge('pi:ses-1')?.card.model, { provider: 'example-provider', model: 'example-model' });
  learnChild(parent, child());
  assert.equal(store().knowledge('pi:ses-1')?.card.model, undefined);
});

test('a card written from a freed child follows that child\'s launch', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('claude-code', 'parent-session', '/work', { host: 'local' }));
  learnChild(parent, child({ kind: 'claude', harness: 'claude-code', route: { name: 'example-router' } }));
  learnFreed(cardOfChild(child({ kind: 'claude', harness: 'claude-code' })), { peer: { address: 'c-1', name: 'writer' }, by: PARENT, at: AT }, { launch: true });
  assert.equal(store().knowledge('claude:ses-1')?.card.route, undefined, 'the child was bare when it was freed');
});

test('a card that comes from no record of the launch keeps the route it has', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('claude-code', 'parent-session', '/work', { host: 'local' }));
  learnChild(parent, child({ kind: 'claude', harness: 'claude-code', route: { name: 'example-router' } }));
  learnCard({ kind: 'claude', session: 'ses-1', host: 'local', cwd: '/elsewhere' });
  const card = store().knowledge('claude:ses-1')?.card;
  assert.equal(card?.cwd, '/elsewhere', 'the folder moves');
  assert.equal(card?.route, 'example-router', 'and a card that says nothing about the launch leaves the route alone');
});

test('a launch that a restart or resume chose reaches its entry card', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('pi', 'parent-session', '/work', { host: 'local' }));
  learnChild(parent, child({ route: { name: 'example-router' } }));
  learnLaunch('pi:ses-1', {});
  assert.equal(store().knowledge('pi:ses-1')?.card.route, undefined, 'a bare launch clears the route the card named');
  learnLaunch('pi:ses-1', { route: { name: 'example-router' } });
  assert.equal(store().knowledge('pi:ses-1')?.card.route, 'example-router', 'a routed launch writes it');
  learnLaunch('pi:ses-1', { model: { provider: 'example-provider', id: 'example-model', source: 'caller' } });
  assert.deepEqual(store().knowledge('pi:ses-1')?.card.model, { provider: 'example-provider', model: 'example-model' });
  assert.equal(learnLaunch('pi:unknown', {}), undefined, 'a launch learns nothing for a session no entry describes');
});

test('a card keeps the tier its route started on, so a resume keeps it too (issue #802)', (t) => {
  isolate(t);
  const parent = saveParent(emptyParent('claude-code', 'parent-session', '/work', { host: 'local' }));
  learnChild(parent, child({ kind: 'claude', harness: 'claude-code', route: { name: 'example-router', tier: 'example-fast' } }));
  assert.equal(store().knowledge('claude:ses-1')?.card.routeTier, 'example-fast');
  learnChild(parent, child({ kind: 'claude', harness: 'claude-code', route: { name: 'example-router' } }));
  assert.equal(store().knowledge('claude:ses-1')?.card.routeTier, undefined, 'a route with no tier leaves the card none');
  learnLaunch('claude:ses-1', { route: { name: 'example-router', tier: 'example-deep' } });
  assert.equal(store().knowledge('claude:ses-1')?.card.routeTier, 'example-deep', 'a launch writes the tier it started on');
  learnLaunch('claude:ses-1', {});
  assert.equal(store().knowledge('claude:ses-1')?.card.route, undefined);
  assert.equal(store().knowledge('claude:ses-1')?.card.routeTier, undefined, 'a bare launch clears the tier with the route');
});
