// The knowledge entry's own rules (issue #501): the paragraph a reader sees,
// the order a search answers in, and the terms it matches. The store keeps
// these decisions in `src/core/store/rules.ts` so both backends answer alike,
// and this file drives them without a store.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  KNOWLEDGE_DESCRIPTION_MAX,
  KNOWLEDGE_LINEAGE_MAX,
  addRelation,
  describeKnowledge,
  knowledgeKey,
  knowledgeName,
  newKnowledgeEntry,
  parseKnowledgeKey,
  rememberChildId,
  rememberName,
  type KnowledgeEntry,
} from '../../src/core/knowledge.ts';
import { compareKnowledge, findKnowledge, knowledgeGroup, knowledgeResumable, matchesKnowledge, searchKnowledge } from '../../src/core/store/rules.ts';

function entry(key: string, extra: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  const parsed = parseKnowledgeKey(key) as { kind: string; session: string };
  const built = newKnowledgeEntry({ kind: parsed.kind, session: parsed.session, host: 'local', cwd: '/work/repo' });
  return { ...built, updatedAt: '2026-01-01T00:00:00.000Z', ...extra };
}

function described(at: string, text = 'the daemon. why a restart waits. the restart code. for a release.'): KnowledgeEntry['description'] {
  return { workedOn: 'the daemon', canAnswer: 'why a restart waits', wouldReread: 'the restart code', doNotResume: 'for a release', text, writtenAt: at, writtenBy: 'agent' };
}

test('a key names the harness and the session, and parses back to both', () => {
  const key = knowledgeKey('pi', '0190a3f2-0e63-7c40-bd3e-000000000000');
  assert.deepEqual(parseKnowledgeKey(key), { kind: 'pi', session: '0190a3f2-0e63-7c40-bd3e-000000000000' });
  assert.equal(parseKnowledgeKey('no-colon'), undefined);
  assert.equal(parseKnowledgeKey(':session'), undefined);
});

test('the four parts make one paragraph, each with its full stop', () => {
  const description = describeKnowledge({ workedOn: 'the relay', canAnswer: 'why a link waits', wouldReread: 'relay.ts', doNotResume: 'for a UI change' }, 'agent', '2026-01-01T00:00:00.000Z');
  assert.equal(description.text, 'the relay. why a link waits. relay.ts. for a UI change.');
  assert.equal(description.writtenBy, 'agent');
});

test('a paragraph over the cap is refused rather than cut', () => {
  const long = 'x'.repeat(KNOWLEDGE_DESCRIPTION_MAX);
  assert.throws(() => describeKnowledge({ workedOn: long, canAnswer: 'b', wouldReread: 'c', doNotResume: 'd' }, 'agent', '2026-01-01T00:00:00.000Z'), /the limit is 600/);
});

test('a missing part is refused, because one of the four is what a reader needs', () => {
  assert.throws(() => describeKnowledge({ workedOn: 'a', canAnswer: '', wouldReread: 'c', doNotResume: 'd' }, 'agent', '2026-01-01T00:00:00.000Z'), /needs canAnswer/);
});

test('an entry a search ranks keeps its groups: resumable, then gone, then undescribed', () => {
  const resumable = entry('pi:a', { description: described('2026-01-02T00:00:00.000Z'), transcript: { present: true } });
  const gone = entry('pi:b', { description: described('2026-01-03T00:00:00.000Z'), transcript: { present: false } });
  const silent = entry('pi:c', { knownAsOf: '2026-06-01T00:00:00.000Z' });
  assert.equal(knowledgeGroup(resumable), 1);
  assert.equal(knowledgeGroup(gone), 2);
  assert.equal(knowledgeGroup(silent), 3, 'an entry with no description sorts last however recent it is');
  assert.deepEqual([gone, silent, resumable].sort(compareKnowledge).map((each) => each.key), ['pi:a', 'pi:b', 'pi:c']);
});

test('an entry with no transcript check is not promised as resumable', () => {
  assert.equal(knowledgeResumable(entry('pi:a', { description: described('2026-01-02T00:00:00.000Z') })), false);
});

test('recency is the last working turn, then the description, then the key', () => {
  const older = entry('pi:a', { description: described('2026-01-04T00:00:00.000Z'), knownAsOf: '2026-01-05T00:00:00.000Z', transcript: { present: true } });
  const newer = entry('pi:b', { description: described('2026-01-02T00:00:00.000Z'), knownAsOf: '2026-02-01T00:00:00.000Z', transcript: { present: true } });
  assert.deepEqual([older, newer].sort(compareKnowledge).map((each) => each.key), ['pi:b', 'pi:a'], 'a newer turn wins over a newer description');

  const sameWork = entry('pi:c', { description: described('2026-02-02T00:00:00.000Z'), knownAsOf: '2026-02-01T00:00:00.000Z', transcript: { present: true } });
  const other = entry('pi:d', { description: described('2026-02-03T00:00:00.000Z'), knownAsOf: '2026-02-01T00:00:00.000Z', transcript: { present: true } });
  assert.deepEqual([sameWork, other].sort(compareKnowledge).map((each) => each.key), ['pi:d', 'pi:c'], 'the later description breaks a tie on the same turn');

  const first = entry('pi:e', { description: described('2026-02-03T00:00:00.000Z'), knownAsOf: '2026-02-01T00:00:00.000Z', transcript: { present: true } });
  assert.deepEqual([first, other].sort(compareKnowledge).map((each) => each.key), ['pi:d', 'pi:e'], 'the key breaks the last tie, so two entries written the same day still sort');
});

