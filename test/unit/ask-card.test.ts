// Tier 1: reading the inbox stream for the operator's answer on a widening
// card (issue #884). Only a `type: answer` line for this card's id counts as
// an answer; a close an agent makes, a change to the card, an answer to
// another card and anything unreadable never approve.
import assert from 'node:assert/strict';
import test from 'node:test';
import { answerFromLine, answerApproves } from '../../src/core/ask-card.ts';

const CARD = 'bw-card-1';

test('an answer to this card approves only on the Approve option', () => {
  const approve = answerFromLine(JSON.stringify({ type: 'answer', id: 'a1', card: { id: CARD }, answer: { values: { choice: 'Approve' }, comment: '' } }), CARD);
  assert.equal(approve?.kind, 'approved');
  const byId = answerFromLine(JSON.stringify({ type: 'answer', card: { id: CARD }, answer: { values: { choice: 'o1' }, comment: '' } }), CARD);
  assert.equal(byId?.kind, 'approved');
  const decline = answerFromLine(JSON.stringify({ type: 'answer', card: { id: CARD }, answer: { values: { choice: 'Decline' }, comment: 'not now' } }), CARD);
  assert.equal(decline?.kind, 'declined');
  assert.equal((decline as { comment?: string }).comment, 'not now');
  const other = answerFromLine(JSON.stringify({ type: 'answer', card: { id: CARD }, answer: { values: { choice: 'something else' }, comment: '' } }), CARD);
  assert.equal(other?.kind, 'declined');
  assert.equal(answerApproves(['Approve'], ''), true, 'a multiple card with one pick reads the same');
  assert.equal(answerApproves(['Approve', 'Decline'], ''), false, 'two picks never approve');
});

test('a close or any line that is not an answer for this card never approves', () => {
  for (const event of [
    { type: 'closed', card: { id: CARD, closed: { kind: 'self-answered', outcome: 'Approve' } }, answer: { values: { choice: 'Approve' }, comment: '' } },
    { type: 'change', id: CARD, card: { id: CARD, closed: { kind: 'answered-in-terminal' } }, answer: { values: { choice: 'Approve' } } },
    { type: 'returned', id: 'r1', card: { id: CARD }, answer: { values: { choice: 'Approve' } } },
    { type: 'answer', id: 'a2', card: { id: 'another-card' }, answer: { values: { choice: 'Approve' }, comment: '' } },
    { type: 'answer', id: 'a3', card: {}, answer: { values: { choice: 'Approve' } } },
    { type: 'answer', id: 'a4', answer: { values: { choice: 'Approve' } } },
    { values: { choice: 'Approve' } },
    [],
    'not json',
    '',
  ]) {
    const read = answerFromLine(typeof event === 'string' ? event : JSON.stringify(event), CARD);
    assert.equal(read, undefined, `${JSON.stringify(event)} never counts as an answer to ${CARD}`);
  }
});
