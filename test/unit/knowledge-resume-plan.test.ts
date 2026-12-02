// Tier 1: the decisions a knowledge resume makes, as a pure function of what a
// machine found (issue #501). Every refusal has one repair, so the order they
// arrive in is the order a person fixes them, and a fact the caller passed
// changes nothing else: the plan a machine acts on is the plan a test reads.
import assert from 'node:assert/strict';
import test from 'node:test';
import { KNOWLEDGE_RESUME_ORDER, knowledgeResumePlan, type KnowledgeResumeCheck, type KnowledgeResumeEntryFacts, type KnowledgeResumeFacts } from '../../src/core/knowledge-resume.ts';

/** Facts of a consultation that would go ahead: every check passed. */
function fine(extra: Partial<KnowledgeResumeFacts> = {}): KnowledgeResumeFacts {
  return {
    entry: { described: true, transcript: true, harness: true, here: true, directory: true, session: true },
    acceptUndescribed: false,
    cwdGiven: false,
    ...extra,
  };
}

test('the order the refusals arrive in is the order the plan documents', () => {
  assert.deepEqual(KNOWLEDGE_RESUME_ORDER, ['undescribed', 'transcript', 'harness', 'machine', 'directory', 'session']);
});

test('every fact that failed arrives in one reply, in that order, whatever order the facts were found in', () => {
  const everything: KnowledgeResumeFacts = {
    entry: { described: false, transcript: false, harness: false, here: false, directory: false, session: false },
    acceptUndescribed: false,
    cwdGiven: false,
  };
  const plan = knowledgeResumePlan(everything);
  assert.equal(plan.kind, 'refuse');
  if (plan.kind !== 'refuse') return;
  assert.deepEqual(plan.refusals.map((refusal) => refusal.check), [...KNOWLEDGE_RESUME_ORDER]);
  for (const refusal of plan.refusals) assert.ok(refusal.text.trim().length > 0, `${refusal.check} says something`);
});

test('the plan is exhaustive: every subset of failed facts refuses with exactly that subset, in order', () => {
  const checks = KNOWLEDGE_RESUME_ORDER;
  const field = (check: KnowledgeResumeCheck): keyof KnowledgeResumeEntryFacts => (check === 'machine' ? 'here' : check === 'undescribed' ? 'described' : check);
  for (let mask = 0; mask < 1 << checks.length; mask += 1) {
    const entry: KnowledgeResumeEntryFacts = { described: true, transcript: true, harness: true, here: true, directory: true, session: true };
    const failing: KnowledgeResumeCheck[] = [];
    checks.forEach((check, index) => {
      if (mask & (1 << index)) {
        entry[field(check)] = false;
        failing.push(check);
      }
    });
    // An undescribed entry with the flag passed is the one failing fact a caller may accept.
    const acceptUndescribed = failing.includes('undescribed');
    const plan = knowledgeResumePlan({ entry, acceptUndescribed, cwdGiven: false });
    const expected = failing.filter((check) => !(check === 'undescribed' && acceptUndescribed));
    if (expected.length === 0) {
      assert.equal(plan.kind, 'resume', `mask ${mask} resumes`);
      continue;
    }
    assert.equal(plan.kind, 'refuse', `mask ${mask} refuses`);
    if (plan.kind !== 'refuse') continue;
    assert.deepEqual(plan.refusals.map((refusal) => refusal.check), expected, `mask ${mask}`);
  }
});

test('accept_undescribed carries the one fact it accepts, and the plan says no paragraph was written', () => {
  const plan = knowledgeResumePlan(fine({ entry: { ...fine().entry, described: false }, acceptUndescribed: true }));
  assert.equal(plan.kind, 'resume');
  if (plan.kind !== 'resume') return;
  assert.equal(plan.undescribed, true, 'the reply says the entry had no paragraph');
});

test('a described entry resumed without the flag is not marked undescribed', () => {
  const plan = knowledgeResumePlan(fine());
  assert.equal(plan.kind, 'resume');
  if (plan.kind !== 'resume') return;
  assert.equal(plan.undescribed, undefined);
});

test('a cwd given copies the session to that directory, and a folder that is still there needs no copy', () => {
  // `directory` says a directory to start in is there: the card's own, or the one the caller named.
  const moved = knowledgeResumePlan(fine({ cwdGiven: true }));
  assert.equal(moved.kind, 'resume');
  if (moved.kind !== 'resume') return;
  assert.equal(moved.copy, true, 'the session moves to the directory the caller named');

  const kept = knowledgeResumePlan(fine());
  assert.equal(kept.kind, 'resume');
  if (kept.kind !== 'resume') return;
  assert.equal(kept.copy, false, 'a folder that is still there is where the session runs');
});

test('no directory to start in, where the card names one that has gone and no cwd came, is refused with the one repair that helps', () => {
  const plan = knowledgeResumePlan(fine({ entry: { ...fine().entry, directory: false } }));
  assert.equal(plan.kind, 'refuse');
  if (plan.kind !== 'refuse') return;
  assert.deepEqual(plan.refusals.map((refusal) => refusal.check), ['directory']);
  assert.match(plan.refusals[0]?.text ?? '', /cwd/);
});
