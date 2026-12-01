// The rules on what an agent may write (issue #501). A paragraph is a claim its
// author makes, and these are the four things Bellwether refuses: a part it
// cannot join into a paragraph, a paragraph past the cap, a status report that
// a reader cannot use months later, and anything that looks like a credential.
import assert from 'node:assert/strict';
import test from 'node:test';
import { KNOWLEDGE_DESCRIPTION_MAX, describeKnowledge } from '../../src/core/knowledge.ts';
import { KNOWLEDGE_RULES, checkKnowledgeShape, knowledgeFindings, shapeKnowledge } from '../../src/core/knowledge-shape.ts';

const GOOD = {
  workedOn: 'the relay between two machines',
  canAnswer: 'why a link waits for a drain',
  wouldReread: 'src/daemon/relay-links.ts',
  doNotResume: 'for a change to the CLI',
};

test('a paragraph that says the four things the rules ask for passes', () => {
  assert.deepEqual(checkKnowledgeShape(GOOD), []);
  const shape = shapeKnowledge(GOOD, 'agent');
  assert.equal(shape.rules, KNOWLEDGE_RULES);
  assert.match(shape.text, /^the relay between two machines\. why a link waits for a drain\./);
  assert.equal(shapeKnowledge(GOOD, 'parent').writtenBy, 'parent');
});

test('each part is required, and the refusal names the part in the tool\'s own words', () => {
  const findings = checkKnowledgeShape({ ...GOOD, doNotResume: '   ' });
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.rule, 'missing-part');
  assert.match(findings[0]?.message ?? '', /do_not_resume/);
});

test('a paragraph past the cap is refused, and the refusal gives both numbers', () => {
  const findings = checkKnowledgeShape({ ...GOOD, workedOn: 'x'.repeat(KNOWLEDGE_DESCRIPTION_MAX) });
  assert.equal(findings[0]?.rule, 'too-long');
  assert.match(findings[0]?.message ?? '', /600/);
});

test('a status report is refused: a list of pull requests, a checklist and a status line', () => {
  const pulls = checkKnowledgeShape({ ...GOOD, canAnswer: 'I finished #501 and #502, and #503 waits on review' });
  assert.deepEqual(pulls.map((finding) => finding.rule), ['status-report']);
  assert.match(pulls[0]?.message ?? '', /pull request/);

  const checklist = checkKnowledgeShape({ ...GOOD, workedOn: '- [x] the store\n- [ ] the search' });
  assert.deepEqual(checklist.map((finding) => finding.rule), ['status-report']);

  const marked = checkKnowledgeShape({ ...GOOD, canAnswer: '- typecheck passes\n- CI is green' });
  assert.deepEqual(marked.map((finding) => finding.rule), ['status-report']);

  const labelled = checkKnowledgeShape({ ...GOOD, wouldReread: 'Status: merged, waiting on the release' });
  assert.deepEqual(labelled.map((finding) => finding.rule), ['status-report']);
});

test('an ordinary sentence that names one pull request is not a status report', () => {
  assert.deepEqual(checkKnowledgeShape({ ...GOOD, workedOn: 'the store that pull request #503 added' }), []);
  assert.deepEqual(checkKnowledgeShape({ ...GOOD, canAnswer: 'why the archive keeps a child for a week, and what the prune does after' }), []);
});

test('a credential is refused, and no finding ever repeats the value it found', () => {
  const github = `ghp_${'A1b2C3d4E5f6G7h8I9j0'}K1l2M3n4O5p6Q7r8`;
  const aws = `AKIA${'ABCDEFGHIJKLMNOP'}`;
  const privateKey = `-----BEGIN ${'RSA'} PRIVATE KEY-----`;
  for (const secret of [github, aws, privateKey]) {
    const findings = checkKnowledgeShape({ ...GOOD, canAnswer: `the token ${secret}` });
    assert.deepEqual(findings.map((finding) => finding.rule), ['credential'], secret.slice(0, 8));
    assert.equal(JSON.stringify(findings).includes(secret), false, 'the finding never carries the value');
  }
});

test('the shape refuses a paragraph the rules reject, and writes the one they accept', () => {
  assert.throws(() => shapeKnowledge({ ...GOOD, canAnswer: '- done\n- green' }, 'agent'), /status report/);
  assert.throws(() => shapeKnowledge({ ...GOOD, canAnswer: `key AKIA${'ABCDEFGHIJKLMNOP'}` }, 'agent'), /credential/);
  // The joiner in `knowledge.ts` checks the shape of the paragraph and nothing about its content.
  const joined = describeKnowledge({ ...GOOD, canAnswer: '- done\n- green' }, 'agent', '2026-01-01T00:00:00.000Z');
  assert.equal(joined.text, 'the relay between two machines. - done - green. src/daemon/relay-links.ts. for a change to the CLI.');
});

test('a stored entry is checked against today\'s rules, and one written under older rules says so', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const clean = shapeKnowledge(GOOD, 'agent', at);
  assert.deepEqual(knowledgeFindings('pi:s1', clean), []);
  const stale = { ...clean, rules: 0 };
  assert.deepEqual(knowledgeFindings('pi:s1', stale), []);
  const listed = { ...clean, canAnswer: '#501 and #502 are merged, #503 waits', rules: 0 };
  const findings = knowledgeFindings('pi:s1', listed);
  assert.equal(findings[0]?.rule, 'status-report');
  assert.match(findings[0]?.message ?? '', /older rule set/);
});
