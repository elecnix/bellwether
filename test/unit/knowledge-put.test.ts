// Tier 1: a push writes a session's knowledge entry from outside (issue
// #501). `bellwether knowledge put` hands the daemon one JSON line per
// session, and Bellwether stores only what a line gives it: it opens no
// transcript and knows no other tool. The paragraph a line carries never
// replaces one the agent or its parent wrote, and `--if-absent` keeps every
// paragraph a line finds. A refused line writes nothing.
import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import { knowledgeKey, type KnowledgeEntry } from '../../src/core/knowledge.ts';
import { applyKnowledgePut, parseKnowledgePut, type KnowledgePut } from '../../src/core/knowledge-put.ts';
import { localMachineId } from '../../src/core/machine-identity.ts';
import { store } from '../../src/core/store/index.ts';
import { isolate } from '../fixtures/isolated.ts';

const AT = '2026-12-01T12:00:00.000Z';

const LINE = {
  pushedBy: 'example-index',
  kind: 'pi',
  session: '0190a3f2-0e63-7c40-bd3e-000000000000',
  cwd: '/work/repo',
  repo: 'example/repo',
  branch: 'main',
  handle: 'cc-example-heron-09',
  knownAsOf: AT,
  transcriptPath: '/home/sessions/0190a3f2.jsonl',
  workedOn: 'the relay between two machines',
  canAnswer: 'why a link waits for a drain',
  wouldReread: 'the transcript',
  doNotResume: 'for a change to the CLI',
};

const PARAGraph = 'the relay between two machines. why a link waits for a drain. the transcript. for a change to the CLI.';

function put(line: Record<string, unknown>): { ok: true; put: KnowledgePut } | { ok: false; findings: string[] } {
  return parseKnowledgePut(line);
}

function parsed(line: Record<string, unknown>): KnowledgePut {
  const result = put(line);
  assert.equal(result.ok, true, result.ok ? '' : result.findings.join('; '));
  return (result as { ok: true; put: KnowledgePut }).put;
}

function entryOf(session = LINE.session): KnowledgeEntry | undefined {
  return store().knowledge(knowledgeKey('pi', session));
}

function agentParagraph(): KnowledgeEntry['description'] {
  return { workedOn: 'the daemon', canAnswer: 'why a restart waits', wouldReread: 'the restart code', doNotResume: 'for a release', text: 'the daemon. why a restart waits. the restart code. for a release.', writtenAt: AT, writtenBy: 'agent' };
}

test('a line names a session by its harness and session id, and the rest is what the pusher knows', (t) => {
  isolate(t);
  const value = parsed(LINE);
  assert.equal(value.card.kind, 'pi');
  assert.equal(value.card.session, LINE.session);
  assert.equal(value.card.cwd, LINE.cwd);
  assert.equal(value.handle, LINE.handle);
  assert.deepEqual(value.parts, { workedOn: LINE.workedOn, canAnswer: LINE.canAnswer, wouldReread: LINE.wouldReread, doNotResume: LINE.doNotResume });
});

test('a line with no paragraph names a session and nothing else, and a line refuses what it cannot read', (t) => {
  isolate(t);
  const bare = parsed({ pushedBy: 'example-index', kind: 'claude', session: 'c1' });
  assert.equal(bare.parts, null);
  for (const [line, finding] of [
    [{ ...LINE, kind: 'editor' }, /harness/],
    [{ ...LINE, session: '' }, /session/],
    [{ ...LINE, pushedBy: '' }, /pushedBy/],
    [{ ...LINE, handle: 42 }, /handle/],
    [{ ...LINE, workedOn: 'a', canAnswer: 'b', doNotResume: '' }, /needs doNotResume/],
  ] as const) {
    const result = put(line);
    assert.equal(result.ok, false, JSON.stringify(line));
    assert.match((result as { ok: false; findings: string[] }).findings.join('; '), finding);
  }
});

test('a line for an unknown session writes its entry, stamped as this machine\'s and as the pusher\'s', (t) => {
  isolate(t);
  assert.equal(entryOf(), undefined);
  assert.deepEqual(applyKnowledgePut(parsed(LINE), false), [{ result: 'written', key: knowledgeKey('pi', LINE.session) }]);
  const entry = entryOf();
  assert.ok(entry);
  assert.equal(entry.card.host, os.hostname());
  assert.equal(entry.card.machineId, localMachineId());
  assert.equal(entry.card.repo, 'example/repo');
  assert.equal(entry.handle, LINE.handle);
  assert.equal(entry.knownAsOf, AT);
  assert.equal(entry.transcript?.path, LINE.transcriptPath);
  assert.equal(entry.description?.writtenBy, 'pushed');
  assert.equal(entry.description?.pushedBy, 'example-index');
  assert.equal(entry.description?.text, PARAGraph);
  assert.equal(entry.lineage.length, 0, 'a push records no stage of an agent\'s life');
});