test('every term must appear somewhere the entry says something about the agent', () => {
  const found = entry('pi:a', { description: described('2026-01-02T00:00:00.000Z'), names: ['writer'], card: { kind: 'pi', session: 'a', host: 'local', cwd: '/work/bellwether', repo: 'bellwether', branch: 'main' } });
  assert.equal(matchesKnowledge(found, ['relay']), false);
  assert.equal(matchesKnowledge(found, ['daemon', 'release']), true);
  assert.equal(matchesKnowledge(found, ['writer']), true, 'a name the agent went by finds it');
  assert.equal(matchesKnowledge(found, ['bellwether', 'main']), true, 'a repository and branch find it');
  assert.equal(matchesKnowledge(found, ['daemon', 'kubernetes']), false, 'one term that matches nothing leaves the entry out');
});

test('lineage keeps the newest ten stages, and a repeated stage is not added twice', () => {
  const built = entry('pi:a');
  for (let index = 0; index < 12; index += 1) {
    addRelation(built, { kind: 'resumed', address: `parent-${index}`, at: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z` });
  }
  assert.equal(built.lineage.length, KNOWLEDGE_LINEAGE_MAX);
  assert.equal(built.lineage[0]?.address, 'parent-11', 'the newest stage comes first');
  const before = built.lineage.length;
  addRelation(built, built.lineage[0] as KnowledgeEntry['lineage'][number]);
  assert.equal(built.lineage.length, before, 'the stage the entry already holds as newest is not added again');
});

test('a search answers with every entry a term matches, a described one above an undescribed one', () => {
  const card = { kind: 'pi', session: 'a', host: 'example-host', cwd: '/work/bellwether', repo: 'bellwether', branch: 'main' };
  const paragraph = entry('pi:a', { description: described('2026-01-02T00:00:00.000Z'), knownAsOf: '2026-01-01T00:00:00.000Z', card });
  const silent = entry('pi:b', { knownAsOf: '2026-06-01T00:00:00.000Z', card: { ...card, session: 'b' } });
  assert.deepEqual(searchKnowledge([silent, paragraph], ['bellwether']).map((each) => each.key), ['pi:a', 'pi:b'], 'the paragraph outranks the newer session that says nothing');
  assert.deepEqual(searchKnowledge([silent], ['kubernetes']), [], 'an entry that matches no term is left out');
  assert.deepEqual(searchKnowledge([silent, paragraph], []).map((each) => each.key), ['pi:a', 'pi:b'], 'no term lists every entry in the order a search answers');
});

test('a search finds an entry by its machine, its folder and a stage of its lineage, not only by its description', () => {
  const found = entry('pi:a', {
    description: described('2026-01-02T00:00:00.000Z'),
    card: { kind: 'pi', session: 'a', host: 'hawthorne', machineId: 'machine-7', cwd: '/work/relay', repo: 'bellwether', branch: 'feat/relay' },
    lineage: [{ kind: 'spawned', address: 'parent-9', name: 'lead', host: 'hawthorne', by: 'peer-4', at: '2026-01-01T00:00:00.000Z' }],
  });
  assert.equal(matchesKnowledge(found, ['hawthorne']), true, 'the machine finds it');
  assert.equal(matchesKnowledge(found, ['machine-7']), true, 'the machine id finds it');
  assert.equal(matchesKnowledge(found, ['/work/relay']), true, 'the folder finds it');
  assert.equal(matchesKnowledge(found, ['parent-9']), true, "a stage's address finds it");
  assert.equal(matchesKnowledge(found, ['peer-4']), true, 'the session that freed it finds it');
  assert.equal(matchesKnowledge(found, ['nowhere']), false);
});

test('a target names one entry by its key, its session, a name it went by or a child id it answered to', () => {
  const one = entry('pi:a', { names: ['writer'], childIds: ['c-one'], knownAsOf: '2026-01-01T00:00:00.000Z' });
  const two = entry('pi:b', { names: ['reviewer'], childIds: ['c-two'], knownAsOf: '2026-02-01T00:00:00.000Z' });
  const entries = [one, two];
  assert.equal(findKnowledge(entries, 'pi:a')?.key, 'pi:a');
  assert.equal(findKnowledge(entries, 'a')?.key, 'pi:a', 'a session id names it');
  assert.equal(findKnowledge(entries, 'reviewer')?.key, 'pi:b');
  assert.equal(findKnowledge(entries, 'c-two')?.key, 'pi:b');
  assert.equal(findKnowledge(entries, 'writer')?.key, 'pi:a');
  assert.equal(findKnowledge(entries, 'missing'), undefined);
});

test('a name two agents went by names the one a search leads with', () => {
  const older = entry('pi:a', { names: ['writer'], knownAsOf: '2026-01-01T00:00:00.000Z' });
  const newer = entry('pi:b', { names: ['writer'], knownAsOf: '2026-02-01T00:00:00.000Z' });
  assert.equal(findKnowledge([older, newer], 'writer')?.key, 'pi:b');
});

test('a name and a child id are kept newest first, once each', () => {
  const built = entry('pi:a');
  rememberName(built, 'writer');
  rememberName(built, 'reviewer');
  rememberName(built, 'writer');
  rememberChildId(built, 'c1');
  rememberChildId(built, 'c2');
  rememberChildId(built, 'c1');
  assert.deepEqual(built.names, ['writer', 'reviewer']);
  assert.deepEqual(built.childIds, ['c1', 'c2']);
  assert.equal(knowledgeName(built), 'writer');
});