test('a push never replaces a paragraph the agent or its parent wrote, and fills only what the entry lacks', (t) => {
  isolate(t);
  const line = parsed({ ...LINE, handle: 'cc-example-other-01', repo: 'example/changed' });
  assert.deepEqual(applyKnowledgePut(line, false), [{ result: 'written', key: knowledgeKey('pi', LINE.session) }]);
  const first = entryOf();
  assert.ok(first);
  store().updateKnowledge(first.key, (kept) => {
    kept.description = agentParagraph();
    delete kept.handle;
    (kept.card as { repo?: string }).repo = 'example/kept';
  });
  const outcome = applyKnowledgePut(parsed({ ...LINE, handle: 'cc-example-heron-10' }), false);
  assert.deepEqual(outcome, [{ result: 'kept', key: first.key, by: 'agent' }]);
  const entry = entryOf();
  assert.ok(entry);
  assert.equal(entry.description?.text, 'the daemon. why a restart waits. the restart code. for a release.', 'the agent\'s paragraph stands');
  assert.equal(entry.description?.pushedBy, undefined);
  assert.equal(entry.card.repo, 'example/kept', 'a value the entry holds is never replaced');
  assert.equal(entry.handle, 'cc-example-heron-10', 'a handle the entry lacks is filled in');
});

test('a later push replaces the paragraph an earlier push wrote, unless the push is told to leave what exists', (t) => {
  isolate(t);
  applyKnowledgePut(parsed(LINE), false);
  const again = parsed({ ...LINE, workedOn: 'the relay and its drain', canAnswer: 'why a link waits for a drain or a drain that never comes' });
  assert.deepEqual(applyKnowledgePut(again, true), [{ result: 'kept', key: knowledgeKey('pi', LINE.session), by: 'pushed' }]);
  assert.equal(entryOf()?.description?.text, PARAGraph, 'with --if-absent the first paragraph stands');
  assert.deepEqual(applyKnowledgePut(again, false), [{ result: 'written', key: knowledgeKey('pi', LINE.session) }]);
  assert.equal(entryOf()?.description?.workedOn, 'the relay and its drain');
});

test('with --if-absent a push adds a paragraph only where none exists, and still fills what the entry lacks', (t) => {
  isolate(t);
  assert.deepEqual(applyKnowledgePut(parsed(LINE), true), [{ result: 'written', key: knowledgeKey('pi', LINE.session) }]);
  store().updateKnowledge(knowledgeKey('pi', LINE.session), (kept) => {
    delete kept.description;
    delete kept.handle;
  });
  assert.deepEqual(applyKnowledgePut(parsed({ ...LINE, handle: 'cc-example-heron-11' }), true), [{ result: 'written', key: knowledgeKey('pi', LINE.session) }]);
  assert.equal(entryOf()?.handle, 'cc-example-heron-11');
});

test('a line with no paragraph records the facts of a session and leaves its paragraph as it was', (t) => {
  isolate(t);
  const bare = parsed({ pushedBy: 'example-index', kind: 'pi', session: LINE.session, cwd: '/work/repo', handle: 'cc-example-heron-12' });
  assert.deepEqual(applyKnowledgePut(bare, false), [{ result: 'noted', key: knowledgeKey('pi', LINE.session) }]);
  assert.equal(entryOf()?.description, undefined);
  assert.equal(entryOf()?.handle, 'cc-example-heron-12');
  store().updateKnowledge(knowledgeKey('pi', LINE.session), (kept) => {
    kept.description = agentParagraph();
  });
  assert.deepEqual(applyKnowledgePut(bare, false), [{ result: 'noted', key: knowledgeKey('pi', LINE.session) }]);
  assert.equal(entryOf()?.description?.writtenBy, 'agent');
});

test('a paragraph the rules refuse writes nothing, not even the facts on its line', (t) => {
  isolate(t);
  const status = applyKnowledgePut(parsed({ ...LINE, canAnswer: '- #501 merged\n- #502 waits on CI' }), false);
  assert.equal(status[0]?.result, 'refused');
  assert.match((status[0]?.findings ?? ['']).join('; '), /status report/);
  assert.equal(entryOf(), undefined);
  const overlong = parsed({ ...LINE, workedOn: 'x'.repeat(600) });
  const refused = applyKnowledgePut(overlong, false);
  assert.equal(refused[0]?.result, 'refused');
  assert.match((refused[0]?.findings ?? ['']).join('; '), /the limit is 600/);
  assert.equal(entryOf(), undefined);
});

test('a push of the same line twice is the same entry, and two pushes of two sessions are two entries', (t) => {
  isolate(t);
  applyKnowledgePut(parsed(LINE), false);
  const first = entryOf();
  assert.deepEqual(applyKnowledgePut(parsed(LINE), false), [{ result: 'written', key: knowledgeKey('pi', LINE.session) }]);
  assert.equal(entryOf()?.description?.text, first?.description?.text);
  applyKnowledgePut(parsed({ ...LINE, session: '0190a3f2-0e63-7c40-bd3e-000000000001' }), false);
  assert.equal(store().knowledgeEntries().length, 2);
});
